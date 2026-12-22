"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const strict_1 = __importDefault(require("node:assert/strict"));
const node_test_1 = require("node:test");
const text_1 = require("../core/text");
(0, node_test_1.describe)('normalizeCommentText', () => {
    (0, node_test_1.it)('lowercases, strips markdown escapes and normalizes /user/ links', () => {
        strict_1.default.equal((0, text_1.normalizeCommentText)('  Thanks u/Swap\\_Bot and [Bob](https://www.reddit.com/user/Bob_Smith) '), 'thanks u/swap_bot and [bob](https://www.reddit.com/u/bob_smith)');
    });
});
(0, node_test_1.describe)('extractUsernames / getUsernameFromText', () => {
    (0, node_test_1.it)('finds tags in order, including hyperlinked profiles', () => {
        strict_1.default.deepEqual((0, text_1.extractUsernames)('u/SwapBot traded with /u/alice and reddit.com/user/Bob-1'), [
            'swapbot',
            'alice',
            'bob-1',
        ]);
    });
    (0, node_test_1.it)('does not treat "menu/foo" as a tag', () => {
        strict_1.default.deepEqual((0, text_1.extractUsernames)('see the menu/foo page'), []);
    });
    (0, node_test_1.it)('skips ignored names and returns the first other user', () => {
        strict_1.default.equal((0, text_1.getUsernameFromText)('u/swapbot u/alice u/bob', ['swapbot', 'alice']), 'bob');
        strict_1.default.equal((0, text_1.getUsernameFromText)('u/swapbot u/alice', ['SwapBot', 'Alice']), '');
    });
    (0, node_test_1.it)('mentionsAny matches whole usernames only', () => {
        strict_1.default.equal((0, text_1.mentionsAny)('hey u/swapbot2', ['swapbot']), false);
        strict_1.default.equal((0, text_1.mentionsAny)('hey u/SwapBot!', ['swapbot']), true);
    });
});
(0, node_test_1.describe)('parseCommentReference', () => {
    (0, node_test_1.it)('takes the comment ID from share links, old.reddit links and bare IDs', () => {
        for (const input of [
            'https://www.reddit.com/r/DisneyPinSwap/comments/1pnx2k9/comment/nu8f3qz/?utm_source=share&utm_medium=web3x',
            'https://old.reddit.com/r/disneypinswap/comments/1pnx2k9/selling_pins/nu8f3qz/',
            '<https://reddit.com/comments/1pnx2k9/-/nu8f3qz?context=3>',
            '  nu8f3qz ',
            't1_NU8F3QZ',
        ]) {
            strict_1.default.equal((0, text_1.parseCommentReference)(input), 'nu8f3qz', input);
        }
    });
    (0, node_test_1.it)('rejects post links and other text, and recognizes short share links', () => {
        strict_1.default.equal((0, text_1.parseCommentReference)('https://www.reddit.com/r/sub/comments/1pnx2k9/title/'), undefined);
        strict_1.default.equal((0, text_1.parseCommentReference)('not a link'), undefined);
        strict_1.default.equal((0, text_1.isShortShareLink)('https://www.reddit.com/r/DisneyPinSwap/s/AbC123xyz'), true);
        strict_1.default.equal((0, text_1.isShortShareLink)('https://www.reddit.com/r/sub/comments/1pnx2k9/-/nu8f3qz'), false);
    });
});
(0, node_test_1.describe)('parseRedditLink', () => {
    (0, node_test_1.it)('parses the standard share link', () => {
        strict_1.default.deepEqual((0, text_1.parseRedditLink)('https://www.reddit.com/r/Knife_Swap/comments/abc123/my_title/def456/'), {
            subreddit: 'knife_swap',
            postId: 'abc123',
            commentId: 'def456',
        });
    });
    (0, node_test_1.it)('parses -/ links, query strings and links without a subreddit', () => {
        strict_1.default.deepEqual((0, text_1.parseRedditLink)('https://reddit.com/r/sub/comments/abc123/-/def456?context=3'), {
            subreddit: 'sub',
            postId: 'abc123',
            commentId: 'def456',
        });
        strict_1.default.deepEqual((0, text_1.parseRedditLink)('https://www.reddit.com/comments/abc123/-/def456'), {
            postId: 'abc123',
            commentId: 'def456',
        });
    });
    (0, node_test_1.it)('returns no comment ID for post links and undefined for junk', () => {
        strict_1.default.deepEqual((0, text_1.parseRedditLink)('https://www.reddit.com/r/sub/comments/abc123/title/'), {
            subreddit: 'sub',
            postId: 'abc123',
        });
        strict_1.default.equal((0, text_1.parseRedditLink)('not a link'), undefined);
    });
});
(0, node_test_1.describe)('argument parsing', () => {
    (0, node_test_1.it)('parses usernames and subreddits', () => {
        strict_1.default.equal((0, text_1.parseUsernameToken)('u/Alice'), 'alice');
        strict_1.default.equal((0, text_1.parseUsernameToken)('/u/bob_1'), 'bob_1');
        strict_1.default.equal((0, text_1.parseUsernameToken)('alice'), undefined);
        strict_1.default.equal((0, text_1.parseSubredditToken)('r/Knife_Swap'), 'knife_swap');
        strict_1.default.equal((0, text_1.parseSubredditToken)('/r/sub/'), 'sub');
        strict_1.default.equal((0, text_1.parseSubredditToken)('u/alice'), undefined);
        strict_1.default.equal((0, text_1.normalizeUsername)(' /u/Alice/ '), 'alice');
        strict_1.default.equal((0, text_1.normalizeSubreddit)('/r/Knife_Swap'), 'knife_swap');
    });
    (0, node_test_1.it)('singular only drops a trailing s', () => {
        strict_1.default.equal((0, text_1.singular)('Swaps'), 'Swap');
        strict_1.default.equal((0, text_1.singular)('Feedback'), 'Feedback');
    });
});
