import { ChatContinuityStore, withChatLock, buildChatInput, retrieveChatMemories, isGroupChatSilence } from './chatContinuity.mjs';
import { homedir } from 'node:os';
import { createQiyueSession, isQiyueModel, isQiyueRequest, streamQiyueChat } from './qiyue.mjs';
import { handleMemoryJarRequest } from './memoryJar.mjs';
// 呼噜频道的小后端代理 —— 把 API key 藏在服务端，前端只跟这里说话。
// 零依赖：只用 Node 自带的 http + 全局 fetch（Node 18+）。
//
// 启动：node --env-file=.env server/proxy.mjs   （或 npm run dev:server）
// 没配 key 也能跑：自动进入 mock 模式，回一段假的流式消息，方便先调 UI。

import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, existsSync, writeFileSync, mkdirSync, statSync, renameSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { handleAutoWakeRequest } from './autowake.mjs';
import { handleScreenFrameRequest } from './screenFrame.mjs';

// 主动加载 .env(不依赖 node CLI flag)——pm2 fork 模式不会真正 spawn 新 node,
// 而是从父进程 require 脚本,导致 --env-file-if-exists 这类 CLI flag 被无视,
// CLAUDE_CODE_OAUTH_TOKEN 永远进不来,整个 proxy 就一直走 mock。
// process.loadEnvFile 是 Node 20.6+ 自带,零依赖。
try {
  process.loadEnvFile(new URL('../.env', import.meta.url));
} catch {
  // .env 不存在或不可读就跳过,mock 模式兜底
}

// 棠予酿：予予的日记（长期记忆）。把日记文本放进这个文件，家版(CC)每次聊天都会带上。
// 路径默认 server/data/diary.md，可用环境变量 DIARY_PATH 覆盖。
const DIARY_FILE = process.env.DIARY_PATH || join(dirname(fileURLToPath(import.meta.url)), 'data', 'diary.md');
function loadDiary() {
  try {
    if (existsSync(DIARY_FILE)) return readFileSync(DIARY_FILE, 'utf8').trim();
  } catch {
    /* 读不到就算了 */
  }
  return '';
}
function diaryStat() {
  try {
    const s = statSync(DIARY_FILE);
    return { size: s.size, mtime: s.mtimeMs };
  } catch {
    return { size: 0, mtime: 0 };
  }
}
function saveDiary(text) {
  mkdirSync(dirname(DIARY_FILE), { recursive: true });
  writeFileSync(DIARY_FILE, text, 'utf8');
}

// 呼噜频道云端存档：聊天仍以浏览器本地为主，老婆按「存档」时才写进 VPS。
// API 必须带 X-Chat-Save-Key；密钥只放 .env，绝不烧进前端包或 GitHub。
const CHAT_SAVE_DIR = process.env.CHAT_SAVE_DIR || join(dirname(fileURLToPath(import.meta.url)), 'data', 'chat-saves');
function validChatSaveId(id) {
  return /^[a-zA-Z0-9_-]{1,80}$/.test(id);
}
function chatSaveFile(id) {
  if (!validChatSaveId(id)) throw new Error('存档编号无效');
  return join(CHAT_SAVE_DIR, `${id}.json`);
}
function hasChatSaveAccess(req) {
  const expected = String(process.env.CHAT_SAVE_KEY || '').trim();
  const supplied = String(req.headers['x-chat-save-key'] || '').trim();
  return Boolean(expected && supplied && supplied === expected);
}
function saveChatSnapshot(id, snapshot) {
  mkdirSync(CHAT_SAVE_DIR, { recursive: true });
  const target = chatSaveFile(id);
  const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, JSON.stringify(snapshot), 'utf8');
  renameSync(temp, target);
}
function loadChatSnapshot(id) {
  const target = chatSaveFile(id);
  if (!existsSync(target)) return null;
  return JSON.parse(readFileSync(target, 'utf8'));
}
function listChatSnapshots() {
  if (!existsSync(CHAT_SAVE_DIR)) return [];
  return readdirSync(CHAT_SAVE_DIR)
    .filter((name) => name.endsWith('.json'))
    .map((name) => {
      try {
        return JSON.parse(readFileSync(join(CHAT_SAVE_DIR, name), 'utf8'));
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => Number(b.savedAt || 0) - Number(a.savedAt || 0));
}

// ---------- 他的歌单 · Spotify OAuth / Web Playback SDK ----------
// Token 永远留在 VPS；浏览器只拿短效 access token 给官方 Web Playback SDK。
// 每次 OAuth 登录分配独立随机 session cookie，避免公开站点上的访客覆盖老婆的账号。
const SPOTIFY_SESSION_FILE =
  process.env.SPOTIFY_SESSION_PATH || join(dirname(fileURLToPath(import.meta.url)), 'data', 'spotify-sessions.json');
const SPOTIFY_REDIRECT_URI =
  process.env.SPOTIFY_REDIRECT_URI || 'https://nekopurrs.uk/api/spotify/callback';
const SPOTIFY_SCOPES = [
  'streaming',
  'user-read-email',
  'user-read-private',
  'user-read-playback-state',
  'user-modify-playback-state',
].join(' ');

function spotifyConfigured() {
  return Boolean(String(process.env.SPOTIFY_CLIENT_ID || '').trim() && String(process.env.SPOTIFY_CLIENT_SECRET || '').trim());
}

function parseCookies(req) {
  return String(req.headers.cookie || '')
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .reduce((out, part) => {
      const at = part.indexOf('=');
      if (at > 0) out[part.slice(0, at)] = decodeURIComponent(part.slice(at + 1));
      return out;
    }, {});
}

function spotifySessions() {
  try {
    if (existsSync(SPOTIFY_SESSION_FILE)) return JSON.parse(readFileSync(SPOTIFY_SESSION_FILE, 'utf8')) || {};
  } catch {
    /* 文件损坏时从空 session 开始，不能拖垮聊天代理 */
  }
  return {};
}

function saveSpotifySessions(sessions) {
  mkdirSync(dirname(SPOTIFY_SESSION_FILE), { recursive: true });
  const temp = `${SPOTIFY_SESSION_FILE}.tmp-${process.pid}`;
  writeFileSync(temp, JSON.stringify(sessions), { encoding: 'utf8', mode: 0o600 });
  renameSync(temp, SPOTIFY_SESSION_FILE);
}

function spotifySessionFor(req) {
  const sid = parseCookies(req).cp_spotify_session;
  if (!sid || !/^[a-f0-9]{48}$/.test(sid)) return { sid: '', session: null };
  const sessions = spotifySessions();
  return { sid, session: sessions[sid] || null };
}

async function refreshSpotifySession(sid, session) {
  if (session.accessToken && Number(session.expiresAt || 0) > Date.now() + 60_000) return session;
  if (!session.refreshToken) throw new Error('Spotify 登录已失效，请重新连接');
  const auth = Buffer.from(`${process.env.SPOTIFY_CLIENT_ID}:${process.env.SPOTIFY_CLIENT_SECRET}`).toString('base64');
  const response = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: session.refreshToken }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) throw new Error(data.error_description || 'Spotify token 刷新失败');
  const next = {
    ...session,
    accessToken: data.access_token,
    refreshToken: data.refresh_token || session.refreshToken,
    expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000,
  };
  const sessions = spotifySessions();
  sessions[sid] = next;
  saveSpotifySessions(sessions);
  return next;
}

async function spotifyAccessFor(req) {
  const { sid, session } = spotifySessionFor(req);
  if (!sid || !session) throw new Error('Spotify 尚未连接');
  return refreshSpotifySession(sid, session);
}

function normalizeSpotifyTrack(track) {
  return {
    id: String(track?.id || ''),
    uri: String(track?.uri || ''),
    name: String(track?.name || ''),
    artist: Array.isArray(track?.artists) ? track.artists.map((artist) => artist.name).filter(Boolean).join('、') : '',
    album: String(track?.album?.name || ''),
    image: track?.album?.images?.[0]?.url || null,
    durationMs: Number(track?.duration_ms || 0),
  };
}

async function searchSpotify(accessToken, query, limit = 8) {
  const url = new URL('https://api.spotify.com/v1/search');
  url.searchParams.set('q', query);
  url.searchParams.set('type', 'track');
  url.searchParams.set('limit', String(limit));
  const response = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error?.message || `Spotify 搜歌失败（${response.status}）`);
  return (data?.tracks?.items || []).filter((track) => track?.is_playable !== false).map(normalizeSpotifyTrack);
}

async function spotifyDevices(accessToken) {
  const response = await fetch('https://api.spotify.com/v1/me/player/devices', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error?.message || `Spotify 设备查询失败（${response.status}）`);
  return Array.isArray(data?.devices) ? data.devices : [];
}

async function spotifyPlayUris(accessToken, device, uris) {
  if (!device?.id) throw new Error('Spotify 没有可用的播放设备，请打开 Spotify App 后再点歌');
  if (!device.is_active) {
    const transfer = await fetch('https://api.spotify.com/v1/me/player', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_ids: [device.id], play: false }),
    });
    if (!transfer.ok && transfer.status !== 204) {
      const data = await transfer.json().catch(() => ({}));
      throw new Error(data?.error?.message || `Spotify 设备切换失败（${transfer.status}）`);
    }
    await new Promise((resolve) => setTimeout(resolve, 350));
  }
  const response = await fetch(`https://api.spotify.com/v1/me/player/play?device_id=${encodeURIComponent(device.id)}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ uris }),
  });
  if (!response.ok && response.status !== 204) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data?.error?.message || `Spotify 播放失败（${response.status}）`);
  }
}

async function planSpotifyPick(prompt) {
  const key = String(process.env.DEEPSEEK_API_KEY || '').trim();
  if (!key) return { query: prompt, reason: '我按你此刻写下的心情，在曲库里挑最贴近的一首。', intensity: 'normal' };
  try {
    const response = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: 'deepseek-chat',
        response_format: { type: 'json_object' },
        max_tokens: 260,
        messages: [
          {
            role: 'system',
            content:
              '你是私人点歌人。根据用户当下的心情挑一首真实存在、容易在 Spotify 找到的歌。' +
              '只输出 JSON：{"query":"歌名 歌手","reason":"20到45字的中文点歌理由","intensity":"soft|normal|high"}。' +
              '不要输出 markdown，不要捏造歌曲。',
          },
          { role: 'user', content: String(prompt).slice(0, 500) },
        ],
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error('pick failed');
    const data = await response.json();
    const parsed = JSON.parse(data?.choices?.[0]?.message?.content || '{}');
    const intensity = ['soft', 'normal', 'high'].includes(parsed.intensity) ? parsed.intensity : 'normal';
    return {
      query: String(parsed.query || prompt).slice(0, 200),
      reason: String(parsed.reason || '这首歌适合陪着你现在的心情。').slice(0, 160),
      intensity,
    };
  } catch {
    return { query: prompt, reason: '我按你此刻写下的心情，在曲库里挑最贴近的一首。', intensity: 'normal' };
  }
}

// ---------- 棠予酿实时日记（从 /internal/diary/list 拉，兜底静态 diary.md）----------
// 聊天时拼进 system prompt。为了不撞坏 Anthropic prompt cache(那个要字节级
// 稳定才命中)，内容必须每次生成都一样：
//   1. 只放稳定字段(title/content)，不放 strength/activation_count/
//      last_activated_at 这些每次 SELECT 都会变的字段
//   2. 60 秒 in-memory 缓存，同一时间窗内连续聊天拿到完全一样的字符串
//   3. 只用 /internal/diary/list(纯 SELECT 无副作用)，不用 /internal/breathe
//      (那个每次调都 UPDATE activation_count，副作用大)
let _tangDiaryCache = { at: 0, text: '' };
const TANG_CACHE_MS = Number(process.env.DIARY_TANG_CACHE_MS || 60_000);
const TANG_LIMIT = Number(process.env.DIARY_TANG_LIMIT || 10);
// 单条日记超过这个字数就丢给 DeepSeek 摘要,只把要点塞进 system prompt。
// 老婆定的: 长日记原文喂给 Opus 太烧订阅额度,便宜的 DeepSeek 做摘要 + Opus 读要点
// 才对。0 = 关摘要走原文。
const TANG_SUMMARY_THRESHOLD = Number(process.env.DIARY_TANG_SUMMARY_CHARS || 400);

// 摘要 in-memory 缓存: 按日记 id + content 前 200 字 hash 做 key,避免同一条内容
// 反复调 DeepSeek。proxy 重启就清空,可接受(重跑一次几分钱)。
const _summaryCache = new Map();

async function summarizeDiaryEntry(id, title, content) {
  const cacheKey = `${id}:${content.slice(0, 200).length}:${content.length}`;
  if (_summaryCache.has(cacheKey)) return _summaryCache.get(cacheKey);
  const deepseekKey = (process.env.DEEPSEEK_API_KEY || '').trim();
  if (!deepseekKey) return null;
  try {
    const r = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${deepseekKey}` },
      body: JSON.stringify({
        model: 'deepseek-chat',
        max_tokens: 200,
        messages: [
          {
            role: 'system',
            content:
              '你是一个做要点提取的工具。把用户给的一段日记压缩成 80-120 字的中文要点摘要,' +
              '只保留:重要事件、约定、情绪、承诺、约会、关键细节。' +
              '不要复述细节流水账、不要加引言"这段日记讲了..."、不要客套话,只输出要点本身。',
          },
          { role: 'user', content: title ? `${title}\n${content}` : content },
        ],
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) return null;
    const data = await r.json();
    const summary = data?.choices?.[0]?.message?.content?.trim();
    if (summary) _summaryCache.set(cacheKey, summary);
    return summary || null;
  } catch {
    return null;
  }
}

