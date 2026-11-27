// E2E：真实环境验证 Node 合集「🔄 更新」去重（隔离库 + mock Sub-Store）
process.env.BOT_TEST = '1';
process.env.DB_FILE = '/tmp/e2e-rd-bundle-db.json';
process.env.BOT_TOKEN = 'TEST-NO-SEND';
process.env.ALLOWED_IDS = '8599860611';
process.env.SUBSTORE_URL = 'http://127.0.0.1:18990';
import fs from 'node:fs';

const origFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.includes(':18990')) {
    return { ok: true, status: 200, json: async () => ({ status: 'success', data: [] }), text: async () => '' };
  }
  if (u.includes('api.telegram.org')) {
    return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) };
  }
  return origFetch(url, init);
};

const cid = '8599860611';
// 3 个同节点变体 + 1 个不同节点
const U = 'vless://e0c2f334-30e4-4413-ac9b-071a85db3ad5@us1.example.com:443?encryption=none&security=reality&sni=x.com&fp=chrome&pbk=KEY1&sid=AB12&type=tcp';
const nodes = [
  U + '#名字A',
  U + '#换了个名字',
  U.replace('type=tcp', 'type=tcp&x=1') + '#参数稍不同',  // 注意：这个会解析出不同指纹吗？type=tcp 后的 x=1 是额外参数
  'vless://e0c2f334-30e4-4413-ac9b-071a85db3ad5@us2.example.com:443?type=tcp#另一个节点',
];
fs.writeFileSync('/tmp/e2e-rd-bundle-db.json', JSON.stringify({
  users: { [cid]: [
    { name: 'zzz-e2e-rd', url: '', title: 'E2E去重测试', code: 'erd001', bundle: true,
      nodes, flow: { ok: true, nodes: nodes.length }, ts: Date.now() },
  ] },
  shorts: {}, codes: { erd001: { code: 'erd001', kind: 'sub', cid, name: 'zzz-e2e-rd', title: 'E2E去重测试' } },
  trash: [],
}));

const m = await import('/opt/substore-bot/bot.mjs');

console.log('=== Step 1: 初始状态 ===');
const b0 = m.bundleOf(cid);
const beforeCount = b0.nodes.length;   // 记录数值（b0 是引用，后续会被就地修改）
console.log('  节点数:', beforeCount);
for (const n of b0.nodes) console.log('   -', n.slice(-20));

console.log();
console.log('=== Step 2: 模拟点「🔄 更新」 ===');
const q = { id: 'q1', data: 'lf:list:bupdate', message: { chat: { id: cid }, message_id: 1 } };
await m.handleCallback(q);
await new Promise(r => setTimeout(r, 150));

const b1 = m.bundleOf(cid);
console.log('  更新后节点数:', b1.nodes.length);
for (const n of b1.nodes) console.log('   -', n.slice(-20));

console.log();
console.log('=== 判定 ===');
// 预期：4 条（3 个同节点变体 + 1 个不同节点）→ 去重后 2 条
const expect = b1.nodes.length === 2 && beforeCount === 4;
console.log(expect ? `✅ 去重生效：${beforeCount} → ${b1.nodes.length}` : `❌ 未去重（${beforeCount} → ${b1.nodes.length}）`);
process.exit(expect ? 0 : 1);
