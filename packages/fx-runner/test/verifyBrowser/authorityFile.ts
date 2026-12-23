import { writeFileSync } from "node:fs";
import path from "node:path";
import { generateSelfSignedCert } from "../helpers/selfSignedCert.js";
import { tempDir } from "../helpers/tempTree.js";
import { tmpRoot } from "../helpers/tmpRoot.js";

/** A stand-in for the sandbox firewall's authority file, which only a sandbox has. */
export function authorityFile(): string {
  const file = path.join(tempDir("vb-authority-", tmpRoot()), "ca.pem");
  writeFileSync(file, generateSelfSignedCert("stand-in firewall authority", 1, { ca: true }).certPem);
  return file;
}
