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

// 启动、空闲及收到命令后的实际发送行为由 test_quiet_updates.mjs 离线验证。
ok('菜单命令的正常回复携带常驻键盘', src.includes('menuText(subsOf(cid), cid), reply_markup: MAIN_KEYBOARD'));
ok('内联按钮和启动不再另发键盘刷新占位消息', !src.includes('KB_REFRESH_TEXT') && !src.includes('skipKbRefresh'));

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
