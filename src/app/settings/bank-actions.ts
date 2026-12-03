"use server";

/** Settings → Bank sync. Every export is an action and checks the caller first. */

import { revalidatePath } from "next/cache";
import { requireUser, UnauthorizedError } from "@/server/auth";
import { ConflictError, NotFoundError, ValidationError } from "@/server/errors";
import { BankFeedError } from "@/lib/simplefin";
import { MissingKeyError } from "@/lib/secret-box";
import { createLimiter } from "@/lib/auth/rate-limit";
import { connectBank, deleteAllBankData, disconnectBank, syncBank } from "@/server/bank/sync";
import { setBankAccountHidden, setBankAccountType, setBillsSource } from "@/server/bank/accounts";
import { importCombinedCsv, importCsv, previewCombinedCsv, previewCsv, revertCsvImport, type CombinedPart, type CsvPreview } from "@/server/bank/csv-import";

export type BankActionState = { ok: true; message?: string } | { ok: false; message: string };
export type BankResult<T> = { ok: true; data: T } | { ok: false; message: string };

// Bridges allow a couple of dozen requests a day; manual syncs get a share of that.
const manualSyncs = createLimiter({ limit: 6, windowMs: 24 * 60 * 60_000 });
const connects = createLimiter({ limit: 5, windowMs: 60 * 60_000 });

function failure(error: unknown): { ok: false; message: string } {
  if (error instanceof BankFeedError || error instanceof MissingKeyError) return { ok: false, message: error.message };
  if (error instanceof ValidationError) {
    const issues = Object.values(error.issues).flat();
    return { ok: false, message: issues.length ? issues.join(". ") : error.message };
  }
  if (error instanceof ConflictError || error instanceof NotFoundError) return { ok: false, message: error.message };
  if (error instanceof UnauthorizedError) return { ok: false, message: "Your session ended. Sign in again." };
  console.error("Bank action failed:", error);
  return { ok: false, message: "Something went wrong" };
}

const done = () => revalidatePath("/settings/bank");

export async function connectBankAction(_prev: BankActionState, form: FormData): Promise<BankActionState> {
  try {
    const user = await requireUser();
    if (!connects.hit(user.id)) return { ok: false, message: "Too many tries. Wait a bit and use a fresh setup token." };
    const token = form.get("token");
    if (typeof token !== "string" || !token.trim()) return { ok: false, message: "Paste the setup token" };
    const result = await connectBank(token);
    done();
    return result
      ? { ok: true, message: `Connected. ${result.accounts} accounts and ${result.added} transactions came in.` }
      : { ok: true, message: "Connected, but the first sync had a problem. See the status below." };
  } catch (error) {
    return failure(error);
  }
}

export async function syncBankAction(): Promise<BankActionState> {
  try {
    await requireUser();
    if (!manualSyncs.hit("bank")) {
      return { ok: false, message: "Manual syncs are limited to 6 a day, to stay inside the bridge's limits. The scheduled sync still runs." };
    }
    const result = await syncBank();
    done();
    return { ok: true, message: `Synced ${result.accounts} accounts: ${result.added} new, ${result.updated} updated, ${result.transfers} transfers matched.` };
  } catch (error) {
    done();
    return failure(error);
  }
}

export async function disconnectBankAction(): Promise<BankActionState> {
  try {
    await requireUser();
    await disconnectBank();
    done();
    return { ok: true, message: "Disconnected. Accounts and transactions are kept until you delete them." };
  } catch (error) {
    return failure(error);
  }
}

export async function deleteBankDataAction(): Promise<BankActionState> {
  try {
    await requireUser();
    await deleteAllBankData();
    done();
    return { ok: true, message: "All bank data deleted." };
  } catch (error) {
    return failure(error);
  }
}

export async function setAccountTypeAction(id: string, type: string): Promise<BankActionState> {
  try {
    await requireUser();
    await setBankAccountType(String(id), String(type));
    revalidatePath("/settings/accounts");
    return { ok: true };
  } catch (error) {
    return failure(error);
  }
}

export async function setAccountHiddenAction(id: string, hidden: boolean): Promise<BankActionState> {
  try {
    await requireUser();
    await setBankAccountHidden(String(id), Boolean(hidden));
    revalidatePath("/settings/accounts");
    return { ok: true };
  } catch (error) {
    return failure(error);
  }
}

/** Folds a bank-feed account that came back under a new id into its older copy. */
export async function mergeBankAccountAction(fromId: string, intoId: string): Promise<BankActionState> {
  try {
    await requireUser();
    const { mergeBankAccounts } = await import("@/server/bank/merge");
    const r = await mergeBankAccounts(String(fromId), String(intoId));
    revalidatePath("/", "layout");
    return { ok: true, message: `Merged: ${r.matched} matched, ${r.moved} moved.` };
  } catch (error) {
    return failure(error);
  }
}

