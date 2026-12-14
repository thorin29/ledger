/** Cash Flow: checking now and everything coming out and in, a few paychecks out (src/server/payments.ts). */

import { paymentsView } from "@/server/payments";
import { cushionSetting } from "@/server/envelopes";
import { requireUser } from "@/server/auth";
import { CashFlow } from "./flow";
import { listSetAsides } from "@/server/set-aside";

export const dynamic = "force-dynamic";

export default async function CashFlowPage() {
  await requireUser();
  const [v, cushion, setAsides] = await Promise.all([paymentsView({ throughDays: 75 }), cushionSetting(), listSetAsides()]);
  return (
    <div className="mx-auto max-w-[90rem]">
      <h1 className="mb-5 font-heading text-[28px] font-bold tracking-tight">Cash Flow</h1>
      <CashFlow v={v} cushionCents={cushion} setAsides={setAsides} />
    </div>
  );
}
