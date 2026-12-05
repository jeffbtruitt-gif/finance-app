/**
 * Liquidity report model — pure functions, no React / Supabase.
 *
 * 1. Monthly "vintage" view: for each day-of-month (1–31), the average amount
 *    spent on that day across the trailing window (default 6 complete months).
 * 2. Recurring vs additional split: a transaction is RECURRING when the exact
 *    same transaction (normalized description + same amount to the cent)
 *    shows up in at least 5 of the 6 window months within ±2 days of its own
 *    day-of-month. Everything else is ADDITIONAL.
 * 3. Paycheck projection: Salary-category deposits are grouped by payer,
 *    their cadence (weekly / bi-weekly / semi-monthly / monthly) is inferred
 *    from past pay dates, and future pay dates + amounts are projected.
 *
 * Sign convention matches storage: out = positive, in = negative.
 */

import type { ReportShellTransaction } from '@/api/reports';
import type { Period } from '@/lib/period';
import { periodKey, shiftPeriod } from '@/lib/period';

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

export const WINDOW_MONTHS = 6;
export const RECURRING_MIN_MONTHS = 5;
export const RECURRING_DAY_TOLERANCE = 2;
/** "Similar" match mode: same category, amount within this fraction. */
export const SIMILAR_AMOUNT_TOLERANCE = 0.1;

/**
 * similar — same category AND amount within ±10% (default; catches bills whose
 *           description or amount drifts, e.g. a mortgage after escrow changes).
 * exact   — same normalized description AND same amount to the cent.
 */
export type MatchMode = 'exact' | 'similar';

/** Category groups never counted as spending. */
const NON_SPEND_GROUPS = new Set(['Income', 'Transfer']);

/** Deposits smaller than this (e.g. $50 Cargill wellness credits) aren't paychecks. */
const MIN_PAYCHECK = 1000;

/** Known payroll payers → who in the household they pay. */
const PAYER_RULES: Array<{ match: RegExp; payer: string; earner: string }> = [
  { match: /TRINET/i, payer: 'TriNet', earner: 'Jeff' },
  { match: /CARGILL/i, payer: 'Cargill', earner: 'Brit' },
];

// ---------------------------------------------------------------------------
// Date helpers (string-based; no timezone drift)
// ---------------------------------------------------------------------------

function parseIso(iso: string): { y: number; m: number; d: number } {
  const [y, m, d] = iso.split('-').map(Number);
  return { y, m, d };
}

function toUtcDays(iso: string): number {
  const { y, m, d } = parseIso(iso);
  return Math.round(Date.UTC(y, m - 1, d) / 86_400_000);
}

