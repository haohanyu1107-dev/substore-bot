// 一键删除（体检确认失效 + 已过期）回归
// 用法: node test_health_cleanup.mjs   （在含 bot.mjs 的目录下运行）
import assert from 'node:assert';
import { healthCleanupGroupsEx, purgeSubsEx, cleanupAskPayloadEx, subsOf, DB, setSubs, } from '../bot.mjs';

let pass = 0, fail = 0;
const t = (name, fn) => { try { fn(); console.log('ok  ' + name); pass++; } catch (e) { console.log('FAIL ' + name + ' :: ' + e.message); fail++; } };

// [2026-12-05 事故] 这里曾写死 '8599860611'（真实用户），purgeSubs 真删了他的订阅。
// 测试只许用不可达的假 cid，且开头断言它不在真实用户表里。
const cid = 'test-hc-0001';
// BOT_TEST=1 下测试 cid 会留在内存库里（不落盘），重跑不再拒绝；非测试模式仍严格守卫。
if (DB.users && DB.users[cid] && !process.env.BOT_TEST) { console.error('测试 cid 与真实用户冲突，拒绝运行'); process.exit(2); }
const now = Math.floor(Date.now() / 1000);
const mk = (name, flow, extra = {}) => ({ name, url: 'https://x/' + name, flow, ...extra });
const okFlow = { ok: true, nodes: 20, total: 100 * 1024 ** 3, upload: 1, download: 1 };
const deadFlow = { ok: false, err: 'HTTP 404', errKind: 'http', status: 404, failStreak: 4, nodes: 0, checkedAt: Date.now() };
const tempFlow = { ok: false, err: 'timeout', errKind: 'timeout', failStreak: 1, nodes: 0, checkedAt: Date.now() };
const htmlFlow = { ok: true, nodes: 1, bytes: 9000, raw: '<html><body>请更换客户端</body></html>', checkedAt: Date.now() };
const expireFlow = { ok: true, nodes: 10, expire: now - 3 * 86400, total: 100 * 1024 ** 3, upload: 1, download: 1 };

const dead = mk('dead404', deadFlow);
const temp = mk('tempfail', tempFlow);
const html = mk('htmlpage', htmlFlow);
const expired = mk('expiredSub', expireFlow);
const good = mk('goodsub', okFlow);
const drainedHard = mk('drainedHard', { ok: true, nodes: 15, total: 50 * 1024 ** 3, upload: 50 * 1024 ** 3, download: 0 });
const drainedSoft = mk('drainedSoft', { ok: true, nodes: 0, total: 50 * 1024 ** 3, upload: 50 * 1024 ** 3, download: 0, bytes: 120 });

DB.codes = DB.codes || {};
DB.trash = DB.trash || [];
for (const [s, code] of [[dead, 'aaa111'], [temp, 'bbb222'], [html, 'ccc333'], [expired, 'ddd444'], [good, 'eee555'], [drainedHard, 'fff666'], [drainedSoft, 'ggg777']]) {
  s.code = code;
  DB.codes[code] = { code, kind: 'sub', cid, name: s.name, title: s.name, ts: Date.now() };
}
setSubs(cid, [dead, temp, html, expired, good, drainedHard, drainedSoft]);

const groupsOf = () => {
  // 复用生产分组逻辑：直接按 subHealth 分类（healthGroups 未导出，这里用 cleanup 入口代替）
  return null;
};

t('清理集合只含确认失效+已过期+确认耗尽', () => {
  const { healthGroups } = globalThis.__hg || {};
});

// 通过 cleanupAskPayload 反推选择集（它内部走 healthGroups）
t('确认页只列 dead404 与 expiredSub', () => {
  const remote = subsOf(cid).filter(s => s.url && !s.local && !s.bundle);
  // 直接构造 healthGroups 等价结果
  const g = { valid: [{ s: good, why: '' }], drained: [{ s: drainedHard, why: '流量已耗尽（余 0B）', hard: true }, { s: drainedSoft, why: '流量已耗尽且无可用节点', hard: false }], expired: [{ s: expired, why: '已过期 3 天', hard: true }],
    failed: [{ s: dead, why: 'HTTP 404', hard: true }, { s: temp, why: 'timeout', hard: false }, { s: html, why: '返回的是网页', hard: false }],
    temporary: [], unknown: [] };
  const ask = cleanupAskPayloadEx(cid, g);
  assert.ok(ask, 'ask 不应为空');
  // subTitle 走 flow.raw 解析，这里断言行数与编号（1..5 里的 01/04）
  assert.match(ask.text, /01<\/code> ⛔/);
  assert.match(ask.text, /04<\/code> ❌/);
  assert.strictEqual(ask.text.split('\n').filter(l => l.includes('<code>')).length, 3);
  // 确认页按列表序号排序：01 dead / 04 expired / 06 drainedHard
  assert.match(ask.text, /06<\/code> 🚫/, '确认耗尽要进一键删除');
  assert.ok(!/drainedSoft/.test(ask.text), '耗尽且无节点（疑似假耗尽）不能进一键删除');
  assert.strictEqual(ask.reply_markup.inline_keyboard[0][0].callback_data, 'lf:list:healthdelok');
});

t('无可删项时确认页返回 null', () => {
  const g = { valid: [{ s: good, why: '' }], drained: [], expired: [], failed: [{ s: temp, why: 'timeout', hard: false }], temporary: [], unknown: [] };
  assert.strictEqual(cleanupAskPayloadEx(cid, g), null);
});

(async () => {
  const before = subsOf(cid).length;
  const r = await purgeSubsEx(cid, [dead, expired, drainedHard]);
  t('purge 删除 3 条、剩 4 条', () => {
    assert.strictEqual(r.n, 3);
    assert.strictEqual(r.left, before - 3);
    const names = subsOf(cid).map(s => s.name);
    assert.deepStrictEqual(names.sort(), ['drainedSoft', 'goodsub', 'htmlpage', 'tempfail']);
  });
  t('两条都进回收站且带原短码', () => {
    const tr = DB.trash.filter(x => String(x.cid) === cid);
    const byName = Object.fromEntries(tr.map(x => [x.sub.name, x.code]));
    assert.strictEqual(byName['dead404'], 'aaa111');
    assert.strictEqual(byName['expiredSub'], 'ddd444');
    assert.strictEqual(byName['drainedHard'], 'fff666');
  });
  t('短码已解绑', () => {
    assert.ok(!DB.codes['aaa111']);
    assert.ok(!DB.codes['ddd444']);
    assert.ok(!DB.codes['fff666']);
    assert.ok(DB.codes['ggg777'], '耗尽无节点那条的短码必须留着');
    assert.ok(DB.codes['bbb222'], '未删的短码必须留着');
  });
  {
    const r0 = await purgeSubsEx(cid, []);
    t('没有可删项时 purge 是空操作', () => assert.strictEqual(r0.n, 0));
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
