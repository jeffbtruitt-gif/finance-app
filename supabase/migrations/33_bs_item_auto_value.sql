-- =============================================================================
-- 33_bs_item_auto_value.sql
-- Monthly auto-fill for balance sheet items whose value can be looked up
-- (vehicles). A scheduled task reads the items with auto_value_enabled = true,
-- estimates the value, and inserts that month's row. It never overwrites a
-- value that has already been entered for the month.
--
-- auto_value_config holds what the lookup needs (vehicle, mileage baseline,
-- Upkeep asset id). The app only shows the switch when it is set.
--
-- Additive and safe to re-run.
-- =============================================================================

alter table tf_balance_sheet_items
  add column if not exists auto_value_enabled boolean not null default false,
  add column if not exists auto_value_config jsonb;
