/*
 * Background worker: the only place that writes saved data.
 * Tabs and the popup send it changes, and it applies them one at a time to the latest
 * data, so two tabs saving at the same moment cannot erase each other's work.
 */
'use strict';
importScripts('core.js', 'store.js');

let queue = Promise.resolve();

async function run({ op, args }) {
  const { patch, result } = self.CtxCore.applyOp(await self.CtxStore.load(), op, args || {});
  if (patch) await chrome.storage.local.set(patch); // one call: all of it is saved, or none
  return result;
}

function explain(error) {
  const text = String((error && error.message) || error);
  return /quota|no space|disk/i.test(text)
    ? 'Your browser has no room left to save. Export and delete old threads, or free up disk space.'
    : text;
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (!msg || msg.type !== 'ctxsync-write') return false;
  const job = queue.then(() => run(msg));
  queue = job.catch(() => {}); // a failed save must not block the next one
  job.then((result) => reply({ ok: true, result }), (e) => reply({ ok: false, error: explain(e) }));
  return true; // async reply
});
