// 自建合集「坏链接/公告」修复回归测试（2026-12-26）
// 事故：合集面板显示 `🔢 109 个可测节点 · 合集共 111 条 · 2 条坏链接/公告无法转成代理`
//   ① 源站 vmess base64 里的 JSON 少一个右引号（"port":"443,"id":"…"）→ JSON.parse 抛错
//      被 catch 吞掉 → server 空 → 判坏链接；
//   ② 机场公告占位节点（"剩余流量：99944064.69 GB"）混进合集 → classifyNode=banner。
// 修复：
//   A. parseNodes 的 vmess 分支改走容错解析 parseVmessJson（补引号后照常出节点）；
//   B. 新增 sanitizeBundleNow，bupdate（🔄 更新）时清掉转不成代理的存量条目。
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

const DBF = path.join(os.tmpdir(), 'bundle-badnode-test-db.json');
process.env.DB_FILE = DBF;
// 独立 raw 目录：绝不落在 /tmp/raw（历史上 /tmp/raw 被符号链接到生产 raw，测试库 GC 会清空生产正文）。
const RAWD = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-badnode-raw-'));
process.env.RAW_DIR = RAWD;

// ── mock Sub-Store / Telegram：记录写操作，防止任何请求落到生产 ──
const ssWrites = [];
const origFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.includes(':18990')) {
    if (init && init.method && init.method !== 'GET') ssWrites.push({ url: u, method: init.method, body: String(init.body || '') });
    return {
      ok: true, status: 200,
      json: async () => ({ status: 'success', data: [] }),
      text: async () => 'proxies: []',
    };
  }
  if (u.includes('api.telegram.org')) {
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) };
  }
  return origFetch(url, init);
};

// ── 线上真实样本（已脱敏保留原结构）──
// #30：源站坏 vmess —— JSON 里 `"port":"443,"id"` 少一个右引号
const BAD_VMESS = 'vmess://eyJ2IjoiMiIsInBzIjoiQWxpS1VMLWFyZ28tdm1lc3MiLCJhZGQiOiJsYXRpbmEtYmFja2VkLWRlYWwtc3RhYmlsaXR5LnRyeWNsb3VkZmxhcmUuY29tIiwicG9ydCI6IjQ0MywiaWQiOiJhYjFmOTc0NS03OGZmLTQ3Y2QtOTg5Ni00ODMwNzlhMDVmMjkiLCJhaWQiOiIwIiwic2N5IjoiYXV0byIsIm5ldCI6IndzIiwidHlwZSI6Im5vbmUiLCJob3N0IjoibGF0aW5hLWJhY2tlZC1kZWFsLXN0YWJpbGl0eS50cnljbG91ZGZsYXJlLmNvbSIsInBhdGgiOiIvdm1lc3MtYXJnbyIsInRscyI6InRscyIsInNuaSI6ImxhdGluYS1iYWNrZWQtZGVhbC1zdGFiaWxpdHkudHJ5Y2xvdWRmbGFyZS5jb20iLCJhbHBuIjoiIiwiZnAiOiJmaXJlZm94In0=';
// #63：机场公告占位 —— "剩余流量：99944064.69 GB"（能解析出 server，但不是真节点）
const PLACEHOLDER_VMESS = 'vmess://eyJ2IjoiMiIsInBzIjoi5Ymp5L2Z5rWB6YeP77yaOTk5NDQwNjQuNjkgR0IiLCJhZGQiOiJkZi42NjhmeC5jb20iLCJwb3J0IjoiMTc1ODMiLCJpZCI6IjU1ZjNlZGJiLWY5NDgtNGZhOC04YmQwLTZmYzQ0Yjc1OTI0OCIsImFpZCI6IjAiLCJzY3kiOiJhdXRvIiwibmV0IjoidGNwIiwidHlwZSI6IiIsInRscyI6IiJ9';
const GOOD_VLESS = 'vless://e0c2f334-30e4-4413-ac9b-071a85db3ad5@us1.example.com:443?encryption=none&security=tls&type=tcp#node-good';

