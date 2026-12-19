/*
 * Storage wrapper over chrome.storage.local.
 *   threads:  { [threadId]: Thread }
 *   links:    { [chatId]: threadId }   which claude.ai chat belongs to which thread
 *   settings: { account: 'Account A', pendingThreadId: null }
 */
(function (root) {
  'use strict';

  const area = () => chrome.storage.local;

  const CtxStore = {
    async load() {
      const d = await area().get(['threads', 'links', 'settings']);
      return { threads: d.threads || {}, links: d.links || {}, settings: d.settings || {} };
    },

    async getThread(id) {
      const { threads } = await this.load();
      return threads[id] || null;
    },

    async saveThread(thread) {
      const { threads } = await this.load();
      threads[thread.id] = thread;
      await area().set({ threads });
    },

    async deleteThread(id) {
      const { threads, links } = await this.load();
      delete threads[id];
      for (const [chatId, tid] of Object.entries(links)) if (tid === id) delete links[chatId];
      await area().set({ threads, links });
    },

    async link(chatId, threadId) {
      const { links } = await this.load();
      links[chatId] = threadId;
      await area().set({ links });
    },

    async unlink(chatId) {
      const { links } = await this.load();
      delete links[chatId];
      await area().set({ links });
    },

    async getSettings() {
      return (await this.load()).settings;
    },

    async setSettings(patch) {
      const settings = { ...(await this.getSettings()), ...patch };
      await area().set({ settings });
      return settings;
    },

    async replaceAll({ threads, links }) {
      await area().set({ threads, links });
    },
  };

  root.CtxStore = CtxStore;
})(typeof self !== 'undefined' ? self : this);
