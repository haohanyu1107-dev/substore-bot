// E2E 验证：真实删除 → 回收站 → 恢复（隔离库 + mock Sub-Store）
process.env.BOT_TEST = '1';
process.env.DB_FILE = '/tmp/e2e-undo-db.json';
process.env.BOT_TOKEN = 'TEST-NO-SEND';
process.env.ALLOWED_IDS = '8599860611';
process.env.SUBSTORE_URL = 'http://127.0.0.1:18990';
import fs from 'node:fs';

// mock：防写生产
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
const SUB = {
  name: 'zzz-e2e-undo', url: 'https://example.com/e2e', title: 'E2E测试订阅', code: 'e2e001',
  flow: { ok: true, nodes: 3 },
};
fs.writeFileSync('/tmp/e2e-undo-db.json', JSON.stringify({
  users: { [cid]: [SUB] },
  shorts: {}, codes: { e2e001: { code: 'e2e001', kind: 'sub', cid, name: SUB.name, title: SUB.title } },
  trash: [],
}));

const m = await import('/opt/substore-bot/bot.mjs');

console.log('=== Step 1: 初始状态 ===');
console.log('  订阅数:', m.DB.users[cid].length, '| 回收站:', (m.DB.trash || []).length);

console.log();
console.log('=== Step 2: 模拟删除（点击「确认删除」）===');
const q = { id: 'q1', data: 'delok:e2e001', message: { chat: { id: cid }, message_id: 1 } };
await m.handleCallback(q);
await new Promise(r => setTimeout(r, 100));
console.log('  订阅数:', m.DB.users[cid].length, '| 回收站:', (m.DB.trash || []).length);
const trashItem = (m.DB.trash || [])[0];
console.log('  回收站快照:', trashItem ? `${trashItem.sub.name} (code=${trashItem.code})` : '空');

console.log();
console.log('=== Step 3: 模拟恢复（点击「↩️ 恢复」）===');
const q2 = { id: 'q2', data: `undo:do:${trashItem.id}`, message: { chat: { id: cid }, message_id: 1 } };
await m.handleCallback(q2);
await new Promise(r => setTimeout(r, 100));
console.log('  订阅数:', m.DB.users[cid].length, '| 回收站:', (m.DB.trash || []).length);
const restored = m.DB.users[cid].find(s => s.name === SUB.name);
console.log('  恢复的订阅:', restored ? `${restored.name} (code=${restored.code})` : '未找到');
console.log('  短码复用:', m.DB.codes['e2e001'] ? 'OK' : 'FAIL');

console.log();
console.log('=== 判定 ===');
const pass = m.DB.users[cid].length === 1 && (m.DB.trash || []).length === 0 && restored && restored.code === 'e2e001';
console.log(pass ? '✅ E2E 通过：删除→回收站→恢复 全链路 OK' : '❌ E2E 失败');
process.exit(pass ? 0 : 1);
