"use client";

import { useState, useTransition } from "react";
import { createSetAsideAction } from "../review/actions";

/** On money that came in: set it (or part of it) aside for something. */
export function SetAsideCell({ txnId, totalCents }: { txnId: string; totalCents: number }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [amount, setAmount] = useState((totalCents / 100).toFixed(2));
  const [note, setNote] = useState<string | null>(null);
  const [busy, start] = useTransition();
  if (!open)
    return (
      <span className="flex flex-col items-end">
        <button type="button" onClick={() => setOpen(true)} className="whitespace-nowrap text-[11px] font-semibold text-accent-text opacity-0 hover:underline focus:opacity-100 group-hover:opacity-100">
          Set aside
        </button>
      </span>
    );
  return (
    <span className="flex flex-col items-end gap-1.5 text-xs">
      <input value={name} onChange={(e) => setName(e.target.value)} placeholder="What it's for (Car repair)" maxLength={40} aria-label="What it's for" className="w-48 rounded-md border border-line bg-surface px-2 py-1" />
      <span className="flex items-center gap-1.5">
        <span className="text-muted">$</span>
        <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" aria-label="Amount to set aside" className="tnum w-24 rounded-md border border-line bg-surface px-2 py-1 text-right" />
      </span>
      <span className="flex gap-1.5">
        <button type="button" onClick={() => setOpen(false)} className="rounded-md border border-line px-2 py-1 font-semibold">
          Cancel
        </button>
        <button
          type="button"
          disabled={busy || !name.trim()}
          onClick={() =>
            start(async () => {
              setNote(null);
              const r = await createSetAsideAction(name, amount, txnId);
              if (!r.ok) setNote(r.message ?? "Something went wrong");
              else setOpen(false);
            })
          }
          className="rounded-md bg-accent px-2.5 py-1 font-semibold text-on-accent"
        >
          Set aside
        </button>
      </span>
      {note ? <span className="text-warn">{note}</span> : null}
    </span>
  );
}
