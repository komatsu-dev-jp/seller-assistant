import { createHash } from "node:crypto";
import type postgres from "postgres";
import { describe, expect, it, vi } from "vitest";

import type { PrivateMediaStore } from "./local-media-store.js";
import { PostgresListingSupplementalPhotos } from "./listing-supplemental-photos.js";

const workspaceId = "81111111-1111-4111-8111-111111111111";
const otherWorkspaceId = "82222222-2222-4222-8222-222222222222";
const skuId = "83333333-3333-4333-8333-333333333333";
const otherSkuId = "84444444-4444-4444-8444-444444444444";
const actor = { identityId: "85555555-5555-4555-8555-555555555555", workspaceId };
const assetId = "86666666-6666-4666-8666-666666666666";
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==",
  "base64",
);
const changedPng = Buffer.concat([
  png.subarray(0, -12),
  Buffer.from([0, 0, 0, 1, 0x74, 0x45, 0x58, 0x74, 0x78, 0, 0, 0, 0]),
  png.subarray(-12),
]);

interface Row {
  id: string;
  workspace_id: string;
  sku_id: string;
  role: string;
  original_sha256: string;
  original_storage_key: string;
  mime_type: string;
  size_bytes: number;
  width: number;
  height: number;
  created_at: Date;
}

/** A query-boundary fake: no live user data and no production database. */
function fixture() {
  const rows: Row[] = [];
  const audits: unknown[][] = [];
  const files = new Map<string, Buffer>();
  let managementAllowed = true;
  let registeredSku = true;
  let auditFails = false;
  const evidenceRoles = ["front", "care_label"];
  const sql = Object.assign(
    async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
      const query = strings.join("?").replace(/\s+/gu, " ").trim();
      if (query.startsWith("select set_config") || query.startsWith("select pg_advisory"))
        return [];
      if (query.startsWith("select role from workspace_membership")) {
        return managementAllowed ? [{ role: "owner" }] : [];
      }
      if (query.startsWith("select sku_id from published_product_page")) {
        return registeredSku && values[0] === workspaceId && values[1] === skuId
          ? [{ sku_id: skuId }]
          : [];
      }
      if (query.startsWith("select distinct role from media_asset")) {
        return evidenceRoles.map((role) => ({ role }));
      }
      if (query.startsWith("select id, workspace_id, sku_id, role")) {
        return rows.filter(
          (row) =>
            row.workspace_id === values[0] &&
            (query.includes("and id = ?")
              ? query.includes("and sku_id = ?")
                ? row.sku_id === values[1] && row.id === values[2]
                : row.id === values[1]
              : row.sku_id === values[1]),
        );
      }
      if (query.startsWith("insert into listing_supplemental_photo")) {
        const row: Row = {
          workspace_id: values[0] as string,
          id: values[1] as string,
          sku_id: values[2] as string,
          role: values[3] as string,
          original_sha256: values[4] as string,
          original_storage_key: values[5] as string,
          mime_type: values[6] as string,
          size_bytes: values[7] as number,
          width: values[8] as number,
          height: values[9] as number,
          created_at: new Date("2026-12-08T00:00:00.000Z"),
        };
        rows.push(row);
        return [row];
      }
      if (query.startsWith("insert into audit_event")) {
        if (auditFails) {
          auditFails = false;
          throw new Error("Injected audit failure");
        }
        audits.push(values);
        return [];
      }
      throw new Error(`Unexpected fake query: ${query}`);
    },
    {
      begin: async (callback: (transaction: unknown) => Promise<unknown>) => {
        const rowCount = rows.length;
        const auditCount = audits.length;
        try {
          return await callback(sql);
        } catch (error) {
          rows.splice(rowCount);
          audits.splice(auditCount);
          throw error;
        }
      },
      json: (value: unknown) => value,
      end: async () => {},
    },
  );
  const saveOriginal = vi.fn(async (storageKey: string, bytes: Buffer) => {
    const old = files.get(storageKey);
    if (old && !old.equals(bytes)) throw new Error("Immutable file has different content");
    const created = !old;
    if (created) files.set(storageKey, Buffer.from(bytes));
    return {
      storageKey,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      sizeBytes: bytes.length,
      created,
    };
  });
  const store = { saveOriginal } as unknown as PrivateMediaStore;
  const service = new PostgresListingSupplementalPhotos(
    "unused",
    store,
    sql as unknown as postgres.Sql,
  );
  return {
    rows,
    audits,
    files,
    saveOriginal,
    service,
    evidenceRoles,
    revokeManagement: () => {
      managementAllowed = false;
    },
    revokeRegisteredPage: () => {
      registeredSku = false;
    },
    failNextAudit: () => {
      auditFails = true;
    },
  };
}

