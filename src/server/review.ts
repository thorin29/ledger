/**
 * The review list: things the bank feed noticed that need a person.
 *
 *  - "Looks paid": a transaction that probably paid an unpaid bill (or brought
 *    in expected income). Confirming records the payment with the bank's
 *    amount and date, links the two, and remembers the merchant for that bill.
 *  - "Repeats every month": a charge that keeps coming back but isn't a bill.
 *    Adding it creates a line item and remembers the merchant.
 *
 * Nothing is recorded without the person confirming it.
 */

import { keepUntilChanged, localDay } from "@/lib/data-version";
import { prisma } from "@/lib/prisma";
import { formatCents, toCents } from "@/lib/money";
import { merchantKey } from "@/lib/field-crypto";
import { coveredByRecorded, descriptionText, findRepeats, suggestMatches, tokens, type MatchBill, type MatchTxn } from "@/lib/bill-match";
import { SPENDING_TYPES, displayAccountName, type AccountType } from "@/lib/account-type";
import { isEverydayCategory } from "@/lib/category-guess";
import { getMonthView, recordActual, type MonthEntry } from "./month";
import { createLineItem } from "./line-items";
import { getSettings } from "./settings";
import { applyCategories } from "./categorize";
import { NotFoundError, ValidationError } from "./errors";

const DAY = 86_400_000;

export interface LooksPaid {
  lineItemId: string;
  year: number;
  month: number;
  billName: string;
  kind: MonthEntry["kind"];
  budgetedCents: number;
  dueDay: number | null;
  txnId: string;
  amountCents: number;
  postedOn: string;
  merchant: string;
  description: string;
  account: string;
  confidence: "high" | "medium";
  reason: string;
  /** The merchant was tied to this bill before. */
  known: boolean;
  /** Same-day charges added together: the others besides txnId. */
  partIds?: string[];
  /** Unpaid months of this bill, oldest first; the payment can be recorded to any of them. */
  openMonths: Array<{ year: number; month: number }>;
}

export interface RepeatCharge {
  merchantKey: string;
  merchant: string;
  typicalCents: number;
  typicalDay: number;
  months: number;
  lastOn: string;
  account: string;
  fromChecking: boolean;
  /** The bill account behind the feed account it was charged to. */
  paidFromId: string | null;
}

export interface Review {
  looksPaid: LooksPaid[];
  repeats: RepeatCharge[];
  count: number;
}

export type TxnRow = {
  id: string;
  postedOn: Date;
  amount: { toString(): string };
  merchant: string;
  description: string;
  account: { name: string; nickname: string | null; type: AccountType; hidden: boolean; linkedAccountId: string | null };
  category: { name: string; managedForOthers: boolean } | null;
};

const iso = (d: Date) => d.toISOString().slice(0, 10);

function localYearMonth(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: process.env.TZ || "UTC", year: "numeric", month: "2-digit" }).formatToParts(now);
  return { year: Number(parts.find((p) => p.type === "year")?.value), month: Number(parts.find((p) => p.type === "month")?.value) };
}

/** Charges that are part of a bill payment made of several charges (not the linked one). */
export async function billPartIds(): Promise<Set<string>> {
  const rows = (await prisma.actualEntry.findMany({ where: { partIds: { isEmpty: false } }, select: { partIds: true } })) as Array<{ partIds: string[] }>;
  return new Set(rows.flatMap((r) => r.partIds));
}

/** Category names by merchant, from the category rules: a transfer or a charge not sorted yet still says what it's for. */
export async function ruleCategoryNames(): Promise<Map<string, string>> {
  const rows = (await prisma.categoryRule.findMany({ select: { merchantKey: true, category: { select: { name: true } } } })) as Array<{ merchantKey: string; category: { name: string } | null }>;
  return new Map(rows.filter((r) => r.category).map((r) => [r.merchantKey, r.category!.name]));
}

