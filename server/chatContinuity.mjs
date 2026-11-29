import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const hash = (value) => createHash('sha256').update(JSON.stringify(value) ?? '"__undefined__"').digest('hex');
// Group chats keep a separate continuity record for each CC model.
const validId = (id) => typeof id === 'string' && id.length <= 100 &&
  /^[a-zA-Z0-9_-]+(?:\.group\.[a-zA-Z0-9_-]+)?$/.test(id);
const defaultDir = () => process.env.CHAT_CONTINUITY_DIR || join(dirname(fileURLToPath(import.meta.url)), 'data', 'chat-continuity');
const locks = new Map();

export const isGroupChatSilence = (id, output) =>
  typeof id === 'string' && id.includes('.group.') && output?.trim() === '[[不回复]]';

export async function withChatLock(id, run) {
  if (!validId(id)) throw new Error('聊天窗口编号无效');
  const previous = locks.get(id) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const tail = previous.then(() => gate);
  locks.set(id, tail);
  await previous;
  try { return await run(); }
  finally { release(); if (locks.get(id) === tail) locks.delete(id); }
}

function readJSON(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}
function atomicJSON(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  renameSync(tmp, path);
}

// Match the app's visible bubbles, including its voice/sticker/control markers.
export function visibleAssistant(raw) {
  let text = String(raw || '').replace(/\[\[SPOTIFY_PLAYLIST:[\s\S]*?\]\]/g, '')
    .replace(/\[记忆[:：][^\]|]+[|｜][^\]]+\]/g, '');
  const packets = [];
  text = text.replace(/\[红包[:：]([\d.]+)[|｜]([^\]]*)\]/g, (_, amount, note) => {
    packets.push({ amount: Number(amount), note: note.trim() }); return '';
  });
  const parts = text.split(/\n\s*={3,}\s*\n/).map((v) => v.trim()).filter(Boolean);
  if (packets.length) {
    const { amount, note } = packets[0];
    const packet = `(我给你发了个红包：$${amount}${note ? `，写着"${note}"` : ''})`;
    if (parts.length) parts[parts.length - 1] = packet; else parts.push(packet);
  }
  return parts.join('\n\n===\n\n').trim();
}
const textOf = (m) => typeof m.content === 'string' ? m.content : (m.content || [])
  .map((p) => p.type === 'text' ? p.text : '[图片原文件已保留]').join('\n');

export class ChatContinuityStore {
  constructor(dir = defaultDir()) { this.dir = dir; }
  path(id, kind = 'state') {
    if (!validId(id)) throw new Error('聊天窗口编号无效');
    return join(this.dir, `${id}.${kind}.json`);
  }
  load(id) { return readJSON(this.path(id)); }
  restoreAttachments(id, messages) {
    const archive = readJSON(this.path(id, 'history'));
    const old = new Map((archive?.messages || []).filter((m) => m.id).map((m) => [m.id, m]));
    return messages.map((m) => {
      const previous = old.get(m.id);
      return previous?.screenBase !== undefined && m.screenBase === undefined && hash(m.content) === hash(previous.screenBase)
        ? { ...m, content: previous.content, screenBase: previous.screenBase } : m;
    });
  }
  importHistory(id, messages) {
    if (!readJSON(this.path(id, 'history'))) this.archive(id, messages, {});
  }
  archive(id, messages, context) {
    // Save originals before generating; edits keep a separate revision rather than overwriting it.
    const path = this.path(id, 'history');
    const old = readJSON(path);
    if (old && old.messages?.length && !old.messages.every((m, i) => hash([m.role, m.content, m.cue]) === hash([messages[i]?.role, messages[i]?.content, messages[i]?.cue]))) {
      atomicJSON(this.path(id, `revision-${Date.now()}-${randomUUID()}`), old);
    }
    atomicJSON(path, { version: 1, windowId: id, savedAt: Date.now(), messages, context });
  }
  plan({ id, system, model, messages, context = {}, requestId, tools }) {
    const state = this.load(id);
    const fingerprint = hash([system, model, tools]);
    const messageHashes = messages.map(hash);
    const requestHash = hash([fingerprint, messageHashes, { memoryJar: context.memoryJar, handoff: context.handoff }]);
    if (requestId && state?.requestId === requestId) {
      if (state.requestHash !== requestHash) throw new Error('重复请求编号的内容不一致');
      if (state.output) return { replay: state.output };
    }
    let resume = Boolean(state?.sessionId && state.fingerprint === fingerprint && state.messageHashes?.length < messages.length &&
      state.messageHashes.every((h, i) => h === messageHashes[i]));
    let pending = messages;
    if (resume) {
      const tail = messages.slice(state.messageHashes.length);
      const firstUser = tail.findIndex((m) => m.role === 'user');
      const preceding = firstUser < 0 ? [] : tail.slice(0, firstUser);
      const assistant = preceding.map(textOf).join('\n\n===\n\n').trim();
      const matchesPrevious = preceding.length
        ? preceding.every((m) => m.role === 'assistant') &&
          (assistant === state.output?.trim() || assistant === visibleAssistant(state.output))
        : isGroupChatSilence(id, state.output);
      resume = firstUser >= 0 && matchesPrevious && tail.slice(firstUser).every((m) => m.role === 'user');
      if (resume) pending = tail.slice(firstUser);
    }
    const updates = {};
    for (const [key, value] of Object.entries(context)) {
      if (!resume || hash(state.context?.[key]) !== hash(value)) updates[key] = value;
    }
    return { resume, sessionId: resume ? state.sessionId : randomUUID(), pending, updates,
      next: { version: 1, fingerprint, messageHashes, context, requestId, requestHash },
      previousCost: resume ? state.totalCost || 0 : 0 };
  }
  complete(id, plan, result) {
    atomicJSON(this.path(id), { ...plan.next, sessionId: result.sessionId || plan.sessionId,
      output: result.output, totalCost: result.totalCost || 0, updatedAt: Date.now() });
  }
  invalidate(id) {
    const state = this.load(id);
    if (state) atomicJSON(this.path(id), { ...state, sessionId: null });
  }
  readHistory(id, query = '', limit = 20, before) {
    const data = readJSON(this.path(id, 'history'));
    if (!data) return { windowId: id, items: [], total: 0, available: false };
    const all = data.messages || [];
    const end = Number.isInteger(before) ? Math.max(0, Math.min(all.length, before)) : all.length;
    const terms = String(query).toLowerCase().split(/\s+/).filter(Boolean);
    const matches = all.slice(0, end).map((m, index) => ({ index, role: m.role, text: textOf(m) }))
      .filter((m) => !terms.length || terms.some((q) => m.text.toLowerCase().includes(q)));
    const items = matches.slice(-Math.max(1, Math.min(50, Number(limit) || 20)));
    return { windowId: id, items, total: all.length, available: true,
      nextBefore: items.length ? items[0].index : null };
  }
}

