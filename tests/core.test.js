/*
 * Tests for src/core.js. Run with either:
 *   node tests/core.test.js
 *   cat src/core.js tests/core.test.js | osascript -l JavaScript -     (macOS, no Node needed)
 */
var C = typeof CtxCore !== 'undefined' ? CtxCore : require('../src/core.js');
var log = typeof console !== 'undefined' ? console.log.bind(console) : function () {};
var passed = 0;
var failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    log('ok   ' + name);
  } catch (e) {
    failed++;
    log('FAIL ' + name + ': ' + e.message);
  }
}
function eq(a, b, msg) {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error((msg || 'not equal') + ': ' + JSON.stringify(a) + ' vs ' + JSON.stringify(b));
}
function ok(v, msg) {
  if (!v) throw new Error(msg || 'expected truthy');
}

var T1 = '2026-12-19T10:00:00.000Z';
var T2 = '2026-12-19T11:00:00.000Z';
var T3 = '2026-12-19T12:00:00.000Z';
var T4 = '2026-12-19T13:00:00.000Z';

function u(text) { return { role: 'user', text: text }; }
function a(text) { return { role: 'assistant', text: text }; }

test('chatIdFromUrl', function () {
  eq(C.chatIdFromUrl('https://claude.ai/chat/1234-abcd'), '1234-abcd');
  eq(C.chatIdFromUrl('https://claude.ai/new'), null);
});

test('upsert keeps seenAt for unchanged messages and reports no change', function () {
  var t = C.createThread('P');
  var r1 = C.upsertSegment(t, { chatId: 'A', account: 'Acc A', messages: [u('hi'), a('hello')] }, T1);
  ok(r1.changed);
  var r2 = C.upsertSegment(r1.thread, { chatId: 'A', account: 'Acc A', messages: [u('hi'), a('hello')] }, T2);
  ok(!r2.changed, 'same capture should not change');
  var r3 = C.upsertSegment(r1.thread, { chatId: 'A', account: 'Acc A', messages: [u('hi'), a('hello'), u('next')] }, T2);
  eq(r3.thread.segments.A.messages.map(function (m) { return m.seenAt; }), [T1, T1, T2]);
});

test('streaming reply that grew keeps its first seenAt', function () {
  var t = C.upsertSegment(C.createThread('P'), { chatId: 'A', account: 'x', messages: [u('q'), a('Partial ans')] }, T1).thread;
  t = C.upsertSegment(t, { chatId: 'A', account: 'x', messages: [u('q'), a('Partial answer, now complete.')] }, T2).thread;
  eq(t.segments.A.messages[1].seenAt, T1);
  eq(t.segments.A.messages[1].text, 'Partial answer, now complete.');
});

test('does not mutate the input thread', function () {
  var t = C.createThread('P');
  C.upsertSegment(t, { chatId: 'A', account: 'x', messages: [u('hi')] }, T1);
  eq(Object.keys(t.segments).length, 0);
});

test('handoff summary is extracted and excluded from the timeline', function () {
  var reply = 'Sure.\n' + C.HANDOFF_START + '\nGoal: build X\nNext: Y\n' + C.HANDOFF_END;
  var t = C.upsertSegment(C.createThread('P'), {
    chatId: 'A', account: 'x',
    messages: [u('build X'), a('ok'), u(C.buildHandoffRequest()), a(reply)],
  }, T1).thread;
  eq(t.summary, 'Goal: build X\nNext: Y');
  eq(C.timeline(t).map(function (m) { return m.text; }), ['build X', 'ok', 'Sure.']);
});