export async function recentTransactions(days: number): Promise<TxnRow[]> {
  const parts = await billPartIds();
  return ((await prisma.bankTransaction.findMany({
    where: {
      postedOn: { gte: new Date(Date.now() - days * DAY) },
      pending: false,
      kind: { not: "IGNORED" },
      actual: { is: null },
      account: { hidden: false },
    },
    select: { id: true, postedOn: true, amount: true, merchant: true, description: true, account: { select: { name: true, nickname: true, type: true, hidden: true, linkedAccountId: true } }, category: { select: { name: true, managedForOthers: true } } },
  })) as TxnRow[]).filter((t) => !parts.has(t.id));
}

/** Unpaid bills and expected income for this month, plus anything carried. */
export async function openBills(): Promise<Array<MonthEntry>> {
  const { year, month } = localYearMonth();
  const view = await getMonthView(year, month);
  const all = [...view.carried, ...view.halves[0].entries, ...view.halves[1].entries, ...view.surplusItems, ...view.income];
  return all.filter((e) => e.actualCents === null && !e.skipped && e.budgetedCents > 0);
}

async function buildReview(): Promise<Review> {
  const ruleCategory = await ruleCategoryNames();
  const [bills, txns, rules, dismissals, lineItems] = await Promise.all([
    openBills(),
    recentTransactions(120),
    prisma.billRule.findMany({ select: { lineItemId: true, merchantKey: true } }),
    prisma.reviewDismissal.findMany({ select: { kind: true, key: true } }),
    prisma.lineItem.findMany({ where: { active: true }, select: { name: true } }),
  ]);

  const ruleMap = new Map<string, Set<string>>();
  for (const r of rules as Array<{ lineItemId: string; merchantKey: string }>) {
    ruleMap.set(r.merchantKey, new Set([...(ruleMap.get(r.merchantKey) ?? []), r.lineItemId]));
  }
  const dismissed = new Set((dismissals as Array<{ kind: string; key: string }>).filter((d) => d.kind === "match").map((d) => d.key));
  const dismissedRepeats = new Set((dismissals as Array<{ kind: string; key: string }>).filter((d) => d.kind === "repeat").map((d) => d.key));

  const keyed = txns.map((t) => ({ row: t, key: merchantKey(t.merchant), cents: toCents(t.amount) }));
  const byId = new Map(keyed.map((k) => [k.row.id, k]));
  // Bills are paid from checking or a card; income lands in checking or savings.
  const matchable: MatchTxn[] = keyed
    .filter((k) => SPENDING_TYPES.includes(k.row.account.type) || (k.cents > 0 && k.row.account.type === "SAVINGS"))
    .filter((k) => Date.now() - k.row.postedOn.getTime() < 75 * DAY)
    .map((k) => ({ id: k.row.id, postedOn: iso(k.row.postedOn), amountCents: k.cents, merchant: k.row.merchant, description: k.row.description, merchantKey: k.key, category: k.row.category?.name ?? ruleCategory.get(k.key) ?? null }));

  // Merchants that paid each bill before, by name: a merchant renamed by the bank still counts.
  const paidBy = (await prisma.actualEntry.findMany({
    where: { lineItemId: { in: [...new Set(bills.map((b) => b.lineItemId))] }, bankTransactionId: { not: null }, createdAt: { gte: new Date(Date.now() - 730 * DAY) } },
    select: { lineItemId: true, bankTransaction: { select: { merchant: true, description: true } } },
  })) as Array<{ lineItemId: string; bankTransaction: { merchant: string; description: string } | null }>;
  const knownWords = new Map<string, Set<string>>();
  // Words any bank puts on many merchants don't identify one.
  const generic = new Set(["check", "transfer", "from", "shares", "debit", "credit", "ach", "deposit", "purchase", "pos", "card", "bank", "web", "com", "www", "pay", "auto"]);
  for (const p of paidBy) if (p.bankTransaction) for (const w of tokens(p.bankTransaction.merchant)) if (!generic.has(w)) knownWords.set(p.lineItemId, (knownWords.get(p.lineItemId) ?? new Set()).add(w));
  const knownTexts = new Map<string, Set<string>>();
  for (const p of paidBy) {
    const text = p.bankTransaction ? descriptionText(p.bankTransaction.description) : "";
    if (text) knownTexts.set(p.lineItemId, (knownTexts.get(p.lineItemId) ?? new Set()).add(text));
  }
  const matchBills: MatchBill[] = bills.map((b) => ({
    lineItemId: b.lineItemId, year: b.year, month: b.month, name: b.name, kind: b.kind, dueDay: b.dueDay, budgetedCents: b.budgetedCents,
    overdue: b.carriedFrom !== null, category: b.categoryName,
    // Words describing the bill ("insurance") say nothing about which company it is.
    knownWords: [...(knownWords.get(b.lineItemId) ?? [])].filter((w) => !tokens(`${b.name} ${b.categoryName ?? ""}`).has(w)),
    knownTexts: [...(knownTexts.get(b.lineItemId) ?? [])],
  }));
  // Every open month per bill, so a confirmed payment can go to another one.
  const openMonths = new Map<string, Array<{ year: number; month: number }>>();
  for (const b of bills) openMonths.set(b.lineItemId, [...(openMonths.get(b.lineItemId) ?? []), { year: b.year, month: b.month }]);
  const billByKey = new Map(bills.map((b) => [`${b.lineItemId}:${b.year}:${b.month}`, b]));

  // Payments already recorded by hand, not linked to a charge: their charge isn't offered for another month.
  const recorded = (await prisma.actualEntry.findMany({
    where: { bankTransactionId: null, lineItemId: { in: [...new Set(bills.map((b) => b.lineItemId))] }, createdAt: { gte: new Date(Date.now() - 150 * DAY) } },
    select: { lineItemId: true, year: true, month: true, amount: true, paidOn: true, createdAt: true },
  })) as Array<{ lineItemId: string; year: number; month: number; amount: { toString(): string }; paidOn: Date | null; createdAt: Date }>;
  for (const key of coveredByRecorded(
    recorded.map((r) => ({ lineItemId: r.lineItemId, year: r.year, month: r.month, amountCents: Math.abs(toCents(r.amount)), paidOn: r.paidOn ? iso(r.paidOn) : null, createdOn: iso(r.createdAt) })),
    matchable,
  )) dismissed.add(key);

  const looksPaid: LooksPaid[] = suggestMatches(matchBills, matchable, ruleMap, dismissed).map((s) => {
    const b = billByKey.get(`${s.lineItemId}:${s.year}:${s.month}`) as MonthEntry;
    const t = byId.get(s.txnId)!;
    return {
      lineItemId: s.lineItemId, year: s.year, month: s.month, billName: b.name, kind: b.kind, budgetedCents: b.budgetedCents, dueDay: b.dueDay,
      txnId: s.txnId, amountCents: s.amountCents, postedOn: iso(t.row.postedOn), merchant: t.row.merchant,
      description: s.partIds?.length
        ? `${s.partIds.length + 1} charges: ${[s.txnId, ...s.partIds].map((id) => formatCents(Math.abs(byId.get(id)?.cents ?? 0))).join(" + ")}`
        : t.row.description,
      account: t.row.account.nickname || displayAccountName(t.row.account.name), confidence: s.confidence, known: s.reason === "confirmed before",
      reason: s.reason === "confirmed before" ? "Same place as before" : s.reason === "name" ? "Name matches" : s.reason === "category" ? "Same category" : "Exact amount",
      openMonths: (openMonths.get(s.lineItemId) ?? []).sort((x, y) => x.year * 12 + x.month - (y.year * 12 + y.month)),
      ...(s.partIds?.length ? { partIds: s.partIds } : {}),
    };
  });

  // Repeats: spending accounts, ordinary charges, not already a bill's merchant, not turned down, not named like an existing bill.
  const billWords = new Set(lineItems.flatMap((l: { name: string }) => [...tokens(l.name)]));
  // Groceries, fuel and the like repeat without being bills; money managed for others isn't a bill either.
  const repeatRows = keyed.filter(
    (k) =>
      SPENDING_TYPES.includes(k.row.account.type) && !ruleMap.has(k.key) && !dismissedRepeats.has(k.key) &&
      !k.row.category?.managedForOthers && !isEverydayCategory(k.row.category?.name),
  );
  const plain = await prisma.bankTransaction.findMany({
    where: { id: { in: repeatRows.map((k) => k.row.id) }, kind: "NORMAL" },
    select: { id: true },
  });
  const normalIds = new Set((plain as Array<{ id: string }>).map((p) => p.id));
  const accountOf = new Map(repeatRows.map((k) => [k.key, k.row.account]));
  const repeats: RepeatCharge[] = findRepeats(
    repeatRows.filter((k) => normalIds.has(k.row.id)).map((k) => ({ postedOn: iso(k.row.postedOn), amountCents: k.cents, merchant: k.row.merchant, merchantKey: k.key })),
  )
    .filter((r) => ![...tokens(r.merchant)].some((w) => billWords.has(w)))
    .map((r) => {
      const account = accountOf.get(r.merchantKey)!;
      return { ...r, account: account.nickname || displayAccountName(account.name), fromChecking: account.type === "CHECKING", paidFromId: account.linkedAccountId };
    });

  return { looksPaid, repeats, count: looksPaid.length + repeats.length };
}