/** Whose an account is: "mine", "hidden", or a person's category id. */
export async function setAccountOwnerAction(id: string, owner: string): Promise<BankActionState> {
  try {
    await requireUser();
    const { setAccountOwner } = await import("@/server/people-accounts");
    const o = String(owner);
    await setAccountOwner(String(id), o === "mine" || o === "hidden" ? { mode: o } : { mode: "person", personId: o });
    revalidatePath("/", "layout");
    return { ok: true, message: "Saved." };
  } catch (error) {
    return failure(error);
  }
}

export async function setBillsSourceAction(bankAccountId: string): Promise<BankActionState> {
  try {
    await requireUser();
    await setBillsSource(bankAccountId ? String(bankAccountId) : null);
    revalidatePath("/", "layout");
    return { ok: true, message: bankAccountId ? "The bills balance now comes from the bank every morning." : "You'll type the bills balance by hand." };
  } catch (error) {
    return failure(error);
  }
}

export async function previewCsvAction(accountId: string, text: string, flipSigns: boolean): Promise<BankResult<CsvPreview>> {
  try {
    await requireUser();
    return { ok: true, data: await previewCsv(String(accountId), String(text), Boolean(flipSigns)) };
  } catch (error) {
    return failure(error);
  }
}

export async function importCsvAction(
  accountId: string,
  text: string,
  flipSigns: boolean,
  fileName: string,
): Promise<BankResult<{ added: number; skipped: number }>> {
  try {
    await requireUser();
    const result = await importCsv(String(accountId), String(text), Boolean(flipSigns), String(fileName ?? ""));
    done();
    return { ok: true, data: { added: result.added, skipped: result.skipped } };
  } catch (error) {
    return failure(error);
  }
}

export async function revertCsvAction(importId: string): Promise<BankActionState> {
  try {
    await requireUser();
    const { removed } = await revertCsvImport(String(importId));
    done();
    return { ok: true, message: `Removed ${removed} transactions.` };
  } catch (error) {
    return failure(error);
  }
}

/** Connects a bills account to a bank feed account, or disconnects it. */
export async function connectAccountAction(accountId: string, bankAccountId: string): Promise<BankActionState> {
  try {
    await requireUser();
    const { connectAccount } = await import("@/server/bank/ledger");
    await connectAccount(String(accountId), bankAccountId ? String(bankAccountId) : null);
    revalidatePath("/", "layout");
    return { ok: true, message: bankAccountId ? "Connected. Its balance now comes from the bank." : "Disconnected." };
  } catch (error) {
    return failure(error);
  }
}

export async function previewCombinedAction(text: string): Promise<BankResult<CombinedPart[]>> {
  try {
    await requireUser();
    return { ok: true, data: await previewCombinedCsv(String(text)) };
  } catch (error) {
    return failure(error);
  }
}

export async function importCombinedAction(text: string, fileName: string): Promise<BankResult<{ added: number; skipped: number; accounts: number; unmatched: string[]; categorized: number }>> {
  try {
    await requireUser();
    const result = await importCombinedCsv(String(text), String(fileName ?? ""));
    done();
    return { ok: true, data: result };
  } catch (error) {
    return failure(error);
  }
}

/** A card's statement closing day, payment due day and 0% end date. */
export async function setCardTermsAction(id: string, closeDay: string, dueDay: string, promoEndsOn: string, color?: string, nickname?: string): Promise<BankActionState> {
  try {
    await requireUser();
    const { setCardTerms } = await import("@/server/card-payments");
    const num = (v: string) => (String(v ?? "").trim() ? Number(v) : null);
    await setCardTerms(String(id), {
      closeDay: num(closeDay),
      dueDay: num(dueDay),
      promoEndsOn: String(promoEndsOn ?? "").trim() || null,
      ...(color === undefined ? {} : { color: String(color) || null }),
      ...(nickname === undefined ? {} : { nickname: String(nickname) }),
    });
    revalidatePath("/", "layout");
    return { ok: true, message: "Saved." };
  } catch (error) {
    return failure(error);
  }
}

// ---------------------------------------------------------------- Amazon orders

export async function previewAmazonAction(text: string): Promise<BankResult<import("@/server/amazon-import").AmazonPreview>> {
  try {
    await requireUser();
    const { previewAmazon } = await import("@/server/amazon-import");
    return { ok: true, data: await previewAmazon(String(text)) };
  } catch (error) {
    return failure(error);
  }
}

export async function importAmazonAction(text: string): Promise<BankActionState> {
  try {
    await requireUser();
    const { importAmazon } = await import("@/server/amazon-import");
    const r = await importAmazon(String(text));
    revalidatePath("/", "layout");
    return { ok: true, message: `Split ${r.charges} Amazon charges by what was in each order.` };
  } catch (error) {
    return failure(error);
  }
}

