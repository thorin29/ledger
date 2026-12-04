"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { recentChargesAction, switchCompanyAction } from "../review/actions";

/** Tracker: tell Ledger a bill now pays from a new company, with one of its charges. */
export function SwitchCompany({ lineItemId }: { lineItemId: string }) {
  const router = useRouter();
  const [charges, setCharges] = useState<Array<{ id: string; label: string }> | null>(null);
  const [pick, setPick] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [busy, start] = useTransition();
  if (!charges)
    return (
      <button type="button" disabled={busy} onClick={() => start(async () => setCharges(await recentChargesAction()))} className="text-xs font-semibold text-muted hover:text-foreground">
        Switched company…
      </button>
    );
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span className="text-[13px] font-semibold">Switched company</span>
      <select value={pick} onChange={(e) => setPick(e.target.value)} aria-label="A charge from the new company" className="min-w-0 max-w-[24rem] flex-1 rounded-lg border border-line bg-surface px-2 py-1.5 text-sm">
        <option value="">Pick a charge from the new company…</option>
        {charges.map((c) => (
          <option key={c.id} value={c.id}>
            {c.label}
          </option>
        ))}
      </select>
      <button
        type="button"
        disabled={busy || !pick}
        onClick={() =>
          start(async () => {
            const r = await switchCompanyAction(lineItemId, pick);
            setNote(r.ok ? "Saved. Its charges are offered for this bill from now on." : (r.message ?? "Something went wrong"));
            if (r.ok) router.refresh();
          })
        }
        className="rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-on-accent"
      >
        Save
      </button>
      {note ? <span className="w-full text-xs text-muted">{note}</span> : null}
    </div>
  );
}