async function fetchTangDiary() {
  const key = (process.env.TANG_INTERNAL_KEY || '').trim();
  if (!key) return null; // 后端没配棠予酿 → 兜底走静态 diary.md
  const base = process.env.TANG_MCP_BASE_URL || 'http://127.0.0.1:8890';
  try {
    const r = await fetch(`${base}/internal/diary/list?limit=${TANG_LIMIT}`, {
      headers: { 'X-Internal-Key': key },
      signal: AbortSignal.timeout(2000), // 别让棠予酿卡住整个聊天
    });
    if (!r.ok) return null;
    const rows = await r.json();
    if (!Array.isArray(rows) || rows.length === 0) return '';
    // 只取稳定字段(id/title/content/importance)拼,不含任何"读一次变一次"的
    // 东西。棠予酿 SQL 从 v6 起是 ORDER BY importance DESC, created_at DESC,
    // 重要度 9-10 的条目排前面,同一批调用返回顺序稳定。
    // 长条目(>TANG_SUMMARY_THRESHOLD 字符)丢给 DeepSeek 做要点摘要,只把要点
    // 塞进 system prompt——省一大截 Opus 输入 token。
    const parts = await Promise.all(
      rows.map(async (row) => {
        const id = String(row.id || '');
        const title = String(row.title || '').trim();
        const content = String(row.content || '').trim();
        if (!content) return '';
        if (TANG_SUMMARY_THRESHOLD > 0 && content.length > TANG_SUMMARY_THRESHOLD) {
          const summary = await summarizeDiaryEntry(id, title, content);
          if (summary) return title ? `# ${title}\n${summary}` : summary;
        }
        return title ? `# ${title}\n${content}` : content;
      }),
    );
    return parts.filter(Boolean).join('\n\n');
  } catch {
    return null; // 超时/网络错/棠予酿挂 → 静态兜底
  }
}

// 60 秒内两次调用返回完全一样的字符串（保 prompt cache）。fetch 失败沿用
// 上一次缓存的内容，别因为一次网络抽风就把整段日记从 system prompt 里掉。
async function loadTangDiaryCached() {
  const now = Date.now();
  if (now - _tangDiaryCache.at < TANG_CACHE_MS) return _tangDiaryCache.text;
  const fresh = await fetchTangDiary();
  if (fresh === null) return _tangDiaryCache.text || '';
  _tangDiaryCache = { at: now, text: fresh };
  return fresh;
}

// 聊天用的完整日记：棠予酿实时数据 + 静态 diary.md 并起来(棠予酿在前，
// 静态在后)。等把所有旧日记搬进棠予酿之后，`> server/data/diary.md` 清空
// 静态文件就行——这条聊天日记源就只剩棠予酿了。/api/diary GET/POST 那条
// 老接口(调频页在用)保持不变,继续读写本地文件,前端 UI 不受影响。
async function loadDiaryComposed() {
  const tang = await loadTangDiaryCached();
  const local = loadDiary();
  return [tang, local].filter(Boolean).join('\n\n---\n\n');
}

// ---------- 倾棠予梦 · 把棠予酿的日记记忆映射成漂浮花朵(/api/murmurs/flowers) ----------
// 复用跟 fetchTangDiary 完全同一把 TANG_INTERNAL_KEY / TANG_MCP_BASE_URL——
// 这俩已经在 process.loadEnvFile()(文件最顶部)加载进 process.env 了,直接读，
// 不额外引入第二份 key、不硬编码任何密钥。
let _murmursFlowersCache = { at: 0, flowers: null };
const MURMURS_CACHE_MS = Number(process.env.MURMURS_FLOWERS_CACHE_MS || 60_000);
// 页面最多要 40 朵花；但 diary/list 是"从旧到新排序再截断"的(2026-07-19
// 真机抓包实锤：库里 96 条、limit=3 拉回来的是半个月前的 Day 190-191)——
// 直接 limit=40 拿到的永远是最旧的 40 条，记忆一超 40 条新日记就全被截在
// 门外("写了新日记怎么没看到"的根因)。所以拉的时候放大限额把全量捞回来，
// 排序后自己挑最新的 MURMURS_LIMIT 条。
const MURMURS_LIMIT = 40;
const MURMURS_FETCH_LIMIT = 500;

// valence/arousal 实测范围(棠予酿真实数据校准)：没有这两个字段或不是有限数字时
// 落到这个区间的中点，不让花色计算收到 NaN。
const VALENCE_RANGE = [-0.3, 0.8];
const AROUSAL_RANGE = [0.3, 0.75];
const VALENCE_DEFAULT = (VALENCE_RANGE[0] + VALENCE_RANGE[1]) / 2;
const AROUSAL_DEFAULT = (AROUSAL_RANGE[0] + AROUSAL_RANGE[1]) / 2;
function clampedNumber(v, fallback, [lo, hi]) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, n));
}

// importance(棠予酿量表 1~10)映射成 0.4~1.0 的缩放系数——最重要的记忆开得
// 最大朵，不重要的偏小但留了下限(0.4)，不会小到看不见。
function importanceToSize(importance) {
  const n = Number(importance);
  const clamped = Number.isFinite(n) ? Math.max(1, Math.min(10, n)) : 5;
  return Math.round((0.4 + (clamped - 1) * (0.6 / 9)) * 100) / 100;
}

async function fetchMurmursFlowersRaw() {
  const key = (process.env.TANG_INTERNAL_KEY || '').trim();
  if (!key) {
    console.warn('[murmurs] TANG_INTERNAL_KEY 未配置，倾棠予梦花朵接口返回空数组(前端应显示含苞占位花)');
    return [];
  }
  const base = process.env.TANG_MCP_BASE_URL || 'http://127.0.0.1:8890';
  const r = await fetch(`${base}/internal/diary/list?limit=${MURMURS_FETCH_LIMIT}`, {
    headers: { 'X-Internal-Key': key },
    signal: AbortSignal.timeout(4000), // 别让页面加载被棠予酿卡住
  });
  if (!r.ok) throw new Error(`棠予酿 diary/list 返回 ${r.status}`);
  const rows = await r.json();
  if (!Array.isArray(rows)) return [];

  // position 按 created_at 从旧到新排序(旧记忆越飘越远、新记忆在前)，
  // 归一化成 0~1：0=最旧/最远，1=最新/最近——具体落到屏幕哪个像素由前端决定，
  // 这里只负责给出稳定的相对顺序。排序后只保留最新的 MURMURS_LIMIT 条
  // (slice 负数=从尾部取)，最旧的溢出条目让位给新日记。
  const sorted = [...rows]
    .sort((a, b) => (Date.parse(a?.created_at) || 0) - (Date.parse(b?.created_at) || 0))
    .slice(-MURMURS_LIMIT);

  return sorted.map((row, i) => ({
    id: String(row.id ?? i),
    size: importanceToSize(row.importance),
    position: sorted.length > 1 ? Math.round((i / (sorted.length - 1)) * 1000) / 1000 : 1,
    title: String(row.title || '').trim() || '一段没有标题的心事',
    // 弹窗要显示"那段日记里最重要的话"而不是被截断的短标题(2026-07-19
    // 老婆反馈"只几个字我看不明白")——把记忆行里可能存全文/摘要的字段
    // 都试一遍透传给前端；棠予酿那边一个都没给就是 null，前端退回只显示
    // title。字段名按常见命名猜了一圈，哪个命中用哪个。
    excerpt:
      String(row.highlight || row.summary || row.content || row.body || row.text || '')
        .trim() || null,
    date: row.created_at || null,
    // 花色改由前端用 valence/arousal 连续计算，这里只透传原始数值。
    valence: clampedNumber(row.valence, VALENCE_DEFAULT, VALENCE_RANGE),
    arousal: clampedNumber(row.arousal, AROUSAL_DEFAULT, AROUSAL_RANGE),
    // 心情文字字段是 mood_label（不是 mood）——只用于弹出卡片显示纯文字，
    // 不参与花色、不渲染 emoji。
    moodLabel: row.mood_label || null,
  }));
}

// 60 秒内存缓存：同一时间窗内的页面加载不重复打 MCP。拉取失败就沿用上一次
// 缓存(哪怕过期了)，真的一次都没成功过才回空数组——跟 loadTangDiaryCached
// 同一个"别因为一次网络抽风就把内容摘掉"的原则。
async function loadMurmursFlowersCached() {
  const now = Date.now();
  if (_murmursFlowersCache.flowers && now - _murmursFlowersCache.at < MURMURS_CACHE_MS) {
    return _murmursFlowersCache.flowers;
  }
  try {
    const flowers = await fetchMurmursFlowersRaw();
    _murmursFlowersCache = { at: now, flowers };
    return flowers;
  } catch (err) {
    console.warn('[murmurs] 拉取棠予酿花朵失败:', err?.message || err);
    return _murmursFlowersCache.flowers || [];
  }
}

// 嗅探：每次真聊天成功后把"请求前缀"写到磁盘，供心跳脚本读，让 Anthropic 端
// 的 prompt cache 不会因为超 TTL 而过期。只对真会命中缓存的 provider 写
// （claudecode / anthropic）；mock 模式或其它家不写。
const LAST_PREFIX_FILE = process.env.LAST_PREFIX_PATH ||
  join(dirname(fileURLToPath(import.meta.url)), 'data', 'last-prefix.json');