/** Kept until the data or the day changes (src/lib/data-version.ts). */
export const getReview = keepUntilChanged("getReview", buildReview, localDay);

/** Records the payment from the bank's transaction, links them, and learns the merchant. */
export async function confirmMatch(input: {
  lineItemId: string;
  year: number;
  month: number;
  txnId: string;
  amountCents: number;
  paidOn: Date;
  userId: string;
}): Promise<void> {
  const txn = (await prisma.bankTransaction.findUnique({ where: { id: input.txnId }, select: { id: true, merchant: true, actual: { select: { id: true } } } })) as {
    id: string;
    merchant: string;
    actual: { id: string } | null;
  } | null;
  if (!txn) throw new NotFoundError("Transaction");
  if (txn.actual) throw new ValidationError({ txnId: ["That transaction is already recorded as a payment"] });
  // A total of same-day charges brings its other charges along.
  const parts = (await getReview()).looksPaid.find((l) => l.txnId === txn.id && l.lineItemId === input.lineItemId)?.partIds;
  await recordActual(input.lineItemId, input.year, input.month, input.amountCents, undefined, input.paidOn, input.userId);
  await linkActual(input.lineItemId, input.year, input.month, txn.id, txn.merchant, parts);
}

/** Links an already-recorded payment to its transaction and remembers the merchant for the bill. */
export async function linkActual(lineItemId: string, year: number, month: number, txnId: string, merchant?: string, partIds?: string[]): Promise<void> {
  const name = merchant ?? ((await prisma.bankTransaction.findUnique({ where: { id: txnId }, select: { merchant: true } })) as { merchant: string } | null)?.merchant;
  if (!name) throw new NotFoundError("Transaction");
  await prisma.actualEntry.updateMany({ where: { bankTransactionId: txnId }, data: { bankTransactionId: null } });
  await prisma.actualEntry.update({ where: { lineItemId_year_month: { lineItemId, year, month } }, data: { bankTransactionId: txnId, partIds: partIds ?? [] } });
  const key = merchantKey(name);
  await prisma.billRule.upsert({ where: { lineItemId_merchantKey: { lineItemId, merchantKey: key } }, create: { lineItemId, merchantKey: key }, update: {} });
  await applyCategories([txnId, ...(partIds ?? [])]);
}

