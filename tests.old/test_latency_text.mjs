// 界面文案统一为「延迟测试」：源码里的字符串/正则/HTML 不得再出现「测速」
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, '..', 'bot.mjs'), 'utf8');
const lines = src.split('\n');
const offenders = [];
lines.forEach((line, i) => {
  const s = line.trim();
  if (s.startsWith('//') || s.startsWith('*') || s.startsWith('/*')) return;
  // 只查用户可见文案：注释里写「测速」是内部叫法，不该判失败（旧断言把注释也算进去，等于永远红）。
  if (line.includes('测速') && !line.includes('|节点测速|') && !s.trim().startsWith('//')) offenders.push(`${i + 1}: ${s.slice(0, 120)}`);
});
let pass = 0, fail = 0;
const ok = (name, cond) => { cond ? (pass++, console.log('  PASS', name)) : (fail++, console.log('  FAIL', name)); };

ok('源码中无用户可见「测速」字样', offenders.length === 0);
if (offenders.length) console.log(offenders.join('\n'));
if (!/延迟测试/.test(src)) throw new Error('没有读到 bot.mjs 内容，测试无效');

ok('合集面板按钮为延迟测试', src.includes("{ text: '⚡ 延迟测试', callback_data: 'lf:list:bspeed' }"));
ok('详情页按钮为延迟测试', src.includes("text: '⚡ 延迟测试', callback_data: `speed:${entry.code}` }"));
ok('整理说明标题为延迟测试', src.includes("'⚡ <b>延迟测试</b>'"));
ok('准备页为准备延迟测试', src.includes('⚡ <b>准备延迟测试</b>'));
ok('开始按钮为开始延迟测试', src.includes("'▶️ 开始延迟测试'"));
ok('进度为延迟测试中', src.includes('⚡ <b>延迟测试中</b>'));
ok('过期提示不绕口', !src.includes('重新延迟测试'));
ok('命令正则仍接受旧口令', src.includes('/^(延迟测试|节点测速|延迟测试)$/'));

console.log(`\n=== latency-text: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
