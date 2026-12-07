/**
 * Merging a bank-feed account into an older copy of itself. Reconnecting a bank on the feed's side
 * can hand every account a new id, so each shows up twice: the old one with its history, settings
 * and links, and a new one that keeps updating. Merging keeps the old account and makes the feed's
 * new id land on it from now on.
 *
 * Each transaction on the new copy that the old account already has (same amount, posted within a
 * few days; the feed often masks descriptions differently) is the same transaction: the old row
 * keeps its category, bill and links and takes the new id. Anything else moves over as it is.
 */

import { prisma } from "@/lib/prisma";
import { toCents } from "@/lib/money";
import { NotFoundError, ValidationError } from "../errors";

const DAY = 86_400_000;
const WINDOW_DAYS = 4;

export interface MergeResult {
  matched: number;
  moved: number;
}

type Txn = { id: string; externalId: string | null; postedOn: Date; amount: { toString(): string }; pending: boolean; description: string };

export async function mergeBankAccounts(fromId: string, intoId: string): Promise<MergeResult> {
  if (fromId === intoId) throw new ValidationError({ account: ["Pick a different account"] });
  const [from, into] = (await Promise.all([
    prisma.bankAccount.findUnique({ where: { id: fromId }, select: { id: true, externalId: true, balance: true, availableBalance: true, balanceDate: true, lastSeenAt: true, currency: true } }),
    prisma.bankAccount.findUnique({ where: { id: intoId }, select: { id: true } }),
  ])) as [{ id: string; externalId: string; balance: unknown; availableBalance: unknown; balanceDate: Date | null; lastSeenAt: Date; currency: string } | null, { id: string } | null];
  if (!from || !into) throw new NotFoundError("Bank account");

  const select = { id: true, externalId: true, postedOn: true, amount: true, pending: true, description: true } as const;
  const [fromTxns, intoTxns] = (await Promise.all([
    prisma.bankTransaction.findMany({ where: { accountId: fromId }, select, orderBy: { postedOn: "asc" } }),
    prisma.bankTransaction.findMany({ where: { accountId: intoId }, select }),
  ])) as [Txn[], Txn[]];

  const used = new Set<string>();
  const pairs: Array<[Txn, Txn]> = [];
  const moves: Txn[] = [];
  for (const t of fromTxns) {
    const cents = toCents(t.amount);
    const options = intoTxns
      .filter((o) => !used.has(o.id) && toCents(o.amount) === cents && Math.abs(o.postedOn.getTime() - t.postedOn.getTime()) <= WINDOW_DAYS * DAY)
      .sort(
        (a, b) =>
          Number(b.description === t.description) - Number(a.description === t.description) ||
          Math.abs(a.postedOn.getTime() - t.postedOn.getTime()) - Math.abs(b.postedOn.getTime() - t.postedOn.getTime()),
      );
    if (options.length) {
      used.add(options[0].id);
      pairs.push([t, options[0]]);
    } else moves.push(t);
  }

  for (const [dup, keep] of pairs) await absorb(dup, keep);
  if (moves.length) await prisma.bankTransaction.updateMany({ where: { id: { in: moves.map((m) => m.id) } }, data: { accountId: intoId } });

  // Bills paying off a loan and history files follow the old account.
  await prisma.lineItem.updateMany({ where: { payoffAccountId: fromId }, data: { payoffAccountId: intoId } });
  await prisma.bankImport.updateMany({ where: { accountId: fromId }, data: { accountId: intoId } });
  // The feed's id and latest balance now belong to the old account.
  await prisma.bankAccount.delete({ where: { id: fromId } });
  await prisma.bankAccount.update({
    where: { id: intoId },
    data: {
      externalId: from.externalId,
      balance: from.balance as never,
      availableBalance: from.availableBalance as never,
      balanceDate: from.balanceDate,
      lastSeenAt: from.lastSeenAt,
    },
  });

  const { refreshTransfers } = await import("./sync");
  await refreshTransfers(new Date(Date.now() - 800 * DAY));
  const { applyCategories } = await import("../categorize");
  await applyCategories();
  const { syncLedgerAccounts } = await import("./ledger");
  await syncLedgerAccounts();
  return { matched: pairs.length, moved: moves.length };
}

/** The old row stays and takes the new one's feed id; anything tied to the new row moves to it. */
async function absorb(dup: Txn, keep: Txn): Promise<void> {
  const keepHasActual = await prisma.actualEntry.findUnique({ where: { bankTransactionId: keep.id }, select: { id: true } });
  if (keepHasActual) {
    // The same charge already paid a bill: a payment Ledger recorded from the copy (another month's,
    // say) never happened, so it goes; one recorded by hand stays, just untied.
    await prisma.actualEntry.deleteMany({ where: { bankTransactionId: dup.id, source: "auto" } });
    await prisma.actualEntry.updateMany({ where: { bankTransactionId: dup.id }, data: { bankTransactionId: null } });
  } else await prisma.actualEntry.updateMany({ where: { bankTransactionId: dup.id }, data: { bankTransactionId: keep.id } });
  const parts = (await prisma.actualEntry.findMany({ where: { partIds: { has: dup.id } }, select: { id: true, partIds: true } })) as Array<{ id: string; partIds: string[] }>;
  for (const p of parts) await prisma.actualEntry.update({ where: { id: p.id }, data: { partIds: p.partIds.map((x) => (x === dup.id ? keep.id : x)) } });
  await prisma.owedLink.updateMany({ where: { paybackId: dup.id }, data: { paybackId: keep.id } });
  await prisma.bankTransaction.updateMany({ where: { transferOfId: dup.id }, data: { transferOfId: null, kind: "NORMAL" } });
  await prisma.bankTransaction.delete({ where: { id: dup.id } });
  await prisma.bankTransaction.update({ where: { id: keep.id }, data: { externalId: dup.externalId, pending: dup.pending } });
}

/** Likely older copies of an account: same bank, same name, not the account itself. */
export async function olderCopies(accountId: string): Promise<Array<{ id: string; name: string }>> {
  const all = (await prisma.bankAccount.findMany({ select: { id: true, name: true, institution: true, createdAt: true, nickname: true } })) as Array<{
    id: string; name: string; institution: string | null; createdAt: Date; nickname: string | null;
  }>;
  const me = all.find((a) => a.id === accountId);
  if (!me) return [];
  return all
    .filter((a) => a.id !== me.id && a.institution === me.institution && a.name === me.name && a.createdAt < me.createdAt)
    .map((a) => ({ id: a.id, name: a.nickname || a.name }));
}
