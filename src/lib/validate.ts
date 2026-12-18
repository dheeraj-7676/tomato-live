import { z } from "zod";
import { badRequest } from "./errors.js";

/** Parse with zod; on failure throw a VALIDATION_ERROR listing each bad field. */
export function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const r = schema.safeParse(data ?? {});
  if (!r.success) {
    throw badRequest(
      "Request validation failed",
      r.error.issues.map((i) => ({ path: i.path.join(".") || "(root)", message: i.message })),
    );
  }
  return r.data;
}

export const uuid = z.string().uuid({ message: "must be a UUID" });
export const lat = z.coerce.number().min(-90).max(90);
export const lng = z.coerce.number().min(-180).max(180);
export const idParam = z.object({ id: uuid });
