/**
 * Someone else's accounts. A family member's account can come through the bank feed (shared on the
 * same login, say). Marked as theirs, it stays out of your balances, spending and budgets like a
 * hidden account, but it's watched: money moved between it and one of your accounts is tagged with
 * that person instead of being a transfer between your own accounts.
 *
 * Money in from them is sorted on its own:
 *  1. the first payment each month at one of their regular amounts goes to that regular payment's
 *     category (a $100 share of car insurance → Insurance);
 *  2. anything else (a second $100 included) goes to the person's own category, where it pays back
 *     what they owe.
 * A category picked by hand always stays. Money you send them is tagged but keeps its category.
 */

import { prisma } from "@/lib/prisma";
import { toCents } from "@/lib/money";
import { NotFoundError, ValidationError } from "./errors";

const DAY = 86_400_000;
/** How far apart the two sides of the same move can post. */
const WINDOW_DAYS = 3;

const iso = (d: Date) => d.toISOString().slice(0, 10);
const days = (a: string, b: string) => Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY);

export interface RegularPaymentView {
  id: string;
  cents: number;
  categoryId: string;
  categoryName: string;
}

/** Whose an account is: yours, hidden (ignored everywhere), or a person's (a "for others" category). */
export async function setAccountOwner(accountId: string, owner: { mode: "mine" | "hidden" } | { mode: "person"; personId: string }): Promise<void> {
  const account = await prisma.bankAccount.findUnique({ where: { id: accountId }, select: { id: true, ownerId: true, linkedAccountId: true } });
  if (!account) throw new NotFoundError("Bank account");
  if (owner.mode === "person") {
    const person = await prisma.category.findUnique({ where: { id: owner.personId }, select: { managedForOthers: true } });
    if (!person?.managedForOthers) throw new ValidationError({ owner: ["Pick a person"] });
  }
  const { setBankAccountHidden } = await import("./bank/accounts");
  const before = (account as { ownerId: string | null }).ownerId;
  await prisma.bankAccount.update({ where: { id: accountId }, data: { ownerId: owner.mode === "person" ? owner.personId : null } });
  // Tags from an owner it no longer has go; the rest is redone below.
  if (before && (owner.mode !== "person" || owner.personId !== before)) await clearTags(before);
  // Hiding redoes transfers and categories, which tags money moved with the person.
  await setBankAccountHidden(accountId, owner.mode !== "mine");
}

/** Untags money moved with someone whose accounts aren't theirs anymore; its category is worked out again. */
async function clearTags(personId: string): Promise<void> {
  const owned = await prisma.bankAccount.count({ where: { ownerId: personId } });
  if (owned) return;
  await prisma.bankTransaction.updateMany({
    where: { personId, categorySource: { not: "person" } },
    data: { personId: null, categorySource: "guess" },
  });
  await prisma.bankTransaction.updateMany({ where: { personId }, data: { personId: null } });
}

export async function regularPayments(personId: string): Promise<RegularPaymentView[]> {
  const rows = (await prisma.regularPayment.findMany({
    where: { personId },
    orderBy: { createdAt: "asc" },
    select: { id: true, amount: true, categoryId: true, category: { select: { name: true } } },
  })) as Array<{ id: string; amount: { toString(): string }; categoryId: string; category: { name: string } }>;
  return rows.map((r) => ({ id: r.id, cents: toCents(r.amount), categoryId: r.categoryId, categoryName: r.category.name }));
}

export async function addRegularPayment(personId: string, cents: number, categoryId: string): Promise<void> {
  const person = await prisma.category.findUnique({ where: { id: personId }, select: { managedForOthers: true } });
  if (!person?.managedForOthers) throw new NotFoundError("Person");
  if (!Number.isInteger(cents) || cents <= 0 || cents > 10_000_000) throw new ValidationError({ amount: ["Enter the amount"] });
  if (categoryId === personId || !(await prisma.category.findUnique({ where: { id: categoryId }, select: { id: true } })))
    throw new ValidationError({ category: ["Pick what it's for"] });
  await prisma.regularPayment.create({ data: { personId, amount: (cents / 100).toFixed(2), categoryId } });
  await attributePeople();
}

export async function removeRegularPayment(id: string): Promise<void> {
  await prisma.regularPayment.deleteMany({ where: { id } });
  await attributePeople();
}

/** The accounts that are a person's, for showing on their page. */
export async function accountsOf(personId: string): Promise<Array<{ id: string; name: string; institution: string | null }>> {
  const { displayAccountName } = await import("@/lib/account-type");
  const rows = (await prisma.bankAccount.findMany({ where: { ownerId: personId }, select: { id: true, name: true, nickname: true, institution: true } })) as Array<{
    id: string; name: string; nickname: string | null; institution: string | null;
  }>;
  return rows.map((r) => ({ id: r.id, name: r.nickname || displayAccountName(r.name), institution: r.institution }));
}

interface Side {
  id: string;
  accountId: string;
  postedOn: string;
  cents: number;
}

/**
 * Pairs your transactions with the other side in someone else's account and tags them; then sorts
 * money in from each person. Runs after transfers and categories are worked out. Returns how many
 * transactions are tagged.
 */
