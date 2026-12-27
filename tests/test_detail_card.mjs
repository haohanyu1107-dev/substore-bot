// 2026-12-18 详情卡片改版回归：
// 📦 标题（状态） / 订阅链接 / 引用块 7 行（流量详情·使用进度·剩余可用·过期·剩余·协议分布·更新时间）
// / 节点列表块（📡 节点列表 + 永久官网 + 节点名）/ 回执卡片 3 行式
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'detail-card-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
Object.assign(process.env, {
  BOT_TEST: '1', BOT_NO_START: '1', DATA_DIR: dir, DB_FILE: path.join(dir, 'db.json'),
  RAW_DIR: path.join(dir, 'raw'), BOT_TOKEN: 'TEST-FAKE-TOKEN', ALLOWED_IDS: '8599860611',
  SUBSTORE_URL: 'http://127.0.0.1:18990',
});
fs.writeFileSync(process.env.DB_FILE, JSON.stringify({ users: {}, shorts: {}, codes: {}, trash: [] }));
globalThis.fetch = async () => ({
  ok: true, status: 200, headers: new Headers(),
  json: async () => ({ ok: true, result: {} }), text: async () => '',
});

const m = await import('../bot.mjs');

let pass = 0;
let fail = 0;
const ck = (c, label, extra = '') => {
  if (c) { pass++; console.log('  PASS', label); }
  else { fail++; console.log('  FAIL', label, extra ? `:: ${String(extra).slice(0, 300)}` : ''); }
};

const GB = 1024 ** 3;
const RAW = `proxies:
    - { name: '永久官网: https://app.nowhere.best', type: vless, server: a.example.com, port: 443, uuid: 11111111-1111-1111-1111-111111111111, tls: true, servername: a.example.com }
    - { name: '[高级] 🇭🇰 香港 01', type: vless, server: b.example.com, port: 443, uuid: 11111111-1111-1111-1111-111111111111, tls: true, servername: b.example.com }
    - { name: '[高级] 🇯🇵 日本 01', type: vless, server: c.example.com, port: 443, uuid: 11111111-1111-1111-1111-111111111111, tls: true, servername: c.example.com }
`;
const now = Date.now();
const mkSub = (flowOver = {}) => ({
  name: 'tg-test-detail-card',
  url: 'https://nowhere.ytoo.online/nowhereOwO/8d830d700b65176c2a947b9332382276',
  title: 'Nowhere Network',
  code: 'dctest01',
  ts: now,
  flow: {
    ok: true, title: 'Nowhere Network', upload: 70056943, download: 140367840,
    total: 147550165480243, expire: 0, nodes: 3, hasInfo: true, checkedAt: now, raw: RAW,
    ...flowOver,
  },
});

const render = async (sub) => {
  m.DB.users['8599860611'] = [sub];
  const entry = { kind: 'sub', cid: '8599860611', name: sub.name, code: sub.code, title: sub.title };
  return m.detailPayloadEx('8599860611', entry);
};

