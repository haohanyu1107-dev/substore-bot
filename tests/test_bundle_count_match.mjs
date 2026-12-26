// 合集「显示节点数 = 实际测速节点数」回归（2026-12-26）
// 现象（爸爸 17:48 截图）：面板「🔢 109 个节点」，点延迟测试却只测 108 个；
//   同时面板标题写「自建合集」、底部键盘/命令写「单节点合集」，名字两套。
// 根因：
//   ① Sub-Store 的 ClashMeta 转换会静默丢掉它转不出的协议（线上实测 anytls+Reality
//      节点 47.181.26.122:20004 被丢）→ 合集 109 条，下发/测速只有 108 条；
//   ② 测速（speedTestEntry / cnFetchProxyEntries / 失效体检）拉的是 Sub-Store 的
//      /download/.../ClashMeta，而不是 /d/ 同源的本地构建；
//   ③ 旧版 v2rayN 二次 base64 的 vless 链接：uuid 带前导冒号、name 空（在 ?remarks=），
//      unifyNodeNames 把空名当占位跳过 → 面板出现无名行。
// 修法：
//   · rawNodeFallback 对 bundle 直接用本地 b.nodes 生成 Clash（clashYamlFromNodes）；
//   · speedTestEntry / cnFetchProxyEntries / deadNodesScan 先 buildFromSourceNodes 再回退 SS；
//   · parseNodes 剥掉 vless uuid 前导冒号、无 #fragment 时用 ?remarks= 回填名字；
//   · 面板/键盘/命令统一叫「单节点合集」，DB 里旧的 title「自建合集」加载时归一。
//
// ⚠️ 安全纪律同 test_bundle_naming.mjs：SUBSTORE_URL 指向本地 mock，绝不落生产 8789。
process.env.BOT_TEST = '1';
process.env.BOT_NO_START = '1';
process.env.DB_FILE = '/tmp/bundle-count-match-db.json';
process.env.BOT_TOKEN = 'TEST-FAKE-TOKEN';
process.env.ALLOWED_IDS = '8599860611';
process.env.SUBSTORE_URL = 'http://127.0.0.1:18994';
process.env.PUBLIC_BASE = 'https://sub4.haohannb.cc.cd';
process.env.SHORT_BASE = 'https://haohannb.cc.cd';
import fs from 'node:fs';

// mock：Sub-Store 的 /download 故意「丢 anytls」—— 旧路径会因此少一条；
//       /api/sub 返回空 data（本地订阅没有 url）→ rawClashFallback 走不通。
let ssDownloadHits = 0;
const origFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.includes('/download/')) {
    ssDownloadHits++;
    // 模拟 Sub-Store：只转出 2 条（vless + trojan），anytls 被静默丢掉
    const y = [
      'proxies:',
      '  - {name: "hk-1", type: vless, server: hk1.example.com, port: 443, uuid: 11111111-1111-1111-1111-111111111111, tls: true, network: tcp, servername: www.bing.com}',
      '  - {name: "jp-1", type: trojan, server: jp1.example.com, port: 443, password: pw1, sni: www.bing.com}',
    ].join('\n') + '\nproxy-groups:\n  - name: g\nrules:\n  - MATCH,DIRECT\n';
    return { ok: true, status: 200, json: async () => ({}), text: async () => y };
  }
  if (u.includes(':18994')) {
    return { ok: true, status: 200, json: async () => ({ status: 'success', data: [] }), text: async () => 'proxies: []' };
  }
  if (u.includes('api.telegram.org')) {
    return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }), text: async () => '{"ok":true}' };
  }
  return origFetch(url, init);
};

const cid = '8599860611';
const NAME = `zzz-test-count-${Date.now()}`;
const ANYTLS = 'anytls://ZGVmYXVsdHBhc3N3b3JkMTIz@47.181.26.122:20004/?sni=addons.mozilla.org&fp=chrome&insecure=1&pbk=vg1lHfQtIEvhh7xqAotkfGp_AQU0lYGNpooc40YoFQY&sid=afcd9c9cf3ade446#anytls-nat5';
// 旧版 v2rayN 二次 base64 vless：b64(":49e694f2-…@89.208.255.196:443")，名字在 ?remarks=
const OLD_VLESS = 'vless://OjQ5ZTY5NGYyLTdlY2YtNGU2Ni05NWVjLTMxNDM3NDdkNGQ1OEA4OS4yMDguMjU1LjE5Njo0NDM?remarks=%E6%90%AC%E7%93%A6%E5%B7%A5-CN2GIA&tls=1&peer=yahoo.com&udp=1&xtls=2&pbk=StKodKw9EFYG2rLeG7SLbs7ayHjQNls4g1akwCLaDiA&fingerprint=chrome';
const VLESS = 'vless://781b00a3-234d-40d6-9ce9-f1d0f0d76b5e@hk1.example.com:443?security=reality&type=tcp&sni=www.bing.com&fp=chrome&flow=xtls-rprx-vision&pbk=860ehj7pGTLiGGh2l6hafnqJE-V3Pd4Mx3EsArUV90I&sid=eb103fdb#hk-1';
const TROJAN = 'trojan://pw1@jp1.example.com:443?sni=www.bing.com#jp-1';

