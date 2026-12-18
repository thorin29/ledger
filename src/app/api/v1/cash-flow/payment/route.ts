import { requireDevice } from "@/server/device-auth";
import { savePayment } from "@/server/cash-flow";
import { fail, ok, readJson } from "@/server/http";
import { ValidationError } from "@/server/errors";

export const dynamic = "force-dynamic";

/** Saves a planned payment. Body: { key, cents, on } (whole payment in cents, YYYY-MM-DD); cents null clears it. */
export async function POST(request: Request) {
  try {
    await requireDevice(request);
    const b = (await readJson(request)) as Record<string, unknown>;
    if (typeof b.key !== "string") throw new ValidationError({ key: ["key is needed"] });
    if (b.cents === null) {
      await savePayment(b.key, null);
      return ok({ ok: true });
    }
    if (typeof b.cents !== "number" || !Number.isFinite(b.cents) || b.cents < 0 || typeof b.on !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(b.on))
      throw new ValidationError({ body: ["cents and on (YYYY-MM-DD) are needed"] });
    await savePayment(b.key, { cents: Math.round(b.cents), on: b.on });
    return ok({ ok: true });
  } catch (error) {
    return fail(error);
  }
}
