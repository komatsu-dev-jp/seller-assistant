import { createHash } from "node:crypto";
import postgres from "postgres";
import { z } from "zod";

import {
  inspectImage,
  stripLocationMetadata,
  type PrivateMediaStore,
  type SanitizedOriginalReadRequest,
} from "./local-media-store.js";
import { RepositoryError, type RequestActor } from "./repository.js";

export const listingPhotoRoles = ["front", "back", "brand_tag", "care_label", "flaw"] as const;
export type ListingPhotoRole = (typeof listingPhotoRoles)[number];
const requiredPhotoRoles: ListingPhotoRole[] = ["front", "back", "brand_tag", "care_label"];
const roleSchema = z.enum(listingPhotoRoles);
const idSchema = z.uuid();

export interface ListingSupplementalPhoto {
  assetId: string;
  workspaceId: string;
  skuId: string;
  role: ListingPhotoRole;
  mimeType: "image/jpeg" | "image/png";
  sizeBytes: number;
  width: number;
  height: number;
  createdAt: string;
}

export interface ListingSupplementalPhotoSummary {
  workspaceId: string;
  skuId: string;
  photos: ListingSupplementalPhoto[];
  missingRoles: ListingPhotoRole[];
}

export interface ListingSupplementalPhotos {
  list(
    workspaceId: string,
    skuId: string,
    actor: RequestActor,
  ): Promise<ListingSupplementalPhotoSummary>;
  upload(
    workspaceId: string,
    skuId: string,
    actor: RequestActor,
    input: { assetId: string; role: ListingPhotoRole; bytes: Buffer },
  ): Promise<ListingSupplementalPhoto>;
  readSource(
    workspaceId: string,
    skuId: string,
    actor: RequestActor,
    assetId: string,
  ): Promise<SanitizedOriginalReadRequest>;
  close(): Promise<void>;
}

interface PhotoRow {
  id: string;
  workspace_id: string;
  sku_id: string;
  role: ListingPhotoRole;
  original_sha256: string;
  original_storage_key: string;
  mime_type: "image/jpeg" | "image/png";
  size_bytes: number;
  width: number;
  height: number;
  created_at: Date;
}

/** Information suitable for an authenticated UI; never expose private paths or content hashes. */
function toPhoto(row: PhotoRow): ListingSupplementalPhoto {
  return {
    assetId: row.id,
    workspaceId: row.workspace_id,
    skuId: row.sku_id,
    role: row.role,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    width: row.width,
    height: row.height,
    createdAt: row.created_at.toISOString(),
  };
}

function validateScope(workspaceId: string, skuId: string, actor: RequestActor): void {
  if (
    !idSchema.safeParse(workspaceId).success ||
    !idSchema.safeParse(skuId).success ||
    !idSchema.safeParse(actor.identityId).success ||
    (actor.workspaceId !== undefined &&
      actor.workspaceId.toLowerCase() !== workspaceId.toLowerCase())
  ) {
    throw new RepositoryError("forbidden", "The workspace or product is unavailable");
  }
}

async function authorize(
  sql: postgres.TransactionSql,
  workspaceId: string,
  skuId: string,
  actor: RequestActor,
): Promise<void> {
  await sql`select set_config('app.workspace_id', ${workspaceId}, true)`;
  // Membership changes use this same transaction-scoped lock in migration 0021.
  // Runtime only has SELECT on workspace_membership, so row-level FOR SHARE
  // would require a privilege it deliberately does not have.
  await sql`select pg_advisory_xact_lock(hashtextextended(${workspaceId.toLowerCase()}, 0))`;
  const membership = await sql<Array<{ role: string }>>`
    select role from workspace_membership
    where workspace_id = ${workspaceId} and identity_id = ${actor.identityId}
      and active and role in ('owner', 'inventory_manager')
  `;
  if (!membership[0]) throw new RepositoryError("forbidden", "Management access is required");
  const page = await sql<Array<{ sku_id: string }>>`
    select sku_id from published_product_page
    where workspace_id = ${workspaceId} and sku_id = ${skuId} and sales_channel_key = 'mercari'
  `;
  if (!page[0]) throw new RepositoryError("forbidden", "The registered product is unavailable");
}

