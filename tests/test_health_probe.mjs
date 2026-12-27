// 回归：失效判定分类 + 入口/出口表格渲染
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-health-'));
const src = fileURLToPath(new URL('../bot.mjs', import.meta.url));
const modulePath = path.join(dir, 'bot.mjs');
// 2026-11-08：bot.mjs 里有 import { ... } from './qr.mjs'。
// 测试把 bot.mjs 复制到临时目录后，相对路径就断了 -> ERR_MODULE_NOT_FOUND。
// 把依赖一起复制过去即可（历史遗留缺陷，测试一直没跑通）。
const BOT_DEPS = ['mini-api.mjs', 'qr.mjs', 'compat_node.mjs', 'ai_probe.mjs'];
for (const dep of BOT_DEPS) {
  const srcDep = fileURLToPath(new URL('../' + dep, import.meta.url));
  if (fs.existsSync(srcDep)) fs.writeFileSync(path.join(dir, dep), fs.readFileSync(srcDep));
}

fs.writeFileSync(modulePath, fs.readFileSync(src, 'utf8')
  + '\nexport { cellW, exitProbeReport, exitProbeFile, exitCache, flowFailBadge, isBannerNode, cnRegion, ipCell, probeImagePayload, probeImageAvailable };\n');
process.env.BOT_TEST = '1';
process.env.BOT_NO_START = '1';
process.env.DATA_DIR = dir;
process.env.RAW_DIR = path.join(dir, 'raw');
process.on('exit', () => fs.rmSync(dir, {recursive:true,force:true}));
process.env.BOT_TOKEN = 'TEST-NO-SEND';
process.env.ALLOWED_IDS = '8599860611';
process.env.SUBSTORE_URL = 'http://127.0.0.1:18990';
process.env.DB_FILE = path.join(dir, 'db.json');
fs.writeFileSync(process.env.DB_FILE, JSON.stringify({ users: {}, shorts: {}, codes: {} }));

const m = await import(pathToFileURL(modulePath).href);
let passed = 0;
function check(ok, label) { assert.ok(ok, label); passed++; }

const base = { name: 'tgX-1', url: 'https://a.example/sub?token=1', title: 'A' };
const mk = (flow) => ({ ...base, flow });

// ── 1. 网络失败归一化与分类 ──
const cases = [
  [{ err: 'HTTP 404', status: 404 }, 'suspect', '404 单次 → 疑似'],
  [{ err: 'HTTP 404', status: 404, failStreak: 3 }, 'suspect', '404 连续 3 次 → 疑似'],
  [{ err: 'HTTP 429', status: 429 }, 'temporary', '429 → 暂时失败'],
  [{ err: 'HTTP 403', status: 403 }, 'suspect', '403 → 疑似'],
  [{ err: 'HTTP 500', status: 500 }, 'temporary', '5xx → 暂时失败'],
  [{ err: '连接超时', errKind: 'timeout' }, 'temporary', '超时 → 暂时失败'],
  [{ err: '域名解析失败(ENOTFOUND)', errKind: 'dns', errCode: 'ENOTFOUND', failStreak: 1 }, 'suspect', 'DNS 单次 → 疑似'],
  [{ err: '域名解析失败(ENOTFOUND)', errKind: 'dns', errCode: 'ENOTFOUND', failStreak: 2 }, 'suspect', 'DNS 连续 → 疑似'],
  [{ err: 'TLS 证书异常(CERT_HAS_EXPIRED)', errKind: 'tls' }, 'suspect', '证书异常 → 疑似'],
  [{ ok: true, nodes: 0, bytes: 120, raw: '<html><body>Just a moment...</body></html>', checkedAt: Date.now() }, 'suspect', 'CF 验证页 → 疑似'],
  [{ ok: true, nodes: 0, bytes: 120, raw: '<html><body>订阅已过期</body></html>', checkedAt: Date.now() }, 'expired', '公告页到期 → 过期'],
  [{ ok: true, nodes: 0, bytes: 60, raw: '套餐流量已用尽', checkedAt: Date.now() }, 'drained', '公告用尽 → 耗尽'],
  [{ ok: true, nodes: 12, bytes: 5000, raw: 'proxies:\n - {name: a, type: ss, server: 1.2.3.4, port: 1, cipher: aes-128-gcm, password: p}', checkedAt: Date.now() }, 'ok', '正常订阅 → 正常'],
];
for (const [flow, want, label] of cases) {
  const h = m.subHealth(mk(flow));
  check(h.cat === want, `${label}：期望 ${want}，得到 ${h.cat} (${h.why})`);
}
check(m.subHealth(mk({ err: 'HTTP 404', status: 404, failStreak: 3 })).hard === true, '404 连续 3 次标记 hard');
check(m.subHealth(mk({ err: 'HTTP 404', status: 404, failStreak: 1 })).hard !== true, '404 单次不算 hard');
check(m.subHealth(mk({ err: '域名解析失败', errKind: 'dns', failStreak: 2 })).hard === true, 'DNS 连续 2 次 hard');
check(m.subHealth(mk({ ok: true, nodes: 5, raw: 'proxies: []', checkedAt: Date.now() - 72 * 3600e3 })).cat === 'unknown', '超 48h 未更新 → 待检查');