const cid = '8599860611';
const TEST_BUNDLE_NAME = `zzz-test-badnode-${Date.now()}`;
fs.writeFileSync(DBF, JSON.stringify({
  users: { [cid]: [
    { name: TEST_BUNDLE_NAME, url: '', title: '测试合集', code: 'bndbad1', bundle: true,
      nodes: [GOOD_VLESS, BAD_VMESS, PLACEHOLDER_VMESS], flow: { ok: true, nodes: 3 }, ts: Date.now() },
  ] },
  shorts: {}, codes: {
    bndbad1: { code: 'bndbad1', kind: 'sub', cid, name: TEST_BUNDLE_NAME, title: '测试合集' },
  },
}));

const m = await import(new URL('../bot.mjs', import.meta.url).pathname);

let pass = 0, fail = 0;
const t = (name, cond, extra) => {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra !== undefined ? ':: ' + String(extra).slice(0, 300) : ''); }
};

const errors = [];
const origErr = console.error;
console.error = (...args) => { errors.push(args.join(' ')); };
async function click(data) {
  errors.length = 0;
  const q = { id: 'fake-cb-id', data, message: { chat: { id: cid }, message_id: 999 } };
  let threw = null;
  try { await m.handleCallback(q); } catch (e) { threw = e; }
  const logicErr = errors.filter(e => !/tg (editMessageText|answerCallbackQuery|sendMessage)/.test(e));
  return { threw, logicErr };
}

// ── [1] parseVmessJson 单元：坏 JSON 的几种形态 ──
console.log('\n[1] parseVmessJson 容错');
{
  const o1 = m.parseVmessJson('{"v":"2","ps":"x","add":"a.example.com","port":"443,"id":"uuid-1","net":"ws","path":"/p"}');
  t('1a 缺右引号（"443,"id"）可修', o1 && o1.port === '443' && o1.id === 'uuid-1' && o1.add === 'a.example.com', JSON.stringify(o1));
  const o2 = m.parseVmessJson('{"add":"a.example.com","port":"443"id":"uuid-2","net":"ws"}');
  t('1b 缺逗号（"443"id"）可修', o2 && o2.port === '443' && o2.id === 'uuid-2', JSON.stringify(o2));
  const o3 = m.parseVmessJson('{"add":"a.example.com","port":"443}');
  t('1c 末尾缺引号（"443}）可修', o3 && String(o3.port) === '443', JSON.stringify(o3));
  const o4 = m.parseVmessJson('{"v":"2","add":"a.com","port":"443","id":"u","alpn":"","fp":"firefox"}');
  t('1d 合法 JSON 原样解析（含空串值不误伤）', o4 && o4.port === '443' && o4.fp === 'firefox', JSON.stringify(o4));
  t('1e 非 JSON 返回 null', m.parseVmessJson('auto:uuid@host:443') === null);
  t('1f 空输入返回 null', m.parseVmessJson('') === null);
}

