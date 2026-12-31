/**
 * Bank sync: connecting, pulling the feed, and keeping derived facts current
 * (merchant names, transfers, linked balances).
 *
 * The feed is read-only. Each sync asks for the last 90 days on the first run
 * and from two weeks before the last good sync after that, so pending charges
 * that settle at a different amount are corrected.
 */

import { prisma } from "@/lib/prisma";
import { toCents, toDecimalString } from "@/lib/money";
import { cleanMerchant } from "@/lib/merchant";
import { matchDuplicates } from "@/lib/bank-match";
import { isBalanceTransfer, isVerificationNoise, pairTransfers } from "@/lib/transfers";
import { BankFeedError, type FeedDocument } from "@/lib/simplefin";
import { MissingKeyError, configuredKey, open, seal } from "@/lib/secret-box";
import { ConflictError, NotFoundError } from "../errors";
import { claimSetupToken, fetchAccounts } from "./simplefin-client";
import { DAILY_LIMIT, MANUAL_GAP_MS, localParts, requestsToday } from "@/lib/bank-schedule";

const REQUESTS_KEY = "bankSyncRequests";

/** Counts a request toward today's cap; false when today's are used up. */
async function takeRequest(now: Date): Promise<boolean> {
  const row = (await prisma.setting.findUnique({ where: { key: REQUESTS_KEY } })) as { value: unknown } | null;
  const used = requestsToday(row?.value ?? null, now);
  if (used >= DAILY_LIMIT) return false;
  const value = { day: localParts(now).day, count: used + 1 };
  await prisma.setting.upsert({ where: { key: REQUESTS_KEY }, create: { key: REQUESTS_KEY, value }, update: { value } });
  return true;
}

/**
 * "Sync now" from a phone: runs unless the last attempt was only minutes ago,
 * in which case the feed has nothing new yet and the request is saved.
 */
export async function syncBankIfStale(): Promise<{ ran: boolean; result: SyncResult | null }> {
  const connection = await getConnection();
  if (!connection) throw new NotFoundError("Bank connection");
  if (connection.lastSyncAt && Date.now() - connection.lastSyncAt.getTime() < MANUAL_GAP_MS) return { ran: false, result: null };
  return { ran: true, result: await syncBank() };
}

const DAY = 86_400_000;
// Bridges cap a request at 90 days; asking for 89 avoids a "capped" warning on every first sync.
const FIRST_SYNC_DAYS = 89;
const OVERLAP_DAYS = 14;
const LOCK_MINUTES = 15;

export interface SyncResult {
  accounts: number;
  added: number;
  updated: number;
  removed: number;
  transfers: number;
  messages: string[];
}

const iso = (d: Date) => d.toISOString().slice(0, 10);
const dateOnly = (s: string) => new Date(`${s}T00:00:00Z`);

function localYearMonth(now = new Date()): { year: number; month: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: process.env.TZ || "UTC",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(now);
  return {
    year: Number(parts.find((p) => p.type === "year")?.value),
    month: Number(parts.find((p) => p.type === "month")?.value),
  };
}

function requireKey(): string {
  const key = configuredKey();
  if (!key) throw new MissingKeyError();
  return key;
}

export async function getConnection() {
  return prisma.bankConnection.findUnique({ where: { id: "default" } });
}

export async function connectBank(setupToken: string): Promise<SyncResult | null> {
  const key = requireKey();
  if (await getConnection()) throw new ConflictError("Bank sync is already connected. Disconnect it first.");
  const { accessUrl, host } = await claimSetupToken(setupToken);
  await prisma.bankConnection.create({ data: { id: "default", accessUrlEnc: seal(accessUrl, key), host } });
  try {
    return await syncBank();
  } catch {
    // Connected; the first sync's problem is recorded on the connection and shown.
    return null;
  }
}

/** Forgets the access URL. Accounts and transactions stay until deleted. */
export async function disconnectBank(): Promise<void> {
  await prisma.bankConnection.deleteMany({});
}

export async function deleteAllBankData(): Promise<void> {
  await prisma.$transaction([
    prisma.bankTransaction.deleteMany({}),
    prisma.bankImport.deleteMany({}),
    prisma.bankAccount.deleteMany({}),
    prisma.bankConnection.deleteMany({}),
  ]);
}

