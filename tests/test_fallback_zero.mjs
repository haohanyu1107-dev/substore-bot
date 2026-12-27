// 防回归：手机执行器离线 + VPS 兜底全零时，绝不能把「0/158 = 0%」当正常报告发给用户。
// 用法：node test_fallback_zero.mjs [bot.mjs路径]
import fs from 'node:fs';

const BOT = process.argv[2] || '/opt/substore-bot/bot.mjs';
const src = fs.readFileSync(BOT, 'utf8');
let pass = 0, fail = 0;
const t = (name, ok, extra = '') => {
  if (ok) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' :: ' + extra : '')); }
};

console.log('[1] 兜底全零必须被拦截（源码层）');
// 兜底渲染前必须先判空
const guardRe = /if\s*\(!\(c\.ok\s*&&\s*c\.ok\.length\)\)\s*\{[\s\S]{0,600}?return upd\(/;
t('1a 兜底渲染前有全零守卫', guardRe.test(src));
// persist 必须发生在守卫之后，不能先存盘再判断
const guardIdx = src.search(/if\s*\(!\(c\.ok\s*&&\s*c\.ok\.length\)\)/);
const persistIdx = src.indexOf('persistSpeedResult(entry.code, c);');
t('1b 守卫在 persistSpeedResult 之前', guardIdx > 0 && persistIdx > guardIdx && guardIdx < persistIdx + 2000,
  `guard=${guardIdx} persist=${persistIdx}`);

console.log('\n[2] 提示文案必须说人话');
const seg = src.slice(guardIdx, guardIdx + 900);
t('2a 明确说不是节点全挂', /不是你这些节点真的全挂|兜底链路本身有问题/.test(seg));
t('2b 给出重试入口', /重新测试/.test(seg));

console.log('\n[3] 兜底异常不再裸抛原始错误');
t('3a 异常提示带 HTML 包装', /延迟测试没跑起来/.test(src));

console.log(`\n=== fallback_zero: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