function databaseError(error: unknown): never {
  if (error instanceof RepositoryError) throw error;
  // SQL errors, paths, identifiers and file names are intentionally not returned.
  throw new RepositoryError("database_error", "The additional photo could not be processed");
}

/** Separate, post-publication photo metadata. Existing confirmed capture evidence is not touched. */
export class PostgresListingSupplementalPhotos implements ListingSupplementalPhotos {
  private readonly sql: postgres.Sql;

  constructor(
    databaseUrl: string,
    private readonly mediaStore: PrivateMediaStore,
    sql?: postgres.Sql,
  ) {
    this.sql =
      sql ??
      postgres(databaseUrl, {
        max: 4,
        idle_timeout: 20,
        connect_timeout: 10,
        transform: { undefined: null },
      });
  }

  async list(
    workspaceId: string,
    skuId: string,
    actor: RequestActor,
  ): Promise<ListingSupplementalPhotoSummary> {
    validateScope(workspaceId, skuId, actor);
    try {
      return await this.sql.begin(async (sql) => {
        await authorize(sql, workspaceId, skuId, actor);
        const originals = await sql<Array<{ role: string }>>`
          select distinct role from media_asset
          where workspace_id = ${workspaceId} and sku_id = ${skuId}
            and role in ('front', 'back', 'brand_tag', 'care_label')
        `;
        const rows = await sql<PhotoRow[]>`
          select id, workspace_id, sku_id, role, original_sha256, original_storage_key,
            mime_type, size_bytes, width, height, created_at
          from listing_supplemental_photo
          where workspace_id = ${workspaceId} and sku_id = ${skuId}
          order by created_at, id
        `;
        const present = new Set([
          ...originals.map((row) => row.role),
          ...rows.map((row) => row.role),
        ]);
        return {
          workspaceId: workspaceId.toLowerCase(),
          skuId: skuId.toLowerCase(),
          photos: rows.map(toPhoto),
          missingRoles: requiredPhotoRoles.filter((role) => !present.has(role)),
        };
      });
    } catch (error) {
      return databaseError(error);
    }
  }

