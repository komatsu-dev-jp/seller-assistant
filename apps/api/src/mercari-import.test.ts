import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { parseMercariListingPaste } from "@resale/domain";
import type { MercariDraft, MercariImportRow } from "@resale/contracts";
import { buildApp } from "./app.js";
import { nextDraft } from "./mercari-import-repository.js";
import type { PrivateMediaStore } from "./local-media-store.js";

const workspaceId = "81111111-1111-4111-8111-111111111111";
const actorId = "82222222-2222-4222-8222-222222222222";
const skuId = "83333333-3333-4333-8333-333333333333";
const assetId = "84444444-4444-4444-8444-444444444444";
const actor = { identityId: actorId, workspaceId };
const text = readFileSync(
  new URL("../../../packages/domain/test-fixtures/mercari-listing-anonymous.txt", import.meta.url),
  "utf8",
);
const parsed = parseMercariListingPaste(text).candidates;
const rows: MercariImportRow[] = parsed.map((item) => ({
  productId: item.productId,
  productUrl: item.productUrl,
  title: item.title,
  priceYen: item.priceYen,
  condition: item.condition,
  status: item.listingStatus,
  rawStatus: item.rawListingStatus,
  description: item.description,
  photoUrls: item.photoUrls,
}));
const payload = { batchKey: "a".repeat(64), positions: [0, 1, 2], rows };
const choice = {
  revision: "b".repeat(64),
  confirmPrice: false,
  confirmCondition: false,
  confirmStatus: false,
  confirmOwnCompleted: false,
};

describe("Mercari import: draft and confirmation semantics", () => {
  it("retains incomplete ID-less drafts and does not infer a confirmed sale", () => {
    expect(rows).toHaveLength(3);
    const idless = nextDraft(rows[1]!, undefined, choice);
    expect(idless).toMatchObject({
      productId: null,
      title: "黒いパンツ",
      completedOwnListingConfirmed: false,
    });
    const completed = nextDraft(rows[2]!, undefined, choice);
    expect(completed).toMatchObject({
      status: "transaction_completed",
      completedOwnListingConfirmed: false,
    });
    expect(
      nextDraft(rows[2]!, undefined, { ...choice, confirmStatus: true, confirmOwnCompleted: true })
        .completedOwnListingConfirmed,
    ).toBe(true);
  });

  it("keeps old values until each change is explicitly confirmed", () => {
    const old: MercariDraft = {
      ...rows[0]!,
      priceYen: 1000,
      condition: "以前の状態",
      status: "unavailable",
      completedOwnListingConfirmed: false,
    };
    const unchanged = nextDraft(rows[0]!, old, choice);
    expect(unchanged).toMatchObject({
      priceYen: 1000,
      condition: "以前の状態",
      status: "unavailable",
    });
    expect(
      nextDraft(rows[0]!, old, { ...choice, confirmPrice: true, confirmCondition: true }),
    ).toMatchObject({ priceYen: 2000, condition: "目立つ傷や汚れなし", status: "unavailable" });
  });
});

describe("Mercari import API boundary", () => {
  it("requires authentication, the same workspace, same-origin writes and strictly parsed input", async () => {
    const list = vi.fn(async () => ({ drafts: [] }));
    const preview = vi.fn(async () => ({ rows: [] }));
    const save = vi.fn(async () => ({ saved: 0 }));
    const app = buildApp({
      authenticate: (headers) => (headers.cookie ? actor : null),
      validateWriteOrigin: (headers) => headers.origin === "http://localhost",
      mercariImportRepository: { list, preview, save, close: async () => {} },
    });
    const url = `/v1/workspaces/${workspaceId}/mercari-imports`;
    const headers = { cookie: "fixture", origin: "http://localhost" };
    try {
      expect((await app.inject({ url })).statusCode).toBe(401);
      expect((await app.inject({ url: url.replace(workspaceId, skuId), headers })).statusCode).toBe(
        403,
      );
      expect((await app.inject({ url, headers })).headers["cache-control"]).toBe(
        "private, no-store",
      );
      expect(
        (
          await app.inject({
            method: "POST",
            url: `${url}/preview`,
            payload,
            headers: { cookie: "fixture" },
          })
        ).statusCode,
      ).toBe(403);
      expect(preview).not.toHaveBeenCalled();
      const rejected = await app.inject({
        method: "POST",
        url,
        headers,
        payload: { ...payload, raw: "個人情報の例" },
      });
      expect(rejected.statusCode).toBe(400);
      expect(rejected.body).not.toContain("個人情報の例");
      expect(save).not.toHaveBeenCalled();
      expect(
        (
          await app.inject({
            method: "POST",
            url,
            headers,
            payload: {
              ...payload,
              expectations: [choice, choice, { ...choice, confirmStatus: true }],
            },
          })
        ).statusCode,
      ).toBe(400);
    } finally {
      await app.close();
    }
  });

  it("rechecks the session after reading an additional photo before returning bytes", async () => {
    let allowed = true;
    const readSource = vi.fn(async () => ({
      storageKey: "fixture",
      expectedSha256: "a".repeat(64),
      expectedMimeType: "image/png" as const,
      expectedSizeBytes: 2,
      expectedWidth: 1,
      expectedHeight: 1,
    }));
    const mediaStore = {
      readSanitizedOriginal: async () => {
        allowed = false;
        return Buffer.from("ok");
      },
    } as unknown as PrivateMediaStore;
    const app = buildApp({
      authenticate: () => (allowed ? actor : null),
      mediaStore,
      listingSupplementalPhotos: {
        readSource,
        list: vi.fn(),
        upload: vi.fn(),
        close: async () => {},
      },
    });
    try {
      const result = await app.inject({
        url: `/v1/workspaces/${workspaceId}/skus/${skuId}/listing-supplemental-photos/${assetId}/content`,
      });
      expect(result.statusCode).toBe(403);
      expect(result.body).not.toBe("ok");
      expect(readSource).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });
});
