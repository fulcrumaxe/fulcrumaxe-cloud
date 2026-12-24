/**
 * D#6 P2: the route list the sandbox firewall is built from, derived from the verify classes on every call so there is no second list to keep.
 * `@fx/runner` turns it into request matchers (`buildVerifyFirewallPolicy`). `open` means the firewall may add the sign-in to that method and
 * path; every other entry is there so that a refused route can be kept from matching an allowed pattern. A route with no class is `refuse`.
 */
import { ROUTES } from "./routes/index.js";
import { VERIFY_ROUTE_FILE_CLASSES, verifyClassOfOperation, verifySavesOn, type VerifyClass, type VerifyRoute } from "./verifyClasses.js";

export interface VerifyFirewallRoute {
  method: string;
  /** With the folder names Next uses: `/api/v1/runs/[id]`. */
  path: string;
  open: boolean;
}

/** The shell paths the app's middleware rewrites to `/api/shell/session` (apps/web/lib/shell/shell-paths.ts; a test holds the two together). */
export const VERIFY_SHELL_ALIASES = ["/api/cloud/auth/me", "/api/profile", "/api/entitlements/me", "/api/preferences"] as const;
/** One rewritten path stays closed: the plan list is money figures, which a verification session does not read. */
export const VERIFY_SHELL_WITHHELD = "/api/plans";
const SHELL_ROUTE = "/api/shell/session";

/** `reversible` is open only where a check may save (`verifySavesOn`). */
const isOpen = (cls: VerifyClass | undefined): boolean => cls === "allow_read" || cls === "allow_unsaved" || (cls === "reversible" && verifySavesOn());
const shape = (path: string): string => path.replace(/\[[^/]+\]/g, "[]");

export function verifyFirewallRoutes(
  registry: readonly VerifyRoute[] = ROUTES,
  files: ReadonlyMap<string, VerifyClass> = VERIFY_ROUTE_FILE_CLASSES,
): VerifyFirewallRoute[] {
  const out: VerifyFirewallRoute[] = [...files].map(([key, cls]) => {
    const [method, path] = key.split(" ") as [string, string];
    return { method, path, open: isOpen(cls) };
  });
  // A route file is served instead of the `/api/v1` catch-all, for every method: its classes govern that path.
  const ownFile = new Set(out.map((r) => shape(r.path)));
  for (const route of registry) {
    const path = route.path.replace(/\{(\w+)\}/g, "[$1]");
    if (!ownFile.has(shape(path))) out.push({ method: route.method, path, open: isOpen(verifyClassOfOperation(route)) });
  }
  // The browser asks for these by their public names. Of the writes only the preferences call is one: it stores nothing.
  if (isOpen(files.get(`GET ${SHELL_ROUTE}`))) out.push(...VERIFY_SHELL_ALIASES.map((path) => ({ method: "GET", path, open: true })));
  out.push({ method: "GET", path: VERIFY_SHELL_WITHHELD, open: false });
  if (isOpen(files.get(`POST ${SHELL_ROUTE}`))) out.push({ method: "POST", path: "/api/preferences", open: true });
  return out;
}
