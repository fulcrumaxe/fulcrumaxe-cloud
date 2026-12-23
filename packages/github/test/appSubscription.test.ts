import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { HANDLED_EVENT_NAMES } from '../src/eventMapper.js';
// @ts-expect-error plain JS module, no declarations
import { APP_SUBSCRIPTIONS, subscriptionGaps } from '../src/appSubscription.js';

const modulePath = fileURLToPath(new URL('../src/appSubscription.js', import.meta.url));

describe('appSubscription.js', () => {
  it('loads under plain node with no workspace dependencies', () => {
    const out = execFileSync(
      process.execPath,
      [
        '-e',
        `import(${JSON.stringify(pathToFileURL(modulePath).href)}).then((m) => {
          process.stdout.write(JSON.stringify({ kinds: Object.keys(m.APP_SUBSCRIPTIONS), frozen: Object.isFrozen(m.APP_SUBSCRIPTIONS) }));
        })`,
      ],
      { cwd: '/', encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } },
    );
    const parsed = JSON.parse(out) as { kinds: string[]; frozen: boolean };
    expect(parsed.frozen).toBe(true);
    expect(parsed.kinds.sort()).toEqual(['sitekit', 'team', 'team_readonly']);
  });

  describe('APP_SUBSCRIPTIONS', () => {
    it('team: every handled event except the two installation-prefixed ones', () => {
      const handled = HANDLED_EVENT_NAMES.filter((e) => !e.startsWith('installation'));
      expect([...APP_SUBSCRIPTIONS.team.events].sort()).toEqual([...handled].sort());
    });

    it('team_readonly and sitekit take no events', () => {
      expect(APP_SUBSCRIPTIONS.team_readonly.events).toEqual([]);
      expect(APP_SUBSCRIPTIONS.sitekit.events).toEqual([]);
    });

    it('team_readonly: the manifest\'s five read permissions', () => {
      expect(APP_SUBSCRIPTIONS.team_readonly.permissions).toEqual({
        metadata: 'read', contents: 'read', issues: 'read', pull_requests: 'read', discussions: 'read',
      });
    });

    it('sitekit: the sitekit_read set (metadata, contents, both read)', () => {
      expect(APP_SUBSCRIPTIONS.sitekit.permissions).toEqual({ metadata: 'read', contents: 'read' });
    });
  });

  describe('subscriptionGaps', () => {
    const fullTeamBody = () => ({
      events: [...APP_SUBSCRIPTIONS.team.events],
      permissions: { ...APP_SUBSCRIPTIONS.team.permissions },
    });

    it('a team body missing check_run, check_suite and status names exactly those three, in table order', () => {
      const body = fullTeamBody();
      body.events = body.events.filter((e) => !['check_run', 'check_suite', 'status'].includes(e));
      const gaps = subscriptionGaps('team', body);
      expect(gaps.missingEvents).toEqual(['check_run', 'check_suite', 'status']);
      expect(gaps.missingPermissions).toEqual([]);
      expect(gaps.unreadable).toEqual([]);
    });

    it('a team body with every expected event and permission, one permission at write where read is expected, is clean', () => {
      const body = fullTeamBody();
      body.permissions.checks = 'write'; // expected 'read'; 'write' satisfies it
      const gaps = subscriptionGaps('team', body);
      expect(gaps).toEqual({ missingEvents: [], missingPermissions: [], unreadable: [] });
    });

    it('events subscribed beyond the expected set are not findings', () => {
      const body = fullTeamBody();
      body.events.push('ping', 'installation');
      const gaps = subscriptionGaps('team', body);
      expect(gaps.missingEvents).toEqual([]);
    });

    it('permissions beyond the expected set are not findings', () => {
      const body = fullTeamBody();
      (body.permissions as Record<string, string>).organization_administration = 'read';
      const gaps = subscriptionGaps('team', body);
      expect(gaps.missingPermissions).toEqual([]);
    });

    it.each(['team_readonly', 'sitekit'] as const)('%s with events: [] has no missing events', (kind) => {
      const gaps = subscriptionGaps(kind, { events: [], permissions: { ...APP_SUBSCRIPTIONS[kind].permissions } });
      expect(gaps.missingEvents).toEqual([]);
    });

    it('a missing or weaker permission is named: absent, and a weaker level than required', () => {
      const body = fullTeamBody();
      delete (body.permissions as Partial<typeof body.permissions>).administration;
      body.permissions.checks = 'read'; // required is also 'read': fine
      body.permissions.contents = 'read'; // required 'write': weaker, so missing
      body.permissions.discussions = 'read'; // required 'write'
      body.permissions.statuses = 'read'; // required 'write'
      const gaps = subscriptionGaps('team', body);
      expect(gaps.missingPermissions).toEqual(['contents', 'discussions', 'statuses', 'administration']);
    });

    it('a body whose events is absent reports "events" in unreadable and claims no missing events', () => {
      const gaps = subscriptionGaps('team', { permissions: { ...APP_SUBSCRIPTIONS.team.permissions } });
      expect(gaps.unreadable).toContain('events');
      expect(gaps.missingEvents).toEqual([]);
    });

    it('a body whose events is not an array reports "events" in unreadable and claims no missing events', () => {
      const gaps = subscriptionGaps('team', { events: 'check_run', permissions: { ...APP_SUBSCRIPTIONS.team.permissions } });
      expect(gaps.unreadable).toContain('events');
      expect(gaps.missingEvents).toEqual([]);
    });

    it('a body whose permissions is absent or not an object reports "permissions" in unreadable and claims no missing permissions', () => {
      const a = subscriptionGaps('team', { events: [...APP_SUBSCRIPTIONS.team.events] });
      expect(a.unreadable).toContain('permissions');
      expect(a.missingPermissions).toEqual([]);
      const b = subscriptionGaps('team', { events: [...APP_SUBSCRIPTIONS.team.events], permissions: ['metadata'] });
      expect(b.unreadable).toContain('permissions');
      expect(b.missingPermissions).toEqual([]);
    });

    it('an unparseable body (null, a string, undefined) never throws and reports both unreadable', () => {
      for (const body of [null, undefined, 'nope', 42]) {
        const gaps = subscriptionGaps('team', body);
        expect(gaps).toEqual({ missingEvents: [], missingPermissions: [], unreadable: ['events', 'permissions'] });
      }
    });

    it('an unknown kind returns three empty arrays', () => {
      expect(subscriptionGaps('nonexistent', { events: [], permissions: {} })).toEqual({ missingEvents: [], missingPermissions: [], unreadable: [] });
    });

    it.each(['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty'])(
      'an Object.prototype member name used as kind (%s) is still an unknown kind, not a crash',
      (kind) => {
        expect(subscriptionGaps(kind, { events: [], permissions: {} })).toEqual({ missingEvents: [], missingPermissions: [], unreadable: [] });
      },
    );
  });
});