/**
 * "This charge is that bill". Which month it pays:
 *  - the month asked for (a past-due bill carried into this month), else
 *  - a payment of this bill recorded in the last two months with no charge linked (a payment
 *    once linked to a pending charge loses its link when the bank replaces that charge with the
 *    posted one), the same amount first, else
 *  - the month the charge posted.
 * A recorded payment without a charge gets linked; otherwise the payment is recorded from it.
 */
export async function matchChargeToBill(txnId: string, lineItemId: string, userId: string, ym: string | null = null): Promise<{ name: string; month: string }> {
  const txn = (await prisma.bankTransaction.findUnique({
    where: { id: txnId },
    select: { id: true, merchant: true, amount: true, postedOn: true, actual: { select: { id: true } } },
  })) as { id: string; merchant: string; amount: { toString(): string }; postedOn: Date; actual: { id: string } | null } | null;
  if (!txn) throw new NotFoundError("Transaction");
  if (txn.actual) throw new ValidationError({ txnId: ["That charge is already recorded as a payment"] });
  const item = (await prisma.lineItem.findUnique({ where: { id: lineItemId }, select: { name: true } })) as { name: string } | null;
  if (!item) throw new NotFoundError("Bill");
  const cents = Math.abs(toCents(txn.amount));
  const posted = txn.postedOn.getUTCFullYear() * 12 + txn.postedOn.getUTCMonth();
  const recent = (await prisma.actualEntry.findMany({
    where: { lineItemId, bankTransactionId: null },
    select: { year: true, month: true, amount: true },
  })) as Array<{ year: number; month: number; amount: { toString(): string } }>;
  const open = recent
    .filter((a) => {
      const n = a.year * 12 + a.month - 1;
      return n <= posted && n >= posted - 2;
    })
    .sort((a, b) => Number(toCents(b.amount) === cents) - Number(toCents(a.amount) === cents) || b.year * 12 + b.month - (a.year * 12 + a.month));
  let [year, month] = [txn.postedOn.getUTCFullYear(), txn.postedOn.getUTCMonth() + 1];
  const asked = ym ? /^(\d{4})-(\d{2})$/.exec(ym) : null;
  if (asked) [year, month] = [Number(asked[1]), Number(asked[2])];
  else if (open.length) [year, month] = [open[0].year, open[0].month];
  const label = new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString("en-US", { month: "long", timeZone: "UTC" });
  const existing = (await prisma.actualEntry.findUnique({
    where: { lineItemId_year_month: { lineItemId, year, month } },
    select: { bankTransactionId: true },
  })) as { bankTransactionId: string | null } | null;
  if (existing?.bankTransactionId) throw new ValidationError({ lineItemId: [`${item.name} for ${label} is already paid with another charge`] });
  if (existing) await linkActual(lineItemId, year, month, txn.id, txn.merchant);
  else await confirmMatch({ lineItemId, year, month, txnId: txn.id, amountCents: cents, paidOn: txn.postedOn, userId });
  return { name: item.name, month: label };
}