test('context prompt contains conversation, marker and is filtered by summary time', function () {
  var t = C.upsertSegment(C.createThread('Planner'), { chatId: 'A', account: 'Acc A', messages: [u('old q'), a('old a')] }, T1).thread;
  var p1 = C.buildContextPrompt(t);
  ok(p1.indexOf(C.MARK_CONTEXT) === 0, 'starts with marker');
  ok(p1.indexOf('old q') > 0 && p1.indexOf('"Planner"') > 0);

  var reply = C.HANDOFF_START + '\nSUMMARY TEXT\n' + C.HANDOFF_END;
  t = C.upsertSegment(t, { chatId: 'A', account: 'Acc A', messages: [u('old q'), a('old a'), u(C.buildHandoffRequest()), a(reply)] }, T2).thread;
  t = C.upsertSegment(t, { chatId: 'A', account: 'Acc A', messages: [u('old q'), a('old a'), u(C.buildHandoffRequest()), a(reply), u('after q')] }, T3).thread;
  var p2 = C.buildContextPrompt(t);
  ok(p2.indexOf('SUMMARY TEXT') > 0, 'has summary');
  ok(p2.indexOf('after q') > 0, 'has newer message');
  ok(p2.indexOf('old q') === -1, 'older messages covered by summary are left out');
});

test('injected context in the new chat is not captured as conversation', function () {
  var t = C.upsertSegment(C.createThread('P'), { chatId: 'A', account: 'Acc A', messages: [u('q1'), a('a1')] }, T1).thread;
  var ctx = C.buildContextPrompt(t);
  t = C.upsertSegment(t, { chatId: 'B', account: 'Acc B', messages: [u(ctx), a('recap'), u('q2')] }, T2).thread;
  eq(C.timeline(t).map(function (m) { return m.text; }), ['q1', 'a1', 'recap', 'q2']);
});

test('catch-up: account A sees what happened on account B, and only once', function () {
  var t = C.upsertSegment(C.createThread('P'), { chatId: 'A', account: 'Acc A', messages: [u('q1'), a('a1')] }, T1).thread;
  // Limit hit on A; continue on B.
  t = C.upsertSegment(t, { chatId: 'B', account: 'Acc B', messages: [u(C.buildContextPrompt(t)), a('recap'), u('q2'), a('a2')] }, T2).thread;

  eq(C.pendingCatchUp(t, 'B').length, 0, 'B already has A\'s context');
  var pend = C.pendingCatchUp(t, 'A').map(function (m) { return m.text; });
  eq(pend, ['recap', 'q2', 'a2']);

  var prompt = C.buildCatchUpPrompt(t, 'A');
  ok(prompt.indexOf(C.MARK_CATCHUP) === 0 && prompt.indexOf('q2') > 0);

  t = C.markSynced(t, 'A', T3);
  eq(C.pendingCatchUp(t, 'A').length, 0, 'nothing pending after sync');
  eq(C.buildCatchUpPrompt(t, 'A'), null);

  // A continues after the reset (catch-up message itself is ignored); now B has pending items.
  t = C.upsertSegment(t, { chatId: 'A', account: 'Acc A', messages: [u('q1'), a('a1'), u(prompt), a('got it'), u('q3')] }, T4).thread;
  eq(C.pendingCatchUp(t, 'B').map(function (m) { return m.text; }), ['got it', 'q3']);
});

test('budget keeps the newest messages and notes omissions', function () {
  var msgs = [];
  for (var i = 0; i < 50; i++) { msgs.push(u('question ' + i + ' ' + new Array(200).join('x'))); msgs.push(a('answer ' + i)); }
  var t = C.upsertSegment(C.createThread('P'), { chatId: 'A', account: 'x', messages: msgs }, T1).thread;
  var p = C.buildContextPrompt(t, { budget: 3000 });
  ok(p.length < 4000, 'within budget: ' + p.length);
  ok(p.indexOf('answer 49') > 0, 'newest kept');
  ok(p.indexOf('question 0 ') === -1, 'oldest dropped');
  ok(p.indexOf('omitted') > 0, 'notes omission');
});

test('very long single message is clipped head and tail', function () {
  var big = 'START' + new Array(10000).join('y') + 'END';
  var t = C.upsertSegment(C.createThread('P'), { chatId: 'A', account: 'x', messages: [u(big)] }, T1).thread;
  var p = C.buildContextPrompt(t);
  ok(p.indexOf('START') > 0 && p.indexOf('END') > 0 && p.indexOf('trimmed') > 0);
});

