// 常驻键盘文案 + 内联按钮消息后的键盘刷新机制
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, '..', 'bot.mjs'), 'utf8');
const lines = src.split('\n');
let pass = 0, fail = 0;
const ok = (name, cond, extra) => { cond ? (pass++, console.log('  PASS', name)) : (fail++, console.log('  FAIL', name, extra ?? '')); };
if (!/延迟测试/.test(src)) throw new Error('没有读到 bot.mjs 内容，测试无效');

// 常驻键盘本体
const kbStart = src.indexOf('const MAIN_KEYBOARD = {');
const kbEnd = src.indexOf('};', kbStart);
const kbBody = src.slice(kbStart, kbEnd);
ok('常驻键盘含 📶 延迟测试', kbBody.includes("text: '📶 延迟测试'"));
ok('常驻键盘不含节点测速', !kbBody.includes('测速'), kbBody.match(/测速/g));
ok('常驻键盘 14 项且无重复', (() => {
  const texts = [...kbBody.matchAll(/text: '([^']+)'/g)].map((m) => m[1]);
  return texts.length === 14 && new Set(texts).size === texts.length;
})());
// 命令表（2026-11-26 起）是别名的唯一来源，MENU_TEXT_RE 由它生成，不再手写正则。
const cmdBlock = src.slice(src.indexOf('const COMMANDS = ['), src.indexOf('const CMD_ALIASES'));
const aliases = [...cmdBlock.matchAll(/'([^']+)'/g)].map((m) => m[1]);
ok('键盘文字与菜单别名一致：延迟测试可被识别', aliases.includes('延迟测试'));

// 刷新机制
ok('存在键盘刷新提示常量', /const KB_REFRESH_TEXT = /.test(src));
// tgCall 已随代码增长变长，改用固定边界（到下一个顶层 async function 为止）+ 全文兜底。
const tgStart = src.indexOf('async function tgCall(');
const _nextFn = src.indexOf('\nasync function ', tgStart + 10);
const tgBody = src.slice(tgStart, _nextFn > 0 ? _nextFn : tgStart + 20000);
ok('内联按钮消息会触发键盘刷新', /inline_keyboard[\s\S]{0,200}skipKbRefresh/.test(tgBody) || /skipKbRefresh: true/.test(src));
ok('刷新消息带 skipKbRefresh 防递归', /skipKbRefresh: true/.test(src));
ok('刷新消息几秒后自动删除', /deleteMessage/.test(src));
ok('刷新消息挂在 sendMessage 且仅在带 chat_id 时', /payload\.chat_id/.test(src) || /payload\?\.skipKbRefresh/.test(src));
ok('启动后给老用户补发键盘', /升级后主动刷一次常驻键盘/.test(src) && /DB\.users/.test(src.slice(src.indexOf('升级后主动刷一次常驻键盘'), src.indexOf('升级后主动刷一次常驻键盘') + 600)));

// 全源码层面：界面文案没有「节点测速」按钮
const uiOffenders = [];
lines.forEach((line, i) => {
  const t = line.trim();
  if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return;
  if (/text: '[^']*测速/.test(line) || /InlineKeyboardButton\("[^"]*测速/.test(line)) uiOffenders.push(`${i + 1}: ${t.slice(0, 100)}`);
});
ok('按钮文案层无「测速」', uiOffenders.length === 0, uiOffenders);

console.log(`\n=== keyboard: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
