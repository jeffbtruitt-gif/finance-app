import { useMemo, useState } from 'react';
import { MONTH_NAMES_SHORT } from '@/lib/period';
import { fmtUsd } from '@/lib/money';
import { ordinal } from '@/features/liquidity/liquidityModel';
import { LIQUIDITY_COLORS, type useLiquidity } from '@/features/liquidity/useLiquidity';

/**
 * Calendar view of the Liquidity by-day report. Uses the same per-day numbers
 * as the chart (useLiquidity), laid out as the projected month. Shared by the
 * desktop page and, with `compact`, the mobile tab.
 */

export type LiquidityView = 'chart' | 'calendar';
const VIEW_KEY = 'tf:liquidity-view:v1';

/** Chart/Calendar choice, remembered on this device. */
export function useLiquidityView(): [LiquidityView, (v: LiquidityView) => void] {
  const [view, setView] = useState<LiquidityView>(() => {
    try {
      return localStorage.getItem(VIEW_KEY) === 'calendar' ? 'calendar' : 'chart';
    } catch {
      return 'chart';
    }
  });
  return [
    view,
    (v) => {
      setView(v);
      try {
        localStorage.setItem(VIEW_KEY, v);
      } catch {
        /* ignore */
      }
    },
  ];
}

export function LiquidityViewToggle({ view, onChange }: { view: LiquidityView; onChange: (v: LiquidityView) => void }) {
  return (
    <div className="flex gap-1 rounded-full border border-navy-200 bg-white p-0.5">
      {(['chart', 'calendar'] as const).map((v) => (
        <button
          key={v}
          type="button"
          aria-pressed={view === v}
          onClick={() => onChange(v)}
          className={`rounded-full px-3 py-1 text-xs font-semibold capitalize transition-colors ${
            view === v ? 'bg-navy-800 text-white' : 'text-navy-700 hover:bg-navy-50'
          }`}
        >
          {v}
        </button>
      ))}
    </div>
  );
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** $85, $1.2K, $12K — short enough for a phone-width cell. */
function shortUsd(n: number): string {
  if (n < 999.5) return `$${Math.round(n)}`;
  const k = n / 1000;
  return `$${k < 9.95 ? k.toFixed(1).replace(/\.0$/, '') : Math.round(k)}K`;
}

type Liquidity = ReturnType<typeof useLiquidity>;
type Props = Pick<
  Liquidity,
  'projMonth' | 'projDim' | 'today' | 'hideIncomeAssets' | 'selectedDay' | 'setSelectedDay'
> & {
  model: NonNullable<Liquidity['model']>;
  monthView: NonNullable<Liquidity['monthView']>;
  compact?: boolean;
};

export function LiquidityCalendar({
  model, monthView, projMonth, projDim, today, hideIncomeAssets, selectedDay, setSelectedDay, compact = false,
}: Props) {
  const prefix = `${projMonth.year}-${String(projMonth.month).padStart(2, '0')}`;

  const days = useMemo(
    () =>
      Array.from({ length: projDim }, (_, i) => {
        const day = i + 1;
        const iso = `${prefix}-${String(day).padStart(2, '0')}`;
        const checks = monthView.checks.filter((c) => c.date === iso);
        return {
          day,
          iso,
          checks,
          pay: checks.reduce((s, c) => s + c.amount, 0),
          bills: model.series
            .filter((s) => Math.min(s.typicalDay, projDim) === day)
            .sort((a, b) => b.expectedAmount - a.expectedAmount),
          recurring: monthView.recurringByDay[i],
          additional: model.buckets[i].additionalAvg,
        };
      }),
    [model, monthView, prefix, projDim],
  );

  const lead = new Date(projMonth.year, projMonth.month - 1, 1).getDay();
  const trail = (7 - ((lead + projDim) % 7)) % 7;
  const blank = (key: string) => <div key={key} className="bg-gray-50" />;

  return (
    <div>
      <div className={`flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] font-medium text-gray-600 ${compact ? 'px-3 pb-2' : 'px-5 py-3'}`}>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-3 w-3 rounded-full bg-navy-800" /> Today
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-3 w-3 rounded-sm" style={{ background: '#d5eee2', border: `1px solid ${LIQUIDITY_COLORS.paycheck}` }} /> Payday
        </span>
        <Mark color={LIQUIDITY_COLORS.recurring} label="Recurring" />
        <Mark color={LIQUIDITY_COLORS.additional} label="Additional" round />
      </div>

      <div className="grid grid-cols-7 border-t border-navy-100">
        {WEEKDAYS.map((w) => (
          <div key={w} className="py-1.5 text-center text-[11px] font-semibold text-gray-500">
            {compact ? w[0] : w}
          </div>
        ))}
      </div>

      <div className="grid grid-cols-7 gap-px border-t border-navy-100 bg-navy-100">
        {Array.from({ length: lead }, (_, i) => blank(`lead-${i}`))}
        {days.map((d) => {
          const isToday = d.iso === today;
          const isPay = d.checks.length > 0;
          const selected = selectedDay === d.day;
          const hasRec = d.recurring >= 0.5;
          const hasAdd = d.additional >= 0.5;
          const label = [
            `${MONTH_NAMES_SHORT[projMonth.month - 1]} ${ordinal(d.day)}${isToday ? ' (today)' : ''}`,
            ...d.checks.map((c) => `Payday, ${c.earner}${hideIncomeAssets ? '' : `: ${fmtUsd(c.amount)}`}`),
            ...d.bills.map((b) => `Recurring, ${b.label}: ${fmtUsd(b.expectedAmount)}`),
            ...(hasAdd ? [`Additional spend, average: ${fmtUsd(d.additional)}`] : []),
          ].join('\n');
          const shadow = [
            selected ? 'inset 0 0 0 2px #c9a84c' : isToday ? 'inset 0 0 0 2px #1a2744' : '',
            isPay ? `inset 0 ${selected || isToday ? 5 : 3}px 0 0 ${LIQUIDITY_COLORS.paycheck}` : '',
          ].filter(Boolean).join(', ');
          return (
            <button
              key={d.day}
              type="button"
              title={label}
              aria-label={label}
              aria-pressed={selected}
              aria-current={isToday ? 'date' : undefined}
              onClick={() => setSelectedDay(selected ? null : d.day)}
              style={{ background: isPay ? '#e6f5ee' : isToday ? '#f4f5fb' : '#fff', boxShadow: shadow || undefined }}
              className={`flex min-w-0 flex-col items-stretch text-left transition-[filter] hover:brightness-95 ${
                compact ? 'min-h-[74px] gap-0.5 px-1 pb-1 pt-1.5' : 'min-h-[118px] gap-1 p-2 pt-2.5'
              }`}
            >
              <span className="flex items-center justify-between gap-1">
                <span
                  className={`inline-flex items-center justify-center rounded-full font-semibold tabular-nums ${
                    compact ? 'h-5 w-5 text-[11px]' : 'h-6 w-6 text-xs'
                  } ${isToday ? 'bg-navy-800 text-white' : 'text-navy-900'}`}
                >
                  {d.day}
                </span>
                {isToday && !compact && <span className="text-[11px] font-semibold text-navy-800">Today</span>}
              </span>

              {isPay && (
                <span
                  className={`truncate font-bold tabular-nums ${compact ? 'text-[10px] leading-tight' : 'text-xs'}`}
                  style={{ color: LIQUIDITY_COLORS.paycheck }}
                >
                  {compact
                    ? hideIncomeAssets ? 'Pay' : `+${shortUsd(d.pay)}`
                    : `${[...new Set(d.checks.map((c) => c.earner))].join(' + ')} paid${hideIncomeAssets ? '' : ` +${fmtUsd(d.pay)}`}`}
                </span>
              )}

              {hasRec && (
                <Amount compact={compact} color={LIQUIDITY_COLORS.recurring} value={d.recurring} />
              )}
              {hasRec && !compact && (
                <span className="-mt-1 flex gap-1 pl-3.5 text-[11px] text-gray-500">
                  <span className="truncate">{d.bills[0]?.label}</span>
                  {d.bills.length > 1 && <span className="shrink-0">+{d.bills.length - 1} more</span>}
                </span>
              )}
              {hasAdd && (
                <Amount compact={compact} color={LIQUIDITY_COLORS.additional} value={d.additional} round />
              )}
            </button>
          );
        })}
        {Array.from({ length: trail }, (_, i) => blank(`trail-${i}`))}
      </div>
    </div>
  );
}

/** Square = recurring, round = additional, so the two don't rely on color alone. */
function Dot({ color, round }: { color: string; round?: boolean }) {
  return (
    <span
      className={`inline-block h-2 w-2 shrink-0 ${round ? 'rounded-full' : 'rounded-[2px]'}`}
      style={{ background: color }}
    />
  );
}

function Mark({ color, label, round }: { color: string; label: string; round?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <Dot color={color} round={round} /> {label}
    </span>
  );
}

function Amount({ color, value, round, compact }: { color: string; value: number; round?: boolean; compact: boolean }) {
  return (
    <span
      className={`flex items-center whitespace-nowrap font-medium tabular-nums text-navy-900 ${
        compact ? 'gap-0.5 text-[10px] leading-tight' : 'gap-1.5 text-xs'
      }`}
    >
      <Dot color={color} round={round} />
      {compact ? shortUsd(value) : fmtUsd(value)}
    </span>
  );
}
