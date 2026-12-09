import { createHash } from "node:crypto";
import postgres from "postgres";
import {
  listingPrepPilotProtocolVersion,
  type MercariDraft,
  type MercariImportRow,
  type MercariPreviewRequest,
  type MercariPreviewResponse,
  type MercariSaveRequest,
} from "@resale/contracts";
import { RepositoryError, type RequestActor } from "./repository.js";

type Tx = postgres.TransactionSql;
type Choice = MercariSaveRequest["expectations"][number];
type Match = MercariPreviewResponse["rows"][number];
type DraftRecord = {
  version: number;
  product_id: string | null;
  product_url: string | null;
  title: string | null;
  price_yen: number | null;
  item_condition: string | null;
  status: MercariImportRow["status"];
  raw_status: string | null;
  description: string | null;
  photo_urls: string[];
  completed_own_listing_confirmed: boolean;
};
type Snapshot = { draft: DraftRecord | undefined; match: Match };

export interface MercariImportRepository {
  list(workspaceId: string, actor: RequestActor): Promise<{ drafts: MercariDraft[] }>;
  preview(
    workspaceId: string,
    actor: RequestActor,
    input: MercariPreviewRequest,
  ): Promise<MercariPreviewResponse>;
  save(
    workspaceId: string,
    actor: RequestActor,
    input: MercariSaveRequest,
  ): Promise<{ saved: number }>;
  close(): Promise<void>;
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}
function importKey(row: MercariImportRow, batch: string, position: number): string {
  return row.productId ?? `paste:${batch}:${position}`;
}
function draftRow(record: DraftRecord): MercariDraft {
  return {
    productId: record.product_id,
    productUrl: record.product_url,
    title: record.title,
    priceYen: record.price_yen,
    condition: record.item_condition,
    status: record.status,
    rawStatus: record.raw_status,
    description: record.description,
    photoUrls: record.photo_urls,
    completedOwnListingConfirmed: record.completed_own_listing_confirmed,
  };
}

async function authorize(sql: Tx, workspaceId: string, actor: RequestActor): Promise<void> {
  if (actor.workspaceId && actor.workspaceId.toLowerCase() !== workspaceId)
    throw new RepositoryError("forbidden", "Workspace unavailable");
  await sql`select set_config('app.workspace_id', ${workspaceId}, true)`;
  // The membership trigger uses this same lock to serialize role changes.
  await sql`select pg_advisory_xact_lock(hashtextextended(${workspaceId}, 0))`;
  const allowed = await sql<Array<{ role: string }>>`
    select role from workspace_membership where workspace_id = ${workspaceId}
      and identity_id = ${actor.identityId} and active and role in ('owner', 'inventory_manager')
  `;
  if (!allowed[0]) throw new RepositoryError("forbidden", "Management role required");
}

async function requireNoActivePilot(sql: Tx, workspaceId: string): Promise<void> {
  // Serialize the check with the existing pilot-start operation.
  await sql`select pg_advisory_xact_lock(hashtext(${`pilot:${workspaceId}`}))`;
  const active = await sql<Array<{ id: string }>>`
    select id from pilot_run where workspace_id = ${workspaceId} and state = 'active'
      and protocol_version in ('listing_prep_pilot_v1.0.0', ${listingPrepPilotProtocolVersion}) limit 1
  `;
  if (active[0]) throw new RepositoryError("conflict", "Import is disabled during the pilot");
}

async function lockKeysAndSkus(
  sql: Tx,
  workspaceId: string,
  input: MercariPreviewRequest,
): Promise<string[]> {
  const keys = input.rows.map((row, i) => importKey(row, input.batchKey, input.positions[i]!));
  for (const key of [...keys].sort()) {
    await sql`select pg_advisory_xact_lock(hashtext(${workspaceId}), hashtext(${"mercari-import:" + key}))`;
  }
  const ids = input.rows.flatMap((row) => (row.productId ? [row.productId] : []));
  const skuRows = ids.length
    ? await sql<Array<{ sku_id: string }>>`
        select sku_id from published_product_page where workspace_id = ${workspaceId}
          and sales_channel_key = 'mercari' and product_id in ${sql(ids)}
      `
    : [];
  for (const skuId of [...new Set(skuRows.map((record) => record.sku_id))].sort()) {
    await sql`select pg_advisory_xact_lock(hashtext(${workspaceId}), hashtext(${skuId}))`;
  }
  return keys;
}

