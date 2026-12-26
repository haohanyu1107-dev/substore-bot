// 自建合集「本地 Clash 构建」回归测试（2026-12-26）
// 事故：合集面板 109 个节点，延迟测试只测到 108 个。
//   根因：Sub-Store 的 ClashMeta producer 把「anytls + reality(pbk/sid)」节点整条丢掉
//   （/download/<name>/ClashMeta 只有 108 个 proxies；/d/<code>/ClashMeta 走 rawNodeFallback
//   也是 108；speedTestEntry 取 dlLink 同样 108；cnEnqueue 又沿用上一轮 108 条的快照）。
// 修复：
//   A. 新增 localBundleClash(entry)：合集直接从 sub.nodes 本地生成 Clash YAML（含 reality-opts）；
//   B. rawNodeFallback / speedTestEntry / cnFetchProxyEntries 对合集本地优先，不再穿过 Sub-Store；
//   C. cnEnqueue 对合集强制丢弃旧快照 c，用当前正文重建节点列表。
// 安全纪律：合集名带 zzz-test 前缀；SUBSTORE_URL 指向 mock（18990），不碰生产 8789。
process.env.BOT_TEST = '1';
process.env.BOT_TOKEN = 'TEST-FAKE-TOKEN';
process.env.ALLOWED_IDS = '8599860611';
process.env.SUBSTORE_URL = 'http://127.0.0.1:18990';
process.env.PUBLIC_BASE = 'https://sub4.haohannb.cc.cd';
process.env.SHORT_BASE = 'https://haohannb.cc.cd';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DBF = path.join(os.tmpdir(), 'bundle-localclash-test-db.json');
process.env.DB_FILE = DBF;
const RAWD = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-localclash-raw-'));
process.env.RAW_DIR = RAWD;

// 假 ctl：把 cnEnqueue 写出的 job 文件抄到 CN_TEST_DUMP，并回一个队列 id
const DUMP = path.join(os.tmpdir(), 'bundle-localclash-job-dump.json');
const FAKE_CTL = path.join(os.tmpdir(), 'bundle-localclash-fake-ctl.cjs');
fs.writeFileSync(FAKE_CTL, [
  "const fs = require('fs');",
  "const a = process.argv.slice(2);",
  "if (a[0] === 'enqueue') {",
  "  const f = a[a.indexOf('--job-file') + 1];",
  "  const job = JSON.parse(fs.readFileSync(f, 'utf8'));",
  "  fs.writeFileSync(process.env.CN_TEST_DUMP, JSON.stringify(job));",
  "  console.log(JSON.stringify({ id: 'fakejob1', nodes: job.proxies.length }));",
  "}",
].join('\n'));
process.env.CN_TEST_DUMP = DUMP;
process.env.CN_CTL = `node ${FAKE_CTL}`;

// ── mock Sub-Store / Telegram：记录任何 HTTP 请求，防落生产 ──
const fetched = [];
const origFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  fetched.push(u);
  if (u.includes(':18990')) {
    return { ok: true, status: 200, json: async () => ({ status: 'success', data: [] }), text: async () => 'proxies: []' };
  }
  if (u.includes('api.telegram.org')) {
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) };
  }
  return origFetch(url, init);
};

// ── 真实节点样本（取自线上合集 8wrfpn）──
const GOOD_VLESS = 'vless://e0c2f334-30e4-4413-ac9b-071a85db3ad5@us1.example.com:443?encryption=none&security=tls&type=tcp#node-good-vless';
const ANYTLS_REALITY = 'anytls://ZGVmYXVsdHBhc3N3b3JkMTIz@47.181.26.122:20004/?sni=addons.mozilla.org&fp=chrome&insecure=1&pbk=vg1lHfQtIEvhh7xqAotkfGp_AQU0lYGNpooc40YoFQY&sid=afcd9c9cf3ade446#anytls-nat5';
const GOOD_TROJAN = 'trojan://9f3c2b7a1d4e6f8091a2b3c4d5e6f708@jp.trojan-test.net:443?sni=jp.trojan-test.net&type=tcp#node-trojan';
const NODES = [GOOD_VLESS, ANYTLS_REALITY, GOOD_TROJAN];

const cid = '8599860611';
const TEST_BUNDLE_NAME = `zzz-test-localclash-${Date.now()}`;
const CODE = 'bndlc1';
fs.writeFileSync(DBF, JSON.stringify({
  users: { [cid]: [
    { name: TEST_BUNDLE_NAME, url: '', title: '测试合集', code: CODE, bundle: true,
      nodes: NODES.slice(), flow: { ok: true, nodes: 3 }, ts: Date.now() },
    { name: 'zzz-test-plain-sub', url: 'https://example.invalid/sub', title: '普通订阅', code: 'plain1' },
  ] },
  shorts: {}, codes: {
    [CODE]: { code: CODE, kind: 'sub', cid, name: TEST_BUNDLE_NAME, title: '测试合集' },
    plain1: { code: 'plain1', kind: 'sub', cid, name: 'zzz-test-plain-sub', title: '普通订阅' },
  },
}));

const m = await import(new URL('../bot.mjs', import.meta.url).pathname);

let pass = 0, fail = 0;
const t = (name, cond, extra) => {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra !== undefined ? ':: ' + String(extra).slice(0, 300) : ''); }
};

const entry = { kind: 'sub', cid, name: TEST_BUNDLE_NAME, code: CODE, title: '测试合集', bundle: true };

