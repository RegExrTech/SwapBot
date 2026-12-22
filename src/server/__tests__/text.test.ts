import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  extractUsernames,
  getUsernameFromText,
  isShortShareLink,
  mentionsAny,
  normalizeCommentText,
  normalizeSubreddit,
  normalizeUsername,
  parseCommentReference,
  parseRedditLink,
  parseSubredditToken,
  parseUsernameToken,
  singular,
} from '../core/text';

describe('normalizeCommentText', () => {
  it('lowercases, strips markdown escapes and normalizes /user/ links', () => {
    assert.equal(
      normalizeCommentText('  Thanks u/Swap\\_Bot and [Bob](https://www.reddit.com/user/Bob_Smith) '),
      'thanks u/swap_bot and [bob](https://www.reddit.com/u/bob_smith)',
    );
  });
});

describe('extractUsernames / getUsernameFromText', () => {
  it('finds tags in order, including hyperlinked profiles', () => {
    assert.deepEqual(extractUsernames('u/SwapBot traded with /u/alice and reddit.com/user/Bob-1'), [
      'swapbot',
      'alice',
      'bob-1',
    ]);
  });

  it('does not treat "menu/foo" as a tag', () => {
    assert.deepEqual(extractUsernames('see the menu/foo page'), []);
  });

  it('skips ignored names and returns the first other user', () => {
    assert.equal(getUsernameFromText('u/swapbot u/alice u/bob', ['swapbot', 'alice']), 'bob');
    assert.equal(getUsernameFromText('u/swapbot u/alice', ['SwapBot', 'Alice']), '');
  });

  it('mentionsAny matches whole usernames only', () => {
    assert.equal(mentionsAny('hey u/swapbot2', ['swapbot']), false);
    assert.equal(mentionsAny('hey u/SwapBot!', ['swapbot']), true);
  });
});

describe('parseCommentReference', () => {
  it('takes the comment ID from share links, old.reddit links and bare IDs', () => {
    for (const input of [
      'https://www.reddit.com/r/DisneyPinSwap/comments/1pnx2k9/comment/nu8f3qz/?utm_source=share&utm_medium=web3x',
      'https://old.reddit.com/r/disneypinswap/comments/1pnx2k9/selling_pins/nu8f3qz/',
      '<https://reddit.com/comments/1pnx2k9/-/nu8f3qz?context=3>',
      '  nu8f3qz ',
      't1_NU8F3QZ',
    ]) {
      assert.equal(parseCommentReference(input), 'nu8f3qz', input);
    }
  });

  it('rejects post links and other text, and recognizes short share links', () => {
    assert.equal(parseCommentReference('https://www.reddit.com/r/sub/comments/1pnx2k9/title/'), undefined);
    assert.equal(parseCommentReference('not a link'), undefined);
    assert.equal(isShortShareLink('https://www.reddit.com/r/DisneyPinSwap/s/AbC123xyz'), true);
    assert.equal(isShortShareLink('https://www.reddit.com/r/sub/comments/1pnx2k9/-/nu8f3qz'), false);
  });
});

describe('parseRedditLink', () => {
  it('parses the standard share link', () => {
    assert.deepEqual(parseRedditLink('https://www.reddit.com/r/Knife_Swap/comments/abc123/my_title/def456/'), {
      subreddit: 'knife_swap',
      postId: 'abc123',
      commentId: 'def456',
    });
  });

  it('parses -/ links, query strings and links without a subreddit', () => {
    assert.deepEqual(parseRedditLink('https://reddit.com/r/sub/comments/abc123/-/def456?context=3'), {
      subreddit: 'sub',
      postId: 'abc123',
      commentId: 'def456',
    });
    assert.deepEqual(parseRedditLink('https://www.reddit.com/comments/abc123/-/def456'), {
      postId: 'abc123',
      commentId: 'def456',
    });
  });

  it('returns no comment ID for post links and undefined for junk', () => {
    assert.deepEqual(parseRedditLink('https://www.reddit.com/r/sub/comments/abc123/title/'), {
      subreddit: 'sub',
      postId: 'abc123',
    });
    assert.equal(parseRedditLink('not a link'), undefined);
  });
});

describe('argument parsing', () => {
  it('parses usernames and subreddits', () => {
    assert.equal(parseUsernameToken('u/Alice'), 'alice');
    assert.equal(parseUsernameToken('/u/bob_1'), 'bob_1');
    assert.equal(parseUsernameToken('alice'), undefined);
    assert.equal(parseSubredditToken('r/Knife_Swap'), 'knife_swap');
    assert.equal(parseSubredditToken('/r/sub/'), 'sub');
    assert.equal(parseSubredditToken('u/alice'), undefined);
    assert.equal(normalizeUsername(' /u/Alice/ '), 'alice');
    assert.equal(normalizeSubreddit('/r/Knife_Swap'), 'knife_swap');
  });

  it('singular only drops a trailing s', () => {
    assert.equal(singular('Swaps'), 'Swap');
    assert.equal(singular('Feedback'), 'Feedback');
  });
});
