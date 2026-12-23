/**
 * Finds the bank transaction that probably paid a bill, so the month can say
 * "looks paid" and the person confirms it. Never records anything itself.
 *
 * A match needs the right direction (money out for a bill, in for income), a
 * date near the due day, and an amount in range. On top of that it needs one
 * reason to believe it: a merchant the person already confirmed for this bill,
 * a word shared between the bill's name and the merchant, or an amount to the
 * cent. Each bill takes at most one transaction and each transaction pays at
 * most one bill; the strongest pairs are chosen first. When a bill has an
 * unpaid earlier month, a charge pays the oldest month first: a bill paid
 * late usually is the late month's payment.
 *
 * A bill paid as several charges on the same day from the same place (one transfer split in
 * three, say) counts as one payment: their total is matched like a single charge.
 */

export interface MatchBill {
  lineItemId: string;
  year: number;
  month: number;
  name: string;
  kind: "BILL" | "SETTLEMENT" | "INCOME";
  dueDay: number | null;
  budgetedCents: number;
  /** An unpaid month carried from before; it can be paid any time after. */
  overdue?: boolean;
  /** The bill's category name, to match charges in the same category. */
  category?: string | null;
  /** Words from the names of merchants that paid this bill before ("shieldco"), so a renamed
   * merchant ("Shieldco Check") is still offered. */
  knownWords?: string[];
  /** Bank descriptions of charges that paid this bill before. The same description under a new
   * merchant name ("Shieldco" became "Shieldco Payment") is the same merchant. */
  knownTexts?: string[];
}

/** A bank description reduced to its words, so spacing, case and reference numbers don't count. */
export function descriptionText(text: string): string {
  const words = text.toLowerCase().replace(/[^a-z ]+/g, " ").trim().split(/\s+/).filter(Boolean);
  // Too short to say which merchant it is.
  return words.join(" ").length >= 8 && words.length >= 2 ? words.join(" ") : "";
}

export interface MatchTxn {
  id: string;
  /** YYYY-MM-DD */
  postedOn: string;
  /** Negative is money out. */
  amountCents: number;
  merchant: string;
  description: string;
  merchantKey: string;
  /** The charge's category name. */
  category?: string | null;
  /** For charges added together (same day, same place): the other charges in the total. */
  partIds?: string[];
}

export interface Suggestion {
  lineItemId: string;
  year: number;
  month: number;
  txnId: string;
  confidence: "high" | "medium";
  reason: "confirmed before" | "name" | "category" | "exact amount";
  /** The payment's amount, positive: the charge's, or the charges' total. */
  amountCents: number;
  /** When it's several charges added together, the others (txnId is the largest). */
  partIds?: string[];
}

/**
 * Same-day charges from the same place, added together as one more candidate each: a bill paid
 * as $20 + $10 + $5 can match a $35 bill. The total's id is its largest charge.
 */
export function withSameDayTotals(txns: MatchTxn[]): MatchTxn[] {
  const groups = new Map<string, MatchTxn[]>();
  for (const t of txns) {
    if (t.partIds?.length || !t.merchantKey) continue;
    const k = `${t.postedOn}:${t.merchantKey}:${t.amountCents < 0 ? "out" : "in"}`;
    groups.set(k, [...(groups.get(k) ?? []), t]);
  }
  const totals: MatchTxn[] = [];
  for (const g of groups.values()) {
    if (g.length < 2 || g.length > 6) continue;
    const sorted = [...g].sort((a, b) => Math.abs(b.amountCents) - Math.abs(a.amountCents) || a.id.localeCompare(b.id));
    totals.push({
      ...sorted[0],
      amountCents: g.reduce((t, x) => t + x.amountCents, 0),
      category: sorted.find((x) => x.category)?.category ?? null,
      partIds: sorted.slice(1).map((x) => x.id),
    });
  }
  return [...txns, ...totals];
}

const STOP = new Set(["the", "and", "for", "bill", "payment", "pymt", "pmt", "autopay", "online", "monthly", "inc", "llc", "co", "corp"]);

export function tokens(text: string): Set<string> {
  return new Set(
    text
      .split(" · ")[0] // a same-name tag ("Pay · 2nd paycheck") isn't part of the name
      .toLowerCase()
      .replace(/[^a-z0-9 ]+/g, " ")
      .split(/\s+/)
      .filter((t) => t.length >= 3 && !STOP.has(t) && !/^\d+$/.test(t)),
  );
}