function fromUtcDays(days: number): string {
  const dt = new Date(days * 86_400_000);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(
    dt.getUTCDate(),
  ).padStart(2, '0')}`;
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function isoOf(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function weekday(iso: string): number {
  return new Date(toUtcDays(iso) * 86_400_000).getUTCDay();
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function mode(xs: number[]): { value: number; share: number } {
  const counts = new Map<number, number>();
  for (const x of xs) counts.set(x, (counts.get(x) ?? 0) + 1);
  let best = xs[0] ?? 0;
  let bestN = 0;
  for (const [v, n] of counts) if (n > bestN) [best, bestN] = [v, n];
  return { value: best, share: xs.length ? bestN / xs.length : 0 };
}

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------

/** The N complete months ending at `anchor` (inclusive), oldest first. */
export function windowMonths(anchor: Period, n = WINDOW_MONTHS): Period[] {
  const out: Period[] = [];
  for (let i = n - 1; i >= 0; i--) out.push(shiftPeriod(anchor, -i));
  return out;
}

// ---------------------------------------------------------------------------
// Spending + recurring classification
// ---------------------------------------------------------------------------

export type ExpenseKind = 'recurring' | 'additional';

export interface ClassifiedExpense extends ReportShellTransaction {
  day: number;
  monthKey: string;
  kind: ExpenseKind;
  /** How many window months contain this exact transaction within ±tolerance days. */
  monthsMatched: number;
  matchKey: string;
}

/**
 * Description normalization for "exact transaction" matching: uppercase,
 * collapse whitespace, and drop long digit runs / masked IDs (ACH trace
 * numbers, confirmation numbers, embedded dates) that change every month
 * even though it is the same bill.
 */
export function normalizeDescription(desc: string): string {
  return desc
    .toUpperCase()
    .replace(/X{2,}\d+/g, '')
    .replace(/\d{4,}/g, '')
    .replace(/[#*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface SpendOptions {
  includeYearly: boolean;
  /**
   * Accounts to look at; null = all accounts (household spending view).
   * When set, this becomes a cash-out view of those accounts: categorized
   * spending plus uncategorized withdrawals. Transfer-group activity (card
   * payments, moves between own accounts, 529 contributions) is always
   * excluded.
   */
  accountIds?: Set<string> | null;
}

export function isSpendTransaction(t: ReportShellTransaction, opts: SpendOptions): boolean {
  const cashView = !!opts.accountIds;
  if (cashView && !opts.accountIds!.has(t.account_id)) return false;
  // Income and Transfer groups never count, in any view: moving money between
  // our own accounts doesn't change our position, and card payments would
  // double-count the card detail we already have.
  if (t.category_group && NON_SPEND_GROUPS.has(t.category_group)) return false;
  if (!opts.includeYearly && t.category_group === 'Yearly') return false;
  if (!t.category_id || !t.category_group) {
    // Uncategorized: unknown money out still counts in the cash view.
    return cashView && t.amount > 0;
  }
  return true;
}

export function classifyExpenses(
  txns: ReportShellTransaction[],
  months: Period[],
  opts: SpendOptions & { matchMode?: MatchMode },
): ClassifiedExpense[] {
  const similar = opts.matchMode === 'similar';
  const monthKeys = new Set(months.map(periodKey));
  const base = txns
    .filter((t) => monthKeys.has(t.date.slice(0, 7)) && isSpendTransaction(t, opts))
    .map((t) => ({
      ...t,
      day: parseIso(t.date).d,
      monthKey: t.date.slice(0, 7),
      matchKey: similar
        ? `cat:${t.category_id ?? 'none'}`
        : `${normalizeDescription(t.description)}|${t.amount.toFixed(2)}`,
    }));

  const byKey = new Map<string, typeof base>();
  for (const t of base) {
    const arr = byKey.get(t.matchKey);
    if (arr) arr.push(t);
    else byKey.set(t.matchKey, [t]);
  }

  return base.map((t) => {
    const peers = byKey.get(t.matchKey) ?? [];
    const matched = new Set<string>();
    for (const p of peers) {
      if (Math.abs(p.day - t.day) > RECURRING_DAY_TOLERANCE) continue;
      if (similar && Math.abs(p.amount - t.amount) > Math.abs(t.amount) * SIMILAR_AMOUNT_TOLERANCE) continue;
      matched.add(p.monthKey);
    }
    const monthsMatched = matched.size;
    return {
      ...t,
      monthsMatched,
      kind: monthsMatched >= RECURRING_MIN_MONTHS ? 'recurring' : 'additional',
    };
  });
}

export interface DayBucket {
  day: number;
  /** Months in the window that actually have this calendar day (31st is rarer). */
  monthsWithDay: number;
  recurringTotal: number;
  additionalTotal: number;
  recurringAvg: number;
  additionalAvg: number;
  txnCount: number;
}

export function buildDayBuckets(expenses: ClassifiedExpense[], months: Period[]): DayBucket[] {
  const out: DayBucket[] = [];
  for (let day = 1; day <= 31; day++) {
    const monthsWithDay = months.filter((p) => daysInMonth(p.year, p.month) >= day).length;
    out.push({
      day,
      monthsWithDay,
      recurringTotal: 0,
      additionalTotal: 0,
      recurringAvg: 0,
      additionalAvg: 0,
      txnCount: 0,
    });
  }
  for (const e of expenses) {
    const b = out[e.day - 1];
    if (!b) continue;
    if (e.kind === 'recurring') b.recurringTotal += e.amount;
    else b.additionalTotal += e.amount;
    b.txnCount += 1;
  }
  for (const b of out) {
    const n = Math.max(1, b.monthsWithDay);
    b.recurringAvg = b.recurringTotal / n;
    b.additionalAvg = b.additionalTotal / n;
  }
  return out;
}

export interface RecurringPattern {
  matchKey: string;
  description: string;
  amount: number;
  typicalDay: number;
  monthsSeen: number;
  category: string | null;
}

export function recurringPatterns(expenses: ClassifiedExpense[]): RecurringPattern[] {
  const groups = new Map<string, ClassifiedExpense[]>();
  for (const e of expenses) {
    if (e.kind !== 'recurring') continue;
    const k = e.matchKey.startsWith('cat:')
      ? `${e.matchKey}|${normalizeDescription(e.description)}`
      : e.matchKey;
    const arr = groups.get(k);
    if (arr) arr.push(e);
    else groups.set(k, [e]);
  }
  return [...groups.entries()]
    .map(([k, g]) => ({ k, g }))
    .map(({ k, g }) => ({ ...summarize(g), matchKey: k }))
    .sort((a, b) => a.typicalDay - b.typicalDay || b.amount - a.amount);
}

function summarize(g: ClassifiedExpense[]): Omit<RecurringPattern, 'matchKey'> {
  return {
    description: g[0].description,
    amount: median(g.map((x) => x.amount)),
    typicalDay: Math.round(median(g.map((x) => x.day))),
    monthsSeen: new Set(g.map((x) => x.monthKey)).size,
    category: g[0].category_name,
  };
}

// ---------------------------------------------------------------------------
// Paychecks
// ---------------------------------------------------------------------------

export type Cadence = 'weekly' | 'biweekly' | 'semimonthly' | 'monthly' | 'irregular';

export interface PayStream {
  payer: string;
  earner: string;
  cadence: Cadence;
  /** Positive dollars (deposits are stored negative). */
  expectedAmount: number;
  lastPayDate: string;
  history: Array<{ date: string; amount: number }>;
  /** Semi-monthly / monthly: the day(s) of month paid. */
  payDays?: number[];
  /** Weekly / bi-weekly: step in days. */
  stepDays?: number;
}

export interface ProjectedPaycheck {
  date: string;
  payer: string;
  earner: string;
  amount: number;
}

function payerOf(desc: string): { payer: string; earner: string } {
  for (const r of PAYER_RULES) if (r.match.test(desc)) return { payer: r.payer, earner: r.earner };
  const p = normalizeDescription(desc).replace(/\d+/g, '').trim() || 'Other payroll';
  return { payer: p, earner: p };
}

/**
 * Infer pay streams from Salary-category deposits.
 * `asOf` = last date with imported data; streams silent for 45+ days before
 * it (e.g. a job that ended) are dropped.
 */
export function inferPayStreams(txns: ReportShellTransaction[], asOf: string): PayStream[] {
  const deposits = txns.filter(
    (t) =>
      t.category_name === 'Salary' &&
      t.category_group === 'Income' &&
      t.amount < 0 &&
      -t.amount >= MIN_PAYCHECK,
  );

  const byPayer = new Map<string, { earner: string; rows: Array<{ date: string; amount: number }> }>();
  for (const t of deposits) {
    const { payer, earner } = payerOf(t.description);
    const g = byPayer.get(payer) ?? { earner, rows: [] };
    g.rows.push({ date: t.date, amount: -t.amount });
    byPayer.set(payer, g);
  }

  const streams: PayStream[] = [];
  const asOfDays = toUtcDays(asOf);

  for (const [payer, g] of byPayer) {
    const all = g.rows.sort((a, b) => a.date.localeCompare(b.date));
    // Drop bonuses / one-offs: anything far above the typical check.
    const typical = median(all.map((r) => r.amount));
    const regular = all.filter((r) => r.amount <= typical * 1.75);
    if (regular.length < 3) continue;
    const last = regular[regular.length - 1];
    if (asOfDays - toUtcDays(last.date) > 45) continue;

    const recent = regular.slice(-10);
    const gaps: number[] = [];
    for (let i = 1; i < recent.length; i++) {
      gaps.push(toUtcDays(recent[i].date) - toUtcDays(recent[i - 1].date));
    }
    const medGap = median(gaps);
    const expectedAmount = median(regular.slice(-3).map((r) => r.amount));
    const base = { payer, earner: g.earner, expectedAmount, lastPayDate: last.date, history: recent };

    const wk = mode(recent.map((r) => weekday(r.date)));
    const within = (target: number, tol: number) =>
      gaps.filter((x) => Math.abs(x - target) <= tol || Math.abs(x - 2 * target) <= tol).length /
      Math.max(1, gaps.length);

    // Semi-monthly fit: two day-of-month clusters (1st half / 2nd half).
    const days = recent.map((r) => parseIso(r.date).d);
    const firstHalf = days.filter((d) => d <= 15);
    const secondHalf = days.filter((d) => d > 15);
    const m1 = Math.round(median(firstHalf));
    const m2 = Math.round(median(secondHalf));
    const semiFit =
      firstHalf.length >= 2 && secondHalf.length >= 2
        ? days.filter((d) => (d <= 15 ? Math.abs(d - m1) : Math.abs(d - m2)) <= 3).length / days.length
        : 0;

    if (medGap <= 9 && within(7, 1) >= 0.8) {
      streams.push({ ...base, cadence: 'weekly', stepDays: 7 });
    } else if (medGap <= 16 && within(14, 1) >= 0.8 && wk.share >= 0.7) {
      streams.push({ ...base, cadence: 'biweekly', stepDays: 14 });
    } else if (semiFit >= 0.8) {
      streams.push({ ...base, cadence: 'semimonthly', payDays: [m1, m2] });
    } else if (medGap >= 26 && medGap <= 35) {
      streams.push({ ...base, cadence: 'monthly', payDays: [Math.round(median(days))] });
    } else {
      streams.push({ ...base, cadence: 'irregular', stepDays: Math.max(1, Math.round(medGap)) });
    }
  }

  return streams.sort((a, b) => a.earner.localeCompare(b.earner));
}

/** Every projected paycheck after each stream's last pay date through `toIso`. */
export function projectPaychecks(streams: PayStream[], toIso: string): ProjectedPaycheck[] {
  const out: ProjectedPaycheck[] = [];
  const end = toUtcDays(toIso);
  for (const s of streams) {
    const push = (date: string) =>
      out.push({ date, payer: s.payer, earner: s.earner, amount: s.expectedAmount });
    const lastDays = toUtcDays(s.lastPayDate);

    if (s.stepDays) {
      for (let d = lastDays + s.stepDays; d <= end; d += s.stepDays) push(fromUtcDays(d));
    } else if (s.payDays) {
      const { y, m } = parseIso(s.lastPayDate);
      let p: Period = { year: y, month: m };
      for (let guard = 0; guard < 60; guard++) {
        const dim = daysInMonth(p.year, p.month);
        for (const pd of s.payDays) {
          const iso = isoOf(p.year, p.month, Math.min(pd, dim));
          const dd = toUtcDays(iso);
          if (dd > lastDays && dd <= end) push(iso);
        }
        if (toUtcDays(isoOf(p.year, p.month, 1)) > end) break;
        p = shiftPeriod(p, 1);
      }
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.earner.localeCompare(b.earner));
}

export function cadenceLabel(s: PayStream): string {
  switch (s.cadence) {
    case 'weekly':
      return 'Weekly';
    case 'biweekly':
      return `Every other ${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][weekday(s.lastPayDate)]}`;
    case 'semimonthly':
      return `Twice monthly (~${ordinal(s.payDays![0])} & ~${ordinal(s.payDays![1])})`;
    case 'monthly':
      return `Monthly (~${ordinal(s.payDays![0])})`;
    default:
      return `About every ${s.stepDays} days`;
  }
}

export function ordinal(n: number): string {
  const v = n % 100;
  if (v >= 11 && v <= 13) return `${n}th`;
  return `${n}${({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th'}`;
}

export { isoOf };