export async function removeAmazonAction(): Promise<BankActionState> {
  try {
    await requireUser();
    const { removeAmazonSplits } = await import("@/server/amazon-import");
    const n = await removeAmazonSplits();
    revalidatePath("/", "layout");
    return { ok: true, message: n ? "Removed. Amazon charges count in their own category again." : "Nothing to remove." };
  } catch (error) {
    return failure(error);
  }
}

const rawChecks = createLimiter({ limit: 6, windowMs: 24 * 60 * 60_000 });

/** One account's last 30 days as the bank feed sends them (a live request). */
export async function rawFeedAction(bankAccountId: string): Promise<BankResult<import("@/server/bank/raw-feed").RawFeedSample>> {
  try {
    const user = await requireUser();
    if (!rawChecks.hit(`raw:${user.id}`)) return { ok: false, message: "That's enough feed checks for today; the bank feed limits requests." };
    const { rawFeedSample } = await import("@/server/bank/raw-feed");
    return { ok: true, data: await rawFeedSample(String(bankAccountId)) };
  } catch (error) {
    return failure(error);
  }
}

// ---------------------------------------------------------------- one account, one Save

export interface AccountEdit {
  nickname: string;
  type: string;
  closeDay: string;
  dueDay: string;
  promoEndsOn: string;
  color: string;
  /** Checking or savings only: this account holds the bills money. */
  billsSource: boolean;
  /** Cards only: plan it by statement cycle on the Payments page. */
  cyclePlan?: boolean;
}

/** Everything in the Accounts editor saved together: name, type, card details, and the bills money. */
export async function saveAccountAction(id: string, edit: AccountEdit): Promise<BankActionState> {
  try {
    await requireUser();
    const { prisma } = await import("@/lib/prisma");
    const { setCardTerms } = await import("@/server/card-payments");
    const accountId = String(id);
    const before = (await prisma.bankAccount.findUnique({ where: { id: accountId }, select: { type: true, linkedAccountId: true } })) as { type: string; linkedAccountId: string | null } | null;
    if (!before) return { ok: false, message: "That account is gone." };
    const type = String(edit.type);
    if (type !== before.type) await setBankAccountType(accountId, type);
    const num = (v: string) => (String(v ?? "").trim() ? Number(v) : null);
    if (type === "CREDIT_CARD") {
      await setCardTerms(accountId, {
        closeDay: num(edit.closeDay),
        dueDay: num(edit.dueDay),
        promoEndsOn: String(edit.promoEndsOn ?? "").trim() || null,
        color: String(edit.color ?? "") || null,
        nickname: String(edit.nickname ?? ""),
      });
      if (edit.cyclePlan !== undefined) {
        const { setCyclePlan } = await import("@/server/cycle-cards");
        await setCyclePlan(accountId, Boolean(edit.cyclePlan));
      }
    } else {
      await prisma.bankAccount.update({ where: { id: accountId }, data: { nickname: String(edit.nickname ?? "").trim().slice(0, 60) || null } });
    }
    if (type === "CHECKING" || type === "SAVINGS") {
      const { getSettings } = await import("@/server/settings");
      const { billsAccountId } = await getSettings();
      const isSource = !!billsAccountId && before.linkedAccountId === billsAccountId;
      if (edit.billsSource && !isSource) await setBillsSource(accountId);
      if (!edit.billsSource && isSource) await setBillsSource(null);
    }
    revalidatePath("/", "layout");
    return { ok: true, message: "Saved." };
  } catch (error) {
    return failure(error);
  }
}

// ---------------------------------------------------------------- Cards used by others

export async function addCardHolderAction(name: string, last4: string, accountId: string): Promise<BankActionState> {
  try {
    await requireUser();
    const { addCardHolder } = await import("@/server/card-holders");
    const h = await addCardHolder({ name, last4, accountId });
    revalidatePath("/", "layout");
    return { ok: true, message: `Added. ${h.name}'s charges go to the "${h.name}" category, kept out of your spending.` };
  } catch (error) {
    return failure(error);
  }
}

export async function removeCardHolderAction(id: string): Promise<BankActionState> {
  try {
    await requireUser();
    const { removeCardHolder } = await import("@/server/card-holders");
    await removeCardHolder(String(id));
    revalidatePath("/", "layout");
    return { ok: true, message: "Removed. Charges already moved stay where they are." };
  } catch (error) {
    return failure(error);
  }
}

export async function applyCardFileAction(text: string): Promise<BankActionState> {
  try {
    await requireUser();
    const { applyCardFile } = await import("@/server/card-holders");
    const r = await applyCardFile(String(text));
    revalidatePath("/", "layout");
    const parts = r.moved.map((m) => `${m.count} to ${m.name} ($${(m.cents / 100).toFixed(2)})`);
    return { ok: true, message: `${parts.length ? `Moved ${parts.join(", ")}.` : "No charges from their cards in this file."}${r.notFound ? ` ${r.notFound} not in the bank feed yet; load the next file to catch them.` : ""}` };
  } catch (error) {
    return failure(error);
  }
}