export async function syncBank(): Promise<SyncResult> {
  const key = requireKey();
  const connection = await getConnection();
  if (!connection) throw new NotFoundError("Bank connection");

  let accessUrl: string;
  try {
    accessUrl = open(connection.accessUrlEnc, key);
  } catch {
    const message = "BANK_SYNC_KEY has changed since connecting. Disconnect and connect again with a new setup token.";
    await prisma.bankConnection.update({ where: { id: "default" }, data: { lastError: message, lastSyncAt: new Date() } });
    throw new BankFeedError(message);
  }

  const now = new Date();
  const locked = await prisma.bankConnection.updateMany({
    where: {
      id: "default",
      OR: [{ syncStartedAt: null }, { syncStartedAt: { lt: new Date(now.getTime() - LOCK_MINUTES * 60_000) } }],
    },
    data: { syncStartedAt: now },
  });
  if (locked.count === 0) throw new ConflictError("A sync is already running");
  if (!(await takeRequest(now))) {
    await prisma.bankConnection.update({ where: { id: "default" }, data: { syncStartedAt: null } });
    throw new ConflictError(`The bank feed allows about 24 requests a day and today's ${DAILY_LIMIT} are used. The next sync runs tomorrow.`);
  }

  try {
    const earliest = new Date(now.getTime() - FIRST_SYNC_DAYS * DAY);
    const start = connection.lastSuccessAt
      ? new Date(Math.max(connection.lastSuccessAt.getTime() - OVERLAP_DAYS * DAY, earliest.getTime()))
      : earliest;
    const doc = await fetchAccounts(accessUrl, { startDate: start, pending: true });
    const result = await applyFeed(doc, start, now);
    const { applyTypeGuesses, autoLinkBills } = await import("./accounts");
    await applyTypeGuesses();
    await autoLinkBills();
    const { syncLedgerAccounts } = await import("./ledger");
    await syncLedgerAccounts();
    await pushLinkedBalances();
    result.transfers = await refreshTransfers(new Date(start.getTime() - 7 * DAY));
    const { applyCategories } = await import("../categorize");
    await applyCategories();
    // Bills catching up on their own is a bonus; it never fails the sync.
    const { runBillAutomation } = await import("../bills-auto");
    await runBillAutomation().catch((error) => console.error("Bill automation:", error instanceof Error ? error.message : error));
    await prisma.bankConnection.update({
      where: { id: "default" },
      data: { lastSyncAt: now, lastSuccessAt: now, lastError: null, messages: doc.messages, syncStartedAt: null },
    });
    return result;
  } catch (error) {
    const message = error instanceof BankFeedError ? error.message : "The sync failed. Details are in the server log.";
    if (!(error instanceof BankFeedError)) console.error("Bank sync failed:", error);
    await prisma.bankConnection.update({
      where: { id: "default" },
      data: { lastSyncAt: now, lastError: message, syncStartedAt: null },
    });
    throw error instanceof BankFeedError ? error : new BankFeedError(message);
  }
}

type Existing = {
  id: string;
  externalId: string | null;
  postedOn: Date;
  amount: { toString(): string };
  description: string;
  payee: string | null;
  memo: string | null;
  pending: boolean;
  merchant: string;
};

