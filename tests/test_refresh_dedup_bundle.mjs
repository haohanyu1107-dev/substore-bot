// 自建合集「🔄 更新」语义去重回归测试
// 覆盖：dedupeBundleNow 语义去重 / 保留首见 / 坏条目 raw 判重 / bupdate 集成
//
// ⚠️ 安全纪律（2026-10-01 事故教训）：
//   mock Sub-Store（18990）+ mock Telegram API；测试名 zzz- 前缀。
process.env.BOT_TEST = '1';
process.env.DB_FILE = '/tmp/rd-bundle-test-db.json';
process.env.BOT_TOKEN = 'TEST-FAKE-TOKEN';
process.env.ALLOWED_IDS = '8599860611';
process.env.SUBSTORE_URL = 'http://127.0.0.1:18990';
process.env.PUBLIC_BASE = 'https://sub4.haohannb.cc.cd';
process.env.SHORT_BASE = 'https://haohannb.cc.cd';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const origFetch = globalThis.fetch;
const SENT = [];
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.includes(':18990')) {
    return { ok: true, status: 200, json: async () => ({ status: 'success', data: [] }),
      text: async () => 'proxies:\n  - {name: mock, type: ss, server: mock.example.com, port: 1}' };
  }
  if (u.includes('api.telegram.org')) {
    let payload = {};
    try { payload = JSON.parse(init?.body || '{}'); } catch {}
    SENT.push({ method: u.split('/').pop(), payload });
    return { ok: true, json: async () => ({ ok: true, result: { message_id: 100 + SENT.length } }) };
  }
  return origFetch(url, init);
};

const cid = '8599860611';
const U1 = 'vless://e0c2f334-30e4-4413-ac9b-071a85db3ad5@us1.example.com:443?encryption=none&security=reality&sni=x.com&fp=chrome&pbk=KEY1&sid=AB12&type=tcp#名字A';
const U2 = U1.replace('#名字A', '#完全不同的名字');
const U3 = 'vless://e0c2f334-30e4-4413-ac9b-071a85db3ad5@us1.example.com:443?security=reality&sni=x.com&fp=chrome&pbk=KEY1&sid=AB12&type=tcp&encryption=none#乱序';
const U4 = 'vless://e0c2f334-30e4-4413-ac9b-071a85db3ad5@us2.example.com:443?type=tcp#另一个';
const TEST_NAME = `zzz-test-rd-bundle-${Date.now()}`;

fs.writeFileSync('/tmp/rd-bundle-test-db.json', JSON.stringify({
  users: { [cid]: [
    { name: TEST_NAME, url: '', title: '测试合集', code: 'rdb001', bundle: true,
      nodes: [U1, U2, U3, U4], flow: { ok: true, nodes: 4 }, ts: Date.now() },
  ] },
  shorts: {}, codes: {
    rdb001: { code: 'rdb001', kind: 'sub', cid, name: TEST_NAME, title: '测试合集' },
  },
  trash: [],
}));

// 复制 bot.mjs → 临时文件追加导出（内部函数未正式导出）
const here = path.dirname(fileURLToPath(import.meta.url));
const tmpBot = path.join(os.tmpdir(), `bot-rd-bundle-${process.pid}.mjs`);
fs.writeFileSync(tmpBot, fs.readFileSync(path.join(here, '..', 'bot.mjs'))); // copy→write：tmpfs 上 copy 出来的文件再 append 会 EACCES

/// 2026-11-08：复制 bot.mjs 的相对 import 依赖，否则 ERR_MODULE_NOT_FOUND
const BOT_DEPS = ['mini-api.mjs', 'qr.mjs', 'compat_node.mjs', 'ai_probe.mjs'];
for (const dep of BOT_DEPS) {
  const depSrc = path.join(here, '..', dep);
  const dst = path.join(os.tmpdir(), dep);
  try { if (fs.existsSync(dst)) fs.unlinkSync(dst); } catch {}
  fs.writeFileSync(dst, fs.readFileSync(depSrc));
}
fs.appendFileSync(tmpBot, '\nexport { dedupeBundleNow };\n');
const m = await import(tmpBot);

