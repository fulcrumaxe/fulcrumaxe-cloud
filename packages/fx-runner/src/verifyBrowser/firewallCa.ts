import { createHash, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";

/**
 * Where a cloud sandbox keeps its firewall's authority on its own, with no private key beside it. `NODE_EXTRA_CA_CERTS` there names the whole
 * system bundle (over a hundred authorities), which must never become the exception. There is no other place to look and no fallback.
 */
export const SANDBOX_FIREWALL_CA_FILE = "/usr/local/share/ca-certificates/vercel-proxy-ca.crt";

/**
 * D#6 P2: the public key hash of the sandbox firewall's certificate authority, in the form Chromium's `--ignore-certificate-errors-spki-list`
 * takes. The file must hold exactly one certificate and it must be an authority's: a bundle would widen the exception to every key picked
 * from it, so anything else is refused.
 */
export function firewallCaSpki(file: string): string {
  let pem: string;
  try {
    pem = readFileSync(file, "utf8");
  } catch {
    throw new Error(`firewall certificate: cannot read ${file}`);
  }
  // Only the count is reported, never what the file holds.
  const blocks = pem.split("-----BEGIN ").length - 1;
  if (blocks !== 1) throw new Error(`firewall certificate: expected exactly one certificate, found ${blocks} PEM blocks`);
  const cert = new X509Certificate(pem);
  if (!cert.ca) throw new Error("firewall certificate: not a certificate authority");
  return createHash("sha256").update(cert.publicKey.export({ type: "spki", format: "der" })).digest("base64");
}
