/**
 * The feed's accounts. They set themselves up: each gets a type guessed from
 * its name (src/lib/account-type.ts), and the type decides how it counts.
 * The person only corrects a wrong type, hides an account that isn't theirs,
 * or picks which bank account the bills balance comes from.
 */

import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { toCents } from "@/lib/money";
import { ACCOUNT_TYPES, displayAccountName, guessWithSiblings, isDormant, type AccountType } from "@/lib/account-type";
import { getSettings } from "../settings";
import { NotFoundError, ValidationError } from "../errors";
import { pushLinkedBalances, refreshTransfers } from "./sync";
import { applyCategories } from "../categorize";
import { isPeerPayment } from "@/lib/category-guess";

export interface BankAccountView {
  id: string;
  institution: string | null;
  name: string;
  displayName: string;
  currency: string;
  balanceCents: number | null;
  balanceDate: Date | null;
  type: AccountType;
  typeGuessed: boolean;
  hidden: boolean;
  /** Someone else's account: the person (a "for others" category). */
  ownerId: string | null;
  dormant: boolean;
  /** Keeps the bills balance current. */
  isBillsSource: boolean;
  linkedAccountId: string | null;
  transactionCount: number;
  latestOn: Date | null;
  lastSeenAt: Date;
  statementCloseDay: number | null;
  paymentDueDay: number | null;
  /** YYYY-MM-DD. */
  promoEndsOn: string | null;
  cardColor: string | null;
  /** The person's own name for the account, if set. */
  nickname: string | null;
}

type Row = {
  id: string;
  institution: string | null;
  name: string;
  currency: string;
  balance: { toString(): string } | null;
  balanceDate: Date | null;
  type: AccountType;
  typeSource: string;
  hidden: boolean;
  linkedAccountId: string | null;
  lastSeenAt: Date;
  statementCloseDay?: number | null;
  paymentDueDay?: number | null;
  promoEndsOn?: Date | null;
  cardColor?: string | null;
  nickname?: string | null;
};

/** Re-guesses every type the person hasn't set. Cheap; runs after each sync and on the Accounts page. */
export async function applyTypeGuesses(): Promise<void> {
  const rows = (await prisma.bankAccount.findMany({})) as Row[];
  const guesses = guessWithSiblings(rows.map((r) => ({ institution: r.institution, name: r.name, balanceCents: r.balance === null ? null : toCents(r.balance) })));
  for (let i = 0; i < rows.length; i += 1) {
    // A card paid down to zero loses its only clue; never fall back to Other once a type is known.
    if (rows[i].typeSource === "guess" && rows[i].type !== guesses[i] && guesses[i] !== "OTHER") {
      await prisma.bankAccount.update({ where: { id: rows[i].id }, data: { type: guesses[i] } });
    }
  }
}

/**
 * When the bills account has no bank feed yet and exactly one checking account
 * looks like it (named for bills, or the only active checking), connect them.
 */
export async function autoLinkBills(): Promise<void> {
  const { billsAccountId } = await getSettings();
  if (!billsAccountId) return;
  if (await prisma.bankAccount.findFirst({ where: { linkedAccountId: billsAccountId } })) return;
  const checking = (await listBankAccounts()).filter((a) => a.type === "CHECKING" && !a.hidden && !a.dormant);
  const named = checking.filter((a) => /\bbills?\b/i.test(a.name));
  const pick = named.length === 1 ? named[0] : checking.length === 1 ? checking[0] : null;
  if (!pick || pick.linkedAccountId) return;
  await prisma.bankAccount.update({ where: { id: pick.id }, data: { linkedAccountId: billsAccountId } });
  await pushLinkedBalances();
}

/** A feed account as shown in lists: the name given in Accounts (with the card's last digits), or the feed's. */
export function feedLabel(a: { name: string; nickname?: string | null }): string {
  if (!a.nickname) return a.name;
  const digits = /\((?:[^()]*?)(\d{4})\)\s*$/.exec(a.name)?.[1];
  return digits ? `${a.nickname} (${digits})` : a.nickname;
}

