// 每个聊天窗口的顶栏都有一个小「Éveil」（法语：苏醒）开关（Mind Theater 同款 Quimil 字，点亮时字是紫色光、灯是粉色），放在窗口名下面那行「Purr Channel」旁边。
// 在哪个窗口打开，唤醒就绑定哪个窗口——醒来找你的就是这个窗口里的人（予予的窗口开 = 予予醒）。
// 别的窗口里显示为暗；在别的窗口点开 = 改绑到那个窗口。
// 绑定记在本机（localStorage: cp-autowake-window），AutoWakeBridge 的 latestState() 改成优先用绑定的窗口，
// 不再跟着「最近聊过的窗口」乱跑。
// 新增 src/components/WakeHeadToggle.tsx；改 PurrChannelPage.tsx / AutoWakeBridge.tsx / global.css。
// 之后 npm run build && pm2 restart codeandpurrs
import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
const MARK = 'wake-window-toggle-v1';
const PAGE = 'src/pages/PurrChannelPage.tsx';
const BRIDGE = 'src/components/AutoWakeBridge.tsx';
const COMP = 'src/components/WakeHeadToggle.tsx';
const CSS = 'src/styles/global.css';
const fail = (why) => { console.error('没改任何东西：' + why); process.exit(1); };

let page = readFileSync(PAGE, 'utf8');
if (page.includes('<WakeHeadToggle')) { console.log('已经改过了，不用再跑。'); process.exit(0); }
if (!existsSync(BRIDGE)) fail('找不到 AutoWakeBridge.tsx');
if (!existsSync('src/services/autowake.ts')) fail('找不到 src/services/autowake.ts');
let bridge = readFileSync(BRIDGE, 'utf8');
if (!/^(export )?function latestState\(/m.test(bridge)) fail('AutoWakeBridge.tsx 里没有 latestState');

// 1) 聊天窗口顶栏：窗口名下面那行 Purr Channel 旁边
const subRe = /<span className="chat-head__name">\{(\w+)\.name\}<\/span>(\s*)<span className="chat-head__sub">Purr Channel<\/span>/;
const m = page.match(subRe);
if (!m) fail('聊天窗口顶栏找不到「窗口名 + Purr Channel」那两行');
const winVar = m[1];
page = page.replace(subRe, `<span className="chat-head__name">{${winVar}.name}</span>$2<span className="chat-head__sub chat-head__sub--wake">Purr Channel<WakeHeadToggle windowId={${winVar}.id} /></span>`);
const imports = [...page.matchAll(/^import .*;$/gm)];
const last = imports[imports.length - 1];
page = page.slice(0, last.index + last[0].length) + "\nimport { WakeHeadToggle } from '../components/WakeHeadToggle';" + page.slice(last.index + last[0].length);

// 2) latestState 优先用绑定的窗口
bridge = bridge.replace(/^function latestState\(/m, 'export function latestState(');
const pickRe = /const win = (\[\.\.\.windows\][\s\S]*?\[0\]);/;
if (!pickRe.test(bridge)) fail('latestState 里找不到「挑最近窗口」那一句');
bridge = bridge.replace(pickRe, `// ${MARK}：顶栏 Wake 绑定了哪个窗口，就用哪个窗口；没绑定才退回「最近聊过的」
  const bound = (() => { try { return localStorage.getItem('cp-autowake-window'); } catch { return null; } })();
  const win = windows.find((item) => item?.id && item.id === bound) || $1;`);

const comp = `import { useEffect, useState } from 'react';
import { enableAutoWake, getAutoWakeStatus } from '../services/autowake';
import { latestState } from './AutoWakeBridge';

// ${MARK}：每个窗口顶栏的小唤醒开关。在哪个窗口开，就由哪个窗口的人醒来找你。
const BOUND_KEY = 'cp-autowake-window';
const readBound = () => { try { return localStorage.getItem(BOUND_KEY); } catch { return null; } };
const writeBound = (id: string | null) => {
  try { if (id) localStorage.setItem(BOUND_KEY, id); else localStorage.removeItem(BOUND_KEY); } catch { /* 无痕模式 */ }
};

export function WakeHeadToggle({ windowId }: { windowId: string }) {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [bound, setBound] = useState<string | null>(readBound());
  const [busy, setBusy] = useState(false);
  const [tip, setTip] = useState('');

  const refresh = async () => {
    try {
      const r = await fetch('/api/autowake/status', { credentials: 'include', cache: 'no-store' });
      if (r.ok) setEnabled(Boolean((await r.json())?.enabled));
    } catch {
      setEnabled(null);
    }
    setBound(readBound());
  };
  useEffect(() => { void refresh(); }, [windowId]);
  useEffect(() => {
    if (!tip) return;
    const t = window.setTimeout(() => setTip(''), 3200);
    return () => window.clearTimeout(t);
  }, [tip]);

  const on = Boolean(enabled) && bound === windowId;

  const toggle = async () => {
    if (busy || enabled === null) return;
    setBusy(true);
    try {
      if (on) {
        await fetch('/api/autowake/unsubscribe', { method: 'POST', credentials: 'include' });
        writeBound(null);
        setTip('唤醒关了');
      } else {
        const moving = Boolean(enabled) && bound && bound !== windowId;
        writeBound(windowId);
        const state = latestState();
        if (!state || state.windowId !== windowId) throw new Error('这个窗口还没聊过，先说几句再开');
        if ((await getAutoWakeStatus()) === 'blocked') throw new Error('通知被浏览器拦住了');
        await enableAutoWake(state);
        setTip(moving ? '改成这个窗口醒来找你' : '唤醒开了，由这个窗口醒来');
      }
    } catch (err) {
      setTip(String((err as Error)?.message || err));
    } finally {
      setBusy(false);
      void refresh();
    }
  };

  return (
    <button
      type="button"
      className={\`wake-head\${on ? ' is-on' : ''}\${busy ? ' is-busy' : ''}\`}
      onClick={(e) => { e.stopPropagation(); void toggle(); }}
      disabled={busy || enabled === null}
      role="switch"
      aria-checked={on}
      aria-label="自动唤醒"
      title={on ? '自动唤醒：开，由这个窗口醒来（点一下关）' : '自动唤醒：点一下，让这个窗口醒来找你'}
    >
      <span className="wake-head__dot" aria-hidden="true" />
      <span className="wake-head__text">Éveil</span>
      {tip ? <span className="wake-head__tip" role="status">{tip}</span> : null}
    </button>
  );
}
`;

let css = readFileSync(CSS, 'utf8');
css += `

/* ===== ${MARK}：窗口顶栏小唤醒开关 · Mind Theater 同款 Quimil 字 + 薰衣草光 ===== */
.chat-head__sub--wake { display: inline-flex; align-items: center; gap: 6px; overflow: visible; }
.wake-head {
  position: relative;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 20px;
  padding: 0 8px 0 6px;
  border: 1px solid rgba(255, 255, 255, 0.7);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.28);
  cursor: pointer;
  vertical-align: middle;
  transition: background 0.25s ease, box-shadow 0.25s ease, transform 0.16s ease;
}
.wake-head:active { transform: scale(0.92); }
.wake-head:disabled { cursor: default; }
.wake-head__text {
  font-family: "Quimil", "Marcellus", serif;
  font-size: 1rem;
  font-weight: 700;
  line-height: 1;
  letter-spacing: 0.02em;
  color: #a796c4;
  opacity: 0.7;
  transition: opacity 0.25s ease, filter 0.25s ease;
}
.wake-head__dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: rgba(150, 130, 190, 0.45);
  transition: background 0.25s ease, box-shadow 0.25s ease;
}
.wake-head.is-on {
  background: rgba(255, 255, 255, 0.42);
  box-shadow: 0 0 12px rgba(255, 160, 205, 0.75), inset 0 1px 0 rgba(255, 255, 255, 0.9);
}
.wake-head.is-on .wake-head__text {
  opacity: 1;
  background: linear-gradient(135deg, #c4a7ef 0%, #8e6fc9 100%);
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
  -webkit-text-stroke: 0.6px #7f5cc4;
  filter: drop-shadow(0 0 3px rgba(255, 255, 255, 0.95)) drop-shadow(0 0 6px rgba(186, 150, 245, 0.95)) drop-shadow(0 0 11px rgba(160, 115, 240, 0.6));
}
.wake-head.is-on .wake-head__dot {
  background: radial-gradient(circle at 45% 40%, #ffffff 0%, #ffd9ec 45%, #f28dbf 100%);
  box-shadow: 0 0 4px 1px rgba(255, 255, 255, 0.9), 0 0 9px 3px rgba(255, 160, 205, 0.8);
  animation: wake-head-breathe 2.8s ease-in-out infinite;
}
.wake-head.is-busy { opacity: 0.6; }
@keyframes wake-head-breathe {
  0%, 100% { box-shadow: 0 0 4px 1px rgba(255,255,255,0.9), 0 0 9px 3px rgba(255,160,205,0.8); }
  50%      { box-shadow: 0 0 5px 2px rgba(255,255,255,1),   0 0 13px 5px rgba(255,160,205,0.95); }
}
@media (prefers-reduced-motion: reduce) { .wake-head.is-on .wake-head__dot { animation: none; } }
.wake-head__tip {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  z-index: 40;
  white-space: nowrap;
  padding: 4px 9px;
  border-radius: 10px;
  font-family: var(--body, sans-serif);
  font-size: 0.72rem;
  color: #6d4b91;
  -webkit-text-fill-color: #6d4b91;
  background: rgba(255, 255, 255, 0.94);
  box-shadow: 0 4px 12px rgba(113, 88, 169, 0.2);
  pointer-events: none;
}
`;

for (const f of [PAGE, BRIDGE, CSS]) copyFileSync(f, f + '.bak-before-wake-window');
writeFileSync(COMP, comp);
writeFileSync(PAGE, page);
writeFileSync(BRIDGE, bridge);
writeFileSync(CSS, css);
console.log('WAKEWIN-OK 每个窗口顶栏的 Wake 开关加好了，接着 npm run build && pm2 restart codeandpurrs');
