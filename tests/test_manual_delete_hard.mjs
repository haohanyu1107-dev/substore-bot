// [2026-12-05] 403 失败正文显示「待确认 · 连续2次失败」—— ①硬失败必须可手动删 ②403 写明为什么确认
// 用法: cd /opt/substore-bot && BOT_TEST=1 node tests/test_manual_delete_hard.mjs
import assert from 'node:assert';
import { healthCleanupGroupsEx, DB, setSubs, subsOf } from '../bot.mjs';

let pass = 0, fail = 0;
const t = (name, fn) => { try { fn(); console.log('ok  ' + name); pass++; } catch (e) { console.log('FAIL ' + name + ' :: ' + e.message); fail++; } };

const cid = 'test-md-9b31';
if (typeof healthCleanupGroupsEx !== 'function') { console.error('缺少导出 healthCleanupGroupsEx'); process.exit(2); }

// 只做内存内分组计算（不写库、不删订阅）。BOT_TEST=1 时测试 cid 会留在内存库里
// （setSubs 只在非测试时落盘），所以重跑不再拒绝；非测试模式遇到真实 cid 仍然拒跑。
const now = Date.now();
const mk = (name, flow) => ({ name, url: 'https://x/' + name, flow, code: 'c-' + name });
// 截图现场：403 连续失败、7 天内未成功 → hard=true；旧实现里 hard 的 failed 项仍被漏掉
const hard403 = mk('hard403', { ok: true, nodes: 54, status: 403, err: 'HTTP 403', errKind: 'http', failStreak: 2, lastOkAt: now - 30 * 864e5, checkedAt: now });
// 软失败：403 只是单次，hard=false —— 必须保留
const soft403 = mk('soft403', { ok: true, nodes: 54, status: 403, err: 'HTTP 403', errKind: 'http', failStreak: 1, checkedAt: now });
const tokenDead = mk('tokenDead', { ok: false, nodes: 0, status: 403, err: 'HTTP 403', errKind: 'http', failStreak: 3, bodyHint: '{"msg":"token is error"}', checkedAt: now });
const dead404 = mk('dead404', { ok: false, nodes: 0, status: 404, err: 'HTTP 404', errKind: 'http', failStreak: 4, checkedAt: now });
const good = mk('good', { ok: true, nodes: 20, total: 100 * 1024 ** 3, upload: 1, download: 1 });

if (DB.users && DB.users[cid] && !process.env.BOT_TEST) { console.error('测试 cid 与真实用户冲突，拒绝运行'); process.exit(2); }
DB.codes = { ...(DB.codes || {}) };
for (const s of [hard403, soft403, tokenDead, dead404, good]) DB.codes[s.code] = { code: s.code, kind: 'sub', cid, name: s.name, title: s.name, ts: now };
setSubs(cid, [hard403, soft403, tokenDead, dead404, good]);

// 生产 healthGroups 未导出，这里按 subHealth 的结论复刻（hard 字段原样带过来）
const g = {
  valid: [{ s: good, why: '' }],
  drained: [], expired: [],
  failed: [
    { s: hard403, why: 'HTTP 403：源站持续拒绝访问，已连续 2 次且 7 天内没有成功过', hard: true },
    { s: soft403, why: 'HTTP 403：源站拒绝访问（IP/UA/设备限制，可能临时）', hard: false },
    { s: tokenDead, why: 'HTTP 403：订阅令牌已失效', hard: true },
    { s: dead404, why: 'HTTP 404：连续失败，地址已失效', hard: true },
  ],
  temporary: [], unknown: [],
};

t('确认失效(403 连败)进入可删集合', () => {
  const names = healthCleanupGroupsEx(cid, g).map(r => r.s.name);
  assert.ok(names.includes('hard403'), '403 hard 必须可删；实际=' + names.join(','));
  assert.ok(names.includes('tokenDead'), 'token 失效必须可删');
  assert.ok(names.includes('dead404'), '404 hard 必须可删');
});

t('单次 403（hard=false）必须保留', () => {
  const names = healthCleanupGroupsEx(cid, g).map(r => r.s.name);
  assert.ok(!names.includes('soft403'), '软失败不能被删');
  assert.ok(!names.includes('good'), '正常订阅不能被删');
});

t('去重：同一条不会出现两次', () => {
  const rows = healthCleanupGroupsEx(cid, g);
  assert.strictEqual(new Set(rows.map(r => r.s.name)).size, rows.length);
});

t('集合 ⊆ 用户订阅，且带列表序号', () => {
  const rows = healthCleanupGroupsEx(cid, g);
  const all = new Set(subsOf(cid).map(s => s.name));
  for (const r of rows) { assert.ok(all.has(r.s.name)); assert.ok(r.no >= 1, '序号要能定位到列表'); }
});

console.log(`\n${fail ? '❌' : '✅'} ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
