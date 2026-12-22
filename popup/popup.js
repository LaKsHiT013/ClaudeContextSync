/* Popup: shows what the current claude.ai tab is doing and lists saved threads. */
(function () {
  'use strict';
  const C = window.CtxCore;
  const Store = window.CtxStore;
  const $ = (id) => document.getElementById(id);

  let tab = null;
  let pageStatus = null;

  // ---------- helpers ----------

  function toast(text) {
    const t = $('toast');
    t.textContent = text;
    t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => (t.hidden = true), 2500);
  }

  /** Run a handler and show the reason if it fails. */
  function guard(fn) {
    return async (e) => {
      try {
        await fn(e);
      } catch (err) {
        toast(err.message);
      }
    };
  }

  function el(tag, attrs, ...children) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'onclick') n.addEventListener('click', guard(v));
      else if (k === 'class') n.className = v;
      else n.setAttribute(k, v);
    }
    for (const c of children) n.append(c);
    return n;
  }

  function ago(iso) {
    if (!iso) return 'never';
    const s = Math.round((Date.now() - new Date(iso)) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    return Math.round(s / 86400) + ' d ago';
  }

  function download(name, text, type) {
    const url = URL.createObjectURL(new Blob([text], { type }));
    el('a', { href: url, download: name }).click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function slug(s) {
    return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'thread';
  }

  async function send(msg) {
    if (!tab) return { ok: false, error: 'No claude.ai tab.' };
    try {
      return await chrome.tabs.sendMessage(tab.id, msg);
    } catch (e) {
      return { ok: false, error: 'Reload the claude.ai tab (the extension was just installed or updated).' };
    }
  }

  async function act(msg, okText) {
    const res = await send(msg);
    toast(res && res.ok ? okText : (res && res.error) || 'Something went wrong.');
    await render();
    return res;
  }

  // ---------- "This tab" section ----------

  function threadSelect(threads) {
    const s = el('select', {});
    for (const t of Object.values(threads).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))) {
      s.append(el('option', { value: t.id }, t.name));
    }
    return s;
  }

  function sizeMeter(p) {
    const long = p.longChat && p.chatTokens >= p.longChat;
    const size = p.chatTokens < 1000 ? 'under 1k' : `about ${Math.round(p.chatTokens / 1000)}k`;
    const box = el('div', { class: 'meter' + (long ? ' long' : ''), title: 'Estimated from the text of the messages. Attachments and hidden thinking are not counted.' },
      el('div', { class: 'small' }, `Chat size: ${size} tokens${long ? '. Time to continue in a new chat.' : ''}`));
    if (p.longChat) {
      const fill = el('div', { class: 'fill' });
      fill.style.width = Math.min(100, Math.round((p.chatTokens / p.longChat) * 100)) + '%';
      box.append(el('div', { class: 'track' }, fill));
    }
    return box;
  }

  async function renderHere(data) {
    const status = $('here-status');
    const box = $('here-actions');
    box.replaceChildren();

    if (!tab) {
      status.textContent = 'Open claude.ai in this tab to save or continue a thread.';
      return;
    }
    if (!pageStatus || !pageStatus.ok) {
      status.textContent = (pageStatus && pageStatus.error) || 'Could not reach the page. Reload the claude.ai tab.';
      return;
    }

    const threads = data.threads;
    const hasThreads = Object.keys(threads).length > 0;
    const p = pageStatus;

    // New chat page: offer to continue a thread.
    if (!p.chatId) {
      status.textContent = p.pendingThreadId
        ? `Context inserted for “${(threads[p.pendingThreadId] || {}).name}”. Press Enter in claude.ai to send it; this chat will be linked.`
        : 'New chat. Pick a thread to continue here:';
      if (hasThreads) {
        const sel = threadSelect(threads);
        box.append(
          el('div', { class: 'row' }, sel, el('button', {
            onclick: () => act({ type: 'injectContext', threadId: sel.value }, 'Context added to the message box. Review it and press Enter.'),
          }, 'Continue thread')),
        );
      } else {
        box.append(el('p', { class: 'muted' }, 'No threads saved yet.'));
      }
      return;
    }

    const thread = p.threadId && threads[p.threadId];
    if (thread) {
      const seg = thread.segments[p.chatId];
      status.textContent = `Linked to “${thread.name}” · ${p.userCount} from you, ${p.replyCount} from Claude · saved ${ago(seg && seg.updatedAt)}`;
      if (p.userCount && !p.replyCount) {
        box.append(el('p', { class: 'warn' }, 'Claude’s replies are not being detected on this page. See “If messages are missing” in the README.'));
      }
      if (p.saveError) box.append(el('p', { class: 'warn' }, 'This chat is not being saved. ' + p.saveError));
      const stack = el('div', { class: 'stack' },
        el('button', {
          onclick: async () => {
            const res = await act({ type: 'continueInNewChat' }, 'Opening a new chat…');
            if (res.ok) window.close();
          },
        }, 'Continue in a new chat'),
        el('button', { class: 'ghost', onclick: () => act({ type: 'capture' }, 'Saved.') }, 'Save now'),
        el('button', {
          class: 'ghost',
          onclick: () => act({ type: 'requestHandoff' }, 'Summary request added. Press Enter; the reply is saved automatically.'),
          title: 'Do this before you run out of messages: Claude writes a compact summary that makes the next chat cheaper.',
        }, 'Ask Claude for a handoff summary'),
      );
      if (p.pendingCatchUp) {
        stack.prepend(el('button', {
          onclick: () => act({ type: 'injectCatchUp', threadId: thread.id }, 'Catch-up added to the message box. Press Enter.'),
        }, `Add catch-up (${p.pendingCatchUp} new from other chat)`));
      }
      stack.append(el('button', { class: 'ghost', onclick: () => act({ type: 'unlink' }, 'Unlinked.') }, 'Unlink this chat'));
      box.append(stack);
      let autoLine;
      if (p.autoArmed) autoLine = 'Your next message will also ask Claude to update the summary.';
      else if (p.summaryAfter) autoLine = `Next automatic summary: ${Math.min(99, Math.round((p.newTokens / p.summaryAfter) * 100))}% of the way there.`;
      else autoLine = 'Automatic summary is off.';
      if (p.nearLimit) autoLine = 'Close to the limit. ' + autoLine;
      box.prepend(sizeMeter(p), el('p', { class: 'muted small' }, (thread.summary ? `Summary updated ${ago(thread.summaryAt)}. ` : 'No summary yet. ') + autoLine));
      if (p.limit) box.prepend(el('p', { class: 'muted' }, 'Limit reached here. When you can chat again, open a new chat and use “Continue thread”.'));
      return;
    }

    // Unlinked existing chat.
    status.textContent = p.messageCount
      ? `${p.messageCount} messages found. This chat is not saved yet.`
      : 'No messages detected on this page. If the chat has messages, claude.ai may have changed its layout (see README).';
    const name = el('input', { placeholder: 'New thread name, e.g. AI Planner' });
    box.append(
      el('div', { class: 'row' }, name, el('button', {
        onclick: async () => {
          const t = await Store.write('createThread', { name: name.value });
          await act({ type: 'link', threadId: t.id }, `Started “${t.name}” from this chat.`);
        },
      }, 'Start thread')),
    );
    if (hasThreads) {
      const sel = threadSelect(threads);
      box.append(el('div', { class: 'row' }, sel, el('button', {
        class: 'ghost',
        onclick: () => act({ type: 'link', threadId: sel.value }, 'Linked.'),
      }, 'Add to thread')));
    }
  }

  // ---------- threads list ----------

  function renderThreads(data) {
    const list = $('threads');
    list.replaceChildren();
    const threads = Object.values(data.threads).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
    $('no-threads').hidden = threads.length > 0;

    for (const t of threads) {
      const segs = Object.values(t.segments);
      const accounts = [...new Set(segs.map((s) => s.account))].join(', ') || '—';
      const msgs = C.timeline(t).length;
      list.append(el('li', {},
        el('div', { class: 'name' }, t.name),
        el('div', { class: 'meta' }, `${segs.length} chat(s) · ${msgs} messages · ${accounts}`),
        el('div', { class: 'meta' }, `Updated ${ago(t.updatedAt)} · summary ${t.summary ? ago(t.summaryAt) : 'none'}`),
        el('div', { class: 'row' },
          el('button', {
            class: 'ghost',
            onclick: async () => {
              await navigator.clipboard.writeText(C.buildContextPrompt(t));
              toast('Context copied. Paste it into any chat.');
            },
          }, 'Copy context'),
          el('button', { class: 'ghost', onclick: () => download(slug(t.name) + '.md', C.toMarkdown(t), 'text/markdown') }, 'Export .md'),
          el('button', {
            class: 'ghost',
            onclick: async () => {
              const name = prompt('Rename thread', t.name);
              if (!name || !name.trim()) return;
              await Store.write('renameThread', { threadId: t.id, name: name.trim() });
              await render();
            },
          }, 'Rename'),
          el('button', {
            class: 'ghost',
            onclick: async () => {
              if (!confirm(`Delete “${t.name}” and its saved context from this browser? This cannot be undone.`)) return;
              await Store.write('deleteThread', { threadId: t.id });
              await render();
            },
          }, 'Delete'),
        ),
      ));
    }
  }

  // ---------- backup ----------

  $('backup').addEventListener('click', async () => {
    const { threads, links } = await Store.load();
    const stamp = new Date().toISOString().slice(0, 10);
    download(`contextsync-backup-${stamp}.json`, JSON.stringify({ version: 1, threads, links }, null, 2), 'application/json');
  });

  $('restore').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      await Store.write('restore', { data: JSON.parse(await file.text()) });
      toast('Backup merged.');
    } catch (err) {
      toast('Could not restore: ' + err.message);
    }
    e.target.value = '';
    await render();
  });

  // ---------- account label ----------

  $('account').addEventListener('change', guard(async (e) => {
    await Store.write('setSettings', { patch: { account: e.target.value.trim() } });
    await send({ type: 'capture' }); // relabel the current chat right away
    toast('Account label saved.');
    await render();
  }));

  $('summary-mode').addEventListener('change', guard(async (e) => {
    await Store.write('setSettings', { patch: { autoSummary: e.target.value } });
    toast(e.target.value === 'off' ? 'Automatic summary off (still runs when the limit is close).' : 'Saved.');
    await render();
  }));

  $('long-chat').addEventListener('change', guard(async (e) => {
    await Store.write('setSettings', { patch: { longChat: Number(e.target.value) } });
    toast('Saved.');
    await render();
  }));

  // ---------- main ----------

  async function render() {
    const data = await Store.load();
    $('account').value = data.settings.account || '';
    $('account-warn').hidden = !!data.settings.account;
    const { summaryMode, longChat } = C.resolveSettings(data.settings);
    $('summary-mode').value = summaryMode;
    $('long-chat').value = String(longChat);
    pageStatus = tab ? await send({ type: 'status' }) : null;
    await renderHere(data);
    renderThreads(data);
  }

  (async function init() {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
    tab = active && active.url && active.url.startsWith('https://claude.ai/') ? active : null;
    await render();
  })();
})();
