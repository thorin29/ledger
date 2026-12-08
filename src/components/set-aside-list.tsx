"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import type { SetAsideView } from "@/server/set-aside";
import { closeSetAsideAction, createSetAsideAction } from "@/app/review/actions";

const exact = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const short = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** What's set aside and what's left of each; Done releases the rest. Optionally set money aside by hand. */
export function SetAsideList({ items, canAdd = true }: { items: SetAsideView[]; canAdd?: boolean }) {
  const router = useRouter();
  const [busy, start] = useTransition();
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const run = (fn: () => Promise<{ ok: boolean; message?: string }>, after?: () => void) =>
    start(async () => {
      setNote(null);
      const r = await fn();
      if (!r.ok) setNote(r.message ?? "Something went wrong");
      else {
        after?.();
        router.refresh();
      }
    });
  if (!items.length && !canAdd) return null;
  return (
    <div className="rounded-2xl border border-line bg-surface p-4">
      <h2 className="mb-2 text-[11px] font-bold uppercase tracking-wider text-muted">Set Aside</h2>
      <ul className="space-y-3">
        {items.map((s) => (
          <li key={s.id} className="text-sm">
            <div className="tnum flex items-baseline justify-between gap-3">
              <b>{s.name}</b>
              <b>{exact(s.leftCents)} left</b>
            </div>
            <div className="my-1.5 h-2 overflow-hidden rounded-full bg-neutral-soft">
              <div className="h-full bg-accent" style={{ width: `${Math.min(100, s.cents ? (s.spentCents / s.cents) * 100 : 0)}%` }} />
            </div>
            <p className="tnum text-xs text-muted">
              {exact(s.cents)} from {short(s.startedOn)}
              {s.spentCents ? ` · ${exact(s.spentCents)} spent` : ""}
              {s.charges.length ? ` (${s.charges.map((c) => `${c.merchant} ${exact(c.cents)}`).join(", ")})` : ""}
            </p>
            <button type="button" disabled={busy} onClick={() => run(() => closeSetAsideAction(s.id))} className="mt-1.5 whitespace-nowrap rounded-md border border-line px-2.5 py-1 text-xs font-semibold">
              Done{s.leftCents ? `: release ${exact(s.leftCents)}` : ""}
            </button>
          </li>
        ))}
      </ul>
      {canAdd ? (
        adding ? (
          <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-dashed border-line pt-3 text-sm">
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="What it's for" maxLength={40} aria-label="What it's for" className="w-40 rounded-md border border-line bg-surface px-2 py-1 text-xs" />
            <input value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="$ amount" inputMode="decimal" aria-label="Amount" className="tnum w-24 rounded-md border border-line bg-surface px-2 py-1 text-xs" />
            <button type="button" disabled={busy || !name.trim() || !amount} onClick={() => run(() => createSetAsideAction(name, amount), () => { setAdding(false); setName(""); setAmount(""); })} className="rounded-md bg-accent px-2.5 py-1 text-xs font-semibold text-on-accent">
              Set aside
            </button>
          </div>
        ) : (
          <button type="button" onClick={() => setAdding(true)} className={`${items.length ? "mt-3 border-t border-dashed border-line pt-3" : ""} block w-full text-left text-xs font-semibold text-muted hover:text-foreground`}>
            + Set money aside by hand
          </button>
        )
      ) : null}
      {note ? <p className="mt-2 text-xs text-warn">{note}</p> : null}
    </div>
  );
}
