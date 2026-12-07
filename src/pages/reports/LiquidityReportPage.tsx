import { Fragment, useMemo, useState } from 'react';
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
import { bsMonthToPeriod } from '@/features/balance-sheet/effective';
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
import { formatDate, todayIso } from '@/lib/date';
import { fmtUsd } from '@/lib/money';
import { usePrivacyUsdFormatters } from '@/lib/usePrivacyUsdFormatters';
import { CHART, HChart, compactUsd, tipHtml, type Highcharts } from '@/lib/highcharts';
import { StatusPanel } from '@/components/StatusPanel';
import { Badge, Card, Kpi, RT } from '@/components/ds';
import { TransactionPropertiesDrawer } from '@/pages/transactions/TransactionPropertiesDrawer';
import { accountStripeHex } from '@/pages/transactions/txAccountColor';
import {
  WINDOW_MONTHS,
  RECURRING_MIN_MONTHS,
  RECURRING_MIN_MONTHS_IF_RECENT,
  RECENT_MONTHS,
  RECENT_WEIGHT,
  buildDayBuckets,
  cadenceLabel,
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
 * Liquidity report — monthly vintage view.
 *
 * Average spend by day-of-month (1–31) over the trailing 6 complete months,
 * split into recurring vs additional (negative bars), overlaid with the
 * projected paychecks for a chosen upcoming month (one positive "Paycheck"
 * series; the earner is shown in the tooltip). Click any day to see every
 * expense on that day.
 */

const COLORS = {
  recurring: CHART.navy700,
  additional: CHART.gold500,
  paycheck: '#1e7e5a',
};

/** Balance-sheet equity groups that count as cash on hand. */
const CASH_GROUPS = ['Credit Union', 'Savings'];

type KindFilter = 'all' | ExpenseKind | 'excluded';

type DayRow = ClassifiedExpense & { excluded?: boolean };

export function LiquidityReportPage() {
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
  const [showPatterns, setShowPatterns] = useState(true);
  const [openSeries, setOpenSeries] = useState<string | null>(null);
  const [detailTxnId, setDetailTxnId] = useState<string | null>(null);
  const [showExcluded, setShowExcluded] = useState(false);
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
      chart: { height: 420, spacingTop: 16 },
      legend: { enabled: true, align: 'left', verticalAlign: 'top', y: -6 },
      xAxis: {
        categories: days.map(String),
        title: { text: 'Day of month' },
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
  }, [model, monthView, earners, selectedDay, hideIncomeAssets, projMonth.month, projDim]);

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

  return (
    <div className="display-num space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <p className="text-sm text-gray-600">
          Expected {cashView ? <>cash out of <span className="font-semibold text-navy-900">{accountLabel}</span></> : 'spend'} by day of month, built from{' '}
          <span className="font-semibold text-navy-900">{windowLabel}</span> ({WINDOW_MONTHS} complete months, last{' '}
          {RECENT_MONTHS} weighted heaviest), against projected paychecks for{' '}
          <span className="font-semibold text-navy-900">{formatPeriod(projMonth)}</span>.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex gap-1 rounded-full border border-navy-200 bg-white p-0.5">
            {[0, 1, 2].map((o) => {
              const p = shiftPeriod(thisMonth, o);
              return (
                <button
                  key={o}
                  type="button"
                  onClick={() => setProjOffset(o)}
                  className={`rounded-full px-3 py-1 text-xs font-semibold transition-colors ${
                    projOffset === o ? 'bg-navy-800 text-white' : 'text-navy-700 hover:bg-navy-50'
                  }`}
                >
                  {formatPeriod(p, 'short')}
                </button>
              );
            })}
          </div>
          <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-gray-700">
            <input
              type="checkbox"
              checked={includeYearly}
              onChange={(e) => setIncludeYearly(e.target.checked)}
              className="h-3.5 w-3.5 accent-navy-700"
            />
            Include Yearly categories
          </label>
        </div>
      </div>

      {accountInfo.list.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">Account</span>
          <button
            type="button"
            onClick={() => setAccountSel('all')}
            className={`rounded-full border px-3 py-1 text-xs font-semibold transition-colors ${
              !cashView
                ? 'border-navy-500 bg-navy-800 text-white'
                : 'border-navy-200 bg-white text-navy-700 hover:bg-navy-50'
            }`}
          >
            All accounts
          </button>
          {accountInfo.list.map((a) => {
            const on = !!accountIds?.has(a.id);
            return (
              <button
                key={a.id}
                type="button"
                onClick={() => toggleAccount(a.id)}
                className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold transition-colors ${
                  on
                    ? 'border-navy-500 bg-navy-800 text-white'
                    : 'border-navy-200 bg-white text-navy-700 hover:bg-navy-50'
                }`}
              >
                <span
                  className="inline-block h-2.5 w-1 rounded-full"
                  style={{ backgroundColor: accountStripeHex(a.id) }}
                />
                {a.name}
                {a.id === accountInfo.payAccount && (
                  <span className={`text-[10px] font-medium ${on ? 'text-navy-200' : 'text-gray-400'}`}>
                    · paychecks
                  </span>
                )}
              </button>
            );
          })}
          <span className="text-caption text-gray-500">
            {cashView
              ? 'Cash out of the selected account(s). Transfers and card payments are left out; card purchases already count.'
              : 'Household spending by purchase date; card payments and transfers are left out to avoid double counting.'}
          </span>
        </div>
      )}

      {cashBalances && cashBalances.rows.length > 0 && (
        <Card padded={false}>
          <Card.Header
            title="Current balances — credit union & savings"
            subtitle={`${sensitive(cashBalances.total)} on hand · ${cashBalances.groupTotals
              .map((g) => `${g.group} ${sensitive(g.total)}`)
              .join(' · ')}. Latest values entered on the Balance Sheet.`}
          />
          <table className={RT.table}>
            <thead className={RT.head}>
              <tr>
                <th className={`${RT.th} ${RT.thLeft}`}>Account</th>
                <th className={`${RT.th} ${RT.thLeft}`}>Group</th>
                <th className={`${RT.th} ${RT.thLeft}`}>As of</th>
                <th className={`${RT.th} ${RT.thRight}`}>Balance</th>
              </tr>
            </thead>
            <tbody>
              {cashBalances.rows.map((r) => (
                <tr key={r.id} className={RT.detailRow}>
                  <td className={`${RT.cellLeft} font-medium text-navy-900`}>{r.name}</td>
                  <td className={`${RT.cellLeft} text-gray-700`}>{r.group}</td>
                  <td className={`${RT.cellLeft} tabular-nums text-gray-600`}>
                    {r.asOf ? formatPeriod(bsMonthToPeriod(r.asOf), 'short') : '—'}
                  </td>
                  <td className={RT.cellRight}>{r.value == null ? '—' : sensitive(r.value, { decimals: 2 })}</td>
                </tr>
              ))}
              <tr className={RT.detailRow}>
                <td className={`${RT.cellLeft} font-semibold text-navy-900`} colSpan={3}>
                  Total
                </td>
                <td className={`${RT.cellRight} font-semibold`}>{sensitive(cashBalances.total, { decimals: 2 })}</td>
              </tr>
            </tbody>
          </table>
        </Card>
      )}

      {loading && <StatusPanel kind="loading" message="Loading…" />}
      {!loading && err && (
        <StatusPanel kind="error" message="Couldn't load the liquidity report." detail={(err as Error).message} />
      )}
      {!loading && !err && model && model.expenses.length === 0 && (
        <StatusPanel kind="empty" message="No categorized spending in this window yet." />
      )}

      {!loading && !err && model && monthView && model.expenses.length > 0 && (
        <>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <Kpi
              label={`Expected ${cashView ? 'cash out' : 'spend'} · ${formatPeriod(projMonth, 'short')}`}
              value={fmtUsd(monthView.spend)}
              subtitle={`${fmtUsd(monthView.recurringTotal)} recurring bills · ${fmtUsd(monthView.additionalTotal)} additional`}
            />
            <Kpi
              label={`Expected paychecks · ${formatPeriod(projMonth, 'short')}`}
              value={sensitive(monthView.income)}
              subtitle={`${monthView.checks.length} deposit${monthView.checks.length === 1 ? '' : 's'} projected`}
            />
            <Kpi
              label="Projected net for month"
              value={sensitive(monthView.net)}
              subtitle="Paychecks − expected spend"
              trend={
                hideIncomeAssets
                  ? undefined
                  : { direction: monthView.net >= 0 ? 'pos' : 'neg', text: monthView.net >= 0 ? 'Surplus' : 'Shortfall' }
              }
            />
            <Kpi
              accent
              label="Tightest day"
              value={sensitive(monthView.low.value)}
              subtitle={`${MONTH_NAMES_SHORT[projMonth.month - 1]} ${ordinal(monthView.low.day)} — lowest cumulative net from the 1st`}
            />
          </div>

          <Card padded={false}>
            <Card.Header
              title="Monthly vintage — cash in vs. cash out by day"
              subtitle={`Navy = recurring bills at their expected amount on their usual day. Gold = other spend, a ${WINDOW_MONTHS}-month day-of-month average where the last ${RECENT_MONTHS} months count ${RECENT_WEIGHT}×. Click a day to drill in.`}
            />
            <div className="px-3 pb-3 pt-2">{chartOptions && <HChart options={chartOptions} />}</div>
          </Card>

          {selectedDay != null && (
            <Card padded={false}>
              <Card.Header
                title={`Expenses on the ${ordinal(selectedDay)} · ${windowLabel}`}
                subtitle={`${dayTxns.length} transaction${dayTxns.length === 1 ? '' : 's'} · ${fmtUsd(dayIncludedTotal, {
                  decimals: 2,
                })} counted across ${model.buckets[selectedDay - 1].monthsWithDay} months${
                  dayExcludedCount ? ` · ${dayExcludedCount} excluded` : ''
                }. Use Exclude to drop an outlier from the averages.`}
                action={
                  <div className="flex items-center gap-2">
                    {(['all', 'recurring', 'additional', 'excluded'] as KindFilter[]).map((k) => (
                      <button
                        key={k}
                        type="button"
                        onClick={() => setKindFilter(k)}
                        className={`rounded-full border px-3 py-1 text-xs font-semibold capitalize transition-colors ${
                          kindFilter === k
                            ? 'border-navy-500 bg-navy-800 text-white'
                            : 'border-navy-200 bg-white text-navy-700 hover:bg-navy-50'
                        }`}
                      >
                        {k}
                      </button>
                    ))}
                    <button
                      type="button"
                      className="ml-1 rounded-full px-2 text-lg leading-none text-gray-400 hover:text-navy-800"
                      aria-label="Close"
                      onClick={() => setSelectedDay(null)}
                    >
                      ×
                    </button>
                  </div>
                }
              />
              {dayTxns.length === 0 ? (
                <p className="px-5 py-4 text-sm text-gray-500">No matching expenses on this day.</p>
              ) : (
                <table className={RT.table}>
                  <thead className={RT.head}>
                    <tr>
                      <th className={`${RT.th} ${RT.thLeft}`}>Date</th>
                      <th className={`${RT.th} ${RT.thLeft}`}>Description</th>
                      <th className={`${RT.th} ${RT.thLeft}`}>Account</th>
                      <th className={`${RT.th} ${RT.thLeft}`}>Category</th>
                      <th className={`${RT.th} ${RT.thLeft}`}>Type</th>
                      <th className={`${RT.th} ${RT.thRight}`}>Amount</th>
                      <th className={`${RT.th} ${RT.thRight} w-[110px]`}></th>
                    </tr>
                  </thead>
                  <tbody>
                    {dayTxns.map((t) => (
                      <tr
                        key={t.id}
                        className={`${RT.detailRow} cursor-pointer ${t.excluded ? 'opacity-50' : ''}`}
                        onClick={() => setDetailTxnId(t.id)}
                      >
                        <td className={`${RT.cellLeft} tabular-nums text-gray-600`}>{formatDate(t.date)}</td>
                        <td className={`${RT.cellLeft} max-w-[360px] truncate font-medium text-navy-900`}>
                          {t.description}
                        </td>
                        <td className={RT.cellLeft}>
                          <div className="flex items-center gap-2">
                            <span
                              className="h-5 w-1 shrink-0 rounded-full"
                              style={{ backgroundColor: accountStripeHex(t.account_id) }}
                            />
                            <span className="truncate text-gray-700">{t.account_name}</span>
                          </div>
                        </td>
                        <td className={`${RT.cellLeft} text-gray-700`}>{t.category_name}</td>
                        <td className={RT.cellLeft}>
                          {t.excluded ? (
                            <Badge tone="outline">Excluded</Badge>
                          ) : (
                            <Badge tone={t.kind === 'recurring' ? 'navy' : 'gold'}>
                              {t.kind === 'recurring' ? `Recurring · ${seriesByKey.get(t.seriesKey)?.label ?? ''}` : 'Additional'}
                            </Badge>
                          )}
                        </td>
                        <td className={`${RT.cellRight} font-semibold ${t.excluded ? 'line-through' : ''}`}>
                          {fmtUsd(t.amount, { decimals: 2 })}
                        </td>
                        <td className={RT.cellRight}>
                          <ExcludeButton
                            excluded={!!t.excluded}
                            onClick={() => toggleExcluded(t.id, !t.excluded)}
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Card>
          )}

          <div className="grid grid-cols-1 gap-5 xl:grid-cols-2">
            <Card padded={false}>
              <Card.Header
                title="Expected paychecks"
                subtitle={`Projected from past pay dates. Data imported through ${formatDate(model.asOf)}.`}
              />
              {upcoming.length === 0 ? (
                <p className="px-5 py-4 text-sm text-gray-500">No regular paychecks detected.</p>
              ) : (
                <table className={RT.table}>
                  <thead className={RT.head}>
                    <tr>
                      <th className={`${RT.th} ${RT.thLeft}`}>Date</th>
                      <th className={`${RT.th} ${RT.thLeft}`}>Who</th>
                      <th className={`${RT.th} ${RT.thLeft}`}>Payer</th>
                      <th className={`${RT.th} ${RT.thLeft}`}></th>
                      <th className={`${RT.th} ${RT.thRight}`}>Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {upcoming.map((p) => (
                      <tr key={`${p.date}-${p.payer}`} className={RT.detailRow}>
                        <td className={`${RT.cellLeft} tabular-nums`}>{formatDate(p.date)}</td>
                        <td className={`${RT.cellLeft} font-medium text-navy-900`}>{p.earner}</td>
                        <td className={`${RT.cellLeft} text-gray-600`}>{p.payer}</td>
                        <td className={RT.cellLeft}>
                          {p.date < today && <Badge tone="outline">Not imported yet</Badge>}
                        </td>
                        <td className={RT.cellRight}>{sensitive(p.amount, { decimals: 2 })}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Card>

            <Card padded={false}>
              <Card.Header title="Pay schedules detected" subtitle="Bonuses and small deposits (< $1,000) are excluded." />
              <table className={RT.table}>
                <thead className={RT.head}>
                  <tr>
                    <th className={`${RT.th} ${RT.thLeft}`}>Who</th>
                    <th className={`${RT.th} ${RT.thLeft}`}>Schedule</th>
                    <th className={`${RT.th} ${RT.thLeft}`}>Last paid</th>
                    <th className={`${RT.th} ${RT.thRight}`}>Typical check</th>
                  </tr>
                </thead>
                <tbody>
                  {model.streams.map((s) => (
                    <tr key={s.payer} className={RT.detailRow}>
                      <td className={RT.cellLeft}>
                        <div className="font-medium text-navy-900">{s.earner}</div>
                        <div className="text-[11px] text-gray-500">{s.payer}</div>
                      </td>
                      <td className={`${RT.cellLeft} text-gray-700`}>{cadenceLabel(s)}</td>
                      <td className={`${RT.cellLeft} tabular-nums text-gray-600`}>{formatDate(s.lastPayDate)}</td>
                      <td className={RT.cellRight}>{sensitive(s.expectedAmount, { decimals: 2 })}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          </div>

          {model.excludedRows.length > 0 && (
            <Card padded={false}>
              <Card.Header
                title={`Excluded from averages (${model.excludedRows.length})`}
                subtitle={`${fmtUsd(model.excludedRows.reduce((s, t) => s + t.amount, 0))} of outliers left out of the ${windowLabel} averages.`}
                action={
                  <button
                    type="button"
                    onClick={() => setShowExcluded((v) => !v)}
                    className="text-xs font-semibold text-navy-700 hover:text-navy-900"
                  >
                    {showExcluded ? 'Hide' : 'Show'}
                  </button>
                }
              />
              {showExcluded && (
                <table className={RT.table}>
                  <tbody>
                    {model.excludedRows.map((t) => (
                      <tr key={t.id} className={RT.detailRow}>
                        <td className={`${RT.cellLeft} tabular-nums text-gray-600`}>{formatDate(t.date)}</td>
                        <td className={`${RT.cellLeft} max-w-[420px] truncate font-medium text-navy-900`}>
                          {t.description}
                        </td>
                        <td className={`${RT.cellLeft} text-gray-700`}>{t.category_name}</td>
                        <td className={`${RT.cellRight} font-semibold`}>{fmtUsd(t.amount, { decimals: 2 })}</td>
                        <td className={`${RT.cellRight} w-[110px]`}>
                          <ExcludeButton excluded onClick={() => toggleExcluded(t.id, false)} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Card>
          )}

          <Card padded={false}>
            <Card.Header
              title={`Recurring expenses to expect · ${formatPeriod(projMonth, 'short')} (${model.series.length})`}
              subtitle={`${fmtUsd(monthView.recurringTotal)} in bills that showed up on a steady day in ≥${RECURRING_MIN_MONTHS} of ${WINDOW_MONTHS} months, or both of the last ${RECENT_MONTHS} months (≥${RECURRING_MIN_MONTHS_IF_RECENT} overall). Expected = average of the last ${RECENT_MONTHS} months. Click a row to see the actual transactions.`}
              action={
                <button
                  type="button"
                  onClick={() => setShowPatterns((v) => !v)}
                  className="text-xs font-semibold text-navy-700 hover:text-navy-900"
                >
                  {showPatterns ? 'Hide' : 'Show'}
                </button>
              }
            />
            {showPatterns && (
              <table className={RT.table}>
                <thead className={RT.head}>
                  <tr>
                    <th className={`${RT.th} ${RT.thLeft} w-[90px]`}>Usual day</th>
                    <th className={`${RT.th} ${RT.thLeft}`}>Expense</th>
                    <th className={`${RT.th} ${RT.thLeft}`}>Seen</th>
                    <th className={`${RT.th} ${RT.thLeft}`}>Last paid</th>
                    <th className={`${RT.th} ${RT.thRight}`}>Expected</th>
                  </tr>
                </thead>
                <tbody>
                  {model.series.map((s) => {
                    const open = openSeries === s.key;
                    const seen = new Set(s.monthKeys);
                    return (
                      <Fragment key={s.key}>
                        <tr
                          className={`${RT.detailRow} cursor-pointer ${open ? 'bg-navy-50/60' : ''}`}
                          onClick={() => setOpenSeries(open ? null : s.key)}
                        >
                          <td className={`${RT.cellLeft} tabular-nums`}>
                            <span className="mr-1.5 inline-block w-3 text-gray-400">{open ? '▾' : '▸'}</span>
                            {ordinal(s.typicalDay)}
                          </td>
                          <td className={RT.cellLeft}>
                            <div className="font-medium text-navy-900">{s.label}</div>
                            <div className="max-w-[420px] truncate text-[11px] text-gray-500">{s.lastDescription}</div>
                          </td>
                          <td className={RT.cellLeft}>
                            <div
                              className="flex gap-0.5"
                              title={`Seen in ${s.monthKeys.length} of ${WINDOW_MONTHS} months`}
                            >
                              {months.map((m) => {
                                const k = `${m.year}-${String(m.month).padStart(2, '0')}`;
                                return (
                                  <span
                                    key={k}
                                    title={formatPeriod(m, 'short')}
                                    className={`inline-block h-2.5 w-2.5 rounded-sm ${
                                      seen.has(k) ? 'bg-navy-700' : 'bg-gray-200'
                                    }`}
                                  />
                                );
                              })}
                            </div>
                          </td>
                          <td className={`${RT.cellLeft} tabular-nums text-gray-600`}>
                            {formatDate(s.lastDate)} · {fmtUsd(s.lastAmount, { decimals: 2 })}
                          </td>
                          <td className={`${RT.cellRight} font-semibold`}>{fmtUsd(s.expectedAmount, { decimals: 2 })}</td>
                        </tr>
                        {open &&
                          s.txns.map((t) => (
                            <tr
                              key={t.id}
                              className={`${RT.detailRow} cursor-pointer bg-gray-50/70`}
                              onClick={() => setDetailTxnId(t.id)}
                            >
                              <td className={`${RT.cellLeft} pl-8 tabular-nums text-gray-600`}>{formatDate(t.date)}</td>
                              <td className={`${RT.cellLeft} max-w-[420px] truncate text-gray-800`} colSpan={2}>
                                {t.description}
                              </td>
                              <td className={`${RT.cellLeft} text-gray-600`}>
                                <span className="inline-flex items-center gap-1.5">
                                  <span
                                    className="inline-block h-2.5 w-1 rounded-full"
                                    style={{ backgroundColor: accountStripeHex(t.account_id) }}
                                  />
                                  {t.account_name}
                                </span>
                              </td>
                              <td className={`${RT.cellRight} text-gray-800`}>{fmtUsd(t.amount, { decimals: 2 })}</td>
                            </tr>
                          ))}
                      </Fragment>
                    );
                  })}
                  {model.series.length > 0 && (
                    <tr className={RT.detailRow}>
                      <td className={`${RT.cellLeft} font-semibold text-navy-900`} colSpan={4}>
                        Total recurring for {formatPeriod(projMonth, 'short')}
                      </td>
                      <td className={`${RT.cellRight} font-semibold`}>{fmtUsd(monthView.recurringTotal, { decimals: 2 })}</td>
                    </tr>
                  )}
                </tbody>
              </table>
            )}
          </Card>

          <p className="text-caption text-gray-500">
            {cashView ? (
              <>
                Showing withdrawals from {accountLabel} (purchases, bills, uncategorized outflows). Transfer-group
                activity (card payments, moves between your own accounts, 529 contributions) is excluded; deposits
                other than projected paychecks aren't shown.
              </>
            ) : (
              <>
                Spending excludes Income and Transfer groups (card payments, Work Expense)
                {model.excludedUncategorized > 0 &&
                  ` and ${model.excludedUncategorized} uncategorized outflow${model.excludedUncategorized === 1 ? '' : 's'}`}
                . Card purchases are shown on the purchase date, not the card payment date.
              </>
            )}{' '}
            Days 29–31 are averaged over only the months that have them.
          </p>
        </>
      )}

      <TransactionPropertiesDrawer
        open={detailTxnId !== null}
        onClose={() => setDetailTxnId(null)}
        transactionId={detailTxnId}
        schemeId={schemeQ.data ?? null}
      />
    </div>
  );
}

const EMPTY_SET: Set<string> = new Set();
const ACCOUNT_SEL_KEY = 'tf:liquidity-accounts:v1';

function ExcludeButton({ excluded, onClick }: { excluded: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold transition-colors ${
        excluded
          ? 'border-navy-300 bg-navy-50 text-navy-800 hover:bg-navy-100'
          : 'border-gray-200 bg-white text-gray-500 hover:border-neg/40 hover:text-neg'
      }`}
      title={excluded ? 'Put back into the averages' : 'Leave this transaction out of the averages'}
    >
      {excluded ? 'Include' : 'Exclude'}
    </button>
  );
}
