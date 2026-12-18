"use server";

/** Cash Flow actions. Each checks its caller first. */

import { revalidatePath } from "next/cache";
import { requireUser, UnauthorizedError } from "@/server/auth";
import { NotFoundError, ValidationError } from "@/server/errors";
import { savePayment } from "@/server/cash-flow";

export type PayState = { ok: true; message?: string } | { ok: false; message: string };

async function run(work: () => Promise<unknown>, message?: string): Promise<PayState> {
  try {
    await requireUser();
    await work();
    revalidatePath("/", "layout");
    return { ok: true, message };
  } catch (error) {
    if (error instanceof ValidationError) return { ok: false, message: Object.values(error.issues).flat()[0] ?? error.message };
    if (error instanceof NotFoundError || error instanceof UnauthorizedError) return { ok: false, message: error.message };
    console.error("Payment action failed:", error);
    return { ok: false, message: "Something went wrong" };
  }
}

/**
 * Sets (or with null clears) the payment for [key]. A 0% payment or a bill also gets that month's
 * amount on the Tracker; a card statement's line reads it from the setting.
 */
export async function setPaymentAction(key: string, cents: number | null, on: string | null): Promise<PayState> {
  return run(async () => {
    const value = cents === null || on === null ? null : { cents: Math.round(Number(cents)), on: String(on) };
    await savePayment(String(key), value);
  }, cents === null ? "Cleared." : "Payment set.");
}
