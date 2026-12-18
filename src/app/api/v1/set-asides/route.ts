import { requireDevice } from "@/server/device-auth";
import { createSetAside, listSetAsides } from "@/server/set-aside";
import { fail, ok, readJson } from "@/server/http";
import { ValidationError } from "@/server/errors";

export const dynamic = "force-dynamic";

/** Open set-asides: what's left of each and what's been spent from it. */
export async function GET(request: Request) {
  try {
    await requireDevice(request);
    return ok({ setAsides: await listSetAsides() });
  } catch (error) {
    return fail(error);
  }
}

/** Sets money aside by hand. Body: { name, cents }. */
export async function POST(request: Request) {
  try {
    await requireDevice(request);
    const b = (await readJson(request)) as Record<string, unknown>;
    if (typeof b.name !== "string" || !b.name.trim() || typeof b.cents !== "number" || !(b.cents > 0))
      throw new ValidationError({ body: ["name and cents are needed"] });
    await createSetAside({ name: b.name.trim(), cents: Math.round(b.cents) });
    return ok({ ok: true });
  } catch (error) {
    return fail(error);
  }
}
