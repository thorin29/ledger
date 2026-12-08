/** Cash Plan: checking now and everything coming out and in, a few paychecks out (src/server/payments.ts). */

import { paymentsView } from "@/server/payments";
import { cushionSetting } from "@/server/envelopes";
import { requireUser } from "@/server/auth";
import { CashPlan } from "./plan";
import { listSetAsides } from "@/server/set-aside";

export const dynamic = "force-dynamic";

export default async function CashPlanPage() {
  await requireUser();
  const [v, cushion, setAsides] = await Promise.all([paymentsView({ throughDays: 75 }), cushionSetting(), listSetAsides()]);
  return (
    <div className="mx-auto max-w-[90rem]">
      <h1 className="mb-5 font-heading text-[28px] font-bold tracking-tight">Cash Plan</h1>
      <CashPlan v={v} cushionCents={cushion} setAsides={setAsides} />
    </div>
  );
}
