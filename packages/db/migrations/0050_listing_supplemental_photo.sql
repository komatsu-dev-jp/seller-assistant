begin;

-- Post-publication additions are not capture evidence and cannot change the
-- originals on which a previously confirmed capture or listing relied.
create table listing_supplemental_photo (
  workspace_id uuid not null,
  id uuid not null,
  sku_id uuid not null,
  sales_channel_key text not null default 'mercari' check (sales_channel_key = 'mercari'),
  role text not null check (role in ('front', 'back', 'brand_tag', 'care_label', 'flaw')),
  original_sha256 text not null check (original_sha256 ~ '^[a-f0-9]{64}$'),
  original_storage_key text not null,
  mime_type text not null check (mime_type in ('image/jpeg', 'image/png')),
  size_bytes integer not null check (size_bytes between 1 and 26214400),
  width integer not null check (width between 1 and 12000),
  height integer not null check (height between 1 and 12000),
  created_by uuid not null,
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, id),
  unique (workspace_id, original_storage_key),
  foreign key (workspace_id, sku_id, sales_channel_key)
    references published_product_page(workspace_id, sku_id, sales_channel_key),
  foreign key (workspace_id, created_by)
    references workspace_membership(workspace_id, identity_id),
  check (original_storage_key =
    'workspaces/' || workspace_id::text || '/originals/listing-' || id::text ||
    case mime_type when 'image/jpeg' then '.jpg' else '.png' end)
);

create index listing_supplemental_photo_sku on listing_supplemental_photo
  (workspace_id, sku_id, created_at, id);
alter table listing_supplemental_photo enable row level security;
alter table listing_supplemental_photo force row level security;
create policy workspace_isolation on listing_supplemental_photo
  using (workspace_id = app_workspace_id())
  with check (workspace_id = app_workspace_id());

create function reject_listing_supplemental_photo_mutation() returns trigger
language plpgsql set search_path = pg_catalog, public as $$
begin
  raise exception 'listing supplemental photo is immutable' using errcode = '23514';
end $$;
create trigger listing_supplemental_photo_immutable
before update or delete on listing_supplemental_photo
for each row execute function reject_listing_supplemental_photo_mutation();
revoke all on function reject_listing_supplemental_photo_mutation() from public;
grant select, insert on listing_supplemental_photo to resale_app_runtime;

comment on table listing_supplemental_photo is
  'Private post-publication additions, separate from immutable capture evidence. No remote image fetching.';

commit;
