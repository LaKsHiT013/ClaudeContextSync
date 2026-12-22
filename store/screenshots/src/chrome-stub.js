/* Fake chrome.* APIs with demo data, so the real popup can be rendered for store screenshots. */
(function () {
  const mode = new URLSearchParams(location.search).get('mode') || 'linked';
  const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
  const u = (text, min) => ({ role: 'user', text, seenAt: ago(min) });
  const a = (text, min) => ({ role: 'assistant', text, seenAt: ago(min) });

  const planner = {
    id: 't1',
    name: 'AI Planner app',
    createdAt: ago(60 * 26),
    updatedAt: ago(2),
    summary: 'Goal: weekly planner that turns goals into scheduled tasks…',
    summaryAt: ago(6),
    summarySource: { chatId: 'chatB', index: 9 },
    segments: {
      chatA: {
        chatId: 'chatA', account: 'Personal', url: 'https://claude.ai/chat/a',
        firstSeenAt: ago(60 * 26), updatedAt: ago(60 * 3), syncedAt: ago(60 * 26),
        messages: [u('Plan the data model', 60 * 26), a('Here is a model…', 60 * 26), u('Add recurring tasks', 60 * 5), a('Done…', 60 * 5)],
      },
      chatB: {
        chatId: 'chatB', account: 'Work', url: 'https://claude.ai/chat/b',
        firstSeenAt: ago(60 * 3), updatedAt: ago(2), syncedAt: ago(60 * 3),
        messages: [u('Build the week view', 50), a('Here is the component…', 49), u('Drag and drop?', 20), a('Yes…', 19), u('Add tests', 2), a('Tests added…', 2)],
      },
    },
  };
  const essay = {
    id: 't2', name: 'Thesis chapter 3', createdAt: ago(60 * 72), updatedAt: ago(60 * 20),
    summary: 'Argument outline…', summaryAt: ago(60 * 21), summarySource: null,
    segments: {
      e1: { chatId: 'e1', account: 'Personal', url: '', firstSeenAt: ago(60 * 72), updatedAt: ago(60 * 20), syncedAt: ago(60 * 72),
        messages: [u('Outline chapter 3', 60 * 72), a('Outline…', 60 * 72), u('Tighten section 2', 60 * 20), a('Revised…', 60 * 20)] },
    },
  };

  const data = {
    threads: { t1: planner, t2: essay },
    links: { chatB: 't1', e1: 't2' },
    settings: { account: 'Work', autoSummary: 'normal' },
  };

  const statusByMode = {
    linked: { ok: true, chatId: 'chatB', messageCount: 6, userCount: 3, replyCount: 3, composerFound: true, streaming: false, limit: false, nearLimit: false, threadId: 't1', pendingCatchUp: 0, pendingThreadId: null, autoArmed: false, chatTokens: 18200, newTokens: 1300, summaryAfter: 3500, longChat: 40000 },
    new: { ok: true, chatId: null, messageCount: 0, userCount: 0, replyCount: 0, composerFound: true, streaming: false, limit: false, nearLimit: false, threadId: null, pendingCatchUp: 0, pendingThreadId: null, autoArmed: false, chatTokens: 0, newTokens: 0, summaryAfter: 3500, longChat: 40000 },
    catchup: { ok: true, chatId: 'chatA', messageCount: 4, userCount: 2, replyCount: 2, composerFound: true, streaming: false, limit: false, nearLimit: false, threadId: 't1', pendingCatchUp: 6, pendingThreadId: null, autoArmed: false, chatTokens: 9400, newTokens: 900, summaryAfter: 3500, longChat: 40000 },
  };
  statusByMode.long = { ...statusByMode.linked, chatTokens: 43800, newTokens: 600 };
  if (mode === 'catchup') data.settings.account = 'Personal';
  if (mode === 'catchup') data.links.chatA = 't1';

  window.chrome = {
    storage: {
      local: {
        get: async () => JSON.parse(JSON.stringify(data)),
        set: async (patch) => Object.assign(data, patch),
      },
      onChanged: { addListener() {} },
    },
    tabs: {
      query: async () => [{ id: 1, url: mode === 'new' ? 'https://claude.ai/new' : 'https://claude.ai/chat/' + statusByMode[mode].chatId }],
      sendMessage: async () => statusByMode[mode],
    },
  };
})();