// ── [2] parseNodes：坏 vmess 修复成可用节点 ──
console.log('\n[2] parseNodes 坏 vmess 自愈');
{
  const p = m.parseNodes(BAD_VMESS)[0];
  t('2a 解析出节点', !!p, p);
  t('2b server 正确', p && p.server === 'latina-backed-deal-stability.trycloudflare.com', p && p.server);
  t('2c port=443', p && String(p.port) === '443', p && p.port);
  t('2d uuid 正确', p && p.uuid === 'ab1f9745-78ff-47cd-9896-483079a05f29', p && p.uuid);
  t('2e 传输参数保留 ws/path/tls', p && p.net === 'ws' && p.path === '/vmess-argo' && String(p.tls || '').toLowerCase() === 'tls', p && JSON.stringify({ net: p.net, path: p.path, tlsRaw: p.tlsRaw, tls: p.tls, sni: p.sni }));
  t('2f classifyNode=real', p && m.classifyNode(p) === 'real', p && m.classifyNode(p));
  // 转 Clash 代理也要带出 server/port/ws path
  const y = m.clashYamlFromNodes([p]);
  t('2g 转 Clash 含 server:port', /latina-backed-deal-stability\.trycloudflare\.com/.test(y) && /443/.test(y), y.slice(0, 200));
  t('2h 转 Clash 保留 ws path', /\/vmess-argo/.test(y), y.slice(0, 400));
  // 占位公告仍判非 real
  const ph = m.parseNodes(PLACEHOLDER_VMESS)[0];
  t('2i 占位公告 classifyNode≠real', ph && m.classifyNode(ph) !== 'real', ph && m.classifyNode(ph));
  // 原兜底（二次 base64 的 auto:uuid@host）不受影响
  const weird = 'vmess://' + Buffer.from('auto:uuid-x@h.example.com:8443').toString('base64');
  const pw = m.parseNodes(weird)[0];
  t('2j 旧兜底分支仍生效', pw && pw.server === 'h.example.com' && String(pw.port) === '8443', pw && JSON.stringify({ s: pw.server, p: pw.port }));
}

// ── [3] 面板计数：坏 vmess 修好后算「可测」，只剩公告 1 条坏 ──
console.log('\n[3] 面板计数');
{
  const panel = m.bundlePanelText(cid);
  t('3a 可测节点=2（好 vless + 修好的 vmess）', panel.text.includes('🔢 <b>2</b> 个可测节点'), panel.text.split('\n').slice(0, 6).join(' | '));
  t('3b 告警只剩 1 条公告', panel.text.includes('合集共 3 条 · 1 条坏链接/公告'), panel.text.split('\n').slice(0, 6).join(' | '));
}

// ── [4] sanitizeBundleNow + bupdate：清掉公告，保留修好的节点 ──
console.log('\n[4] bupdate 清理存量脏条目');
{
  const b0 = m.bundleOf(cid);
  const dry = m.sanitizeBundleNow(cid, { nodes: [GOOD_VLESS, BAD_VMESS, PLACEHOLDER_VMESS] });
  t('4a sanitizeBundleNow 计数=1', dry === 1, dry);

  ssWrites.length = 0;
  const r = await click('lf:list:bupdate');
  t('4b 不抛异常', !r.threw, r.threw && r.threw.message);
  t('4c 无逻辑错误', r.logicErr.length === 0, r.logicErr);
  const b = m.bundleOf(cid);
  t('4d 合集剩 2 条（公告已清）', b.nodes.length === 2, b.nodes.length);
  t('4e 修好的 vmess 仍在合集里', b.nodes.includes(BAD_VMESS), b.nodes.map(u => u.slice(0, 24)));
  t('4f 公告条目已移除', !b.nodes.some(u => u === PLACEHOLDER_VMESS), b.nodes.length);
  t('4g flow.nodes 同步=2', b.flow && b.flow.nodes === 2, JSON.stringify(b.flow));
  const post = ssWrites.find(w => w.method === 'POST');
  t('4h 同步 Sub-Store 的正文不含公告', !!post && !post.body.includes('5Ymp5L2Z') && JSON.parse(post.body).content.includes(BAD_VMESS), post && post.body.slice(0, 120));

  const panel = m.bundlePanelText(cid);
  t('4i 清理后无坏链接告警', !panel.text.includes('坏链接/公告') && panel.text.includes('🔢 <b>2</b> 个节点'), panel.text.split('\n').slice(0, 5).join(' | '));
  // 再点一次：无脏条目时不再显示清理行、数量不变
  ssWrites.length = 0;
  const r2 = await click('lf:list:bupdate');
  t('4j 二次更新幂等（仍 2 条）', !r2.threw && m.bundleOf(cid).nodes.length === 2, m.bundleOf(cid).nodes.length);
}

console.error = origErr;
console.log(`\n${pass} 通过, ${fail} 失败`);
process.exit(fail ? 1 : 0);
