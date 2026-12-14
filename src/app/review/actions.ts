"use server";

/** Review list actions. Each checks its caller first. */

import { revalidatePath } from "next/cache";
import { requireUser, UnauthorizedError } from "@/server/auth";
import { NotFoundError, ValidationError } from "@/server/errors";
import { parseCents } from "@/lib/money";
import { addRepeatAsBill, confirmMatch, dismissMatch, dismissRepeat } from "@/server/review";

export type ReviewState = { ok: true; message?: string } | { ok: false; message: string };

function failure(error: unknown): ReviewState {
  if (error instanceof ValidationError) return { ok: false, message: Object.values(error.issues).flat()[0] ?? error.message };
  if (error instanceof NotFoundError || error instanceof UnauthorizedError) return { ok: false, message: error.message };
  if (error instanceof Error && /amount/i.test(error.message)) return { ok: false, message: "Enter an amount" };
  console.error("Review action failed:", error);
  return { ok: false, message: "Something went wrong" };
}

const done = () => revalidatePath("/", "layout");

/** The confirm step: the person has seen and accepted (or changed) the amount and date. */
export async function confirmMatchAction(_prev: ReviewState, form: FormData): Promise<ReviewState> {
  try {
    const user = await requireUser();
    const raw = String(form.get("paidOn") ?? "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return { ok: false, message: "Enter the date it was paid" };
    const period = /^(\d{4})-(\d{1,2})$/.exec(String(form.get("period") ?? ""));
    if (!period) return { ok: false, message: "Choose the month it was for" };
    await confirmMatch({
      lineItemId: String(form.get("lineItemId") ?? ""),
      year: Number(period[1]),
      month: Number(period[2]),
      txnId: String(form.get("txnId") ?? ""),
      amountCents: parseCents(String(form.get("amount") ?? "")),
      paidOn: new Date(`${raw}T00:00:00Z`),
      userId: user.id,
    });
    done();
    return { ok: true, message: "Recorded." };
  } catch (error) {
    return failure(error);
  }
}

export async function dismissMatchAction(lineItemId: string, txnId: string): Promise<ReviewState> {
  try {
    await requireUser();
    await dismissMatch(String(lineItemId), String(txnId));
    done();
    return { ok: true };
  } catch (error) {
    return failure(error);
  }
}

export async function addRepeatAction(key: string): Promise<ReviewState> {
  try {
    await requireUser();
    const item = await addRepeatAsBill(String(key));
    done();
    return { ok: true, message: `Added “${item.name}” as a monthly bill.` };
  } catch (error) {
    return failure(error);
  }
}

export async function dismissRepeatAction(key: string): Promise<ReviewState> {
  try {
    await requireUser();
    await dismissRepeat(String(key));
    done();
    return { ok: true, message: "Won't ask again." };
  } catch (error) {
    return failure(error);
  }
}

export async function undoAutoAction(lineItemId: string, year: number, month: number, categoryId?: string | null): Promise<ReviewState> {
  try {
    await requireUser();
    const { undoAutoRecord } = await import("@/server/bills-auto");
    await undoAutoRecord(String(lineItemId), Number(year), Number(month), categoryId ? String(categoryId) : null);
    done();
    return { ok: true, message: categoryId ? "Changed: it's now spending in that category, not a bill payment." : "Unrecorded: it's ordinary spending again, and won't be used for this bill again." };
  } catch (error) {
    return failure(error);
  }
}

export async function dueDayAction(lineItemId: string, keep: boolean): Promise<ReviewState> {
  try {
    await requireUser();
    const { keepDueDay, undoDueDay } = await import("@/server/bills-auto");
    if (keep) await keepDueDay(String(lineItemId));
    else await undoDueDay(String(lineItemId));
    done();
    return { ok: true, message: keep ? "Kept." : "Put back. It won't move on its own again." };
  } catch (error) {
    return failure(error);
  }
}

/** Approves a payment back: puts it in the person's name, tied to the charges it adds up to. */
export async function approvePaybackAction(personId: string, txnId: string, chargeKeys: string[]): Promise<ReviewState> {
  try {
    await requireUser();
    const { linkPayback } = await import("@/server/owed");
    await linkPayback(String(personId), String(txnId), chargeKeys.map(String));
    done();
    return { ok: true };
  } catch (error) {
    return failure(error);
  }
}

/** "Not this": stops suggesting that payment for that person. */
export async function dismissPaybackAction(personId: string, txnId: string): Promise<ReviewState> {
  try {
    await requireUser();
    const { dismissMatch } = await import("@/server/owed");
    await dismissMatch(String(personId), String(txnId));
    done();
    return { ok: true };
  } catch (error) {
    return failure(error);
  }
}

/** Unties a payment from charges and takes it out of the person's name. */
export async function unlinkPaybackAction(txnId: string): Promise<ReviewState> {
  try {
    await requireUser();
    const { unlinkPayback } = await import("@/server/owed");
    await unlinkPayback(String(txnId));
    done();
    return { ok: true };
  } catch (error) {
    return failure(error);
  }
}

/** Marks ticked charges paid without a payment (cash, or settled another way). */
export async function markPaidAction(personId: string, chargeKeys: string[], note: string): Promise<ReviewState> {
  try {
    await requireUser();
    const { markPaid } = await import("@/server/owed");
    await markPaid(String(personId), chargeKeys.map(String), String(note ?? ""));
    done();
    return { ok: true };
  } catch (error) {
    return failure(error);
  }
}

/** Undo for Mark paid. */
export async function unmarkPaidAction(settleId: string): Promise<ReviewState> {
  try {
    await requireUser();
    const { unmarkPaid } = await import("@/server/owed");
    await unmarkPaid(String(settleId));
    done();
    return { ok: true };
  } catch (error) {
    return failure(error);
  }
}

/** A regular payment from a person: an amount each month and the category it's for. */
export async function addRegularPaymentAction(personId: string, amount: string, categoryId: string): Promise<ReviewState> {
  try {
    await requireUser();
    const cents = Math.round(Number(String(amount).replace(/[$,\s]/g, "")) * 100);
    const { addRegularPayment } = await import("@/server/people-accounts");
    await addRegularPayment(String(personId), cents, String(categoryId));
    done();
    return { ok: true };
  } catch (error) {
    return failure(error);
  }
}

export async function removeRegularPaymentAction(id: string): Promise<ReviewState> {
  try {
    await requireUser();
    const { removeRegularPayment } = await import("@/server/people-accounts");
    await removeRegularPayment(String(id));
    done();
    return { ok: true };
  } catch (error) {
    return failure(error);
  }
}

/** Review › Switched Company?: "switch" remembers the new company, "once" records this month only. */
export async function confirmSwitchAction(lineItemId: string, year: number, month: number, txnId: string, mode: "switch" | "once"): Promise<ReviewState> {
  try {
    const user = await requireUser();
    const { confirmSwitch } = await import("@/server/bill-switch");
    await confirmSwitch({ lineItemId: String(lineItemId), year: Number(year), month: Number(month), txnId: String(txnId), mode: mode === "once" ? "once" : "switch", userId: user.id });
    done();
    return { ok: true };
  } catch (error) {
    return failure(error);
  }
}

export async function dismissSwitchAction(lineItemId: string, txnId: string): Promise<ReviewState> {
  try {
    await requireUser();
    const { dismissSwitch } = await import("@/server/bill-switch");
    await dismissSwitch(String(lineItemId), String(txnId));
    done();
    return { ok: true };
  } catch (error) {
    return failure(error);
  }
}

/** Tracker: the bill now pays from this charge's company. */
export async function switchCompanyAction(lineItemId: string, txnId: string): Promise<ReviewState> {
  try {
    await requireUser();
    const { switchCompany } = await import("@/server/bill-switch");
    await switchCompany(String(lineItemId), String(txnId));
    done();
    return { ok: true };
  } catch (error) {
    return failure(error);
  }
}

/** Recent charges to pick a bill's new company from. */
export async function recentChargesAction(): Promise<Array<{ id: string; label: string }>> {
  await requireUser();
  const { recentCharges } = await import("@/server/bill-switch");
  return recentCharges();
}

/** Sets money aside (from a deposit when txnId is given). Amount in dollars. */
export async function createSetAsideAction(name: string, amount: string, txnId?: string): Promise<ReviewState> {
  try {
    await requireUser();
    const cents = Math.round(Number(String(amount).replace(/[$,\s]/g, "")) * 100);
    const { createSetAside } = await import("@/server/set-aside");
    await createSetAside({ name, cents, txnId });
    done();
    return { ok: true };
  } catch (error) {
    return failure(error);
  }
}

export async function closeSetAsideAction(id: string): Promise<ReviewState> {
  try {
    await requireUser();
    const { closeSetAside } = await import("@/server/set-aside");
    await closeSetAside(String(id));
    done();
    return { ok: true };
  } catch (error) {
    return failure(error);
  }
}

/** Budget changes: set a budget that has none. */
export async function setBudgetAction(groupId: string, cents: number): Promise<ReviewState> {
  try {
    await requireUser();
    const { setLimits } = await import("@/server/envelopes");
    await setLimits({ [String(groupId)]: Math.round(Number(cents)) });
    done();
    return { ok: true, message: "Budget set." };
  } catch (error) {
    return failure(error);
  }
}

/** Budget changes: hide a budget that's been over for 3 months. */
export async function snoozeOverAction(groupId: string, limitCents: number): Promise<ReviewState> {
  try {
    await requireUser();
    const { snoozeOver } = await import("@/server/budget-changes");
    await snoozeOver(String(groupId), Math.round(Number(limitCents)));
    done();
    return { ok: true, message: "Hidden for 3 months" };
  } catch (error) {
    return failure(error);
  }
}
