import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { manifestJsonSchema } from "../src/jsonSchema.js";

const out = fileURLToPath(new URL("../app-manifest.schema.json", import.meta.url));
writeFileSync(out, `${JSON.stringify(manifestJsonSchema(), null, 2)}\n`);
console.log(`wrote ${out}`);
