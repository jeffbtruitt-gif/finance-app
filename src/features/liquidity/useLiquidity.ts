import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchLiquidityExclusions, setLiquidityExcluded } from '@/api/liquidityExclusions';
import { fetchBalanceSheetItems, fetchBalanceSheetValues } from '@/api/balanceSheet';
import { useHousehold } from '@/api/household';
import {
  defaultSchemeQueryKey,
  fetchDefaultSchemeId,
  fetchLatestActualPeriod,
  fetchReportShellTransactions,
} from '@/api/reports';
import { useAppPeriod } from '@/lib/appPeriodContext';
import {
  comparePeriod,
  currentPeriod,
  formatPeriod,
  MONTH_NAMES_SHORT,
  periodEndIso,
  periodStartIso,
  shiftPeriod,
  type Period,
} from '@/lib/period';
import { todayIso } from '@/lib/date';
import { fmtUsd } from '@/lib/money';
import { usePrivacyUsdFormatters } from '@/lib/usePrivacyUsdFormatters';
import { CHART, compactUsd, tipHtml, type Highcharts } from '@/lib/highcharts';
import {
  WINDOW_MONTHS,
  buildDayBuckets,
  detectRecurring,
  isSpendTransaction,
  daysInMonth,
  inferPayStreams,
  ordinal,
  projectPaychecks,
  windowMonths,
  type ClassifiedExpense,
  type ExpenseKind,
  type RecurringSeries,
} from '@/features/liquidity/liquidityModel';

/**
 * Shared data + state for the Liquidity report, used by both the desktop
 * page (/reports/liquidity) and the mobile Liquidity tab so the numbers
 * always match.
 */

export const LIQUIDITY_COLORS = {
  recurring: CHART.navy700,
  additional: CHART.gold500,
  paycheck: '#1e7e5a',
};
const COLORS = LIQUIDITY_COLORS;

/** Balance-sheet equity groups that count as cash on hand. */
const CASH_GROUPS = ['Credit Union', 'Savings'];

export type KindFilter = 'all' | ExpenseKind | 'excluded';

export type DayRow = ClassifiedExpense & { excluded?: boolean };

const EMPTY_SET: Set<string> = new Set();
const ACCOUNT_SEL_KEY = 'tf:liquidity-accounts:v1';