test('mergeStores keeps newer segments and summary from a backup', function () {
  var base = C.upsertSegment(C.createThread('P'), { chatId: 'A', account: 'x', messages: [u('1')] }, T1).thread;
  var newer = C.upsertSegment(base, { chatId: 'A', account: 'x', messages: [u('1'), a('2')] }, T2).thread;
  newer = C.upsertSegment(newer, { chatId: 'B', account: 'y', messages: [u('3')] }, T3).thread;
  var cur = { threads: {}, links: { A: base.id } };
  cur.threads[base.id] = base;
  var inc = { threads: {}, links: { B: base.id } };
  inc.threads[base.id] = newer;
  var m = C.mergeStores(cur, inc);
  eq(m.threads[base.id].segments.A.messages.length, 2);
  ok(m.threads[base.id].segments.B, 'segment B added');
  eq(m.links, { B: base.id, A: base.id });
});

test('markdown export lists summary and timeline', function () {
  var t = C.upsertSegment(C.createThread('My Project'), { chatId: 'A', account: 'Acc A', messages: [u('hello'), a('hi')] }, T1).thread;
  var md = C.toMarkdown(t);
  ok(md.indexOf('# My Project') === 0 && md.indexOf('### User · Acc A') > 0 && md.indexOf('hello') > 0);
});

test('auto summary: armed after N user messages, not twice in a row, reset by summary', function () {
  var msgs = [u('q1'), a('a1'), u('q2'), a('a2')];
  var t = C.upsertSegment(C.createThread('P'), { chatId: 'A', account: 'x', messages: msgs }, T1).thread;
  eq(C.userMessagesSinceSummary(t), 2);
  ok(!C.shouldAutoSummarize(t, 'A', { every: 3 }), 'not yet at 2');
  ok(C.shouldAutoSummarize(t, 'A', { every: 3, nearLimit: true }), 'near limit forces it');
  ok(!C.shouldAutoSummarize(t, 'A', { every: 0 }), 'off');

  msgs = msgs.concat([u('q3'), a('a3')]);
  t = C.upsertSegment(t, { chatId: 'A', account: 'x', messages: msgs }, T2).thread;
  ok(C.shouldAutoSummarize(t, 'A', { every: 3 }), 'armed at 3');

  // The 4th message carries the request; reply not in yet -> do not ask again.
  msgs = msgs.concat([u('q4' + C.buildAutoSummarySuffix())]);
  t = C.upsertSegment(t, { chatId: 'A', account: 'x', messages: msgs }, T3).thread;
  ok(!C.shouldAutoSummarize(t, 'A', { every: 3, nearLimit: true }), 'already asked');

  // Reply arrives with the summary -> counter resets.
  msgs = msgs.concat([a('answer 4\n' + C.HANDOFF_START + '\nSUM\n' + C.HANDOFF_END)]);
  t = C.upsertSegment(t, { chatId: 'A', account: 'x', messages: msgs }, T4).thread;
  eq(t.summary, 'SUM');
  eq(C.userMessagesSinceSummary(t), 0);
  ok(!C.shouldAutoSummarize(t, 'A', { every: 3 }));
});

test('auto summary bookkeeping is stripped from saved conversation', function () {
  var reply = 'Here is the fix.\n\n' + C.HANDOFF_START + '\nGoal: G\n' + C.HANDOFF_END;
  var t = C.upsertSegment(C.createThread('P'), {
    chatId: 'A', account: 'x',
    messages: [u('please fix the bug' + C.buildAutoSummarySuffix()), a(reply)],
  }, T1).thread;
  eq(C.timeline(t).map(function (m) { return m.text; }), ['please fix the bug', 'Here is the fix.']);
  eq(t.summary, 'Goal: G');
});

test('a reply that is only a summary block is dropped from the timeline', function () {
  var t = C.upsertSegment(C.createThread('P'), {
    chatId: 'A', account: 'x',
    messages: [u('q' + C.buildAutoSummarySuffix()), a(C.HANDOFF_START + '\nS\n' + C.HANDOFF_END)],
  }, T1).thread;
  eq(C.timeline(t).map(function (m) { return m.text; }), ['q']);
});

log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed && typeof process !== 'undefined') process.exit(1);
if (failed && typeof process === 'undefined') throw new Error(failed + ' test(s) failed');
