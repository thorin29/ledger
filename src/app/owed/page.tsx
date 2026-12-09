/** Owed to You: what each person owes for charges marked in Transactions, and linking their payments (src/server/owed.ts). */

import Link from "next/link";
import { owedSummary } from "@/server/owed";
import { formatCents } from "@/lib/money";
import { EmptyState, smallButtonClass } from "@/components/ui";
import { PersonCard } from "./person-card";
import { prisma } from "@/lib/prisma";
import { accountsOf, regularPayments } from "@/server/people-accounts";

export const dynamic = "force-dynamic";

export default async function OwedPage({ searchParams }: { searchParams: Promise<{ paid?: string }> }) {
  const showPaid = (await searchParams).paid === "1";
  const list = await owedSummary();
  const [extras, categories] = await Promise.all([
    Promise.all(list.map(async (p) => [p.id, { regular: await regularPayments(p.id), accounts: await accountsOf(p.id) }] as const)).then((e) => new Map(e)),
    prisma.category.findMany({ where: { managedForOthers: false }, select: { id: true, name: true }, orderBy: { name: "asc" } }) as Promise<Array<{ id: string; name: string }>>,
  ]);
  const owing = list.filter((p) => p.openCents > 0);
  const paidUp = list.filter((p) => p.openCents <= 0);
  const open = list.reduce((s, p) => s + Math.max(0, p.openCents), 0);
  return (
    <div className="max-w-[1100px] space-y-4">
      <div className="flex items-baseline justify-between gap-3">
        <h1 className="font-heading text-[28px] font-bold tracking-tight">Owed to You</h1>
        {list.length ? (
          <span className="flex items-center gap-4">
            <span className="tnum text-sm text-muted">{formatCents(open)} open</span>
            <Link href={showPaid ? "/owed" : "/owed?paid=1"} role="switch" aria-checked={showPaid} className="flex items-center gap-2 text-sm font-semibold text-muted hover:text-foreground">
              <span className={`relative h-5 w-9 rounded-full transition ${showPaid ? "bg-accent" : "bg-line"}`}>
                <span className={`absolute top-0.5 size-4 rounded-full bg-white shadow transition ${showPaid ? "left-[18px]" : "left-0.5"}`} />
              </span>
              Show paid
            </Link>
          </span>
        ) : null}
      </div>
      {!list.length ? (
        <EmptyState>
          Nothing yet. In{" "}
          <Link href="/transactions" className="font-semibold text-accent-text hover:underline">
            Transactions
          </Link>
          , pick <b>Someone owes me</b> on a charge.
        </EmptyState>
      ) : (
        <>
          {(showPaid ? list : owing).map((p) => (
            <PersonCard key={p.id} person={p} showPaid={showPaid} regular={extras.get(p.id)?.regular ?? []} accounts={extras.get(p.id)?.accounts ?? []} categories={categories} />
          ))}
          {!showPaid && !owing.length ? <EmptyState>Everyone's paid up.</EmptyState> : null}
          {!showPaid && paidUp.length ? (
            <div className="flex items-center gap-3 rounded-2xl border border-line bg-surface px-5 py-3 text-sm font-semibold text-muted">
              <span className="min-w-0 flex-1 truncate">Paid up: {paidUp.map((p) => p.name).join(", ")}</span>
              <Link href="/owed?paid=1" className={smallButtonClass("quiet")}>
                Show
              </Link>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
