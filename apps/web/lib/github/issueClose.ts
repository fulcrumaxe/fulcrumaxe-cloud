import type { IssueCloseOpen } from "@fx/worker";
import { openInstallationHttp } from "./installationHttp";

/**
 * The GitHub client the branch cleanup sweep closes a merged paired item's own private issue with (packages/worker/src/privateIssueClose.ts): the
 * `item_issue_close` installation client, whose token holds `issues: write` on the one repository and whose allowlist is reading one issue and closing it.
 */
export function createIssueCloseOpener(open: typeof openInstallationHttp = openInstallationHttp): IssueCloseOpen {
  return async (target) => {
    const http = await open("item_issue_close", target);
    return { request: (req) => http.request(req), close: async () => { await http.close?.(); } };
  };
}
