import { Fragment, useState } from 'react';
import { bsMonthToPeriod } from '@/features/balance-sheet/effective';
import { formatPeriod, MONTH_NAMES_SHORT, shiftPeriod } from '@/lib/period';
import { formatDate } from '@/lib/date';
import { fmtUsd } from '@/lib/money';
import { HChart } from '@/lib/highcharts';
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
  cadenceLabel,
  ordinal,
} from '@/features/liquidity/liquidityModel';
import { useLiquidity, type KindFilter } from '@/features/liquidity/useLiquidity';
import { LiquidityCalendar, LiquidityViewToggle, useLiquidityView } from '@/features/liquidity/LiquidityCalendar';

/**
 * Liquidity report — monthly vintage view.
 *
 * Average spend by day-of-month (1–31) over the trailing 6 complete months,
 * split into recurring vs additional (negative bars), overlaid with the
 * projected paychecks for a chosen upcoming month (one positive "Paycheck"
 * series; the earner is shown in the tooltip). Click any day to see every
 * expense on that day.
 */

export function LiquidityReportPage() {
  const {
    sensitive, hideIncomeAssets, includeYearly, setIncludeYearly,
    accountInfo, accountIds, cashView, accountLabel, setAccountSel, toggleAccount,
    projOffset, setProjOffset, thisMonth, projMonth, projDim, today,
    selectedDay, setSelectedDay, kindFilter, setKindFilter,
    cashBalances, months, windowLabel, model, monthView, chartOptions,
    dayTxns, dayIncludedTotal, dayExcludedCount, upcoming, seriesByKey,
    toggleExcluded, loading, err, schemeId,
  } = useLiquidity();
  const [view, setView] = useLiquidityView();
  const [showPatterns, setShowPatterns] = useState(true);
  const [openSeries, setOpenSeries] = useState<string | null>(null);
  const [detailTxnId, setDetailTxnId] = useState<string | null>(null);
  const [showExcluded, setShowExcluded] = useState(false);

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
              title={view === 'calendar' ? `Liquidity calendar — ${formatPeriod(projMonth)}` : 'Monthly vintage — cash in vs. cash out by day'}
              subtitle={`Navy = recurring bills at their expected amount on their usual day. Gold = other spend, a ${WINDOW_MONTHS}-month day-of-month average where the last ${RECENT_MONTHS} months count ${RECENT_WEIGHT}×. Click a day to drill in.`}
              action={<LiquidityViewToggle view={view} onChange={setView} />}
            />
            {view === 'calendar' ? (
              <LiquidityCalendar
                model={model}
                monthView={monthView}
                projMonth={projMonth}
                projDim={projDim}
                today={today}
                hideIncomeAssets={hideIncomeAssets}
                selectedDay={selectedDay}
                setSelectedDay={setSelectedDay}
              />
            ) : (
              <div className="px-3 pb-3 pt-2">{chartOptions && <HChart options={chartOptions} />}</div>
            )}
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
        schemeId={schemeId}
      />
    </div>
  );
}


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
