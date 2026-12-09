begin;

-- Incomplete imports are separate from products, purchases and inventory.
create table mercari_import_draft_revision (
  workspace_id uuid not null,
  id uuid not null default gen_random_uuid(),
  import_key text not null,
  version integer not null check (version > 0),
  operation_hash text not null check (operation_hash ~ '^[a-f0-9]{64}$'),
  product_id text check (product_id ~ '^m[0-9]{9,20}$'),
  product_url text,
  title text check (char_length(title) between 1 and 160),
  price_yen integer check (price_yen >= 0),
  item_condition text check (char_length(item_condition) between 1 and 500),
  status text not null check (status in ('active', 'unavailable', 'transaction_completed', 'unknown')),
  raw_status text check (char_length(raw_status) between 1 and 120),
  description text check (char_length(description) between 1 and 2000),
  photo_urls text[] not null default '{}' check (cardinality(photo_urls) <= 10),
  completed_own_listing_confirmed boolean not null default false,
  confirmed_by uuid not null,
  saved_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, import_key, version),
  unique (workspace_id, id),
  unique (workspace_id, import_key, operation_hash),
  foreign key (workspace_id, confirmed_by) references workspace_membership(workspace_id, identity_id),
  check ((product_id is not null and import_key = product_id)
    or (product_id is null and import_key ~ '^paste:[a-f0-9]{64}:[0-9]{1,6}$')),
  check (product_url is null or (product_id is not null and product_url = 'https://jp.mercari.com/item/' || product_id)),
  check (not completed_own_listing_confirmed or status = 'transaction_completed')
);

-- A human-checked listing observation is not a sale, order or inventory event.
create table mercari_listing_observation (
  workspace_id uuid not null,
  sku_id uuid not null,
  sales_channel_key text not null default 'mercari' check (sales_channel_key = 'mercari'),
  version integer not null check (version > 0),
  operation_hash text not null check (operation_hash ~ '^[a-f0-9]{64}$'),
  price_yen integer check (price_yen >= 0),
  item_condition text check (char_length(item_condition) between 1 and 500),
  status text check (status in ('active', 'unavailable', 'transaction_completed')),
  raw_status text check (char_length(raw_status) between 1 and 120),
  completed_own_listing_confirmed boolean not null default false,
  confirmed_by uuid not null,
  saved_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, sku_id, version),
  unique (workspace_id, sku_id, operation_hash),
  foreign key (workspace_id, sku_id, sales_channel_key)
    references published_product_page(workspace_id, sku_id, sales_channel_key),
  foreign key (workspace_id, confirmed_by) references workspace_membership(workspace_id, identity_id),
  check (price_yen is not null or item_condition is not null or status is not null),
  check ((status = 'transaction_completed' and completed_own_listing_confirmed)
    or (status is distinct from 'transaction_completed' and not completed_own_listing_confirmed))
);

alter table mercari_import_draft_revision enable row level security;
alter table mercari_import_draft_revision force row level security;
create policy workspace_isolation on mercari_import_draft_revision
  using (workspace_id = app_workspace_id()) with check (workspace_id = app_workspace_id());
alter table mercari_listing_observation enable row level security;
alter table mercari_listing_observation force row level security;
create policy workspace_isolation on mercari_listing_observation
  using (workspace_id = app_workspace_id()) with check (workspace_id = app_workspace_id());

create function reject_mercari_import_mutation() returns trigger
language plpgsql set search_path = pg_catalog, public as $$
begin
  raise exception 'mercari import history is immutable' using errcode = '23514';
end $$;
create trigger mercari_import_draft_immutable before update or delete on mercari_import_draft_revision
for each row execute function reject_mercari_import_mutation();
create trigger mercari_listing_observation_immutable before update or delete on mercari_listing_observation
for each row execute function reject_mercari_import_mutation();
revoke all on function reject_mercari_import_mutation() from public;
grant select, insert on mercari_import_draft_revision, mercari_listing_observation to resale_app_runtime;

commit;
