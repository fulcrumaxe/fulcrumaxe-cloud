/**
 * The catalogue of services an app may connect to. Every entry is code we review; a manifest only names a provider and some of its
 * scope ids, and everything else (where the person is sent, where a code is exchanged, which hosts the app may reach) comes from here.
 * There is deliberately no generic "any OAuth2 provider" entry: an author-chosen URL would make our servers call an address we never looked at.
 *
 * Sources (read 2026-12-12): Google and Microsoft from their OpenID discovery documents; the GitHub entry from its "Authorizing OAuth apps"
 * page; Slack from its "Installing with OAuth" page. Where a page did not say, the flag below is the conservative `false` and a comment says so.
 */

export const PROVIDER_IDS = ["google", "microsoft", "github", "slack"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

export interface CatalogueScope {
  /** What the manifest writes: a short stable id, not the provider's own string. */
  id: string;
  /** What is sent to the provider as the scope. */
  providerScope: string;
  /** Plain words shown on the consent page and in the Apps window. */
  label: string;
  /** The provider requires a security assessment of the client owner for this scope (Google's restricted scopes). */
  restricted: boolean;
  /** Exact API hosts an app needs to use this scope. They join the install's egress. */
  hosts: readonly string[];
}

export interface CatalogueProvider {
  id: ProviderId;
  /** The name a person knows it by. */
  name: string;
  authorizeUrl: string;
  tokenUrl: string;
  /** Where a stored grant is revoked on uninstall; null when the provider has no such call (we delete our copy and say so). */
  revoke: { url: string; method: "POST" | "DELETE" } | null;
  /** The provider accepts PKCE S256. */
  pkce: boolean;
  /** The provider sends `iss` on the callback, so it can be checked against mix-up attacks. */
  sendsIss: boolean;
  /** A refresh may ask for fewer scopes than the grant. */
  downscopeAtRefresh: boolean;
  scopes: readonly CatalogueScope[];
}

const s = (id: string, providerScope: string, label: string, hosts: readonly string[], restricted = false): CatalogueScope => ({ id, providerScope, label, restricted, hosts });
const G = "https://www.googleapis.com/auth/";

export const PROVIDERS: readonly CatalogueProvider[] = [
  {
    id: "google",
    name: "Google",
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    revoke: { url: "https://oauth2.googleapis.com/revoke", method: "POST" },
    pkce: true,
    sendsIss: true,
    downscopeAtRefresh: true,
    scopes: [
      s("gmail.readonly", `${G}gmail.readonly`, "read your email", ["gmail.googleapis.com"], true),
      s("gmail.send", `${G}gmail.send`, "send email as you", ["gmail.googleapis.com"], true),
      s("gmail.modify", `${G}gmail.modify`, "read, change and delete your email", ["gmail.googleapis.com"], true),
      s("calendar.readonly", `${G}calendar.readonly`, "read your calendars", ["www.googleapis.com"]),
      s("calendar.events", `${G}calendar.events`, "read and change events on your calendars", ["www.googleapis.com"]),
      s("drive.file", `${G}drive.file`, "read and change the Drive files this app creates or you open with it", ["www.googleapis.com"]),
    ],
  },
  {
    id: "microsoft",
    name: "Microsoft",
    authorizeUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    tokenUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    // The discovery document lists no revocation endpoint: we delete our copy and point the person at their Microsoft consent page.
    revoke: null,
    pkce: true,
    sendsIss: false,
    downscopeAtRefresh: true,
    scopes: [
      s("mail.read", "Mail.Read", "read your email", ["graph.microsoft.com"]),
      s("mail.send", "Mail.Send", "send email as you", ["graph.microsoft.com"]),
      s("calendars.readwrite", "Calendars.ReadWrite", "read and change your calendars", ["graph.microsoft.com"]),
    ],
  },
  {
    id: "github",
    name: "GitHub",
    authorizeUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    // The page read for this entry names no revoke call. FA-26 must cite the REST reference for "delete an app authorization" before relying on this one.
    revoke: { url: "https://api.github.com/applications/{client_id}/grant", method: "DELETE" },
    pkce: true,
    sendsIss: false,
    downscopeAtRefresh: false,
    scopes: [
      s("read:user", "read:user", "read your profile", ["api.github.com"]),
      s("repo", "repo", "read and change your repositories, public and private", ["api.github.com"]),
      s("notifications", "notifications", "read your notifications", ["api.github.com"]),
    ],
  },
  {
    id: "slack",
    name: "Slack",
    authorizeUrl: "https://slack.com/oauth/v2/authorize",
    tokenUrl: "https://slack.com/api/oauth.v2.access",
    revoke: { url: "https://slack.com/api/auth.revoke", method: "POST" },
    // The Slack page read does not mention PKCE, so it is not assumed.
    pkce: false,
    sendsIss: false,
    downscopeAtRefresh: false,
    scopes: [
      s("chat:write", "chat:write", "post messages as the app", ["slack.com"]),
      s("channels:history", "channels:history", "read messages in public channels", ["slack.com"]),
      s("channels:read", "channels:read", "see the list of public channels", ["slack.com"]),
    ],
  },
];

const BY_ID = new Map<string, CatalogueProvider>(PROVIDERS.map((p) => [p.id, p]));

export const providerById = (id: string): CatalogueProvider | undefined => BY_ID.get(id);
export const scopeIdsOf = (id: ProviderId): [string, ...string[]] => providerById(id)!.scopes.map((x) => x.id) as [string, ...string[]];

/** What a manifest asks for from one provider. */
export interface ConnectionRequest {
  provider: string;
  scopes: readonly string[];
}

/** The API hosts the requested scopes need, sorted and unique. A name the catalogue does not know adds nothing (validation refuses it elsewhere). */
export function impliedHosts(connections: readonly ConnectionRequest[]): string[] {
  const out = new Set<string>();
  for (const c of connections) {
    for (const sc of providerById(c.provider)?.scopes ?? []) if (c.scopes.includes(sc.id)) for (const h of sc.hosts) out.add(h);
  }
  return [...out].sort();
}

/** Hosts a backend may reach: the author's own, then the implied ones not already listed. */
export function effectiveEgress(authorHosts: readonly string[], connections: readonly ConnectionRequest[]): string[] {
  const own = new Set(authorHosts);
  return [...authorHosts, ...impliedHosts(connections).filter((h) => !own.has(h))];
}

export interface ConnectionSummary {
  provider: string;
  providerName: string;
  client: string;
  scopes: { id: string; label: string; restricted: boolean }[];
  restricted: boolean;
}

/** The consent view of one request: names a person can read, never ids alone. */
export function summarize(c: ConnectionRequest & { client: string }): ConnectionSummary {
  const p = providerById(c.provider);
  const scopes = (p?.scopes ?? []).filter((x) => c.scopes.includes(x.id)).map((x) => ({ id: x.id, label: x.label, restricted: x.restricted }));
  return { provider: c.provider, providerName: p?.name ?? c.provider, client: c.client, scopes, restricted: scopes.some((x) => x.restricted) };
}
