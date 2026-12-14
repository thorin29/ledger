"use client";

/** Budget changes to accept or skip: bills whose amount moved, budgets with none, budgets over for 3 months. */

import Link from "next/link";
import { useState, useTransition } from "react";
import type { BudgetChange } from "@/server/budget-changes";
import { smallButtonClass } from "@/components/ui";
import { setBudgetAction, snoozeOverAction } from "./actions";
import { changeUsualAmountAction, dismissAmountAction } from "../line-items/actions";

const whole = (c: number) => `${c < 0 ? "−" : ""}$${Math.round(Math.abs(c) / 100).toLocaleString("en-US")}`;

export function BudgetChanges({ changes }: { changes: BudgetChange[] }) {
  const [done, setDone] = useState<Record<string, string>>({});
  const [busy, start] = useTransition();
  const act = (id: string, work: () => Promise<{ ok: boolean; message?: string }>) =>
    start(async () => {
      const r = await work();
      setDone((d) => ({ ...d, [id]: r.ok ? (r.message ?? "Done") : (r.message ?? "Couldn't save") }));
    });
  return (
    <ul className="divide-y divide-line rounded-xl border border-line">
      {changes.map((ch) => {
        const id = `${ch.kind}:${ch.id}`;
        return (
          <li key={id} className="flex items-center gap-2 px-3 py-2 text-sm">
            <div className="min-w-0 flex-1">
              {ch.kind === "bill" ? (
                <>
                  <p className="tnum">
                    {ch.name} {whole(ch.fromCents)} → {whole(ch.toCents)}
                  </p>
                  <p className="text-xs text-muted">{ch.why}</p>
                </>
              ) : ch.kind === "unset" ? (
                <>
                  <p>{ch.name}: no budget</p>
                  <p className="text-xs text-muted">Usual {whole(ch.toCents)}</p>
                </>
              ) : (
                <>
                  <p>{ch.name} over 3 months</p>
                  <p className="tnum text-xs text-muted">
                    {whole(ch.limitCents)} budget · {whole(ch.spentCents)} spent
                  </p>
                </>
              )}
            </div>
            {done[id] ? (
              <span className="text-xs text-muted">{done[id]}</span>
            ) : ch.kind === "bill" ? (
              <>
                <button type="button" className={smallButtonClass("primary")} disabled={busy} onClick={() => act(id, () => changeUsualAmountAction(ch.id, ch.toCents, ch.startsFrom, false, false))}>
                  Accept
                </button>
                <button type="button" className={smallButtonClass("quiet")} disabled={busy} onClick={() => act(id, () => dismissAmountAction(ch.id, ch.toCents))}>
                  Skip
                </button>
              </>
            ) : ch.kind === "unset" ? (
              <button type="button" className={smallButtonClass("primary")} disabled={busy} onClick={() => act(id, () => setBudgetAction(ch.id, ch.toCents))}>
                Set {whole(ch.toCents)}
              </button>
            ) : (
              <>
                <Link href="/settings/budgets" className={smallButtonClass("quiet")}>
                  Review
                </Link>
                <button type="button" className={smallButtonClass("quiet")} disabled={busy} onClick={() => act(id, () => snoozeOverAction(ch.id, ch.limitCents))}>
                  Skip
                </button>
              </>
            )}
          </li>
        );
      })}
    </ul>
  );
}
