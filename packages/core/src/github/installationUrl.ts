/**
 * GitHub's own settings page for one App installation. A personal installation lives under the person's settings, an
 * organisation's under the organisation's. With no owner known, the list of the person's installations is the nearest page.
 * One builder, so every place that sends a person to GitHub to manage or uninstall an App uses the same links.
 */
export function installationSettingsUrl(a: { type: "User" | "Organization"; login: string; installationId: number | string }): string {
  const id = encodeURIComponent(String(a.installationId));
  return a.type === "User"
    ? `https://github.com/settings/installations/${id}`
    : `https://github.com/organizations/${encodeURIComponent(a.login)}/settings/installations/${id}`;
}

export const INSTALLATIONS_LIST_URL = "https://github.com/settings/installations";
