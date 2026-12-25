import { describe, expect, it } from 'vitest';
import { needsBillingPage } from '../src/verify/billing.js';
import { approvalPoints, planJourneys, personPointTexts } from '../src/verify/journeys.js';
import { personWhy } from '../src/verify/why.js';

const looked = [
  'Opening Budget & Billing, the "This month" section reads "Month starting Nov 1, 2026."',
  'Budget & Billing lists that breakdown under the totals',
  'On the billing page, a run on your own plan shows its count',
  'Open Budget and Billing and read the spend line',
  'The billing page shows an error line when usage cannot be read',
  'The totals of Budget & Billing include the breakdown',
  'Budget & Billing now lists the refunds',
  'Budget & Billing has a Refunds table',
  'Click Budget & Billing: the month line is shown',
  "Budget & Billing's month line reads the month",
  'Under Budget & Billing, the month line names the plan',
  'Open "Budget & Billing" and read the month line',
  // Comparing needs the billing page opened, so a person.
  'The item card shows the same total as in Budget & Billing',
];

const elsewhere = [
  "The change doesn't change billing",
  'A link to billing appears in the menu',
  'The menu shows a Budget & Billing link',
  'The Settings window has a button that opens billing help',
  'The card shows the billing limit of the item',
  'Without opening Budget & Billing, the card shows the amount spent',
  'GET /api/v1/usage returns the breakdown',
  'The list says when there are no runs',
  'The run card says "Raise the limit in Budget & Billing"',
  'The banner reads “Open Budget & Billing to add a card”',
];

describe('a point that has to be looked at on the billing page', () => {
  it.each(looked)('goes to a person: %s', (text) => expect(needsBillingPage(text)).toBe(true));
  it.each(elsewhere)('stays with the check: %s', (text) => expect(needsBillingPage(text)).toBe(false));
  it('is also known by the app it starts in', () => expect(needsBillingPage('The date reads the same', 'budget-billing')).toBe(true));
});

const spec = [
  '1. [ui] [changes: nothing] [start: budget-billing] The date is the same for everyone',
  '2. [ui] [changes: nothing] Open Budget & Billing and read the month line',
  '3. [ui] [changes: nothing] A link to billing appears in the menu',
  "4. [ui] [changes: theme] Choosing a theme doesn't change billing",
].join('\n');

describe('planning a sandbox check', () => {
  it('leaves the billing points to a person, with the page named, and keeps the others', () => {
    const plan = planJourneys({ specBody: spec, standing: [], billingClosed: true });
    expect(plan.journeys.map((j) => j.id)).toEqual(['c3', 'c4']);
    expect(plan.personCriteria).toEqual([1, 2]);
    const points = personPointTexts(spec, plan.personCriteria, true);
    expect(points.map((p) => p.why)).toEqual(['billing', 'billing']);
    expect(points[1]!.text).toContain('read the month line');
    expect(personWhy(2, points[1]!.why)).toBe('A person has to look: it is about what the Budget & Billing page shows, and the check cannot open that page.');
  });

  it('lists the same points as a person\'s to whoever approves', () => {
    expect(approvalPoints(spec, true)).toMatchObject({ total: 4, browser: 2, person: [{ n: 1, why: 'billing' }, { n: 2, why: 'billing' }] });
    expect(approvalPoints(spec)).toMatchObject({ total: 4, browser: 4, person: [] });
  });

  it.each(['Open Budget & Billing and read the month line', 'On the billing page, the month line was missing', ''])('keeps a billing point with the person when an earlier check carried it: %s', (text) => {
    const plan = planJourneys({ specBody: spec, standing: [], billingClosed: true, carried: [{ id: 'c2', text }] });
    expect(plan.journeys.map((j) => j.id)).toEqual(['c3', 'c4']);
    expect(plan.personCriteria).toEqual([1, 2]);
  });

  it('changes nothing for a check that can open billing', () => {
    const plan = planJourneys({ specBody: spec, standing: [] });
    expect(plan.journeys.map((j) => j.id)).toEqual(['c1', 'c2', 'c3', 'c4']);
    expect(plan.personCriteria).toEqual([]);
  });
});