export async function attributePeople(): Promise<number> {
  const owned = (await prisma.bankAccount.findMany({ where: { ownerId: { not: null } }, select: { id: true, ownerId: true } })) as Array<{ id: string; ownerId: string }>;
  if (!owned.length) {
    // Nobody's accounts are watched: tags can't stand.
    const stale = await prisma.bankTransaction.count({ where: { personId: { not: null } } });
    if (stale) await prisma.bankTransaction.updateMany({ where: { personId: { not: null } }, data: { personId: null } });
    return 0;
  }
  const ownerOf = new Map(owned.map((a) => [a.id, a.ownerId]));

  const theirRows = (await prisma.bankTransaction.findMany({
    where: { accountId: { in: owned.map((a) => a.id) }, pending: false },
    select: { id: true, accountId: true, postedOn: true, amount: true },
  })) as Array<{ id: string; accountId: string; postedOn: Date; amount: { toString(): string } }>;
  if (!theirRows.length) return 0;
  const theirs: Side[] = theirRows.map((r) => ({ id: r.id, accountId: r.accountId, postedOn: iso(r.postedOn), cents: toCents(r.amount) }));
  const first = theirs.reduce((m, t) => (t.postedOn < m ? t.postedOn : m), theirs[0].postedOn);

  const mineRows = (await prisma.bankTransaction.findMany({
    where: {
      account: { hidden: false },
      pending: false,
      kind: { in: ["NORMAL", "TRANSFER"] },
      postedOn: { gte: new Date(Date.parse(`${first}T00:00:00Z`) - WINDOW_DAYS * DAY) },
    },
    select: { id: true, accountId: true, postedOn: true, amount: true, transferOfId: true, personId: true },
  })) as Array<{ id: string; accountId: string; postedOn: Date; amount: { toString(): string }; transferOfId: string | null; personId: string | null }>;
  // A transfer paired with another of your accounts stays one; one with no partner, or marked by hand, can be theirs.
  const mine: Array<Side & { personId: string | null }> = mineRows
    .filter((r) => !r.transferOfId || r.transferOfId === r.id || r.personId)
    .map((r) => ({ id: r.id, accountId: r.accountId, postedOn: iso(r.postedOn), cents: toCents(r.amount), personId: r.personId }))
    .sort((a, b) => a.postedOn.localeCompare(b.postedOn) || a.id.localeCompare(b.id));

  // Each of theirs pairs with one of yours: opposite amount, closest date within the window.
  const byCents = new Map<number, Side[]>();
  for (const t of theirs) byCents.set(t.cents, [...(byCents.get(t.cents) ?? []), t]);
  const used = new Set<string>();
  const tag = new Map<string, string>();
  for (const m of mine) {
    const options = (byCents.get(-m.cents) ?? []).filter((t) => !used.has(t.id) && Math.abs(days(t.postedOn, m.postedOn)) <= WINDOW_DAYS);
    if (!options.length) continue;
    const best = options.sort((a, b) => Math.abs(days(a.postedOn, m.postedOn)) - Math.abs(days(b.postedOn, m.postedOn)))[0];
    used.add(best.id);
    tag.set(m.id, ownerOf.get(best.accountId)!);
  }

  // Tags that no longer pair go; new ones are set.
  const untag = mine.filter((m) => m.personId && !tag.has(m.id)).map((m) => m.id);
  if (untag.length) {
    await prisma.bankTransaction.updateMany({ where: { id: { in: untag }, categorySource: { not: "person" } }, data: { personId: null, categorySource: "guess" } });
    await prisma.bankTransaction.updateMany({ where: { id: { in: untag } }, data: { personId: null } });
  }
  for (const [id, personId] of tag) {
    const m = mine.find((x) => x.id === id)!;
    if (m.personId === personId && !mineRows.find((r) => r.id === id)?.transferOfId) continue;
    await prisma.bankTransaction.update({ where: { id }, data: { personId, kind: "NORMAL", transferOfId: null } });
  }

  await sortMoneyIn();
  return tag.size;
}

/** Money in from each person: regular payments to their category, the rest to the person. */
async function sortMoneyIn(): Promise<void> {
  const rows = (await prisma.bankTransaction.findMany({
    where: { personId: { not: null }, amount: { gt: 0 } },
    select: { id: true, personId: true, postedOn: true, amount: true, categoryId: true, categorySource: true },
    orderBy: [{ postedOn: "asc" }, { id: "asc" }],
  })) as Array<{ id: string; personId: string; postedOn: Date; amount: { toString(): string }; categoryId: string | null; categorySource: string }>;
  if (!rows.length) return;
  const regulars = (await prisma.regularPayment.findMany({ select: { personId: true, amount: true, categoryId: true }, orderBy: { createdAt: "asc" } })) as Array<{
    personId: string; amount: { toString(): string }; categoryId: string;
  }>;
  const want = new Map<string, string>();
  const groups = new Map<string, typeof rows>();
  for (const r of rows) {
    const k = `${r.personId}:${iso(r.postedOn).slice(0, 7)}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  for (const group of groups.values()) {
    const taken = new Set<string>();
    for (const reg of regulars.filter((x) => x.personId === group[0].personId)) {
      const hit = group.find((r) => !taken.has(r.id) && toCents(r.amount) === toCents(reg.amount));
      if (hit) {
        taken.add(hit.id);
        want.set(hit.id, reg.categoryId);
      }
    }
    for (const r of group) if (!taken.has(r.id)) want.set(r.id, r.personId);
  }
  for (const r of rows) {
    if (r.categorySource === "person") continue;
    const categoryId = want.get(r.id)!;
    if (r.categoryId === categoryId && r.categorySource === "rule") continue;
    await prisma.bankTransaction.update({ where: { id: r.id }, data: { categoryId, categorySource: "rule" } });
  }
}
