"use client";

import { useState, useTransition } from "react";
import type { SwitchSuggestion } from "@/server/bill-switch";
import { confirmSwitchAction, dismissSwitchAction } from "./actions";
import { changeUsualAmountAction } from "@/app/line-items/actions";

const money = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const short = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const monthName = (y: number, m: number) => new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString("en-US", { month: "long", timeZone: "UTC" });

/** Review › Switched Company?: a bill's usual company didn't charge, and a new one might have. */
export function SwitchCard({ item }: { item: SwitchSuggestion }) {
  const [busy, start] = useTransition();
  const [step, setStep] = useState<"ask" | "amount" | "done">("ask");
  const [note, setNote] = useState<string | null>(null);
  const differs = Math.abs(item.cents - item.budgetedCents) > 100;
  const run = (fn: () => Promise<{ ok: boolean; message?: string }>, next: "amount" | "done") =>
    start(async () => {
      setNote(null);
      const r = await fn();
      if (!r.ok) setNote(r.message ?? "Something went wrong");
      else setStep(next);
    });
  if (step === "done") return null;
  const from = `${item.year}-${String(item.month).padStart(2, "0")}`;
  return (
    <li className="rounded-xl border border-line p-3 text-sm">
      <p className="font-semibold">
        {item.billName}: no {item.usualMerchant ?? "usual"} payment {item.month === new Date().getMonth() + 1 ? "this month" : `for ${monthName(item.year, item.month)}`}
      </p>
      <p className="tnum text-xs text-muted">
        Due {short(item.dueOn)} · usually {money(item.budgetedCents)}
      </p>
      <div className="tnum my-2 flex justify-between gap-3 rounded-lg border border-line bg-neutral-soft/40 px-3 py-2">
        <span className="truncate">
          <b>{item.merchant}</b> · {item.account} · {short(item.postedOn)}
        </span>
        <b>{money(item.cents)}</b>
      </div>
      {step === "ask" ? (
        <div className="flex flex-wrap gap-2">
          <button type="button" disabled={busy} onClick={() => run(() => confirmSwitchAction(item.lineItemId, item.year, item.month, item.txnId, "switch"), differs ? "amount" : "done")} className="rounded-md bg-accent px-3 py-1.5 text-xs font-semibold text-on-accent">
            Yes, switched
          </button>
          <button type="button" disabled={busy} onClick={() => run(() => confirmSwitchAction(item.lineItemId, item.year, item.month, item.txnId, "once"), "done")} className="rounded-md border border-line px-3 py-1.5 text-xs font-semibold">
            This month only
          </button>
          <button type="button" disabled={busy} onClick={() => run(() => dismissSwitchAction(item.lineItemId, item.txnId), "done")} className="rounded-md border border-line px-3 py-1.5 text-xs font-semibold">
            Not this
          </button>
        </div>
      ) : (
        <div className="tnum flex flex-wrap items-center gap-2 border-t border-dashed border-line pt-2">
          <span>
            New usual amount: <b>{money(item.cents)}</b> from {monthName(item.year, item.month)}
          </span>
          <button type="button" disabled={busy} onClick={() => run(async () => { const r = await changeUsualAmountAction(item.lineItemId, item.cents, from, false, false); return { ok: r.ok, message: "message" in r ? String(r.message ?? "") : undefined }; }, "done")} className="rounded-md bg-accent px-2.5 py-1 text-xs font-semibold text-on-accent">
            Use it
          </button>
          <button type="button" disabled={busy} onClick={() => setStep("done")} className="rounded-md border border-line px-2.5 py-1 text-xs font-semibold">
            Keep {money(item.budgetedCents)}
          </button>
        </div>
      )}
      {note ? <p className="mt-1 text-xs text-warn">{note}</p> : null}
    </li>
  );
}
