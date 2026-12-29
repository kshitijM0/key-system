-- AUTO DEPOSITS (UPI top-up for Auto keys) — run once in Supabase: SQL Editor -> New query -> paste -> Run
-- Additive only: creates ONE new table. Needs auto-keys-schema.sql to be run first (it uses auto_keys).

create table if not exists auto_deposits (
  id uuid primary key default gen_random_uuid(),
  key_id uuid not null references auto_keys(id) on delete cascade,
  amount_usd numeric(12,4) not null check (amount_usd > 0),       -- dollars that will be added to the key
  rate_inr_per_usd numeric(10,4) not null,                         -- rate used when the customer submitted
  processing_inr numeric(10,2) not null default 0,                 -- flat processing charge in rupees
  amount_inr numeric(12,2) not null check (amount_inr > 0),        -- exact rupees the customer had to pay
  utr text not null unique,                                        -- UPI reference number; one UTR can be used only once
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  admin_note text,
  created_at timestamptz not null default now(),
  reviewed_at timestamptz
);

create index if not exists idx_auto_deposits_status on auto_deposits (status, created_at desc);
create index if not exists idx_auto_deposits_key on auto_deposits (key_id, created_at desc);

-- No policies on purpose: only the server (service_role key) can read or write this table.
alter table auto_deposits enable row level security;
