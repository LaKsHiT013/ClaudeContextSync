/*
 * Where things live in the claude.ai page. claude.ai changes its markup from time to
 * time; when capture stops working, this is the only file that should need edits.
 * Each entry is a list of fallbacks, tried in order and combined.
 */
(function (root) {
  'use strict';
  root.CTX_SELECTORS = {
    userMessage: ['[data-testid="user-message"]'],
    // Combined, outermost match wins. [data-is-streaming] wraps each reply (true while
    // writing, false after), so it still works if the class names change.
    assistantMessage: [
      '.font-claude-response',
      '.font-claude-message',
      '[class*="font-claude"]',
      '[data-testid*="assistant"]',
      '[data-is-streaming]',
    ],
    streaming: '[data-is-streaming="true"]',
    composer: ['div.ProseMirror[contenteditable="true"]', 'fieldset [contenteditable="true"]', '[contenteditable="true"]'],
    sendButton: ['button[aria-label="Send message"]', 'button[aria-label*="Send" i]'],
    // Text that claude.ai shows when the usage limit is reached.
    limitText: /usage limit|out of (free )?messages|limit (reached|resets)|message limit/i,
    // Text that claude.ai shows when the limit is getting close.
    nearLimitText: /\d+\s+messages?\s+(remaining|left)|approaching (your |the )?(usage )?limit|close to (your |the )?(usage )?limit/i,
  };
})(typeof self !== 'undefined' ? self : this);
