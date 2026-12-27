// 2026-12-18 节点名统一（🇭🇰 香港 01）回归：
// 后续导入的订阅（nameUnify 标记）→ 显示 / 导出 / 节点列表 都是统一名；老订阅不动
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unify-names-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
Object.assign(process.env, {
  BOT_TEST: '1', BOT_NO_START: '1', DATA_DIR: dir, DB_FILE: path.join(dir, 'db.json'),
  RAW_DIR: path.join(dir, 'raw'), BOT_TOKEN: 'TEST-FAKE-TOKEN', ALLOWED_IDS: '8599860611',
  SUBSTORE_URL: 'http://127.0.0.1:18990',
});
fs.writeFileSync(process.env.DB_FILE, JSON.stringify({ users: {}, shorts: {}, codes: {}, trash: [] }));

const RAW = `proxies:
    - { name: '永久官网: https://app.nowhere.best', type: vless, server: a.example.com, port: 443, uuid: 11111111-1111-1111-1111-111111111111, tls: true, servername: a.example.com }
    - { name: '[高级] 🇭🇰 香港 01', type: vless, server: b.example.com, port: 443, uuid: 11111111-1111-1111-1111-111111111111, tls: true, servername: b.example.com }
    - { name: '[高级] 🇭🇰 香港 02', type: vless, server: c.example.com, port: 443, uuid: 11111111-1111-1111-1111-111111111111, tls: true, servername: c.example.com }
    - { name: '[基础] 🇭🇰 香港 01', type: vless, server: d.example.com, port: 443, uuid: 11111111-1111-1111-1111-111111111111, tls: true, servername: d.example.com }
    - { name: '[高级] 🇯🇵 日本 01', type: vless, server: e.example.com, port: 443, uuid: 11111111-1111-1111-1111-111111111111, tls: true, servername: e.example.com }
    - { name: '🇨🇳 台湾 01', type: vless, server: f.example.com, port: 443, uuid: 11111111-1111-1111-1111-111111111111, tls: true, servername: f.example.com }
    - { name: 'Hong Kong 03', type: vless, server: g.example.com, port: 443, uuid: 11111111-1111-1111-1111-111111111111, tls: true, servername: g.example.com }
    - { name: '【精品】🇸🇬新加坡02 · 移动 ×2', type: vless, server: h.example.com, port: 443, uuid: 11111111-1111-1111-1111-111111111111, tls: true, servername: h.example.com }
    - { name: '专线 01', type: vless, server: i.example.com, port: 443, uuid: 11111111-1111-1111-1111-111111111111, tls: true, servername: i.example.com }
`;

globalThis.fetch = async () => ({
  ok: true, status: 200, headers: new Headers(),
  json: async () => ({}),
  text: async () => RAW,
});

const m = await import('../bot.mjs');

let pass = 0;
let fail = 0;
const ck = (c, label, extra = '') => {
  if (c) { pass++; console.log('  PASS', label); }
  else { fail++; console.log('  FAIL', label, extra ? `:: ${String(extra).slice(0, 300)}` : ''); }
};
const cid = '8599860611';

console.log('[1] unifyNodeNames 纯函数');
const src = fs.readFileSync(new URL('../bot.mjs', import.meta.url), 'utf8');
const names = [
  '[高级] 🇭🇰 香港 01', '[高级] 🇭🇰 香港 02', '[基础] 🇭🇰 香港 01',
  '[高级] 🇯🇵 日本 01', '🇨🇳 台湾 01', 'Hong Kong 03',
  '【精品】🇸🇬新加坡02 · 移动 ×2', '专线 01',
];
const u = m.unifyNodeNamesEx(names.map((n) => ({ name: n })));
const got = u.nodes.map((n) => n.name);
ck(got[0] === '🇭🇰 香港 01' && got[1] === '🇭🇰 香港 02' && got[2] === '🇭🇰 香港 03', '1a 同地区按原顺序重新编号（[高级]/[基础] 去掉）', got.join(' | '));
ck(got[3] === '🇯🇵 日本 01', '1b 日本 01');
ck(got[4] === '🇨🇳 台湾 01', '1c 台湾保留源站旗子、地名按词识别');
ck(got[5] === '🇭🇰 香港 04', '1d Hong Kong 03 → 接在 HK 后面编号 04', got[5]);
ck(got[6] === '🇸🇬 新加坡 01', '1e 【精品】🇸🇬新加坡02 → 🇸🇬 新加坡 01（SG=新加坡）', got[6]);
ck(got[7] === '🌐 其他 01', '1f 识别不出地区 → 🌐 其他 01', got[7]);
ck(u.nodes[0].origName === '[高级] 🇭🇰 香港 01', '1g origName 保留原名');

console.log('[2] renameUrisByPairs 改 URI fragment');
const uris = ['vless://u@b.example.com:443?x=1#%5B%E9%AB%98%E7%BA%A7%5D%20%F0%9F%87%AD%F0%9F%87%B0%20%E9%A6%99%E6%B8%AF%2001'];
const ru = m.renameUrisByPairsEx(uris, u.pairs);
ck(decodeURIComponent(ru[0].split('#')[1]) === '🇭🇰 香港 01', '2a URI #fragment 同步成统一名', ru[0]);

