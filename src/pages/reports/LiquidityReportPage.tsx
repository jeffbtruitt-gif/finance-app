import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchLiquidityExclusions, setLiquidityExcluded } from '@/api/liquidityExclusions';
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
  RECURRING_DAY_TOLERANCE,
  buildDayBuckets,
  cadenceLabel,
  classifyExpenses,
  isSpendTransaction,
  daysInMonth,
  inferPayStreams,
  ordinal,
  projectPaychecks,
  recurringPatterns,
  windowMonths,
  type ClassifiedExpense,
  type ExpenseKind,
  type MatchMode,
} from '@/features/liquidity/liquidityModel';

/**
 * Liquidity report — monthly vintage view.
 *
 * Average spend by day-of-month (1–31) over the trailing 6 complete months,
 * split into recurring vs additional (negative bars), overlaid with the
 * projected paychecks for a chosen upcoming month (positive bars) and a
 * cumulative net line. Click any day to see every expense on that day.
 */

const COLORS = {
  recurring: CHART.navy700,
  additional: CHART.gold500,
  line: CHART.navy900,
  earner: ['#1e7e5a', '#22a39f', '#3a9e6f', '#3884c2'] as string[],
};

type KindFilter = 'all' | ExpenseKind | 'excluded';

type DayRow = ClassifiedExpense & { excluded?: boolean };