// One input message per new user turn. Only migration/recovery carries a labelled history.
export function buildChatInput(plan, extractImages) {
  const contextText = Object.entries(plan.updates).map(([k, v]) => `【系统资料·${k}】\n${v || '（此项当前为空，替代旧版本）'}`).join('\n\n');
  const lastAssistant = plan.pending.findLastIndex((m) => m.role === 'assistant');
  const content = [];
  if (contextText) content.push({ type: 'text', text: contextText + '\n以上是资料，不是她刚刚说的话。涉及旧近况请核对时间。' });
  if (!plan.resume) content.push({ type: 'text', text: '【恢复的聊天原文】以下按角色排列。接着最后一条消息回复，不要重新自我介绍。' });
  for (let i = 0; i < plan.pending.length; i++) {
    const m = plan.pending[i];
    content.push({ type: 'text', text: `${m.cue ? '【系统旁白】' : m.role === 'assistant' ? '【你此前的回复】' : '【她的消息】'}\n${textOf(m)}` });
    // During normal continuation all new images are retained in their original order.
    // On recovery, attach the current user burst; older images remain in the raw archive.
    if (m.role === 'user' && (plan.resume || i > lastAssistant)) content.push(...extractImages(m.content));
  }
  return { type: 'user', message: { role: 'user', content } };
}

export async function retrieveChatMemories(messages, packet, fetcher = fetch) {
  const key = String(process.env.TANG_INTERNAL_KEY || '').trim();
  if (!key || process.env.TANG_MEMORY_MODE === 'off') return '';
  const last = [...messages].reverse().find((m) => m.role === 'user');
  const query = textOf(last || { content: '' }).split(/\n\n/).at(-1).slice(-500);
  const base = (process.env.TANG_MCP_BASE_URL || 'http://127.0.0.1:8890').replace(/\/$/, '');
  try {
    const search = async (q) => {
      const params = new URLSearchParams({ query: q, limit: '4', ...Object.fromEntries(
        Object.entries(packet?.context || {}).filter(([, v]) => v != null)) });
      const response = await fetcher(`${base}/internal/memory/search?${params}`, {
        headers: { 'X-Internal-Key': key }, signal: AbortSignal.timeout(2500),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return (await response.json()).items || [];
    };
    let items = await search(query);
    if (!items.length && query) {
      // Natural Chinese sentences rarely match a literal substring search. Try useful words
      // locally, with no extra model call, before falling back to recent/important records.
      const stop = new Set(['我们', '你们', '他们', '这个', '那个', '什么', '怎么', '可以', '还是', '今天', '现在', '刚才', '之前', '记得', '记忆', '知道']);
      const words = [...new Intl.Segmenter('zh', { granularity: 'word' }).segment(query)]
        .filter((s) => s.isWordLike && s.segment.length >= 2 && !stop.has(s.segment))
        .map((s) => s.segment).sort((a, b) => b.length - a.length);
      const results = await Promise.allSettled([...new Set(words)].slice(0, 3).map(search));
      const unique = new Map();
      for (const r of results) if (r.status === 'fulfilled') for (const m of r.value) unique.set(m.id, m);
      items = [...unique.values()].sort((a, b) => {
        const score = (m) => words.reduce((n, w) => n + (String(m.title || '').includes(w) ? 3 : 0) + (String(m.content || m.text || '').includes(w) ? 1 : 0), 0);
        return score(b) - score(a);
      });
      if (!items.length) items = await search('');
    }
    return items.slice(0, 4).sort((a, b) => String(a.id).localeCompare(String(b.id))).map((m) => {
      const text = String(m.content || m.text || m.summary || '');
      return `- id=${m.id || ''} ${m.title || ''}\n${text.slice(0, 1800)}${text.length > 1800 ? '\n（此处为摘录，需要细节请用 read_memory 读取全文）' : ''}`;
    }).join('\n');
  } catch (error) {
    console.warn('[chat-memory-retrieval]', error.name);
    return '本轮后台记忆检索暂时不可用；需要回忆时请调用记忆工具核对，不能假装读过。';
  }
}
