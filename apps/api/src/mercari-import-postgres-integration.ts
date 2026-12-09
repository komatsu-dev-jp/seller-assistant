import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import postgres from "postgres";
import { parseMercariListingPaste } from "@resale/domain";
import type { MercariImportRow, MercariPreviewResponse } from "@resale/contracts";
import { buildApp } from "./app.js";
import { PostgresMercariImportRepository } from "./mercari-import-repository.js";
import { PostgresListingSupplementalPhotos } from "./listing-supplemental-photos.js";
import { LocalPrivateMediaStore } from "./local-media-store.js";
import { PostgresP0ItemRepository } from "./p0-item-repository.js";

// A deliberately isolated, disposable PostgreSQL database only; never accept a production URL.
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
const runtimeUrl = process.env.TEST_DATABASE_URL;
const mediaRoot = process.env.TEST_IMPORT_MEDIA_ROOT;
assert.ok(adminUrl && runtimeUrl && mediaRoot && isAbsolute(mediaRoot));
for (const value of [adminUrl, runtimeUrl]) {
  const url = new URL(value);
  assert.equal(url.hostname, "127.0.0.1");
  assert.match(url.pathname, /^\/req20261208_[a-z0-9_]+$/u);
}
const admin = postgres(adminUrl, { max: 4 });
const workspaceId = randomUUID();
const identityId = randomUUID();
const skuId = randomUUID();
const actor = { workspaceId, identityId };
const repository = new PostgresMercariImportRepository(runtimeUrl);
const store = new LocalPrivateMediaStore(mediaRoot);
const photos = new PostgresListingSupplementalPhotos(runtimeUrl, store);
const p0 = new PostgresP0ItemRepository(runtimeUrl);
const app = buildApp({
  authenticate: () => actor,
  validateWriteOrigin: () => true,
  mercariImportRepository: repository,
  listingSupplementalPhotos: photos,
  mediaStore: store,
  p0ItemRepository: p0,
});
const fixture = await readFile(
  new URL("../../../packages/domain/test-fixtures/mercari-listing-anonymous.txt", import.meta.url),
  "utf8",
);
const candidates = parseMercariListingPaste(fixture).candidates;
assert.equal(candidates.length, 3);
assert.deepEqual(
  candidates.map((row) => row.listingStatus),
  ["active", "active", "transaction_completed"],
);
const rows: MercariImportRow[] = candidates.map((row) => ({
  productId: row.productId,
  productUrl: row.productUrl,
  title: row.title,
  priceYen: row.priceYen,
  condition: row.condition,
  status: row.listingStatus,
  rawStatus: row.rawListingStatus,
  description: row.description,
  photoUrls: row.photoUrls,
}));
const base = { batchKey: "a".repeat(64), positions: [0, 1, 2], rows };
const path = `/v1/workspaces/${workspaceId}/mercari-imports`;
const headers = { origin: "http://fixture.test" };
async function preview(input: typeof base) {
  const response = await app.inject({
    method: "POST",
    url: `${path}/preview`,
    headers,
    payload: input,
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<MercariPreviewResponse>().rows;
}
function choices(matches: MercariPreviewResponse["rows"]) {
  return matches.map((match) => ({
    revision: match.revision,
    confirmPrice: false,
    confirmCondition: false,
    confirmStatus: false,
    confirmOwnCompleted: false,
  }));
}

try {
  await admin`insert into workspace(id, name) values (${workspaceId}, '匿名検証')`;
  await admin`insert into app_identity(id, display_name) values (${identityId}, '検証担当')`;
  await admin`insert into workspace_membership(workspace_id, identity_id, role) values (${workspaceId}, ${identityId}, 'owner')`;
  await admin`insert into product_sku(workspace_id, id, sku_code, title) values (${workspaceId}, ${skuId}, 'FAKE-1', '架空のシャツ')`;
  await admin`insert into published_product_page(workspace_id, sku_id, sales_channel_key, sales_channel_name, product_id, product_url, confirmed_by, idempotency_key, payload_hash)
    values (${workspaceId}, ${skuId}, 'mercari', 'メルカリ', 'm000000001', 'https://jp.mercari.com/item/m000000001', ${identityId}, ${randomUUID()}, ${"b".repeat(64)})`;
  await admin`insert into sales_check_observation(workspace_id, sku_id, current_price_yen, checked_on, next_check_on, input_source, confirmed_by, idempotency_key, payload_hash)
    values (${workspaceId}, ${skuId}, 1000, '2026-12-01', '2026-12-09', 'official_page_human_checked', ${identityId}, ${randomUUID()}, ${"c".repeat(64)})`;

  const before = await preview(base);
  assert.equal(before[0]?.skuId, skuId);
  assert.equal(before[0]?.previousPriceYen, 1000);
  assert.equal(before[1]?.skuId, null);
  const expectations = choices(before);
  expectations[0] = { ...expectations[0]!, confirmPrice: true, confirmCondition: true };
  expectations[2] = { ...expectations[2]!, confirmStatus: true, confirmOwnCompleted: true };
  const payload = { ...base, expectations };
  const saves = await Promise.all(
    [1, 2].map(() => app.inject({ method: "POST", url: path, headers, payload })),
  );
  for (const save of saves) assert.equal(save.statusCode, 200, save.body);
  assert.equal(
    saves.reduce((count, save) => count + save.json<{ saved: number }>().saved, 0),
    3,
  );
  const recheck = await preview(base);
  assert.equal(recheck[0]?.previousPriceYen, 2000);
  assert.equal(recheck[1]?.exists, true);
  assert.equal(recheck[2]?.previousCompletedOwnListingConfirmed, true);
  const replay = await app.inject({
    method: "POST",
    url: path,
    headers,
    payload: { ...base, expectations: choices(recheck) },
  });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.equal(replay.json<{ saved: number }>().saved, 0);
  const counts = await admin<
    Array<{
      skus: number;
      drafts: number;
      observations: number;
      orders: number;
      inventory: number;
      finance: number;
    }>
  >`
    select (select count(*)::integer from product_sku where workspace_id=${workspaceId}) skus,
      (select count(*)::integer from mercari_import_draft_revision where workspace_id=${workspaceId}) drafts,
      (select count(*)::integer from mercari_listing_observation where workspace_id=${workspaceId}) observations,
      (select count(*)::integer from sales_order where workspace_id=${workspaceId}) orders,
      (select count(*)::integer from inventory_unit where workspace_id=${workspaceId}) inventory,
      (select count(*)::integer from financial_event where workspace_id=${workspaceId}) finance`;
  assert.deepEqual(
    { ...counts[0] },
    { skus: 1, drafts: 2, observations: 1, orders: 0, inventory: 0, finance: 0 },
  );

  const single = {
    batchKey: base.batchKey,
    positions: [0],
    rows: [{ ...rows[0]!, status: "unavailable" as const, rawStatus: "取引中" }],
  };
  const unavailablePreview = await preview(single);
  const unavailableChoice = [{ ...choices(unavailablePreview)[0]!, confirmStatus: true }];
  const unavailable = await app.inject({
    method: "POST",
    url: path,
    headers,
    payload: { ...single, expectations: unavailableChoice },
  });
  assert.equal(unavailable.statusCode, 200, unavailable.body);
  const stopped = { ...single, rows: [{ ...single.rows[0]!, rawStatus: "出品停止" }] };
  const stoppedBefore = await preview(stopped);
  assert.equal(stoppedBefore[0]?.previousStatus, "unavailable");
  assert.equal(stoppedBefore[0]?.previousRawStatus, "取引中");
  const stoppedResult = await app.inject({
    method: "POST",
    url: path,
    headers,
    payload: { ...stopped, expectations: [{ ...choices(stoppedBefore)[0]!, confirmStatus: true }] },
  });
  assert.equal(stoppedResult.statusCode, 200, stoppedResult.body);
  assert.equal((await preview(stopped))[0]?.previousRawStatus, "出品停止");
  const impossible = {
    ...single,
    rows: [{ ...single.rows[0]!, status: "transaction_completed", rawStatus: "販売されていない" }],
    expectations: [{ ...unavailableChoice[0], confirmOwnCompleted: true }],
  };
  assert.equal(
    (await app.inject({ method: "POST", url: path, headers, payload: impossible })).statusCode,
    400,
  );
  const completed = {
    ...single,
    rows: [{ ...single.rows[0]!, status: "transaction_completed" as const, rawStatus: "取引完了" }],
  };
  const completedBefore = await preview(completed);
  const completeResult = await app.inject({
    method: "POST",
    url: path,
    headers,
    payload: {
      ...completed,
      expectations: [
        { ...choices(completedBefore)[0]!, confirmStatus: true, confirmOwnCompleted: true },
      ],
    },
  });
  assert.equal(completeResult.statusCode, 200, completeResult.body);
  assert.equal((await preview(completed))[0]?.previousCompletedOwnListingConfirmed, true);
  const sales = await p0.salesCheck(workspaceId, skuId, actor);
  assert.equal(sales.latestListing?.priceYen, 2000);
  assert.equal(sales.latestListing?.priceSource, "import");
  assert.equal(sales.latestListing?.status, "transaction_completed");
  assert.equal(sales.latestListing?.completedOwnListingConfirmed, true);

  const photoId = randomUUID();
  const photoPath = `/v1/workspaces/${workspaceId}/skus/${skuId}/listing-supplemental-photos`;
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==",
    "base64",
  );
  const upload = await app.inject({
    method: "POST",
    url: `${photoPath}?assetId=${photoId}&role=front&humanConfirmed=true`,
    headers: { ...headers, "content-type": "image/png" },
    payload: png,
  });
  assert.equal(upload.statusCode, 201, upload.body);
  const uploadedAgain = await app.inject({
    method: "POST",
    url: `${photoPath}?assetId=${photoId}&role=front&humanConfirmed=true`,
    headers: { ...headers, "content-type": "image/png" },
    payload: png,
  });
  assert.equal(uploadedAgain.statusCode, 201, uploadedAgain.body);
  const photoSummary = await app.inject({ url: photoPath });
  assert.deepEqual(photoSummary.json<{ missingRoles: string[] }>().missingRoles, [
    "back",
    "brand_tag",
    "care_label",
  ]);
  const read = await app.inject({ url: `${photoPath}/${photoId}/content` });
  assert.equal(read.statusCode, 200, read.body);
  assert.equal(read.headers["cache-control"], "private, no-store");
  const [photoCounts] = await admin<Array<{ evidence: number; additional: number }>>`select
    (select count(*)::integer from media_asset where workspace_id=${workspaceId}) evidence,
    (select count(*)::integer from listing_supplemental_photo where workspace_id=${workspaceId}) additional`;
  assert.deepEqual({ ...photoCounts }, { evidence: 0, additional: 1 });

  const secondSku = randomUUID();
  await admin`insert into product_sku(workspace_id,id,sku_code,title) values (${workspaceId},${secondSku},'FAKE-2','架空の上着')`;
  await admin`insert into published_product_page(workspace_id, sku_id, sales_channel_key, sales_channel_name, product_id, product_url, confirmed_by, idempotency_key, payload_hash)
    values (${workspaceId},${secondSku},'mercari','メルカリ','m000000002','https://jp.mercari.com/item/m000000002',${identityId},${randomUUID()},${"d".repeat(64)})`;
  const remaining = await app.inject({ url: path });
  assert.equal(remaining.statusCode, 200, remaining.body);
  assert.equal(remaining.json<{ drafts: MercariImportRow[] }>().drafts.length, 1);
  assert.equal(remaining.json<{ drafts: MercariImportRow[] }>().drafts[0]?.productId, null);

  const twins = { batchKey: "e".repeat(64), positions: [0, 1], rows: [rows[1]!, rows[1]!] };
  const twinPreview = await preview(twins);
  const twinSave = await app.inject({
    method: "POST",
    url: path,
    headers,
    payload: { ...twins, expectations: choices(twinPreview) },
  });
  assert.equal(twinSave.statusCode, 200, twinSave.body);
  assert.equal(twinSave.json<{ saved: number }>().saved, 2);
  const twinsAgain = await preview(twins);
  const twinReplay = await app.inject({
    method: "POST",
    url: path,
    headers,
    payload: { ...twins, expectations: choices(twinsAgain) },
  });
  assert.equal(twinReplay.statusCode, 200, twinReplay.body);
  assert.equal(twinReplay.json<{ saved: number }>().saved, 0);

  const forgedUnavailable = {
    ...single,
    rows: [{ ...single.rows[0]!, rawStatus: "売却済み" }],
    expectations: [{ ...unavailableChoice[0], confirmOwnCompleted: true }],
  };
  assert.equal(
    (await app.inject({ method: "POST", url: path, headers, payload: forgedUnavailable }))
      .statusCode,
    400,
  );

  // Revocation commits while preview waits for the membership lock.
  let release!: () => void;
  let locked!: () => void;
  const lockedSignal = new Promise<void>((resolve) => {
    locked = resolve;
  });
  const releaseSignal = new Promise<void>((resolve) => {
    release = resolve;
  });
  const revoke = admin.begin(async (sql) => {
    await sql`update workspace_membership set active=false where workspace_id=${workspaceId} and identity_id=${identityId}`;
    locked();
    await releaseSignal;
  });
  await lockedSignal;
  const pending = app.inject({ method: "POST", url: `${path}/preview`, headers, payload: single });
  await new Promise((resolve) => setTimeout(resolve, 100));
  release();
  await revoke;
  assert.equal((await pending).statusCode, 403);

  await admin`update workspace_membership set active=true where workspace_id=${workspaceId} and identity_id=${identityId}`;
  let releasePilot!: () => void;
  let pilotLocked!: () => void;
  const pilotLockedSignal = new Promise<void>((resolve) => {
    pilotLocked = resolve;
  });
  const releasePilotSignal = new Promise<void>((resolve) => {
    releasePilot = resolve;
  });
  const startPilot = admin.begin(async (sql) => {
    await sql`select pg_advisory_xact_lock(hashtext(${`pilot:${workspaceId}`}))`;
    await sql`insert into pilot_run(workspace_id, protocol_version, commit_sha, migration_version,
      platform, browser, viewport, actor_id, warmup_completed_at)
      values (${workspaceId}, 'listing_prep_pilot_v1.0.0', ${"f".repeat(40)}, '0023',
        'fixture', 'fixture', '390x844', ${identityId}, statement_timestamp())`;
    pilotLocked();
    await releasePilotSignal;
  });
  await pilotLockedSignal;
  const pendingPilot = app.inject({
    method: "POST",
    url: `${path}/preview`,
    headers,
    payload: single,
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  releasePilot();
  await startPilot;
  assert.equal((await pendingPilot).statusCode, 409);

  // A separate synthetic evidence original supplies the existing restore test's
  // baseline, alongside the supplemental original created through the API.
  const evidenceId = randomUUID();
  const evidenceKey = `workspaces/${workspaceId}/originals/${evidenceId}.png`;
  const evidence = await store.saveOriginal(evidenceKey, png);
  await admin`insert into media_asset(workspace_id,id,sku_id,role,original_sha256,original_storage_key,
    mime_type,size_bytes,width,height,created_by) values (${workspaceId},${evidenceId},${skuId},'back',
    ${evidence.sha256},${evidenceKey},'image/png',${evidence.sizeBytes},1,1,${identityId})`;
  await admin`insert into inventory_unit(workspace_id,sku_id,inventory_number)
    values (${workspaceId},${skuId},public.app_append_code_check_digit('INV-000001'))`;
  process.stdout.write(
    "mercari-import-postgres-integration: PASS (anonymous fixture, matching, concurrent replays, idless drafts, confirmed status, existing sales view, additional private photo, membership revocation, concurrent pilot start)\n",
  );
} finally {
  await app.close();
  await admin.end({ timeout: 5 });
}
