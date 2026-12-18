import { requireDevice } from "@/server/device-auth";
import { phoneCashFlow } from "@/server/cash-flow";
import { fail, ok } from "@/server/http";

export const dynamic = "force-dynamic";

/** Cash Flow for the phone: three pay periods, the card payments to plan and income not counted. */
export async function GET(request: Request) {
  try {
    await requireDevice(request);
    return ok(await phoneCashFlow());
  } catch (error) {
    return fail(error);
  }
}
