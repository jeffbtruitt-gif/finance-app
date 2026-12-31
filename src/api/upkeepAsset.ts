/**
 * Read-only lookup into the Upkeep app's tables (same Supabase project, same
 * household membership rules). Used by the balance sheet item page to show
 * vehicle details and service history next to the value.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { supabase } from './supabase';

export interface UpkeepServiceEntry {
  id: string;
  service_date: string | null;
  title: string;
  provider: string | null;
  mileage: number | null;
  cost: number | null;
}

export interface UpkeepAsset {
  id: string;
  name: string;
  model_number: string | null;
  serial_number: string | null;
  purchase_date: string | null;
  purchase_price: number | null;
  warranty_expiry: string | null;
  description: string | null;
  service: UpkeepServiceEntry[];
}

export function upkeepAssetUrl(id: string): string {
  return `https://jeffbtruitt-gif.github.io/upkeep-app/assets/${id}`;
}

export async function fetchUpkeepAsset(id: string): Promise<UpkeepAsset | null> {
  // Upkeep's tables aren't in this app's Database type.
  const db = supabase as unknown as SupabaseClient;
  const [assetRes, logRes] = await Promise.all([
    db
      .from('upkeep_assets')
      .select(
        'id, name, model_number, serial_number, purchase_date, purchase_price, warranty_expiry, description',
      )
      .eq('id', id)
      .maybeSingle(),
    db
      .from('upkeep_service_log')
      .select('id, service_date, title, provider, mileage, cost')
      .eq('asset_id', id)
      .order('service_date', { ascending: false }),
  ]);
  if (assetRes.error) throw assetRes.error;
  if (logRes.error) throw logRes.error;
  if (!assetRes.data) return null;
  const a = assetRes.data;
  return {
    id: a.id,
    name: a.name,
    model_number: a.model_number,
    serial_number: a.serial_number,
    purchase_date: a.purchase_date,
    purchase_price: a.purchase_price == null ? null : Number(a.purchase_price),
    warranty_expiry: a.warranty_expiry,
    description: a.description,
    service: (logRes.data ?? []).map((r) => ({
      id: r.id,
      service_date: r.service_date,
      title: r.title,
      provider: r.provider,
      mileage: r.mileage,
      cost: r.cost == null ? null : Number(r.cost),
    })),
  };
}
