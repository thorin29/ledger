/**
 * A bill that changed company (a new insurer, phone carrier, internet provider). A bill pays only
 * from the merchants it has paid from before, so a new company is never offered on its own. When
 * the usual company hasn't charged by the due date and a charge from a company Ledger hasn't seen
 * for any bill shows up near it, in the bill's category (or named like the bill) and not far from its
 * amount, Review asks whether the bill switched. An amount alone is never enough. Or it's told by hand with one of the new company's charges.
 */

import { prisma } from "@/lib/prisma";
import { localDay } from "@/lib/data-version";
import { toCents } from "@/lib/money";
import { merchantKey } from "@/lib/field-crypto";
import { displayAccountName, SPENDING_TYPES } from "@/lib/account-type";
import { tokens } from "@/lib/bill-match";
import { NotFoundError, ValidationError } from "./errors";
import { recordActual } from "./month";
import { linkActual, openBills, recentTransactions } from "./review";

const DAY = 86_400_000;

export interface SwitchSuggestion {
  lineItemId: string;
  billName: string;
  year: number;
  month: number;
  /** YYYY-MM-DD the bill was due. */
  dueOn: string;
  budgetedCents: number;
  /** The company that paid it before. */
  usualMerchant: string | null;
  txnId: string;
  merchant: string;
  account: string;
  postedOn: string;
  cents: number;
}

const iso = (d: Date) => d.toISOString().slice(0, 10);
const dayOf = (s: string) => Date.parse(`${s}T00:00:00Z`) / DAY;

