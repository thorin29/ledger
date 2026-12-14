/** Cash Plan is now Cash Flow. */

import { redirect } from "next/navigation";

export default function CashPlanPage() {
  redirect("/cash-flow");
}
