/**
 * Migration gate.
 *
 * Until the legacy database has been imported, recalculating anyone's flair would
 * overwrite it with a count from an (almost) empty database. So until the
 * import-complete flag exists, the bot only queues work: comments wait in the
 * pending queue, DMs stay unread and no flair or wiki page is touched. The flag
 * is set by the in-app importer when it finishes (core/importer.ts), or by a super
 * admin choosing "Start processing now" in the import form.
 */

import { keys } from '../db/keys';
import type { Services } from './services';

export async function isReady(s: Services): Promise<boolean> {
  return (await s.kv.get(keys.importComplete())) !== undefined;
}

export async function markReady(s: Services, by: string): Promise<void> {
  await s.kv.set(keys.importComplete(), JSON.stringify({ at: new Date(s.now()).toISOString(), by }));
}

export const NOT_READY_MESSAGE =
  'SwapBot is waiting for the legacy data import to finish. Please try again later.';