export async function listBankAccounts(): Promise<BankAccountView[]> {
  const [accounts, stats, settings] = await Promise.all([
    prisma.bankAccount.findMany({}),
    prisma.bankTransaction.groupBy({ by: ["accountId"], _count: { _all: true }, _max: { postedOn: true } }),
    getSettings(),
  ]);
  const byAccount = new Map(
    (stats as Array<{ accountId: string; _count: { _all: number }; _max: { postedOn: Date | null } }>).map((s) => [s.accountId, s]),
  );
  return (accounts as Row[])
    // Names are encrypted, so they sort here rather than in the database.
    .sort((a, b) => (a.institution ?? "~").localeCompare(b.institution ?? "~") || a.name.localeCompare(b.name))
    .map((a) => {
      const balanceCents = a.balance === null ? null : toCents(a.balance);
      const latestOn = byAccount.get(a.id)?._max.postedOn ?? null;
      return {
        id: a.id,
        institution: a.institution,
        name: a.name,
        displayName: a.nickname || displayAccountName(a.name),
        currency: a.currency,
        balanceCents,
        balanceDate: a.balanceDate,
        type: a.type,
        typeGuessed: a.typeSource === "guess",
        hidden: a.hidden,
        ownerId: (a as { ownerId?: string | null }).ownerId ?? null,
        dormant: isDormant(balanceCents, latestOn),
        isBillsSource: Boolean(a.linkedAccountId && a.linkedAccountId === settings.billsAccountId),
        linkedAccountId: a.linkedAccountId,
        transactionCount: byAccount.get(a.id)?._count._all ?? 0,
        latestOn,
        lastSeenAt: a.lastSeenAt,
        statementCloseDay: a.statementCloseDay ?? null,
        paymentDueDay: a.paymentDueDay ?? null,
        promoEndsOn: a.promoEndsOn ? a.promoEndsOn.toISOString().slice(0, 10) : null,
        cardColor: a.cardColor ?? null,
        nickname: a.nickname ?? null,
      };
    });
}

const LONG_AGO = () => new Date(Date.now() - 800 * 86_400_000);

export async function setBankAccountType(id: string, type: string): Promise<void> {
  const parsed = z.enum(ACCOUNT_TYPES).safeParse(type);
  if (!parsed.success) throw new ValidationError({ type: ["Unknown account type"] });
  const current = await prisma.bankAccount.findUnique({ where: { id } });
  if (!current) throw new NotFoundError("Bank account");
  await prisma.bankAccount.update({ where: { id }, data: { type: parsed.data, typeSource: "user" } });
  const { syncLedgerAccounts } = await import("./ledger");
  await syncLedgerAccounts();
}

export async function setBankAccountHidden(id: string, hidden: boolean): Promise<void> {
  const current = await prisma.bankAccount.findUnique({ where: { id } });
  if (!current) throw new NotFoundError("Bank account");
  // A typed account loses its connection to a hidden feed account; an account made for the feed keeps it and drops out of the lists.
  const linked = current.linkedAccountId
    ? ((await prisma.account.findUnique({ where: { id: current.linkedAccountId }, select: { origin: true } })) as { origin: string } | null)
    : null;
  await prisma.bankAccount.update({ where: { id }, data: { hidden, ...(hidden ? {} : { ownerId: null }), ...(hidden && linked?.origin !== "bank" ? { linkedAccountId: null } : {}) } });
  await refreshTransfers(LONG_AGO());
  await applyCategories();
  const { syncLedgerAccounts } = await import("./ledger");
  await syncLedgerAccounts();
}

/** Which bank account keeps the bills balance current; null to type it by hand. */
export async function setBillsSource(bankAccountId: string | null): Promise<void> {
  const { billsAccountId } = await getSettings();
  if (!billsAccountId) throw new ValidationError({ billsAccountId: ["Choose a bills account first"] });
  const { connectAccount } = await import("./ledger");
  await connectAccount(billsAccountId, bankAccountId);
}

export interface BankTransactionView {
  id: string;
  postedOn: Date;
  accountName: string;
  institution: string | null;
  merchant: string;
  description: string;
  amountCents: number;
  pending: boolean;
  kind: "NORMAL" | "TRANSFER" | "IGNORED";
  source: string;
  categoryId: string | null;
  categorySource: string;
  /** A payment app: categories are set one transaction at a time. */
  peer: boolean;
  /** Parts of the charge in other categories (an Amazon order split by item), largest first. */
  splits: Array<{ id: string; categoryId: string | null; categoryName: string | null; amountCents: number; note: string | null }>;
  /** Who owes you part or all of this charge (src/server/owed.ts). */
  owed: { personId: string; personName: string; cents: number } | null;
  /** The bill (and month) this charge paid, when it's tied to a recorded payment. */
  paidBill?: { name: string; year: number; month: number } | null;
  /** Money moved with someone else's account: who, and whether it was one of their regular payments. */
  person?: { name: string; regular: boolean } | null;
}