async function applyFeed(doc: FeedDocument, start: Date, now: Date): Promise<SyncResult> {
  const result: SyncResult = { accounts: doc.accounts.length, added: 0, updated: 0, removed: 0, transfers: 0, messages: doc.messages };

  for (const feed of doc.accounts) {
    const account = await prisma.bankAccount.upsert({
      where: { externalId: feed.externalId },
      create: {
        externalId: feed.externalId,
        institution: feed.institution,
        name: feed.name,
        currency: feed.currency,
        balance: feed.balance,
        availableBalance: feed.availableBalance,
        balanceDate: feed.balanceDate,
        lastSeenAt: now,
      },
      update: {
        institution: feed.institution,
        name: feed.name,
        currency: feed.currency,
        balance: feed.balance,
        availableBalance: feed.availableBalance,
        balanceDate: feed.balanceDate,
        lastSeenAt: now,
      },
    });

    const windowStart = new Date(start.getTime() - 7 * DAY);
    const existing = (await prisma.bankTransaction.findMany({
      where: { accountId: account.id, postedOn: { gte: dateOnly(iso(windowStart)) } },
      select: { id: true, externalId: true, postedOn: true, amount: true, description: true, payee: true, memo: true, pending: true, merchant: true },
    })) as Existing[];
    const byExternal = new Map(existing.filter((e) => e.externalId).map((e) => [e.externalId as string, e]));
    const csvRows = existing.filter((e) => !e.externalId);

    const fresh = feed.transactions.filter((t) => !byExternal.has(t.externalId));
    const merges = matchDuplicates(
      csvRows.map((e) => ({ postedOn: iso(e.postedOn), amountCents: toCents(e.amount), merchant: e.merchant })),
      fresh.map((t) => ({ postedOn: t.postedOn, amountCents: toCents(t.amount), merchant: cleanMerchant(t.description, t.payee) })),
    );

    const seen = new Set(feed.transactions.map((t) => t.externalId));
    for (const t of feed.transactions) {
      const merchant = cleanMerchant(t.description, t.payee);
      const data = {
        postedOn: dateOnly(t.postedOn),
        amount: t.amount,
        description: t.description,
        payee: t.payee,
        memo: t.memo,
        pending: t.pending,
        merchant,
      };
      const known = byExternal.get(t.externalId);
      if (known) {
        const changed =
          iso(known.postedOn) !== t.postedOn || toCents(known.amount) !== toCents(t.amount) ||
          known.description !== t.description || known.pending !== t.pending || known.merchant !== merchant ||
          known.payee !== t.payee || known.memo !== t.memo;
        if (changed) {
          await prisma.bankTransaction.update({ where: { id: known.id }, data });
          result.updated += 1;
        }
        continue;
      }
      const mergeIndex = merges[fresh.indexOf(t)];
      if (mergeIndex !== undefined && mergeIndex !== -1) {
        // The CSV copy becomes the feed's copy; the CSV's date is kept, since it is when the money moved.
        const row = csvRows[mergeIndex];
        await prisma.bankTransaction.update({
          where: { id: row.id },
          data: { externalId: t.externalId, payee: t.payee, memo: t.memo, pending: t.pending },
        });
        result.updated += 1;
        continue;
      }
      await prisma.bankTransaction.create({ data: { ...data, accountId: account.id, externalId: t.externalId, source: "sync" } });
      result.added += 1;
    }

    // A pending charge that vanished from the feed was replaced by its posted copy or dropped.
    const vanished = existing.filter((e) => e.externalId && e.pending && !seen.has(e.externalId) && e.postedOn >= start);
    if (vanished.length) {
      await prisma.bankTransaction.deleteMany({ where: { id: { in: vanished.map((e) => e.id) } } });
      result.removed += vanished.length;
    }
  }
  return result;
}

/** Linked bank accounts write this month's balance into Budget's balance for that account. */
export async function pushLinkedBalances(): Promise<void> {
  const linked = await prisma.bankAccount.findMany({
    where: { linkedAccountId: { not: null }, balance: { not: null }, hidden: false },
    select: { linkedAccountId: true, balance: true },
  });
  const { year, month } = localYearMonth();
  for (const row of linked) {
    const amount = toDecimalString(toCents(row.balance as { toString(): string }));
    await prisma.balanceSnapshot.upsert({
      where: { accountId_year_month: { accountId: row.linkedAccountId as string, year, month } },
      create: { accountId: row.linkedAccountId as string, year, month, amount },
      update: { amount, asOf: new Date() },
    });
  }
}

/**
 * Puts back a transfer pair whose one side an earlier refresh cut loose: the other side still
 * names it, and it hasn't been tied to anything since (no category, bill or person). Earlier
 * versions reset a payment whose card credit posted the day before the refresh window.
 */
