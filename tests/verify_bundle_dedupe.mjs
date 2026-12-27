// 自建合集（单节点合集）去重机制回归测试
// 覆盖：入库去重 / 换名判重 / 大小写归一 / 占位过滤 / 小订阅整合 / 三类输出层去重
// 方式：复制 ../bot.mjs（生产副本）→ 追加内部函数导出 → 隔离 DB 运行
// 注意：addSingleNodes 等内部函数未在 bot.mjs 正式导出，这里对副本追加导出，不改动源文件。
//
// ⚠️ 安全纪律（2026-10-01 事故教训）：addSingleNodes 会调 bundleSync 写 Sub-Store。
//   这里用 mock Sub-Store（127.0.0.1:18990）拦截写操作，绝不碰生产 8789。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ── mock Sub-Store：拦截 18990（写操作不会落到生产）──
const origFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.includes(':18990')) {
    return {
      ok: true, status: 200,
      json: async () => ({ status: 'success', data: [] }),
      text: async () => 'proxies:\n  - {name: mock, type: ss, server: mock.example.com, port: 1}',
    };
  }
  return origFetch(url, init);
};

const here = path.dirname(fileURLToPath(import.meta.url));
const srcBot = path.join(here, '..', 'bot.mjs');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-dedupe-'));
const tmpBot = path.join(tmpDir, 'bot.mjs');
const tmpDb = path.join(tmpDir, 'db.json');
for (const dep of ['qr.mjs', 'compat_node.mjs', 'mini-api.mjs', 'ai_probe.mjs']) {
  fs.copyFileSync(path.join(here, '..', dep), path.join(tmpDir, dep));
}
process.on('exit', () => fs.rmSync(tmpDir, {recursive:true, force:true}));

fs.writeFileSync(tmpBot, fs.readFileSync(srcBot, 'utf8') + '\nexport { addSingleNodes, dedupeAggregateJson, dedupeAggregateUris, uriKey };\n'); // 一次写出，避免 tmpfs 上 copy/append 的 EACCES
fs.writeFileSync(tmpDb, JSON.stringify({ users: {}, shorts: {}, codes: {}, index: {} }));

process.env.BOT_TEST = '1';
process.env.DB_FILE = tmpDb;
process.env.BOT_TOKEN = 'TEST-NO-SEND';
process.env.SUBSTORE_URL = 'http://127.0.0.1:18990';   // ← mock，不碰生产 8789

const bot = await import(tmpBot);

let pass = 0, fail = 0;
const t = (name, cond, extra) => {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra !== undefined ? ':: ' + String(extra).slice(0, 200) : ''); }
};

const cid = '9999999999';
const mkUri = (n) => `vless://e0c2f334-30e4-4413-ac9b-071a85db3ad5@us${n}.example.com:443?encryption=none&security=reality&sni=x.example.com&fp=chrome&type=tcp#node-${n}`;

// ── [1] 合集添加：同 URI 重复（同备注名）──
console.log('\n[1] 重复粘贴同一链接');
{
  const u1 = mkUri(1);
  const r1 = await bot.addSingleNodes(cid, [u1, u1]);
  const b = bot.bundleOf(cid);
  t('1a 首次添加 2 条相同 → 只进 1 个', b.nodes.length === 1, JSON.stringify(b.nodes));
  t('1b 重复提示出现在回复文本（跳过 1 个）', /跳过 1 个重复/.test(r1.text), r1.text.slice(0, 150));
}

