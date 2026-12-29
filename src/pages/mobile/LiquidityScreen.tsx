import { useState } from 'react';
import { HChart } from '@/lib/highcharts';
import { formatPeriod, MONTH_NAMES_SHORT, shiftPeriod } from '@/lib/period';
import { formatDate } from '@/lib/date';
import { fmtUsd } from '@/lib/money';
import { bsMonthToPeriod } from '@/features/balance-sheet/effective';
import { accountStripeHex } from '@/pages/transactions/txAccountColor';
import {
  RECENT_MONTHS,
  RECENT_WEIGHT,
  WINDOW_MONTHS,
  cadenceLabel,
  ordinal,
} from '@/features/liquidity/liquidityModel';
import { LIQUIDITY_COLORS, useLiquidity, type KindFilter } from '@/features/liquidity/useLiquidity';
import { LiquidityCalendar, LiquidityViewToggle, useLiquidityView } from '@/features/liquidity/LiquidityCalendar';

/**
 * Mobile Liquidity tab — same data and logic as /reports/liquidity
 * (shared via useLiquidity), laid out for a phone.
 */

const FONT = "'Figtree', system-ui";
const MONO = "'JetBrains Mono', monospace";
const NAVY = '#0d1527';
const MUTED = '#7a8196';
const LINE = '#eef0f7';

function Section({
  title, subtitle, action, children,
}: { title: string; subtitle?: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div style={{ margin: '0 16px 14px', background: '#fff', borderRadius: 14, border: `1px solid ${LINE}`, overflow: 'hidden' }}>
      <div style={{ padding: '12px 14px 8px', display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontFamily: FONT, fontWeight: 700, fontSize: 15, color: NAVY }}>{title}</div>
          {subtitle && <div style={{ fontFamily: FONT, fontSize: 12, color: MUTED, marginTop: 2, lineHeight: 1.35 }}>{subtitle}</div>}
        </div>
        {action}
      </div>
      {children}
    </div>
  );
}

function Row({
  left, sub, right, rightSub, stripe, onClick, dim, indent,
}: {
  left: React.ReactNode; sub?: React.ReactNode; right: React.ReactNode; rightSub?: React.ReactNode;
  stripe?: string; onClick?: () => void; dim?: boolean; indent?: boolean;
}) {
  return (
    <div
      onClick={onClick}
      style={{
        display: 'flex', alignItems: 'center', gap: 10, padding: `10px 14px 10px ${indent ? 28 : 14}px`,
        borderTop: `1px solid ${LINE}`, cursor: onClick ? 'pointer' : 'default',
        opacity: dim ? 0.5 : 1, background: indent ? '#fafbfd' : undefined,
      }}
    >
      {stripe && <span style={{ width: 4, height: 28, borderRadius: 2, background: stripe, flexShrink: 0 }} />}
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontFamily: FONT, fontSize: 14, fontWeight: 600, color: NAVY, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{left}</div>
        {sub && <div style={{ fontFamily: FONT, fontSize: 12, color: MUTED, marginTop: 1, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{sub}</div>}
      </div>
      <div style={{ textAlign: 'right', flexShrink: 0 }}>
        <div style={{ fontFamily: MONO, fontSize: 13, fontWeight: 700, color: NAVY }}>{right}</div>
        {rightSub && <div style={{ marginTop: 3 }}>{rightSub}</div>}
      </div>
    </div>
  );
}

function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        flexShrink: 0, padding: '6px 12px', borderRadius: 999, cursor: 'pointer',
        border: `1px solid ${on ? NAVY : '#d7dae4'}`, background: on ? NAVY : '#fff',
        color: on ? '#fff' : '#374151', fontFamily: FONT, fontSize: 12, fontWeight: 600,
        display: 'inline-flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap',
      }}
    >
      {children}
    </button>
  );
}

function SmallBtn({ onClick, children }: { onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={(e) => { e.stopPropagation(); onClick(); }}
      style={{ padding: '2px 9px', borderRadius: 999, border: '1px solid #d7dae4', background: '#fff', fontFamily: FONT, fontSize: 11, fontWeight: 600, color: '#4b5263', cursor: 'pointer' }}
    >
      {children}
    </button>
  );
}

function Tag({ tone, children }: { tone: 'navy' | 'gold' | 'gray'; children: React.ReactNode }) {
  const c = tone === 'navy' ? { bg: '#e8ebf5', fg: '#24335a' } : tone === 'gold' ? { bg: '#faf3df', fg: '#8a6d1c' } : { bg: '#f1f2f5', fg: '#6b7280' };
  return (
    <span style={{ fontFamily: FONT, fontSize: 10, fontWeight: 700, padding: '1px 7px', borderRadius: 6, background: c.bg, color: c.fg, whiteSpace: 'nowrap' }}>
      {children}
    </span>
  );
}

