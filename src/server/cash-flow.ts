/**
 * Cash Flow for the phone (/api/v1/cash-flow), and saving a planned payment from either the web or
 * the phone. The list itself is built the same way as the web page's (src/lib/cash-flow.ts).
 */

import { prisma } from "@/lib/prisma";
import { buildRows, slotsFor, type Row } from "@/lib/cash-flow";
import { adjustMonth } from "./month";
import { paymentsView } from "./payments";
import { setPlannedPayment } from "./planned-payments";
import { listSetAsides } from "./set-aside";

/**
 * Sets (or with null clears) the payment for [key]. A 0% payment or a bill also gets that month's
 * amount on the Tracker; a card statement's line reads it from the setting.
 */
export async function savePayment(key: string, value: { cents: number; on: string } | null): Promise<void> {
  await setPlannedPayment(key, value);
  const [kind, id, due] = key.split(":");
  const [y, m] = [Number(due.slice(0, 4)), Number(due.slice(5, 7))];
  let lineItemId: string | null = null;
  if (kind === "bill") lineItemId = id;
  if (kind === "debt") {
    const card = (await prisma.bankAccount.findUnique({ where: { id }, select: { linkedAccountId: true } })) as { linkedAccountId: string | null } | null;
    const line = card?.linkedAccountId
      ? ((await prisma.lineItem.findFirst({ where: { paysCardId: card.linkedAccountId, active: true }, select: { id: true } })) as { id: string } | null)
      : null;
    lineItemId = line?.id ?? null;
  }
  if (lineItemId) await adjustMonth(lineItemId, y, m, { amountCents: value ? value.cents : null, skipped: false });
}

export interface PhoneFlowRow {
  date: string;
  name: string;
  /** Negative goes out. */
  cents: number;
  kind: string;
  balance: number;
  low: boolean;
  /** A card or 0% payment that can be changed: its key in [PhoneCashFlow.cards]. */
  cardKey: string | null;
  /** A bill or payment saved from Cash Flow. */
  set: boolean;
}

export interface PhoneFlowPeriod {
  from: string;
  /** The next paycheck's day, or the last day listed. */
  to: string;
  payCents: number;
  lowCents: number;
  endCents: number;
  rows: PhoneFlowRow[];
}

export interface PhoneFlowCard {
  key: string;
  kind: "card" | "debt";
  name: string;
  info: string;
  dueOn: string;
  /** What it pays from checking now (typed or default). */
  cents: number;
  on: string;
  /** "Full" (or "Planned" for the 0% card). */
  fullCents: number;
  /** Already paid toward it: a saved amount is this plus what's paid from checking. */
  paidCents: number;
  saved: { cents: number; on: string } | null;
  /** The 0% card: the monthly payment that clears it by the end of the promo. */
  payoffCents: number | null;
}

export interface PhoneCashFlow {
  today: string;
  /** Checking from the bank, and what's held for set-asides. */
  checkingCents: number | null;
  setAsideCents: number;
  periods: PhoneFlowPeriod[];
  /** Income that waits for its deposit: shown, never counted. */
  expected: Array<{ date: string; name: string; cents: number; note: string | null }>;
  cards: PhoneFlowCard[];
}

/** Three pay periods: now to the next paycheck, then the two after. */
export async function phoneCashFlow(): Promise<PhoneCashFlow> {
  const [v, setAsides] = await Promise.all([paymentsView({ throughDays: 75 }), listSetAsides()]);
  const slots = slotsFor(v);
  const held = setAsides.filter((s) => s.leftCents > 0);
  const heldCents = held.reduce((t, s) => t + s.leftCents, 0);
  const pay = Object.fromEntries(slots.map((c) => [c.key, { cents: c.cents, on: c.on }]));
  const checking = v.checking.cents;
  const rows: Row[] = checking === null ? [] : buildRows(v, slots, checking, pay, { cents: heldCents, names: held.map((s) => s.name) });

  const periods: PhoneFlowPeriod[] = [];
  let current: Row[] = [];
  const close = (to: string) => {
    if (!current.length) return;
    const counted = current.filter((r) => !r.uncounted);
    periods.push({
      from: current[0].date,
      to,
      payCents: counted.filter((r) => r.kind === "pay").reduce((t, r) => t + r.cents, 0),
      lowCents: Math.min(...counted.map((r) => r.balance)),
      endCents: counted.length ? counted[counted.length - 1].balance : 0,
      rows: current.map((r) => ({
        date: r.date,
        name: r.name,
        cents: r.cents,
        kind: r.editable === "held" ? "held" : r.kind,
        balance: r.balance,
        low: !!r.low,
        cardKey: r.editable && r.editable !== "held" ? r.editable : null,
        set: !!r.set,
      })),
    });
  };
  for (const r of rows) {
    if (r.uncounted) continue;
    // A new period starts at a paycheck; pay landing the same day (VA on the 1st) joins it.
    if (r.kind === "pay" && current.some((x) => x.kind !== "pay" || x.date !== r.date)) {
      close(r.date);
      current = [];
      if (periods.length === 3) break;
    }
    current.push(r);
  }
  if (periods.length < 3) close(current.length ? current[current.length - 1].date : v.today);

  return {
    today: v.today,
    checkingCents: checking,
    setAsideCents: heldCents,
    periods,
    expected: (v.expected ?? []).slice(0, 2).map((e) => ({ date: e.date, name: e.name, cents: e.cents, note: e.note ?? null })),
    cards: slots.map((c) => ({
      key: c.key,
      kind: c.kind,
      name: c.name,
      info: c.info,
      dueOn: c.dueOn,
      cents: c.cents,
      on: c.on,
      fullCents: c.fullCents,
      paidCents: c.paidCents,
      saved: c.saved,
      payoffCents: c.kind === "debt" ? (v.debt.targetCents ?? null) : null,
    })),
  };
}
