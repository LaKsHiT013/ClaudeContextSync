/*
 * Saved data, in chrome.storage.local:
 *   threads:  { [threadId]: Thread }
 *   links:    { [chatId]: threadId }   which claude.ai chat belongs to which thread
 *   settings: { account: 'Personal', autoSummary: 'normal', longChat: 40000 }
 *
 * Anyone may read. Changes go through write(), which hands them to background.js;
 * the available changes are listed in applyOp() in core.js.
 */
(function (root) {
  'use strict';

  root.CtxStore = {
    async load() {
      const d = await chrome.storage.local.get(['threads', 'links', 'settings']);
      return { threads: d.threads || {}, links: d.links || {}, settings: d.settings || {} };
    },

    async getThread(id) {
      return (await this.load()).threads[id] || null;
    },

    /** Apply a change. Throws if it could not be saved. */
    async write(op, args) {
      const res = await chrome.runtime.sendMessage({ type: 'ctxsync-write', op, args });
      if (!res || !res.ok) throw new Error((res && res.error) || 'The change could not be saved.');
      return res.result;
    },
  };
})(typeof self !== 'undefined' ? self : this);