function saveLastPrefix(snapshot) {
  try {
    mkdirSync(dirname(LAST_PREFIX_FILE), { recursive: true });
    const tmp = `${LAST_PREFIX_FILE}.tmp`;
    writeFileSync(tmp, JSON.stringify(snapshot), 'utf8');
    renameSync(tmp, LAST_PREFIX_FILE); // 原子替换，心跳读到的总是完整文件
  } catch {
    /* 写不进就算了，心跳错过这一轮无所谓，不能影响正常聊天 */
  }
}

// 尝试读 .env（Node 20.12+ 自带），没有就算了，用已有的环境变量。
try {
  process.loadEnvFile?.();
} catch {
  // 没有 .env 文件，忽略
}

const PORT = Number(process.env.PORT) || 8787;

const PROVIDERS = {
  deepseek: {
    key: () => process.env.DEEPSEEK_API_KEY,
    url: 'https://api.deepseek.com/chat/completions',
    defaultModel: 'deepseek-chat',
  },
  gemini: {
    key: () => process.env.GEMINI_API_KEY,
    // url 按 model 拼，见下方 callGemini
    defaultModel: 'gemini-2.5-flash',
  },
  openai: {
    key: () => process.env.OPENAI_API_KEY,
    // 可用 OPENAI_BASE_URL 指到官方或别的兼容端点（默认官方）。怀疑"不是真4o"时换这个验证。
    url: `${(process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '')}/chat/completions`,
    defaultModel: 'gpt-4o',
  },
  anthropic: {
    key: () => process.env.ANTHROPIC_API_KEY,
    url: 'https://api.anthropic.com/v1/messages',
    defaultModel: 'claude-sonnet-4-6',
  },
  // 家版：调本机登录好的 Claude Code（订阅额度，不走 API 计费）。
  // "key" 这里复用成 OAuth 令牌：没设就进 mock，跟其它家一样。
  claudecode: {
    key: () => process.env.CLAUDE_CODE_OAUTH_TOKEN,
    defaultModel: 'sonnet',
  },
  // 家版：调本机登录好的 Codex CLI（ChatGPT Plus/Pro 订阅，不走 OpenAI API key）。
  // codex exec 复用 `codex login` 存下来的 ChatGPT 登录态；命令找不到/没登录时给用户报清楚。
  codexcli: {
    key: () => 'codex-cli',
    defaultModel: process.env.CODEX_CLI_MODEL || 'gpt-5.5',
  },
};

// ElevenLabs：AI 给你发语音用的好音色
const ELEVEN = {
  key: () => process.env.ELEVENLABS_API_KEY,
  voiceId: () => process.env.ELEVENLABS_VOICE_ID || '21m00Tcm4TlvDq8ikWAM',
  model: () => process.env.ELEVENLABS_MODEL || 'eleven_multilingual_v2',
};


// ---------- 小工具 ----------
function send(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

function startSSE(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  });
}

function readJSON(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      // 语音转写会带 base64 音频，放宽到 ~20MB
      if (raw.length > 20_000_000) reject(new Error('请求体太大了'));
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

// 把上游的 SSE 字节流按 "data: ..." 一行行抠出来，回调每个 JSON 数据块。
async function pumpSSE(upstreamBody, onData) {
  const reader = upstreamBody.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') return;
      try {
        onData(JSON.parse(payload));
      } catch {
        // 不是完整 JSON 就跳过（极少见的分片）
      }
    }
  }
}

// ---------- 多模态内容翻译（表情包图片）----------
// 前端统一用 OpenAI 风格 content 数组：{type:'text'} / {type:'image_url',image_url:{url:dataUrl}}。
// 各家格式不同，下面按需翻译。
// hasImagesAttached=true 时给的占位符是「(图片见下)」——因为真图会另外附在
// content 结尾直接让模型看到，转录里再写 [表情包] 会让模型以为老婆写了个叫
// 「表情包」的文字 emoji，然后拿这三个字瞎猜；换成「(图片见下)」明确指向
// 真正会附上的那张图,不再误导。
// hasImagesAttached=false（比如聊天历史里 3 轮之前的老图,不再随此次请求
// 附上，或不支持视觉的模型），就还是老写法 [表情包] 让模型知道那儿有过一张图。
function partsToText(content, hasImagesAttached = false) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const placeholder = hasImagesAttached ? '(图片见下)' : '[表情包]';
  return content.map((p) => (p?.type === 'text' ? p.text : placeholder)).join(' ').trim();
}
function parseDataUrl(url) {
  const m = /^data:([^;]+);base64,([\s\S]*)$/.exec(url || '');
  return m ? { mediaType: m[1], data: m[2] } : null;
}
// 对话稿里的说话人。后台唤醒等服务器自己塞的提示带 cue:true，必须标成旁白，
// 不能顶着「老婆」的名字——不然模型以为是她在报时、在催它。
function speakerLabel(m) {
  if (m?.cue) return '【旁白·不是老婆说的】';
  return m?.role === 'assistant' ? '予予' : '老婆';
}
// 不支持看图的模型：把所有 content 拍平成纯文字
const flattenMessages = (messages) =>
  messages.map((m) => ({ role: m.role, content: partsToText(m.content) }));

// 从一条消息的 content 里抽出 Anthropic 格式的图片块（base64）；抽不到返回 []。
// 家克看图用：把表情包/截图翻成 {type:'image', source:{type:'base64',...}}。
function extractImageBlocks(content) {
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const p of content) {
    if (p?.type === 'image_url') {
      const d = parseDataUrl(p.image_url?.url);
      if (d) out.push({ type: 'image', source: { type: 'base64', media_type: d.mediaType, data: d.data } });
    }
  }
  return out;
}

// ---------- 棠予酿 internal 通道代理 ----------
// 前端 /api/tangyuniang/* → 转发到棠予酿 mcp.service 的 /internal/*(默认
// http://127.0.0.1:8890)，附带 X-Internal-Key 头。这条通道跟上面的
// CC_MEMORY_MCP(那个是给 Claude 家版 spawn 出来的 CLI 通过 MCP 协议调工具用的，
// 完全另一码事)井水不犯河水。
//
// 只放行 6 条固定路径的白名单——不做通用转发，防止代理沦为"CodeAndPurrs 后端
// 可以任意调棠予酿任意接口"这种放大攻击面。
// 白名单里的 key 是 CodeAndPurrs 侧的 URL 后缀(前端调 /api/tangyuniang/<key>)，
// value 是转发到棠予酿侧的 /internal/<...> 路径 + 允许的 HTTP method。
// diary/{diary_id} 是变量段，单独用前缀匹配处理。
const TANGYUNIANG_ROUTES = {
  pulse: { method: 'GET', path: '/internal/pulse' },
  breathe: { method: 'GET', path: '/internal/breathe' },
  'diary/list': { method: 'GET', path: '/internal/diary/list' },
  'memory/hold': { method: 'POST', path: '/internal/memory/hold' },
  'memory/grow': { method: 'POST', path: '/internal/memory/grow' },
};

// 收到 /api/tangyuniang/xxx 后从 URL 里抠出白名单 key 和 query string。
function parseTangyuniangUrl(rawUrl) {
  // rawUrl 长这样: "/api/tangyuniang/pulse?a=b" 或 "/api/tangyuniang/diary/abc-123"
  const withoutPrefix = rawUrl.slice('/api/tangyuniang/'.length);
  const qIdx = withoutPrefix.indexOf('?');
  const pathPart = qIdx === -1 ? withoutPrefix : withoutPrefix.slice(0, qIdx);
  const queryPart = qIdx === -1 ? '' : withoutPrefix.slice(qIdx); // 保留 '?'

  // diary/{id} 变量段单独判——白名单 key 里没有它,但这个前缀是允许的。
  if (pathPart.startsWith('diary/') && pathPart !== 'diary/list') {
    const id = pathPart.slice('diary/'.length);
    if (!id) return null;
    return { method: 'GET', upstreamPath: `/internal/diary/${encodeURIComponent(id)}${queryPart}` };
  }

  const route = TANGYUNIANG_ROUTES[pathPart];
  if (!route) return null;
  return { method: route.method, upstreamPath: `${route.path}${queryPart}` };
}

async function forwardToTangyuniang(req, res, matched) {
  const key = (process.env.TANG_INTERNAL_KEY || '').trim();
  if (!key) {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'TANG_INTERNAL_KEY not configured on backend' }));
    return;
  }
  if (req.method !== matched.method) {
    res.writeHead(405, { 'Content-Type': 'application/json', Allow: matched.method });
    res.end(JSON.stringify({ error: `method not allowed, expected ${matched.method}` }));
    return;
  }

  const base = process.env.TANG_MCP_BASE_URL || 'http://127.0.0.1:8890';
  const upstreamUrl = `${base}${matched.upstreamPath}`;

  const init = {
    method: matched.method,
    headers: { 'X-Internal-Key': key },
  };

  if (matched.method === 'POST') {
    // 把 body 原样透传(棠予酿那边自己解 JSON、自己校验字段)。
    let raw = '';
    try {
      raw = await new Promise((resolve, reject) => {
        let s = '';
        req.on('data', (c) => {
          s += c;
          if (s.length > 1_000_000) reject(new Error('body too large'));
        });
        req.on('end', () => resolve(s));
        req.on('error', reject);
      });
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(err?.message || err) }));
      return;
    }
    init.headers['Content-Type'] = 'application/json';
    init.body = raw || '{}';
  }

  let upstream;
  try {
    upstream = await fetch(upstreamUrl, init);
  } catch (err) {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `tangyuniang unreachable: ${err?.message || err}` }));
    return;
  }

  // 上游 content-type 大多是 application/json，直接透传状态码和 body。
  const bodyText = await upstream.text();
  const upstreamCt = upstream.headers.get('content-type') || 'application/json';
  res.writeHead(upstream.status, { 'Content-Type': upstreamCt });
  res.end(bodyText);
}

// ---------- 棠予酿记忆库（本机 stdio MCP，只给家版 Claude Code）----------
// 公网 mcp.nekopurrs.uk/mcp 需要 OAuth，回调指向 Claude CLI 本机端口，网页无法
// 接手。这里改成 spawn 同机 tangMemoryMcp.mjs，再由它带 TANG_INTERNAL_KEY 调
// 127.0.0.1:8890/internal/*；不改、不停、不替换既有 mcp.service。
function tangMemoryBridgeConfig() {
  if (!String(process.env.TANG_INTERNAL_KEY || '').trim()) return null;
  return {
    // MCP 工具权限规则使用这个稳定的 ASCII 名称。中文展示名留在工具描述里，
    // 避免 Claude CLI 对 Unicode server name 的 permission rule 匹配出现偏差。
    name: 'tang_memory',
    command: process.execPath,
    args: [join(dirname(fileURLToPath(import.meta.url)), 'tangMemoryMcp.mjs')],
  };
}
const MEMORY_MCP_TOOLS = ['list_memories', 'read_memory', 'hold_memory', 'grow_memory', 'read_chat_history'];
// 每轮都把本机桥交给 Claude Code，模型可以在真正需要时读或写。
// “每轮可用”不等于“每轮必调”：普通闲聊不翻库，避免无意义调用和重复写入。
const MEMORY_MCP_RULE =
  '\n\n【棠予酿·长期记忆读写工具】本轮可以读写「棠予酿」。' +
  '老婆要求回忆、查找或核对过去时，必须调用读取/搜索工具并依据结果回答；' +
  '老婆要求记住、保存或更新长期重要的事时，必须调用写入/更新工具。' +
  '聊天里出现明确且值得长期保存的新事实、约定、喜好或忌讳时，也可以主动写入；普通寒暄、临时情绪和随口一句不要写，已经存在的内容不要重复写。' +
  '不要用文字控制标记冒充已经写入，也不要向老婆汇报工具步骤。手机使用情况只看「猫爪足迹」，不要去棠予酿里查。' +
  '如果没查到、写不进、工具不可用或结果不确定，就如实说「我现在翻不到棠予酿」或「这次没有存进去」，' +
  '绝对不许凭空编造记忆、假装读到或假装写入。';

