// SB-28 统一失效判定：每条规则一个断言（与 Python bot tests/test_health_rules.py 同一张表）
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const dir = fs.mkdtempSync(path.join(tmpdir(), 'health-rules-'));
process.on('exit', () => fs.rmSync(dir, {recursive:true,force:true}));
Object.assign(process.env, { BOT_TEST:'1', BOT_NO_START:'1', DATA_DIR:dir, DB_FILE:path.join(dir,'db.json'), RAW_DIR:path.join(dir,'raw'),
  BOT_TOKEN:'TEST-FAKE-TOKEN', ALLOWED_IDS:'8599860611', SUBSTORE_URL:'http://127.0.0.1:18990' });
fs.writeFileSync(process.env.DB_FILE, JSON.stringify({ users: {}, shorts: {}, codes: {}, trash: [] }));
globalThis.fetch = async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ ok: true, result: {} }), text: async () => '' });

const m = await import('../bot.mjs');

let pass = 0;
let fail = 0;
const ck = (c, label, extra = '') => {
  if (c) { pass++; console.log('  PASS', label); } else { fail++; console.log('  FAIL', label, extra); }
};
const DAY = 864e5;
const now = Date.now();
const GB = 1024 ** 3;

// 失败订阅：status / kind / 连续次数 / 上次成功距今天数
function bad({ status, kind, code, streak = 1, okDays = 1, err }) {
  return {
    name: 'x', url: 'https://a.test/sub',
    flow: {
      ok: true, err: err || (status ? `HTTP ${status}` : '网络失败'), status, errKind: kind, errCode: code,
      failStreak: streak, lastOkAt: okDays == null ? 0 : now - okDays * DAY, checkedAt: now, nodes: 10,
    },
  };
}
function okSub(extra = {}) {
  return {
    name: 'y', url: 'https://b.test/sub',
    flow: { ok: true, checkedAt: now, lastOkAt: now, nodes: 20, total: 100 * GB, upload: 0, download: 10 * GB, ...extra },
  };
}
const H = (s) => m.subHealth(s);
const del = (s) => m.deletableGroups(m.healthGroups([s])).length === 1;

console.log('\n[1] 只提示（不进一键删除）');
for (const [label, s] of [
  ['单次 404', bad({ status: 404, streak: 1 })],
  ['404 连续 2 次', bad({ status: 404, streak: 2 })],
  ['单次 410', bad({ status: 410, streak: 1 })],
  ['401', bad({ status: 401, streak: 9 })],
  ['403 单次', bad({ status: 403, streak: 1, okDays: 30 })],
  ['403 连续 10 次但 3 天前成功过', bad({ status: 403, streak: 10, okDays: 3 })],
  ['403 连续 9 次且 30 天没成功', bad({ status: 403, streak: 9, okDays: 30 })],
  ['DNS 解析失败 1 次', bad({ kind: 'dns', code: 'ENOTFOUND', streak: 1 })],
  ['拒绝连接 2 次', bad({ kind: 'refused', code: 'ECONNREFUSED', streak: 2 })],
  ['刚过期 3 天', okSub({ expire: Math.floor((now - 3 * DAY) / 1000) })],
  ['流量耗尽但没节点', okSub({ nodes: 0, total: 10 * GB, download: 11 * GB })],
]) ck(!del(s), label, JSON.stringify(H(s)));

console.log('\n[2] 源站或套餐 hard（保留，待复核）');
for (const [label, s] of [
  ['404 连续 3 次', bad({ status: 404, streak: 3 })],
  ['410 连续 3 次', bad({ status: 410, streak: 3 })],
  ['DNS 解析失败连续 2 次', bad({ kind: 'dns', code: 'ENOTFOUND', streak: 2 })],
  ['拒绝连接连续 3 次', bad({ kind: 'refused', code: 'ECONNREFUSED', streak: 3 })],
  ['403 连续 10 次且 7 天内没成功', bad({ status: 403, streak: 10, okDays: 8 })],
  ['403 连续 12 次且从没成功过', bad({ status: 403, streak: 12, okDays: null })],
  ['流量耗尽且还有节点', okSub({ total: 10 * GB, download: 11 * GB })],
  ['过期 7 天', okSub({ expire: Math.floor((now - 7 * DAY - 60e3) / 1000) })],
  ['过期 30 天', okSub({ expire: Math.floor((now - 30 * DAY) / 1000) })],
]) ck(H(s).hard === true && !del(s), label, JSON.stringify(H(s)));

console.log('\n[3] 暂时失败（永远不删）');
for (const [label, s] of [
  ['429 连续 50 次', bad({ status: 429, streak: 50, okDays: 60 })],
  ['502 连续 50 次', bad({ status: 502, streak: 50, okDays: 60 })],
  ['超时 连续 50 次', bad({ kind: 'timeout', streak: 50, okDays: 60 })],
]) {
  const h = H(s);
  ck(h.cat === 'temporary' && !del(s), label, JSON.stringify(h));
}

console.log('\n[4] 手动设定流量覆盖源站值');
{
  const s = okSub({ total: 10 * GB, download: 11 * GB });
  s.manual = { total: 500 };   // 手动 500 GB
  s.manual.used = 20;          // 手动已用 20 GB
  ck(H(s).cat === 'ok', '手动设了更大流量 → 不算耗尽', JSON.stringify(H(s)));
  ck(!m.healthBadge(s), '列表也不显示 🚫（与体检一致）', JSON.stringify(m.healthBadge(s)));
}

console.log('\n[5] 列表状态灯与体检一致');
{
  ck(m.healthBadge(bad({ status: 404, streak: 3 }))?.e === '⛔', '确认失效 → ⛔');
  ck(m.healthBadge(bad({ status: 404, streak: 1 }))?.e === '❌', '单次 404 → ❌');
  ck(m.healthBadge(bad({ status: 403, streak: 10, okDays: 8 }))?.e === '⛔', '长期 403 → ⛔');
  ck(m.healthBadge(bad({ status: 429, streak: 5 }))?.e === '⚠️', '429 → ⚠️');
  ck(m.healthBadge(okSub({ total: 10 * GB, download: 11 * GB }))?.e === '🚫', '耗尽 → 🚫');
  ck(m.healthBadge(okSub()) === null, '正常 → 交给流量/到期灯');
}

console.log('\n[6] 刷新失败时保留错误类型（判定依赖它）');
{
  const merged = m.mergeFlowMetadata({ ok: true, nodes: 5, lastOkAt: now - DAY },
    { ok: false, err: '域名解析失败(ENOTFOUND)', errKind: 'dns', errCode: 'ENOTFOUND', status: undefined });
  ck(merged.errKind === 'dns' && merged.errCode === 'ENOTFOUND', '保留 errKind / errCode', JSON.stringify(merged));
  ck(merged.nodes === 5 && merged.lastOkAt === now - DAY, '保留上次成功的节点数和时间');
  const back = m.mergeFlowMetadata(merged, { ok: true, nodes: 6, status: 200 });
  ck(!back.errKind && !back.errCode && !back.err, '恢复成功后清掉错误字段', JSON.stringify(back));
}

console.log(`\n=== health rules: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
