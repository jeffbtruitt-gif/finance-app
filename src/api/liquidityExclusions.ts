import { supabase } from './supabase';

/** Transaction ids excluded from the Liquidity report averages. */
export async function fetchLiquidityExclusions(household_id: string): Promise<Set<string>> {
  const { data, error } = await supabase
    .from('tf_liquidity_exclusions')
    .select('transaction_id')
    .eq('household_id', household_id);
  if (error) throw error;
  return new Set((data ?? []).map((r) => r.transaction_id));
}

export async function setLiquidityExcluded(args: {
  household_id: string;
  transaction_ids: string[];
  excluded: boolean;
}): Promise<void> {
  const { household_id, transaction_ids, excluded } = args;
  if (transaction_ids.length === 0) return;
  if (excluded) {
    const { error } = await supabase
      .from('tf_liquidity_exclusions')
      .upsert(
        transaction_ids.map((transaction_id) => ({ household_id, transaction_id })),
        { onConflict: 'household_id,transaction_id', ignoreDuplicates: true },
      );
    if (error) throw error;
  } else {
    const { error } = await supabase
      .from('tf_liquidity_exclusions')
      .delete()
      .eq('household_id', household_id)
      .in('transaction_id', transaction_ids);
    if (error) throw error;
  }
}