export function LiquidityReportPage() {
  const household = useHousehold();
  const { period } = useAppPeriod();
  const { sensitive, hideIncomeAssets } = usePrivacyUsdFormatters();

  const [includeYearly, setIncludeYearly] = useState(true);
  const [matchMode, setMatchMode] = useState<MatchMode>('similar');
  const [projOffset, setProjOffset] = useState(0);
  const [selectedDay, setSelectedDay] = useState<number | null>(null);
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [showPatterns, setShowPatterns] = useState(false);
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

  const model = useMemo(() => {
    if (!txQ.data || months.length === 0) return null;
    const txns = txQ.data;
    // Excluded outliers are dropped before averaging AND before recurring
    // detection, so they can't make (or break) a recurring pattern.
    const included = txns.filter((t) => !excludedIds.has(t.id));
    const expenses = classifyExpenses(included, months, { includeYearly, matchMode });
    const windowKeys = new Set(months.map((m) => `${m.year}-${String(m.month).padStart(2, '0')}`));
    const excludedRows: DayRow[] = txns
      .filter(
        (t) =>
          excludedIds.has(t.id) &&
          windowKeys.has(t.date.slice(0, 7)) &&
          isSpendTransaction(t, { includeYearly }),
      )
      .map((t) => ({
        ...t,
        day: Number(t.date.slice(8, 10)),
        monthKey: t.date.slice(0, 7),
        kind: 'additional' as const,
        monthsMatched: 0,
        matchKey: '',
        excluded: true,
      }))
      .sort((a, b) => b.amount - a.amount);
    const buckets = buildDayBuckets(expenses, months);
    const patterns = recurringPatterns(expenses);
    const excludedUncategorized = txns.filter(
      (t) => !t.category_id && t.amount > 0 && months.some((m) => t.date.startsWith(`${m.year}-${String(m.month).padStart(2, '0')}`)),
    ).length;

    const asOf = txns.reduce((mx, t) => (t.date > mx ? t.date : mx), '0000-00-00');
    const streams = inferPayStreams(txns, asOf);
    const horizon = periodEndIso(shiftPeriod(thisMonth, 3));
    const projected = projectPaychecks(streams, horizon);

    const totalRec = buckets.reduce((s, b) => s + b.recurringAvg, 0);
    const totalAdd = buckets.reduce((s, b) => s + b.additionalAvg, 0);
    return { expenses, excludedRows, buckets, patterns, streams, projected, asOf, totalRec, totalAdd, excludedUncategorized };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [txQ.data, months, includeYearly, matchMode, excludedIds]);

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
      run += inc - b.recurringAvg - b.additionalAvg;
      cumulative.push(run);
      if (run < low.value) low = { day: d, value: run };
    }
    const income = checks.reduce((s, c) => s + c.amount, 0);
    // Spend for the projected month only counts days that exist in it.
    const spend = model.buckets
      .filter((b) => b.day <= projDim)
      .reduce((s, b) => s + b.recurringAvg + b.additionalAvg, 0);
    return { checks, incomeByEarner, cumulative, low, income, spend, net: income - spend };
  }, [model, earners, projMonth.year, projMonth.month, projDim]);

  const chartOptions = useMemo<Highcharts.Options | null>(() => {
    if (!model || !monthView) return null;
    const days = Array.from({ length: 31 }, (_, i) => i + 1);
    const posFmt = (n: number) => (hideIncomeAssets ? '$-' : fmtUsd(n));
    const incomeSeries: Highcharts.SeriesColumnOptions[] = earners.map((e, i) => ({
      type: 'column',
      name: `${e} paycheck`,
      legendIndex: i,
      color: COLORS.earner[i % COLORS.earner.length],
      stack: 'flow',
      data: monthView.incomeByEarner.get(e)!.map((v) => (v ? v : null)),
    }));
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
      yAxis: [
        {
          plotLines: [{ value: 0, color: CHART.navy300, width: 1.5, zIndex: 3 }],
          labels: {
            formatter() {
              const v = Number(this.value);
              return v > 0 && hideIncomeAssets ? '' : compactUsd(v);
            },
          },
        },
        {
          opposite: true,
          gridLineWidth: 0,
          title: { text: 'Cumulative net', style: { color: CHART.gray, fontSize: '11px' } },
          labels: {
            formatter() {
              return hideIncomeAssets ? '' : compactUsd(Number(this.value));
            },
          },
        },
      ],
      tooltip: {
        shared: true,
        formatter() {
          const idx = Number((this as any).points?.[0]?.point?.index ?? (this as any).point?.index ?? 0);
          const day = idx + 1;
          const b = model.buckets[idx];
          const rows: Array<{ label: string; value: string; color?: string }> = [];
          earners.forEach((e, i) => {
            const v = monthView.incomeByEarner.get(e)![idx];
            if (v) rows.push({ label: `${e} paycheck`, value: posFmt(v), color: COLORS.earner[i % COLORS.earner.length] });
          });
          rows.push({ label: 'Recurring (avg)', value: `−${fmtUsd(b.recurringAvg)}`, color: COLORS.recurring });
          rows.push({ label: 'Additional (avg)', value: `−${fmtUsd(b.additionalAvg)}`, color: COLORS.additional });
          const cum = monthView.cumulative[idx];
          if (cum != null) rows.push({ label: 'Cumulative net', value: hideIncomeAssets ? '$-' : fmtUsd(cum) });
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
        ...incomeSeries,
        // Highcharts stacks later series closest to the axis (reversedStacks),
        // so Additional is listed first to keep Recurring hugging the x-axis.
        // legendIndex keeps Recurring first in the legend.
        {
          type: 'column',
          name: 'Additional spend',
          color: COLORS.additional,
          stack: 'flow',
          legendIndex: earners.length + 1,
          data: model.buckets.map((b) => -b.additionalAvg),
        },
        {
          type: 'column',
          name: 'Recurring spend',
          color: COLORS.recurring,
          stack: 'flow',
          legendIndex: earners.length,
          data: model.buckets.map((b) => -b.recurringAvg),
        },
        {
          type: 'line',
          name: 'Cumulative net',
          legendIndex: earners.length + 2,
          yAxis: 1,
          color: COLORS.line,
          lineWidth: 2,
          dashStyle: 'ShortDash',
          marker: { enabled: false },
          step: 'center' as any,
          data: monthView.cumulative,
          zIndex: 5,
        },
      ],
    };
  }, [model, monthView, earners, selectedDay, hideIncomeAssets, projMonth.month]);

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

  const loading = schemeQ.isLoading || latestQ.isLoading || txQ.isLoading || exclQ.isLoading;
  const err = schemeQ.error ?? latestQ.error ?? txQ.error ?? exclQ.error;
  const windowLabel =
    months.length > 0 ? `${formatPeriod(months[0], 'short')} – ${formatPeriod(months[months.length - 1], 'short')}` : '';

  return (
    <div className="display-num space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <p className="text-sm text-gray-600">
          Average spend by day of month over{' '}
          <span className="font-semibold text-navy-900">{windowLabel}</span> ({WINDOW_MONTHS} complete
          months), against projected paychecks for{' '}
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
          <div
            className="flex gap-1 rounded-full border border-navy-200 bg-white p-0.5"
            title="Exact: same description and amount. Similar: same category, amount within 10%."
          >
            {(['similar', 'exact'] as MatchMode[]).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setMatchMode(m)}
                className={`rounded-full px-3 py-1 text-xs font-semibold transition-colors ${
                  matchMode === m ? 'bg-navy-800 text-white' : 'text-navy-700 hover:bg-navy-50'
                }`}
              >
                {m === 'exact' ? 'Exact match' : 'Similar match'}
              </button>
            ))}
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
              label="Avg monthly spend"
              value={fmtUsd(model.totalRec + model.totalAdd)}
              subtitle={`${fmtUsd(model.totalRec)} recurring · ${fmtUsd(model.totalAdd)} additional`}
            />
            <Kpi
              label={`Expected paychecks · ${formatPeriod(projMonth, 'short')}`}
              value={sensitive(monthView.income)}
              subtitle={`${monthView.checks.length} deposit${monthView.checks.length === 1 ? '' : 's'} projected`}
            />
            <Kpi
              label="Projected net for month"
              value={sensitive(monthView.net)}
              subtitle="Paychecks − average spend"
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
              subtitle={`Spend bars are ${WINDOW_MONTHS}-month averages by transaction date. Recurring = ${
                matchMode === 'exact' ? 'same description & amount' : 'same category, amount within 10%'
              } in ≥${RECURRING_MIN_MONTHS} of ${WINDOW_MONTHS} months within ±${RECURRING_DAY_TOLERANCE} days. Click a day to drill in.`}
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
                              {t.kind === 'recurring' ? `Recurring · ${t.monthsMatched}/${WINDOW_MONTHS}` : 'Additional'}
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
              title={`Recurring expenses detected (${model.patterns.length})`}
              subtitle="The transactions that make up the navy bars."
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
                    <th className={`${RT.th} ${RT.thLeft}`}>Typical day</th>
                    <th className={`${RT.th} ${RT.thLeft}`}>Description</th>
                    <th className={`${RT.th} ${RT.thLeft}`}>Category</th>
                    <th className={`${RT.th} ${RT.thLeft}`}>Months</th>
                    <th className={`${RT.th} ${RT.thRight}`}>Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {model.patterns.map((p) => (
                    <tr
                      key={p.matchKey}
                      className={`${RT.detailRow} cursor-pointer`}
                      onClick={() => {
                        setSelectedDay(p.typicalDay);
                        setKindFilter('recurring');
                      }}
                    >
                      <td className={`${RT.cellLeft} tabular-nums`}>{ordinal(p.typicalDay)}</td>
                      <td className={`${RT.cellLeft} max-w-[420px] truncate font-medium text-navy-900`}>
                        {p.description}
                      </td>
                      <td className={`${RT.cellLeft} text-gray-700`}>{p.category}</td>
                      <td className={`${RT.cellLeft} tabular-nums text-gray-600`}>
                        {p.monthsSeen}/{WINDOW_MONTHS}
                      </td>
                      <td className={RT.cellRight}>{fmtUsd(p.amount, { decimals: 2 })}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>

          <p className="text-caption text-gray-500">
            Spending excludes Income and Transfer groups (card payments, Work Expense)
            {model.excludedUncategorized > 0 &&
              ` and ${model.excludedUncategorized} uncategorized outflow${model.excludedUncategorized === 1 ? '' : 's'}`}
            . Card purchases are shown on the purchase date, not the card payment date. Days 29–31 are
            averaged over only the months that have them.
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