export async function listBankTransactions({
  accountId,
  query,
  category,
  take = 200,
  from,
  to,
}: {
  accountId?: string;
  query?: string;
  /** A category id, or "none" for uncategorized money out. */
  category?: string;
  take?: number;
  /** Posted on or after this day (YYYY-MM-DD). */
  from?: string;
  /** Posted on or before this day (YYYY-MM-DD). */
  to?: string;
}): Promise<BankTransactionView[]> {
  const text = query?.trim().slice(0, 100).toLowerCase();
  const limit = Math.min(Math.max(take, 1), 1000);
  // Merchant and description are encrypted, so a search reads recent rows and matches them here.
  const rows = await prisma.bankTransaction.findMany({
    where: {
      // Someone else's account shows only when it's picked.
      ...(accountId ? { accountId } : { account: { ownerId: null } }),
      // "none": money out with no category, or split with a part that has none.
      ...(category === "none"
        ? { kind: "NORMAL" as const, amount: { lt: 0 }, OR: [{ categoryId: null, splits: { none: {} } }, { splits: { some: { categoryId: null } } }] }
        : category
          ? { categoryId: category }
          : {}),
      ...(from || to ? { postedOn: { ...(from ? { gte: new Date(`${from}T00:00:00Z`) } : {}), ...(to ? { lte: new Date(`${to}T00:00:00Z`) } : {}) } } : {}),
    },
    orderBy: [{ postedOn: "desc" }, { createdAt: "desc" }],
    take: text ? 20_000 : limit,
    include: {
      account: { select: { name: true, nickname: true, institution: true } },
      splits: { select: { id: true, categoryId: true, amount: true, note: true, source: true, category: { select: { name: true } } } },
      person: { select: { name: true } },
    },
  });
  const shown = (rows as Array<{
    id: string;
    postedOn: Date;
    merchant: string;
    description: string;
    amount: { toString(): string };
    pending: boolean;
    kind: "NORMAL" | "TRANSFER" | "IGNORED";
    source: string;
    categoryId: string | null;
    categorySource: string;
    account: { name: string; nickname: string | null; institution: string | null };
    splits: Array<{ id: string; categoryId: string | null; amount: { toString(): string }; note: string | null; source: string; category: { name: string } | null }>;
    personId: string | null;
    person: { name: string } | null;
  }>)
    .filter((r) => !text || r.merchant.toLowerCase().includes(text) || r.description.toLowerCase().includes(text))
    .slice(0, limit);
  // Which bill each charge paid: tied directly, or one of several charges added together.
  const ids = shown.map((r) => r.id);
  const paidRows = ids.length
    ? ((await prisma.actualEntry.findMany({
        where: { OR: [{ bankTransactionId: { in: ids } }, { partIds: { hasSome: ids } }] },
        select: { year: true, month: true, bankTransactionId: true, partIds: true, lineItem: { select: { name: true } } },
      })) as Array<{ year: number; month: number; bankTransactionId: string | null; partIds: string[]; lineItem: { name: string } }>)
    : [];
  const paidBill = new Map<string, { name: string; year: number; month: number }>();
  for (const a of paidRows) for (const id of [a.bankTransactionId, ...a.partIds]) if (id) paidBill.set(id, { name: a.lineItem.name, year: a.year, month: a.month });
  return shown.map((r) => ({
    id: r.id,
    postedOn: r.postedOn,
    accountName: feedLabel(r.account),
    institution: r.account.institution,
    merchant: r.merchant,
    description: r.description,
    amountCents: toCents(r.amount),
    pending: r.pending,
    kind: r.kind,
    source: r.source,
    categoryId: r.categoryId,
    categorySource: r.categorySource,
    peer: isPeerPayment(r.merchant),
    splits: r.splits
      .filter((x) => x.source !== "owed" && x.source !== "owed-rest")
      .map((x) => ({ id: x.id, categoryId: x.categoryId, categoryName: x.category?.name ?? null, amountCents: toCents(x.amount), note: x.note }))
      .sort((a, b) => a.amountCents - b.amountCents),
    owed: (() => {
      const o = r.splits.find((x) => x.source === "owed");
      return o && o.categoryId ? { personId: o.categoryId, personName: o.category?.name ?? "", cents: -toCents(o.amount) } : null;
    })(),
    paidBill: paidBill.get(r.id) ?? null,
    person: r.person ? { name: r.person.name, regular: toCents(r.amount) > 0 && !!r.categoryId && r.categoryId !== r.personId } : null,
  }));
}
