/**
 * Liquidity report model — pure functions, no React / Supabase.
 *
 * 1. Recurring expenses: spending is grouped into "series" by category +
 *    payee, clustered by day of month. A series is RECURRING when it shows up
 *    at most twice a month on a consistent day, in at least 4 of the 6
 *    window months — or in both of the last 2 months and 3+ months overall.
 *    Its EXPECTED amount is the average of the last 2 months it appeared in,
 *    so a changed bill (e.g. mortgage after an escrow change) updates fast.
 * 2. Daily vintage view: recurring series are placed on their typical day at
 *    their expected amount; everything else ("additional") is a weighted
 *    day-of-month average where the last 2 months count double.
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
/** The most recent N window months get extra weight. */
export const RECENT_MONTHS = 2;
/** Weight of a recent month in the additional-spend averages (older = 1). */
export const RECENT_WEIGHT = 2;
/** Recurring if seen in this many window months… */
export const RECURRING_MIN_MONTHS = 4;
/** …or in every recent month and at least this many months overall. */
export const RECURRING_MIN_MONTHS_IF_RECENT = 3;
/** A bill hits at most this many times a month (rules out groceries, Amazon). */
export const RECURRING_MAX_PER_MONTH = 2;
/** Day-of-month gap that splits a payee into separate bills. */
export const DAY_CLUSTER_GAP = 6;
/** A single bill's days must fall within this span. */
export const DAY_CLUSTER_MAX_SPAN = 10;
/** Same-category series with no month overlap merge when amounts are this close. */
export const MERGE_AMOUNT_TOLERANCE = 0.15;
/**
 * How steady a series' monthly amount must be to count as a bill. A month is
 * "steady" when it is within the tolerance of the series' typical month; at
 * least AMOUNT_STEADY_SHARE of months must be steady.
 *   - Bill categories (mortgage, utilities, insurance, Target card…): any amount.
 *   - Everyday categories (restaurants, groceries…): only a near-identical
 *     charge counts, which catches memberships/subscriptions but not habits.
 *   - Everything else: ±30%.
 */
export const AMOUNT_STEADY_SHARE = 0.75;
export const AMOUNT_STEADY_TOLERANCE = 0.3;
export const EVERYDAY_STEADY_TOLERANCE = 0.05;
const BILL_GROUPS = new Set(['Rent & Utilities', 'Savings']);
const BILL_CATEGORIES = new Set(['Target']);
const EVERYDAY_CATEGORIES = new Set([
  'Groceries',
  'Restaurants',
  'Transportation',
  'Shopping',
  'Amazon',
  'Gifts',
  'Miscellaneous',
]);

function steadyTolerance(t: ReportShellTransaction): { tol: number; minMonths: number } | null {
  if (BILL_GROUPS.has(t.category_group ?? '') || BILL_CATEGORIES.has(t.category_name ?? '')) return null;
  if (EVERYDAY_CATEGORIES.has(t.category_name ?? '')) {
    return { tol: EVERYDAY_STEADY_TOLERANCE, minMonths: RECURRING_MIN_MONTHS };
  }
  return { tol: AMOUNT_STEADY_TOLERANCE, minMonths: RECURRING_MIN_MONTHS_IF_RECENT };
}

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
// Spending filter
// ---------------------------------------------------------------------------

export type ExpenseKind = 'recurring' | 'additional';

export interface ClassifiedExpense extends ReportShellTransaction {
  day: number;
  monthKey: string;
  kind: ExpenseKind;
  /** Recurring series key, or '' for additional spend. */
  seriesKey: string;
}

/**
 * Description normalization: uppercase, collapse whitespace, and drop long
 * digit runs / masked IDs (ACH trace numbers, confirmation numbers).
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

const PAYEE_PREFIXES =
  /^(WITHDRAWAL|ACH|PAYMENT TO|TRANSFER TO|HOME BANKING|PMT TO|APLPAY|TST|SQ|SP|POS|PURCHASE|DEBIT)\s+/;

const PAYEE_STOPWORDS = new Set(['OF', 'THE', 'AND', 'TO', 'FOR', 'INC', 'LLC', 'CO']);

/**
 * Short payee key for grouping: strips bank boilerplate ("WITHDRAWAL ACH",
 * "PAYMENT TO", "TYPE: … ID: …"), digits and punctuation, then keeps the
 * first two words. "WITHDRAWAL ACH BCU MORTGAGE TYPE: LOAN PAYMT…" → "BCU MORTGAGE".
 */
export function payeeKey(desc: string): string {
  let s = desc.toUpperCase().split(/\s(?:TYPE|ID|CO|NAME|ENTRY CLASS CODE):/)[0];
  s = s.replace(/[^A-Z\s]/g, ' ').replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 4; i++) {
    const next = s.replace(PAYEE_PREFIXES, '');
    if (next === s) break;
    s = next;
  }
  // Keep two meaningful words ("CITY OF CHANHASS" → "CITY OF CHANHASS").
  const words = s.split(' ').filter((w) => w.length > 1);
  const out: string[] = [];
  let meaningful = 0;
  for (const w of words) {
    out.push(w);
    if (!PAYEE_STOPWORDS.has(w)) meaningful += 1;
    if (meaningful >= 2) break;
  }
  return out.join(' ') || 'OTHER';
}

