/**
 * D#6 (M4): what has to be set for a machine licence to be for sale. Anything missing or unreadable means that kind is not offered: no session is made, so no money can come in that would not
 * become a licence. In particular both the secret key and the webhook secret are needed, since the licence is given by the webhook. Values are never logged or echoed.
 */
export type MachineLicenceKind = 'personal' | 'business';

export const STRIPE_PRICE_ID_MACHINE_ENV_VAR: Record<MachineLicenceKind, string> = {
  personal: 'STRIPE_PRICE_ID_MACHINE_PERSONAL',
  business: 'STRIPE_PRICE_ID_MACHINE_BUSINESS',
};
/** How many people a business licence includes. A personal one is one person's. */
export const MACHINE_BUSINESS_PEOPLE_ENV_VAR = 'MACHINE_LICENCE_BUSINESS_PEOPLE';
/** The most people a server can be made for (the create request's own limit). */
const MOST_PEOPLE = 100;

export interface MachineLicenceOffer {
  priceId: string;
  people: number;
}

/** Every price id set for a licence, also the ones no longer sold: a late payment for one of them is still ours. */
export const machinePriceIds = (env: NodeJS.ProcessEnv = process.env): string[] =>
  Object.values(STRIPE_PRICE_ID_MACHINE_ENV_VAR).flatMap((name) => (env[name] ?? '').split(',').map((id) => id.trim()).filter(Boolean));

export function machineLicenceOffer(kind: MachineLicenceKind, env: NodeJS.ProcessEnv = process.env): MachineLicenceOffer | null {
  if (!env.STRIPE_SECRET_KEY?.trim() || !env.STRIPE_WEBHOOK_SECRET?.trim() || !env.APP_ORIGIN?.trim()) return null;
  // A comma-separated list like the other price settings: the first is the one sold.
  const priceId = (env[STRIPE_PRICE_ID_MACHINE_ENV_VAR[kind]] ?? '').split(',')[0]!.trim();
  if (!/^price_[A-Za-z0-9]+$/.test(priceId)) return null;
  if (kind === 'personal') return { priceId, people: 1 };
  const set = (env[MACHINE_BUSINESS_PEOPLE_ENV_VAR] ?? '').trim();
  const people = /^[1-9][0-9]{0,2}$/.test(set) ? Number(set) : 0;
  return people >= 1 && people <= MOST_PEOPLE ? { priceId, people } : null;
}
