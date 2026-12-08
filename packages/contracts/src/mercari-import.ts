import { z } from "zod";
import { mercariListingStatusFromText } from "@resale/domain";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const productId = z.string().regex(/^m[0-9]{9,20}$/u);
const price = z.number().int().min(0).max(2147483647).nullable();
const optionalText = (length: number) => z.string().trim().min(1).max(length).nullable();

export const mercariListingStatusSchema = z.enum([
  "active",
  "unavailable",
  "transaction_completed",
  "unknown",
]);

// Photo addresses are data only: no endpoint or component fetches them.
const photoUrl = z
  .string()
  .max(2048)
  .refine((value) => {
    if (
      value !== value.trim() ||
      [...value].some((character) => {
        const code = character.charCodeAt(0);
        return code <= 32 || code === 127;
      })
    )
      return false;
    try {
      const url = new URL(value);
      return url.protocol === "https:" && !url.username && !url.password && !!url.hostname;
    } catch {
      return false;
    }
  });

export const mercariImportRowSchema = z
  .strictObject({
    productId: productId.nullable(),
    productUrl: z.string().max(2048).nullable(),
    title: optionalText(160),
    priceYen: price,
    condition: optionalText(500),
    status: mercariListingStatusSchema,
    rawStatus: optionalText(120),
    description: optionalText(2000),
    photoUrls: z.array(photoUrl).max(10),
  })
  .refine(
    (row) =>
      row.productUrl === null ||
      (row.productId !== null && row.productUrl === `https://jp.mercari.com/item/${row.productId}`),
    "商品URLと商品IDが一致しません。",
  )
  .refine(
    (row) =>
      row.productId !== null ||
      row.title !== null ||
      row.priceYen !== null ||
      row.condition !== null ||
      row.status !== "unknown" ||
      row.rawStatus !== null ||
      row.description !== null ||
      row.photoUrls.length > 0,
    "取得できた項目がありません。",
  )
  .refine(
    (row) =>
      row.rawStatus === null
        ? row.status === "unknown"
        : mercariListingStatusFromText(row.rawStatus) === row.status,
    "出品状況と入力文言が一致しません。",
  );

const batchSchema = z.strictObject({
  batchKey: digest,
  positions: z.array(z.number().int().min(0).max(999999)).min(1).max(100),
  rows: z.array(mercariImportRowSchema).min(1).max(100),
});
function validPositions(input: z.infer<typeof batchSchema>): boolean {
  const ids = input.rows.flatMap((row) => (row.productId ? [row.productId] : []));
  return (
    input.positions.length === input.rows.length &&
    new Set(input.positions).size === input.positions.length &&
    new Set(ids).size === ids.length
  );
}
const choiceSchema = z.strictObject({
  revision: digest,
  confirmPrice: z.boolean(),
  confirmCondition: z.boolean(),
  confirmStatus: z.boolean(),
  confirmOwnCompleted: z.boolean(),
});

export const mercariPreviewRequestSchema = batchSchema.refine(validPositions);
export const mercariSaveRequestSchema = batchSchema
  .extend({ expectations: z.array(choiceSchema).min(1).max(100) })
  .refine(validPositions)
  .refine((value) => value.rows.length === value.expectations.length)
  .refine((value) =>
    value.rows.every((row, i) => {
      const choice = value.expectations[i];
      return (
        row.status !== "transaction_completed" ||
        !choice?.confirmStatus ||
        choice.confirmOwnCompleted
      );
    }),
  );

export const mercariPreviewResponseSchema = z.strictObject({
  rows: z.array(
    z.strictObject({
      exists: z.boolean(),
      skuId: z.uuid().nullable(),
      hasPhoto: z.boolean().nullable(),
      previousPriceYen: price,
      previousPriceSource: z.enum(["import", "sales_check"]).nullable(),
      previousPriceCheckedOn: z.iso.date().nullable(),
      previousCondition: optionalText(500),
      previousStatus: mercariListingStatusSchema.nullable(),
      previousRawStatus: optionalText(120),
      previousCompletedOwnListingConfirmed: z.boolean().nullable(),
      revision: digest,
    }),
  ),
});
export const mercariDraftSchema = mercariImportRowSchema.safeExtend({
  completedOwnListingConfirmed: z.boolean(),
});
export const mercariListResponseSchema = z.strictObject({ drafts: z.array(mercariDraftSchema) });
export const mercariSaveResponseSchema = z.strictObject({ saved: z.number().int().nonnegative() });

const listingPhotoRoleSchema = z.enum(["front", "back", "brand_tag", "care_label", "flaw"]);
export const listingSupplementalPhotoUploadQuerySchema = z.strictObject({
  assetId: z.uuid(),
  role: listingPhotoRoleSchema,
  humanConfirmed: z.literal("true"),
});
export const listingSupplementalPhotoSchema = z.strictObject({
  assetId: z.uuid(),
  workspaceId: z.uuid(),
  skuId: z.uuid(),
  role: listingPhotoRoleSchema,
  mimeType: z.enum(["image/jpeg", "image/png"]),
  sizeBytes: z
    .number()
    .int()
    .min(1)
    .max(25 * 1024 * 1024),
  width: z.number().int().min(1).max(12000),
  height: z.number().int().min(1).max(12000),
  createdAt: z.iso.datetime(),
});
export const listingSupplementalPhotoSummarySchema = z.strictObject({
  workspaceId: z.uuid(),
  skuId: z.uuid(),
  photos: z.array(listingSupplementalPhotoSchema),
  missingRoles: z.array(listingPhotoRoleSchema),
});

export type MercariImportRow = z.infer<typeof mercariImportRowSchema>;
export type MercariDraft = z.infer<typeof mercariDraftSchema>;
export type MercariPreviewRequest = z.infer<typeof mercariPreviewRequestSchema>;
export type MercariSaveRequest = z.infer<typeof mercariSaveRequestSchema>;
export type MercariPreviewResponse = z.infer<typeof mercariPreviewResponseSchema>;