function titleCase(s: string): string {
  return s.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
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

// ---------------------------------------------------------------------------
// Recurring series
// ---------------------------------------------------------------------------

type Base = ReportShellTransaction & { day: number; monthKey: string };

export interface RecurringSeries {
  key: string;
  /** Display name: category, plus payee when the category has several bills. */
  label: string;
  payee: string;
  category: string | null;
  categoryGroup: string | null;
  /** Typical day of month it posts. */
  typicalDay: number;
  /** What to expect this month: average of the last 2 months it appeared. */
  expectedAmount: number;
  lastAmount: number;
  lastDate: string;
  lastDescription: string;
  /** Window months it appeared in (keys 'YYYY-MM'). */
  monthKeys: string[];
  /** The actual transactions, newest first. */
  txns: Base[];
}

interface Cluster {
  category_id: string;
  payee: string;
  rows: Base[];
}

function monthSet(rows: Base[]): Set<string> {
  return new Set(rows.map((r) => r.monthKey));
}

function maxPerMonth(rows: Base[]): number {
  const n = new Map<string, number>();
  for (const r of rows) n.set(r.monthKey, (n.get(r.monthKey) ?? 0) + 1);
  return Math.max(0, ...n.values());
}

function monthlyMedian(rows: Base[]): number {
  const sums = new Map<string, number>();
  for (const r of rows) sums.set(r.monthKey, (sums.get(r.monthKey) ?? 0) + r.amount);
  return median([...sums.values()]);
}

/** Split one payee's rows into day-of-month clusters. */
function clusterByDay(rows: Base[]): Base[][] {
  const sorted = [...rows].sort((a, b) => a.day - b.day);
  const out: Base[][] = [];
  let cur: Base[] = [];
  for (const r of sorted) {
    if (cur.length && r.day - cur[cur.length - 1].day > DAY_CLUSTER_GAP) {
      out.push(cur);
      cur = [];
    }
    cur.push(r);
  }
  if (cur.length) out.push(cur);
  return out;
}

export function detectRecurring(
  txns: ReportShellTransaction[],
  months: Period[],
  opts: SpendOptions,
): { series: RecurringSeries[]; expenses: ClassifiedExpense[] } {
  const monthKeys = months.map(periodKey);
  const inWindow = new Set(monthKeys);
  const recentKeys = monthKeys.slice(-RECENT_MONTHS);

  const base: Base[] = txns
    .filter((t) => inWindow.has(t.date.slice(0, 7)) && isSpendTransaction(t, opts))
    .map((t) => ({ ...t, day: parseIso(t.date).d, monthKey: t.date.slice(0, 7) }));

  // 1. Group outflows by category + payee, then split by day of month.
  const groups = new Map<string, Base[]>();
  for (const t of base) {
    if (t.amount <= 0) continue;
    const k = `${t.category_id ?? 'none'}|${payeeKey(t.description)}`;
    const g = groups.get(k);
    if (g) g.push(t);
    else groups.set(k, [t]);
  }
  let clusters: Cluster[] = [];
  for (const [k, rows] of groups) {
    const [category_id, payee] = k.split('|');
    for (const c of clusterByDay(rows)) {
      const days = c.map((r) => r.day);
      if (Math.max(...days) - Math.min(...days) > DAY_CLUSTER_MAX_SPAN) continue;
      if (maxPerMonth(c) > RECURRING_MAX_PER_MONTH) continue;
      clusters.push({ category_id, payee, rows: c });
    }
  }

  // 2. Merge same-category clusters whose payee text changed between months
  //    (e.g. "Payment to Baxter Credit Union" vs "ACH BCU MORTGAGE"): no month
  //    overlap, similar amount, similar day.
  clusters.sort((a, b) => b.rows.length - a.rows.length);
  const merged: Cluster[] = [];
  for (const c of clusters) {
    const cMonths = monthSet(c.rows);
    const cAmt = monthlyMedian(c.rows);
    const cDay = median(c.rows.map((r) => r.day));
    // Only bill categories merge, and only pieces that already repeat on
    // their own — otherwise one-off visits chain into fake series.
    const canMerge = !steadyTolerance(c.rows[0]) && cMonths.size >= 2;
    const host = !canMerge ? undefined : merged.find((m) => {
      if (m.category_id !== c.category_id || m.category_id === 'none') return false;
      const mMonths = monthSet(m.rows);
      for (const k of cMonths) if (mMonths.has(k)) return false;
      const mAmt = monthlyMedian(m.rows);
      if (Math.abs(mAmt - cAmt) > Math.max(mAmt, cAmt) * MERGE_AMOUNT_TOLERANCE) return false;
      return Math.abs(median(m.rows.map((r) => r.day)) - cDay) <= DAY_CLUSTER_GAP;
    });
    if (host) host.rows.push(...c.rows);
    else merged.push({ ...c, rows: [...c.rows] });
  }

  // 3. Keep the ones that recur, weighting the last 2 months.
  const series: RecurringSeries[] = [];
  for (const c of merged) {
    const ms = monthSet(c.rows);
    const recentHits = recentKeys.filter((k) => ms.has(k)).length;
    const recurring =
      recentHits >= 1 &&
      (ms.size >= RECURRING_MIN_MONTHS ||
        (recentHits === recentKeys.length && ms.size >= RECURRING_MIN_MONTHS_IF_RECENT));
    if (!recurring) continue;
    const rule = steadyTolerance(c.rows[0]);
    if (rule) {
      if (ms.size < rule.minMonths) continue;
      const typical = monthlyMedian(c.rows);
      const perMonth = new Map<string, number>();
      for (const r of c.rows) perMonth.set(r.monthKey, (perMonth.get(r.monthKey) ?? 0) + r.amount);
      const steady = [...perMonth.values()].filter((v) => Math.abs(v - typical) <= typical * rule.tol);
      if (steady.length / perMonth.size < AMOUNT_STEADY_SHARE) continue;
    }

    const rows = [...c.rows].sort((a, b) => b.date.localeCompare(a.date));
    const sums = new Map<string, number>();
    for (const r of rows) sums.set(r.monthKey, (sums.get(r.monthKey) ?? 0) + r.amount);
    const lastTwo = [...sums.keys()].sort().slice(-RECENT_MONTHS);
    const expectedAmount = lastTwo.reduce((s, k) => s + sums.get(k)!, 0) / lastTwo.length;
    const latest = rows[0];
    series.push({
      key: `${c.category_id}|${c.payee}|${Math.round(median(rows.map((r) => r.day)))}`,
      label: '',
      payee: titleCase(payeeKey(latest.description)),
      category: latest.category_name,
      categoryGroup: latest.category_group,
      typicalDay: Math.round(median(rows.map((r) => r.day))),
      expectedAmount,
      lastAmount: sums.get(latest.monthKey)!,
      lastDate: latest.date,
      lastDescription: latest.description,
      monthKeys: [...ms].sort(),
      txns: rows,
    });
  }

  // Label: just the category when it is a bill category holding one bill
  // (Mortgage, Car Loan),
  // otherwise "Category · Payee" (Utilities · Spotify).
  const perCat = new Map<string, number>();
  for (const s of series) perCat.set(s.category ?? '', (perCat.get(s.category ?? '') ?? 0) + 1);
  for (const s of series) {
    const billLike = !steadyTolerance(s.txns[0]);
    s.label =
      s.category && billLike && perCat.get(s.category) === 1
        ? s.category
        : `${s.category ?? 'Uncategorized'} · ${s.payee}`;
  }
  series.sort((a, b) => a.typicalDay - b.typicalDay || b.expectedAmount - a.expectedAmount);

  const seriesOf = new Map<string, string>();
  for (const s of series) for (const t of s.txns) seriesOf.set(t.id, s.key);
  const expenses: ClassifiedExpense[] = base.map((t) => ({
    ...t,
    seriesKey: seriesOf.get(t.id) ?? '',
    kind: seriesOf.has(t.id) ? 'recurring' : 'additional',
  }));
  return { series, expenses };
}

// ---------------------------------------------------------------------------
// Day buckets
// ---------------------------------------------------------------------------

export interface DayBucket {
  day: number;
  /** Months in the window that actually have this calendar day (31st is rarer). */
  monthsWithDay: number;
  /** Expected recurring bills posting on this day. */
  recurringAvg: number;
  /** Weighted average of non-recurring spend on this day (recent months ×2). */
  additionalAvg: number;
  txnCount: number;
}

export function buildDayBuckets(
  expenses: ClassifiedExpense[],
  series: RecurringSeries[],
  months: Period[],
): DayBucket[] {
  const keys = months.map(periodKey);
  const recent = new Set(keys.slice(-RECENT_MONTHS));
  const weightOf = (k: string) => (recent.has(k) ? RECENT_WEIGHT : 1);

  const out: DayBucket[] = [];
  for (let day = 1; day <= 31; day++) {
    out.push({
      day,
      monthsWithDay: months.filter((p) => daysInMonth(p.year, p.month) >= day).length,
      recurringAvg: 0,
      additionalAvg: 0,
      txnCount: 0,
    });
  }
  for (const s of series) out[s.typicalDay - 1].recurringAvg += s.expectedAmount;

  const addTotals = out.map(() => 0);
  for (const e of expenses) {
    const b = out[e.day - 1];
    if (!b) continue;
    b.txnCount += 1;
    if (e.kind === 'additional') addTotals[e.day - 1] += e.amount * weightOf(e.monthKey);
  }
  for (const b of out) {
    const w = months
      .filter((p) => daysInMonth(p.year, p.month) >= b.day)
      .reduce((s, p) => s + weightOf(periodKey(p)), 0);
    b.additionalAvg = addTotals[b.day - 1] / Math.max(1, w);
  }
  return out;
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