function dueOn(year: number, month: number, dueDay: number | null): string {
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${String(month).padStart(2, "0")}-${String(Math.min(dueDay ?? last, last)).padStart(2, "0")}`;
}

/** Bills past due with nothing from their usual company, and the likeliest new company's charge for each. */
export async function switchSuggestions(): Promise<SwitchSuggestion[]> {
  const today = localDay();
  const { getReview } = await import("./review");
  // A bill Review already has a payment for (its company under a new name, say) isn't asked about.
  const looking = new Set((await getReview()).looksPaid.map((l) => `${l.lineItemId}:${l.year}:${l.month}`));
  const bills = (await openBills()).filter((b) => b.kind === "BILL" && dueOn(b.year, b.month, b.dueDay) < today && !looking.has(`${b.lineItemId}:${b.year}:${b.month}`));
  if (!bills.length) return [];
  const [rules, dismissals, txns, lastPaid] = await Promise.all([
    prisma.billRule.findMany({ select: { lineItemId: true, merchantKey: true } }) as Promise<Array<{ lineItemId: string; merchantKey: string }>>,
    prisma.reviewDismissal.findMany({ where: { kind: { in: ["match", "switch"] } }, select: { key: true } }) as Promise<Array<{ key: string }>>,
    recentTransactions(75),
    prisma.actualEntry.findMany({
      where: { lineItemId: { in: bills.map((b) => b.lineItemId) }, bankTransactionId: { not: null } },
      orderBy: [{ year: "desc" }, { month: "desc" }],
      select: { lineItemId: true, bankTransaction: { select: { merchant: true } } },
    }) as Promise<Array<{ lineItemId: string; bankTransaction: { merchant: string } | null }>>,
  ]);
  const known = new Map<string, Set<string>>();
  for (const r of rules) known.set(r.lineItemId, (known.get(r.lineItemId) ?? new Set()).add(r.merchantKey));
  const anyBill = new Set(rules.map((r) => r.merchantKey));
  const dismissed = new Set(dismissals.map((d) => d.key));
  const usual = new Map<string, string>();
  // The usual company: the latest one that paid the bill and is still one of its merchants.
  for (const p of lastPaid)
    if (p.bankTransaction && !usual.has(p.lineItemId) && known.get(p.lineItemId)?.has(merchantKey(p.bankTransaction.merchant))) usual.set(p.lineItemId, p.bankTransaction.merchant);

  const out: SwitchSuggestion[] = [];
  const used = new Set<string>();
  for (const b of bills) {
    const mine = known.get(b.lineItemId);
    if (!mine?.size) continue; // a bill with no company yet is matched the usual way
    const due = dueOn(b.year, b.month, b.dueDay);
    const usualWords = tokens(usual.get(b.lineItemId) ?? "");
    const options = txns
      .filter((t) => toCents(t.amount) < 0 && SPENDING_TYPES.includes(t.account.type) && !t.category?.managedForOthers)
      .map((t) => ({ t, key: merchantKey(t.merchant), cents: -toCents(t.amount), on: iso(t.postedOn) }))
      .filter((o) => !anyBill.has(o.key) && !used.has(o.t.id))
      .filter((o) => ![...tokens(o.t.merchant)].some((w) => usualWords.has(w))) // the usual company renamed is a match, not a switch
      .filter((o) => !dismissed.has(`${b.lineItemId}:${o.t.id}`))
      .filter((o) => dayOf(o.on) - dayOf(due) >= -10 && dayOf(o.on) - dayOf(due) <= 20)
      .map((o) => {
        const sameCategory = !!b.categoryName && o.t.category?.name === b.categoryName;
        const words = tokens(o.t.merchant);
        const named = [...tokens(`${b.name} ${b.categoryName ?? ""}`)].some((w) => words.has(w));
        const off = Math.abs(o.cents - b.budgetedCents) / b.budgetedCents;
        return { ...o, sameCategory, named, off };
      })
      .filter((o) => (o.sameCategory || o.named) && o.off <= 0.6)
      .sort((x, y) => Number(y.sameCategory) - Number(x.sameCategory) || x.off - y.off);
    const best = options[0];
    if (!best) continue;
    used.add(best.t.id);
    out.push({
      lineItemId: b.lineItemId,
      billName: b.name,
      year: b.year,
      month: b.month,
      dueOn: due,
      budgetedCents: b.budgetedCents,
      usualMerchant: usual.get(b.lineItemId) ?? null,
      txnId: best.t.id,
      merchant: best.t.merchant,
      account: best.t.account.nickname || displayAccountName(best.t.account.name),
      postedOn: best.on,
      cents: best.cents,
    });
  }
  return out;
}

/**
 * Records a new company's charge as the bill's payment for the month. "switch" remembers the new
 * company and stops offering the old ones; "once" remembers nothing.
 */
export async function confirmSwitch(input: { lineItemId: string; year: number; month: number; txnId: string; mode: "switch" | "once"; userId?: string }): Promise<void> {
  const txn = (await prisma.bankTransaction.findUnique({ where: { id: input.txnId }, select: { id: true, merchant: true, amount: true, postedOn: true } })) as {
    id: string; merchant: string; amount: { toString(): string }; postedOn: Date;
  } | null;
  if (!txn) throw new NotFoundError("Transaction");
  const before = new Set(((await prisma.billRule.findMany({ where: { lineItemId: input.lineItemId }, select: { merchantKey: true } })) as Array<{ merchantKey: string }>).map((r) => r.merchantKey));
  await recordActual(input.lineItemId, input.year, input.month, Math.abs(toCents(txn.amount)), undefined, txn.postedOn, input.userId);
  await linkActual(input.lineItemId, input.year, input.month, txn.id, txn.merchant);
  const key = merchantKey(txn.merchant);
  if (input.mode === "switch") await prisma.billRule.deleteMany({ where: { lineItemId: input.lineItemId, merchantKey: { not: key } } });
  else if (!before.has(key)) await prisma.billRule.deleteMany({ where: { lineItemId: input.lineItemId, merchantKey: key } });
}

/** The charge isn't this bill's: never offered as a switch again. */
export async function dismissSwitch(lineItemId: string, txnId: string): Promise<void> {
  const key = `${lineItemId}:${txnId}`;
  await prisma.reviewDismissal.upsert({ where: { kind_key: { kind: "switch", key } }, create: { kind: "switch", key }, update: {} });
}

/** By hand: the bill now pays from this charge's company; the old companies aren't offered anymore. */
export async function switchCompany(lineItemId: string, txnId: string): Promise<void> {
  const [bill, txn] = await Promise.all([
    prisma.lineItem.findUnique({ where: { id: lineItemId }, select: { id: true } }),
    prisma.bankTransaction.findUnique({ where: { id: txnId }, select: { merchant: true } }) as Promise<{ merchant: string } | null>,
  ]);
  if (!bill) throw new NotFoundError("Bill");
  if (!txn) throw new ValidationError({ txn: ["Pick a charge"] });
  const key = merchantKey(txn.merchant);
  await prisma.billRule.deleteMany({ where: { lineItemId, merchantKey: { not: key } } });
  await prisma.billRule.upsert({ where: { lineItemId_merchantKey: { lineItemId, merchantKey: key } }, create: { lineItemId, merchantKey: key }, update: {} });
}

/** Recent charges to pick the new company from (last 60 days, money out, not already a bill's payment). */
export async function recentCharges(): Promise<Array<{ id: string; label: string }>> {
  const rows = (await recentTransactions(60)).filter((t) => toCents(t.amount) < 0 && SPENDING_TYPES.includes(t.account.type));
  const seen = new Set<string>();
  return rows
    .sort((a, b) => b.postedOn.getTime() - a.postedOn.getTime())
    .filter((t) => {
      const k = merchantKey(t.merchant);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, 80)
    .map((t) => ({ id: t.id, label: `${t.merchant} · ${iso(t.postedOn).slice(5).replace("-", "/")} · $${(-toCents(t.amount) / 100).toFixed(2)}` }));
}
