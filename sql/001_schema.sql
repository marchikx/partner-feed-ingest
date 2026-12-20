-- Partner product feeds: one row per (partner, partner's own product id).
create table partners (
  id   integer primary key,
  name text not null
);

create table feed_runs (
  id            bigint generated always as identity primary key,
  partner_id    integer not null references partners(id),
  started_at    timestamptz not null default now(),
  status        text not null check (status in ('ok', 'needs_review')),
  received      integer not null,
  inserted      integer not null,
  updated       integer not null,
  unchanged     integer not null,
  rejected      integer not null,
  duplicates    integer not null,
  deactivated   integer not null,
  note          text
);

create table products (
  partner_id    integer not null references partners(id),
  external_id   text    not null,
  title         text    not null,
  price_cents   integer not null check (price_cents >= 0),
  currency      char(3) not null,
  url           text    not null,
  available     boolean not null default true,
  content_hash  text    not null,
  last_seen_run bigint  not null references feed_runs(id),
  updated_at    timestamptz not null default now(),
  primary key (partner_id, external_id)
);

-- The app reads with the public key; only the ingest job (service role) writes.
alter table products  enable row level security;
alter table feed_runs enable row level security;
alter table partners  enable row level security;

create policy products_public_read on products
  for select to anon, authenticated
  using (available);

grant select on products to anon, authenticated;
-- No policies and no grants on feed_runs / partners for anon: they stay private.
