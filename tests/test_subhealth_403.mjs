// [2026-12-05] 403 硬失败判定回归：连续失败 + 近期未成功 → 确认失效；近期成功过 → 保留
// 用法: cd /opt/substore-bot && BOT_TEST=1 node tests/test_subhealth_403.mjs
import assert from 'node:assert';
import { subHealthEx, healthBadgeEx } from '../bot.mjs';

let pass = 0, fail = 0;
const t = (name, fn) => { try { fn(); console.log('ok  ' + name); pass++; } catch (e) { console.log('FAIL ' + name + ' :: ' + e.message); fail++; } };
if (typeof subHealthEx !== 'function') { console.error('缺少导出 subHealthEx'); process.exit(2); }
const now = Date.now();
const mk = (flow) => ({ name: 'x', url: 'https://x/y', flow });
const f403 = (o = {}) => ({ ok: true, nodes: 54, status: 403, err: 'HTTP 403', errKind: 'http', checkedAt: now, ...o });

t('403 连败 3 次 + 30 天未成功 → 确认失效', () => {
  const h = subHealthEx(mk(f403({ failStreak: 3, lastOkAt: now - 30 * 864e5 })));
  assert.strictEqual(h.cat, 'suspect');
  assert.strictEqual(h.hard, true, 'why=' + h.why);
  assert.match(h.why, /上次成功|从未成功/);
});

t('403 连败 6 次 + 8 天未成功 → 确认失效（截图现场）', () => {
  const h = subHealthEx(mk(f403({ failStreak: 6, lastOkAt: now - 8 * 864e5 })));
  assert.strictEqual(h.hard, true, 'why=' + h.why);
});

t('403 连败但 7 天内成功过 → 仍是临时', () => {
  const h = subHealthEx(mk(f403({ failStreak: 8, lastOkAt: now - 1 * 864e5 })));
  assert.ok(!h.hard, 'why=' + h.why);
  assert.match(h.why, /可能临时/);
});

t('403 只失败 1 次 → 临时', () => {
  const h = subHealthEx(mk(f403({ failStreak: 1 })));
  assert.ok(!h.hard, 'why=' + h.why);
});

t('403 硬失败在列表灯上是 ⛔ 已失效', () => {
  const b = healthBadgeEx(mk(f403({ failStreak: 4, lastOkAt: now - 20 * 864e5 })));
  assert.ok(b && b.dead === true, JSON.stringify(b));
});


t('403 错误页本身是 HTML：仍按 403 判定，不被「返回的是网页」吞掉', () => {
  const h = subHealthEx(mk(f403({ failStreak: 5, lastOkAt: now - 9 * 864e5, notice: 'html', bodyHint: '<html>Forbidden</html>' })));
  assert.strictEqual(h.hard, true, 'why=' + h.why);
  assert.match(h.why, /403/);
});

t('边界：403 连败 2 次 + 8 天前成功 = 仍临时（阈值 3）', () => {
  const h = subHealthEx(mk(f403({ failStreak: 2, lastOkAt: now - 8 * 864e5 })));
  assert.ok(!h.hard, 'why=' + h.why);
});
t('403 连败 1 次 从未成功：不算确认失效（阈值 3）', () => {
  const h = subHealthEx(mk(f403({ failStreak: 1 })));
  assert.ok(!h.hard, 'why=' + h.why);
});

console.log(`\n${fail ? '❌' : '✅'} ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