async function lookup(
  sql: Tx,
  workspaceId: string,
  key: string,
  row: MercariImportRow,
): Promise<Snapshot> {
  const draft = (
    await sql<DraftRecord[]>`
      select version, product_id, product_url, title, price_yen, item_condition, status,
        raw_status, description, photo_urls, completed_own_listing_confirmed
      from mercari_import_draft_revision where workspace_id = ${workspaceId} and import_key = ${key}
      order by version desc limit 1
    `
  )[0];
  const page = row.productId
    ? (
        await sql<Array<{ sku_id: string; has_photo: boolean }>>`
          select page.sku_id,
            (exists(select 1 from media_asset media where media.workspace_id = page.workspace_id
              and media.sku_id = page.sku_id and media.role in ('front','back','brand_tag','care_label','flaw'))
            or exists(select 1 from listing_supplemental_photo extra where extra.workspace_id = page.workspace_id
              and extra.sku_id = page.sku_id)) as has_photo
          from published_product_page page where page.workspace_id = ${workspaceId}
            and page.sales_channel_key = 'mercari' and page.product_id = ${row.productId}
        `
      )[0]
    : undefined;
  let previousPriceYen: number | null = draft?.price_yen ?? null;
  let previousPriceSource: "import" | "sales_check" | null =
    draft?.price_yen != null ? "import" : null;
  let previousPriceCheckedOn: string | null = null;
  let previousCondition: string | null = draft?.item_condition ?? null;
  let previousStatus: MercariImportRow["status"] | null = draft?.status ?? null;
  let previousRawStatus: string | null = draft?.raw_status ?? null;
  let previousCompletedOwnListingConfirmed: boolean | null =
    draft?.completed_own_listing_confirmed ?? null;
  let priceToken: string | null = null;
  let conditionVersion: number | null = null;
  let statusVersion: number | null = null;

  if (page) {
    const price = (
      await sql<
        Array<{
          price_yen: number;
          source: "import" | "sales_check";
          checked_on: string | null;
          token: string;
        }>
      >`
        select price_yen, source, checked_on, token from (
          select price_yen, saved_at, 'import'::text as source, null::text as checked_on,
            'import:' || version::text as token
          from mercari_listing_observation where workspace_id = ${workspaceId} and sku_id = ${page.sku_id}
            and price_yen is not null
          union all
          select current_price_yen as price_yen, saved_at, 'sales_check'::text as source,
            checked_on::text, 'sales:' || id::text as token
          from sales_check_observation where workspace_id = ${workspaceId} and sku_id = ${page.sku_id}
            and current_price_yen is not null
        ) prices order by saved_at desc, token desc limit 1
      `
    )[0];
    const condition = (
      await sql<Array<{ item_condition: string; version: number }>>`
        select item_condition, version from mercari_listing_observation
        where workspace_id = ${workspaceId} and sku_id = ${page.sku_id} and item_condition is not null
        order by version desc limit 1
      `
    )[0];
    const status = (
      await sql<
        Array<{
          status: MercariImportRow["status"];
          raw_status: string | null;
          completed_own_listing_confirmed: boolean;
          version: number;
        }>
      >`
        select status, raw_status, completed_own_listing_confirmed, version from mercari_listing_observation
        where workspace_id = ${workspaceId} and sku_id = ${page.sku_id} and status is not null
        order by version desc limit 1
      `
    )[0];
    previousPriceYen = price?.price_yen ?? null;
    previousPriceSource = price?.source ?? null;
    previousPriceCheckedOn = price?.checked_on ?? null;
    previousCondition = condition?.item_condition ?? null;
    previousStatus = status?.status ?? null;
    previousRawStatus = status?.raw_status ?? null;
    previousCompletedOwnListingConfirmed = status?.completed_own_listing_confirmed ?? null;
    priceToken = price?.token ?? null;
    conditionVersion = condition?.version ?? null;
    statusVersion = status?.version ?? null;
  }
  const match: Match = {
    exists: Boolean(draft),
    skuId: page?.sku_id ?? null,
    hasPhoto: page ? page.has_photo : null,
    previousPriceYen,
    previousPriceSource,
    previousPriceCheckedOn,
    previousCondition,
    previousStatus,
    previousRawStatus,
    previousCompletedOwnListingConfirmed,
    revision: hash([
      workspaceId,
      key,
      row,
      draft?.version ?? 0,
      page?.sku_id ?? null,
      priceToken,
      conditionVersion,
      statusVersion,
    ]),
  };
  return { draft, match };
}

