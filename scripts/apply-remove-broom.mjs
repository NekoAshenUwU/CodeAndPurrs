// 聊天窗口顶栏最右边的 🧹（清空这个窗口全部聊天记录）拿掉：棠棠说用不上，又丑又容易误碰。
// 只删顶栏那颗按钮；清空功能的代码留着不动（没有按钮就不会被触发）。之后 npm run build && pm2 restart codeandpurrs
import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';
const PAGE = 'src/pages/PurrChannelPage.tsx';
let page = readFileSync(PAGE, 'utf8');
const re = /\n[ \t]*<button\s*\n\s*type="button"\s*\n\s*className="chat-head__clear"[\s\S]*?<\/button>/;
if (!re.test(page)) {
  if (!page.includes('chat-head__clear')) { console.log('已经拿掉了，不用再跑。'); process.exit(0); }
  console.error('没改任何东西：找到了扫把，但按钮的写法跟预想的不一样'); process.exit(1);
}
copyFileSync(PAGE, PAGE + '.bak-before-remove-broom');
writeFileSync(PAGE, page.replace(re, ''));
console.log('BROOM-OK 扫把拿掉了，接着 npm run build && pm2 restart codeandpurrs');