function ToggleLink({ open, onClick }: { open: boolean; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} style={{ background: 'none', border: 'none', fontFamily: FONT, fontSize: 12, fontWeight: 700, color: '#24335a', cursor: 'pointer', flexShrink: 0 }}>
      {open ? 'Hide' : 'Show'}
    </button>
  );
}

export function LiquidityScreen() {
  const L = useLiquidity({ chartHeight: 260, compactChart: true });
  const {
    sensitive, hideIncomeAssets, includeYearly, setIncludeYearly,
    accountInfo, accountIds, cashView, accountLabel, setAccountSel, toggleAccount,
    projOffset, setProjOffset, thisMonth, projMonth, projDim, today,
    selectedDay, setSelectedDay, kindFilter, setKindFilter,
    cashBalances, months, windowLabel, model, monthView, chartOptions,
    dayTxns, dayIncludedTotal, dayExcludedCount, upcoming, seriesByKey,
    toggleExcluded, loading, err,
  } = L;

  const [view, setView] = useLiquidityView();
  const [showBalances, setShowBalances] = useState(false);
  const [showBills, setShowBills] = useState(true);
  const [openSeries, setOpenSeries] = useState<string | null>(null);
  const [showExcluded, setShowExcluded] = useState(false);

  const projShort = formatPeriod(projMonth, 'short');

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      {/* ── Frozen sub-header: month + account ── */}
      <div style={{ flexShrink: 0, background: '#fff', borderBottom: `1px solid ${LINE}`, padding: '10px 0 10px' }}>
        <div style={{ display: 'flex', gap: 6, padding: '0 16px', alignItems: 'center' }}>
          {[0, 1, 2].map((o) => (
            <Chip key={o} on={projOffset === o} onClick={() => setProjOffset(o)}>
              {formatPeriod(shiftPeriod(thisMonth, o), 'short')}
            </Chip>
          ))}
          <label style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 5, fontFamily: FONT, fontSize: 11, color: '#4b5263', fontWeight: 600 }}>
            <input type="checkbox" checked={includeYearly} onChange={(e) => setIncludeYearly(e.target.checked)} />
            Yearly
          </label>
        </div>
        {accountInfo.list.length > 0 && (
          <div style={{ display: 'flex', gap: 6, padding: '8px 16px 0', overflowX: 'auto', WebkitOverflowScrolling: 'touch' }}>
            <Chip on={!cashView} onClick={() => setAccountSel('all')}>All accounts</Chip>
            {accountInfo.list.map((a) => (
              <Chip key={a.id} on={!!accountIds?.has(a.id)} onClick={() => toggleAccount(a.id)}>
                <span style={{ width: 4, height: 10, borderRadius: 2, background: accountStripeHex(a.id) }} />
                {a.name}
                {a.id === accountInfo.payAccount && <span style={{ fontSize: 10, opacity: 0.6 }}>· pay</span>}
              </Chip>
            ))}
          </div>
        )}
      </div>

      {/* ── Scrollable content ── */}
      <div style={{ flex: 1, overflowY: 'auto', paddingTop: 12, paddingBottom: 24 }}>
        {loading && <div style={{ padding: 40, textAlign: 'center', color: '#9aa0af', fontFamily: FONT, fontSize: 14 }}>Loading…</div>}
        {!loading && err && (
          <div style={{ padding: 24, textAlign: 'center', color: '#e5554f', fontFamily: FONT, fontSize: 14 }}>
            Couldn't load liquidity. {(err as Error).message}
          </div>
        )}
        {!loading && !err && model && model.expenses.length === 0 && (
          <div style={{ padding: 40, textAlign: 'center', color: '#9aa0af', fontFamily: FONT, fontSize: 14 }}>No categorized spending in this window yet.</div>
        )}

        {!loading && !err && model && monthView && model.expenses.length > 0 && (
          <>
            {/* Summary card */}
            <div style={{ margin: '0 16px 14px', padding: '14px 16px', background: NAVY, borderRadius: 14, borderLeft: '4px solid #c9a84c' }}>
              <div style={{ fontSize: 10, fontWeight: 700, letterSpacing: '0.12em', color: '#c9a84c', marginBottom: 4, fontFamily: FONT }}>
                PROJECTED NET · {projShort.toUpperCase()}
              </div>
              <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 8 }}>
                <div style={{ fontFamily: MONO, fontWeight: 700, fontSize: 28, lineHeight: 1.1, color: hideIncomeAssets ? '#fff' : monthView.net >= 0 ? '#34d399' : '#f87171' }}>
                  {sensitive(monthView.net)}
                </div>
                {!hideIncomeAssets && (
                  <div style={{ fontFamily: FONT, fontSize: 11, fontWeight: 700, color: monthView.net >= 0 ? '#34d399' : '#f87171' }}>
                    {monthView.net >= 0 ? 'SURPLUS' : 'SHORTFALL'}
                  </div>
                )}
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginTop: 12 }}>
                <div>
                  <div style={{ fontFamily: FONT, fontSize: 11, color: '#8e97b4' }}>Paychecks ({monthView.checks.length})</div>
                  <div style={{ fontFamily: MONO, fontSize: 15, fontWeight: 700, color: '#fff', marginTop: 2 }}>{sensitive(monthView.income)}</div>
                </div>
                <div>
                  <div style={{ fontFamily: FONT, fontSize: 11, color: '#8e97b4' }}>Expected {cashView ? 'cash out' : 'spend'}</div>
                  <div style={{ fontFamily: MONO, fontSize: 15, fontWeight: 700, color: '#fff', marginTop: 2 }}>{fmtUsd(monthView.spend)}</div>
                </div>
                <div>
                  <div style={{ fontFamily: FONT, fontSize: 11, color: '#8e97b4' }}>Recurring bills</div>
                  <div style={{ fontFamily: MONO, fontSize: 13, fontWeight: 600, color: '#cfd5e6', marginTop: 2 }}>{fmtUsd(monthView.recurringTotal)}</div>
                </div>
                <div>
                  <div style={{ fontFamily: FONT, fontSize: 11, color: '#8e97b4' }}>Tightest day</div>
                  <div style={{ fontFamily: MONO, fontSize: 13, fontWeight: 600, color: '#cfd5e6', marginTop: 2 }}>
                    {MONTH_NAMES_SHORT[projMonth.month - 1]} {ordinal(monthView.low.day)} · {sensitive(monthView.low.value)}
                  </div>
                </div>
              </div>
            </div>

            {/* Balances */}
            {cashBalances && cashBalances.rows.length > 0 && (
              <Section
                title={`On hand · ${sensitive(cashBalances.total)}`}
                subtitle={cashBalances.groupTotals.map((g) => `${g.group} ${sensitive(g.total)}`).join(' · ')}
                action={<ToggleLink open={showBalances} onClick={() => setShowBalances((v) => !v)} />}
              >
                {showBalances && cashBalances.rows.map((r) => (
                  <Row
                    key={r.id}
                    left={r.name}
                    sub={`${r.group}${r.asOf ? ` · ${formatPeriod(bsMonthToPeriod(r.asOf), 'short')}` : ''}`}
                    right={r.value == null ? '—' : sensitive(r.value, { decimals: 2 })}
                  />
                ))}
              </Section>
            )}

            {/* Chart */}
            <Section
              title="Cash in vs. out by day"
              subtitle={`${cashView ? accountLabel : 'All accounts'} · ${windowLabel}, last ${RECENT_MONTHS} months ${RECENT_WEIGHT}×. Tap a day.`}
              action={<LiquidityViewToggle view={view} onChange={setView} />}
            >
              {view === 'calendar' ? (
                <LiquidityCalendar
                  compact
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
                <div style={{ padding: '0 4px 8px' }}>{chartOptions && <HChart options={chartOptions} />}</div>
              )}
            </Section>

            {/* Day drill-down */}
            {selectedDay != null && (
              <Section
                title={`Expenses on the ${ordinal(selectedDay)}`}
                subtitle={`${dayTxns.length} txn${dayTxns.length === 1 ? '' : 's'} · ${fmtUsd(dayIncludedTotal, { decimals: 2 })} over ${model.buckets[selectedDay - 1].monthsWithDay} months${dayExcludedCount ? ` · ${dayExcludedCount} excluded` : ''}`}
                action={
                  <button type="button" onClick={() => setSelectedDay(null)} style={{ background: 'none', border: 'none', fontSize: 22, lineHeight: 1, color: '#9aa0af', cursor: 'pointer' }} aria-label="Close">×</button>
                }
              >
                <div style={{ display: 'flex', gap: 6, padding: '0 14px 10px', overflowX: 'auto' }}>
                  {(['all', 'recurring', 'additional', 'excluded'] as KindFilter[]).map((k) => (
                    <Chip key={k} on={kindFilter === k} onClick={() => setKindFilter(k)}>
                      {k[0].toUpperCase() + k.slice(1)}
                    </Chip>
                  ))}
                </div>
                {dayTxns.length === 0 && <div style={{ padding: '4px 14px 14px', fontFamily: FONT, fontSize: 13, color: MUTED }}>No matching expenses.</div>}
                {dayTxns.map((t) => (
                  <Row
                    key={t.id}
                    stripe={accountStripeHex(t.account_id)}
                    dim={t.excluded}
                    left={t.description}
                    sub={
                      <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                        {formatDate(t.date)} · {t.category_name}
                        {t.excluded ? <Tag tone="gray">Excluded</Tag> : t.kind === 'recurring'
                          ? <Tag tone="navy">{seriesByKey.get(t.seriesKey)?.label ?? 'Recurring'}</Tag>
                          : <Tag tone="gold">Additional</Tag>}
                      </span>
                    }
                    right={<span style={{ textDecoration: t.excluded ? 'line-through' : undefined }}>{fmtUsd(t.amount, { decimals: 2 })}</span>}
                    rightSub={<SmallBtn onClick={() => toggleExcluded(t.id, !t.excluded)}>{t.excluded ? 'Include' : 'Exclude'}</SmallBtn>}
                  />
                ))}
              </Section>
            )}

            {/* Paychecks */}
            <Section title="Expected paychecks" subtitle={`Projected from past pay dates · data through ${formatDate(model.asOf)}`}>
              {upcoming.length === 0 && <div style={{ padding: '4px 14px 14px', fontFamily: FONT, fontSize: 13, color: MUTED }}>No regular paychecks detected.</div>}
              {upcoming.map((p) => (
                <Row
                  key={`${p.date}-${p.payer}`}
                  stripe={LIQUIDITY_COLORS.paycheck}
                  left={p.earner}
                  sub={`${formatDate(p.date)} · ${p.payer}${p.date < today ? ' · not imported yet' : ''}`}
                  right={sensitive(p.amount, { decimals: 2 })}
                />
              ))}
            </Section>

            {/* Recurring bills */}
            <Section
              title={`Recurring bills · ${projShort} (${model.series.length})`}
              subtitle={`${fmtUsd(monthView.recurringTotal)} expected. Tap a bill to see its transactions.`}
              action={<ToggleLink open={showBills} onClick={() => setShowBills((v) => !v)} />}
            >
              {showBills && model.series.map((s) => {
                const open = openSeries === s.key;
                const seen = new Set(s.monthKeys);
                return (
                  <div key={s.key}>
                    <Row
                      onClick={() => setOpenSeries(open ? null : s.key)}
                      left={<>{open ? '▾ ' : '▸ '}{s.label}</>}
                      sub={
                        <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                          {ordinal(s.typicalDay)}
                          <span style={{ display: 'inline-flex', gap: 2 }}>
                            {months.map((m) => {
                              const k = `${m.year}-${String(m.month).padStart(2, '0')}`;
                              return <span key={k} style={{ width: 7, height: 7, borderRadius: 2, background: seen.has(k) ? '#24335a' : '#e2e5ec' }} />;
                            })}
                          </span>
                        </span>
                      }
                      right={fmtUsd(s.expectedAmount, { decimals: 2 })}
                    />
                    {open && s.txns.map((t) => (
                      <Row
                        key={t.id}
                        indent
                        stripe={accountStripeHex(t.account_id)}
                        left={<span style={{ fontWeight: 500 }}>{t.description}</span>}
                        sub={`${formatDate(t.date)} · ${t.account_name}`}
                        right={<span style={{ fontWeight: 500 }}>{fmtUsd(t.amount, { decimals: 2 })}</span>}
                      />
                    ))}
                  </div>
                );
              })}
            </Section>

            {/* Pay schedules */}
            <Section title="Pay schedules" subtitle="Bonuses and deposits under $1,000 are excluded.">
              {model.streams.map((s) => (
                <Row
                  key={s.payer}
                  left={s.earner}
                  sub={`${cadenceLabel(s)} · last ${formatDate(s.lastPayDate)}`}
                  right={sensitive(s.expectedAmount, { decimals: 2 })}
                />
              ))}
            </Section>

            {/* Excluded */}
            {model.excludedRows.length > 0 && (
              <Section
                title={`Excluded (${model.excludedRows.length})`}
                subtitle={`${fmtUsd(model.excludedRows.reduce((s, t) => s + t.amount, 0))} left out of the averages`}
                action={<ToggleLink open={showExcluded} onClick={() => setShowExcluded((v) => !v)} />}
              >
                {showExcluded && model.excludedRows.map((t) => (
                  <Row
                    key={t.id}
                    left={t.description}
                    sub={`${formatDate(t.date)} · ${t.category_name}`}
                    right={fmtUsd(t.amount, { decimals: 2 })}
                    rightSub={<SmallBtn onClick={() => toggleExcluded(t.id, false)}>Include</SmallBtn>}
                  />
                ))}
              </Section>
            )}

            <div style={{ padding: '0 20px', fontFamily: FONT, fontSize: 11, color: '#9aa0af', lineHeight: 1.4 }}>
              {WINDOW_MONTHS}-month window. Transfers and card payments are left out; card purchases count on the purchase date.
            </div>
          </>
        )}
      </div>
    </div>
  );
}