// ── [1] localBundleClash：合集本地生成，anytls+reality 不丢 ──
console.log('\n[1] localBundleClash 本地构建');
{
  const y = m.localBundleClash(entry);
  t('1a 返回 Clash 正文（含 proxies:）', /^\s*proxies\s*:/m.test(y), y.slice(0, 120));
  const items = m.splitProxyEntries(m.extractProxiesSection(y));
  t('1b 代理条数=3（anytls 没丢）', items.length === 3, items.length);
  t('1c 含 anytls 节点 47.181.26.122:20004', y.includes('47.181.26.122') && /type:\s*"?anytls/.test(y), y.slice(0, 300));
  t('1d 保留 reality-opts（pbk/sid）', y.includes('reality-opts') && y.includes('vg1lHfQtIEvhh7xqAotkfGp_AQU0lYGNpooc40YoFQY') && y.includes('afcd9c9cf3ade446'), y.slice(0, 400));
  t('1e 非合集条目返回空串', m.localBundleClash({ kind: 'sub', cid, name: 'zzz-test-plain-sub', code: 'plain1' }) === '');
  t('1f 未知 code 返回空串', m.localBundleClash({ kind: 'sub', cid, name: 'no-such', code: 'nope' }) === '');
}

// ── [2] rawNodeFallback / buildFromSourceNodes：不穿过 Sub-Store ──
console.log('\n[2] rawNodeFallback / buildFromSourceNodes 本地优先');
{
  fetched.length = 0;
  const rf = await m.rawNodeFallback(entry);
  t('2a rawNodeFallback 节点数=3', rf && rf.nodes && rf.nodes.length === 3, rf && rf.nodes && rf.nodes.length);
  t('2b uris 含 anytls:// 原文（带 pbk）', rf.uris.some(u => u.startsWith('anytls://') && u.includes('pbk=vg1lHfQt')), (rf.uris || []).map(u => u.slice(0, 30)));
  t('2b2 nodes 含 anytls 节点（server/port 正确）', rf.nodes.some(n => n && n.server === '47.181.26.122' && String(n.port) === '20004' && n.type === 'anytls'), (rf.nodes || []).map(n => n && n.type));
  t('2c 未请求 Sub-Store 下载口', !fetched.some(u => /:18990\/download\//.test(u)), fetched);

  fetched.length = 0;
  const bs = await m.buildFromSourceNodes(entry, 'ClashMeta');
  t('2d buildFromSourceNodes count=3', bs && bs.count === 3, bs && bs.count);
  t('2e 正文含 anytls + reality-opts', !!bs && bs.body.includes('47.181.26.122') && bs.body.includes('reality-opts'), bs && bs.body.slice(0, 200));
  t('2f 未请求 Sub-Store 下载口', !fetched.some(u => /:18990\/download\//.test(u)), fetched);
}

// ── [3] cnFetchProxyEntries：本地取原文 ──
console.log('\n[3] cnFetchProxyEntries');
{
  fetched.length = 0;
  const arr = await m.cnFetchProxyEntries(entry);
  t('3a 条数=3', arr.length === 3, arr.length);
  t('3b 含 anytls 原文', arr.some(x => x.includes('47.181.26.122')), arr.map(x => x.slice(0, 40)));
  t('3c 未请求 Sub-Store 下载口', !fetched.some(u => /:18990\/download\//.test(u)), fetched);
}

// ── [4] cnSubmit：旧快照作废，按当前合集正文重建 3 条 ──
console.log('\n[4] cnSubmit 不沿用旧快照');
{
  try { fs.unlinkSync(DUMP); } catch {}
  m.speedCache.set(CODE, {
    ok: [{ orig: 'STALE-OLD-NODE-1', d: 12 }],
    dead: [{ orig: 'STALE-OLD-NODE-2', d: null }],
  });
  const msg = await m.cnSubmit(cid, entry, 999);
  const dump = fs.existsSync(DUMP) ? JSON.parse(fs.readFileSync(DUMP, 'utf8')) : null;
  t('4a 入队成功（拿到队列 id）', !!dump && m.DB.cnjobs?.['cn_' + CODE]?.id === 'fakejob1', msg && (msg.text || '').slice(0, 120));
  t('4b 快照=3 条（不是旧的 2 条）', !!dump && dump.proxies.length === 3, dump && dump.proxies.length);
  t('4c 快照含 anytls 当前节点', !!dump && dump.proxies.some(p => p.includes('47.181.26.122')), dump && dump.proxies.map(p => p.slice(0, 30)));
  t('4d 旧快照节点未混入', !!dump && !dump.proxies.some(p => p.includes('STALE-OLD')), dump && dump.proxies.map(p => p.slice(0, 30)));
  t('4e DB.cnjobs.nodes_count=3', m.DB.cnjobs?.['cn_' + CODE]?.nodes_count === 3, m.DB.cnjobs?.['cn_' + CODE]?.nodes_count);
}

// ── [5] 面板与可测数一致 ──
console.log('\n[5] 面板计数一致');
{
  const panel = m.bundlePanelText(cid);
  t('5a 面板 3 个节点且无坏链接告警', panel.text.includes('🔢 <b>3</b> 个节点') && !panel.text.includes('坏链接'), panel.text.split('\n').slice(0, 5).join(' | '));
}

console.log(`\n${pass} 通过, ${fail} 失败`);
process.exit(fail ? 1 : 0);