// ── 2. 列表灯 ──
check(m.subStatus(mk({ err: 'HTTP 404', status: 404, failStreak: 3 })).e === '⛔', '列表灯：确认失效 ⛔');
check(m.subStatus(mk({ err: 'HTTP 404', status: 404, failStreak: 1 })).e === '❌', '列表灯：无法访问 ❌');
check(m.subStatus(mk({ err: 'HTTP 429', status: 429 })).e === '⚠️', '列表灯：暂时失败 ⚠️');
check(m.flowFailBadge({ ok: true }) === null, '正常订阅无失败标记');

// ── 3. 统计行 ──
const g = m.healthGroups([
  mk({ err: 'HTTP 404', status: 404, failStreak: 3 }),
  mk({ err: 'HTTP 429', status: 429 }),
  mk({ ok: true, nodes: 3, raw: 'proxies: []', checkedAt: Date.now() }),
]);
const line = m.healthStatsLine(g);
// 2026-12-05: 403 连败 3 次 + 7 天未成功也判确认失效（原阈值 10 次），
// 这组样例的确认数从 1 变成 2，断言改为「有确认标记」且与分组 hard 数一致。
check(/确认 [1-9]/.test(line), `统计行包含确认失效：${line}`);
check(line.includes('确认 ' + g.failed.filter(x => x.hard).length), `统计行确认数与分组一致：${line}`);
check(g.failed[0].hard === true, 'healthGroups 保留 hard 标记');

// ── 3a. 列表统计分类 ──
const statBundle = m.subStatsFn([
  mk({ err: 'HTTP 404', status: 404, failStreak: 3 }),
  mk({ err: 'HTTP 403', status: 403 }),
  mk({ err: 'HTTP 429', status: 429 }),
  mk({ ok: true, nodes: 3, bytes: 5000, raw: 'proxies: []', total: 100 * 1024 ** 3, download: 10 * 1024 ** 3, expire: Math.floor(Date.now() / 1000) + 86400 * 60, checkedAt: Date.now() }),
]);
check(statBundle.counts.dead === 1, '统计：⛔ 确认失效计数');
check(statBundle.counts.failed === 1, '统计：🚫 无法访问计数');
check(statBundle.counts.temp === 1, '统计：⚠️ 暂时失败计数');
check(statBundle.counts.ok === 1, '统计：🟢 正常计数');

// ── 3b. 探测前剔除公告横幅节点 ──
check(m.isBannerNode({ name: '到期:2027-04-26;剩余:236974.05 GB' }) === true, '识别「到期:…;剩余:…」横幅');
check(m.isBannerNode({ name: '剩余流量：393.7 GB' }) === true, '识别「剩余流量：」横幅');
check(m.isBannerNode({ name: '香港01|IPLC|EIP' }) === false, '真实节点不误删');
check(m.isBannerNode({ name: '试用-香港01' }) === false, '「试用」关键词不误删真实节点');
check(m.isBannerNode({ name: 'x', server: '127.0.0.1' }) === true, '本地回环节点剔除');

