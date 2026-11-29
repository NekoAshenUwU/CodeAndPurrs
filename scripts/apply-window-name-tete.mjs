// 新开窗口的默认名字从「新对话」改成法语「Tête-à-Tête」（两个人头靠头说悄悄话）。
// 已经改过名的窗口不受影响。顶栏窗口名的英文数字换成花体 Great Vibes。之后 npm run build && pm2 restart codeandpurrs
import { readFileSync, writeFileSync, copyFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const PAGE = 'src/pages/PurrChannelPage.tsx';
let page = readFileSync(PAGE, 'utf8');
if (page.includes("'Tête-à-Tête'")) { console.log('已经改过了，不用再跑。'); process.exit(0); }
const n = page.split("'新对话'").length - 1;
if (!n) { console.error('没改任何东西：找不到默认名「新对话」'); process.exit(1); }
copyFileSync(PAGE, PAGE + '.bak-before-tete');
writeFileSync(PAGE, page.split("'新对话'").join("'Tête-à-Tête'"));

// 顶栏窗口名里的英文、数字换成花体 Great Vibes（中文照旧用花仙子；Great Vibes 没有的符号如 ➻ 用系统字体）。
// 字体文件 public/fonts/great-vibes.woff2 从同一个分支取（Google Fonts 的 latin 子集，SIL OFL 许可）。
// 用 size-adjust 只把花体放大，不改字号，中文窗口名的大小不受影响。
const FONT = 'public/fonts/great-vibes.woff2';
if (!existsSync(FONT)) {
  try { writeFileSync(FONT, execFileSync('git', ['show', 'FETCH_HEAD:public/fonts/great-vibes.woff2'])); }
  catch { console.error('⚠️ 没取到 great-vibes.woff2 字体文件：窗口名会退回原来的字体，其他改动照常'); }
}
const CSS = 'src/styles/global.css';
let css = readFileSync(CSS, 'utf8');
if (!css.includes('window-name-greatvibes')) {
  copyFileSync(CSS, CSS + '.bak-before-tete');
  css += `

/* ===== window-name-greatvibes：窗口名里的英文和数字用花体 Great Vibes，中文照旧用花仙子 ===== */
@font-face {
  font-family: "GreatVibesName";
  src: url("/fonts/great-vibes.woff2") format("woff2");
  unicode-range: U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+2000-206F, U+20AC, U+2122;
  size-adjust: 145%;
  font-display: swap;
}
.chat-head__name { font-family: "GreatVibesName", "HuaXianZi", var(--display); font-weight: 400; line-height: 1.25; }
`;
  writeFileSync(CSS, css);
}
console.log('TETE-OK 新窗口默认名 Tête-à-Tête，窗口名换成花体 Great Vibes，接着 npm run build && pm2 restart codeandpurrs');
