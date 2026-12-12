import { z } from "zod";
import { PROVIDER_IDS } from "@fx/app-connections";
import { manifestSchema } from "./manifest.js";

/** The manifest as a standalone JSON Schema (draft 2020-12), with a title. */
export function manifestJsonSchema(): Record<string, unknown> {
  const s = z.toJSONSchema(manifestSchema, { target: "draft-2020-12", io: "input" }) as Record<string, unknown>;
  const props = s.properties as Record<string, Record<string, unknown>>;
  props.scopes!.uniqueItems = true;
  const b = props.backend!.properties as Record<string, Record<string, unknown>>;
  for (const k of ["egress", "egress_from_secret"]) b[k]!.uniqueItems = true;
  // "A provider may appear once" is a rule about a property of the items, which uniqueItems cannot say: one `contains` per provider, at most once.
  const conns = props.connections!;
  for (const alt of (conns.items as { anyOf: { properties: Record<string, Record<string, unknown>> }[] }).anyOf) alt.properties.scopes!.uniqueItems = true;
  conns.allOf = PROVIDER_IDS.map((p) => ({ contains: { type: "object", properties: { provider: { const: p } }, required: ["provider"] }, minContains: 0, maxContains: 1 }));
  // Cross-field: a non-empty connections list needs a backend (zod: connections_need_backend).
  const withConns = { if: { required: ["connections"], properties: { connections: { minItems: 1 } } }, then: { required: ["backend"] } };
  return { ...s, ...withConns, title: "Workspace app manifest" };
}
