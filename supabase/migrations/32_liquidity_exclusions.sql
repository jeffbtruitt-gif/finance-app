-- Transactions a user has excluded from the Liquidity report averages
-- (one-off outliers like a vehicle purchase). Excluding never changes the
-- transaction itself or any other report.
create table if not exists tf_liquidity_exclusions (
  household_id   uuid not null references tf_households(id) on delete cascade,
  transaction_id uuid not null references tf_transactions(id) on delete cascade,
  created_at     timestamptz not null default now(),
  primary key (household_id, transaction_id)
);

alter table tf_liquidity_exclusions enable row level security;

create policy "liquidity_exclusions_select" on tf_liquidity_exclusions for select
  using (household_id in (select household_id from tf_household_members where user_id = auth.uid()));

create policy "liquidity_exclusions_insert" on tf_liquidity_exclusions for insert
  with check (household_id in (select household_id from tf_household_members where user_id = auth.uid()));

create policy "liquidity_exclusions_delete" on tf_liquidity_exclusions for delete
  using (household_id in (select household_id from tf_household_members where user_id = auth.uid()));