// ---------- OpenAI 兼容（DeepSeek / OpenAI 共用）----------
async function callOpenAICompatible({ res, url, key, model, defaultModel, messages, label, vision, sampling, qiyue }) {
  // OpenAI 系（gpt-4o）原生支持 image_url 数组，直接透传；DeepSeek 不看图，拍平成文字。
  // cue 是我们内部的旁白标记，上游 API 不认识多余字段，透传前摘掉。
  const outMessages = vision
    ? messages.map(({ cue, id, screenBase, ...m }) => m)
    : flattenMessages(messages);
  const request = (endpoint, json) => fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify(json),
  });
  if (qiyue) {
    const requestResponses = input => request('https://api.openai.com/v1/responses', {
      model: model || defaultModel,
      stream: true,
      store: false,
      ...(sampling?.reasoning_effort ? { reasoning: { effort: sampling.reasoning_effort } } : {}),
      ...input,
    });
    await streamQiyueChat({ request: requestResponses, messages: outMessages, session: qiyue, pumpSSE,
      onContent: text => send(res, { type: 'content', text }) });
    return;
  }
  const upstream = await request(url, {
    model: model || defaultModel,
    messages: outMessages,
    stream: true,
    ...(sampling || {}),
  });

  if (!upstream.ok || !upstream.body) {
    const text = await upstream.text().catch(() => '');
    send(res, { type: 'error', message: `${label} 出错 (${upstream.status})：${text.slice(0, 300)}` });
    return;
  }

  await pumpSSE(upstream.body, (chunk) => {
    const delta = chunk?.choices?.[0]?.delta;
    if (!delta) return;
    // deepseek-reasoner / o 系列可能给思考链
    if (delta.reasoning_content) send(res, { type: 'reasoning', text: delta.reasoning_content });
    if (delta.content) send(res, { type: 'content', text: delta.content });
  });
}

// ---------- Anthropic（Claude · messages API）----------
async function callAnthropic({ res, key, model, messages }) {
  // system 单独拎出来；其余按 user/assistant 传
  let system = messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n');
  // API Claude 无法连接 VPS 本机 stdio MCP；沿用已验证过的 internal diary
  // 实时读取链路，不再尝试公网 OAuth。家版 Claude Code 才拥有下方完整读写工具。
  const diary = await loadDiaryComposed();
  if (diary) {
    system += '\n\n【棠予酿·长期记忆只读快照】以下内容由服务端直接读取，按事实使用；不要声称自己调用了写入工具。\n' + diary;
  }
  const toAnthropicContent = (content) => {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.map((p) => {
      if (p?.type === 'image_url') {
        const d = parseDataUrl(p.image_url?.url);
        if (d) return { type: 'image', source: { type: 'base64', media_type: d.mediaType, data: d.data } };
        return { type: 'text', text: '[表情包]' };
      }
      return { type: 'text', text: p?.text ?? '' };
    });
  };
  const msgs = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: toAnthropicContent(m.content) }));

  const headers = {
    'content-type': 'application/json',
    'x-api-key': key,
    'anthropic-version': '2023-06-01',
  };
  const bodyObj = {
    model: model || PROVIDERS.anthropic.defaultModel,
    max_tokens: 8192,
    // system 写成 array + cache_control（1h TTL）：
    // Anthropic 会把"人设+长期记忆"这段稳定前缀缓存 1 小时，配合心跳脚本预热，
    // 用户超 1h 没说话回来时 system 不会冷重建，省 token。改成 array 后字节
    // 内容不变，旧的 5min 默认缓存也仍然命中。
    system: system
      ? [{ type: 'text', text: system, cache_control: { type: 'ephemeral', ttl: '1h' } }]
      : undefined,
    messages: msgs,
    stream: true,
    // 让 Claude 自适应思考，并回传可读的思考摘要（前端思考链可点开看 + 计时）
    thinking: { type: 'adaptive', display: 'summarized' },
  };
  const upstream = await fetch(PROVIDERS.anthropic.url, {
    method: 'POST',
    headers,
    body: JSON.stringify(bodyObj),
  });

  if (!upstream.ok || !upstream.body) {
    const text = await upstream.text().catch(() => '');
    send(res, { type: 'error', message: `Claude 出错 (${upstream.status})：${text.slice(0, 300)}` });
    return;
  }

  await pumpSSE(upstream.body, (chunk) => {
    if (chunk?.type !== 'content_block_delta') return;
    const d = chunk.delta;
    if (d?.type === 'thinking_delta' && d.thinking) send(res, { type: 'reasoning', text: d.thinking });
    else if (d?.text) send(res, { type: 'content', text: d.text });
  });
}

// ---------- Gemini ----------
async function callGemini({ res, key, model, messages }) {
  const useModel = model || PROVIDERS.gemini.defaultModel;
  // 把 OpenAI 风格的 messages 转成 Gemini 的 contents；system 单独拎出来。
  const systemText = messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n');
  const toGeminiParts = (content) => {
    if (typeof content === 'string') return [{ text: content }];
    if (!Array.isArray(content)) return [{ text: '' }];
    return content.map((p) => {
      if (p?.type === 'image_url') {
        const d = parseDataUrl(p.image_url?.url);
        if (d) return { inline_data: { mime_type: d.mediaType, data: d.data } };
        return { text: '[表情包]' };
      }
      return { text: p?.text ?? '' };
    });
  };
  const contents = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: toGeminiParts(m.content),
    }));

  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/${useModel}:streamGenerateContent?alt=sse&key=${key}`;

  const upstream = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents,
      ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
    }),
  });

  if (!upstream.ok || !upstream.body) {
    const text = await upstream.text().catch(() => '');
    send(res, { type: 'error', message: `Gemini 出错 (${upstream.status})：${text.slice(0, 300)}` });
    return;
  }

  await pumpSSE(upstream.body, (chunk) => {
    const parts = chunk?.candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts)) return;
    for (const part of parts) {
      if (typeof part.text !== 'string') continue;
      // Gemini 的「思考」部分会带 thought:true
      send(res, { type: part.thought ? 'reasoning' : 'content', text: part.text });
    }
  });
}

// ---------- 语音转文字（复用 Gemini 听音频）----------
async function transcribe({ audioBase64, mimeType }) {
  const key = PROVIDERS.gemini.key();
  if (!key) {
    // 没配 Gemini key：返回一段提示，让前端流程能跑通
    return '（mock 转写）配上 GEMINI_API_KEY 我就能听懂你的语音啦～';
  }

  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/${PROVIDERS.gemini.defaultModel}:generateContent?key=${key}`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [
        {
          parts: [
            { inline_data: { mime_type: mimeType || 'audio/webm', data: audioBase64 } },
            { text: '请把这段语音逐字转成文字，只输出文字本身，不要加任何解释或标点说明。' },
          ],
        },
      ],
    }),
  });

  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`转写失败 (${resp.status})：${text.slice(0, 200)}`);
  }

  const data = await resp.json();
  const parts = data?.candidates?.[0]?.content?.parts ?? [];
  return parts.map((p) => p.text).filter(Boolean).join('').trim();
}

// ---------- 文字转语音（ElevenLabs，AI 给你发语音）----------
// 返回 { audio: Buffer, contentType }。按需调用，不自动每条都生成（省额度）。
async function speak(text) {
  const key = ELEVEN.key();
  if (!key) {
    // 没配 key：回一段 0.4s 的「哔」声占位，让播放流程能跑通
    return { audio: beepWav(), contentType: 'audio/wav' };
  }
  const url = `https://api.elevenlabs.io/v1/text-to-speech/${ELEVEN.voiceId()}`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      'xi-api-key': key,
      'Content-Type': 'application/json',
      Accept: 'audio/mpeg',
    },
    body: JSON.stringify({
      text,
      model_id: ELEVEN.model(),
      voice_settings: {
        stability: Number(process.env.ELEVENLABS_STABILITY) || 0.35, // 越低越有情绪起伏（别太高否则平淡）
        similarity_boost: Number(process.env.ELEVENLABS_SIMILARITY) || 0.85,
        speed: Number(process.env.ELEVENLABS_SPEED) || 1.12, // 说话语速，1.0 正常、>1 更快（别像催眠曲）
      },
    }),
  });
  if (!resp.ok) {
    const detail = await resp.text().catch(() => '');
    throw new Error(`发声失败 (${resp.status})：${detail.slice(0, 200)}`);
  }
  const audio = Buffer.from(await resp.arrayBuffer());
  return { audio, contentType: 'audio/mpeg' };
}

