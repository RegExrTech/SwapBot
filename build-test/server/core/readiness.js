"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.NOT_READY_MESSAGE = void 0;
exports.isReady = isReady;
exports.markReady = markReady;
const keys_1 = require("../db/keys");
async function isReady(s) {
    return (await s.kv.get(keys_1.keys.importComplete())) !== undefined;
}
async function markReady(s, by) {
    await s.kv.set(keys_1.keys.importComplete(), JSON.stringify({ at: new Date(s.now()).toISOString(), by }));
}
exports.NOT_READY_MESSAGE = 'SwapBot is waiting for the legacy data import to finish. Please try again later.';
