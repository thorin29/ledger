"use client";

/**
 * Cash Flow: checking now, then everything that comes out of it and goes into it by date — bills,
 * paychecks, card payments, the 0% payment — with the balance after each, a few paychecks out. Type
 * what you'll pay each card and every balance below updates; anything that dips below zero (or
 * the cushion, when it's on) turns red. "Set" saves a payment (src/server/planned-payments.ts), so
 * the Tracker and reminders use it; a bill from checking can be moved or changed the same way.
 */

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import type { CashEvent, PaymentChoice, PaymentsView } from "@/server/payments";
import type { PlannedPayment } from "@/server/planned-payments";
import { MonthsChart } from "@/components/months-chart";
import { setPaymentAction } from "./actions";
import type { SetAsideView } from "@/server/set-aside";
import { SetAsideList } from "@/components/set-aside-list";
import { smallButtonClass } from "@/components/ui";

const exact = (cents: number) => `${cents < 0 ? "-" : ""}$${(Math.abs(cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const short = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const toCents = (s: string) => {
  const n = Number(s.replace(/[$,\s]/g, ""));
  return s.trim() !== "" && Number.isFinite(n) ? Math.round(n * 100) : null;
};

type Row = CashEvent & { balance: number; low?: boolean; editable?: string; uncounted?: boolean };

/** One card's payment to plan: its statement until that's paid, then what's building for the next one. */
type Slot = {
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

function slotsFor(v: PaymentsView): Slot[] {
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

export function CashFlow({ v, cushionCents, setAsides = [] }: { v: PaymentsView; cushionCents: number; setAsides?: SetAsideView[] }) {
  const heldCents = setAsides.reduce((t, s) => t + s.leftCents, 0);
  // Each card's statement until it's paid, then what's building for the next one; the 0% payment the same way.
  const now = useMemo(() => slotsFor(v), [v]);
  const [amounts, setAmounts] = useState<Record<string, string>>(() => Object.fromEntries(now.map((c) => [c.key, (c.cents / 100).toFixed(2)])));
  const [dates, setDates] = useState<Record<string, string>>(() => Object.fromEntries(now.map((c) => [c.key, c.on])));
  const [typed, setTyped] = useState("");
  const [useCushion, setUseCushion] = useState(false);
  const router = useRouter();
  const [busy, start] = useTransition();
  // What's saved, kept here so Set shows at once.
  const [saved, setSaved] = useState<Record<string, PlannedPayment | null>>(() => Object.fromEntries(now.map((c) => [c.key, c.saved])));
  const [notes, setNotes] = useState<Record<string, string>>({});
  const save = (key: string, cents: number | null, on: string | null) =>
    start(async () => {
      const r = await setPaymentAction(key, cents, on);
      if (r.ok) setSaved((x) => ({ ...x, [key]: cents === null || on === null ? null : { cents, on } }));
      setNotes((n) => ({ ...n, [key]: r.ok ? "" : r.message }));
      router.refresh();
    });
  // A bill from checking being moved or changed.
  const [editing, setEditing] = useState<{ key: string; amount: string; on: string } | null>(null);
  const checking = toCents(typed) ?? v.checking.cents;
  const floor = useCushion ? cushionCents : 0;

  const rows = useMemo<Row[]>(() => {
    if (checking === null) return [];
    const keys = new Set(now.map((c) => c.key));
    // Pay due in the last few days and not recorded is almost always in the balance already.
    const list: Array<CashEvent & { editable?: string; uncounted?: boolean }> = v.events.filter((e) => !e.late && (!e.key || !keys.has(e.key)));
    // Income that waits for its deposit (a bonus) is shown but never counted.
    for (const e of v.expected ?? []) list.push({ ...e, uncounted: true });
    for (const c of now) {
      const cents = toCents(amounts[c.key] ?? "") ?? 0;
      if (cents > 0) list.push({ date: dates[c.key] ?? v.today, cents: -cents, kind: c.kind === "debt" ? "debt" : "card", name: c.name, key: c.key, editable: c.key });
    }
    // A paycheck lands before that day's bills, except one still expected today (it may not come in time).
    const order = (e: CashEvent) => (e.kind === "pay" ? (e.date > v.today ? 0 : 2) : 1);
    list.sort((a, b) => a.date.localeCompare(b.date) || order(a) - order(b) || a.cents - b.cents);
    // Money set aside stays in checking but isn't free for anything else.
    if (heldCents > 0) list.unshift({ date: v.today, cents: -heldCents, kind: "bill", name: `Set aside · ${setAsides.filter((s) => s.leftCents > 0).map((s) => s.name).join(", ")}`, editable: "held" });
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
  }, [checking, now, v.events, v.expected, v.today, amounts, dates, heldCents, setAsides]);

  const nextPay = rows.find((r) => r.kind === "pay" && !r.uncounted && r.date > v.today) ?? rows.find((r) => r.kind === "pay" && !r.uncounted);
  const billsBeforePay = rows.filter((r) => r.kind !== "pay" && !r.editable && (!nextPay || r.date < nextPay.date)).reduce((t, r) => t - r.cents, 0);
  const payingNow = now.reduce((t, c) => t + (toCents(amounts[c.key] ?? "") ?? 0), 0);
  const lowest = rows.reduce<Row | null>((m, r) => (!m || r.balance < m.balance ? r : m), null);
  const firstShort = rows.find((r) => r.balance < floor);
  const headroom = lowest ? lowest.balance - floor : null;
  const tile = "rounded-2xl border border-line bg-surface px-5 py-4";
  const label = "text-[11px] font-bold uppercase tracking-wider text-muted";

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-1 gap-4 md:grid-cols-4">
        <div className={tile}>
          <p className={label}>Checking now</p>
          <p className="tnum mt-1 text-2xl font-extrabold">{checking === null ? "—" : exact(checking)}</p>
          <div className="mt-1 flex items-center gap-2 text-xs text-muted">
            <span>{typed ? "Typed" : v.checking.asOf ? `From the bank · ${new Date(v.checking.asOf).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}` : "From the bank"}</span>
            <input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="Type to change" aria-label="Checking balance" inputMode="decimal" className="tnum ml-auto w-28 rounded-md border border-line bg-surface px-2 py-0.5 text-xs" />
          </div>
        </div>
        <div className={tile}>
          <p className={label}>Card payments</p>
          <p className="tnum mt-1 text-2xl font-extrabold">{exact(payingNow)}</p>
          <p className="mt-1 text-xs text-muted">All cards, 0% included{heldCents ? ` · ${exact(heldCents)} set aside` : ""}</p>
        </div>
        <div className={tile}>
          <p className={label}>Bills before {nextPay ? `${short(nextPay.date)} pay` : "the next paycheck"}</p>
          <p className="tnum mt-1 text-2xl font-extrabold">{exact(billsBeforePay)}</p>
          <p className="mt-1 text-xs text-muted">From checking, not counting the cards above</p>
        </div>
        <div className={`${tile} ${firstShort ? "border-danger/40 bg-danger-soft" : ""}`}>
          <p className={label}>Lowest ahead</p>
          <p className={`tnum mt-1 text-2xl font-extrabold ${firstShort ? "text-danger" : "text-accent-text"}`}>{lowest ? exact(lowest.balance) : "—"}</p>
          <p className={`mt-1 text-xs ${firstShort ? "font-semibold text-danger" : "text-muted"}`}>
            {lowest ? (firstShort ? `Short ${exact(floor - firstShort.balance)} on ${short(firstShort.date)} (${firstShort.name})` : `${short(lowest.date)} · ${exact(headroom ?? 0)} to spare`) : ""}
          </p>
        </div>
      </div>

      <div className="flex flex-col gap-5 lg:flex-row lg:items-start">
        <div className="overflow-hidden rounded-2xl border border-line bg-surface lg:flex-1">
          <table className="tnum w-full text-sm">
            <thead>
              <tr className="border-b border-line text-left text-[11px] font-bold uppercase tracking-wider text-muted">
                <th className="w-20 px-4 py-2.5">Date</th>
                <th className="px-4 py-2.5">What</th>
                <th className="px-4 py-2.5 text-right">Out</th>
                <th className="px-4 py-2.5 text-right">In</th>
                <th className="px-4 py-2.5 text-right">Checking</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              <tr>
                <td className="px-4 py-2 text-muted">Now</td>
                <td className="px-4 py-2 font-semibold">Checking now</td>
                <td />
                <td />
                <td className="px-4 py-2 text-right font-bold">{checking === null ? "—" : exact(checking)}</td>
              </tr>
              {rows.map((r, i) => (
                <tr key={`${r.key ?? r.name}:${r.date}:${i}`} className={r.uncounted ? "text-muted" : r.kind === "pay" ? "bg-ok-soft/50 font-semibold" : (r.editable && r.editable !== "held") || r.kind === "card" || r.kind === "debt" ? "bg-danger-soft font-semibold text-danger" : r.editable ? "bg-accent-soft/50" : ""}>
                  <td className="px-4 py-2 text-muted">{short(r.date)}</td>
                  <td className="px-4 py-2">
                    {r.kind === "bill" && r.key && !r.editable ? (
                      <button type="button" onClick={() => setEditing(editing?.key === r.key ? null : { key: r.key!, amount: (-r.cents / 100).toFixed(2), on: r.date })} className="text-left hover:underline" title="Change the amount or day">
                        {r.name}
                      </button>
                    ) : (
                      r.name
                    )}
                    {r.kind === "bill" && r.set ? <span className="ml-2 whitespace-nowrap rounded-full bg-info-soft px-2 py-0.5 text-[11px] font-semibold text-info">set</span> : null}
                    {r.kind === "card" && !r.editable ? <span className="text-muted"> · next statement, from budgets</span> : null}
                    {r.kind === "debt" ? <span className="text-muted"> · 0% payment</span> : null}
                    {r.low ? <span className="ml-2 whitespace-nowrap rounded-full bg-neutral-soft px-2 py-0.5 text-[11px] font-semibold text-muted">lowest</span> : null}
                    {r.uncounted ? <span className="ml-2 whitespace-nowrap rounded-full bg-neutral-soft px-2 py-0.5 text-[11px] font-semibold text-muted">not counted</span> : null}
                    {r.note ? <span className="block text-xs text-muted">{r.note}</span> : null}
                  </td>
                  <td className="px-4 py-2 text-right">{r.cents < 0 ? exact(-r.cents) : ""}</td>
                  <td className={`px-4 py-2 text-right ${r.uncounted ? "" : "text-ok"}`}>{r.cents > 0 ? `+${exact(r.cents)}` : ""}</td>
                  <td className={`px-4 py-2 text-right font-semibold ${r.uncounted ? "" : r.balance < floor ? "text-danger" : ""}`}>{r.uncounted ? "" : exact(r.balance)}</td>
                </tr>
              )).flatMap((tr, i) => {
                const r = rows[i];
                if (!editing || r.key !== editing.key) return [tr];
                return [
                  tr,
                  <tr key={`${r.key}:edit`} className="bg-sunken">
                    <td />
                    <td colSpan={4} className="px-4 py-2">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="text-muted">$</span>
                        <input value={editing.amount} onChange={(e) => setEditing({ ...editing, amount: e.target.value })} inputMode="decimal" aria-label={`${r.name} amount`} className="tnum w-24 rounded-md border border-line bg-surface px-2 py-1 text-right text-sm font-semibold" />
                        <input type="date" value={editing.on} min={v.today} onChange={(e) => setEditing({ ...editing, on: e.target.value || editing.on })} aria-label={`${r.name} date`} className="w-[8.5rem] rounded-md border border-line bg-surface px-2 py-1" />
                        <span className="flex-1" />
                        <button type="button" disabled={busy || toCents(editing.amount) === null} onClick={() => { save(editing.key, toCents(editing.amount), editing.on); setEditing(null); }} className={smallButtonClass("primary")}>
                          Set
                        </button>
                        {r.set ? (
                          <button type="button" disabled={busy} onClick={() => { save(editing.key, null, null); setEditing(null); }} className={smallButtonClass("quiet")}>
                            Clear
                          </button>
                        ) : null}
                        <button type="button" onClick={() => setEditing(null)} className={smallButtonClass("ghost")}>
                          Cancel
                        </button>
                      </div>
                    </td>
                  </tr>,
                ];
              })}
            </tbody>
          </table>
        </div>

        <div className="space-y-4 lg:w-[26rem]">
          <SetAsideList items={setAsides} />
          <div className="rounded-2xl border border-line bg-surface p-4">
            <h2 className="mb-2 text-[11px] font-bold uppercase tracking-wider text-muted">Cards</h2>
            <ul className="divide-y divide-dashed divide-line">
              {now.map((c) => {
                const typedCents = toCents(amounts[c.key] ?? "") ?? 0;
                return (
                  <li key={c.key} className="py-2.5 text-sm">
                    <div className="flex items-center gap-3">
                      <div className="min-w-0 flex-1">
                        <p className="font-semibold">{c.name}</p>
                        <p className="tnum text-xs text-muted">{c.info}</p>
                        {c.kind === "debt" && v.debt.targetCents && v.debt.endsOn ? (
                          <p className="tnum text-xs text-muted">
                            Balance {exact(v.debt.balanceCents ?? 0)} · clears by {new Date(`${v.debt.endsOn}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" })} at{" "}
                            <b className="text-foreground">{exact(v.debt.targetCents)}/mo</b>
                          </p>
                        ) : null}
                        {c.kind === "debt" && v.debt.balanceCents && v.debt.endsOn ? (() => {
                          // What it takes after the payment typed here: the rest over the months left after this one.
                          const after = Math.max(0, v.debt.balanceCents - typedCents);
                          const monthsAfter = Number(v.debt.endsOn.slice(0, 4)) * 12 + Number(v.debt.endsOn.slice(5, 7)) - (Number(c.dueOn.slice(0, 4)) * 12 + Number(c.dueOn.slice(5, 7)));
                          return typedCents > 0 && monthsAfter > 0 ? (
                            <p className="tnum text-xs">
                              After {exact(typedCents)}: <b>{exact(Math.ceil(after / monthsAfter))}/mo</b> for the {monthsAfter} months after
                            </p>
                          ) : null;
                        })() : null}
                      </div>
                      {c.paidDue ? <span className="whitespace-nowrap rounded-full bg-ok-soft px-2 py-0.5 text-xs font-semibold text-ok">{short(c.paidDue)} paid ✓</span> : null}
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-2">
                      <span className="text-xs text-muted">$</span>
                      <input value={amounts[c.key] ?? ""} onChange={(e) => setAmounts((a) => ({ ...a, [c.key]: e.target.value }))} inputMode="decimal" aria-label={`${c.name} amount`} className={`tnum w-24 rounded-md border bg-surface px-2 py-1 text-right text-sm font-semibold ${typedCents > 0 ? "border-danger/50 text-danger" : "border-line"}`} />
                      <input type="date" value={dates[c.key] ?? v.today} onChange={(e) => setDates((d) => ({ ...d, [c.key]: e.target.value || v.today }))} aria-label={`${c.name} date`} className="w-[8.5rem] rounded-md border border-line bg-surface px-2 py-1 text-xs" />
                      <span className="ml-auto flex flex-wrap justify-end gap-1.5">
                        {c.fullCents > 0 ? (
                          <button type="button" onClick={() => setAmounts((a) => ({ ...a, [c.key]: (c.fullCents / 100).toFixed(2) }))} className={smallButtonClass("quiet", "!px-2 !py-0.5")}>
                            {c.kind === "debt" ? "Planned" : "Full"}
                          </button>
                        ) : null}
                        {c.kind === "debt" && v.debt.targetCents ? (
                          <button type="button" onClick={() => setAmounts((a) => ({ ...a, [c.key]: (v.debt.targetCents! / 100).toFixed(2) }))} className={smallButtonClass("quiet", "!px-2 !py-0.5")}>
                            Payoff pace
                          </button>
                        ) : null}
                        <button type="button" onClick={() => setAmounts((a) => ({ ...a, [c.key]: "0" }))} className={smallButtonClass("quiet", "!px-2 !py-0.5")}>
                          None
                        </button>
                      </span>
                    </div>
                    {(() => {
                      const s = saved[c.key] ?? null;
                      const on = dates[c.key] ?? v.today;
                      const total = c.paidCents + typedCents;
                      const same = s !== null && s.cents === total && s.on === on;
                      return (
                        <div className="mt-1.5 flex items-center gap-2 text-xs">
                          {same ? (
                            <span className="rounded-full bg-ok-soft px-2 py-0.5 font-semibold text-ok">Set ✓</span>
                          ) : s ? (
                            <span className="text-muted">Set at {exact(Math.max(0, s.cents - c.paidCents))} on {short(s.on)}</span>
                          ) : (
                            <span className="text-muted">Not set</span>
                          )}
                          {notes[c.key] ? <span className="text-danger">{notes[c.key]}</span> : null}
                          <span className="flex-1" />
                          {s ? (
                            <button type="button" disabled={busy} onClick={() => save(c.key, null, null)} className={smallButtonClass("ghost", "!px-2 !py-0.5")}>
                              Clear
                            </button>
                          ) : null}
                          {!same ? (
                            <button type="button" disabled={busy || toCents(amounts[c.key] ?? "") === null} onClick={() => save(c.key, total, on)} className={smallButtonClass("primary", "!px-2.5 !py-0.5")}>
                              Set
                            </button>
                          ) : null}
                        </div>
                      );
                    })()}
                  </li>
                );
              })}
            </ul>
          </div>
          <label className="flex items-center gap-2 rounded-2xl border border-line bg-surface px-4 py-3 text-sm">
            <input type="checkbox" checked={useCushion} onChange={(e) => setUseCushion(e.target.checked)} className="size-4 accent-[var(--color-accent)]" />
            Keep my {exact(cushionCents)} cushion
            <span className="ml-auto text-xs text-muted">{useCushion ? "Red under the cushion" : "Using all of it"}</span>
          </label>
        </div>
      </div>

      <MonthsChart series={v.cycles} cards={[...new Map(v.choices.filter((c) => c.kind === "card").map((c) => [c.group, { id: c.group, name: c.name }])).values()]} />
    </div>
  );
}
