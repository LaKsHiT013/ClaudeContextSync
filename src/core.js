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

  /** Real user messages written since the last summary (all chats of the thread). */
  function userMessagesSinceSummary(thread) {
    return timeline(thread).filter((m) => m.role === 'user' && (!thread.summaryAt || m.seenAt > thread.summaryAt)).length;
  }

  /**
   * Should the next message sent in this chat carry a summary request?
   * every: send one every N user messages (0 = only when the limit is near).
   */
  function shouldAutoSummarize(thread, chatId, opts) {
    const every = opts && typeof opts.every === 'number' ? opts.every : 3;
    const seg = thread.segments[chatId];
    if (seg) {
      // Asked in the latest message already: never ask in two messages in a row.
      const lastUser = [...seg.messages].reverse().find((m) => m.role === 'user');
      if (lastUser && lastUser.text.includes(MARK_AUTO)) return false;
    }
    if (opts && opts.nearLimit) return true;
    if (!every) return false;
    return userMessagesSinceSummary(thread) >= every;
  }

  function sameMessage(a, b) {
    return a && b && a.role === b.role && a.text === b.text;
  }

  /**
   * Merge a fresh DOM capture of one chat into the thread.
   * Returns { thread, changed }. Never mutates the input thread.
   */
  function upsertSegment(thread, capture, at) {
    const when = at || nowIso();
    const t = JSON.parse(JSON.stringify(thread));
    const prev = t.segments[capture.chatId];
    const prevMsgs = prev ? prev.messages : [];

    const messages = capture.messages.map((m, i) => {
      const old = prevMsgs[i];
      // Keep the original seenAt when the message is unchanged, or when it is the
      // last one and was still streaming at the previous capture (text grew).
      const keep =
        old && old.role === m.role && (old.text === m.text || (i === prevMsgs.length - 1 && m.text.startsWith(old.text.slice(0, 200))));
      return { role: m.role, text: m.text, seenAt: keep ? old.seenAt : when };
    });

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
        if (h !== t.summary) {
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
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      const who = m.role === 'user' ? `User (${m.account})` : 'Claude';
      const block = `**${who}:**\n${clip(m.text, PER_MESSAGE_MAX)}\n`;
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
      `We are continuing an ongoing thread: "${thread.name}". The previous chat hit a usage limit, so here is the context carried over.`,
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

  /** Merge an imported backup into the current store (newer segment wins). */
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
        if (!mine || seg.updatedAt > mine.updatedAt) merged.segments[cid] = seg;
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

  const CtxCore = {
    MARK_CONTEXT,
    MARK_CATCHUP,
    MARK_HANDOFF_REQ,
    MARK_AUTO,
    cleanText,
    buildAutoSummarySuffix,
    userMessagesSinceSummary,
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