describe("post-publication supplemental photos", () => {
  it("reuses private originals, separates capture evidence, and identifies missing photo roles", async () => {
    const f = fixture();
    expect((await f.service.list(workspaceId, skuId, actor)).missingRoles).toEqual([
      "back",
      "brand_tag",
    ]);
    const saved = await f.service.upload(workspaceId, skuId, actor, {
      assetId,
      role: "back",
      bytes: png,
    });
    expect(saved).toEqual({
      assetId,
      workspaceId,
      skuId,
      role: "back",
      mimeType: "image/png",
      sizeBytes: png.length,
      width: 1,
      height: 1,
      createdAt: "2026-12-08T00:00:00.000Z",
    });
    expect([...f.files.keys()]).toEqual([
      `workspaces/${workspaceId}/originals/listing-${assetId}.png`,
    ]);
    const list = await f.service.list(workspaceId, skuId, actor);
    expect(list.missingRoles).toEqual(["brand_tag"]);
    expect(list.photos).toEqual([saved]);
    expect(JSON.stringify(list)).not.toContain("originals/");
    expect(JSON.stringify(list)).not.toContain(f.rows[0]!.original_sha256);
    expect(f.evidenceRoles).toEqual(["front", "care_label"]);
    expect(f.audits).toHaveLength(1);
  });

  it("replays the same photo once and rejects a reused ID with changed role or bytes", async () => {
    const f = fixture();
    const input = { assetId, role: "back" as const, bytes: png };
    const first = await f.service.upload(workspaceId, skuId, actor, input);
    expect(await f.service.upload(workspaceId, skuId, actor, input)).toEqual(first);
    expect(f.rows).toHaveLength(1);
    expect(f.audits).toHaveLength(1);
    await expect(
      f.service.upload(workspaceId, skuId, actor, { ...input, role: "front" }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      f.service.upload(workspaceId, skuId, actor, { ...input, bytes: changedPng }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(f.files.get(`workspaces/${workspaceId}/originals/listing-${assetId}.png`)).toEqual(png);
    expect(f.audits).toHaveLength(1);
  });

  it("does not save any bytes for another workspace, non-manager, or unregistered product", async () => {
    const f = fixture();
    const input = { assetId, role: "front" as const, bytes: png };
    await expect(f.service.upload(otherWorkspaceId, skuId, actor, input)).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(f.service.upload(workspaceId, otherSkuId, actor, input)).rejects.toMatchObject({
      code: "forbidden",
    });
    f.revokeManagement();
    await expect(f.service.upload(workspaceId, skuId, actor, input)).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(f.saveOriginal).not.toHaveBeenCalled();
    expect(f.rows).toHaveLength(0);
  });

  it("rejects broken image input and does not store it", async () => {
    const f = fixture();
    await expect(
      f.service.upload(workspaceId, skuId, actor, {
        assetId,
        role: "front",
        bytes: png.subarray(0, 32),
      }),
    ).rejects.toThrow();
    expect(f.saveOriginal).not.toHaveBeenCalled();
  });

  it("keeps a private original on uncertain failure and permits an identical retry", async () => {
    const f = fixture();
    const input = { assetId, role: "front" as const, bytes: png };
    f.failNextAudit();
    await expect(f.service.upload(workspaceId, skuId, actor, input)).rejects.toMatchObject({
      code: "database_error",
    });
    expect(f.rows).toHaveLength(0);
    expect(f.audits).toHaveLength(0);
    expect(f.files.size).toBe(1);
    const saved = await f.service.upload(workspaceId, skuId, actor, input);
    expect(saved.assetId).toBe(assetId);
    expect(f.files.size).toBe(1);
    expect(f.rows).toHaveLength(1);
    expect(f.audits).toHaveLength(1);
  });

  it("returns a private read descriptor only while the same registered product is authorized", async () => {
    const f = fixture();
    await f.service.upload(workspaceId, skuId, actor, { assetId, role: "front", bytes: png });
    const source = await f.service.readSource(workspaceId, skuId, actor, assetId);
    expect(source).toMatchObject({
      storageKey: `workspaces/${workspaceId}/originals/listing-${assetId}.png`,
      expectedSha256: createHash("sha256").update(png).digest("hex"),
      expectedMimeType: "image/png",
      expectedSizeBytes: png.length,
      expectedWidth: 1,
      expectedHeight: 1,
    });
    f.revokeRegisteredPage();
    await expect(f.service.readSource(workspaceId, skuId, actor, assetId)).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("denies a later read after management membership is revoked", async () => {
    const f = fixture();
    await f.service.upload(workspaceId, skuId, actor, { assetId, role: "front", bytes: png });
    await f.service.readSource(workspaceId, skuId, actor, assetId);
    f.revokeManagement();
    await expect(f.service.readSource(workspaceId, skuId, actor, assetId)).rejects.toMatchObject({
      code: "forbidden",
    });
  });
});
