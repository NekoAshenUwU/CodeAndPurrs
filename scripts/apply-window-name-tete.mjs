// 新开窗口的默认名字从「新对话」改成法语「Tête-à-Tête」（两个人头靠头说悄悄话）。
// 已经改过名的窗口不受影响。顶栏字体缺 ê/à，借 CaoKe 补上。之后 npm run build && pm2 restart codeandpurrs
import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';
const PAGE = 'src/pages/PurrChannelPage.tsx';
let page = readFileSync(PAGE, 'utf8');
if (page.includes("'Tête-à-Tête'")) { console.log('已经改过了，不用再跑。'); process.exit(0); }
const n = page.split("'新对话'").length - 1;
if (!n) { console.error('没改任何东西：找不到默认名「新对话」'); process.exit(1); }
copyFileSync(PAGE, PAGE + '.bak-before-tete');
writeFileSync(PAGE, page.split("'新对话'").join("'Tête-à-Tête'"));

// 顶栏窗口名用的汉仪花仙子没有 ê、à，会掉成普通字体、看着很突兀。
// 只把带重音的拉丁字母（U+00C0-017F）交给同样圆润粗壮的 CaoKe（房间名那款），其余字照旧。
const CSS = 'src/styles/global.css';
let css = readFileSync(CSS, 'utf8');
if (!css.includes('TeteAccent')) {
  copyFileSync(CSS, CSS + '.bak-before-tete');
  css += `

/* ===== window-name-tete：窗口名里的 ê / à 借 CaoKe 的字形，其余照旧用花仙子 ===== */
@font-face {
  font-family: "TeteAccent";
  src: url("/fonts/caoke.woff2") format("woff2");
  unicode-range: U+00C0-017F;
  font-display: swap;
}
.chat-head__name { font-family: "TeteAccent", "HuaXianZi", var(--display); }
`;
  writeFileSync(CSS, css);
}
console.log(`TETE-OK 新窗口默认名改成 Tête-à-Tête（${n} 处），接着 npm run build && pm2 restart codeandpurrs`);