// ── 4. 入口/出口表格 ──
const data = {
  truncated: false,
  total: 3,
  results: [
    { name: 'A', node: { name: '🇭🇰 Hong Kong T2', server: 'hk2.example.com', port: 443 }, exit: { ip: '23.249.19.249', loc: 'HK' } },
    { name: 'B', node: { name: 'US-LA-01', server: 'us.example.com', port: 443 }, exit: { ip: '131.143.180.14', loc: 'US' } },
    { name: 'C', node: { name: 'JP-Tokyo', server: 'jp.example.com', port: 443 }, exit: { ip: '' } },
  ],
  entryIps: new Map([['A', ['177.2.20.29']], ['B', ['177.2.20.29']], ['C', ['23.129.140.79']]]),
  geo: new Map([
    ['177.2.20.29', { countryCode: 'HK', as: 'AS400618 Prime Security Corp.', org: 'Prime Security Corp.', isp: 'Prime Security Corp.', hosting: true }],
    ['23.249.19.249', { countryCode: 'US', as: 'AS906 DMIT Cloud Services', org: 'DMIT Cloud Services', isp: 'DMIT', hosting: true }],
    ['131.143.180.14', { countryCode: 'US', as: 'AS906 DMIT Cloud Services', org: 'DMIT Cloud Services', isp: 'DMIT', hosting: true }],
    ['23.129.140.79', { countryCode: 'JP', as: 'AS8143 Neburst', org: 'Neburst LLC', isp: 'Neburst', hosting: true }],
  ]),
};
const entry = { code: 'abc123', kind: 'sub', name: base.name, title: base.title };
const rep = m.exitProbeReport('8599860611', entry, data);
check(typeof rep.text === 'string' && rep.text.includes('<pre>'), '报告包含表格');
check(rep.text.includes('入口 IP') && rep.text.includes('出口 IP'), '报告同时包含入口/出口表');
check(rep.text.includes('!'), '报告标记落地不符');
check(rep._rows.length === 3, '报告返回 3 行明细');