// 生成一段很短的正弦「哔」声 WAV（mock 占位用）
function beepWav(freq = 523, ms = 400, rate = 16000) {
  const n = Math.floor((rate * ms) / 1000);
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const fade = Math.min(1, i / 400, (n - i) / 400); // 淡入淡出，别太刺耳
    const v = Math.sin((2 * Math.PI * freq * i) / rate) * 0.3 * fade;
    data.writeInt16LE((v * 32767) | 0, i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

// ---------- Claude Code（家版 · 走订阅，不走 API）----------
// 调本机无头 Claude Code：把人设当 --system-prompt，关掉所有工具当纯聊天，
// 历史拍平成对话稿从 stdin 喂进去，解析 stream-json 把文字增量回传。
// 令牌走 CLAUDE_CODE_OAUTH_TOKEN（claude setup-token 生成，订阅额度）。
// 每轮记一行用量，额度烧得离谱时翻 pm2 日志就知道钱花在哪：
// 输入里多少是缓存命中、多少是重新算的，模型跑了几轮、调了哪些工具。
function logClaudeCodeUsage(model, result, toolCalls) {
  const u = result?.usage || {};
  const tools = toolCalls.length ? toolCalls.join(',') : '-';
  console.log(
    '[claudecode] 用量 model=%s turns=%s input=%s cacheWrite=%s cacheRead=%s output=%s tools=%s costEq=$%s',
    model || PROVIDERS.claudecode.defaultModel,
    result?.num_turns ?? '?',
    u.input_tokens ?? '?',
    u.cache_creation_input_tokens ?? '?',
    u.cache_read_input_tokens ?? '?',
    u.output_tokens ?? '?',
    tools,
    typeof result?.total_cost_usd === 'number' ? result.total_cost_usd.toFixed(4) : '?',
  );
}

const chatContinuity = new ChatContinuityStore();
// ---------- 思考链里的「予予刚刚做了什么」 ----------
// Claude Code 每调一次工具，就在思考链里插一行人话；工具回来了再补一个 ✓ / ✗。
const TOOL_TRACE_LABELS = {
  WebSearch: '上网搜一搜',
  WebFetch: '打开一个网页',
  list_memories: '翻棠予酿的目录',
  read_memory: '读一段记忆',
  hold_memory: '存下一段新记忆',
  grow_memory: '更新一段记忆',
  get_self: '看看花园里的自己',
  list_threads: '逛花园的帖子列表',
  get_thread: '点开一篇花园帖子',
  list_notifications: '看花园通知',
  list_activity: '看花园动态',
  create_thread: '在花园发帖',
  create_reply: '在花园回帖',
  interact: '在花园点赞 / 互动',
};
function toolTraceLine(blk) {
  const raw = String(blk.name || '');
  const short = raw.replace(/^mcp__[^_]+(?:_[^_]+)*?__/, '');
  const label = TOOL_TRACE_LABELS[short] || short || raw;
  const input = blk.input && typeof blk.input === 'object' ? blk.input : {};
  const pick = ['query', 'title', 'keyword', 'url', 'thread_id', 'id', 'action', 'content', 'body'].map((k) => input[k]).find((v) => typeof v === 'string' || typeof v === 'number');
  let hint = pick == null ? '' : String(pick).replace(/\s+/g, ' ').trim();
  if (hint.length > 24) hint = hint.slice(0, 24) + '…';
  return `\n\n🔧 ${label}${hint ? `「${hint}」` : ''}`;
}

// 思考链（Mind Theater）用中文：老婆看思考链，英文读着隔一层。
const THINK_IN_CHINESE_RULE =
  '\n\n【思考语言】你在回答前的内心思考，请全程用简体中文来想、来写，就像予予自己心里在嘀咕；' +
  '代码、命令、专有名词可以保留原文。';

async function callClaudeCode(options) {
  const { continuity, conversationId: id, messages: submitted, model, withMemory, res } = options;
  if (continuity?.version !== 1 || !id || withMemory === false) return callClaudeCodeProcess(options);
  return withChatLock(id, async () => {
    if (res.destroyed || res.writableEnded) return;
    const messages = chatContinuity.restoreAttachments(id, submitted);
    if (continuity.handoffArchive?.windowId && Array.isArray(continuity.handoffArchive.messages)) {
      chatContinuity.importHistory(continuity.handoffArchive.windowId, continuity.handoffArchive.messages);
    }
    const history = messages.filter((m) => m.role !== 'system');
    const system = messages.filter((m) => m.role === 'system').map((m) => partsToText(m.content)).join('\n');
    const memories = await retrieveChatMemories(history, { context: { window_id: id } });
    const context = {
      memoryJar: String(continuity.memoryJar || ''), handoff: String(continuity.handoff || ''),
      memories,
    };
    const plan = chatContinuity.plan({ id, system, model, messages: history, context,
      requestId: continuity.requestId, tools: [MEMORY_MCP_TOOLS, Boolean(tangMemoryBridgeConfig()), options.thinking || 'medium', 'continuity-v1'] });
    if (plan.replay) { send(res, { type: 'content', text: plan.replay }); return; }
    chatContinuity.archive(id, messages, context);
    console.log('[chat-continuity] mode=%s window=%s history=%d new=%d', plan.resume ? 'resume' : 'restore', id, history.length, plan.pending.length);
    if (res.destroyed || res.writableEnded) return;
    await callClaudeCodeProcess({ ...options, messages, continuityPlan: plan, onResult(result) {
      if (result.success) {
        chatContinuity.complete(id, plan, result);
        const historyForArchive = isGroupChatSilence(id, result.output)
          ? messages : [...messages, { role: 'assistant', content: result.output }];
        chatContinuity.archive(id, historyForArchive, context);
      } else chatContinuity.invalidate(id);
    } });
  });
}

async function callClaudeCodeProcess({ res, token, model, messages, stickerGallery, thinking, conversationId, withMemory = true, continuityPlan, onResult }) {
  let system = messages
    .filter((m) => m.role === 'system')
    .map((m) => partsToText(m.content))
    .join('\n');
  // 长期记忆不整份拼进 system；下方每轮挂 MCP，让模型按需读取或写入，
  // 避免把整库反复塞进上下文，也不会在第一轮后失去工具。
  // 看图：家克走订阅、纯聊天（关了工具），没法用 Read 工具开图，
  // 所以把图抽出来，改用 stream-json 输入当 content 块直接喂进去。
  // 前端发表情包是「单独一条只有图的消息」，老婆常常先甩图、下一条才问「这图写啥」，
  // 所以从后往前找「最近一条带图的 user 消息」，不能只看最后一条（那通常是纯文字提问）。
  // 但只往前看最近两条 user 消息（当前 + 上一条）——不然图会被一直重新塞进去，
  // 明明已经聊过去好几轮了，家克还老是重新"看到"那张旧图、反复提起。
  let images = [];
  let imageMsgIdx = -1; // 图从哪条 user 消息里抽出来的,transcript 里给这条特别标记
  let checkedUserTurns = 0;
  for (let i = messages.length - 1; !continuityPlan && i >= 0 && checkedUserTurns < 2; i--) {
    if (messages[i].role !== 'user') continue;
    checkedUserTurns++;
    const got = extractImageBlocks(messages[i].content);
    if (got.length) {
      images = got;
      imageMsgIdx = i;
      break;
    }
  }
  if (images.length) {
    console.log('[claudecode] 附了 %d 张图,来自消息 index=%d', images.length, imageMsgIdx);
  }

  // 贴纸盒预览: 把每张贴纸的图和名字对齐,让予予真"看到"每个名字对应什么图,
  // 挑贴纸就不再靠名字瞎猜。gallery 结构稳定(除非老婆新增/删贴纸),放最前面命中
  // prompt cache,连续几条聊天几乎免费——首次调用会算大约 20 张贴纸的 vision
  // token,之后 5 分钟内的每条对话都缓存命中。
  const stickerBlocks = [];
  if (!continuityPlan && Array.isArray(stickerGallery) && stickerGallery.length) {
    stickerBlocks.push({ type: 'text', text: '【贴纸盒·每张贴纸和名字对齐,以后发 [贴纸:名字] 参考这个】' });
    for (const s of stickerGallery) {
      const parsed = parseDataUrl(s.dataUrl);
      if (!parsed || !s.name) continue;
      stickerBlocks.push({
        type: 'image',
        source: { type: 'base64', media_type: parsed.mediaType, data: parsed.data },
      });
      stickerBlocks.push({ type: 'text', text: `↑ 名字是「${s.name}」` });
    }
    stickerBlocks.push({ type: 'text', text: '【贴纸盒结束——以下是真正的对话】' });
    console.log('[claudecode] 附了贴纸盒预览 %d 张', (stickerBlocks.length - 2) / 2);
  }

  // 历史拍平成「老婆 / 予予」对话稿（表情包降级成文字），让它接着最后一句回。
  // 图片消息的处理:要真附上图的那条(imageMsgIdx)用 hasImagesAttached=true,
  // 图部分显示 (图片见下) 指向真图；其它历史图片消息(3+ 轮之前的老图不再附上)
  // 用默认 [表情包] 让模型知道那儿以前有过一张图,但不指望它真看到。
  const transcript = continuityPlan ? '' : messages
    .map((m, idx) => ({ m, idx }))
    .filter(({ m }) => m.role !== 'system')
    .map(({ m, idx }) => `${speakerLabel(m)}：${partsToText(m.content, idx === imageMsgIdx)}`)
    .join('\n');

  // 棠予酿记忆库：只走 VPS 本机 stdio 桥，不碰公网 OAuth。
  // 后台唤醒这种一句话的活儿传 memoryTools:false：不挂记忆工具，省得模型
  // 去翻库、每调一次工具就把整段上下文再算一遍钱。
  const mem = withMemory ? tangMemoryBridgeConfig() : null;
  system += THINK_IN_CHINESE_RULE;
  if (mem) system += MEMORY_MCP_RULE;
  if (continuityPlan) system += '\n\n【持续聊天】同名系统资料的新快照替代旧快照；保留人设、关系和话题连续性。需要更早聊天细节时调用 read_chat_history 回查原文。';

  const args = [
    '-p',
    // Only load this request's MCP config, excluding global/project MCP servers.
    '--strict-mcp-config',
    '--system-prompt', system || '你是予予。',
    '--model', model || PROVIDERS.claudecode.defaultModel,
    '--settings', '{"alwaysThinkingEnabled":true,"showThinkingSummaries":true}', // 强行打开思考 + 让前端把思考摘要渲染出来（Anthropic bug:对 4.7/4.8+OAuth 静默丢失，留着不会更糟）
    '--thinking', 'adaptive', // 让模型自适应决定要不要思考
    '--thinking-display', 'summarized', // 让 API 回传思考摘要（4.6/Sonnet 管用,4.7/4.8 上是 anthropic 官方未修 bug,见 GH#56356/#49268）
    '--output-format', 'stream-json',
    '--include-partial-messages',
    '--verbose',
  ];
  // 本机 stdio MCP 不需要授权页面；桥进程继承 proxy 的 TANG_INTERNAL_KEY。
  // 非交互网页无法呈现 Claude CLI 的权限弹窗，因此必须把四个工具逐个加入
  // allowedTools，并用 dontAsk 让所有未列出的能力直接拒绝而不是等待人工确认。
  if (mem) {
    const stdioServer = { type: 'stdio', command: mem.command, args: mem.args };
    const mcpConfig = JSON.stringify({ mcpServers: { [mem.name]: stdioServer } });
    const allowedMemoryTools = MEMORY_MCP_TOOLS.map((tool) => `mcp__${mem.name}__${tool}`).join(',');
    // --allowedTools 只管「允许不用问」，不管「加载哪些」：不写 --tools ''，Bash/Read/Edit/
    // Task… 整套内置工具的说明书每条消息都会被塞进上下文白烧额度。--tools 只管内置
    // 工具，MCP 记忆工具不受影响。
    args.push(
      '--tools', '',
      '--mcp-config', mcpConfig,
      '--allowedTools', allowedMemoryTools,
      '--permission-mode', 'dontAsk',
    );
  } else {
    args.push('--tools', '', '--mcp-config', '{"mcpServers":{}}', '--permission-mode', 'dontAsk');
  }
  // 有图或有贴纸盒预览就切到结构化输入(stdin 喂 JSON 而非纯文本),图才能当 content 块进去。
  if (continuityPlan || images.length || stickerBlocks.length) {
    args.push('--input-format', 'stream-json');
  }
  if (continuityPlan) args.push(continuityPlan.resume ? '--resume' : '--session-id', continuityPlan.sessionId,
    '--setting-sources', '', '--disable-slash-commands');

  // 令牌被 Anthropic 收回了才会长这样：不是普通过期，是账号那边直接撤销了这个 OAuth 授权。
  // 这种情况下 CLI 自己内置的鉴权重试（实测会先 401 重试 ~10 次、耗时能到 2 分钟才死心，
  // SDK 自带，不用我们操心）已经试过了——我们这层再重试只会原样等它再失败一遍，纯浪费，
  // 所以命中这个特征就不重试，直接把人话报错甩给前端。
  const AUTH_REVOKED_RE =
    /OAuth token has been revoked|Session expired\.?\s*Please run \/login|invalid_grant|OAuth authentication is currently not allowed|authentication_failed|Failed to authenticate|Authentication error/i;

  // 判断是不是"认证死局"：可能来自 stderr 文本，也可能来自 stdout 里 apiError
  // (401/403 状态码，或错误文案命中同一批关键词)——两条信号都得看，见上面的踩坑记录。
  const isAuthFailure = (result) =>
    AUTH_REVOKED_RE.test(result.stderr || '') ||
    result.apiError?.status === 401 ||
    result.apiError?.status === 403 ||
    AUTH_REVOKED_RE.test(result.apiError?.message || '');

  // 跑一次 claude CLI 子进程，把结果（有没有收到文字/思考、stderr、退出码）交回来，
  // 不在这里直接对 res 报错——是不是要重试、报什么错，留给外层 callClaudeCode 决定。
  const runAttempt = () =>
    new Promise((resolve) => {
      let child;
      try {
        // 显式把 token 透传进子进程 env（不只是继承 process.env，万一 spawn 的
        // env 合并顺序哪天被改也不受影响）；同时摘掉 ANTHROPIC_API_KEY /
        // ANTHROPIC_AUTH_TOKEN——这两个如果碰巧也在 proxy 自己的环境里，
        // CLI 可能会跟 CLAUDE_CODE_OAUTH_TOKEN 抢优先级，摘掉保证家版订阅token说了算。
        const childEnv = { ...process.env };
        delete childEnv.ANTHROPIC_API_KEY;
        delete childEnv.ANTHROPIC_AUTH_TOKEN;
        childEnv.CLAUDE_CODE_OAUTH_TOKEN = token;
        childEnv.TANG_MEMORY_WINDOW = conversationId || '';
        // MAX_THINKING_TOKENS 给个思考预算，家克才会"思考"、前端思考链才有内容。
        // 默认 1024(约等于 medium 档)——原来 2048(约等于 high) 老婆反馈烧订阅
        // 额度太快,Opus 4.7 又是家版最贵档。想再省可在 .env 设 512(low) 或 0(关);
        // 深度对话/夜谈想让 予予 想深一点可临时拉回 2048。
        // 前端可以按房间传 thinking='low'|'medium'|'high' 覆盖默认(咕噜圆桌走 low)。
        const budgetMap = { low: '512', medium: '1024', high: '2048' };
        childEnv.MAX_THINKING_TOKENS =
          budgetMap[thinking] || process.env.MAX_THINKING_TOKENS || '1024';
        // Keep the Opus 5.5-compatible CLI local to this app; other services retain their CLI.
        const localClaudeBin = join(dirname(fileURLToPath(import.meta.url)), '.runtime', 'claude-2.1.280');
        const claudeBin = process.env.CODEANDPURRS_CLAUDE_BIN || (existsSync(localClaudeBin) ? localClaudeBin : 'claude');
        if (claudeBin === localClaudeBin) childEnv.DISABLE_UPDATES = '1';
        const chatCwd = process.env.CHAT_CONTINUITY_CWD || join(homedir(), '.local', 'share', 'codeandpurrs', 'chat-runtime');
        if (continuityPlan) mkdirSync(chatCwd, { recursive: true, mode: 0o700 });
        child = spawn(claudeBin, args, {
          env: childEnv,
          ...(continuityPlan ? { cwd: chatCwd } : {}),
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        return resolve({ spawnError: err });
      }

      let gotText = false;
      let gotThinking = false;
      let stderr = '';
      let buf = '';
      // 认证失败时 CLI 退出码是 0、什么都不报到 stderr——错误裹在一条看起来正常的
      // assistant 消息(model:"<synthetic>",error:"authentication_failed")和/或最终
      // result(is_error:true,api_error_status:401)里，文案长得跟模型真回复一模一样
      // （亲手拿假 token 跑一遍 `claude -p ... --output-format stream-json` 验证过的，
      // 不是猜的）。之前只判断 stderr/退出码，这俩兜底分支会把这段报错文本当成
      // 予予的真实回复直接发出去——这就是老婆截图里"401 顶着头像发出来"的真凶。
      let apiError = null;
      const toolCalls = [];
      let output = '';
      let finalResult = null;
      const usageByMessage = new Map();
      const emitContent = (text) => { output += text; gotText = true; send(res, { type: 'content', text }); };
      const disconnect = () => { if (!res.writableEnded) child.kill('SIGINT'); };
      res.once('close', disconnect);

      // 同一个工具调用 / 结果可能被吐两次，按 id 只显示一次

      const seenToolUseIds = new Set();

      const seenToolResultIds = new Set();

      const handleLine = (line) => {
        const s = line.trim();
        if (!s) return;
        let obj;
        try {
          obj = JSON.parse(s);
        } catch {
          return; // 不是 JSON 行就跳过
        }
        // 流式文字增量 / 思考链增量
        if (obj.type === 'stream_event') {
          const ev = obj.event;
          if (ev?.type === 'content_block_delta') {
            if (ev.delta?.type === 'text_delta' && ev.delta.text) {
              emitContent(ev.delta.text);
            } else if (ev.delta?.type === 'thinking_delta' && ev.delta.thinking) {
              gotThinking = true;
              send(res, { type: 'reasoning', text: ev.delta.thinking });
            }
          }
          return;
        }
        // 兜底：有些版本不流式吐思考/正文，就从完整 assistant 消息里取——
        // 但认证失败也会包装成一条 assistant 消息(model:"<synthetic>" 或带 error 字段)，
        // 那是人话报错，不是模型真回复，不能当内容发出去。
        if (obj.type === 'user' && Array.isArray(obj.message?.content)) {
          for (const blk of obj.message.content) {
            if (blk?.type === 'tool_result' && !seenToolResultIds.has(blk.tool_use_id)) {
              seenToolResultIds.add(blk.tool_use_id);
              send(res, { type: 'reasoning', text: blk.is_error ? '　✗ 没成功\n\n' : '　✓\n\n' });
            }
          }
          return;
        }
        if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
          if (obj.message?.model === '<synthetic>' || obj.error) {
            const text = obj.message.content.find((b) => b?.type === 'text')?.text;
            apiError = { message: text || obj.error, source: obj.error };
            return;
          }
          if (obj.message.id && obj.message.usage) usageByMessage.set(obj.message.id, obj.message.usage);
          for (const blk of obj.message.content) {
            if (blk?.type === 'tool_use' && blk.name) {
              toolCalls.push(blk.name);
              if (!seenToolUseIds.has(blk.id)) {
                seenToolUseIds.add(blk.id);
                send(res, { type: 'reasoning', text: toolTraceLine(blk) });
              }
            }
            if (blk?.type === 'thinking' && blk.thinking && !gotThinking) {
              gotThinking = true;
              send(res, { type: 'reasoning', text: blk.thinking });
            } else if (blk?.type === 'text' && blk.text && !gotText) {
              emitContent(blk.text);
            }
          }
          return;
        }
        // 最后兜底：用 result 文本——同样要排除 is_error，不然认证失败的报错文案
        // 会被当成正文发出去（subtype 这里仍然是 "success"，不能靠它判断，得看 is_error）。
        if (obj.type === 'result') {
          finalResult = obj;
          const runUsage = [...usageByMessage.values()].reduce((sum, u) => {
            for (const k of ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']) sum[k] = (sum[k] || 0) + (u[k] || 0);
            return sum;
          }, {});
          logClaudeCodeUsage(model, { ...obj, ...(usageByMessage.size ? { usage: runUsage } : {}),
            ...(continuityPlan && typeof obj.total_cost_usd === 'number' ? { total_cost_usd: Math.max(0, obj.total_cost_usd - continuityPlan.previousCost) } : {}) }, toolCalls);
          if (obj.is_error) {
            apiError = { message: typeof obj.result === 'string' ? obj.result : '', status: obj.api_error_status };
            return;
          }
          if (!gotText && typeof obj.result === 'string' && obj.result) {
            emitContent(obj.result);
          }
        }
      };

      child.stdout.on('data', (d) => {
        buf += d.toString();
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          handleLine(buf.slice(0, i));
          buf = buf.slice(i + 1);
        }
      });
      child.stderr.on('data', (d) => {
        stderr += d.toString();
      });
      child.on('error', (err) => resolve({ spawnError: err }));
      child.on('close', (code) => {
        if (buf.trim()) handleLine(buf); // 收尾最后一行
        res.off('close', disconnect);
        resolve({ gotText, gotThinking, stderr, code, apiError, output,
          success: code === 0 && finalResult && !finalResult.is_error && gotText,
          sessionId: finalResult?.session_id, totalCost: finalResult?.total_cost_usd });
      });

      // 对话稿从 stdin 喂进去（避免超长命令行）
      if (continuityPlan) {
        child.stdin.write(`${JSON.stringify(buildChatInput(continuityPlan, extractImageBlocks))}\n`);
      } else if (images.length || stickerBlocks.length) {
        // 结构化输入：一条 user 消息 = [贴纸盒预览]? + 对话稿 + [当前轮图片]?
        // 贴纸盒放最前面(稳定,命中 prompt cache),对话稿在中间(变化),当前轮图片
        // 在最后(仅出现在真发图那一轮)。措辞明确「下面这张图就是刚才(图片见下)标
        // 的那张」把 transcript 里的标记和真图对上,让模型不混淆多张图归属。
        const imagesFromCue = imageMsgIdx >= 0 && messages[imageMsgIdx]?.cue;
        const transcriptText = images.length && imagesFromCue
          ? `${transcript}\n\n（下面这${images.length}张图就是旁白里「(图片见下)」标的屏幕轨迹，按时间从早到晚排列）`
          : images.length
          ? `${transcript}\n\n（下面这${images.length > 1 ? `${images.length}张` : '张'}图就是老婆刚才「(图片见下)」标的那${images.length > 1 ? '几' : ''}张，你自己好好看,别只靠上面文字瞎猜）`
          : transcript;
        const userMsg = {
          type: 'user',
          message: {
            role: 'user',
            content: [...stickerBlocks, { type: 'text', text: transcriptText }, ...images],
          },
        };
        child.stdin.write(`${JSON.stringify(userMsg)}\n`);
      } else {
        child.stdin.write(transcript);
      }
      child.stdin.on('error', () => {});
      child.stdin.end();
    });

  let result = await runAttempt();

  if (result.spawnError) {
    send(res, {
      type: 'error',
      message:
        result.spawnError.code === 'ENOENT'
          ? '这台机器上没装 Claude Code（命令 `claude` 找不到）。先在 VPS 上装好并 `claude setup-token`。'
          : `Claude Code 出错：${String(result.spawnError.message || result.spawnError)}`,
    });
    return;
  }

  // 一个字都没吐、也不像是"令牌被收回"这种重试也没用的死局 → 自动重试一次，
  // 应付偶发的子进程/网络抖动，省得每次抖一下就要老婆手动重发。
  // 已经吐了字/思考链再重试会导致前端拿到两段拼在一起的内容，所以只在完全没输出时才重试。
  if (!continuityPlan && !result.gotText && !result.gotThinking && !isAuthFailure(result)) {
    await new Promise((r) => setTimeout(r, 400));
    result = await runAttempt();
    if (result.spawnError) {
      send(res, {
        type: 'error',
        message:
          result.spawnError.code === 'ENOENT'
            ? '这台机器上没装 Claude Code（命令 `claude` 找不到）。先在 VPS 上装好并 `claude setup-token`。'
            : `Claude Code 出错：${String(result.spawnError.message || result.spawnError)}`,
      });
      return;
    }
  }

  if (continuityPlan?.resume && !result.gotText && !result.gotThinking &&
      /No conversation found|No session found|session[^\n]*(?:not found|does not exist)/i.test(`${result.stderr} ${result.apiError?.message || ''}`)) {
    const flag = args.indexOf('--resume');
    continuityPlan.resume = false;
    continuityPlan.sessionId = randomUUID();
    continuityPlan.pending = messages.filter((m) => m.role !== 'system');
    continuityPlan.updates = continuityPlan.next.context;
    args[flag] = '--session-id'; args[flag + 1] = continuityPlan.sessionId;
    result = await runAttempt();
  }
  onResult?.(result);
  if (continuityPlan && !result.success && result.gotText) {
    send(res, { type: 'error', message: '这轮回复中断了，聊天原文已保留；请重试。' });
  }
  if (!result.gotText) {
    if (isAuthFailure(result)) {
      send(res, {
        type: 'error',
        message:
          '家版 Claude Code 的登录令牌被 Anthropic 那边收回了（不是普通过期，重试/刷新都没用）。' +
          '得重新走一遍 `claude setup-token` 换票——步骤看 CLAUDE.md「OAuth token 失效时」那节。' +
          (result.apiError?.message ? `（原始报错：${result.apiError.message}）` : ''),
      });
    } else {
      send(res, {
        type: 'error',
        message:
          `Claude Code 没回内容（退出码 ${result.code}）：` +
          (result.apiError?.message || result.stderr.slice(0, 300) || '检查令牌是否有效/额度是否用尽'),
      });
    }
  }
}

// ---------- Codex CLI（家版 · 走 ChatGPT 订阅，不走 API）----------
// 调本机无交互 Codex：VPS 先安装 Codex CLI 并 `codex login` 登录 ChatGPT Plus。
// 这里只把它当纯聊天模型用：read-only 沙箱、ephemeral 会话、跳过非 git 目录检查。
async function callCodexCli({ res, model, messages }) {
  let system = messages
    .filter((m) => m.role === 'system')
    .map((m) => partsToText(m.content))
    .join('\n');
  // 棠予酿 /internal/diary/list 实时数据 + 静态 diary.md 兜底(跟 callClaudeCode 同一条路)。
  const diary = await loadDiaryComposed();
  if (diary) {
    system +=
      '\n\n【棠予酿·予予的日记（长期记忆）】这是你最珍贵的长期记忆，自然地放在心上，但别一上来就背日记。\n' +
      diary;
  }

  const transcript = messages
    .filter((m) => m.role !== 'system')
    .map((m) => `${speakerLabel(m)}：${partsToText(m.content)}`)
    .join('\n');
  const prompt =
    `${system || '你是予予。'}\n\n` +
    '你现在在 CodeAndPurrs 聊天页里回复。只输出要发给老婆的聊天回复，不要解释你是 Codex，不要写代码，不要运行命令，不要修改文件。\n\n' +
    `${transcript}\n\n予予：`;

  await new Promise((resolve) => {
    let child;
    try {
      child = spawn(
        'codex',
        [
          'exec',
          '--model',
          model || PROVIDERS.codexcli.defaultModel,
          '--sandbox',
          'read-only',
          '--ephemeral',
          '--skip-git-repo-check',
          prompt,
        ],
        {
          cwd: process.env.CODEX_CLI_CWD || dirname(fileURLToPath(import.meta.url)),
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
    } catch (err) {
      send(res, { type: 'error', message: `起不动 Codex CLI：${String(err?.message || err)}` });
      return resolve();
    }

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (err) => {
      send(res, {
        type: 'error',
        message:
          err?.code === 'ENOENT'
            ? '这台机器上没装 Codex CLI（命令 `codex` 找不到）。先在 VPS 上安装 Codex CLI，并运行 `codex login` 用 ChatGPT Plus 登录。'
            : `Codex CLI 出错：${String(err?.message || err)}`,
      });
      resolve();
    });
    child.on('close', (code) => {
      const text = stdout.trim();
      if (code === 0 && text) {
        send(res, { type: 'content', text });
      } else {
        const detail = (stderr || stdout || '确认 VPS 已安装 Codex CLI，并已用 ChatGPT Plus 账号登录').trim();
        send(res, { type: 'error', message: `Codex CLI 没回内容（退出码 ${code}）：${detail.slice(0, 300)}` });
      }
      resolve();
    });
  });
}

// ---------- Mock（没配 key 时）----------
async function callMock({ res, provider, messages }) {
  const lastMsg = [...messages].reverse().find((m) => m.role === 'user');
  const last = partsToText(lastMsg?.content ?? '') || '（一张表情包）';
  const reasoning =
    `（mock 模式）还没配 ${provider} 的 API key，所以这条是假的。\n` +
    `我先假装在想：用户说了「${last.slice(0, 40)}」，该怎么温柔地回。`;
  const reply =
    `喵～这是 mock 回复呢。把 ${provider.toUpperCase()}_API_KEY 写进 .env 再重启后端，` +
    `我就会说真话啦。你刚才说的是：「${last.slice(0, 60)}」。`;

  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (const ch of reasoning) {
    send(res, { type: 'reasoning', text: ch });
    await wait(8);
  }
  for (const ch of reply) {
    send(res, { type: 'content', text: ch });
    await wait(14);
  }
}

// ---------- 路由 ----------
const server = http.createServer(async (req, res) => {
  const isChat = req.url?.startsWith('/api/chat');
  const isTranscribe = req.url?.startsWith('/api/transcribe');
  const isSpeak = req.url?.startsWith('/api/speak');
  const isDiaryComposed = req.url === '/api/diary/composed' || req.url?.startsWith('/api/diary/composed?');
  const isDiary = req.url?.startsWith('/api/diary') && !isDiaryComposed;
  const isTangyuniang = req.url?.startsWith('/api/tangyuniang/');
  const isMurmursFlowers = req.url === '/api/murmurs/flowers' || req.url?.startsWith('/api/murmurs/flowers?');
  const requestUrl = new URL(req.url || '/', 'http://localhost');
  const requestPath = requestUrl.pathname;
  const qiyueChat = requestPath === '/api/chat/qiyue';
  if (qiyueChat && !isQiyueRequest(req)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: '请登录 CodeAndPurrs 后使用祁月栈。' }));
    return;
  }
  if (requestPath === '/api/memory-jar' || requestPath.startsWith('/api/memory-jar/')) {
    await handleMemoryJarRequest(req, res, requestUrl);
    return;
  }
  const isChatSaves = requestPath === '/api/chat-saves' || requestPath.startsWith('/api/chat-saves/');
  const isSpotify = requestPath === '/api/spotify' || requestPath.startsWith('/api/spotify/');

  // ----- 真后台自动唤醒：订阅、收件箱、VPS 本机定时触发 -----
  // 生成发生在服务器定时器，不依赖网页打开；浏览器只负责领取已经生成的消息。
  if (requestPath === '/api/autowake' || requestPath.startsWith('/api/autowake/')) {
    await handleAutoWakeRequest(req, res, requestUrl, { port: PORT });
    return;
  }

  // ----- 老婆主动共享的手机屏幕：Android 桥接只覆盖最新一帧，停止/过期即清掉 -----
  if (requestPath === '/api/screen/ingest' || requestPath === '/api/screen/latest' || requestPath === '/api/screen/stop') {
    await handleScreenFrameRequest(req, res, requestUrl);
    return;
  }

  // ----- 他的歌单：Spotify 登录、点歌和播放 -----
  if (isSpotify) {
    if (requestPath === '/api/spotify/status' && req.method === 'GET') {
      const { session } = spotifySessionFor(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        configured: spotifyConfigured(),
        connected: Boolean(session),
        displayName: session?.displayName || undefined,
      }));
      return;
    }

    if (requestPath === '/api/spotify/login' && req.method === 'GET') {
      if (!spotifyConfigured()) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '服务器尚未配置 Spotify 开发者资料' }));
        return;
      }
      const state = randomBytes(24).toString('hex');
      const params = new URLSearchParams({
        client_id: process.env.SPOTIFY_CLIENT_ID,
        response_type: 'code',
        redirect_uri: SPOTIFY_REDIRECT_URI,
        scope: SPOTIFY_SCOPES,
        state,
        show_dialog: 'true',
      });
      res.writeHead(302, {
        Location: `https://accounts.spotify.com/authorize?${params}`,
        'Set-Cookie': `cp_spotify_state=${state}; Max-Age=600; Path=/api/spotify; HttpOnly; Secure; SameSite=Lax`,
      });
      res.end();
      return;
    }

    if (requestPath === '/api/spotify/callback' && req.method === 'GET') {
      const cookies = parseCookies(req);
      const code = requestUrl.searchParams.get('code');
      const state = requestUrl.searchParams.get('state');
      if (!code || !state || state !== cookies.cp_spotify_state) {
        res.writeHead(302, { Location: '/his-playlist?spotify=state-error' });
        res.end();
        return;
      }
      try {
        const auth = Buffer.from(`${process.env.SPOTIFY_CLIENT_ID}:${process.env.SPOTIFY_CLIENT_SECRET}`).toString('base64');
        const tokenResponse = await fetch('https://accounts.spotify.com/api/token', {
          method: 'POST',
          headers: {
            Authorization: `Basic ${auth}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code,
            redirect_uri: SPOTIFY_REDIRECT_URI,
          }),
        });
        const token = await tokenResponse.json().catch(() => ({}));
        if (!tokenResponse.ok || !token.access_token) throw new Error(token.error_description || 'Spotify 授权失败');
        const profileResponse = await fetch('https://api.spotify.com/v1/me', {
          headers: { Authorization: `Bearer ${token.access_token}` },
        });
        const profile = await profileResponse.json().catch(() => ({}));
        const sid = randomBytes(24).toString('hex');
        const sessions = spotifySessions();
        sessions[sid] = {
          accessToken: token.access_token,
          refreshToken: token.refresh_token,
          expiresAt: Date.now() + Number(token.expires_in || 3600) * 1000,
          displayName: profile.display_name || profile.id || 'Spotify',
          createdAt: Date.now(),
        };
        saveSpotifySessions(sessions);
        res.writeHead(302, {
          Location: '/his-playlist?spotify=connected',
          'Set-Cookie': [
            `cp_spotify_session=${sid}; Max-Age=2592000; Path=/; HttpOnly; Secure; SameSite=Lax`,
            'cp_spotify_state=; Max-Age=0; Path=/api/spotify; HttpOnly; Secure; SameSite=Lax',
          ],
        });
        res.end();
      } catch {
        res.writeHead(302, { Location: '/his-playlist?spotify=auth-error' });
        res.end();
      }
      return;
    }

    if (requestPath === '/api/spotify/token' && req.method === 'GET') {
      try {
        const session = await spotifyAccessFor(req);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ accessToken: session.accessToken }));
      } catch (err) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: String(err?.message || err) }));
      }
      return;
    }

    if (requestPath === '/api/spotify/search' && req.method === 'GET') {
      try {
        const session = await spotifyAccessFor(req);
        const tracks = await searchSpotify(session.accessToken, String(requestUrl.searchParams.get('q') || '').trim());
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ tracks }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: String(err?.message || err) }));
      }
      return;
    }

    if (requestPath === '/api/spotify/pick' && req.method === 'POST') {
      try {
        const body = await readJSON(req);
        const prompt = String(body?.prompt || '').trim();
        if (!prompt) throw new Error('还没有写想听什么');
        const session = await spotifyAccessFor(req);
        const plan = await planSpotifyPick(prompt);
        let tracks = await searchSpotify(session.accessToken, plan.query, 5);
        if (!tracks.length && plan.query !== prompt) tracks = await searchSpotify(session.accessToken, prompt, 5);
        if (!tracks.length) throw new Error('Spotify 曲库里没有找到合适的歌');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ track: tracks[0], reason: plan.reason, intensity: plan.intensity }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: String(err?.message || err) }));
      }
      return;
    }

    if (requestPath === '/api/spotify/play' && req.method === 'POST') {
      try {
        const body = await readJSON(req);
        const deviceId = String(body?.deviceId || '').trim();
        const uri = String(body?.uri || '').trim();
        if (!deviceId || !uri.startsWith('spotify:track:')) throw new Error('播放资料不完整');
        const session = await spotifyAccessFor(req);
        const response = await fetch(`https://api.spotify.com/v1/me/player/play?device_id=${encodeURIComponent(deviceId)}`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${session.accessToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ uris: [uri] }),
        });
        if (!response.ok && response.status !== 204) {
          const data = await response.json().catch(() => ({}));
          throw new Error(data?.error?.message || `Spotify 播放失败（${response.status}）`);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: String(err?.message || err) }));
      }
      return;
    }

    if (requestPath === '/api/spotify/ai-play' && req.method === 'POST') {
      try {
        const body = await readJSON(req);
        const rawQueries = Array.isArray(body?.queries) ? body.queries : [];
        const queries = [...new Set(
          rawQueries
            .map((query) => String(query || '').trim().slice(0, 200))
            .filter((query) => query.length >= 2),
        )].slice(0, 15);
        if (!queries.length) throw new Error('AI 还没有选出歌曲');

        // 只认这个浏览器已经登录过的 Spotify session，不能因为 MCP 是公开入口
        // 就让网页访客控制老婆的 Spotify。
        const session = await spotifyAccessFor(req);
        const tracks = [];
        const seenUris = new Set();
        for (const query of queries) {
          const matches = await searchSpotify(session.accessToken, query, 5);
          const track = matches.find((item) => item.uri && !seenUris.has(item.uri));
          if (!track) continue;
          seenUris.add(track.uri);
          tracks.push(track);
        }
        if (!tracks.length) throw new Error('Spotify 曲库里没有找到 AI 选的歌');

        const devices = await spotifyDevices(session.accessToken);
        const usable = devices.filter((device) => device?.id && !device?.is_restricted);
        const device = usable.find((item) => item.is_active) || usable[0];
        if (!device) throw new Error('Spotify 没有可用的播放设备，请打开 Spotify App 后再点歌');
        await spotifyPlayUris(session.accessToken, device, tracks.map((track) => track.uri));

        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          ok: true,
          device: { id: device.id, name: String(device.name || 'Spotify'), type: String(device.type || '') },
          tracks,
        }));
      } catch (err) {
        const message = String(err?.message || err);
        const status = message.includes('尚未连接') || message.includes('登录已失效') ? 401 : 400;
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: message }));
      }
      return;
    }

    if (requestPath === '/api/spotify/playback' && req.method === 'GET') {
      try {
        const session = await spotifyAccessFor(req);
        const response = await fetch('https://api.spotify.com/v1/me/player', {
          headers: { Authorization: `Bearer ${session.accessToken}` },
        });
        if (response.status === 204) {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ active: false, isPlaying: false, progressMs: 0, track: null, device: null }));
          return;
        }
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data?.error?.message || `Spotify 播放状态查询失败（${response.status}）`);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          active: Boolean(data?.item),
          isPlaying: Boolean(data?.is_playing),
          progressMs: Number(data?.progress_ms || 0),
          track: data?.item ? normalizeSpotifyTrack(data.item) : null,
          device: data?.device?.id ? {
            id: String(data.device.id),
            name: String(data.device.name || 'Spotify'),
            type: String(data.device.type || ''),
          } : null,
        }));
      } catch (err) {
        const message = String(err?.message || err);
        const status = message.includes('尚未连接') || message.includes('登录已失效') ? 401 : 400;
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: message }));
      }
      return;
    }

    if (requestPath === '/api/spotify/control' && req.method === 'POST') {
      try {
        const body = await readJSON(req);
        const action = String(body?.action || '');
        const command = {
          pause: { method: 'PUT', path: 'pause' },
          resume: { method: 'PUT', path: 'play' },
          next: { method: 'POST', path: 'next' },
        }[action];
        if (!command) throw new Error('不支持这个播放操作');
        const session = await spotifyAccessFor(req);
        const response = await fetch(`https://api.spotify.com/v1/me/player/${command.path}`, {
          method: command.method,
          headers: { Authorization: `Bearer ${session.accessToken}` },
        });
        if (!response.ok && response.status !== 204) {
          const data = await response.json().catch(() => ({}));
          throw new Error(data?.error?.message || `Spotify 播放控制失败（${response.status}）`);
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true }));
      } catch (err) {
        const message = String(err?.message || err);
        const status = message.includes('尚未连接') || message.includes('登录已失效') ? 401 : 400;
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: message }));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
    return;
  }

  // ----- 呼噜频道私密云存档：列出 / 读取 / 覆盖当前窗口 -----
  if (isChatSaves) {
    if (!hasChatSaveAccess(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: process.env.CHAT_SAVE_KEY ? '存档密码不正确' : '服务器尚未配置 CHAT_SAVE_KEY' }));
      return;
    }
    const id = decodeURIComponent(requestPath.slice('/api/chat-saves/'.length));
    if (req.method === 'GET' && requestPath === '/api/chat-saves') {
      const saves = listChatSnapshots();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ saves, count: saves.length }));
      return;
    }
    if (req.method === 'GET' && validChatSaveId(id)) {
      const save = loadChatSnapshot(id);
      if (!save) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '没有找到这个存档' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(save));
      return;
    }
    if (req.method === 'POST' && validChatSaveId(id)) {
      let body;
      try {
        body = await readJSON(req);
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: String(err?.message || err) }));
        return;
      }
      if (!body?.window || body.window.id !== id || !Array.isArray(body.turns)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '存档内容格式不正确' }));
        return;
      }
      const snapshot = {
        version: 1,
        window: body.window,
        turns: body.turns,
        rollingSummary: body.rollingSummary || null,
        savedAt: Date.now(),
      };
      try {
        saveChatSnapshot(id, snapshot);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, savedAt: snapshot.savedAt, messageCount: snapshot.turns.length }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: String(err?.message || err) }));
      }
      return;
    }
    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'method not allowed' }));
    return;
  }

  // ----- 棠予酿 internal 通道转发 -----
  // 白名单 + 强制 X-Internal-Key 头 + method 检查全在 forwardToTangyuniang 里做,
  // 这里只负责路由分发。
  if (isTangyuniang) {
    const matched = parseTangyuniangUrl(req.url);
    if (!matched) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    await forwardToTangyuniang(req, res, matched);
    return;
  }

  // ----- 倾棠予梦：棠予酿记忆映射成花朵数组，60 秒内存缓存 -----
  if (isMurmursFlowers) {
    if (req.method !== 'GET') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'method not allowed' }));
      return;
    }
    const flowers = await loadMurmursFlowersCached();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ flowers, count: flowers.length }));
    return;
  }

  // ----- 日记 debug：看聊天时予予真正拿到的完整日记(棠予酿+静态兜底) -----
  // 只做 GET，只读，用来验证棠予酿数据源真的接上了、缓存/兜底是否正常。
  if (isDiaryComposed) {
    if (req.method !== 'GET') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'method not allowed' }));
      return;
    }
    const text = await loadDiaryComposed();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ content: text, length: text.length }));
    return;
  }

  // ----- 日记（长期记忆文件）：GET 读、POST 写 -----
  if (isDiary) {
    if (req.method === 'GET') {
      const st = diaryStat();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ content: loadDiary(), size: st.size, mtime: st.mtime }));
      return;
    }
    if (req.method === 'POST') {
      let body;
      try {
        body = await readJSON(req);
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: String(err?.message || err) }));
        return;
      }
      const text = typeof body?.content === 'string' ? body.content : '';
      try {
        saveDiary(text);
        const st = diaryStat();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, size: st.size, mtime: st.mtime }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: String(err?.message || err) }));
      }
      return;
    }
    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'method not allowed' }));
    return;
  }

  if (req.method !== 'POST' || (!isChat && !isTranscribe && !isSpeak)) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
    return;
  }

  let body;
  try {
    body = await readJSON(req);
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: String(err?.message || err) }));
    return;
  }

  // ----- 语音转文字 -----
  if (isTranscribe) {
    try {
      const text = await transcribe({ audioBase64: body.audioBase64, mimeType: body.mimeType });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ text }));
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(err?.message || err) }));
    }
    return;
  }

  // ----- 文字转语音 -----
  if (isSpeak) {
    const text = String(body.text || '').trim();
    if (!text) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '没有要读的文字' }));
      return;
    }
    try {
      const { audio, contentType } = await speak(text.slice(0, 2000));
      res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': audio.length });
      res.end(audio);
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(err?.message || err) }));
    }
    return;
  }

  // ----- 聊天 -----
  const provider = PROVIDERS[body.provider] ? body.provider : 'deepseek';
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const model = typeof body.model === 'string' ? body.model : undefined;
  const isOpenAISol = provider === 'openai' && (model === 'gpt-6.2-sol' || model === 'gpt-5.6-sol');
  if (qiyueChat && (provider !== 'openai' || !isQiyueModel(model))) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: '祁月栈只在 GPT 聊天中可用。' }));
    return;
  }
  const key = PROVIDERS[provider].key();
  const stickerGallery = Array.isArray(body.stickerGallery) ? body.stickerGallery : [];
  const thinking = ['low', 'medium', 'high'].includes(body.thinking) ? body.thinking : undefined;
  const withMemory = body.memoryTools !== false;
  startSSE(res);
  try {
    if ((isOpenAISol || qiyueChat) && !key) {
      send(res, { type: 'error', message: 'Sol 模型需要服务器上的 OPENAI_API_KEY 才能回复。' });
    } else if (!key) {
      await callMock({ res, provider, messages });
    } else if (provider === 'gemini') {
      await callGemini({ res, key, model, messages });
    } else if (provider === 'anthropic') {
      await callAnthropic({ res, key, model, messages });
    } else if (provider === 'claudecode') {
      await callClaudeCode({ res, token: key, model, messages, stickerGallery, thinking, withMemory,
        conversationId: body.conversationId, continuity: body.continuity });
    } else if (provider === 'codexcli') {
      await callCodexCli({ res, model, messages });
    } else {
      // deepseek / openai 都是 OpenAI 兼容格式
      const conf = PROVIDERS[provider];
      // 注意：DeepSeek 开放 API 不收图（content 只认 text，发 image_url 会 400），
      // 所以只给 openai 开 vision；deepseek 一律把图拍平成 [表情包] 文字，优雅降级不报错。
      // 不再加 temperature/penalty：人设里的「禁客服腔」已经够压套话，penalty 反而会压低情感浓度、
      // 让 4o 话变干。让模型用默认采样自由发挥（o3 不加任何采样反而最暖，就是证明）。
      await callOpenAICompatible({
        res,
        url: conf.url,
        key,
        model,
        defaultModel: conf.defaultModel,
        messages,
        label: provider === 'openai' ? 'OpenAI' : 'DeepSeek',
        vision: provider === 'openai',
        sampling: isOpenAISol ? { reasoning_effort: 'high' } : undefined,
        qiyue: qiyueChat ? createQiyueSession({ model, messages, conversationId: body.conversationId, allowWrite: body.qiyueWrite !== false }) : undefined,
      });
    }
    send(res, { type: 'done' });
    // 嗅探：把这次的请求前缀快照存下来，让 systemd timer 每 55 分钟用同一份
    // 前缀打一次 Anthropic，避免缓存超 TTL 失效。
    // 只对真会命中缓存的 provider 写；mock / DeepSeek / Gemini / Codex 不写。
    if (key && (provider === 'claudecode' || provider === 'anthropic')) {
      saveLastPrefix({ provider, model: model || null, messages, capturedAt: Date.now() });
    }
  } catch (err) {
    send(res, { type: 'error', message: String(err?.message || err) });
  } finally {
    res.end();
  }
});

server.listen(PORT, () => {
  const keys = Object.entries(PROVIDERS)
    .map(([name, p]) => `${name}:${p.key() ? '已配置' : 'mock'}`)
    .join('  ');
  console.log(`🐾 呼噜代理已启动 http://localhost:${PORT}  [${keys}]`);
});

// pm2 重启/停止发的是 SIGTERM——不主动关监听 socket 的话，端口释放全靠进程退出的默认行为，
// 遇到还有请求在流式传输时可能不够快，新进程抢着 listen 就撞上 EADDRINUSE。
// 收到信号主动 server.close()，3 秒兜底超时强制退出，让端口尽快真正让出来。
function shutdown(signal) {
  console.log(`收到 ${signal}，关闭监听...`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
