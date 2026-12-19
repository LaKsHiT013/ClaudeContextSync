/*
 * Runs on claude.ai. Captures linked chats into the local store, inserts context into
 * the message box, and shows a banner when another chat moved the thread forward.
 * It never sends messages by itself: you always press Enter.
 */
(function () {
  'use strict';
  const S = window.CTX_SELECTORS;
  const C = window.CtxCore;
  const Store = window.CtxStore;

  let currentChatId = C.chatIdFromUrl(location.href);
  let captureTimer = null;
  let bannerDismissedFor = null;
  let autoArmed = false; // next sent message gets the summary request appended
  let resending = false;

  // ---------- reading the page ----------

  function queryAll(list) {
    const found = new Set();
    for (const sel of list) document.querySelectorAll(sel).forEach((el) => found.add(el));
    // Keep only outermost matches (a selector may also match nested nodes).
    return [...found].filter((el) => ![...found].some((o) => o !== el && o.contains(el)));
  }

  function readMessages() {
    const users = queryAll(S.userMessage);
    // A broad reply selector must never swallow a whole block that also holds user messages.
    const replies = queryAll(S.assistantMessage).filter(
      (el) => !users.some((u) => el.contains(u) || u.contains(el)) && !el.closest('#' + BANNER_ID),
    );
    const nodes = [
      ...users.map((el) => ({ el, role: 'user' })),
      ...replies.map((el) => ({ el, role: 'assistant' })),
    ];
    nodes.sort((a, b) => (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    return nodes.map(({ el, role }) => ({ role, text: (el.innerText || '').trim() })).filter((m) => m.text);
  }

  function isStreaming() {
    return !!document.querySelector(S.streaming);
  }

  function findComposer() {
    for (const sel of S.composer) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    return null;
  }

  function pageWarns(re) {
    // Look outside the conversation only, so a chat *about* limits does not trigger it.
    // The draft in the message box is ignored too (our own prompts mention limits).
    const draft = (findComposer() || {}).innerText || '';
    const candidates = document.querySelectorAll('[role="alert"], [role="status"], [data-testid*="limit"], form, fieldset');
    return [...candidates].some((el) => {
      if (el.closest('#' + BANNER_ID)) return false;
      const text = (el.innerText || '').replace(draft, '');
      return re.test(text);
    });
  }
  const limitVisible = () => pageWarns(S.limitText);
  const nearLimitVisible = () => pageWarns(S.nearLimitText);

  function findSendButton() {
    for (const sel of S.sendButton) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    return null;
  }

  // ---------- writing to the page ----------

  function insertIntoComposer(text) {
    const el = findComposer();
    if (!el) return { ok: false, error: 'Could not find the message box on this page.' };
    el.focus();
    if (el.tagName === 'TEXTAREA') {
      el.value = text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return { ok: true };
    }
    const sel = window.getSelection();
    sel.selectAllChildren(el);
    sel.collapseToEnd();
    let ok = document.execCommand('insertText', false, text);
    if (!ok || !(el.innerText || '').includes(text.slice(0, 40))) {
      // Fallback: simulate a paste (claude.ai may turn long pastes into an attachment, which is fine).
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      ok = true;
    }
    return { ok };
  }

  // ---------- capture ----------

  async function capture(force) {
    const chatId = C.chatIdFromUrl(location.href);
    if (!chatId) return { ok: false, error: 'Not inside a chat yet.' };
    if (isStreaming() && !force) return { ok: false, error: 'Claude is still writing.' };

    const { links, settings } = await Store.load();
    let threadId = links[chatId];

    // A new chat started with "Continue thread" gets linked as soon as it has an id.
    if (!threadId && settings.pendingThreadId) {
      threadId = settings.pendingThreadId;
      await Store.link(chatId, threadId);
      await Store.setSettings({ pendingThreadId: null });
    }
    if (!threadId) return { ok: false, error: 'This chat is not linked to a thread.' };

    const thread = await Store.getThread(threadId);
    if (!thread) return { ok: false, error: 'Linked thread was deleted.' };

    const messages = readMessages();
    if (!messages.length) return { ok: false, error: 'No messages found on the page.' };

    const { thread: next, changed } = C.upsertSegment(thread, {
      chatId,
      url: location.origin + location.pathname,
      account: settings.account || 'unknown account',
      messages,
    });
    if (changed) await Store.saveThread(next);
    await refreshBanner();
    return { ok: true, changed, count: messages.length };
  }

  function scheduleCapture() {
    clearTimeout(captureTimer);
    captureTimer = setTimeout(() => capture(false).catch(() => {}), 1500);
  }

  // ---------- banner ----------

  const BANNER_ID = 'ctxsync-banner';

  function removeBanner() {
    const b = document.getElementById(BANNER_ID);
    if (b) b.remove();
  }

  function showBanner(html, actions) {
    const existing = document.getElementById(BANNER_ID);
    if (existing && existing.dataset.key === html) return; // unchanged: avoid DOM churn
    removeBanner();
    const b = document.createElement('div');
    b.id = BANNER_ID;
    b.dataset.key = html;
    b.innerHTML = `<span class="ctxsync-text">${html}</span>`;
    for (const a of actions) {
      const btn = document.createElement('button');
      btn.textContent = a.label;
      btn.addEventListener('click', a.onClick);
      b.appendChild(btn);
    }
    document.body.appendChild(b);
  }

  function esc(s) {
    return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  }

  async function refreshBanner() {
    const chatId = C.chatIdFromUrl(location.href);
    autoArmed = false;
    if (!chatId) return removeBanner();
    const { links, threads, settings } = await Store.load();
    const thread = threads[links[chatId]];
    if (!thread) return removeBanner();

    const nearLimit = nearLimitVisible();
    const every = typeof settings.autoEvery === 'number' ? settings.autoEvery : 3;
    autoArmed = C.shouldAutoSummarize(thread, chatId, { every, nearLimit });

    if (limitVisible()) {
      return showBanner(`ContextSync: limit reached. <b>${esc(thread.name)}</b> is saved — on your other account, open a new chat and use “Continue thread”.`, [
        { label: 'OK', onClick: removeBanner },
      ]);
    }

    const pending = C.pendingCatchUp(thread, chatId);
    if (pending.length && bannerDismissedFor !== chatId + pending.length) {
      return showBanner(`ContextSync: <b>${esc(thread.name)}</b> has ${pending.length} new message(s) from another chat.`, [
        { label: 'Add catch-up', onClick: () => injectCatchUp(thread.id, chatId) },
        { label: 'Later', onClick: () => { bannerDismissedFor = chatId + pending.length; removeBanner(); } },
      ]);
    }
    if (nearLimit && autoArmed) {
      return showBanner('ContextSync: you are close to the limit. Your next message will also ask Claude to update the handoff summary.', [
        { label: 'OK', onClick: removeBanner },
      ]);
    }
    removeBanner();
  }

  // ---------- automatic summary ----------
  // When armed, the summary request is appended to the message the user is sending
  // anyway, so it never costs an extra message.

  function draftText() {
    const el = findComposer();
    return el ? (el.innerText || el.value || '').trim() : '';
  }

  function appendSuffixAndResend(resend) {
    const el = findComposer();
    if (!el || draftText().includes(C.MARK_AUTO)) return false;
    el.focus();
    const sel = window.getSelection();
    sel.selectAllChildren(el);
    sel.collapseToEnd();
    document.execCommand('insertText', false, C.buildAutoSummarySuffix());
    autoArmed = false;
    // Give the editor a moment to register the new text, then send as the user intended.
    setTimeout(() => {
      resending = true;
      try {
        resend();
      } finally {
        resending = false;
      }
    }, 80);
    return true;
  }

  function shouldIntercept() {
    return autoArmed && !resending && draftText() && !draftText().includes('[ctxsync:');
  }

  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Enter' || e.shiftKey || e.isComposing || !shouldIntercept()) return;
      const composer = findComposer();
      if (!composer || !composer.contains(e.target)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      appendSuffixAndResend(() => {
        const btn = findSendButton();
        if (btn && !btn.disabled) btn.click();
        else composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
      });
    },
    true, // capture phase: runs before claude.ai's own Enter handler
  );

  document.addEventListener(
    'click',
    (e) => {
      if (!shouldIntercept()) return;
      const btn = e.target.closest && S.sendButton.map((s) => e.target.closest(s)).find(Boolean);
      if (!btn) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      appendSuffixAndResend(() => btn.click());
    },
    true,
  );

  // ---------- actions ----------

  async function injectContext(threadId) {
    const thread = await Store.getThread(threadId);
    if (!thread) return { ok: false, error: 'Thread not found.' };
    const res = insertIntoComposer(C.buildContextPrompt(thread));
    if (res.ok && !C.chatIdFromUrl(location.href)) await Store.setSettings({ pendingThreadId: threadId });
    return res;
  }

  async function injectCatchUp(threadId, chatId) {
    const thread = await Store.getThread(threadId);
    const prompt = thread && C.buildCatchUpPrompt(thread, chatId);
    if (!prompt) return { ok: false, error: 'Nothing new to catch up on.' };
    const res = insertIntoComposer(prompt);
    if (res.ok) {
      await Store.saveThread(C.markSynced(thread, chatId));
      removeBanner();
    }
    return res;
  }

  async function status() {
    const chatId = C.chatIdFromUrl(location.href);
    const { links, threads, settings } = await Store.load();
    const thread = chatId ? threads[links[chatId]] : null;
    return {
      ok: true,
      chatId,
      messageCount: readMessages().length,
      userCount: readMessages().filter((m) => m.role === 'user').length,
      replyCount: readMessages().filter((m) => m.role === 'assistant').length,
      composerFound: !!findComposer(),
      streaming: isStreaming(),
      limit: limitVisible(),
      threadId: thread ? thread.id : null,
      pendingCatchUp: thread ? C.pendingCatchUp(thread, chatId).length : 0,
      pendingThreadId: settings.pendingThreadId || null,
      nearLimit: nearLimitVisible(),
      autoArmed,
      sinceSummary: thread ? C.userMessagesSinceSummary(thread) : 0,
    };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    const run = async () => {
      switch (msg.type) {
        case 'status':
          return status();
        case 'link': {
          const chatId = C.chatIdFromUrl(location.href);
          if (!chatId) return { ok: false, error: 'Open a chat first.' };
          await Store.link(chatId, msg.threadId);
          return capture(true);
        }
        case 'unlink': {
          const chatId = C.chatIdFromUrl(location.href);
          if (chatId) await Store.unlink(chatId);
          removeBanner();
          return { ok: true };
        }
        case 'capture':
          return capture(true);
        case 'injectContext':
          return injectContext(msg.threadId);
        case 'injectCatchUp':
          return injectCatchUp(msg.threadId, C.chatIdFromUrl(location.href));
        case 'requestHandoff':
          return insertIntoComposer(C.buildHandoffRequest());
        default:
          return { ok: false, error: 'Unknown request' };
      }
    };
    run().then(reply, (e) => reply({ ok: false, error: String(e && e.message ? e.message : e) }));
    return true; // async reply
  });

  // ---------- watching ----------

  new MutationObserver((mutations) => {
    const ours = mutations.every((m) => {
      const n = m.target.nodeType === 1 ? m.target : m.target.parentElement;
      return n && (n.id === BANNER_ID || n.closest('#' + BANNER_ID) || [...m.addedNodes, ...m.removedNodes].some((x) => x.id === BANNER_ID));
    });
    if (!ours && !isStreaming()) scheduleCapture();
  }).observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['data-is-streaming'], // capture again when a reply finishes
  });

  // claude.ai is a single-page app: notice URL changes.
  setInterval(() => {
    const id = C.chatIdFromUrl(location.href);
    if (id !== currentChatId) {
      currentChatId = id;
      bannerDismissedFor = null;
      scheduleCapture();
      refreshBanner().catch(() => {});
    }
  }, 1000);

  // Another tab (other account's chat) may have updated the thread.
  chrome.storage.onChanged.addListener((changes) => {
    if (changes.threads) refreshBanner().catch(() => {});
  });

  scheduleCapture();
})();