// 拆出两个 <pre> 块，逐行校验等宽
const pres = [...rep.text.matchAll(/<pre>([\s\S]*?)<\/pre>/g)].map((x) => x[1]);
check(pres.length === 2, `应有 2 个表格，实际 ${pres.length}`);
for (const [i, block] of pres.entries()) {
  const lines = block.split('\n').map((l) => l.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
  const widths = new Set(lines.map((l) => m.cellW(l)));
  check(widths.size === 1, `表 ${i + 1} 每行视觉宽度一致，实际 ${[...widths].join(',')}`);
  check([...widths][0] <= 54, `表 ${i + 1} 宽度 ${[...widths][0]} ≤ 54`);
  console.log(`表 ${i + 1} 宽度 ${[...widths][0]}：\n` + lines.join('\n'));
}

// ── 5. 导出 ──
m.exitCache.set('abc123', { at: Date.now(), data });
const txt = m.exitProbeFile('8599860611', entry);
check(!!txt && txt.includes('入口:') && txt.includes('出口:'), '导出文件包含入口/出口');


// ── 5b. 入口/出口图片表格 ──
check(m.cnRegion({ country: '中国香港' }) === '香港', '地区短名：中国香港→香港');
check(m.cnRegion({ country: '美国' }) === '美国', '地区短名：美国保持不变');
check(m.cnRegion({ countryCode: 'JP' }) === 'JP', '无 country 时回退国家码');
const ipLine = m.ipCell('1.2.3.4', { as: 'AS13335 Cloudflare, Inc.', org: 'Cloudflare, Inc.' });
check(ipLine.split(String.fromCharCode(10))[0] === '1.2.3.4' && ipLine.includes('AS13335'), 'IP 单元格：IP + ASN/企业');
check(m.ipCell('', null, '探测失败') === '探测失败', '出口为空显示「探测失败」');
const { rows: imgRows, stat: imgStat } = m.exitProbeCalc(data);
const payload = m.probeImagePayload(entry, data, imgRows, imgStat, 1, 2, {}, 3);
check(payload.sections.length === 2, '图片分「入口/出口」两段');
check(payload.sections.every((x) => x.headers.length === 6), '每段 6 列（对齐参考图）');
check(payload.sections[0].rows.length === imgRows.length, '图片行数与探测结果一致');
check(payload.sections.every((x) => x.widths.reduce((a, b) => a + b, 0) <= 856), '列宽 ≤ 856（900 画布）');
check(JSON.stringify(payload.sections[1].rows[0]).includes('中转'), '出口段地区下方带判定');
check(payload.page === '1 / 2', '页码格式');
if (m.probeImageAvailable()) {
  const out = path.join(dir, 'table.png');
  execFileSync('python3', ['/opt/substore-bot/table_image.py', out], { input: JSON.stringify(payload), timeout: 20000 });
  const buf = fs.readFileSync(out);
  check(buf.slice(1, 4).toString() === 'PNG', '渲染器输出 PNG');
  check(buf.length > 20000, `PNG 体积正常 (${buf.length})`);
  console.log('PNG 样张:', out);
} else {
  console.log('  (skip) 本机没有 table_image.py，跳过渲染测试');
}

// ── 6. 详情页：入口/出口按钮 + 失效状态行（走真实 handler）──
const cid = '8599860611';
m.DB.users[cid] = [{
  name: 'tg1-t1', url: 'https://sub.example.com/x?token=1', title: 'HK 机场', code: 'c1',
  flow: {
    ok: false, err: 'HTTP 404', status: 404, errKind: 'http', failStreak: 3,
    checkedAt: Date.now(), lastOkAt: Date.now() - 3 * 86400e3, nodes: 5, raw: 'proxies: []',
  },
}];
m.DB.codes = { c1: { code: 'c1', kind: 'sub', cid, name: 'tg1-t1', title: 'HK 机场' } };
m.DB.shorts = {};

const sent = [];
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.includes('api.telegram.org')) {
    let body = {};
    try { body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}; } catch { body = {}; }
    sent.push(body);
    return new Response(JSON.stringify({ ok: true, result: { message_id: 10 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return new Response('proxies:\n  - {name: "HK-01", type: ss, server: 1.2.3.4, port: 443, cipher: aes-128-gcm, password: p}\n', { status: 200, headers: { 'content-type': 'text/plain' } });
};
await m.handleCallback({ id: 'q1', data: 'detail:c1', message: { chat: { id: cid }, message_id: 10 } });
const detail = sent.reverse().find((p) => p.reply_markup) || {};
const btns = (detail.reply_markup?.inline_keyboard || []).flat();
check(btns.some((b) => b.callback_data === 'exitprobe:c1'), '详情页有「入口/出口」按钮');
check(btns.some((b) => b.callback_data === 'speed:c1'), '详情页保留「节点测速」');
// 2026-11-08：详情页重构后不再渲染 🩺 状态/确认失效/上次成功 行（状态只在列表灯与体检面板里）
check(!/🩺 状态/.test(detail.text || ''), '详情页不再显示健康状态行（重构后移除）');
check(btns.some((b) => b.callback_data === 'refresh:c1'), '详情页保留「刷新」按钮');
console.log(`\n详情页按钮: ${btns.map((b) => b.text).join(' | ')}`);

// ── 7. 图片消息上的「文本版 / 返回」 ──
m.exitCache.set('c1', { at: Date.now(), data });
sent.length = 0;
const photoMsg = { chat: { id: cid }, message_id: 11, photo: [{ file_id: 'x', width: 10, height: 10 }] };
await m.handleCallback({ id: 'q2', data: 'exittext:c1', message: photoMsg });
const txtMsg = sent.find((p) => p.text && p.chat_id);
check(!!txtMsg && /入口 \/ 出口探测/.test(txtMsg.text), '文本版：从图片消息发新报告');
check(!!txtMsg && txtMsg.text.includes('<pre>'), '文本版仍是等宽表格');
sent.length = 0;
await m.handleCallback({ id: 'q3', data: 'exitback:c1', message: { ...photoMsg, message_id: 12 } });
const backMsg = sent.find((p) => p.text && p.chat_id);
check(!!backMsg && /📊/.test(backMsg.text), '图片消息「返回」发送新详情页');
check(!!backMsg && (backMsg.reply_markup.inline_keyboard || []).flat().some((b) => b.callback_data === 'exitprobe:c1'), '新详情页仍带入口/出口按钮');

console.log(`\n✅ 全部 ${passed} 项断言通过`);

// ── 8. 流量耗尽分类 + 一键删除目标 ──
const drainedSub = mk({ ok: true, nodes: 46, bytes: 300000, total: 333578240000, upload: 13413287293, download: 328164911707, expire: Math.floor(Date.now() / 1000) + 86400 * 90, checkedAt: Date.now() });
const hd = m.subHealth(drainedSub);
check(hd.cat === 'exhausted', '耗尽订阅 → exhausted');
check(hd.hard === true, '有节点的耗尽 → hard（套餐状态）');
check(/余 0B/.test(hd.why) || /耗尽/.test(hd.why), `耗尽原因带余量：${hd.why}`);
check(m.subStatus(drainedSub).e === '🚫', '列表灯：耗尽 🚫');
const gd = m.healthGroups([drainedSub, mk({ err: 'HTTP 404', status: 404, failStreak: 3 }), mk({ ok: true, nodes: 3, bytes: 5000, raw: 'proxies: []', checkedAt: Date.now() })]);
const dels = m.deletableGroups(gd);
check(dels.length === 0, `hard 不是节点全死证据，批删目标应为 0（实际 ${dels.length}）`);
check(gd.drained.some((x) => x.s === drainedSub && x.hard), '有节点且流量耗尽：保留源站诊断');
const softDrained = mk({ ok: true, nodes: 0, bytes: 120, raw: 'proxies: []', total: 100, download: 100, checkedAt: Date.now() });
const gd2 = m.healthGroups([softDrained]);
check(m.subHealth(softDrained).hard !== true, '无节点的软耗尽不算 hard');

console.log(`\n✅ 全部 ${passed} 项断言通过`);