export function useLiquidity({ chartHeight = 420, compactChart = false }: { chartHeight?: number; compactChart?: boolean } = {}) {
  const household = useHousehold();
  const { period } = useAppPeriod();
  const { sensitive, hideIncomeAssets } = usePrivacyUsdFormatters();

  const [includeYearly, setIncludeYearly] = useState(true);
  // 'auto' = the account paychecks land in (checking); [] never stored.
  const [accountSel, setAccountSelState] = useState<'auto' | 'all' | string[]>(() => {
    try {
      const raw = localStorage.getItem(ACCOUNT_SEL_KEY);
      if (raw) {
        const v = JSON.parse(raw);
        if (v === 'all' || (Array.isArray(v) && v.length > 0)) return v;
      }
    } catch {
      /* ignore */
    }
    return 'auto';
  });
  const setAccountSel = (v: 'all' | string[]) => {
    setAccountSelState(v);
    try {
      localStorage.setItem(ACCOUNT_SEL_KEY, JSON.stringify(v));
    } catch {
      /* ignore */
    }
  };
  const [projOffset, setProjOffset] = useState(0);
  const [selectedDay, setSelectedDay] = useState<number | null>(null);
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const qc = useQueryClient();

  const schemeQ = useQuery({
    queryKey: defaultSchemeQueryKey(household?.id),
    enabled: !!household?.id,
    queryFn: () => fetchDefaultSchemeId(household!.id),
  });

  const latestQ = useQuery({
    queryKey: ['latest-actual-period', household?.id, schemeQ.data],
    enabled: !!household?.id && !!schemeQ.data,
    queryFn: () =>
      fetchLatestActualPeriod({ household_id: household!.id, scheme_id: schemeQ.data! }),
  });

  // Window anchor: the latest COMPLETE month with data, never past the
  // header month and never the in-progress calendar month.
  const anchor: Period | null = useMemo(() => {
    if (latestQ.isLoading) return null;
    const lastComplete = shiftPeriod(currentPeriod(), -1);
    let a = period;
    if (comparePeriod(lastComplete, a) < 0) a = lastComplete;
    if (latestQ.data && comparePeriod(latestQ.data, a) < 0) a = latestQ.data;
    return a;
  }, [period, latestQ.data, latestQ.isLoading]);

  const months = useMemo(() => (anchor ? windowMonths(anchor) : []), [anchor]);

  // Current cash on hand: latest entered balance for each active Credit Union
  // and Savings item on the balance sheet (same cache keys as other pages).
  const bsItemsQ = useQuery({
    queryKey: ['bs-items', household?.id],
    enabled: !!household?.id,
    queryFn: () => fetchBalanceSheetItems(household!.id),
  });
  const bsValuesQ = useQuery({
    queryKey: ['bs-values', household?.id],
    enabled: !!household?.id,
    queryFn: () => fetchBalanceSheetValues(household!.id),
  });
  const cashBalances = useMemo(() => {
    if (!bsItemsQ.data || !bsValuesQ.data) return null;
    const rows = bsItemsQ.data
      .filter((i) => i.is_active && i.type === 'asset' && i.equity_group && CASH_GROUPS.includes(i.equity_group))
      .map((i) => {
        let latest: { as_of_month: string; value: number } | null = null;
        for (const v of bsValuesQ.data!) {
          if (v.item_id === i.id && (!latest || v.as_of_month > latest.as_of_month)) latest = v;
        }
        return { id: i.id, name: i.name, group: i.equity_group!, value: latest?.value ?? null, asOf: latest?.as_of_month ?? null };
      })
      .sort((a, b) => CASH_GROUPS.indexOf(a.group) - CASH_GROUPS.indexOf(b.group) || (b.value ?? 0) - (a.value ?? 0));
    const total = rows.reduce((s, r) => s + (r.value ?? 0), 0);
    const groupTotals = CASH_GROUPS.map((g) => ({
      group: g,
      total: rows.filter((r) => r.group === g).reduce((s, r) => s + (r.value ?? 0), 0),
    })).filter((g) => rows.some((r) => r.group === g.group));
    return { rows, total, groupTotals };
  }, [bsItemsQ.data, bsValuesQ.data]);

  // Pull enough history for both the 6-month window and pay-cadence detection.
  const fetchFrom = anchor ? periodStartIso(shiftPeriod(anchor, -(WINDOW_MONTHS + 2))) : '';
  const fetchTo = anchor ? periodEndIso(anchor) : '';

  const txQ = useQuery({
    queryKey: ['liquidity-tx', household?.id, schemeQ.data, fetchFrom, fetchTo],
    enabled: !!household?.id && !!schemeQ.data && !!anchor,
    queryFn: () =>
      fetchReportShellTransactions({
        household_id: household!.id,
        scheme_id: schemeQ.data!,
        from: fetchFrom,
        to: fetchTo,
      }),
  });

  const exclKey = ['liquidity-exclusions', household?.id];
  const exclQ = useQuery({
    queryKey: exclKey,
    enabled: !!household?.id,
    queryFn: () => fetchLiquidityExclusions(household!.id),
  });
  const excludedIds = exclQ.data ?? EMPTY_SET;

  const exclM = useMutation({
    mutationFn: (v: { ids: string[]; excluded: boolean }) =>
      setLiquidityExcluded({ household_id: household!.id, transaction_ids: v.ids, excluded: v.excluded }),
    onMutate: async (v) => {
      await qc.cancelQueries({ queryKey: exclKey });
      const prev = qc.getQueryData<Set<string>>(exclKey);
      const next = new Set(prev ?? []);
      for (const id of v.ids) (v.excluded ? next.add(id) : next.delete(id));
      qc.setQueryData(exclKey, next);
      return { prev };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(exclKey, ctx.prev);
    },
    onSettled: () => qc.invalidateQueries({ queryKey: exclKey }),
  });
  const toggleExcluded = (id: string, excluded: boolean) => exclM.mutate({ ids: [id], excluded });

  const today = todayIso();
  const thisMonth = currentPeriod();
  const projMonth = shiftPeriod(thisMonth, projOffset);
  const projDim = daysInMonth(projMonth.year, projMonth.month);

  // Accounts present in the data, plus the one paychecks are deposited into.
  const accountInfo = useMemo(() => {
    const names = new Map<string, string>();
    const salaryCount = new Map<string, number>();
    for (const t of txQ.data ?? []) {
      if (!names.has(t.account_id)) names.set(t.account_id, t.account_name);
      if (t.category_name === 'Salary' && t.amount < 0)
        salaryCount.set(t.account_id, (salaryCount.get(t.account_id) ?? 0) + 1);
    }
    const list = [...names.entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name));
    let payAccount: string | null = null;
    let best = 0;
    for (const [id, n] of salaryCount) if (n > best) [payAccount, best] = [id, n];
    return { list, names, payAccount };
  }, [txQ.data]);

  const accountIds: Set<string> | null = useMemo(() => {
    if (accountSel === 'all') return null;
    if (accountSel === 'auto') return accountInfo.payAccount ? new Set([accountInfo.payAccount]) : null;
    const valid = accountSel.filter((id) => accountInfo.names.has(id));
    return valid.length ? new Set(valid) : null;
  }, [accountSel, accountInfo]);
  const cashView = accountIds !== null;
  const accountLabel = cashView
    ? [...accountIds!].map((id) => accountInfo.names.get(id) ?? 'Account').join(' + ')
    : 'all accounts';

  const toggleAccount = (id: string) => {
    const cur = accountIds ? new Set(accountIds) : new Set<string>();
    if (cur.has(id)) cur.delete(id);
    else cur.add(id);
    setAccountSel(cur.size ? [...cur] : 'all');
  };

  const model = useMemo(() => {
    if (!txQ.data || months.length === 0) return null;
    const txns = txQ.data;
    // Excluded outliers are dropped before averaging AND before recurring
    // detection, so they can't make (or break) a recurring pattern.
    const included = txns.filter((t) => !excludedIds.has(t.id));
    const { series, expenses } = detectRecurring(included, months, { includeYearly, accountIds });
    const windowKeys = new Set(months.map((m) => `${m.year}-${String(m.month).padStart(2, '0')}`));
    const excludedRows: DayRow[] = txns
      .filter(
        (t) =>
          excludedIds.has(t.id) &&
          windowKeys.has(t.date.slice(0, 7)) &&
          isSpendTransaction(t, { includeYearly, accountIds }),
      )
      .map((t) => ({
        ...t,
        day: Number(t.date.slice(8, 10)),
        monthKey: t.date.slice(0, 7),
        kind: 'additional' as const,
        seriesKey: '',
        excluded: true,
      }))
      .sort((a, b) => b.amount - a.amount);
    const buckets = buildDayBuckets(expenses, series, months);
    const excludedUncategorized = txns.filter(
      (t) => !t.category_id && t.amount > 0 && months.some((m) => t.date.startsWith(`${m.year}-${String(m.month).padStart(2, '0')}`)),
    ).length;

    const asOf = txns.reduce((mx, t) => (t.date > mx ? t.date : mx), '0000-00-00');
    const streams = inferPayStreams(accountIds ? txns.filter((t) => accountIds.has(t.account_id)) : txns, asOf);
    const horizon = periodEndIso(shiftPeriod(thisMonth, 3));
    const projected = projectPaychecks(streams, horizon);

    const totalRec = buckets.reduce((s, b) => s + b.recurringAvg, 0);
    const totalAdd = buckets.reduce((s, b) => s + b.additionalAvg, 0);
    return { expenses, excludedRows, buckets, series, streams, projected, asOf, totalRec, totalAdd, excludedUncategorized };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [txQ.data, months, includeYearly, excludedIds, accountIds]);

  const earners = useMemo(() => (model ? [...new Set(model.streams.map((s) => s.earner))] : []), [model]);

  const monthView = useMemo(() => {
    if (!model) return null;
    const prefix = `${projMonth.year}-${String(projMonth.month).padStart(2, '0')}`;
    const checks = model.projected.filter((p) => p.date.startsWith(prefix));
    const incomeByEarner = new Map<string, number[]>();
    for (const e of earners) incomeByEarner.set(e, Array(31).fill(0));
    for (const c of checks) {
      const d = Number(c.date.slice(8, 10));
      incomeByEarner.get(c.earner)![d - 1] += c.amount;
    }
    // Recurring bills land on their typical day, pulled in to the last day
    // of a shorter month (a bill on the 31st still hits in a 30-day month).
    const recurringByDay: number[] = Array(31).fill(0);
    for (const s of model.series) recurringByDay[Math.min(s.typicalDay, projDim) - 1] += s.expectedAmount;
    const cumulative: Array<number | null> = [];
    let run = 0;
    let low = { day: 1, value: Infinity };
    for (let d = 1; d <= 31; d++) {
      if (d > projDim) {
        cumulative.push(null);
        continue;
      }
      const b = model.buckets[d - 1];
      let inc = 0;
      for (const arr of incomeByEarner.values()) inc += arr[d - 1];
      run += inc - recurringByDay[d - 1] - b.additionalAvg;
      cumulative.push(run);
      if (run < low.value) low = { day: d, value: run };
    }
    const income = checks.reduce((s, c) => s + c.amount, 0);
    // Spend for the projected month only counts days that exist in it.
    const recurringTotal = recurringByDay.reduce((s, v) => s + v, 0);
    const additionalTotal = model.buckets.filter((b) => b.day <= projDim).reduce((s, b) => s + b.additionalAvg, 0);
    const spend = recurringTotal + additionalTotal;
    return {
      checks,
      incomeByEarner,
      recurringByDay,
      recurringTotal,
      additionalTotal,
      cumulative,
      low,
      income,
      spend,
      net: income - spend,
    };
  }, [model, earners, projMonth.year, projMonth.month, projDim]);

  const chartOptions = useMemo<Highcharts.Options | null>(() => {
    if (!model || !monthView) return null;
    const days = Array.from({ length: 31 }, (_, i) => i + 1);
    const posFmt = (n: number) => (hideIncomeAssets ? '$-' : fmtUsd(n));
    // One "Paycheck" series; who got paid is shown in the tooltip.
    const paycheckByDay = days.map((d) => {
      let sum = 0;
      for (const arr of monthView.incomeByEarner.values()) sum += arr[d - 1];
      return sum || null;
    });
    return {
      chart: { height: chartHeight, spacingTop: compactChart ? 8 : 16 },
      legend: { enabled: true, align: 'left', verticalAlign: 'top', y: -6 },
      xAxis: {
        categories: days.map(String),
        title: { text: compactChart ? undefined : 'Day of month' },
        // Highcharts 13 crashes on an explicit `labels: undefined`, so only add the key when set.
        ...(compactChart ? { labels: { step: 5 } } : {}),
        plotBands:
          selectedDay != null
            ? [{ from: selectedDay - 1.5, to: selectedDay - 0.5, color: 'rgba(201,168,76,0.14)' }]
            : [],
        plotLines: [{ value: -0.5, width: 0 }],
      },
      yAxis: {
        plotLines: [{ value: 0, color: CHART.navy300, width: 1.5, zIndex: 3 }],
        labels: {
          formatter() {
            const v = Number(this.value);
            return v > 0 && hideIncomeAssets ? '' : compactUsd(v);
          },
        },
      },
      tooltip: {
        shared: true,
        formatter() {
          const idx = Number((this as any).points?.[0]?.point?.index ?? (this as any).point?.index ?? 0);
          const day = idx + 1;
          const b = model.buckets[idx];
          const rows: Array<{ label: string; value: string; color?: string }> = [];
          for (const e of earners) {
            const v = monthView.incomeByEarner.get(e)![idx];
            if (v) rows.push({ label: `Paycheck — ${e}`, value: posFmt(v), color: COLORS.paycheck });
          }
          const bills = model.series.filter((s) => Math.min(s.typicalDay, projDim) === day);
          rows.push({
            label: bills.length ? `Recurring (${bills.map((s) => s.label).join(', ')})` : 'Recurring (expected)',
            value: `−${fmtUsd(monthView.recurringByDay[idx])}`,
            color: COLORS.recurring,
          });
          rows.push({ label: 'Additional (weighted avg)', value: `−${fmtUsd(b.additionalAvg)}`, color: COLORS.additional });
          rows.push({ label: 'Months averaged', value: String(b.monthsWithDay) });
          return (
            tipHtml(`${MONTH_NAMES_SHORT[projMonth.month - 1]} ${ordinal(day)}`, rows) +
            `<div style="margin-top:6px;color:${CHART.gray};font-size:10px">Click to see transactions</div>`
          );
        },
      },
      plotOptions: {
        column: {
          stacking: 'normal',
          borderWidth: 0,
          borderRadius: 2,
          pointPadding: 0.06,
          groupPadding: 0.08,
        },
        series: {
          cursor: 'pointer',
          point: {
            events: {
              click() {
                setSelectedDay(Number(this.index) + 1);
              },
            },
          },
        },
      },
      series: [
        {
          type: 'column',
          name: 'Paycheck',
          color: COLORS.paycheck,
          stack: 'flow',
          legendIndex: 0,
          data: paycheckByDay,
        },
        // Highcharts stacks later series closest to the axis (reversedStacks),
        // so Additional is listed first to keep Recurring hugging the x-axis.
        // legendIndex keeps Recurring first in the legend.
        {
          type: 'column',
          name: 'Additional spend',
          color: COLORS.additional,
          stack: 'flow',
          legendIndex: 2,
          data: model.buckets.map((b) => -b.additionalAvg),
        },
        {
          type: 'column',
          name: 'Recurring spend',
          color: COLORS.recurring,
          stack: 'flow',
          legendIndex: 1,
          data: monthView.recurringByDay.map((v, i) => (i < projDim ? -v : null)),
        },
      ],
    };
  }, [model, monthView, earners, selectedDay, hideIncomeAssets, projMonth.month, projDim, chartHeight, compactChart]);

  const dayTxns: DayRow[] = useMemo(() => {
    if (!model || selectedDay == null) return [];
    const excl = model.excludedRows.filter((e) => e.day === selectedDay);
    const incl = model.expenses.filter((e) => e.day === selectedDay);
    const rows: DayRow[] =
      kindFilter === 'excluded'
        ? excl
        : kindFilter === 'all'
          ? [...incl, ...excl]
          : incl.filter((e) => e.kind === kindFilter);
    // Recurring first, then additional, then excluded; largest amount first within each.
    const rank = (r: DayRow) => (r.excluded ? 2 : r.kind === 'recurring' ? 0 : 1);
    return rows.sort((a, b) => rank(a) - rank(b) || b.amount - a.amount);
  }, [model, selectedDay, kindFilter]);
  const dayIncludedTotal = dayTxns.filter((t) => !t.excluded).reduce((s, t) => s + t.amount, 0);
  const dayExcludedCount = model && selectedDay != null ? model.excludedRows.filter((e) => e.day === selectedDay).length : 0;

  const upcoming = useMemo(() => {
    if (!model) return [];
    const monthStart = periodStartIso(thisMonth);
    const until = periodEndIso(shiftPeriod(thisMonth, 2));
    return model.projected.filter((p) => p.date >= monthStart && p.date <= until);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model]);

  const seriesByKey = useMemo(
    () => new Map<string, RecurringSeries>((model?.series ?? []).map((s) => [s.key, s])),
    [model],
  );

  const loading = schemeQ.isLoading || latestQ.isLoading || txQ.isLoading || exclQ.isLoading;
  const err = schemeQ.error ?? latestQ.error ?? txQ.error ?? exclQ.error;
  const windowLabel =
    months.length > 0 ? `${formatPeriod(months[0], 'short')} – ${formatPeriod(months[months.length - 1], 'short')}` : '';

  return {
    household, schemeId: schemeQ.data ?? null, sensitive, hideIncomeAssets,
    includeYearly, setIncludeYearly,
    accountInfo, accountIds, cashView, accountLabel, setAccountSel, toggleAccount,
    projOffset, setProjOffset, thisMonth, projMonth, projDim, today,
    selectedDay, setSelectedDay, kindFilter, setKindFilter,
    cashBalances, months, windowLabel, model, earners, monthView, chartOptions,
    dayTxns, dayIncludedTotal, dayExcludedCount, upcoming, seriesByKey,
    toggleExcluded, loading, err,
  };
}
