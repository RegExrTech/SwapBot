"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const strict_1 = __importDefault(require("node:assert/strict"));
const node_test_1 = require("node:test");
const trust_1 = require("../core/trust");
const fakes_1 = require("./fakes");
(0, node_test_1.describe)('trusted subreddits (edited as one list from the hub mod menu)', () => {
    (0, node_test_1.it)('shows the current list and replaces it with the edited one', async () => {
        const world = (0, fakes_1.createWorld)();
        const hub = () => (0, fakes_1.installation)(world, 'RegExrSwapBot');
        strict_1.default.equal(await (0, trust_1.trustedSubredditsText)(hub()), '');
        strict_1.default.equal(await hub().registry.isTrusted('knife_swap'), false);
        strict_1.default.equal(await (0, trust_1.replaceTrustedSubreddits)(hub(), 'r/Knife_Swap\nedcexchange, r/EDCexchange\n', 'modone'), 'Added r/edcexchange, r/knife_swap.');
        strict_1.default.equal(await hub().registry.isTrusted('knife_swap'), true);
        strict_1.default.equal(await (0, trust_1.trustedSubredditsText)(hub()), 'edcexchange\nknife_swap');
        // The edited text is the whole list: missing entries are removed.
        strict_1.default.equal(await (0, trust_1.replaceTrustedSubreddits)(hub(), 'knife_swap\ndroneswap', 'modone'), 'Added r/droneswap. Removed r/edcexchange.');
        strict_1.default.equal(await hub().registry.isTrusted('edcexchange'), false);
        strict_1.default.equal(await (0, trust_1.replaceTrustedSubreddits)(hub(), 'droneswap\nknife_swap', 'modone'), 'No changes.');
        strict_1.default.match(await (0, trust_1.replaceTrustedSubreddits)(hub(), 'knife_swap\nnot a sub!\n*', 'modone'), /^Not valid subreddit names: not a sub!, \*\. Nothing was changed\./);
        strict_1.default.equal(await (0, trust_1.trustedSubredditsText)(hub()), 'droneswap\nknife_swap');
        // An empty list clears it (the hub itself stays trusted).
        strict_1.default.equal(await (0, trust_1.replaceTrustedSubreddits)(hub(), '', 'modone'), 'Removed r/droneswap, r/knife_swap.');
        strict_1.default.equal(await hub().registry.isTrusted('regexrswapbot'), true);
    });
    (0, node_test_1.it)('explains what the list does not cover', async () => {
        const world = (0, fakes_1.createWorld)();
        world.globalSettings = { trustedSubreddits: 'test_sub' };
        const hub = () => (0, fakes_1.installation)(world, 'RegExrSwapBot');
        strict_1.default.equal(await (0, trust_1.describeTrustedSubreddits)(hub()), 'r/regexrswapbot is always trusted. Also trusted through the trustedSubreddits app setting (only the developer can change it): r/test_sub.');
        strict_1.default.equal(await hub().registry.isTrusted('test_sub'), true);
    });
});