async function repairHalfTransfers(sinceDay: Date): Promise<number> {
  const halves = (await prisma.bankTransaction.findMany({
    where: { kind: "TRANSFER", transferOfId: { not: null }, postedOn: { gte: new Date(sinceDay.getTime() - 120 * DAY) } },
    select: { id: true, transferOfId: true },
  })) as Array<{ id: string; transferOfId: string }>;
  if (!halves.length) return 0;
  const loose = (await prisma.bankTransaction.findMany({
    where: { id: { in: halves.map((h) => h.transferOfId) }, kind: "NORMAL", transferOfId: null, categoryId: null, personId: null, actual: null, splits: { none: {} }, account: { hidden: false } },
    select: { id: true },
  })) as Array<{ id: string }>;
  const looseIds = new Set(loose.map((l) => l.id));
  let fixed = 0;
  for (const h of halves) {
    if (!looseIds.has(h.transferOfId)) continue;
    looseIds.delete(h.transferOfId);
    await prisma.bankTransaction.update({ where: { id: h.transferOfId }, data: { kind: "TRANSFER", transferOfId: h.id } });
    fixed += 1;
  }
  return fixed;
}

/**
 * Re-derives transfers and verification noise from `since` on. Pairs touching
 * a hidden account are undone first.
 */
export async function refreshTransfers(since: Date): Promise<number> {
  const sinceDay = dateOnly(iso(since));
  // Every account that isn't hidden takes part: a card payment pairs with the card, a loan payment with the loan.
  const included = { hidden: false };

  await prisma.bankTransaction.updateMany({
    where: { kind: "TRANSFER", postedOn: { gte: sinceDay }, NOT: { account: included } },
    data: { kind: "NORMAL", transferOfId: null },
  });
  // Partners of rows just reset. A partner posted before `since` (a card credited the day before
  // the payment left checking) still counts: it's looked up by id, not by date.
  const orphans = (await prisma.bankTransaction.findMany({
    where: { kind: "TRANSFER", postedOn: { gte: sinceDay } },
    select: { id: true, transferOfId: true },
  })) as Array<{ id: string; transferOfId: string | null }>;
  const partnerIds = orphans.map((o) => o.transferOfId).filter((id): id is string => !!id);
  const partners = (await prisma.bankTransaction.findMany({
    where: { id: { in: partnerIds }, kind: "TRANSFER" },
    select: { id: true, transferOfId: true },
  })) as Array<{ id: string; transferOfId: string | null }>;
  const pointsBack = new Map(partners.map((p) => [p.id, p.transferOfId]));
  const lonely = orphans.filter((o) => !o.transferOfId || pointsBack.get(o.transferOfId) !== o.id).map((o) => o.id);
  if (lonely.length) {
    await prisma.bankTransaction.updateMany({ where: { id: { in: lonely } }, data: { kind: "NORMAL", transferOfId: null } });
  }
  await repairHalfTransfers(sinceDay);

  const rows = (await prisma.bankTransaction.findMany({
    where: { postedOn: { gte: sinceDay }, kind: "NORMAL", pending: false, account: included },
    select: { id: true, accountId: true, postedOn: true, amount: true, description: true },
  })) as Array<{ id: string; accountId: string; postedOn: Date; amount: { toString(): string }; description: string }>;
  const candidates = rows.map((r) => ({
    id: r.id,
    accountId: r.accountId,
    postedOn: iso(r.postedOn),
    amountCents: toCents(r.amount),
    description: r.description,
  }));

  const noise = candidates.filter(isVerificationNoise).map((c) => c.id);
  if (noise.length) await prisma.bankTransaction.updateMany({ where: { id: { in: noise } }, data: { kind: "IGNORED" } });

  const noiseSet = new Set(noise);
  const pairs = pairTransfers(candidates.filter((c) => !noiseSet.has(c.id)));
  for (const [out, inn] of pairs) {
    await prisma.$transaction([
      prisma.bankTransaction.update({ where: { id: out }, data: { kind: "TRANSFER", transferOfId: inn } }),
      prisma.bankTransaction.update({ where: { id: inn }, data: { kind: "TRANSFER", transferOfId: out } }),
    ]);
  }
  // A balance transfer whose other side isn't in the feed is still not spending.
  const paired = new Set(pairs.flat());
  const balanceMoves = candidates.filter((c) => !paired.has(c.id) && !noiseSet.has(c.id) && isBalanceTransfer(c.description)).map((c) => c.id);
  if (balanceMoves.length) await prisma.bankTransaction.updateMany({ where: { id: { in: balanceMoves } }, data: { kind: "TRANSFER", transferOfId: null } });
  return pairs.length;
}
