"use client";

/**
 * Income against what went out, month by month (or by one card's statement cycles), with the plan
 * as a dashed line. Bars come from src/server/payments.ts.
 */

import { useState } from "react";
import type { CycleBar } from "@/server/payments";

const OUT_COLOR = {
  BILLS: "#8a97b8",
  DEBT: "#6f8fe8",
  ESSENTIAL: "#9fb4f0",
  FLEXIBLE: "#e3a35a",
  UNPLANNED: "#d97d9b",
} as const;
const OUT_NAME = {
  BILLS: "Bills",
  DEBT: "0% payment",
  ESSENTIAL: "Essentials",
  FLEXIBLE: "Extras",
  UNPLANNED: "Unplanned",
} as const;

const whole = (c: number) => `${c < 0 ? "−" : ""}$${Math.round(Math.abs(c) / 100).toLocaleString("en-US")}`;
const signed = (c: number) => (c > 0 ? `+${whole(c)}` : whole(c));
const short = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const mon = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", timeZone: "UTC" });

/** [series]: "month" plus one per card planned by cycle; [cards] names those cards. */
export function MonthsChart({ series, cards }: { series: Record<string, CycleBar[]>; cards: Array<{ id: string; name: string }> }) {
  const options = [{ id: "month", name: "Months" }, ...cards.filter((c) => series[c.id]?.length)];
  const [pick, setPick] = useState("month");
  const cycles = series[pick] ?? [];
  const H = 120;
  const outOf = (x: CycleBar) => x.out.reduce((t, o) => t + o.cents, 0);
  const max = Math.max(1, ...cycles.flatMap((x) => [x.incomeCents, outOf(x), x.planCents]));
  const nets = cycles.map((x) => x.incomeCents - outOf(x));
  const shortCount = nets.filter((n) => n < 0).length;
  const total = nets.reduce((t, n) => t + n, 0);
  if (!series.month?.length) return null;
  return (
    <div className="rounded-2xl border border-line bg-surface p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-[11px] font-bold uppercase tracking-wider text-muted">{pick === "month" ? "Months" : "Statement Cycles"}</h2>
        {options.length > 1 ? (
          <div className="inline-flex overflow-hidden rounded-lg border border-line text-xs font-semibold">
            {options.map((o) => (
              <button key={o.id} type="button" onClick={() => setPick(o.id)} className={`px-2.5 py-1 ${o.id === pick ? "bg-foreground text-surface" : ""}`}>
                {o.name}
              </button>
            ))}
          </div>
        ) : null}
        <span className="flex-1" />
        {cycles.length ? (
          <span className="text-xs text-muted">
            Short {shortCount} of {cycles.length} · {signed(total)} in all
          </span>
        ) : null}
      </div>
      <div className="mt-3 flex items-end gap-3 border-b border-line" style={{ height: H + 2 }}>
        {cycles.map((x) => {
          const out = outOf(x);
          return (
            <div key={x.to} className="relative flex h-full flex-1 items-end gap-0.5" title={`${short(x.from)} – ${short(x.to)}`}>
              <div className="flex-1 rounded-t border-2 border-b-0 border-ok bg-ok-soft" style={{ height: (x.incomeCents / max) * H }} title={`Income ${whole(x.incomeCents)}`} />
              <div className="flex flex-1 flex-col-reverse overflow-hidden rounded-t" style={{ height: (out / max) * H }}>
                {x.out.map((o) => (o.cents > 0 ? <div key={o.key} style={{ height: `${(o.cents / Math.max(1, out)) * 100}%`, background: OUT_COLOR[o.key] }} title={`${OUT_NAME[o.key]} ${whole(o.cents)}`} /> : null))}
              </div>
              <i className="absolute -left-0.5 -right-0.5 border-t-2 border-dashed border-foreground" style={{ bottom: (x.planCents / max) * H }} title={`Plan ${whole(x.planCents)}`} />
            </div>
          );
        })}
      </div>
      <div className="mt-1 flex gap-3 text-center text-[11px] text-muted">
        {cycles.map((x) => (
          <span key={x.to} className="flex-1">
            {mon(x.to)}
          </span>
        ))}
      </div>
      <div className="tnum flex gap-3 text-center text-xs font-bold">
        {nets.map((n, i) => (
          <span key={i} className={`flex-1 whitespace-nowrap ${n < 0 ? "text-danger" : "text-ok"}`}>
            {(n < 0 ? "−" : "+") + "$" + (Math.abs(n) >= 100_000 ? `${(Math.abs(n) / 100_000).toFixed(1)}k` : Math.round(Math.abs(n) / 100).toString())}
          </span>
        ))}
      </div>
      <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted">
        <span className="inline-flex items-center gap-1">
          <i className="inline-block h-2.5 w-2.5 rounded-sm border-2 border-ok bg-ok-soft" />
          Income
        </span>
        {(Object.keys(OUT_COLOR) as Array<keyof typeof OUT_COLOR>).map((k) => (
          <span key={k} className="inline-flex items-center gap-1">
            <i className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: OUT_COLOR[k] }} />
            {OUT_NAME[k]}
          </span>
        ))}
        <span className="inline-flex items-center gap-1">
          <i className="inline-block w-3.5 border-t-2 border-dashed border-foreground" />
          Plan
        </span>
      </div>
    </div>
  );
}