fs.writeFileSync('/tmp/bundle-count-match-db.json', JSON.stringify({
  users: { [cid]: [
    // 老数据：title 还是旧名「自建合集」→ 加载时应归一成「单节点合集」
    { name: NAME, url: '', title: '自建合集', code: 'bcm01', bundle: true, nameUnify: true,
      nodes: [VLESS, ANYTLS, TROJAN, OLD_VLESS], flow: { ok: true, nodes: 4 }, ts: Date.now() },
  ] },
  shorts: {},
  codes: { bcm01: { code: 'bcm01', kind: 'sub', cid, name: NAME, title: '自建合集' } },
  asn: {
    '47.181.26.122': { p: 'Verizon', cc: 'US', ts: Date.now() },
    '89.208.255.196': { p: 'IT7', cc: 'US', ts: Date.now() },
    'hk1.example.com': { p: 'Tencent', cc: 'HK', ts: Date.now() },
    'jp1.example.com': { p: 'Oracle', cc: 'JP', ts: Date.now() },
  },
}));

const m = await import(new URL('../src/bot.mjs', import.meta.url).pathname);

let pass = 0, fail = 0;
const t = (name, cond, extra) => {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra !== undefined ? ':: ' + String(extra).slice(0, 300) : ''); }
};

console.log('[1] 名称统一：面板/标题都叫「单节点合集」');
const panel = m.bundlePanelText(cid);
const pt = panel.text || '';
t('1a 面板标题是单节点合集', pt.includes('单节点合集') && !pt.includes('自建合集'), pt.slice(0, 80));
t('1b DB 旧 title 自建合集 → 归一成单节点合集', m.bundleOf(cid).title === '单节点合集', m.bundleOf(cid).title);
t('1c 面板显示 4 个节点（全可测，无坏链接提示）', /🔢 <b>4<\/b> 个节点/.test(pt), pt.slice(0, 200));

console.log('[2] 旧版 vless 链接：uuid 剥冒号 + remarks 当名字');
const oldNode = m.parseNodes(OLD_VLESS)[0] || {};
t('2a uuid 不带前导冒号', oldNode.uuid === '49e694f2-7ecf-4e66-95ec-3143747d4d58', JSON.stringify(oldNode.uuid));
t('2b 名字取 remarks（搬瓦工-CN2GIA）', oldNode.name === '搬瓦工-CN2GIA', oldNode.name);
t('2c server/port 正确', oldNode.server === '89.208.255.196' && String(oldNode.port) === '443', `${oldNode.server}:${oldNode.port}`);

console.log('[3] 本地构建：不依赖 Sub-Store，anytls 不丢');
const entry = { kind: 'sub', cid, name: NAME, code: 'bcm01', title: '单节点合集' };
const built = await m.buildFromSourceNodes(entry, 'ClashMeta');
const raws = built ? m.splitProxyEntries(m.extractProxiesSection(built.body)) : [];
t('3a 本地构建 4 条（含 anytls）', raws.length === 4, raws.length);
t('3b 含 anytls 节点 47.181.26.122:20004', raws.some(x => /anytls/.test(x) && x.includes('47.181.26.122') && x.includes('20004')), raws.map(x => x.slice(0, 60)).join(' | '));
t('3c 本地构建没去拉 Sub-Store 的 /download', ssDownloadHits === 0, ssDownloadHits);

console.log('[4] 显示节点数 = 实际可测节点数（面板 vs 下发正文）');
const shown = Number((pt.match(/🔢 <b>(\d+)<\/b> 个节点/) || [])[1] || -1);
t('4a 面板显示 4', shown === 4, shown);
t('4b 下发给客户端/测速的代理数也是 4', raws.length === shown, `${raws.length} vs ${shown}`);
t('4c bundleUsableCount 与下发一致', m.bundleUsableCount(m.parseNodes(m.bundleOf(cid).nodes.join('\n'))) === raws.length);

console.log('[5] 测速正文名字是统一名（不会二次改名导致报告对不上）');
const names = raws.map((x) => { const mm = x.match(/name:\s*"([^"]+)"/); return mm ? mm[1] : ''; });
t('5a 全部是统一名', names.length === 4 && names.every((n) => m.isUnifiedNodeNameEx(n)), JSON.stringify(names));
t('5b 美国 IT7 vless（搬瓦工节点拿到名字）', names.some((n) => /美国 IT7 vless \d\d/.test(n)), JSON.stringify(names));

console.log('done');
console.log(`=== bundle count match: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