console.log('[3] collectEntryNodes：nameUnify 订阅显示统一名；老订阅不动');
const mkSub = (extra = {}) => ({
  name: 'tg-unify-test', url: '', title: 'T', code: 'unify01', ts: Date.now(),
  flow: { ok: true, nodes: 9, raw: RAW }, ...extra,
});
const entryOf = (s) => ({ kind: 'sub', cid, name: s.name, code: s.code, title: s.title });
let s1 = mkSub({ nameUnify: true });
m.DB.users[cid] = [s1];
let col = await m.collectEntryNodesEx(cid, entryOf(s1));
ck(col.nodes[1] && col.nodes[1].name === '🇭🇰 香港 01', '3a 新订阅 → 🇭🇰 香港 01', col.nodes.slice(0, 3).map((n) => n.name).join(' | '));
ck(col.nodes.some((n) => n.name === '🇯🇵 日本 01') && col.nodes.some((n) => n.name === '🌐 其他 01'), '3b 其它地区也统一');
let s2 = mkSub({ code: 'unify02', name: 'tg-unify-old' });
m.DB.users[cid] = [s2];
col = await m.collectEntryNodesEx(cid, entryOf(s2));
ck(col.nodes[1] && col.nodes[1].name === '[高级] 🇭🇰 香港 01', '3c 没 nameUnify 的老订阅 → 原名不变', col.nodes[1] && col.nodes[1].name);

console.log('[4] rawNodeFallback（导出给客户端的节点/URI）也统一');
m.DB.users[cid] = [s1];
const fb = await m.rawNodeFallback(entryOf(s1));
ck(fb.nodes[1] && fb.nodes[1].name === '🇭🇰 香港 01', '4a 导出节点名统一', fb.nodes.slice(0, 3).map((n) => n.name).join(' | '));
const frag1 = decodeURIComponent(String(fb.uris[1] || '').split('#')[1] || '');
ck(frag1 === '🇭🇰 香港 01', '4b 导出 URI 名字同步', frag1);

console.log('[5] 导入时打 nameUnify 标（源码断言）');
ck(/const item = \{ name: useName, url: link, title, flow, ts: Date\.now\(\), nameUnify: true \};/.test(src), '5a addSub 新订阅带 nameUnify');
ck(/const item = \{ name, url: '', title, flow, ts: Date\.now\(\), local: true, nameUnify: true \};/.test(src), '5b importLocal 带 nameUnify');
ck(/bundle: true, nodes: \[\], flow: \{ ok: true, nodes: 0 \}, ts: Date\.now\(\), nameUnify: true \}/.test(src), '5c 合集也带 nameUnify');
ck(/if \(_su && _su\.nameUnify && nodes\.length\) \{[\s\S]{0,120}unifyNodeNames/.test(src), '5d rawNodeFallback 接统一命名');
ck(/const norm = \(arr\) => \(s\.nameUnify[\s\S]{0,120}unifyNodeNames/.test(src), '5e collectEntryNodes 接统一命名');
ck(/_su && _su\.nameUnify && raws\.length[\s\S]{0,120}unifyNodeNames/.test(src), '5f speedTestEntry 接统一命名');

console.log('[6] 服务提供商（ASN）：🇭🇰 香港 DMIT 01');
ck(m.providerShortOfEx({ as: 'AS54574 DMIT, Inc.' }) === 'DMIT', '6a AS54574 DMIT, Inc. → DMIT', m.providerShortOfEx({ as: 'AS54574 DMIT, Inc.' }));
ck(m.providerShortOfEx({ as: 'AS30058 FDCservers.net' }) === 'FDCservers', '6b FDCservers.net → FDCservers', m.providerShortOfEx({ as: 'AS30058 FDCservers.net' }));
ck(m.providerShortOfEx({ as: 'AS9304 HGC Global Communications Limited' }) === 'HGC', '6c HGC … Limited → HGC', m.providerShortOfEx({ as: 'AS9304 HGC Global Communications Limited' }));
ck(m.providerShortOfEx({ as: 'AS31898 Oracle Corporation' }) === 'Oracle', '6d Oracle Corporation → Oracle', m.providerShortOfEx({ as: 'AS31898 Oracle Corporation' }));
ck(m.providerShortOfEx({ as: 'AS63023 GTHost' }) === 'GTHost', '6e GTHost', m.providerShortOfEx({ as: 'AS63023 GTHost' }));
m.DB.asn = { 'b.example.com': { p: 'DMIT', ts: Date.now() }, 'e.example.com': { p: 'Oracle', ts: Date.now() } };
const u2 = m.unifyNodeNamesEx([
  { name: '[高级] 🇭🇰 香港 01', server: 'b.example.com' },
  { name: '[高级] 🇭🇰 香港 02', server: 'c.example.com' },
  { name: '[高级] 🇯🇵 日本 01', server: 'e.example.com' },
]);
ck(u2.nodes[0].name === '🇭🇰 香港 DMIT 01', '6f 有服务商 → 🇭🇰 香港 DMIT 01', u2.nodes[0].name);
ck(u2.nodes[1].name === '🇭🇰 香港 02', '6g 没查到服务商 → 🇭🇰 香港 02（不占位）', u2.nodes[1].name);
ck(u2.nodes[2].name === '🇯🇵 日本 Oracle 01', '6h 🇯🇵 日本 Oracle 01', u2.nodes[2].name);
m.DB.users[cid] = [s1];
const col2 = await m.collectEntryNodesEx(cid, entryOf(s1));
ck(col2.nodes[1] && col2.nodes[1].name === '🇭🇰 香港 DMIT 01', '6i collectEntryNodes 也带服务商', col2.nodes[1] && col2.nodes[1].name);
ck(/await warmProviders\(parseNodes\(flow\.raw \|\| ''\)\)/.test(src), '6j addSub 调 warmProviders');
ck(/await warmProviders\(parseNodes\(clean\)\)/.test(src), '6k importLocal 调 warmProviders');
m.DB.asn = {};

console.log(`\n=== 结果: ${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail ? 1 : 0);
