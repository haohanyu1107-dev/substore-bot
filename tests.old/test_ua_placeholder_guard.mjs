import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// SB-55 2026-11-11：Node 侧 UA 轮询缺「全占位继续换 UA」守卫 + 主 UA 占位不进轮询。
// 本用例用本地 HTTP server 按 User-Agent 分流模拟赔钱机场的真实行为：
//   clash.meta -> 403 CF 挑战 / ClashforWindows -> 2xx 全占位 / clash-verge -> 2xx 真节点
// BOT_TEST=1 + 临时 DB + SUBSTORE_URL 指向不可用端口：绝不碰 Telegram / 生产库 / Sub-Store。
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sub-ua-placeholder-'));
process.env.BOT_TEST = '1';
process.env.BOT_TOKEN = 'TEST-NO-SEND';
process.env.DB_FILE = path.join(folder, 'test.json');
process.env.SUBSTORE_URL = 'http://127.0.0.1:9';
fs.writeFileSync(process.env.DB_FILE, JSON.stringify({ users: {}, codes: {}, shorts: {} }));
const m = await import('../bot.mjs');

const REAL_NODES = Array.from({ length: 6 }, (_, i) =>
  `    - { name: 'SG 节点 ${i + 1}', type: vless, server: sg${i + 1}.example.org, port: 443, uuid: 11111111-1111-1111-1111-11111111111${i}, udp: true }`).join('\n');
const realYaml = `mixed-port: 7890\nmode: rule\nproxies:\n${REAL_NODES}\nproxy-groups:\n  - { name: '节点选择', type: select, proxies: [SG 节点 1] }\n`;
const placeholderYaml = `mixed-port: 7890\nmode: rule\nproxies:\n    - { name: 不支持您的代理软件, type: ss, server: 127.0.0.1, port: 6666, cipher: aes-128-gcm, password: x, udp: true }\n    - { name: 请换用支持的代理软件, type: ss, server: 127.0.0.1, port: 6666, cipher: aes-128-gcm, password: x, udp: true }\nproxy-groups:\n  - { name: '节点选择', type: select, proxies: [不支持您的代理软件] }\n`;
const cfChallenge = '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>Checking your browser</body></html>';

// mode: cf403 | primaryPlaceholder | allPlaceholder | allReal
let mode = 'cf403';
const seenUas = [];
const server = http.createServer((req, res) => {
  const ua = String(req.headers['user-agent'] || '');
  seenUas.push(ua);
  const reply = (code, body) => { res.statusCode = code; res.setHeader('content-type', 'text/html; charset=UTF-8'); res.end(body); };
  if (mode === 'allPlaceholder') return reply(200, placeholderYaml);
  if (mode === 'allReal') return reply(200, realYaml);
  if (ua.startsWith('clash.meta')) {
    if (mode === 'primaryPlaceholder') return reply(200, placeholderYaml);
    return reply(403, cfChallenge);
  }
  if (ua.startsWith('ClashforWindows')) return reply(200, placeholderYaml);
  if (ua.startsWith('clash-verge')) return reply(200, realYaml);
  return reply(200, realYaml);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}/sub`;

let pass = 0, fail = 0;
function ck(ok, label) { if (ok) { pass++; console.log('  PASS ' + label); } else { fail++; console.log('  FAIL ' + label); } }

try {
  // 1. 主 UA 403 CF 挑战 → CFW 全占位 → clash-verge 真节点：必须继续轮询到真节点
  mode = 'cf403'; seenUas.length = 0;
  let flow = await m.fetchFlow(base);
  ck(flow.ok === true, 'A1 拿到 2xx 成功响应');
  ck(flow.nodes >= 6, `A2 解析到真实节点（实际 ${flow.nodes}）`);
  ck(flow.uaFallback === 'clash-verge/v2.5.8', `A3 落到 clash-verge（实际 ${flow.uaFallback}）`);
  ck(!m.placeholderInfo(flow), 'A4 不再被判全占位');
  ck(seenUas.some(u => u.startsWith('ClashforWindows')) && seenUas.some(u => u.startsWith('clash-verge')),
     'A5 确实轮询过了 CFW 与 verge');

  // 2. 主 UA 直接 2xx 全占位：flowRetriable 也必须放行进轮询
  mode = 'primaryPlaceholder'; seenUas.length = 0;
  flow = await m.fetchFlow(base);
  ck(flow.nodes >= 6, `B1 主 UA 占位仍换到真节点（实际 ${flow.nodes}）`);
  ck(!m.placeholderInfo(flow), 'B2 主 UA 占位不再直接 return');
  ck(seenUas.filter(u => u.startsWith('clash-verge')).length > 0, 'B3 轮询已触发');

  // 3. 所有 UA 都全占位：兜底返回占位候选，保持旧语义（健康检查能识别）
  mode = 'allPlaceholder';
  flow = await m.fetchFlow(base);
  ck(flow.ok === true, 'C1 兜底仍是 2xx 成功对象');
  ck(!!m.placeholderInfo(flow), 'C2 全占位候选可被 placeholderInfo 识别');

  // 4. addSub 端到端：修复前这条订阅会被「自动丢弃」，现在必须入库
  mode = 'cf403';
  let r = await m.addSub('12345', base);
  ck(r.invalid !== true, 'D1 addSub 不再判无效');
  ck(m.subsOf('12345').length === 1, 'D2 订阅已入库');
  ck(Object.keys(m.DB.codes).length === 1, 'D3 短码已绑定');
  ck(String(r.text || '').includes('订阅已添加'), 'D4 回执为成功');

  // 5. 全占位时 addSub 仍必须丢弃（旧语义不回归）
  mode = 'allPlaceholder';
  r = await m.addSub('67890', base);
  ck(r.invalid === true, 'E1 全占位仍判无效');
  ck(m.subsOf('67890').length === 0, 'E2 全占位不入库');
  ck(String(r.text || '').includes('订阅无可用的节点'), 'E3 回执保持「自动丢弃」');

  console.log(`\n通过 ${pass} / 失败 ${fail}`);
  if (fail) process.exitCode = 1;
} finally {
  await new Promise(resolve => server.close(resolve));
  process.once('exit', () => fs.rmSync(folder, { recursive: true, force: true }));
}