  async upload(
    workspaceId: string,
    skuId: string,
    actor: RequestActor,
    input: { assetId: string; role: ListingPhotoRole; bytes: Buffer },
  ): Promise<ListingSupplementalPhoto> {
    validateScope(workspaceId, skuId, actor);
    if (!idSchema.safeParse(input.assetId).success || !roleSchema.safeParse(input.role).success) {
      throw new Error("Invalid additional-photo input");
    }
    if (!Buffer.isBuffer(input.bytes)) throw new Error("Image bytes are required");
    // Reuse the same byte inspection and metadata stripping as existing private photos.
    // The second operation also rejects truncated images before any file is written.
    const inspected = inspectImage(input.bytes);
    stripLocationMetadata(input.bytes, inspected.mimeType);
    const assetId = input.assetId.toLowerCase();
    const canonicalWorkspaceId = workspaceId.toLowerCase();
    const extension = inspected.mimeType === "image/jpeg" ? "jpg" : "png";
    const storageKey = `workspaces/${canonicalWorkspaceId}/originals/listing-${assetId}.${extension}`;
    const hash = createHash("sha256").update(input.bytes).digest("hex");
    try {
      return await this.sql.begin(async (sql) => {
        await authorize(sql, workspaceId, skuId, actor);
        await sql`select pg_advisory_xact_lock(hashtext(${canonicalWorkspaceId}), hashtext(${assetId}))`;
        const existingRows = await sql<PhotoRow[]>`
          select id, workspace_id, sku_id, role, original_sha256, original_storage_key,
            mime_type, size_bytes, width, height, created_at
          from listing_supplemental_photo where workspace_id = ${workspaceId} and id = ${assetId}
        `;
        const existing = existingRows[0];
        if (
          existing &&
          (existing.sku_id !== skuId.toLowerCase() ||
            existing.role !== input.role ||
            existing.original_sha256 !== hash ||
            existing.original_storage_key !== storageKey ||
            existing.mime_type !== inspected.mimeType ||
            existing.size_bytes !== input.bytes.length ||
            existing.width !== inspected.width ||
            existing.height !== inspected.height)
        ) {
          throw new RepositoryError("conflict", "The additional-photo ID has different content");
        }
        const stored = await this.mediaStore.saveOriginal(storageKey, input.bytes);
        if (
          stored.storageKey !== storageKey ||
          stored.sha256 !== hash ||
          stored.sizeBytes !== input.bytes.length
        ) {
          throw new RepositoryError("database_error", "The private photo did not match its input");
        }
        if (existing) return toPhoto(existing);
        const rows = await sql<PhotoRow[]>`
          insert into listing_supplemental_photo (
            workspace_id, id, sku_id, role, original_sha256, original_storage_key,
            mime_type, size_bytes, width, height, created_by
          ) values (
            ${workspaceId}, ${assetId}, ${skuId}, ${input.role}, ${hash}, ${storageKey},
            ${inspected.mimeType}, ${stored.sizeBytes}, ${inspected.width}, ${inspected.height},
            ${actor.identityId}
          ) returning id, workspace_id, sku_id, role, original_sha256, original_storage_key,
            mime_type, size_bytes, width, height, created_at
        `;
        if (!rows[0]) throw new RepositoryError("database_error", "Photo registration failed");
        await sql`
          insert into audit_event (
            workspace_id, actor_id, action, target_type, target_id, field_names,
            redacted_changes, reference_ids, reason_code, approved_by
          ) values (
            ${workspaceId}, ${actor.identityId}, 'listing.supplemental_photo.registered',
            'listing_supplemental_photo', ${assetId}, array['role','mimeType','sizeBytes','width','height'],
            ${sql.json({ after: { status: "registered", role: input.role } })},
            array[${skuId}::uuid], 'server_verified_original_bytes', ${actor.identityId}
          )
        `;
        return toPhoto(rows[0]);
      });
    } catch (error) {
      // Do not remove a newly written file here: a failed COMMIT response may hide a
      // successful database commit. A private orphan is safer than deleting its original.
      return databaseError(error);
    }
  }

  async readSource(
    workspaceId: string,
    skuId: string,
    actor: RequestActor,
    assetId: string,
  ): Promise<SanitizedOriginalReadRequest> {
    validateScope(workspaceId, skuId, actor);
    if (!idSchema.safeParse(assetId).success) {
      throw new RepositoryError("forbidden", "The photo is unavailable");
    }
    try {
      return await this.sql.begin(async (sql) => {
        await authorize(sql, workspaceId, skuId, actor);
        const rows = await sql<PhotoRow[]>`
          select id, workspace_id, sku_id, role, original_sha256, original_storage_key,
            mime_type, size_bytes, width, height, created_at
          from listing_supplemental_photo
          where workspace_id = ${workspaceId} and sku_id = ${skuId} and id = ${assetId}
        `;
        const row = rows[0];
        if (!row) throw new RepositoryError("forbidden", "The photo is unavailable");
        return {
          storageKey: row.original_storage_key,
          expectedSha256: row.original_sha256,
          expectedMimeType: row.mime_type,
          expectedSizeBytes: row.size_bytes,
          expectedWidth: row.width,
          expectedHeight: row.height,
        };
      });
    } catch (error) {
      return databaseError(error);
    }
  }

  async close(): Promise<void> {
    await this.sql.end({ timeout: 5 });
  }
}