export async function dismissMatch(lineItemId: string, txnId: string): Promise<void> {
  const key = `${lineItemId}:${txnId}`;
  await prisma.reviewDismissal.upsert({ where: { kind_key: { kind: "match", key } }, create: { kind: "match", key }, update: {} });
}

export async function dismissRepeat(key: string): Promise<void> {
  if (!/^[0-9a-f]{32}$/.test(key)) throw new ValidationError({ key: ["Unknown charge"] });
  await prisma.reviewDismissal.upsert({ where: { kind_key: { kind: "repeat", key } }, create: { kind: "repeat", key }, update: {} });
}

/** Turns a repeating charge into a monthly bill and remembers its merchant. */
export async function addRepeatAsBill(key: string): Promise<{ lineItemId: string; name: string }> {
  const review = await getReview();
  const repeat = review.repeats.find((r) => r.merchantKey === key);
  if (!repeat) throw new NotFoundError("Repeating charge");
  const { billsAccountId } = await getSettings();
  const item = await createLineItem({
    name: repeat.merchant.slice(0, 80),
    kind: "BILL",
    plannedAmountCents: repeat.typicalCents,
    dueDay: Math.min(repeat.typicalDay, 28),
    paidFromId: repeat.paidFromId ?? (repeat.fromChecking ? billsAccountId : null),
    scheduleKind: "MONTHLY",
  });
  await prisma.billRule.upsert({
    where: { lineItemId_merchantKey: { lineItemId: item.id, merchantKey: key } },
    create: { lineItemId: item.id, merchantKey: key },
    update: {},
  });
  return { lineItemId: item.id, name: item.name };
}

/** Suggestions for one month's rows, keyed by lineItemId:year:month, for the month page. */
export async function looksPaidByRow(): Promise<Map<string, LooksPaid>> {
  const { looksPaid } = await getReview();
  return new Map(looksPaid.map((l) => [`${l.lineItemId}:${l.year}:${l.month}`, l]));
}
