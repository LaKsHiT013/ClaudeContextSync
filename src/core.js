/*
 * ContextSync core: pure logic, no browser APIs.
 * Loaded as a classic script (content script / popup) and as a CommonJS module (tests).
 *
 * Data model
 *   Thread  = { id, name, createdAt, updatedAt, summary, summaryAt, summarySource, segments }
 *   Segment = one claude.ai chat that belongs to the thread (any account)
 *             { chatId, url, account, firstSeenAt, updatedAt, syncedAt, messages }
 *   Message = { role: 'user' | 'assistant', text, seenAt }
 *
 * "seenAt" is when the extension first captured that message. It lets us answer
 * "what happened on the other account since this chat last synced?".
 */
(function (root) {
  'use strict';

  const MARK_CONTEXT = '[ctxsync:context]';
  const MARK_CATCHUP = '[ctxsync:catchup]';
  const MARK_HANDOFF_REQ = '[ctxsync:handoff-request]';
  const MARK_AUTO = '[ctxsync:auto-summary]';
  const AUTO_STRIP_RE = /\s*(?:-{3,}\s*)?\[ctxsync:auto-summary\][\s\S]*$/;
  const HANDOFF_STRIP_RE = /\s*=== HANDOFF START ===[\s\S]*?(=== HANDOFF END ===|$)\s*/;
  const HANDOFF_START = '=== HANDOFF START ===';
  const HANDOFF_END = '=== HANDOFF END ===';
  const HANDOFF_RE = /=== HANDOFF START ===([\s\S]*?)=== HANDOFF END ===/;

  const DEFAULT_BUDGET = 24000; // characters of context to inject
  const PER_MESSAGE_MAX = 4000;

  function nowIso() {
    return new Date().toISOString();
  }

  function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function chatIdFromUrl(url) {
    const m = /\/chat\/([0-9a-zA-Z-]+)/.exec(url || '');
    return m ? m[1] : null;
  }

  function createThread(name) {
    const t = nowIso();
    return {
      id: uid(),
      name: (name || 'Untitled thread').trim(),
      createdAt: t,
      updatedAt: t,
      summary: null,
      summaryAt: null,
      summarySource: null,
      segments: {},
    };
  }

  /** Messages the extension itself injected are not real conversation. */
  function isInjected(msg) {
    return (
      msg.role === 'user' &&
      (msg.text.includes(MARK_CONTEXT) ||
        msg.text.includes(MARK_CATCHUP) ||
        msg.text.includes(MARK_HANDOFF_REQ))
    );
  }

  function extractHandoff(text) {
    const m = HANDOFF_RE.exec(text || '');
    return m ? m[1].trim() : null;
  }

  /**
   * The conversation text without our bookkeeping: the auto-summary request we append
   * to user messages and the handoff block Claude adds to its replies.
   */
  function cleanText(msg) {
    if (msg.role === 'user') return msg.text.replace(AUTO_STRIP_RE, '').trim();
    return msg.text.replace(HANDOFF_STRIP_RE, '\n').trim();
  }

  /** Appended to the user's own next message, so the summary costs no extra message. */
  function buildAutoSummarySuffix() {
    return [
      '',
      '',
      '---',
      `${MARK_AUTO} After answering, add an updated handoff summary of our whole conversation, between a line "${HANDOFF_START}" and a line "${HANDOFF_END}" (plain text, not in a code block). Cover: Goal; Key decisions and why; Current state (important files, code, facts); Open questions; Next steps. Under 400 words.`,
    ].join('\n');
  }

  // ---------- size ----------

  // How much new conversation makes an automatic summary due, in tokens. Kept below what
  // fits in a new chat's context (DEFAULT_BUDGET), so little is ever cut.
  const SUMMARY_AFTER = { often: 1500, normal: 3500, rarely: 5000, off: 0 };
  const LONG_CHAT = 40000;

  function resolveSettings(settings) {
    const mode = settings.autoSummary in SUMMARY_AFTER ? settings.autoSummary : settings.autoEvery === 0 ? 'off' : 'normal';
    return {
      summaryMode: mode,
      summaryAfter: SUMMARY_AFTER[mode],
      longChat: typeof settings.longChat === 'number' ? settings.longChat : LONG_CHAT, // 0 = never warn
    };
  }

  /** Rough token count: about 4 characters each in English and code, fewer in other scripts. */
  function estimateTokens(text) {
    const other = (text.match(/[^\x00-\x7f]/g) || []).length;
    return Math.ceil((text.length - other) / 4 + other / 1.5);
  }

  /** Everything Claude has to re-read in this chat, including context we inserted. */
  function chatTokens(thread, chatId) {
    const seg = thread.segments[chatId];
    return seg ? seg.messages.reduce((sum, m) => sum + estimateTokens(m.text), 0) : 0;
  }

  /** Conversation the summary does not cover yet (all chats of the thread). */
  function newTokens(thread) {
    return timeline(thread)
      .filter((m) => !thread.summaryAt || m.seenAt > thread.summaryAt)
      .reduce((sum, m) => sum + estimateTokens(m.text), 0);
  }

  /** Would a new chat get everything, or would older messages be cut to fit? */
  function fitsInNewChat(thread) {
    const msgs = timeline(thread).filter((m) => !thread.summaryAt || m.seenAt > thread.summaryAt);
    const room = DEFAULT_BUDGET - (thread.summary || '').length - 600; // 600: the fixed text
    return msgs.reduce((sum, m) => sum + m.text.length + 60, 0) <= room;
  }

  /**
   * Should the next message sent in this chat carry a summary request?
   * after: how many tokens of new conversation make one due (0 = only near the limit).
   */
  function shouldAutoSummarize(thread, chatId, { after, nearLimit }) {
    const seg = thread.segments[chatId];
    // Asked in the latest message already: never ask in two messages in a row.
    const lastUser = seg && [...seg.messages].reverse().find((m) => m.role === 'user');
    if (lastUser && lastUser.text.includes(MARK_AUTO)) return false;
    if (nearLimit) return true;
    return after > 0 && newTokens(thread) >= after;
  }

  // ---------- secrets ----------

  const HIDDEN = '[hidden]';
  const SECRETS = [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    /\bsk-[A-Za-z0-9_-]{20,}/g, // Anthropic, OpenAI
    /\b[srp]k_(?:live|test)_[A-Za-z0-9]{16,}/g, // Stripe
    /\bgh[pousr]_[A-Za-z0-9]{30,}/g,
    /\bgithub_pat_[A-Za-z0-9_]{30,}/g,
    /\bglpat-[A-Za-z0-9_-]{20,}/g,
    /\bxox[abeprs]-[A-Za-z0-9-]{10,}/g, // Slack
    /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, // AWS
    /\bAIza[A-Za-z0-9_-]{35}/g, // Google
    /\b(?:hf|npm)_[A-Za-z0-9]{30,}/g,
    /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+/g, // JWT
  ];
  const SECRET_NAME = '(?:password|passwd|pwd|secret|api[_-]?key|(?:access|auth|refresh)[_-]?token|(?:secret|private)[_-]?(?:access[_-]?)?key)';
  const ASSIGNED = new RegExp(`(${SECRET_NAME}["']?\\s*[:=]\\s*)(?:(["'\`])([^"'\`\\s]{6,200})\\2|([^\\s"'\`,;(){}<>[\\]$]{8,200}))`, 'gi');

  /** Remove obvious keys and passwords. Running it twice changes nothing more. */
  function hideSecrets(text) {
    let out = text;
    for (const re of SECRETS) out = out.replace(re, HIDDEN);
    out = out.replace(/(\bBearer\s+)[A-Za-z0-9._~+/-]{20,}=*/g, `$1${HIDDEN}`);
    out = out.replace(/(:\/\/[^\s:@/]{1,100}:)[^\s@/]{1,200}(?=@)/g, `$1${HIDDEN}`);
    return out.replace(ASSIGNED, (all, name, quote, quoted, bare) => {
      const value = quoted || bare;
      // Plain words and code ("password: string", "apiKey = config.key1") are not secrets.
      if (!/[\d!@#%^&*]/.test(value) || /^[A-Za-z_]\w*(?:\.\w+)+$/.test(value) || value.includes('${')) return all;
      return name + (quote || '') + HIDDEN + (quote || '');
    });
  }

  function hideSecretsInThread(thread) {
    const segments = {};
    for (const [id, seg] of Object.entries(thread.segments)) {
      segments[id] = { ...seg, messages: seg.messages.map((m) => ({ ...m, text: hideSecrets(m.text) })) };
    }
    return { ...thread, summary: thread.summary && hideSecrets(thread.summary), segments };
  }

  function sameMessage(a, b) {
    return a && b && a.role === b.role && a.text === b.text;
  }

  /** Is `cur` (on the page) the same message as `old` (saved)? */
  function matches(old, cur, oldIsLast, curIsLast) {
    if (old.role !== cur.role) return false;
    if (old.text === cur.text) return true;
    if (old.role !== 'assistant') return false;
    // A reply that was still being written when we saved it.
    if (oldIsLast && cur.text.startsWith(old.text.slice(0, 200))) return true;
    // A reply that is only partly rendered on the page right now.
    return curIsLast && old.text.startsWith(cur.text);
  }

  /** Pairs [savedIndex, pageIndex] of matching messages (longest common subsequence). */
  function align(prev, cur) {
    const same = (i, j) => matches(prev[i], cur[j], i === prev.length - 1, j === cur.length - 1);
    const pairs = [];
    let start = 0; // the common start is by far the usual case: no table needed for it
    while (start < prev.length && start < cur.length && same(start, start)) pairs.push([start, start++]);

    const n = prev.length - start;
    const m = cur.length - start;
    if (!n || !m) return pairs;
    const best = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        best[i][j] = same(start + i, start + j) ? best[i + 1][j + 1] + 1 : Math.max(best[i + 1][j], best[i][j + 1]);
      }
    }
    for (let i = 0, j = 0; i < n && j < m; ) {
      if (same(start + i, start + j)) pairs.push([start + i++, start + j++]);
      else if (best[i + 1][j] >= best[i][j + 1]) i++;
      else j++;
    }
    return pairs;
  }

  /**
   * Combine the saved messages of one chat with what is on the page now.
   * The page may show only part of the chat, so a message that is merely absent is kept.
   * Saved messages are replaced only where the page shows something else in their place
   * (an edited message or a retried reply).
   */
  function mergeMessages(prev, cur, when) {
    const stamp = (msgs, seenAt) => msgs.map((m) => ({ role: m.role, text: m.text, seenAt: seenAt || m.seenAt || when }));
    const pairs = align(prev, cur);
    if (!pairs.length) return prev.concat(stamp(cur)); // nothing in common: keep both

    const out = [];
    let i = 0;
    let j = 0;
    pairs.forEach(([pi, cj], n) => {
      const saved = prev.slice(i, pi);
      const page = cur.slice(j, cj);
      // Messages found before a known one are older than it, so they must not look new.
      const seenAt = prev[pi].seenAt;
      if (n === 0) out.push(...saved.slice(0, Math.max(0, saved.length - page.length)), ...stamp(page, seenAt));
      else out.push(...(page.length < saved.length ? saved : stamp(page, seenAt)));
      const keepSaved = prev[pi].text.startsWith(cur[cj].text);
      out.push({ role: prev[pi].role, text: keepSaved ? prev[pi].text : cur[cj].text, seenAt });
      i = pi + 1;
      j = cj + 1;
    });

    let saved = prev.slice(i);
    const page = cur.slice(j);
    if (page.some((m) => m.role === 'user')) {
      saved = []; // the conversation went a different way from here
    } else {
      // Only replies differ: swap those, keep whatever follows them.
      for (let k = 0; k < page.length && saved.length && saved[0].role === 'assistant'; k++) saved = saved.slice(1);
    }
    return out.concat(stamp(page, saved.length ? saved[0].seenAt : null), saved);
  }

  /**
   * Merge a fresh DOM capture of one chat into the thread.
   * Returns { thread, changed }. Never mutates the input thread.
   */
  function upsertSegment(thread, capture, at) {
    const when = at || nowIso();
    const t = JSON.parse(JSON.stringify(thread));
    const page = capture.messages.map((m) => ({ role: m.role, text: hideSecrets(m.text) }));
    const prev = t.segments[capture.chatId];
    const prevMsgs = prev ? prev.messages.map((m) => ({ ...m, text: hideSecrets(m.text) })) : [];

    const messages = mergeMessages(prevMsgs, page, when);

    const changed =
      !prev ||
      prev.messages.length !== messages.length ||
      messages.some((m, i) => !sameMessage(m, prev.messages[i])) ||
      (capture.account && capture.account !== prev.account);

    if (!changed) return { thread, changed: false };

    t.segments[capture.chatId] = {
      chatId: capture.chatId,
      url: capture.url || (prev && prev.url) || null,
      account: capture.account || (prev && prev.account) || 'unknown',
      firstSeenAt: prev ? prev.firstSeenAt : when,
      updatedAt: when,
      syncedAt: prev ? prev.syncedAt : when,
      messages,
    };

    // Pick up the newest handoff summary written by Claude in this chat.
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role !== 'assistant') continue;
      const h = extractHandoff(messages[i].text);
      if (h) {
        // Reopening an older chat must not bring its outdated summary back.
        const src = t.summarySource;
        const at = messages[i].seenAt;
        const newer = !t.summaryAt || at > t.summaryAt || (at === t.summaryAt && src && src.chatId === capture.chatId);
        if (h !== t.summary && newer) {
          t.summary = h;
          t.summaryAt = messages[i].seenAt;
          t.summarySource = { chatId: capture.chatId, index: i };
        }
        break;
      }
    }

    t.updatedAt = when;
    return { thread: t, changed: true };
  }

  /** All real messages across every chat, oldest first, tagged with their chat/account. */
  function timeline(thread) {
    const out = [];
    for (const seg of Object.values(thread.segments)) {
      seg.messages.forEach((m, index) => {
        if (isInjected(m)) return;
        const text = cleanText(m);
        if (!text) return; // e.g. a reply that was only the summary
        out.push({ ...m, text, chatId: seg.chatId, account: seg.account, index });
      });
    }
    out.sort((a, b) => (a.seenAt < b.seenAt ? -1 : a.seenAt > b.seenAt ? 1 : 0));
    return out;
  }

  function clip(text, max) {
    if (text.length <= max) return text;
    const head = Math.floor(max * 0.6);
    const tail = max - head;
    return text.slice(0, head) + '\n[… trimmed …]\n' + text.slice(-tail);
  }

  /** Render messages newest-first into the budget, then restore chronological order. */
  function renderMessages(msgs, budget) {
    const parts = [];
    let used = 0;
    let dropped = 0;
    // Trim long messages only when there is not enough room for all of them.
    const max = msgs.reduce((sum, m) => sum + m.text.length + 60, 0) <= budget ? Infinity : PER_MESSAGE_MAX;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      const who = m.role === 'user' ? `User (${m.account})` : 'Claude';
      const block = `**${who}:**\n${clip(m.text, max)}\n`;
      if (used + block.length > budget) {
        dropped = i + 1;
        break;
      }
      parts.unshift(block);
      used += block.length;
    }
    const note = dropped ? `_(${dropped} older message(s) omitted to save space)_\n\n` : '';
    return note + parts.join('\n');
  }

  /** Prompt that starts a brand-new chat with the whole thread's context. */
  function buildContextPrompt(thread, opts) {
    const budget = (opts && opts.budget) || DEFAULT_BUDGET;
    let msgs = timeline(thread);
    if (thread.summaryAt) msgs = msgs.filter((m) => m.seenAt > thread.summaryAt);

    const lines = [
      MARK_CONTEXT,
      `We are continuing an ongoing thread: "${thread.name}" from an earlier chat. Here is the context carried over.`,
      'Read it, reply with a short recap of where we left off and the next step, then wait for my next message.',
      '',
    ];
    if (thread.summary) {
      lines.push(`## Handoff summary (written ${fmt(thread.summaryAt)})`, thread.summary, '');
      lines.push(msgs.length ? '## Conversation since that summary' : '_(No messages since the summary.)_', '');
    } else {
      lines.push('## Conversation so far', '');
    }
    const summaryLen = lines.join('\n').length;
    if (msgs.length) lines.push(renderMessages(msgs, Math.max(2000, budget - summaryLen)));
    return lines.join('\n').trim();
  }

  /** Messages from OTHER chats that this chat has not seen yet. */
  function pendingCatchUp(thread, chatId) {
    const seg = thread.segments[chatId];
    if (!seg) return [];
    const since = seg.syncedAt || seg.firstSeenAt;
    return timeline(thread).filter((m) => m.chatId !== chatId && m.seenAt > since);
  }

  /** Prompt that brings an older chat (e.g. account A after its limit reset) up to date. */
  function buildCatchUpPrompt(thread, chatId, opts) {
    const budget = (opts && opts.budget) || DEFAULT_BUDGET;
    const msgs = pendingCatchUp(thread, chatId);
    if (!msgs.length) return null;
    const seg = thread.segments[chatId];
    const lines = [
      MARK_CATCHUP,
      `While this chat was paused, the thread "${thread.name}" continued in another chat. Here is what happened there.`,
      'Take it into account, give me a one-paragraph recap of what changed, then wait for my next message.',
      '',
    ];
    if (thread.summary && thread.summaryAt > (seg.syncedAt || seg.firstSeenAt) && thread.summarySource.chatId !== chatId) {
      lines.push('## Latest handoff summary', thread.summary, '');
    }
    lines.push('## New messages from the other chat', '');
    lines.push(renderMessages(msgs, budget));
    return lines.join('\n').trim();
  }

  function markSynced(thread, chatId, at) {
    const t = JSON.parse(JSON.stringify(thread));
    if (t.segments[chatId]) t.segments[chatId].syncedAt = at || nowIso();
    return t;
  }

  function buildHandoffRequest() {
    return [
      MARK_HANDOFF_REQ,
      'Write a handoff summary of this whole conversation so it can be continued in a fresh chat that has no other memory.',
      `Put it between a line "${HANDOFF_START}" and a line "${HANDOFF_END}" (plain text lines, not in a code block).`,
      'Include: Goal; Key decisions and why; Current state (what is done, important file names, code or facts); Open questions; Next steps.',
      'Be complete but concise (under 600 words).',
    ].join('\n');
  }

  function fmt(iso) {
    if (!iso) return 'unknown';
    return iso.replace('T', ' ').slice(0, 16) + ' UTC';
  }

  /** Human-readable export: the same file format the desktop app will read. */
  function toMarkdown(thread) {
    const segs = Object.values(thread.segments).sort((a, b) => (a.firstSeenAt < b.firstSeenAt ? -1 : 1));
    const out = [
      `# ${thread.name}`,
      '',
      `- Thread id: ${thread.id}`,
      `- Created: ${fmt(thread.createdAt)}`,
      `- Updated: ${fmt(thread.updatedAt)}`,
      `- Chats: ${segs.map((s) => `${s.account} (${s.url || s.chatId})`).join(', ') || 'none'}`,
      '',
      '## Handoff summary',
      '',
      thread.summary ? `_Written ${fmt(thread.summaryAt)}_\n\n${thread.summary}` : '_None yet._',
      '',
      '## Timeline',
      '',
    ];
    for (const m of timeline(thread)) {
      out.push(`### ${m.role === 'user' ? 'User' : 'Claude'} · ${m.account} · ${fmt(m.seenAt)}`, '', m.text, '');
    }
    return out.join('\n');
  }

  /** Merge an imported backup into the current store (messages are combined, the newer copy wins conflicts). */
  function mergeStores(current, incoming) {
    const threads = { ...current.threads };
    for (const [id, inc] of Object.entries(incoming.threads || {})) {
      const cur = threads[id];
      if (!cur) {
        threads[id] = inc;
        continue;
      }
      const merged = JSON.parse(JSON.stringify(cur));
      for (const [cid, seg] of Object.entries(inc.segments || {})) {
        const mine = merged.segments[cid];
        if (!mine) {
          merged.segments[cid] = seg;
          continue;
        }
        const [older, newer] = seg.updatedAt > mine.updatedAt ? [mine, seg] : [seg, mine];
        merged.segments[cid] = { ...newer, messages: mergeMessages(older.messages, newer.messages, newer.updatedAt) };
      }
      if (inc.summaryAt && (!cur.summaryAt || inc.summaryAt > cur.summaryAt)) {
        merged.summary = inc.summary;
        merged.summaryAt = inc.summaryAt;
        merged.summarySource = inc.summarySource;
      }
      if (inc.updatedAt > merged.updatedAt) merged.updatedAt = inc.updatedAt;
      threads[id] = merged;
    }
    return { threads, links: { ...(incoming.links || {}), ...(current.links || {}) } };
  }

  function isBackup(data) {
    return !!data && !!data.threads && typeof data.threads === 'object' && Object.values(data.threads).every(
      (t) => t && t.id && t.segments && typeof t.segments === 'object' &&
        Object.values(t.segments).every((s) => s && s.chatId && Array.isArray(s.messages) &&
          s.messages.every((m) => m && typeof m.role === 'string' && typeof m.text === 'string')),
    );
  }

  /**
   * Every change to the saved data, as a function of the current data.
   * The background worker runs these one at a time (see background.js).
   * Returns { patch, result }: patch is what to write (null when nothing changed).
   */
  function applyOp(state, op, args) {
    const threads = { ...state.threads };
    const links = { ...state.links };
    const need = (id) => {
      if (!threads[id]) throw new Error('That thread no longer exists.');
      return threads[id];
    };
    switch (op) {
      case 'createThread': {
        const t = createThread(args.name);
        threads[t.id] = t;
        return { patch: { threads }, result: t };
      }
      case 'renameThread':
        threads[args.threadId] = { ...need(args.threadId), name: args.name };
        return { patch: { threads } };
      case 'deleteThread':
        delete threads[args.threadId];
        for (const [chatId, id] of Object.entries(links)) if (id === args.threadId) delete links[chatId];
        return { patch: { threads, links } };
      case 'link':
        need(args.threadId);
        links[args.chatId] = args.threadId;
        return { patch: { links } };
      case 'unlink':
        delete links[args.chatId];
        return { patch: { links } };
      case 'setSettings':
        return { patch: { settings: { ...state.settings, ...args.patch } } };
      case 'capture': {
        if (!links[args.chatId]) throw new Error('This chat is not linked to a thread.');
        const { thread, changed } = upsertSegment(need(links[args.chatId]), {
          chatId: args.chatId,
          url: args.url,
          account: state.settings.account || 'unknown account',
          messages: args.messages,
        });
        if (!changed) return { patch: null, result: { changed } };
        threads[thread.id] = thread;
        return { patch: { threads }, result: { changed } };
      }
      case 'markSynced':
        threads[args.threadId] = markSynced(need(args.threadId), args.chatId, args.at);
        return { patch: { threads } };
      case 'restore':
        if (!isBackup(args.data)) throw new Error('This is not a valid ContextSync backup.');
        for (const [id, t] of Object.entries(args.data.threads)) args.data.threads[id] = hideSecretsInThread(t);
        return { patch: mergeStores(state, args.data) };
      case 'hideSecrets': {
        // Chats saved before version 1.1 were stored as they were.
        for (const [id, t] of Object.entries(threads)) threads[id] = hideSecretsInThread(t);
        const changed = JSON.stringify(threads) !== JSON.stringify(state.threads);
        return { patch: changed ? { threads } : null };
      }
      default:
        throw new Error('Unknown change: ' + op);
    }
  }

  const CtxCore = {
    applyOp,
    mergeMessages,
    MARK_CONTEXT,
    MARK_CATCHUP,
    MARK_HANDOFF_REQ,
    MARK_AUTO,
    cleanText,
    buildAutoSummarySuffix,
    resolveSettings,
    estimateTokens,
    chatTokens,
    newTokens,
    fitsInNewChat,
    hideSecrets,
    shouldAutoSummarize,
    HANDOFF_START,
    HANDOFF_END,
    nowIso,
    uid,
    chatIdFromUrl,
    createThread,
    isInjected,
    extractHandoff,
    upsertSegment,
    timeline,
    buildContextPrompt,
    pendingCatchUp,
    buildCatchUpPrompt,
    markSynced,
    buildHandoffRequest,
    toMarkdown,
    mergeStores,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CtxCore;
  else root.CtxCore = CtxCore;
})(typeof self !== 'undefined' ? self : this);
