/**
 * Money set aside for something: an insurance payout for a repair, a refund meant for a trip. It
 * stays in checking, but Cash Plan doesn't count what's left of it as free for the cards. Each one
 * has its own category, named after it, that's left out of budgets (like money handled for
 * others): the deposit goes in it, and the charges paid from it go in it, so they cancel out there.
 * What's left is the amount set aside plus everything in that category since it started (the
 * deposit itself aside). Done releases whatever is left.
 */

import { prisma } from "@/lib/prisma";
import { toCents } from "@/lib/money";
import { localDay } from "@/lib/data-version";
import { NotFoundError, ValidationError } from "./errors";

export interface SetAsideView {
  id: string;
  name: string;
  categoryId: string;
  cents: number;
  spentCents: number;
  leftCents: number;
  startedOn: string;
  /** The latest charges paid from it. */
  charges: Array<{ postedOn: string; merchant: string; cents: number }>;
}

const iso = (d: Date) => d.toISOString().slice(0, 10);

/** Open set-asides, with what's been spent and what's left. */
export async function listSetAsides(): Promise<SetAsideView[]> {
  const rows = (await prisma.setAside.findMany({
    where: { closedAt: null },
    orderBy: { createdAt: "asc" },
    select: { id: true, name: true, amount: true, categoryId: true, sourceTxnId: true, startedOn: true },
  })) as Array<{ id: string; name: string; amount: { toString(): string }; categoryId: string; sourceTxnId: string | null; startedOn: Date }>;
  const out: SetAsideView[] = [];
  for (const r of rows) {
    const [txns, splits] = (await Promise.all([
      prisma.bankTransaction.findMany({
        where: { categoryId: r.categoryId, postedOn: { gte: r.startedOn }, splits: { none: {} }, kind: "NORMAL", account: { hidden: false }, ...(r.sourceTxnId ? { id: { not: r.sourceTxnId } } : {}) },
        select: { postedOn: true, merchant: true, amount: true },
        orderBy: { postedOn: "desc" },
      }),
      prisma.transactionSplit.findMany({
        where: { categoryId: r.categoryId, transaction: { postedOn: { gte: r.startedOn }, kind: "NORMAL" } },
        select: { amount: true, transaction: { select: { postedOn: true, merchant: true } } },
      }),
    ])) as [
      Array<{ postedOn: Date; merchant: string; amount: { toString(): string } }>,
      Array<{ amount: { toString(): string }; transaction: { postedOn: Date; merchant: string } }>,
    ];
    const moves = [
      ...txns.map((t) => ({ postedOn: iso(t.postedOn), merchant: t.merchant, cents: toCents(t.amount) })),
      ...splits.map((s) => ({ postedOn: iso(s.transaction.postedOn), merchant: s.transaction.merchant, cents: toCents(s.amount) })),
    ].sort((a, b) => b.postedOn.localeCompare(a.postedOn));
    const cents = toCents(r.amount);
    const net = moves.reduce((t, m) => t + m.cents, 0);
    out.push({
      id: r.id,
      name: r.name,
      categoryId: r.categoryId,
      cents,
      spentCents: Math.max(0, -net),
      leftCents: Math.max(0, cents + net),
      startedOn: iso(r.startedOn),
      charges: moves.filter((m) => m.cents < 0).slice(0, 5).map((m) => ({ ...m, cents: -m.cents })),
    });
  }
  return out;
}

/**
 * Sets money aside: from a deposit (it goes in the set-aside's category) or by hand. The category is
 * new, named after it, and left out of budgets.
 */
export async function createSetAside(input: { name: unknown; cents: unknown; txnId?: unknown }): Promise<string> {
  const name = String(input.name ?? "").trim().slice(0, 40);
  const cents = Number(input.cents);
  if (!name) throw new ValidationError({ name: ["Name what it's for"] });
  if (!Number.isInteger(cents) || cents <= 0 || cents > 100_000_000) throw new ValidationError({ amount: ["Enter the amount"] });
  const txnId = input.txnId ? String(input.txnId) : null;
  const txn = txnId
    ? ((await prisma.bankTransaction.findUnique({ where: { id: txnId }, select: { id: true, postedOn: true, amount: true } })) as { id: string; postedOn: Date; amount: { toString(): string } } | null)
    : null;
  if (txnId && !txn) throw new NotFoundError("Transaction");
  if (txn && toCents(txn.amount) <= 0) throw new ValidationError({ txn: ["Set aside money that came in"] });
  if (txn && cents > toCents(txn.amount)) throw new ValidationError({ amount: ["That's more than the deposit"] });

  const existing = (await prisma.category.findUnique({ where: { name }, select: { id: true, setAside: true } })) as { id: string; setAside: boolean } | null;
  if (existing && !existing.setAside) throw new ValidationError({ name: ["A category already has that name; pick another"] });
  const category = existing
    ? existing
    : ((await prisma.category.create({ data: { name, managedForOthers: true, setAside: true }, select: { id: true } })) as { id: string });
  const row = (await prisma.setAside.create({
    data: { name, amount: (cents / 100).toFixed(2), categoryId: category.id, sourceTxnId: txn?.id ?? null, startedOn: new Date(`${txn ? iso(txn.postedOn) : localDay()}T00:00:00Z`) },
    select: { id: true },
  })) as { id: string };
  if (txn) await prisma.bankTransaction.update({ where: { id: txn.id }, data: { categoryId: category.id, categorySource: "person", kind: "NORMAL", transferOfId: null } });
  return row.id;
}

/** Done: whatever is left is free money again. The category stays out of budgets for its history. */
export async function closeSetAside(id: string): Promise<void> {
  const r = await prisma.setAside.updateMany({ where: { id, closedAt: null }, data: { closedAt: new Date() } });
  if (!r.count) throw new NotFoundError("Set aside");
  const row = (await prisma.setAside.findUnique({ where: { id }, select: { categoryId: true } })) as { categoryId: string };
  await prisma.category.update({ where: { id: row.categoryId }, data: { active: false } });
}

/** What's left of every open set-aside: money in checking that's spoken for. */
export async function heldCents(): Promise<number> {
  return (await listSetAsides()).reduce((t, s) => t + Math.max(0, s.leftCents), 0);
}