const day = (iso: string) => Math.round(Date.parse(`${iso}T00:00:00Z`) / 86_400_000);

function dueIso(bill: MatchBill): string {
  const last = new Date(Date.UTC(bill.year, bill.month, 0)).getUTCDate();
  const d = Math.min(bill.dueDay ?? 15, last);
  return `${bill.year}-${String(bill.month).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

export const WINDOW_BEFORE = 12;
export const WINDOW_AFTER = 12;
/** How long after its due day an overdue bill can still be matched. */
export const WINDOW_OVERDUE = 75;

/** Both in the same category, by name (case aside). */
function sameCategory(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();
}

export function suggestMatches(
  bills: MatchBill[],
  plainTxns: MatchTxn[],
  rules: Map<string, Set<string>>,
  dismissed: Set<string>,
): Suggestion[] {
  const txns = withSameDayTotals(plainTxns);
  // Bills whose merchant is known: only that merchant (or one named like the bill) can pay them.
  const hasMerchant = new Set([...rules.values()].flatMap((ids) => [...ids]));
  const options: Array<Suggestion & { score: number; gap: number; ids: string[] }> = [];
  for (const bill of bills) {
    if (bill.budgetedCents <= 0) continue;
    const due = day(dueIso(bill));
    const income = bill.kind === "INCOME";
    // Without a due day, the whole month is fair game.
    const before = bill.dueDay ? WINDOW_BEFORE : 20;
    const after = bill.overdue ? WINDOW_OVERDUE : bill.dueDay ? WINDOW_AFTER : 20;
    const billWords = tokens(bill.name);
    for (const t of txns) {
      if (income ? t.amountCents <= 0 : t.amountCents >= 0) continue;
      if (dismissed.has(`${bill.lineItemId}:${t.id}`)) continue;
      if (t.partIds?.some((id) => dismissed.has(`${bill.lineItemId}:${id}`))) continue;
      const gap = day(t.postedOn) - due;
      if (gap < -before || gap > after) continue;
      const amount = Math.abs(t.amountCents);
      const diff = Math.abs(amount - bill.budgetedCents);
      const inRange = diff <= 500 || (amount >= bill.budgetedCents * 0.6 && amount <= bill.budgetedCents * 1.4);
      if (!inRange) continue;
      const exact = diff <= 50;
      const text = descriptionText(t.description);
      const known = (rules.get(t.merchantKey)?.has(bill.lineItemId) ?? false) || (text !== "" && (bill.knownTexts?.includes(text) ?? false));
      const merchantWords = tokens(`${t.merchant} ${t.description}`);
      const named = [...billWords].some((w) => merchantWords.has(w));

      let score = 0;
      let reason: Suggestion["reason"] | null = null;
      if (known) [score, reason] = [100, "confirmed before"];
      else if (hasMerchant.has(bill.lineItemId)) {
        // Another merchant, however close the amount or named like the bill (that's Review's
        // "Switched Company?"); unless it's the known one under a new name.
        const words = tokens(t.merchant);
        if (bill.knownWords?.some((w) => words.has(w))) [score, reason] = [70, "name"];
        else reason = null;
      } else if (named) [score, reason] = [70, "name"];
      else if (sameCategory(bill.category, t.category)) [score, reason] = [50, "category"];
      else if (exact && bill.budgetedCents >= 1_500) [score, reason] = [40, "exact amount"];
      if (!reason) continue;
      if (exact) score += 10;
      score -= Math.min(Math.abs(gap), 12);
      if (t.partIds?.length) score -= 1; // one charge that fits beats a total that fits as well
      options.push({
        lineItemId: bill.lineItemId,
        year: bill.year,
        month: bill.month,
        txnId: t.id,
        confidence: score >= 55 ? "high" : "medium",
        reason,
        amountCents: amount,
        ...(t.partIds?.length ? { partIds: t.partIds } : {}),
        score,
        gap: Math.abs(gap),
        ids: [t.id, ...(t.partIds ?? [])],
      });
    }
  }
  // The same charge and bill in two months: keep the oldest month only.
  const oldest = new Map<string, number>();
  for (const o of options) {
    const k = `${o.ids.join("+")}:${o.lineItemId}`;
    oldest.set(k, Math.min(oldest.get(k) ?? Infinity, o.year * 12 + o.month));
  }
  const kept = options.filter((o) => o.year * 12 + o.month === oldest.get(`${o.ids.join("+")}:${o.lineItemId}`));
  kept.sort((a, b) => b.score - a.score || a.gap - b.gap || a.txnId.localeCompare(b.txnId));
  const usedBills = new Set<string>();
  const usedTxns = new Set<string>();
  const out: Suggestion[] = [];
  for (const o of kept) {
    const billKey = `${o.lineItemId}:${o.year}:${o.month}`;
    if (usedBills.has(billKey) || o.ids.some((id) => usedTxns.has(id))) continue;
    usedBills.add(billKey);
    for (const id of o.ids) usedTxns.add(id);
    const { score: _s, gap: _g, ids: _i, ...suggestion } = o;
    out.push(suggestion);
  }
  return out;
}

// ---------------------------------------------------------------- already recorded by hand

export interface RecordedPayment {
  lineItemId: string;
  year: number;
  month: number;
  amountCents: number;
  /** YYYY-MM-DD, when given. */
  paidOn: string | null;
  /** YYYY-MM-DD the entry was made. */
  createdOn: string;
}

/**
 * Charges that a payment recorded by hand (before the feed, or without
 * linking) already accounts for, as `lineItemId:txnId` keys, so the charge
 * isn't offered again for another month of the same bill. Same amount (within
 * $1) and either a paid date within 10 days of the charge, or an entry made
 * after the charge posted for that month or the one before.
 */
export function coveredByRecorded(recorded: RecordedPayment[], txns: MatchTxn[]): Set<string> {
  const out = new Set<string>();
  for (const r of recorded) {
    for (const t of txns) {
      if (Math.abs(Math.abs(t.amountCents) - r.amountCents) > 100) continue;
      const posted = day(t.postedOn);
      const byDate = r.paidOn !== null && Math.abs(day(r.paidOn) - posted) <= 10;
      const tMonth = Number(t.postedOn.slice(0, 4)) * 12 + Number(t.postedOn.slice(5, 7));
      const entryMonth = r.year * 12 + r.month;
      const byEntry = day(r.createdOn) >= posted - 2 && (entryMonth === tMonth || entryMonth === tMonth - 1);
      if (byDate || byEntry) out.add(`${r.lineItemId}:${t.id}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------- repeating charges

export interface RepeatTxn {
  postedOn: string;
  amountCents: number;
  merchant: string;
  merchantKey: string;
}

export interface Repeat {
  merchantKey: string;
  merchant: string;
  typicalCents: number;
  typicalDay: number;
  months: number;
  lastOn: string;
}

/**
 * Charges that come back every month at about the same amount and time: in at
 * least three different months, amounts within 20% of the middle one, days of
 * the month within a week of each other.
 */
export function findRepeats(txns: RepeatTxn[], minMonths = 3): Repeat[] {
  const groups = new Map<string, RepeatTxn[]>();
  for (const t of txns) {
    if (t.amountCents >= 0) continue;
    groups.set(t.merchantKey, [...(groups.get(t.merchantKey) ?? []), t]);
  }
  const out: Repeat[] = [];
  for (const [key, rows] of groups) {
    const byMonth = new Map<string, RepeatTxn>();
    for (const r of rows.sort((a, b) => a.postedOn.localeCompare(b.postedOn))) byMonth.set(r.postedOn.slice(0, 7), r);
    const monthly = [...byMonth.values()];
    if (monthly.length < minMonths) continue;
    const amounts = monthly.map((r) => -r.amountCents).sort((a, b) => a - b);
    const median = amounts[Math.floor(amounts.length / 2)];
    if (amounts.some((a) => Math.abs(a - median) > median * 0.2)) continue;
    const days = monthly.map((r) => Number(r.postedOn.slice(8, 10))).sort((a, b) => a - b);
    if (days[days.length - 1] - days[0] > 7) continue;
    out.push({
      merchantKey: key,
      merchant: monthly[monthly.length - 1].merchant,
      typicalCents: median,
      typicalDay: days[Math.floor(days.length / 2)],
      months: monthly.length,
      lastOn: monthly[monthly.length - 1].postedOn,
    });
  }
  return out.sort((a, b) => b.typicalCents - a.typicalCents);
}
