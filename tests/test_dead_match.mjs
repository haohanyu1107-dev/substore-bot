// 合集「删除不可用」匹配回归（2026-10-29）
// 场景：测速结果持久化只留 server:port（persistSpeedResult），bot 重启后
// speedResultOf 恢复的 dead 项没有 orig → 旧实现按原文精确比较，稳定删 0 条，
// 用户看到「没有匹配到可删除的节点（合集内容可能已更新，请重新测速）」。
//
// ⚠️ 安全纪律同 test_bundle_buttons.mjs：SUBSTORE_URL 指向本地 mock，绝不落生产 8789。
process.env.BOT_TEST = '1';
process.env.DB_FILE = '/tmp/dead-match-test-db.json';
process.env.BOT_TOKEN = 'TEST-FAKE-TOKEN';
process.env.ALLOWED_IDS = '8599860611';
process.env.SUBSTORE_URL = 'http://127.0.0.1:18991';
process.env.PUBLIC_BASE = 'https://sub4.haohannb.cc.cd';
process.env.SHORT_BASE = 'https://haohannb.cc.cd';
import fs from 'node:fs';

const origFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.includes(':18991')) {
    return { ok: true, status: 200, json: async () => ({ status: 'success', data: [] }), text: async () => 'proxies: []' };
  }
  if (u.includes('api.telegram.org')) {
    return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) };
  }
  return origFetch(url, init);
};

const cid = '8599860611';
const NAME = `zzz-test-deadmatch-${Date.now()}`;
const nodes = [
  'vless://e0c2f334-30e4-4413-ac9b-071a85db3ad5@dead1.example.com:443?encryption=none&security=tls&type=tcp#dead-1',
  'vless://e0c2f334-30e4-4413-ac9b-071a85db3ad5@alive1.example.com:443?encryption=none&security=tls&type=tcp#alive-1',
  'ss://YWVzLTI1Ni1nY206cGFzcw==@dead2.example.com:8388#dead-2',
];
fs.writeFileSync('/tmp/dead-match-test-db.json', JSON.stringify({
  users: { [cid]: [
    { name: NAME, url: '', title: '测试合集', code: 'dm01', bundle: true, nodes, flow: { ok: true, nodes: 3 }, ts: Date.now() },
  ] },
  shorts: {},
  codes: { dm01: { code: 'dm01', kind: 'sub', cid, name: NAME, title: '测试合集' } },
  // 关键：模拟 bot 重启后从 DB 恢复的测速结果 —— 没有 orig，只有 s/p/d/n
  speed: {
    dm01: {
      ts: Date.now(), total: 3, count: 3, dropped: 0, truncated: 0, elapsed: 5,
      nodes: [
        { s: 'dead1.example.com', p: 443, d: null, n: 'dead-1' },
        { s: 'alive1.example.com', p: 443, d: 120, n: 'alive-1' },
        { s: 'dead2.example.com', p: 8388, d: null, n: 'dead-2' },
      ],
    },
  },
}));

const m = await import(new URL('../src/bot.mjs', import.meta.url).pathname);

let pass = 0, fail = 0;
const t = (name, cond, extra) => {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra !== undefined ? ':: ' + String(extra).slice(0, 300) : ''); }
};

const entry = m.resolveCode('dm01');

console.log('[1] 重启后无 orig，合集删除应按 server:port 命中');
const res = await m.deleteDeadNodes(cid, entry);
t('1a 不是「没有匹配到」', !/没有匹配到可删除/.test(res.text || ''), res.text);
t('1b 报告删除 2 个', /已删除 2 个/.test(res.text || ''), res.text);
const after = m.bundleOf(cid);
t('1c 合集剩 1 个', after && after.nodes.length === 1, after && after.nodes.length);
t('1d 存活节点保留', after && /alive1\.example\.com/.test(after.nodes[0]), after && after.nodes[0]);
t('1e ts 已刷新', after && after.ts > 0);

console.log('[2] 原文 orig 存在时按原文精确删除（同 server:port 改名不误伤）');
const NAME2 = `zzz-test-deadmatch2-${Date.now()}`;
m.setSubs(cid, [...m.subsOf(cid), {
  name: NAME2, url: '', title: '测试合集2', code: 'dm02', bundle: true,
  nodes: [
    'vless://aaaaaaaa-0000-0000-0000-000000000000@dup.example.com:443?encryption=none&security=tls&type=tcp#dup-a',
    'vless://bbbbbbbb-0000-0000-0000-000000000000@dup.example.com:443?encryption=none&security=tls&type=tcp#dup-b',
  ],
  flow: { ok: true, nodes: 2 }, ts: Date.now(),
}]);
m.DB.codes.dm02 = { code: 'dm02', kind: 'sub', cid, name: NAME2, title: '测试合集2' };
m.DB.speed.dm02 = {
  ts: Date.now(), total: 2, count: 2, dropped: 0, truncated: 0, elapsed: 3,
  nodes: [
    { s: 'dup.example.com', p: 443, d: null, n: 'dup-a' },
    { s: 'dup.example.com', p: 443, d: 88, n: 'dup-b' },
  ],
};
// 内存 cache 里塞入带 orig 的完整结果（模拟同一会话内测速完立刻删）
m.speedCache.set('dm02', {
  ts: Date.now(), total: 2, count: 2, dropped: 0, truncated: 0, elapsed: 3,
  ok: [{ server: 'dup.example.com', port: 443, delay: 88, rawname: 'dup-b',
         orig: 'vless://bbbbbbbb-0000-0000-0000-000000000000@dup.example.com:443?encryption=none&security=tls&type=tcp#dup-b' }],
  dead: [{ server: 'dup.example.com', port: 443, delay: null, rawname: 'dup-a',
           orig: 'vless://aaaaaaaa-0000-0000-0000-000000000000@dup.example.com:443?encryption=none&security=tls&type=tcp#dup-a' }],
});
const res2 = await m.deleteDeadNodes(cid, m.resolveCode('dm02'));
console.log('    ->', String(res2.text || '').split('\n')[0]);
t('2a 删除成功', /已删除 1 个/.test(res2.text || ''), res2.text);

console.log('[3] 全部不可用 → 合集清空并随之删除');
const NAME3 = `zzz-test-deadmatch3-${Date.now()}`;
m.setSubs(cid, [...m.subsOf(cid), {
  name: NAME3, url: '', title: '测试合集3', code: 'dm03', bundle: true,
  nodes: ['ss://YWVzLTI1Ni1nY206cGFzcw==@only.example.com:8388#only'],
  flow: { ok: true, nodes: 1 }, ts: Date.now(),
}]);
m.DB.codes.dm03 = { code: 'dm03', kind: 'sub', cid, name: NAME3, title: '测试合集3' };
m.DB.speed.dm03 = {
  ts: Date.now(), total: 1, count: 1, dropped: 0, truncated: 0, elapsed: 1,
  nodes: [{ s: 'only.example.com', p: 8388, d: null, n: 'only' }],
};
const res3 = await m.deleteDeadNodes(cid, m.resolveCode('dm03'));
t('3a 提示合集已空', /合集已空/.test(res3.text || ''), res3.text);
t('3b 合集已从列表移除', !m.subsOf(cid).some((s) => s.name === NAME3));

console.log('done');
console.log(`=== dead match: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
