// 呼噜频道窗口列表的顶栏加一个小小的自动唤醒开关：英文「Wake」，Mind Theater 同款 Quimil 字 + 薰衣草光。
// 放在「呼噜频道」标题和「恢复」按钮之间；开 = 发光，关 = 灰掉。点一下切换。
// 新增 src/components/WakeHeadToggle.tsx；改 PurrChannelPage.tsx（插按钮）、AutoWakeBridge.tsx（导出 latestState，已导出就不动）、global.css（样式）。
// 之后 npm run build && pm2 restart codeandpurrs
import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
const MARK = 'wake-head-toggle-v1';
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

// 插在窗口列表顶栏的「恢复」按钮前面
const anchorRe = /(\n([ \t]*)<button\s*\n\s*type="button"\s*\n\s*className="chat-head__restore")/;
if (!anchorRe.test(page)) fail('窗口列表顶栏找不到「恢复」按钮');
page = page.replace(anchorRe, (m, all, ind) => `\n${ind}<WakeHeadToggle />${all}`);
const imports = [...page.matchAll(/^import .*;$/gm)];
const last = imports[imports.length - 1];
page = page.slice(0, last.index + last[0].length) + "\nimport { WakeHeadToggle } from '../components/WakeHeadToggle';" + page.slice(last.index + last[0].length);
bridge = bridge.replace(/^function latestState\(/m, 'export function latestState(');

const comp = `import { useEffect, useState } from 'react';
import { enableAutoWake, getAutoWakeStatus } from '../services/autowake';
import { latestState } from './AutoWakeBridge';

// ${MARK}：顶栏的小唤醒开关。开着就亮，关着就暗；点一下切换。
export function WakeHeadToggle() {
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [tip, setTip] = useState('');

  const refresh = async () => {
    try {
      const r = await fetch('/api/autowake/status', { credentials: 'include', cache: 'no-store' });
      if (r.ok) setOn(Boolean((await r.json())?.enabled));
    } catch {
      setOn(null);
    }
  };
  useEffect(() => { void refresh(); }, []);
  useEffect(() => {
    if (!tip) return;
    const t = window.setTimeout(() => setTip(''), 3200);
    return () => window.clearTimeout(t);
  }, [tip]);

  const toggle = async () => {
    if (busy || on === null) return;
    setBusy(true);
    try {
      if (on) {
        await fetch('/api/autowake/unsubscribe', { method: 'POST', credentials: 'include' });
        setTip('唤醒关了');
      } else {
        const state = latestState();
        if (!state) throw new Error('先开个窗口聊几句再打开');
        if ((await getAutoWakeStatus()) === 'blocked') throw new Error('通知被浏览器拦住了');
        await enableAutoWake(state);
        setTip('唤醒开了');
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
      onClick={() => void toggle()}
      disabled={busy || on === null}
      role="switch"
      aria-checked={Boolean(on)}
      aria-label="自动唤醒"
      title={on ? '自动唤醒：开（点一下关）' : '自动唤醒：关（点一下开）'}
    >
      <span className="wake-head__dot" aria-hidden="true" />
      <span className="wake-head__text">Wake</span>
      {tip ? <span className="wake-head__tip" role="status">{tip}</span> : null}
    </button>
  );
}
`;

let css = readFileSync(CSS, 'utf8');
css += `

/* ===== ${MARK}：顶栏唤醒开关 · Mind Theater 同款 Quimil 字 + 薰衣草光 ===== */
.wake-head {
  position: relative;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 34px;
  padding: 0 12px 0 10px;
  border: 1px solid rgba(255, 255, 255, 0.7);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.28);
  cursor: pointer;
  transition: background 0.25s ease, box-shadow 0.25s ease, transform 0.16s ease;
}
.wake-head:active { transform: scale(0.94); }
.wake-head:disabled { cursor: default; }
.wake-head__text {
  font-family: "Quimil", "Marcellus", serif;
  font-size: 1.28rem;
  font-weight: 700;
  line-height: 1;
  letter-spacing: 0.02em;
  color: #a796c4;
  opacity: 0.75;
  transition: opacity 0.25s ease, filter 0.25s ease;
}
.wake-head__dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: rgba(150, 130, 190, 0.45);
  transition: background 0.25s ease, box-shadow 0.25s ease;
}
.wake-head.is-on {
  background: rgba(255, 255, 255, 0.42);
  box-shadow: 0 0 16px rgba(186, 150, 245, 0.7), inset 0 1px 0 rgba(255, 255, 255, 0.9);
}
.wake-head.is-on .wake-head__text {
  opacity: 1;
  background: linear-gradient(135deg, #c4a7ef 0%, #8e6fc9 100%);
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
  -webkit-text-stroke: 0.7px #7f5cc4;
  filter: drop-shadow(0 0 3px rgba(255, 255, 255, 0.95)) drop-shadow(0 0 6px rgba(186, 150, 245, 0.95)) drop-shadow(0 0 12px rgba(160, 115, 240, 0.6));
}
.wake-head.is-on .wake-head__dot {
  background: radial-gradient(circle at 45% 40%, #ffffff 0%, #e6d6ff 45%, #b28cf2 100%);
  box-shadow: 0 0 5px 1px rgba(255, 255, 255, 0.9), 0 0 10px 3px rgba(196, 160, 255, 0.75);
  animation: wake-head-breathe 2.8s ease-in-out infinite;
}
.wake-head.is-busy { opacity: 0.6; }
@keyframes wake-head-breathe {
  0%, 100% { box-shadow: 0 0 5px 1px rgba(255,255,255,0.9), 0 0 10px 3px rgba(196,160,255,0.75); }
  50%      { box-shadow: 0 0 6px 2px rgba(255,255,255,1),   0 0 15px 5px rgba(196,160,255,0.9); }
}
@media (prefers-reduced-motion: reduce) { .wake-head.is-on .wake-head__dot { animation: none; } }
.wake-head__tip {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  white-space: nowrap;
  padding: 4px 9px;
  border-radius: 10px;
  font-size: 0.72rem;
  color: #6d4b91;
  background: rgba(255, 255, 255, 0.92);
  box-shadow: 0 4px 12px rgba(113, 88, 169, 0.2);
  pointer-events: none;
}
@media (max-width: 390px) {
  .wake-head { padding: 0 9px 0 7px; gap: 5px; }
  .wake-head__text { font-size: 1.15rem; }
}
`;

for (const f of [PAGE, BRIDGE, CSS]) copyFileSync(f, f + ".bak-before-wake-head");
writeFileSync(COMP, comp);
writeFileSync(PAGE, page);
writeFileSync(BRIDGE, bridge);
writeFileSync(CSS, css);
console.log('WAKEHEAD-OK 顶栏唤醒开关加好了，接着 npm run build && pm2 restart codeandpurrs');
