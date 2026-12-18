/**
 * Cash Flow's list, shared by the web page (src/app/cash-flow/flow.tsx) and the phone's
 * /api/v1/cash-flow: each card's payment to plan ("slots"), then every event in date order with
 * the checking balance after it and the lowest point before each paycheck.
 */

import type { CashEvent, PaymentChoice, PaymentsView } from "@/server/payments";
import type { PlannedPayment } from "@/server/planned-payments";

export const exact = (cents: number) => `${cents < 0 ? "-" : ""}$${(Math.abs(cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const short = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
export const toCents = (s: string) => {
  const n = Number(s.replace(/[$,\s]/g, ""));
  return s.trim() !== "" && Number.isFinite(n) ? Math.round(n * 100) : null;
};

export type Row = CashEvent & { balance: number; low?: boolean; editable?: string; uncounted?: boolean };

/** One card's payment to plan: its statement until that's paid, then what's building for the next one. */
export type Slot = {
  key: string;
  kind: "card" | "debt";
  name: string;
  dueOn: string;
  /** What the box starts at. */
  cents: number;
  /** The day it starts at. */
  on: string;
  /** The line under the name. */
  info: string;
  /** "Full" (or "Planned") puts this back in the box. */
  fullCents: number;
  /** The statement before was paid: when it was due. */
  paidDue: string | null;
  /** Saved for it already. A saved amount is the whole payment, so it includes [paidCents]. */
  saved: PlannedPayment | null;
  /** Paid toward it already. */
  paidCents: number;
};

export function slotsFor(v: PaymentsView): Slot[] {
  const left = (c: PaymentChoice) => Math.max(0, c.fullCents - c.paidCents);
  const paidText = (c: PaymentChoice) =>
    (c.paymentsCents > 0 ? ` · paid ${exact(c.paymentsCents)}` : "") + (c.paidCents > c.paymentsCents ? ` · returns ${exact(c.paidCents - c.paymentsCents)}` : "");
  const out: Slot[] = [];
  for (const c of v.choices) {
    if (c.kind === "card" && (c.cycle === "closed" || (c.cycle === "open" && !v.choices.some((o) => o.group === c.group && o.cycle === "closed")))) {
      const open = c.cycle === "open" ? c : v.choices.find((o) => o.group === c.group && o.cycle === "open");
      if (c.cycle === "closed" && (left(c) > 0 || !open)) {
        out.push({ key: c.key, kind: "card", name: c.name, dueOn: c.dueOn, cents: c.set ? Math.max(0, c.set.cents - c.paidCents) : left(c), on: c.set?.on ?? v.today, info: `Statement ${exact(c.fullCents)} · due ${short(c.dueOn)}${paidText(c)}`, fullCents: left(c), paidDue: null, saved: c.set, paidCents: c.paidCents });
      } else {
        // Paid: what's on the card now is what the next statement holds so far.
        if (!open) continue;
        const soFar = Math.max(0, open.balanceCents ?? 0);
        out.push({
          key: open.key,
          kind: "card",
          name: c.name,
          dueOn: open.dueOn,
          cents: open.set?.cents ?? soFar,
          on: open.set?.on ?? open.dueOn,
          info: `So far ${exact(soFar)}${open.statement ? ` · closes ${short(open.statement.to)}` : ""} · due ${short(open.dueOn)}`,
          fullCents: soFar,
          paidDue: c.cycle === "closed" ? c.dueOn : null,
          saved: open.set,
          paidCents: 0,
        });
      }
    } else if (c.kind === "debt") {
      if (left(c) > 0) {
        out.push({ key: c.key, kind: "debt", name: c.name, dueOn: c.dueOn, cents: c.set ? Math.max(0, c.set.cents - c.paidCents) : left(c), on: c.set?.on ?? (c.dueOn < v.today ? v.today : c.dueOn), info: `0% payment ${exact(c.fullCents)} · due ${short(c.dueOn)}${paidText(c)}`, fullCents: left(c), paidDue: null, saved: c.set, paidCents: c.paidCents });
      } else {
        // Paid this month: next month's payment.
        const next = v.events.find((e) => e.kind === "debt" && e.key && e.key !== c.key && e.name === c.name && e.date > c.dueOn);
        const due = next?.key?.slice(-10);
        if (next?.key && due)
          out.push({ key: next.key, kind: "debt", name: c.name, dueOn: due, cents: -next.cents, on: next.date, info: `0% payment ${exact(c.fullCents)} · due ${short(due)}`, fullCents: c.fullCents, paidDue: c.dueOn, saved: next.set ?? null, paidCents: 0 });
      }
    }
  }
  return out;
}


/**
 * The list: [checking] now, less what's [held] for set-asides, then every event with what each
 * slot is set to pay ([pay]: cents and day by slot key). Waiting income is shown, never counted.
 */
export function buildRows(v: PaymentsView, slots: Slot[], checking: number, pay: Record<string, { cents: number; on: string }>, held: { cents: number; names: string[] }): Row[] {
  const keys = new Set(slots.map((c) => c.key));
  // Pay due in the last few days and not recorded is almost always in the balance already.
  const list: Array<CashEvent & { editable?: string; uncounted?: boolean }> = v.events.filter((e) => !e.late && (!e.key || !keys.has(e.key)));
  for (const e of v.expected ?? []) list.push({ ...e, uncounted: true });
  for (const c of slots) {
    const p = pay[c.key];
    if (p && p.cents > 0) list.push({ date: p.on, cents: -p.cents, kind: c.kind === "debt" ? "debt" : "card", name: c.name, key: c.key, editable: c.key });
  }
  // A paycheck lands before that day's bills, except one still expected today (it may not come in time).
  const order = (e: CashEvent) => (e.kind === "pay" ? (e.date > v.today ? 0 : 2) : 1);
  list.sort((a, b) => a.date.localeCompare(b.date) || order(a) - order(b) || a.cents - b.cents);
  // Money set aside stays in checking but isn't free for anything else.
  if (held.cents > 0) list.unshift({ date: v.today, cents: -held.cents, kind: "bill", name: `Set aside · ${held.names.join(", ")}`, editable: "held" });
  let bal = checking;
  const out: Row[] = list.map((e) => ({ ...e, balance: e.uncounted ? bal : (bal += e.cents) }));
  // The lowest point before each paycheck (and before the end).
  let start = 0;
  for (let i = 0; i <= out.length; i++) {
    if (i === out.length || (out[i].kind === "pay" && !out[i].uncounted)) {
      let lowAt = -1;
      for (let j = start; j < i; j++) if (lowAt < 0 || out[j].balance < out[lowAt].balance) lowAt = j;
      if (lowAt >= 0) out[lowAt].low = true;
      start = i + 1;
    }
  }
  return out;
}
