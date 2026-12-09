import { describe, expect, it } from "vitest";
import {
  mercariDraftSchema,
  mercariPreviewRequestSchema,
  mercariSaveRequestSchema,
  listingSupplementalPhotoUploadQuerySchema,
} from "./mercari-import.js";

const row = {
  productId: "m000000001",
  productUrl: "https://jp.mercari.com/item/m000000001",
  title: "架空のシャツ",
  priceYen: 0,
  condition: null,
  status: "active" as const,
  rawStatus: "出品中",
  description: null,
  photoUrls: ["https://images.example.test/photo.jpg?size=1"],
};
const batch = { batchKey: "a".repeat(64), positions: [0], rows: [row] };
const choice = {
  revision: "b".repeat(64),
  confirmPrice: true,
  confirmCondition: false,
  confirmStatus: false,
  confirmOwnCompleted: false,
};

describe("Mercari import boundary", () => {
  it("accepts only extracted fields and distinguishes zero from missing", () => {
    expect(mercariPreviewRequestSchema.parse(batch).rows[0]?.priceYen).toBe(0);
    expect(
      mercariPreviewRequestSchema.parse({ ...batch, rows: [{ ...row, priceYen: null }] }).rows[0]
        ?.priceYen,
    ).toBeNull();
    expect(mercariPreviewRequestSchema.safeParse({ ...batch, raw: "住所：架空" }).success).toBe(
      false,
    );
    expect(
      mercariPreviewRequestSchema.safeParse({ ...batch, rows: [{ ...row, buyer: "架空" }] })
        .success,
    ).toBe(false);
  });

  it("rejects invalid identifiers, prices, unsafe photo URLs and duplicate positions or IDs", () => {
    for (const candidate of [
      { ...row, productId: "m123" },
      { ...row, productUrl: "https://jp.mercari.com/item/m000000002" },
      { ...row, productUrl: "https://jp.mercari.com/item/m000000001?secret=1" },
      { ...row, priceYen: -1 },
      { ...row, priceYen: 1.2 },
      { ...row, photoUrls: ["http://images.example.test/photo.jpg"] },
      { ...row, photoUrls: [["https://user", ":", "pass", "@images.example.test/a"].join("")] },
    ]) {
      expect(mercariPreviewRequestSchema.safeParse({ ...batch, rows: [candidate] }).success).toBe(
        false,
      );
    }
    expect(
      mercariPreviewRequestSchema.safeParse({
        ...batch,
        positions: [0, 0],
        rows: [row, { ...row, productId: null, productUrl: null }],
      }).success,
    ).toBe(false);
    expect(
      mercariPreviewRequestSchema.safeParse({ ...batch, positions: [0, 1], rows: [row, row] })
        .success,
    ).toBe(false);
    expect(
      mercariPreviewRequestSchema.safeParse({
        ...batch,
        positions: [0, 1],
        rows: [
          { ...row, productId: null, productUrl: null },
          { ...row, productId: null, productUrl: null },
        ],
      }).success,
    ).toBe(true);
  });

  it("requires explicit confirmation of one's own completed transaction", () => {
    const completed = { ...row, status: "transaction_completed" as const, rawStatus: "取引完了" };
    expect(
      mercariSaveRequestSchema.safeParse({
        ...batch,
        rows: [completed],
        expectations: [{ ...choice, confirmStatus: true }],
      }).success,
    ).toBe(false);
    expect(
      mercariSaveRequestSchema.safeParse({
        ...batch,
        rows: [completed],
        expectations: [{ ...choice, confirmStatus: true, confirmOwnCompleted: true }],
      }).success,
    ).toBe(true);
    expect(
      mercariSaveRequestSchema.safeParse({ ...batch, rows: [completed], expectations: [choice] })
        .success,
    ).toBe(true);
    expect(
      mercariDraftSchema.parse({ ...completed, completedOwnListingConfirmed: false })
        .completedOwnListingConfirmed,
    ).toBe(false);
    for (const rawStatus of ["販売されていない", "SOLD", null]) {
      expect(
        mercariSaveRequestSchema.safeParse({
          ...batch,
          rows: [{ ...completed, rawStatus }],
          expectations: [{ ...choice, confirmStatus: true, confirmOwnCompleted: true }],
        }).success,
      ).toBe(false);
    }
    expect(
      mercariSaveRequestSchema.safeParse({
        ...batch,
        rows: [{ ...row, status: "unavailable", rawStatus: "売却済み" }],
        expectations: [{ ...choice, confirmStatus: true }],
      }).success,
    ).toBe(false);
  });

  it("retains an ambiguous status as an unconfirmed draft", () => {
    expect(
      mercariPreviewRequestSchema.safeParse({
        ...batch,
        rows: [
          {
            ...row,
            productId: null,
            productUrl: null,
            title: null,
            priceYen: null,
            status: "unknown",
            rawStatus: "SOLD",
            photoUrls: [],
          },
        ],
      }).success,
    ).toBe(true);
  });

  it("requires explicit photo choice and a supported image role", () => {
    const valid = {
      assetId: "86666666-6666-4666-8666-666666666666",
      role: "front",
      humanConfirmed: "true",
    };
    expect(listingSupplementalPhotoUploadQuerySchema.safeParse(valid).success).toBe(true);
    expect(
      listingSupplementalPhotoUploadQuerySchema.safeParse({ ...valid, role: "other" }).success,
    ).toBe(false);
    expect(
      listingSupplementalPhotoUploadQuerySchema.safeParse({ ...valid, humanConfirmed: "false" })
        .success,
    ).toBe(false);
  });
});