/** Keep previously entered draft information when the new paste omits it. */
export function nextDraft(
  row: MercariImportRow,
  existing: MercariDraft | undefined,
  choice: Choice,
): MercariDraft {
  if (!existing) {
    return {
      ...row,
      completedOwnListingConfirmed:
        row.status === "transaction_completed" &&
        choice.confirmStatus &&
        choice.confirmOwnCompleted,
    };
  }
  const takeStatus = choice.confirmStatus && row.status !== "unknown";
  return {
    productId: existing.productId,
    productUrl: existing.productUrl ?? row.productUrl,
    title: existing.title ?? row.title,
    priceYen: choice.confirmPrice && row.priceYen !== null ? row.priceYen : existing.priceYen,
    condition:
      choice.confirmCondition && row.condition !== null ? row.condition : existing.condition,
    status: takeStatus ? row.status : existing.status,
    rawStatus: takeStatus ? row.rawStatus : existing.rawStatus,
    description: existing.description ?? row.description,
    photoUrls: existing.photoUrls.length ? existing.photoUrls : row.photoUrls,
    completedOwnListingConfirmed: takeStatus
      ? row.status === "transaction_completed" && choice.confirmOwnCompleted
      : existing.completedOwnListingConfirmed,
  };
}

export class PostgresMercariImportRepository implements MercariImportRepository {
  private readonly sql: postgres.Sql;
  constructor(databaseUrl: string, sql?: postgres.Sql) {
    this.sql = sql ?? postgres(databaseUrl, { max: 4, idle_timeout: 20, connect_timeout: 10 });
  }
  async close(): Promise<void> {
    await this.sql.end({ timeout: 5 });
  }
  async list(workspace: string, actor: RequestActor): Promise<{ drafts: MercariDraft[] }> {
    const workspaceId = workspace.toLowerCase();
    try {
      return await this.sql.begin(async (sql) => {
        await authorize(sql, workspaceId, actor);
        const records = await sql<DraftRecord[]>`
          select version, product_id, product_url, title, price_yen, item_condition, status,
            raw_status, description, photo_urls, completed_own_listing_confirmed
          from (select distinct on (import_key) * from mercari_import_draft_revision draft
            where workspace_id = ${workspaceId} and not exists (
              select 1 from published_product_page page where page.workspace_id = draft.workspace_id
                and page.sales_channel_key = 'mercari' and page.product_id = draft.product_id
            ) order by import_key, version desc) latest
          order by saved_at desc, import_key
        `;
        return { drafts: records.map(draftRow) };
      });
    } catch (error) {
      return repositoryError(error);
    }
  }
  async preview(
    workspace: string,
    actor: RequestActor,
    input: MercariPreviewRequest,
  ): Promise<MercariPreviewResponse> {
    const workspaceId = workspace.toLowerCase();
    try {
      // READ COMMITTED lets membership revocations committed while waiting for
      // the workspace lock take effect before any protected rows are read.
      return await this.sql.begin(async (sql) => {
        await authorize(sql, workspaceId, actor);
        await requireNoActivePilot(sql, workspaceId);
        const keys = await lockKeysAndSkus(sql, workspaceId, input);
        const rows: Match[] = [];
        for (const [i, row] of input.rows.entries()) {
          rows.push((await lookup(sql, workspaceId, keys[i]!, row)).match);
        }
        return { rows };
      });
    } catch (error) {
      return repositoryError(error);
    }
  }
  async save(
    workspace: string,
    actor: RequestActor,
    input: MercariSaveRequest,
  ): Promise<{ saved: number }> {
    const workspaceId = workspace.toLowerCase();
    try {
      return await this.sql.begin(async (sql) => {
        await authorize(sql, workspaceId, actor);
        await requireNoActivePilot(sql, workspaceId);
        const keys = await lockKeysAndSkus(sql, workspaceId, input);
        let saved = 0;
        for (const [i, row] of input.rows.entries()) {
          const key = keys[i]!;
          const choice = input.expectations[i]!;
          const operationHash = hash([actor.identityId, key, row, choice]);
          const prior = await lookup(sql, workspaceId, key, row);
          if (prior.match.skuId) {
            const skuId = prior.match.skuId;
            const replay = await sql<Array<{ version: number }>>`
              select version from mercari_listing_observation where workspace_id = ${workspaceId}
                and sku_id = ${skuId} and operation_hash = ${operationHash}
            `;
            if (replay[0]) continue;
            if (prior.match.revision !== choice.revision)
              throw new RepositoryError("conflict", "Preview changed; compare again");
            const price =
              choice.confirmPrice &&
              row.priceYen !== null &&
              row.priceYen !== prior.match.previousPriceYen
                ? row.priceYen
                : null;
            const condition =
              choice.confirmCondition &&
              row.condition !== null &&
              row.condition !== prior.match.previousCondition
                ? row.condition
                : null;
            const status =
              choice.confirmStatus &&
              row.status !== "unknown" &&
              (row.status !== prior.match.previousStatus ||
                row.rawStatus !== prior.match.previousRawStatus)
                ? row.status
                : null;
            if (status === "transaction_completed" && !choice.confirmOwnCompleted)
              throw new RepositoryError(
                "conflict",
                "Confirm the completed transaction in your own listing",
              );
            if (price === null && condition === null && status === null) continue;
            const versions = await sql<Array<{ version: number }>>`
              select coalesce(max(version), 0)::integer as version from mercari_listing_observation
              where workspace_id = ${workspaceId} and sku_id = ${skuId}
            `;
            await sql`
              insert into mercari_listing_observation (workspace_id, sku_id, version, operation_hash,
                price_yen, item_condition, status, raw_status, completed_own_listing_confirmed, confirmed_by)
              values (${workspaceId}, ${skuId}, ${(versions[0]?.version ?? 0) + 1}, ${operationHash},
                ${price}, ${condition}, ${status}, ${status ? row.rawStatus : null},
                ${status === "transaction_completed"}, ${actor.identityId})
            `;
            await audit(
              sql,
              workspaceId,
              actor,
              skuId,
              "product_sku",
              "listing.import.observation_confirmed",
            );
          } else {
            const replay = await sql<Array<{ version: number }>>`
              select version from mercari_import_draft_revision where workspace_id = ${workspaceId}
                and import_key = ${key} and operation_hash = ${operationHash}
            `;
            if (replay[0]) continue;
            if (prior.match.revision !== choice.revision)
              throw new RepositoryError("conflict", "Preview changed; compare again");
            const old = prior.draft ? draftRow(prior.draft) : undefined;
            const next = nextDraft(row, old, choice);
            if (old && JSON.stringify(old) === JSON.stringify(next)) continue;
            const created = await sql<Array<{ id: string }>>`
              insert into mercari_import_draft_revision (workspace_id, import_key, version,
                operation_hash, product_id, product_url, title, price_yen, item_condition, status,
                raw_status, description, photo_urls, completed_own_listing_confirmed, confirmed_by)
              values (${workspaceId}, ${key}, ${(prior.draft?.version ?? 0) + 1}, ${operationHash},
                ${next.productId}, ${next.productUrl}, ${next.title}, ${next.priceYen}, ${next.condition},
                ${next.status}, ${next.rawStatus}, ${next.description}, ${next.photoUrls},
                ${next.completedOwnListingConfirmed}, ${actor.identityId}) returning id
            `;
            if (!created[0]) throw new RepositoryError("database_error", "Draft was not saved");
            await audit(
              sql,
              workspaceId,
              actor,
              created[0].id,
              "mercari_import_draft_revision",
              "listing.import.draft_saved",
            );
          }
          saved++;
        }
        return { saved };
      });
    } catch (error) {
      return repositoryError(error);
    }
  }
}

async function audit(
  sql: Tx,
  workspaceId: string,
  actor: RequestActor,
  targetId: string,
  targetType: string,
  action: string,
) {
  const confirmed = targetType === "product_sku";
  await sql`
    insert into audit_event (workspace_id, actor_id, action, target_type, target_id,
      field_names, redacted_changes, reference_ids, reason_code, approved_by)
    values (${workspaceId}, ${actor.identityId}, ${action}, ${targetType}, ${targetId},
      ${[confirmed ? "listing_observation" : "listing_draft"]},
      ${sql.json({ after: { status: confirmed ? "human_confirmed" : "draft_saved" } })},
      array[${targetId}::uuid], ${confirmed ? "official_page_human_checked" : "import_draft_saved"},
      ${confirmed ? actor.identityId : null})
  `;
}

function repositoryError(error: unknown): never {
  if (error instanceof RepositoryError) throw error;
  throw new RepositoryError("database_error", "The import could not be processed");
}
