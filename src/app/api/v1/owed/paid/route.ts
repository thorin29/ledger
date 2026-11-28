import { requireDevice } from "@/server/device-auth";
import { markPaid } from "@/server/owed";
import { fail, ok, readJson } from "@/server/http";
import { ValidationError } from "@/server/errors";

export const dynamic = "force-dynamic";

/** Marks charges paid without a payment back. Body: { personId, chargeKeys: string[], note? }. */
export async function POST(request: Request) {
  try {
    await requireDevice(request);
    const b = (await readJson(request)) as Record<string, unknown>;
    if (typeof b.personId !== "string" || !Array.isArray(b.chargeKeys) || b.chargeKeys.some((k) => typeof k !== "string"))
      throw new ValidationError({ body: ["personId and chargeKeys are needed"] });
    await markPaid(b.personId, b.chargeKeys as string[], b.note);
    return ok({ ok: true });
  } catch (error) {
    return fail(error);
  }
}
