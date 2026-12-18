import { requireDevice } from "@/server/device-auth";
import { closeSetAside } from "@/server/set-aside";
import { fail, ok, readJson } from "@/server/http";
import { ValidationError } from "@/server/errors";

export const dynamic = "force-dynamic";

/** Done with a set-aside: what's left is free again. Body: { id }. */
export async function POST(request: Request) {
  try {
    await requireDevice(request);
    const b = (await readJson(request)) as Record<string, unknown>;
    if (typeof b.id !== "string") throw new ValidationError({ id: ["id is needed"] });
    await closeSetAside(b.id);
    return ok({ ok: true });
  } catch (error) {
    return fail(error);
  }
}