// ── [2] 同节点换备注名（#fragment 不同）也判重 ──
console.log('\n[2] 同节点换名字粘贴');
{
  const u1 = mkUri(1);
  const u1renamed = u1.replace(/#node-1$/, '#完全不同的名字');
  const r2 = await bot.addSingleNodes(cid, [u1renamed]);
  const b = bot.bundleOf(cid);
  t('2a 改备注名仍判重 → 节点数不变', b.nodes.length === 1, JSON.stringify(b.nodes));
  t('2b dup 上报', r2.dup === 1);

  // 大小写差异
  await bot.addSingleNodes(cid, [mkUri(2)]);
  const u2upper = mkUri(2).toUpperCase().replace('VLESS://', 'vless://').replace('US2.EXAMPLE.COM', 'us2.example.com');
  const r2b = await bot.addSingleNodes(cid, [u2upper]);
  const b2 = bot.bundleOf(cid);
  t('2c 大小写差异判重（uriKey 小写归一）', b2.nodes.length === 2, JSON.stringify(b2.nodes.length));
}

// ── [3] 真正不同的节点正常加入 ──
console.log('\n[3] 新节点正常加入');
{
  const r3 = await bot.addSingleNodes(cid, [mkUri(3), mkUri(4), mkUri(5)]);
  const b = bot.bundleOf(cid);
  t('3a 3 个新节点全入', b.nodes.length === 5, b.nodes.length);
  t('3b added=3', r3.added === 3, JSON.stringify({ added: r3.added }));
}

// ── [4] 占位/无效节点过滤 ──
console.log('\n[4] 占位节点过滤');
{
  const fake1 = 'ss://YWVzLTI1Ni1nY206dGVzdA==@127.0.0.1:8388#下载次数已用尽';
  const fake2 = 'vless://e0c2f334-30e4-4413-ac9b-071a85db3ad5@0.0.0.0:443?encryption=none#placeholder';
  const fake3 = mkUri(9).replace('node-9', '请续费后使用');
  const r4 = await bot.addSingleNodes(cid, [fake1, fake2, fake3]);
  t('4a 3 个占位节点全过滤（fake=3）', r4.fake === 3, JSON.stringify({ fake: r4.fake, added: r4.added }));
  const b = bot.bundleOf(cid);
  t('4b 合集节点数不变', b.nodes.length === 5, b.nodes.length);
}

// ── [5] consolidateSmall：小订阅合并进合集 ──
console.log('\n[5] 小订阅整合（consolidateSmall）');
{
  const subs = bot.subsOf(cid);
  subs.push({ name: 'tg-sync-small-sub', url: '', title: '小订阅A', local: true,
    nodes: [mkUri(3), mkUri(10)], flow: { ok: true, nodes: 2 }, ts: Date.now() });
  bot.setSubs(cid, subs);
  const res = await bot.consolidateSmall(cid);
  const b = bot.bundleOf(cid);
  t('5a 小订阅合并后：合集 +1（node-10），重复的 node-3 被去重', b.nodes.length === 6, b.nodes.length);
  t('5b 合并结果 added=1', res.added === 1, JSON.stringify({ added: res.added, merged: res.merged }));
  const after = bot.subsOf(cid);
  t('5c 小订阅已从列表移除', !after.some(s => s.title === '小订阅A'));
}

// ── [6] dedupeClashProxies：Clash 格式最终输出层 ──
console.log('\n[6] Clash 输出层去重');
{
  const clash = [
    'proxies:',
    '  - {name: "US-1", type: vless, server: us1.example.com, port: 443, uuid: aaaa-bbbb, network: tcp, tls: true, servername: x.example.com}',
    '  - {name: "US-1-再次出现", type: vless, server: us1.example.com, port: 443, uuid: aaaa-bbbb, network: tcp, tls: true, servername: x.example.com}',
    '  - {name: "占位", type: ss, server: 127.0.0.1, port: 8388, cipher: aes-256-gcm, password: test}',
    '  - {name: "SG-1", type: vless, server: sg1.example.com, port: 443, uuid: cccc-dddd, network: tcp, tls: true, servername: y.example.com}',
    'proxy-groups:',
    '  - name: test',
    '    type: select',
    '    proxies: [US-1]',
  ].join('\n');
  const r6 = bot.dedupeClashProxies(clash);
  t('6a 重复节点被删（removed=2：1重复+1占位）', r6.removed === 2, JSON.stringify({ removed: r6.removed }));
  const body = r6.body;
  t('6b 保留 US-1 和 SG-1', body.includes('US-1') && body.includes('SG-1') && !body.includes('再次出现'), body.slice(0, 120));
}

// ── [7] dedupeAggregateJson：sing-box 输出层 ──
console.log('\n[7] sing-box JSON 输出层去重');
{
  const j = JSON.stringify({
    outbounds: [
      { type: 'vless', tag: 'US-1', server: 'us1.example.com', server_port: 443, uuid: 'aaaa' },
      { type: 'vless', tag: 'US-1-dup', server: 'us1.example.com', server_port: 443, uuid: 'aaaa' },
      { type: 'ss', tag: 'fake', server: '127.0.0.1', server_port: 8388, method: 'aes-256-gcm', password: 'x' },
      { type: 'vless', tag: 'SG-1', server: 'sg1.example.com', server_port: 443, uuid: 'cccc' },
      { type: 'selector', tag: 'proxy', outbounds: ['US-1', 'US-1-dup', 'SG-1', 'fake', 'direct'] },
    ],
  });
  const r7 = bot.dedupeAggregateJson(j);
  const out = JSON.parse(r7.body);
  const tags = out.outbounds.map(o => o.tag);
  t('7a 重复 + 占位被删（removed=2）', r7.removed === 2, JSON.stringify({ removed: r7.removed, tags }));
  t('7b tag 保留 US-1/SG-1', tags.includes('US-1') && tags.includes('SG-1'), JSON.stringify(tags));
  const proxy = out.outbounds.find(o => o.tag === 'proxy');
  t('7c selector 悬空引用被清理', proxy && !proxy.outbounds.includes('US-1-dup') && !proxy.outbounds.includes('fake'), JSON.stringify(proxy && proxy.outbounds));
}

// ── [8] dedupeAggregateUris：纯 URI 列表（base64 与明文）──
console.log('\n[8] URI 列表输出层去重');
{
  const uris = [mkUri(1), mkUri(1).replace(/#.*/, '#renamed'), mkUri(2), 'ss://YWVzLTI1Ni1nY206dGVzdA==@127.0.0.1:1#下载次数已用尽'];
  const plain = uris.join('\n');
  const r8 = bot.dedupeAggregateUris(plain);
  const lines = r8.body.split('\n').filter(Boolean);
  t('8a 明文：4 条 → 2 条（1 重复 + 1 占位删除）', lines.length === 2 && r8.removed === 2, JSON.stringify({ n: lines.length, removed: r8.removed }));

  const b64 = Buffer.from(plain).toString('base64');
  const r8b = bot.dedupeAggregateUris(b64);
  const dec = Buffer.from(r8b.body, 'base64').toString();
  t('8b base64：仍以 base64 返回且去重', /^[A-Za-z0-9+/=\s]+$/.test(r8b.body) && dec.split('\n').filter(Boolean).length === 2, dec);
}

// ── [9] 语义指纹边界：参数顺序差异（proxyIdentity 7 元组）──
console.log('\n[9] 语义指纹（聚合输出层兜底）');
{
  const j = JSON.stringify({ outbounds: [
    { type: 'vless', tag: 'A', server: 'h1.example.com', server_port: 443, uuid: 'uuid-1', network: 'tcp', tls: { server_name: 'x.com' } },
    { type: 'vless', tag: 'B', server: 'h1.example.com', server_port: 443, uuid: 'uuid-1', network: 'tcp', tls: { server_name: 'x.com' } },
  ]});
  const r = bot.dedupeAggregateJson(j);
  t('9a 参数顺序/命名差异 → 语义指纹兜底去重', r.removed === 1, JSON.stringify({ removed: r.removed }));
}

// cleanup
try { fs.unlinkSync(tmpBot); } catch {}
try { fs.unlinkSync(tmpDb); } catch {}
try { fs.unlinkSync(tmpDb + '.tmp'); } catch {}

console.log(`\n=== bundle dedupe: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
