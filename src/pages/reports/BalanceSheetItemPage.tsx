/**
 * One asset or liability: headline numbers, value trend, every entered value,
 * account settings, and (for vehicles linked to Upkeep) the vehicle's details
 * and service history. Opened from the balance sheet report.
 */

import { type ReactNode, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';
import { useHousehold } from '@/api/household';
import { fetchBalanceSheetItems, fetchBalanceSheetValues } from '@/api/balanceSheet';
import { fetchUpkeepAsset, upkeepAssetUrl } from '@/api/upkeepAsset';
import { ItemTrendChart, type ItemTrendPoint } from '@/features/balance-sheet/ItemTrendChart';
import {
  bsMonthToPeriod,
  effectiveValueAt,
  periodToBsMonth,
  valuesForItem,
  type BsItem,
} from '@/features/balance-sheet/effective';
import { equityGroupLabel } from '@/features/balance-sheet/report';
import { CHART } from '@/lib/highcharts';
import { fmtMoney, fmtPct } from '@/lib/money';
import { formatPeriod, shiftPeriod, type Period } from '@/lib/period';
import { useAppPeriod } from '@/lib/appPeriodContext';
import { usePrivacyMode } from '@/lib/privacyModeContext';
import { maskUsd, PRIVACY_USD_PLACEHOLDER } from '@/lib/privacyMoney';
import { StatusPanel } from '@/components/StatusPanel';
import { Badge, Card, Kpi, RT } from '@/components/ds';

/** The loan against an asset: same group, named the same or "<asset> Loan" / "<asset> Mortgage". */
function findLoan(item: BsItem, items: BsItem[]): BsItem | null {
  if (item.type !== 'asset') return null;
  const base = item.name.trim().toLowerCase();
  const names = new Set([base, `${base} loan`, `${base} mortgage`]);
  return (
    items.find(
      (i) =>
        i.type === 'liability' &&
        i.is_active &&
        i.equity_group === item.equity_group &&
        names.has(i.name.trim().toLowerCase()),
    ) ?? null
  );
}

function fmtDate(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

export function BalanceSheetItemPage() {
  const { itemId } = useParams<{ itemId: string }>();
  const household = useHousehold();
  const { period } = useAppPeriod();
  const { hideIncomeAssets } = usePrivacyMode();
  const $ = (n: number) => maskUsd(hideIncomeAssets, n, true);
  const signed = (n: number) =>
    hideIncomeAssets
      ? PRIVACY_USD_PLACEHOLDER
      : `${n > 0 ? '+' : n < 0 ? '−' : ''}$${fmtMoney(Math.abs(n))}`;

  const itemsQ = useQuery({
    queryKey: ['bs-items', household?.id],
    enabled: !!household?.id,
    queryFn: () => fetchBalanceSheetItems(household!.id),
  });
  const valuesQ = useQuery({
    queryKey: ['bs-values', household?.id],
    enabled: !!household?.id,
    queryFn: () => fetchBalanceSheetValues(household!.id),
  });

  const items = itemsQ.data ?? [];
  const values = valuesQ.data ?? [];
  const item = items.find((i) => i.id === itemId) ?? null;
  const loan = item ? findLoan(item, items) : null;

  const upkeepId = item?.upkeep_asset_id ?? null;
  const upkeepQ = useQuery({
    queryKey: ['upkeep-asset', upkeepId],
    enabled: !!upkeepId,
    queryFn: () => fetchUpkeepAsset(upkeepId!),
  });

  const entries = useMemo(() => (itemId ? valuesForItem(values, itemId) : []), [values, itemId]);
  const targetIso = periodToBsMonth(period);
  const loanId = loan?.id ?? null;

  const trend = useMemo<ItemTrendPoint[]>(() => {
    if (!itemId || entries.length === 0 || entries[0].as_of_month > targetIso) return [];
    const entered = new Set(entries.map((e) => e.as_of_month));
    const out: ItemTrendPoint[] = [];
    let p: Period = bsMonthToPeriod(entries[0].as_of_month);
    for (let iso = periodToBsMonth(p); iso <= targetIso; iso = periodToBsMonth(p)) {
      out.push({
        label: formatPeriod(p, 'short'),
        value: effectiveValueAt(values, itemId, iso),
        entered: entered.has(iso),
        loan: loanId ? effectiveValueAt(values, loanId, iso) : null,
      });
      p = shiftPeriod(p, 1);
    }
    return out;
  }, [entries, values, itemId, loanId, targetIso]);

  const back = (
    <Link
      to="/reports/balance-sheet"
      className="mb-4 inline-block text-sm font-medium text-navy-700 hover:text-navy-900 hover:underline"
    >
      ← Balance sheet report
    </Link>
  );

  const error = itemsQ.error ?? valuesQ.error;
  if (error) {
    return (
      <div>
        {back}
        <StatusPanel kind="error" message="Couldn't load this account." detail={(error as Error).message} />
      </div>
    );
  }
  if (!itemsQ.data || !valuesQ.data) return <StatusPanel kind="loading" message="Loading…" />;
  if (!item) {
    return (
      <div>
        {back}
        <StatusPanel kind="empty" message="This account no longer exists." />
      </div>
    );
  }

  const at = (iso: string) => effectiveValueAt(values, item.id, iso);
  const current = at(targetIso);
  const prior = at(periodToBsMonth(shiftPeriod(period, -1)));
  const yearStart = at(periodToBsMonth({ year: period.year - 1, month: 12 }));
  const first = entries[0] ?? null;
  const latest = entries.filter((e) => e.as_of_month <= targetIso).at(-1) ?? null;
  const loanBalance = loan ? effectiveValueAt(values, loan.id, targetIso) : null;

  // Growth is good for assets and bad for debts.
  const trendFor = (base: number | null, suffix = '') => {
    if (hideIncomeAssets || current == null || base == null) return undefined;
    const d = current - base;
    const good = item.type === 'liability' ? d < 0 : d > 0;
    return {
      direction: d === 0 ? ('neutral' as const) : good ? ('pos' as const) : ('neg' as const),
      text: base === 0 ? suffix : `${fmtPct((d / Math.abs(base)) * 100, { decimals: 1 })}${suffix}`,
    };
  };
  const change = (base: number | null) =>
    current == null || base == null ? '—' : signed(current - base);

  const isLiability = item.type === 'liability';
  const noun = isLiability ? 'Balance' : 'Value';
  const u = upkeepQ.data ?? null;
  const lastMileage = u?.service.find((s) => s.mileage != null) ?? null;
  const sourceUrl = item.value_source_url
    ? /^https?:\/\//.test(item.value_source_url)
      ? item.value_source_url
      : `https://${item.value_source_url}`
    : null;

  return (
    <div className="display-num">
      {back}

      <div className="mb-5 flex flex-wrap items-center gap-2">
        <h2 className="mr-1 text-h2 text-navy-900">{item.name}</h2>
        <Badge tone={isLiability ? 'neg' : item.type === 'asset' ? 'pos' : 'neutral'}>
          {isLiability ? 'Liability' : item.type === 'asset' ? 'Asset' : 'Off balance sheet'}
        </Badge>
        <Badge tone="outline">{equityGroupLabel(item.equity_group)}</Badge>
        {item.auto_value_enabled && <Badge tone="info">Auto</Badge>}
        {!item.is_active && <Badge tone="neutral">Archived</Badge>}
      </div>

      <div className="space-y-6">
        <div className={`grid gap-4 sm:grid-cols-2 ${loan ? 'xl:grid-cols-4' : 'xl:grid-cols-3'}`}>
          <Kpi
            label={noun}
            value={current == null ? '—' : $(current)}
            subtitle={
              latest == null
                ? `No value on or before ${formatPeriod(period)}`
                : latest.as_of_month === targetIso
                  ? `Entered for ${formatPeriod(period)}`
                  : `Carried forward from ${formatPeriod(bsMonthToPeriod(latest.as_of_month))}`
            }
          />
          <Kpi label="vs last month" value={<span className="whitespace-nowrap">{change(prior)}</span>} trend={trendFor(prior)} />
          {yearStart != null ? (
            <Kpi
              label="Year to date"
              value={change(yearStart)}
              subtitle={`Since Dec ${period.year - 1}`}
              trend={trendFor(yearStart)}
            />
          ) : (
            <Kpi
              label="Since first entry"
              value={first && first.as_of_month <= targetIso ? change(first.value) : '—'}
              subtitle={first ? `Since ${formatPeriod(bsMonthToPeriod(first.as_of_month))}` : undefined}
              trend={first && first.as_of_month <= targetIso ? trendFor(first.value) : undefined}
            />
          )}
          {loan && (
            <Kpi
              label="Equity"
              value={current == null ? '—' : $(current - (loanBalance ?? 0))}
              subtitle={
                <>
                  After{' '}
                  <Link to={`/reports/balance-sheet/${loan.id}`} className="underline hover:text-navy-900">
                    {loan.name === item.name ? 'loan' : loan.name}
                  </Link>{' '}
                  of {loanBalance == null ? '—' : $(loanBalance)}
                </>
              }
            />
          )}
        </div>

        <Card padded={false}>
          <Card.Header
            title={`${noun} over time`}
            subtitle={`Through ${formatPeriod(period)}. Dots are months with an entered value; the rest carry the last one forward.`}
          />
          <Card.Section>
            {hideIncomeAssets ? (
              <div className="flex h-[300px] items-center justify-center text-sm text-gray-400">Trend hidden</div>
            ) : trend.length === 0 ? (
              <div className="flex h-[300px] items-center justify-center text-sm text-gray-400">
                No values on or before {formatPeriod(period)}
              </div>
            ) : (
              <ItemTrendChart
                points={trend}
                name={item.name}
                color={isLiability ? CHART.neg : CHART.navy700}
                loanName={loan ? (loan.name === item.name ? `${loan.name} loan` : loan.name) : null}
              />
            )}
          </Card.Section>
        </Card>

        <div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-2">
          <Card padded={false}>
            <Card.Header
              title="Value history"
              subtitle={`${entries.length} entered ${entries.length === 1 ? 'value' : 'values'}`}
              action={
                <Link to="/balance-sheet" className="text-caption text-navy-700 underline hover:text-navy-900">
                  Edit values
                </Link>
              }
            />
            <div className="overflow-x-auto">
              <table className={RT.table}>
                <thead className={RT.head}>
                  <tr>
                    <th className={`${RT.th} ${RT.thLeft}`}>Month</th>
                    <th className={`${RT.th} ${RT.thRight}`}>{noun}</th>
                    <th className={`${RT.th} ${RT.thRight}`}>Change</th>
                    <th className={`${RT.th} ${RT.thLeft}`}>Notes</th>
                  </tr>
                </thead>
                <tbody>
                  {entries
                    .map((e, i) => ({ e, d: i > 0 ? e.value - entries[i - 1].value : null }))
                    .reverse()
                    .map(({ e, d }) => (
                      <tr key={e.id} className={RT.detailRow}>
                        <td className={`${RT.cellLeft} whitespace-nowrap`}>
                          {formatPeriod(bsMonthToPeriod(e.as_of_month), 'short')}
                        </td>
                        <td className={RT.cellRight}>{$(e.value)}</td>
                        <td
                          className={`${RT.cellRight} whitespace-nowrap ${
                            !d ? 'text-gray-400' : (isLiability ? d < 0 : d > 0) ? 'text-pos' : 'text-neg'
                          }`}
                        >
                          {d == null ? '—' : signed(d)}
                        </td>
                        <td className={`${RT.cellLeft} text-xs text-gray-500`}>
                          {hideIncomeAssets ? '' : e.notes ?? ''}
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
              {entries.length === 0 && (
                <div className="px-5 py-4 text-sm text-gray-400">No values entered yet.</div>
              )}
            </div>
          </Card>

          <div className="space-y-6">
            <Card padded={false}>
              <Card.Header
                title="Details"
                action={
                  <Link to="/settings/accounts" className="text-caption text-navy-700 underline hover:text-navy-900">
                    Manage account
                  </Link>
                }
              />
              <Card.Section>
                <dl className="space-y-2.5 text-sm">
                  <Row label="Group">{equityGroupLabel(item.equity_group)}</Row>
                  <Row label="Last updated">
                    {entries.length > 0
                      ? formatPeriod(bsMonthToPeriod(entries[entries.length - 1].as_of_month))
                      : 'Never'}
                  </Row>
                  <Row label="Monthly reminder">{item.track_monthly_updates ? 'On' : 'Off'}</Row>
                  {item.auto_value_available && (
                    <Row label="Auto-fill">{item.auto_value_enabled ? 'On, 1st of each month' : 'Off'}</Row>
                  )}
                  {sourceUrl && (
                    <Row label="Value source">
                      <a
                        href={sourceUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-navy-700 underline hover:text-navy-900"
                      >
                        Open source
                      </a>
                    </Row>
                  )}
                </dl>
              </Card.Section>
            </Card>

            {upkeepId && (
              <Card padded={false}>
                <Card.Header
                  title="From Upkeep"
                  subtitle={u?.name}
                  action={
                    <a
                      href={upkeepAssetUrl(upkeepId)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-caption text-navy-700 underline hover:text-navy-900"
                    >
                      Open in Upkeep
                    </a>
                  }
                />
                <Card.Section>
                  {upkeepQ.isLoading ? (
                    <p className="text-sm text-gray-400">Loading…</p>
                  ) : !u ? (
                    <p className="text-sm text-gray-500">
                      {upkeepQ.error ? "Couldn't load the Upkeep record." : 'The Upkeep record was not found.'}
                    </p>
                  ) : (
                    <>
                      <dl className="space-y-2.5 text-sm">
                        {u.model_number && <Row label="Model">{u.model_number}</Row>}
                        {u.serial_number && <Row label="VIN / serial">{u.serial_number}</Row>}
                        {u.purchase_date && <Row label="Purchased">{fmtDate(u.purchase_date)}</Row>}
                        {u.purchase_price != null && <Row label="Purchase price">{$(u.purchase_price)}</Row>}
                        {u.warranty_expiry && <Row label="Warranty ends">{fmtDate(u.warranty_expiry)}</Row>}
                        {lastMileage && (
                          <Row label="Last mileage">
                            {fmtMoney(lastMileage.mileage!)}
                            {lastMileage.service_date && ` on ${fmtDate(lastMileage.service_date)}`}
                          </Row>
                        )}
                      </dl>
                      {u.description && (
                        <p className="mt-4 whitespace-pre-line break-words border-t border-navy-100 pt-4 text-sm text-gray-600">
                          {u.description}
                        </p>
                      )}
                      <div className="mt-4 border-t border-navy-100 pt-4">
                        <div className="text-label uppercase text-gray-500">Service history</div>
                        {u.service.length === 0 ? (
                          <p className="mt-2 text-sm text-gray-400">No service logged.</p>
                        ) : (
                          <ul className="mt-2 space-y-2.5">
                            {u.service.map((s) => (
                              <li key={s.id} className="text-sm">
                                <div className="text-gray-800">{s.title}</div>
                                <div className="text-xs text-gray-500">
                                  {[
                                    s.service_date && fmtDate(s.service_date),
                                    s.provider,
                                    s.mileage != null && `${fmtMoney(s.mileage)} mi`,
                                    s.cost != null && `$${fmtMoney(s.cost)}`,
                                  ]
                                    .filter(Boolean)
                                    .join(' · ')}
                                </div>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </>
                  )}
                </Card.Section>
              </Card>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex justify-between gap-6">
      <dt className="shrink-0 text-gray-500">{label}</dt>
      <dd className="min-w-0 break-words text-right font-medium text-navy-900">{children}</dd>
    </div>
  );
}
