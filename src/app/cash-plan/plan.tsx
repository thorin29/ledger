"use client";

/**
 * Cash Plan: checking now, then everything that comes out of it and goes into it by date — bills,
 * paychecks, card payments, the 0% payment — with the balance after each, a few paychecks out. Type
 * what you'll pay each card now and every balance below updates; anything that dips below zero (or
 * the cushion, when it's on) turns red. A calculator: nothing here is saved.
 */

import { useMemo, useState } from "react";
import type { CashEvent, PaymentChoice, PaymentsView } from "@/server/payments";
import type { SetAsideView } from "@/server/set-aside";
import { SetAsideList } from "@/components/set-aside-list";

const exact = (cents: number) => `${cents < 0 ? "-" : ""}$${(Math.abs(cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const short = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const toCents = (s: string) => {
  const n = Number(s.replace(/[$,\s]/g, ""));
  return s.trim() !== "" && Number.isFinite(n) ? Math.round(n * 100) : null;
};

type Row = CashEvent & { balance: number; low?: boolean; editable?: string };

export function CashPlan({ v, cushionCents, setAsides = [] }: { v: PaymentsView; cushionCents: number; setAsides?: SetAsideView[] }) {
  const heldCents = setAsides.reduce((t, s) => t + s.leftCents, 0);
  // What can be paid now: each card's last statement, and the 0% card's payment.
  const now = useMemo(() => v.choices.filter((c) => c.cycle === "closed" || c.kind === "debt"), [v.choices]);
  const left = (c: PaymentChoice) => Math.max(0, c.fullCents - c.paidCents);
  const [amounts, setAmounts] = useState<Record<string, string>>(() =>
    Object.fromEntries(now.map((c) => [c.key, ((c.set?.cents ?? left(c)) / 100).toFixed(2)])),
  );
  const [dates, setDates] = useState<Record<string, string>>(() =>
    Object.fromEntries(now.map((c) => [c.key, c.kind === "card" ? v.today : c.set?.on ?? (c.dueOn < v.today ? v.today : c.dueOn)])),
  );
  const [typed, setTyped] = useState("");
  const [useCushion, setUseCushion] = useState(false);
  const checking = toCents(typed) ?? v.checking.cents;
  const floor = useCushion ? cushionCents : 0;

  const rows = useMemo<Row[]>(() => {
    if (checking === null) return [];
    const keys = new Set(now.map((c) => c.key));
    // Pay due in the last few days and not recorded is almost always in the balance already.
    const list: Array<CashEvent & { editable?: string }> = v.events.filter((e) => !e.late && (!e.key || !keys.has(e.key)));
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
    const out: Row[] = list.map((e) => ({ ...e, balance: (bal += e.cents) }));
    // The lowest point before each paycheck (and before the end).
    let start = 0;
    for (let i = 0; i <= out.length; i++) {
      if (i === out.length || out[i].kind === "pay") {
        let lowAt = -1;
        for (let j = start; j < i; j++) if (lowAt < 0 || out[j].balance < out[lowAt].balance) lowAt = j;
        if (lowAt >= 0) out[lowAt].low = true;
        start = i + 1;
      }
    }
    return out;
  }, [checking, now, v.events, v.today, amounts, dates, heldCents, setAsides]);

  const nextPay = rows.find((r) => r.kind === "pay" && r.date > v.today) ?? rows.find((r) => r.kind === "pay");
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
          <p className={label}>{heldCents ? "Set aside · card payments" : "Card payments"}</p>
          <p className="tnum mt-1 text-2xl font-extrabold">{heldCents ? `${exact(heldCents)} · ${exact(payingNow)}` : exact(payingNow)}</p>
          <p className="mt-1 text-xs text-muted">{heldCents ? "Held back · all cards, 0% included" : "All cards, 0% included"}</p>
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
                <tr key={`${r.key ?? r.name}:${r.date}:${i}`} className={r.kind === "pay" ? "bg-ok-soft/50 font-semibold" : r.editable ? "bg-accent-soft/50" : ""}>
                  <td className="px-4 py-2 text-muted">{short(r.date)}</td>
                  <td className="px-4 py-2">
                    {r.name}
                    {r.kind === "card" && !r.editable ? <span className="text-muted"> · next statement, from budgets</span> : null}
                    {r.kind === "debt" ? <span className="text-muted"> · 0% payment</span> : null}
                    {r.low ? <span className="ml-2 whitespace-nowrap rounded-full bg-neutral-soft px-2 py-0.5 text-[11px] font-semibold text-muted">lowest</span> : null}
                  </td>
                  <td className="px-4 py-2 text-right">{r.cents < 0 ? exact(-r.cents) : ""}</td>
                  <td className="px-4 py-2 text-right text-ok">{r.cents > 0 ? `+${exact(r.cents)}` : ""}</td>
                  <td className={`px-4 py-2 text-right font-semibold ${r.balance < floor ? "text-danger" : ""}`}>{exact(r.balance)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="space-y-4 lg:w-[26rem]">
          <SetAsideList items={setAsides} />
          <div className="rounded-2xl border border-line bg-surface p-4">
            <h2 className="mb-2 text-[11px] font-bold uppercase tracking-wider text-muted">Cards</h2>
            <ul className="divide-y divide-dashed divide-line">
              {now.map((c) => {
                const rest = left(c);
                return (
                  <li key={c.key} className="py-2.5 text-sm">
                    <div className="flex items-center gap-3">
                      <div className="min-w-0 flex-1">
                        <p className="font-semibold">{c.name}</p>
                        <p className="tnum text-xs text-muted">
                          {c.kind === "debt" ? `0% payment ${exact(c.fullCents)}` : `Statement ${exact(c.fullCents)}`} · due {short(c.dueOn)}
                          {c.paidCents > 0 ? ` · paid ${exact(c.paidCents)}` : ""}
                        </p>
                        {c.kind === "debt" && v.debt.targetCents && v.debt.endsOn ? (
                          <p className="tnum text-xs text-muted">
                            Balance {exact(v.debt.balanceCents ?? 0)} · clears by {new Date(`${v.debt.endsOn}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" })} at{" "}
                            <b className="text-foreground">{exact(v.debt.targetCents)}/mo</b>
                          </p>
                        ) : null}
                        {c.kind === "debt" && v.debt.balanceCents && v.debt.endsOn ? (() => {
                          // What it takes after the payment typed here: the rest over the months left after this one.
                          const paying = toCents(amounts[c.key] ?? "") ?? 0;
                          const after = Math.max(0, v.debt.balanceCents - paying);
                          const monthsAfter = Number(v.debt.endsOn.slice(0, 4)) * 12 + Number(v.debt.endsOn.slice(5, 7)) - (Number(v.today.slice(0, 4)) * 12 + Number(v.today.slice(5, 7)));
                          return paying > 0 && monthsAfter > 0 ? (
                            <p className="tnum text-xs">
                              After {exact(paying)}: <b>{exact(Math.ceil(after / monthsAfter))}/mo</b> for the {monthsAfter} months after
                            </p>
                          ) : null;
                        })() : null}
                      </div>
                      {rest <= 0 && c.paidCents > 0 && !(toCents(amounts[c.key] ?? "") ?? 0) ? <span className="rounded-full bg-ok-soft px-2 py-0.5 text-xs font-semibold text-ok">Paid ✓</span> : null}
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-2">
                      <span className="text-xs text-muted">$</span>
                      <input value={amounts[c.key] ?? ""} onChange={(e) => setAmounts((a) => ({ ...a, [c.key]: e.target.value }))} inputMode="decimal" aria-label={`${c.name} amount`} className="tnum w-24 rounded-md border border-line bg-surface px-2 py-1 text-right text-sm font-semibold" />
                      <input type="date" value={dates[c.key] ?? v.today} onChange={(e) => setDates((d) => ({ ...d, [c.key]: e.target.value || v.today }))} aria-label={`${c.name} date`} className="w-[8.5rem] rounded-md border border-line bg-surface px-2 py-1 text-xs" />
                      <span className="ml-auto flex flex-wrap justify-end gap-1.5">
                        {rest > 0 ? (
                          <button type="button" onClick={() => setAmounts((a) => ({ ...a, [c.key]: (rest / 100).toFixed(2) }))} className="whitespace-nowrap rounded-md border border-line px-2 py-0.5 text-xs font-semibold">
                            {c.kind === "debt" ? "Planned" : "Full"}
                          </button>
                        ) : null}
                        {c.kind === "debt" && v.debt.targetCents ? (
                          <button type="button" onClick={() => setAmounts((a) => ({ ...a, [c.key]: (v.debt.targetCents! / 100).toFixed(2) }))} className="whitespace-nowrap rounded-md border border-line px-2 py-0.5 text-xs font-semibold">
                            Payoff pace
                          </button>
                        ) : null}
                        <button type="button" onClick={() => setAmounts((a) => ({ ...a, [c.key]: "0" }))} className="whitespace-nowrap rounded-md border border-line px-2 py-0.5 text-xs font-semibold">
                          None
                        </button>
                      </span>
                    </div>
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
    </div>
  );
}
