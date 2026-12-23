// The per-App-kind table of GitHub webhook event subscriptions and repository permissions each of our
// three Apps must hold, and the pure comparator that reads a live `GET /app` (or `GET /apps/{slug}`) body
// against it. Plain ESM, only a relative import of handledEventNames.js (also import-free), so bare `node`
// can import this module by relative path without pulling in the workspace's dependencies.
import { HANDLED_EVENT_NAMES } from './handledEventNames.js';

/** `read < write < admin`: a permission GitHub reports at a higher level than required still satisfies it. */
const PERMISSION_RANK = Object.freeze({ read: 1, write: 2, admin: 3 });

/**
 * `team`'s events are every handled event except the two `installation`-prefixed ones, which GitHub always sends
 * regardless of subscription. `team_readonly` and `sitekit` take no events; their permissions are the manifest's
 * five reads and `installationToken.ts`'s `sitekit_read` set. Each permission level must be at least what any token
 * of that kind asks for; `test/appSubscriptionFloor.test.ts` derives that floor from the mint itself.
 */
export const APP_SUBSCRIPTIONS = Object.freeze({
  team: Object.freeze({
    events: Object.freeze(HANDLED_EVENT_NAMES.filter((name) => !name.startsWith('installation'))),
    permissions: Object.freeze({
      metadata: 'read',
      contents: 'write',
      pull_requests: 'write',
      issues: 'write',
      discussions: 'write',
      checks: 'read',
      statuses: 'write',
      administration: 'read',
    }),
  }),
  team_readonly: Object.freeze({
    events: Object.freeze([]),
    permissions: Object.freeze({ metadata: 'read', contents: 'read', issues: 'read', pull_requests: 'read', discussions: 'read' }),
  }),
  sitekit: Object.freeze({
    events: Object.freeze([]),
    permissions: Object.freeze({ metadata: 'read', contents: 'read' }),
  }),
});

/** `appBody.events`, read only when it is actually an array; otherwise null, never guessed. */
function readEvents(appBody) {
  return appBody && typeof appBody === 'object' && Array.isArray(appBody.events) ? appBody.events : null;
}

/** `appBody.permissions`, read only when it is a plain object; otherwise null, never guessed. */
function readPermissions(appBody) {
  return appBody && typeof appBody === 'object' && appBody.permissions !== null && typeof appBody.permissions === 'object' && !Array.isArray(appBody.permissions)
    ? appBody.permissions
    : null;
}

/**
 * Compares a live App body against `kind`'s expected subscription (`APP_SUBSCRIPTIONS`). Pure, and reads the
 * `unknown` body defensively, the same way `githubInstallations.ts` already reads `slug`: a shape it cannot parse
 * is named in `unreadable`, never read as "everything is missing". An unknown kind, or a shape with nothing
 * missing, answers with three empty arrays.
 * @param {string} kind
 * @param {unknown} appBody
 * @returns {{ missingEvents: string[], missingPermissions: string[], unreadable: string[] }}
 */
export function subscriptionGaps(kind, appBody) {
  const expected = Object.prototype.hasOwnProperty.call(APP_SUBSCRIPTIONS, kind) ? APP_SUBSCRIPTIONS[kind] : undefined;
  if (!expected) return { missingEvents: [], missingPermissions: [], unreadable: [] };

  const unreadable = [];
  const events = readEvents(appBody);
  if (events === null) unreadable.push('events');
  const permissions = readPermissions(appBody);
  if (permissions === null) unreadable.push('permissions');

  const missingEvents = events === null ? [] : expected.events.filter((name) => !events.includes(name));
  const missingPermissions =
    permissions === null
      ? []
      : Object.entries(expected.permissions)
          .filter(([name, required]) => {
            const have = permissions[name];
            const haveRank = typeof have === 'string' ? PERMISSION_RANK[have] : undefined;
            const needRank = PERMISSION_RANK[required];
            return haveRank === undefined || needRank === undefined || haveRank < needRank;
          })
          .map(([name]) => name);

  return { missingEvents, missingPermissions, unreadable };
}