let pass = 0, fail = 0;
const t = (name, cond, extra) => {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra !== undefined ? ':: ' + String(extra).slice(0, 220) : ''); }
};

// ── [1] 核心语义去重 ──
console.log('\n[1] dedupeBundleNow 语义去重');
{
  const b = m.bundleOf(cid);
  const before = b.nodes.length;
  const removed = m.dedupeBundleNow(cid, b);
  t('1a 4 条（3 个同节点变体）→ 移除 2', removed === 2, { removed, before, after: b.nodes.length });
  t('1b 剩 2 条', b.nodes.length === 2, b.nodes.length);
  t('1c 保留首见（名字A）', b.nodes[0].endsWith('#名字A'), b.nodes[0].slice(-15));
  t('1d 不同节点保留', b.nodes[1].endsWith('#另一个'), b.nodes[1].slice(-15));

  // 幂等
  const removed2 = m.dedupeBundleNow(cid, b);
  t('1e 幂等：再跑 0 移除', removed2 === 0, removed2);
}

// ── [2] 坏条目 raw 判重 ──
console.log('\n[2] 无法解析条目');
{
  const fake = { nodes: ['not-a-valid-uri', 'not-a-valid-uri', 'another-bad-entry'], flow: { ok: true, nodes: 3 } };
  const removed = m.dedupeBundleNow(cid, fake);
  t('2a 相同坏条目判重', removed === 1, removed);
  t('2b 不同坏条目保留', fake.nodes.length === 2, fake.nodes.length);

  // 坏条目 vs 正常节点不互伤
  const mix = { nodes: ['bad-entry', U4], flow: { ok: true, nodes: 2 } };
  const r2 = m.dedupeBundleNow(cid, mix);
  t('2c 坏条目与正常节点不互伤', r2 === 0 && mix.nodes.length === 2, { r2, n: mix.nodes.length });
}

// ── [3] 边界 ──
console.log('\n[3] 边界');
{
  t('3a 空对象 → 0', m.dedupeBundleNow(cid, null) === 0);
  t('3b 空 nodes → 0', m.dedupeBundleNow(cid, { nodes: [] }) === 0);
  t('3c 单条 → 0', m.dedupeBundleNow(cid, { nodes: [U1] }) === 0);
}

// ── [4] bupdate 集成（mock 环境，走真实 handler）──
console.log('\n[4] bupdate 集成');
{
  // 恢复测试数据：塞回重复
  const b = m.bundleOf(cid);
  b.nodes = [U1, U2, U3, U4];
  b.flow = { ok: true, nodes: 4 };
  // (subsOf 未导出，直接操作 DB)

  SENT.length = 0;
  const q = { id: 'q1', data: 'lf:list:bupdate', message: { chat: { id: cid }, message_id: 1 } };
  await m.handleCallback(q);
  await new Promise(r => setTimeout(r, 120));

  const b2 = m.bundleOf(cid);
  t('4a 更新后去重生效（4→2）', b2.nodes.length === 2, b2.nodes.length);
  const editCall = SENT.filter(x => x.method === 'editMessageText').pop();
  const txt = editCall?.payload?.text || '';
  t('4b 报告含去重信息', /去重移除\s*2\s*条/.test(txt), txt.slice(0, 160));
}

// ── [5] 源码检查 ──
console.log('\n[5] 源码检查');
{
  const src = fs.readFileSync(path.join(here, '..', 'bot.mjs'), 'utf8');
  t('5a dedupeBundleNow 定义存在', /function dedupeBundleNow/.test(src));
  t('5b bupdate 调用先去重', /const removed = dedupeBundleNow\(cid, b\);/.test(src));
}

console.log(`\n=== refresh dedup bundle: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
