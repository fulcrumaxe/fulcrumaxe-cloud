import type { Pool } from 'pg';
import { withPlatformOps } from '../tenancy/withPlatformOps.js';
import type { Journey } from './journeys.js';

/**
 * D#6: the objects of its own a check that may save gets to save on: an item and a small practice picture (migration 1246), and cards to set the priority of and move
 * (migration 1263). All are rows only that run's requests can see, and the put-back removes them. Made only when a point asks for what they are for.
 */
export interface PracticeNeeds {
  item: boolean;
  wallpaper: boolean;
  /** Five cards, two Triaged and three Spec ready. */
  queue: boolean;
}

const ITEM_POINT = /\b(?:clos(?:e|es|ed|ing)|re-?open(?:s|ed|ing)?|exclud(?:e|es|ed|ing))\b/i;
const PICTURE_POINT = /\b(?:delet|remov)\w*\b.*\bwallpapers?\b|\bwallpapers?\b.*\b(?:delet|remov)\w*/is;
const QUEUE_POINT = /\b(?:priority|urgent|move[sd]? (?:up|down))\b/i;

export function practiceNeeds(journeys: readonly Journey[]): PracticeNeeds {
  return { item: journeys.some((j) => ITEM_POINT.test(j.text)), wallpaper: journeys.some((j) => PICTURE_POINT.test(j.text)), queue: journeys.some((j) => QUEUE_POINT.test(j.text)) };
}

/** The title says what the item is to whoever reads it. The verify row's id keeps two checks' items apart. */
export const practiceItemTitle = (verifyRowId: string): string => `Practice item for this check ${verifyRowId.slice(0, 8)}`;

/** The cards are titled this, then A to E. */
export const practiceCardTitle = (itemTitle: string): string => itemTitle.replace(/^Practice item for this check/, 'Practice card');

export const PRACTICE_PICTURE_LABEL = 'Practice picture for this check';

/** A plain blue 256 by 256 PNG, the smallest the collection takes. */
const PICTURE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAQAAAAEACAIAAADTED8xAAACAElEQVR42u3TQQ0AAAjEsNOFKFzhkzcaaFIFS5bqgbciAQYAA4ABwABgADAAGAAMAAYAA4AB' +
  'wABgADAAGAAMAAYAA4ABwABgADAAGAAMAAYAA4ABwABgADAAGAAMAAYAA4ABwABgADAAGAAMAAYAA4ABwABgADAAGAAMAAYAA4ABMIAKGAAMAAYAA4ABwABg' +
  'ADAAGAAMAAYAA4ABwABgADAAGAAMAAYAA4ABwABgADAAGAAMAAYAA4ABwABgADAAGAAMAAYAA4ABwABgADAAGAAMAAYAA4ABwABgADAAGAAMAAbAAGAAMAAY' +
  'AAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAG' +
  'UAEDgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwA' +
  'BgADgAHAABgADAAGAAOAAcAAYAAwABgADAAGAAOAAcAAYAAwABgADAAGAAOAAcAAYAAwABgADAAGAAOAAcAAYAAwABgADAAGAAOAAcAAYAAwABgADAAGAAOA' +
  'AcAAYAAwAFwL9AkThGAmm48AAAAASUVORK5CYII=',
  'base64',
);

/** Makes what `needs` asks for, once per run. A run that is over or already put back gets nothing. */
export async function createPracticeObjects(platformOpsPool: Pool, runId: string, repoId: string, itemTitle: string, needs: PracticeNeeds): Promise<void> {
  if (!needs.item && !needs.wallpaper && !needs.queue) return;
  await withPlatformOps(platformOpsPool, async (client) => {
    // The single item first: the function that makes it takes any item the run already has for it.
    if (needs.item || needs.wallpaper) await client.query('SELECT verify_practice_create($1::uuid, $2::uuid, $3, $4)', [runId, repoId, needs.item ? itemTitle : null, needs.wallpaper ? PICTURE : null]);
    if (needs.queue) await client.query('SELECT verify_practice_queue($1::uuid, $2)', [runId, practiceCardTitle(itemTitle)]);
  });
}
