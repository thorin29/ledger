import { requireDevice } from "@/server/device-auth";
import { unmarkPaid } from "@/server/owed";
import { fail, ok, readJson } from "@/server/http";
import { ValidationError } from "@/server/errors";

export const dynamic = "force-dynamic";

/** Undo for Mark paid: reopens the charges marked paid together. Body: { settleId }. */
export async function POST(request: Request) {
  try {
    await requireDevice(request);
    const b = (await readJson(request)) as Record<string, unknown>;
    if (typeof b.settleId !== "string") throw new ValidationError({ settleId: ["A settle id"] });
    await unmarkPaid(b.settleId);
    return ok({ ok: true });
  } catch (error) {
    return fail(error);
  }
}
