"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const strict_1 = __importDefault(require("node:assert/strict"));
const node_test_1 = require("node:test");
const admins_1 = require("../core/admins");
const fakes_1 = require("./fakes");
(0, node_test_1.describe)('DM command admins (edited as one list from the hub mod menu)', () => {
    (0, node_test_1.it)('shows the current admins and replaces them with the edited list', async () => {
        const world = (0, fakes_1.createWorld)();
        const hub = () => (0, fakes_1.installation)(world, 'RegExrSwapBot');
        strict_1.default.equal(await (0, admins_1.dmAdminsText)(hub()), '');
        strict_1.default.equal(await (0, admins_1.replaceDmAdmins)(hub(), 'u/ModOne r/knife_swap, r/EDCexchange\n\nmodtwo droneswap', 'regexr'), 'Added u/modone (r/knife_swap), u/modone (r/edcexchange), u/modtwo (r/droneswap).');
        strict_1.default.equal(await (0, admins_1.isDmAdmin)(world.kv, 'modone', 'knife_swap'), true);
        strict_1.default.equal(await (0, admins_1.isDmAdmin)(world.kv, 'modone', 'droneswap'), false);
        strict_1.default.deepEqual(await (0, admins_1.dmAdminSubreddits)(world.kv, 'ModOne'), ['edcexchange', 'knife_swap']);
        strict_1.default.equal(await (0, admins_1.dmAdminsText)(hub()), 'u/modone r/edcexchange r/knife_swap\nu/modtwo r/droneswap');
        // The edited text is the whole list: missing assignments are removed.
        strict_1.default.equal(await (0, admins_1.replaceDmAdmins)(hub(), 'u/modone r/edcexchange\nu/modtwo r/droneswap r/knife_swap', 'regexr'), 'Added u/modtwo (r/knife_swap). Removed u/modone (r/knife_swap).');
        strict_1.default.deepEqual(await (0, admins_1.listDmAdmins)(world.kv), [
            { user: 'modone', sub: 'edcexchange' },
            { user: 'modtwo', sub: 'droneswap' },
            { user: 'modtwo', sub: 'knife_swap' },
        ]);
        // Submitting the pre-filled text unchanged changes nothing.
        strict_1.default.equal(await (0, admins_1.replaceDmAdmins)(hub(), await (0, admins_1.dmAdminsText)(hub()), 'regexr'), 'No changes.');
        strict_1.default.equal((0, admins_1.describeSuperAdmins)(hub()), 'Super admins (an app setting) can run commands for every subreddit: u/regexr.');
    });
    (0, node_test_1.it)('rejects malformed lines without changing anything', async () => {
        const world = (0, fakes_1.createWorld)();
        const hub = () => (0, fakes_1.installation)(world, 'RegExrSwapBot');
        await (0, admins_1.replaceDmAdmins)(hub(), 'u/modone r/knife_swap', 'regexr');
        strict_1.default.match(await (0, admins_1.replaceDmAdmins)(hub(), 'u/modone', 'regexr'), /^No subreddit is listed after u\/modone\. Nothing was changed\./);
        strict_1.default.match(await (0, admins_1.replaceDmAdmins)(hub(), 'u/modone r/*', 'regexr'), /"r\/\*" is not a valid subreddit name/);
        strict_1.default.match(await (0, admins_1.replaceDmAdmins)(hub(), 'not!a!user r/knife_swap', 'regexr'), /"not!a!user" is not a valid username/);
        strict_1.default.deepEqual(await (0, admins_1.listDmAdmins)(world.kv), [{ user: 'modone', sub: 'knife_swap' }]);
    });
});