console.log('[1] 详情卡片结构（对齐「节点订阅库」卡片）');
const p = await render(mkSub());
const txt = p.text;
ck(txt.startsWith('📦 <b>Nowhere Network</b>（🟢 状态正常）'), '1a 标题 📦 名称（🟢 状态正常）', txt.slice(0, 80));
ck(/\n订阅链接: <code>https:\/\/nowhere\.ytoo\.online\//.test(txt), '1b 订阅链接行在标题下方（code 包裹可点即复制）');
ck(txt.includes('<blockquote>流量详情: 0.20 GB / 137416.80 GB'), '1c 流量详情 GB 两位小数');
ck(/使用进度: \[.+\] 0%/.test(txt), '1d 使用进度 [进度条] 0%');
ck(txt.includes('剩余可用: 137416.60 GB'), '1e 剩余可用');
ck(txt.includes('过期时间: 长期有效') && txt.includes('剩余时间: 长期有效'), '1f expire=0 → 长期有效');
ck(txt.includes('协议分布: VLESS×3'), '1g 协议分布 VLESS×3');
ck(txt.includes(`更新时间: ${m.dateTimeCSTEx(now)}`), '1h 更新时间 YYYY-MM-DD HH:MM:SS');
ck(txt.includes('📡 节点列表 (3 个，支持下拉展开):'), '1i 节点列表标题在引用块内');
ck(txt.includes('永久官网: https://app.nowhere.best'), '1j 永久官网从占位节点提取');
ck(txt.includes('· [高级] 🇭🇰 香港 01') && txt.includes('· [高级] 🇯🇵 日本 01'), '1k 节点行 · 名称');
ck(!txt.includes('永久官网: https://app.nowhere.best\n·') === false, '1l 占位节点不在节点行里重复');
ck(!/🔗 原链接/.test(txt), '1m 旧「🔗 原链接」文案已移除');
ck(txt.includes('</blockquote>\n<blockquote expandable>📡 节点列表'), '1n 两块引用卡片相邻');

console.log('[2] 状态标题随健康状态变化');
const exp1 = await render(mkSub({ expire: Math.floor(now / 1000) - 86400 * 3 }));
ck(exp1.text.includes('（❌ 已过期）'), '2a 已过期 → ❌ 已过期');
const exp2 = await render(mkSub({ expire: Math.floor(now / 1000) + 86400 * 10 }));
ck(exp2.text.includes('（🟡 需要注意）'), '2b 10 天后到期 → 🟡 需要注意');
const noinfo = await render(mkSub({ total: 0, upload: 0, download: 0, hasInfo: false }));
ck(noinfo.text.includes('（⚪ 暂无信息）'), '2c 无流量信息 → ⚪ 暂无信息');

console.log('[3] 回执卡片 3 行式（添加成功 / 返回摘要共用）');
const card = m.flowCardTextEx(mkSub().flow);
ck(card.split('\n')[0] === '💧 <b>剩 134TB</b> / 134TB 🟢', '3a 第一行 剩 X / Y 🟢', card);
ck(/^🟢 ░+ 0%$/.test(card.split('\n')[1] || ''), '3b 第二行 进度条 + 百分比', card);
ck(card.split('\n')[2] === '⏰ <i>长期有效</i>', '3c 第三行 长期有效', card);
ck(card.split('\n').length === 3, '3d 只有三行（不再带 📦 节点数行）', card);

console.log('[4] 工具函数');
ck(m.gbFmtEx(0.2 * GB) === '0.20 GB', '4a gbFmt 0.20 GB', m.gbFmtEx(0.2 * GB));
ck(m.dateTimeCSTEx(Date.UTC(2026, 11, 17, 16, 10, 17)) === '2026-12-18 00:10:17', '4b dateTimeCST 固定 +8', m.dateTimeCSTEx(Date.UTC(2026, 11, 17, 16, 10, 17)));
ck(m.protoDistTextEx([{ type: 'vless' }, { type: 'vless' }, { type: 'trojan' }]) === 'VLESS×2 · TROJAN×1', '4c 协议分布多协议', m.protoDistTextEx([{ type: 'vless' }, { type: 'vless' }, { type: 'trojan' }]));
ck(m.siteUrlOfNodesEx([{ name: '永久官网: https://a.example/x' }]) === 'https://a.example/x', '4d 官网提取');
ck(m.flowDotOfEx({ expire: 0 }, 50) === '🟢' && m.flowDotOfEx({ expire: 0 }, 95) === '🔴', '4e 圆点分档');

console.log('[5] 发单条订阅链接 → 直接回详情卡片（不再回列表）');
const src = fs.readFileSync(new URL('../bot.mjs', import.meta.url), 'utf8');
ck(/if \(!r\.invalid && !r\.merged && r\.entry\) \{\s*return send\(await detailPayload\(cid, r\.entry\)\);/.test(src), '5a 单链接添加成功 → detailPayload');
ck(!/const \{ text: head, list \} = await addSub\(cid, links\[0\]\)/.test(src), '5b 旧「回执+列表」分支已替换');

console.log(`\n=== 结果: ${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail ? 1 : 0);
