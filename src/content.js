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
  let pendingThreadId = null; // "Continue thread" was used in this tab's new chat
  let shown = { chatId: null, el: null }; // which chat the messages on the page belong to
  let chatChangedAt = 0;
  let lastSaved = null; // what was last saved, to skip saves that would change nothing
  let saveError = null;
  let watchTimer = null;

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

  function noteChat() {
    const chatId = C.chatIdFromUrl(location.href);
    if (chatId !== currentChatId) {
      currentChatId = chatId;
      chatChangedAt = Date.now();
      bannerDismissedFor = null;
      saveError = null;
      refreshBanner().catch(() => {}); // the banner belonged to the previous chat
      return true;
    }
    return false;
  }

  /** Right after switching chats, the page can still show the previous chat's messages. */
  function showsPreviousChat(chatId) {
    const el = document.querySelector(S.userMessage.join(','));
    const stale = shown.chatId && shown.chatId !== chatId && el && el === shown.el && Date.now() - chatChangedAt < 10000;
    if (!stale) shown = { chatId, el };
    return stale;
  }

  async function capture(force) {
    noteChat();
    const chatId = currentChatId;
    if (!chatId) return { ok: false, error: 'Not inside a chat yet.' };
    if (showsPreviousChat(chatId)) {
      scheduleCapture();
      return { ok: false, error: 'The chat is still loading. Try again in a moment.' };
    }
    if (isStreaming() && !force) return { ok: false, error: 'Claude is still writing.' };

    const { links, settings } = await Store.load();
    if (currentChatId !== C.chatIdFromUrl(location.href)) return { ok: false, error: 'The chat changed. Try again.' };
    if (!links[chatId] && !pendingThreadId) return { ok: false, error: 'This chat is not linked to a thread.' };

    // From here to the write, nothing waits: these messages belong to chatId.
    const messages = readMessages();
    if (!messages.length) return { ok: false, error: 'No messages found on the page.' };

    if (!links[chatId]) {
      // A chat started with "Continue thread" is linked once it has an id. An existing
      // chat opened instead has more than one message from the user: leave it alone.
      if (messages.filter((m) => m.role === 'user').length > 1) {
        pendingThreadId = null;
        return { ok: false, error: 'This chat is not linked to a thread.' };
      }
      await Store.write('link', { chatId, threadId: pendingThreadId });
      pendingThreadId = null;
    }

    const key = JSON.stringify([chatId, links[chatId], settings.account, messages]);
    let changed = false;
    if (force || key !== lastSaved) {
      ({ changed } = await Store.write('capture', { chatId, url: location.origin + '/chat/' + chatId, messages }));
      lastSaved = key;
    }
    saveError = null;
    await refreshBanner();
    return { ok: true, changed, count: messages.length };
  }

  function scheduleCapture() {
    clearTimeout(captureTimer);
    captureTimer = setTimeout(() => capture(false).catch(onSaveFailed), 1500);
  }

  /** Automatic saves have nobody waiting for an answer, so failures get a banner. */
  function onSaveFailed(e) {
    if (!chrome.runtime || !chrome.runtime.id) {
      // The extension was updated or reloaded: this copy of the script can no longer save.
      clearInterval(watchTimer);
      watcher.disconnect();
      clearTimeout(captureTimer);
      autoArmed = false;
      if (lastSaved) {
        showBanner('ContextSync was updated. Reload this page to keep saving this chat.', [
          { label: 'Reload', onClick: () => location.reload() },
        ]);
      }
      return;
    }
    saveError = String((e && e.message) || e);
    refreshBanner().catch(() => {});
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

  /** Run a banner button; if it cannot be done, say why. */
  async function bannerAction(fn) {
    let res;
    try {
      res = await fn();
    } catch (e) {
      return onSaveFailed(e);
    }
    removeBanner();
    if (!res.ok) showBanner('ContextSync: ' + esc(res.error), [{ label: 'OK', onClick: () => refreshBanner().catch(() => {}) }]);
  }

  // "Later" on the long-chat banner: the size at which to bring it up again in this tab.
  const LATER_KEY = 'ctxsync-later:';
  const remindAt = (chatId) => Number(sessionStorage.getItem(LATER_KEY + chatId)) || 0;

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
    const { summaryAfter, longChat } = C.resolveSettings(settings);
    autoArmed = C.shouldAutoSummarize(thread, chatId, { after: summaryAfter, nearLimit });

    if (saveError) {
      return showBanner(`ContextSync: <b>this chat is not being saved.</b> ${esc(saveError)}`, [
        { label: 'Try again', onClick: () => { removeBanner(); capture(true).catch(onSaveFailed); } },
      ]);
    }

    if (limitVisible()) {
      return showBanner(`ContextSync: limit reached. <b>${esc(thread.name)}</b> is saved. When you can chat again, open a new chat and use “Continue thread”.`, [
        { label: 'OK', onClick: removeBanner },
      ]);
    }

    const pending = C.pendingCatchUp(thread, chatId);
    if (pending.length && bannerDismissedFor !== chatId + pending.length) {
      return showBanner(`ContextSync: <b>${esc(thread.name)}</b> has ${pending.length} new message(s) from another chat.`, [
        { label: 'Add catch-up', onClick: () => injectCatchUp(thread.id, chatId).catch(onSaveFailed) },
        { label: 'Later', onClick: () => { bannerDismissedFor = chatId + pending.length; removeBanner(); } },
      ]);
    }
    const size = C.chatTokens(thread, chatId);
    if (longChat && size >= longChat && size >= remindAt(chatId)) {
      const later = { label: 'Later', onClick: () => { sessionStorage.setItem(LATER_KEY + chatId, String(Math.round(size * 1.5))); removeBanner(); } };
      const about = `ContextSync: this chat is long (about ${Math.round(size / 1000)}k tokens), so each message uses more of your limit.`;
      return C.fitsInNewChat(thread)
        ? showBanner(`${about} <b>${esc(thread.name)}</b> is ready to continue in a new chat.`, [
            { label: 'Continue in new chat', onClick: () => bannerAction(continueInNewChat) }, later])
        : showBanner(`${about} Update the summary first, then continue in a new chat.`, [
            { label: 'Ask for summary', onClick: () => bannerAction(async () => insertIntoComposer(C.buildHandoffRequest())) }, later]);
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
    if (res.ok && !C.chatIdFromUrl(location.href)) pendingThreadId = threadId;
    return res;
  }

  // Opening a new chat reloads the page, so the thread to continue waits in this tab's
  // session storage (only its id, not its contents).
  const CONTINUE_KEY = 'ctxsync-continue';

  async function continueInNewChat() {
    if (draftText()) return { ok: false, error: 'You have an unsent message. Send or clear it first.' };
    if (isStreaming()) return { ok: false, error: 'Claude is still writing. Try again when the reply is done.' };
    const saved = await capture(true);
    if (!saved.ok) return saved;
    const { links } = await Store.load();
    sessionStorage.setItem(CONTINUE_KEY, links[currentChatId]);
    setTimeout(() => location.assign('/new'), 50); // let the popup get its answer first
    return { ok: true };
  }

  async function finishContinue() {
    const threadId = sessionStorage.getItem(CONTINUE_KEY);
    sessionStorage.removeItem(CONTINUE_KEY);
    if (!threadId || currentChatId) return;
    for (let i = 0; i < 60 && !findComposer(); i++) await new Promise((r) => setTimeout(r, 250));
    await new Promise((r) => setTimeout(r, 500)); // the editor needs a moment after it appears
    const thread = await Store.getThread(threadId);
    const res = await injectContext(threadId);
    showBanner(
      res.ok
        ? `ContextSync: the context of <b>${esc(thread.name)}</b> is in the message box. Check it and press Enter.`
        : `ContextSync: ${esc(res.error)} Use “Continue thread” in the ContextSync popup.`,
      [{ label: 'OK', onClick: removeBanner }],
    );
  }

  async function injectCatchUp(threadId, chatId) {
    const at = C.nowIso(); // messages saved after this moment are not in the prompt
    const thread = await Store.getThread(threadId);
    const prompt = thread && C.buildCatchUpPrompt(thread, chatId);
    if (!prompt) return { ok: false, error: 'Nothing new to catch up on.' };
    const res = insertIntoComposer(prompt);
    if (res.ok) {
      await Store.write('markSynced', { threadId, chatId, at });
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
      pendingThreadId,
      saveError,
      nearLimit: nearLimitVisible(),
      autoArmed,
      chatTokens: thread ? C.chatTokens(thread, chatId) : 0,
      newTokens: thread ? C.newTokens(thread) : 0,
      ...C.resolveSettings(settings),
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
          await Store.write('link', { chatId, threadId: msg.threadId });
          return capture(true);
        }
        case 'unlink': {
          const chatId = C.chatIdFromUrl(location.href);
          if (chatId) await Store.write('unlink', { chatId });
          pendingThreadId = null;
          removeBanner();
          return { ok: true };
        }
        case 'capture':
          return capture(true);
        case 'injectContext':
          return injectContext(msg.threadId);
        case 'continueInNewChat':
          return continueInNewChat();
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

  const watcher = new MutationObserver((mutations) => {
    const ours = mutations.every((m) => {
      const n = m.target.nodeType === 1 ? m.target : m.target.parentElement;
      return n && (n.id === BANNER_ID || n.closest('#' + BANNER_ID) || [...m.addedNodes, ...m.removedNodes].some((x) => x.id === BANNER_ID));
    });
    if (!ours && !isStreaming()) scheduleCapture();
  });
  watcher.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['data-is-streaming'], // capture again when a reply finishes
  });

  // claude.ai is a single-page app: notice URL changes.
  watchTimer = setInterval(() => {
    if (noteChat()) scheduleCapture();
  }, 1000);

  // Another tab (other account's chat) may have updated the thread.
  chrome.storage.onChanged.addListener((changes) => {
    if (changes.threads) refreshBanner().catch(() => {});
  });

  scheduleCapture();
  finishContinue().catch(() => {});
})();
