import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatContinuityStore, withChatLock, buildChatInput, retrieveChatMemories } from '../server/chatContinuity.mjs';
import { captureTurnContext, conversationHandoff } from '../src/services/conversationContext.ts';

const dir = mkdtempSync(join(tmpdir(), 'purr-continuity-'));
const store = new ChatContinuityStore(dir);
test.after(() => rmSync(dir, { recursive: true, force: true }));
const first = [{ id: 'u1', role: 'user', content: '【时间】10:00\n\n记住周末看电影' }];
const settings = { id: 'window-a', system: '完整人设：测试角色', model: 'claude-opus-5-5',
  messages: first, context: { memoryJar: '所有罐头', handoff: '' }, tools: ['memories'], requestId: 'request-a' };
const reply = '[语音]周末陪你看\n\n===\n\n[贴纸:抱抱]';
const second = [...first, { role: 'assistant', content: reply }, { id: 'u2', role: 'user', content: '【时间】10:01\n\n说好了' }];

test('a new window carries its full persona and memory and receives its own session', () => {
  const p = store.plan(settings);
  assert.equal(p.resume, false);
  assert.deepEqual(p.pending, first);
  assert.equal(p.updates.memoryJar, '所有罐头');
  assert.notEqual(p.sessionId, store.plan({ ...settings, id: 'window-b' }).sessionId);
  store.complete(settings.id, p, { output: reply, totalCost: 0.12 });
});
test('restart restores the exact session; only new user messages are submitted', () => {
  const p = new ChatContinuityStore(dir).plan({ ...settings, messages: second, requestId: 'request-b' });
  assert.equal(p.resume, true);
  assert.deepEqual(p.pending, second.slice(-1));
  assert.deepEqual(p.updates, {});
  assert.equal(p.previousCost, 0.12);
});
test('new memory is appended as an update while keeping the session', () => {
  const p = store.plan({ ...settings, messages: second, requestId: 'request-b', context: { memoryJar: '所有罐头\n新约定', handoff: '' } });
  assert.equal(p.resume, true);
  assert.equal(p.updates.memoryJar, '所有罐头\n新约定');
});
test('editing old user text restores all history in a fresh session', () => {
  const changed = second.map((m, i) => i ? m : { ...m, content: '改成周日看电影' });
  const p = store.plan({ ...settings, messages: changed, requestId: 'edited' });
  assert.equal(p.resume, false);
  assert.deepEqual(p.pending, changed);
});
test('persona/model changes take effect instead of reusing a stale session', () => {
  for (const override of [{ system: '更新的人设' }, { model: 'other-model' }, { tools: ['other-tools'] }]) {
    assert.equal(store.plan({ ...settings, ...override, messages: second, requestId: 'changed' }).resume, false);
  }
});
test('changed assistant history is detected, including injected background messages', () => {
  const changed = second.map((m) => m.role === 'assistant' ? { ...m, content: '另一条回复' } : m);
  assert.equal(store.plan({ ...settings, messages: changed, requestId: 'changed' }).resume, false);
});
test('voice, sticker and hidden control markers retain their original model content', () => {
  const p = store.plan({ ...settings, id: 'markers', requestId: 'm1' });
  const raw = '[语音]晚安\n\n===\n\n[贴纸:抱抱][记忆:约定|周日电影][[SPOTIFY_PLAYLIST:{"queries":["歌 歌手"]}]]';
  store.complete('markers', p, { output: raw });
  const next = store.plan({ ...settings, id: 'markers', requestId: 'm2', messages: [...first, { role: 'assistant', content: raw }, second.at(-1)] });
  assert.equal(next.resume, true);
});
test('repeated request IDs replay without a new model request and reject changed contents', () => {
  assert.equal(store.plan(settings).replay, reply);
  assert.equal(store.plan({ ...settings, context: { ...settings.context, memories: '检索结果刚更新', p0: '新资料' } }).replay, reply);
  assert.throws(() => store.plan({ ...settings, messages: second }), /内容不一致/);
});
test('unavailable or invalidated native session restores from raw history', () => {
  const p = store.plan({ ...settings, id: 'lost' });
  store.complete('lost', p, { output: reply }); store.invalidate('lost');
  assert.equal(store.plan({ ...settings, id: 'lost', messages: second, requestId: 'retry' }).resume, false);
});
test('long history is preserved and can be searched/paged beyond thirty messages', () => {
  const messages = Array.from({ length: 100 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? 'assistant' : 'user', content: `原话${i}` }));
  store.archive('long', messages, {});
  assert.equal(store.plan({ ...settings, id: 'long', messages }).pending.length, 100);
  assert.equal(store.readHistory('long', '原话0').items[0].text, '原话0');
  assert.equal(store.readHistory('long', '', 10, 40).items[0].index, 30);
  assert.equal(store.readHistory('long').total, 100);
});
test('edited history retains the previous raw revision', () => {
  store.archive('revisions', first, {});
  store.archive('revisions', [{ ...first[0], content: '新的原话' }], {});
  assert.equal(readdirSync(dir).filter((f) => f.startsWith('revisions.revision-')).length, 1);
  assert.throws(() => store.readHistory('../outside'), /编号无效/);
});
test('shared-screen attachments remain in history after refresh without hiding message edits', () => {
  const source = { id: 'screen-u1', role: 'user', content: '看看这里' };
  const attached = { ...source, screenBase: source.content,
    content: [{ type: 'text', text: source.content }, { type: 'image_url', image_url: { url: 'data:image/png;base64,eA==' } }] };
  store.archive('screens', [attached], {});
  assert.deepEqual(store.restoreAttachments('screens', [source]), [attached]);
  const edited = { ...source, content: '我改了这句话' };
  assert.deepEqual(store.restoreAttachments('screens', [edited]), [edited]);
});
test('handoff import preserves original old-window text and never replaces a newer archive', () => {
  store.importHistory('handoff', first);
  store.importHistory('handoff', [{ role: 'user', content: '过时副本' }]);
  assert.equal(store.readHistory('handoff').items[0].text, first[0].content);
});
test('group model IDs reach continuity and isolate their state from the single-chat window', async () => {
  const id = 'window-a.group.jiake-opus-5-5';
  const anotherModel = 'window-a.group.jiake-opus-4-8';
  await withChatLock(id, async () => {
    const plan = store.plan({ ...settings, id, requestId: 'group-first' });
    store.archive(id, first, {});
    store.complete(id, plan, { output: reply });
    assert.deepEqual(store.readHistory(id).items.map((item) => item.text), [first[0].content]);
    assert.equal(store.load(anotherModel), null);
    assert.notEqual(store.load(settings.id).sessionId, plan.sessionId);
    const next = store.plan({ ...settings, id, messages: second, requestId: 'group-next' });
    assert.equal(next.resume, true);
    assert.equal(next.sessionId, plan.sessionId);
  });
  await assert.rejects(withChatLock('window-a.extra.model', () => {}), /编号无效/);
  assert.throws(() => store.readHistory('window-a.group.'), /编号无效/);
});
test('a group member can resume after listening without sending an assistant bubble', () => {
  const id = 'window-a.group.jiake-opus-5-5';
  const plan = store.plan({ ...settings, id, requestId: 'listen-only' });
  store.complete(id, plan, { output: '[[不回复]]' });
  const messages = [...first, second.at(-1)];
  const followUp = store.plan({ ...settings, id, messages, requestId: 'after-listening' });
  assert.equal(followUp.resume, true);
  assert.equal(followUp.sessionId, plan.sessionId);
  assert.deepEqual(followUp.pending, second.slice(-1));
  const singleId = 'single-listen-check';
  const single = store.plan({ ...settings, id: singleId, requestId: 'first-single' });
  store.complete(singleId, single, { output: '[[不回复]]' });
  assert.equal(store.plan({ ...settings, id: singleId, messages, requestId: 'next-single' }).resume, false);
});
test('same-window work is serialized while other windows remain independent', async () => {
  const order = []; let release;
  const gate = new Promise((r) => { release = r; });
  const one = withChatLock('lock', async () => { order.push('one'); await gate; order.push('done'); });
  await Promise.resolve();
  const two = withChatLock('lock', async () => order.push('two'));
  await withChatLock('other', async () => order.push('other'));
  assert.deepEqual(order, ['one', 'other']); release(); await Promise.all([one, two]);
  assert.deepEqual(order, ['one', 'other', 'done', 'two']);
});
test('continuation attaches all newly sent images in their original order', () => {
  const a = { role: 'user', content: [{ type: 'image_url', image_url: { url: 'image-a' } }] };
  const b = { role: 'user', content: [{ type: 'image_url', image_url: { url: 'image-b' } }] };
  const input = buildChatInput({ resume: true, pending: [a, b], updates: {} }, (content) => content.map((p) => ({ type: 'image', url: p.image_url.url })));
  assert.deepEqual(input.message.content.filter((p) => p.type === 'image').map((p) => p.url), ['image-a', 'image-b']);
});
test('a cleared memory snapshot explicitly replaces the previous version', () => {
  const input = buildChatInput({ resume: true, pending: [second.at(-1)], updates: { memoryJar: '' } }, () => []);
  assert.match(JSON.stringify(input), /memoryJar/);
});
test('time and usage context remain attached to their original message across turns/refresh', () => {
  const snapshots = new Map(); const turns = [{ id: 'one', role: 'user' }];
  const p = captureTurnContext(turns, snapshots, '10:00', '足迹', 0, 20_000_000);
  assert.equal(snapshots.get('one'), '10:00足迹');
  captureTurnContext(turns, snapshots, '10:01', '新足迹', p.lastLiveAt, 20_060_000);
  assert.equal(snapshots.get('one'), '10:00足迹');
  const restored = [{ ...turns[0], requestContext: snapshots.get('one') }];
  captureTurnContext(restored, new Map(), '11:00', '其它足迹', 0, 23_600_000);
  assert.equal(restored[0].requestContext, '10:00足迹');
  captureTurnContext([...restored, { id: 'two', role: 'user' }], snapshots, '10:02', '足迹', p.lastLiveAt, 20_120_000);
  assert.equal(snapshots.get('two'), '10:02');
});
test('new-window handoff preserves roles, timestamps and the source-window lookup reference', () => {
  const handoff = conversationHandoff('previous-window', [{ role: 'user', content: '周日看电影', at: 1 }, { role: 'assistant', content: '[语音]说好了', at: 2 }]);
  assert.match(handoff, /previous-window/); assert.match(handoff, /她：周日看电影/);
  assert.match(handoff, /你：\[语音\]说好了/); assert.match(handoff, /read_chat_history/);
});
test('background memory retrieval uses internal endpoints and preserves request scope', async (t) => {
  const old = process.env.TANG_INTERNAL_KEY; process.env.TANG_INTERNAL_KEY = 'test-only';
  t.after(() => { if (old === undefined) delete process.env.TANG_INTERNAL_KEY; else process.env.TANG_INTERNAL_KEY = old; });
  const calls = [];
  const text = await retrieveChatMemories(first, { context: { request_id: 'r', window_id: 'w' } }, async (url, init) => {
    calls.push({ url, init });
    return { ok: true, json: async () => ({ items: [{ id: 'memory-a', title: '约定', content: '周日看电影' }] }) };
  });
  assert.equal(calls.length, 1); assert.match(calls[0].url, /internal\/memory\/search/);
  assert.equal(new URL(calls[0].url).searchParams.get('window_id'), 'w'); assert.match(text, /周日看电影/);
});
test('Chinese memory retrieval falls back to meaningful words and labels partial excerpts', async (t) => {
  const old = process.env.TANG_INTERNAL_KEY; process.env.TANG_INTERNAL_KEY = 'test-only';
  t.after(() => { if (old === undefined) delete process.env.TANG_INTERNAL_KEY; else process.env.TANG_INTERNAL_KEY = old; });
  const queries = [];
  const text = await retrieveChatMemories([{ role: 'user', content: '还记得周末的电影约定吗？' }], {}, async (url) => {
    const q = new URL(url).searchParams.get('query'); queries.push(q);
    return { ok: true, json: async () => ({ items: q === '电影' ? [{ id: 'film', title: '电影约定', content: '电影细节'.repeat(600) }] : [] }) };
  });
  assert.ok(queries.includes('电影')); assert.match(text, /id=film/); assert.match(text, /摘录/);
});
