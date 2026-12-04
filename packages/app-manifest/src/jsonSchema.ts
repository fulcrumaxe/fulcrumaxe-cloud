import { z } from "zod";
import { manifestSchema } from "./manifest.js";

/** The manifest as a standalone JSON Schema (draft 2020-12), with a title. */
export function manifestJsonSchema(): Record<string, unknown> {
  const s = z.toJSONSchema(manifestSchema, { target: "draft-2020-12", io: "input" }) as Record<string, unknown>;
  const props = s.properties as Record<string, Record<string, unknown>>;
  props.scopes!.uniqueItems = true;
  const b = props.backend!.properties as Record<string, Record<string, unknown>>;
  for (const k of ["egress", "egress_from_secret"]) b[k]!.uniqueItems = true;
  return { ...s, title: "Workspace app manifest" };
}
