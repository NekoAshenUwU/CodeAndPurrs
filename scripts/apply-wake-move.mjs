// Éveil 药丸从「Purr Channel」那行搬到顶栏右边那一排，排在模型（Group）药丸前面，高度和大小跟旁边的药丸一致。
// 需要先跑过 apply-wake-window-toggle.mjs。之后 npm run build && pm2 restart codeandpurrs
import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';
const MARK = 'wake-move-v1';
const PAGE = 'src/pages/PurrChannelPage.tsx';
const CSS = 'src/styles/global.css';
const fail = (why) => { console.error('没改任何东西：' + why); process.exit(1); };
let page = readFileSync(PAGE, 'utf8');
let css = readFileSync(CSS, 'utf8');
if (css.includes(MARK)) { console.log('已经搬过了，不用再跑。'); process.exit(0); }

const inSub = /<span className="chat-head__sub chat-head__sub--wake">Purr Channel<WakeHeadToggle windowId=\{(\w+)\.id\} \/><\/span>/;
const m = page.match(inSub);
if (!m) fail('找不到「Purr Channel」旁边的 Éveil（先跑 apply-wake-window-toggle.mjs）');
const winVar = m[1];
page = page.replace(inSub, '<span className="chat-head__sub">Purr Channel</span>');

// 插到顶栏右边那排的最前面：优先插在模型药丸前，找不到就插在「存档」前
const modelRe = /(\n([ \t]*)<div className="chat-head__model">)/;
const saveRe = /(\n([ \t]*)<button\s*\n\s*type="button"\s*\n\s*className=\{`chat-head__save)/;
const re = modelRe.test(page) ? modelRe : saveRe.test(page) ? saveRe : null;
if (!re) fail('顶栏找不到模型药丸或「存档」按钮');
page = page.replace(re, (all, whole, ind) => `\n${ind}<WakeHeadToggle windowId={${winVar}.id} />${whole}`);

css += `

/* ===== ${MARK}：Éveil 搬到顶栏右边，跟模型 / 存档药丸一样高 ===== */
.chat-head > .wake-head {
  height: 34px;
  padding: 0 12px 0 10px;
  gap: 7px;
  border: 1px solid rgba(255, 255, 255, 0.8);
  background: rgba(255, 255, 255, 0.62);
  box-shadow: 0 5px 14px rgba(113, 88, 169, 0.16), inset 0 1px 0 rgba(255, 255, 255, 0.9);
}
.chat-head > .wake-head .wake-head__text { font-size: 1.15rem; }
.chat-head > .wake-head .wake-head__dot { width: 8px; height: 8px; }
.chat-head > .wake-head.is-on {
  background: rgba(255, 255, 255, 0.7);
  box-shadow: 0 0 14px rgba(255, 160, 205, 0.75), inset 0 1px 0 rgba(255, 255, 255, 0.95);
}
.chat-head > .wake-head .wake-head__tip { left: auto; right: 0; }
/* Éveil 占了位置以后，长窗口名不再折成两行挤扁返回键：返回键不缩，窗口名一行放不下就用 … */
.chat-head__back { flex-shrink: 0; }
.chat-head__title { min-width: 0; }
.chat-head__name { display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; padding: 3px 4px 2px 6px; margin: -3px -4px -2px -6px; line-height: 1.3; }
@font-face {
  font-family: "GreatVibesName";
  src: url("/fonts/great-vibes.woff2") format("woff2");
  unicode-range: U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+2000-206F, U+20AC, U+2122;
  size-adjust: 130%;
  font-display: swap;
}
@media (max-width: 390px) {
  .chat-head > .wake-head { padding: 0 10px 0 8px; gap: 5px; }
  .chat-head > .wake-head .wake-head__text { font-size: 1.05rem; }
}
`;
copyFileSync(PAGE, PAGE + '.bak-before-wake-move');
copyFileSync(CSS, CSS + '.bak-before-wake-move');
writeFileSync(PAGE, page);
writeFileSync(CSS, css);
console.log('WAKEMOVE-OK Éveil 搬到顶栏右边了，接着 npm run build && pm2 restart codeandpurrs');
