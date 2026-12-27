import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 生产模式（BOT_TEST 未设）下，受控抓取必须拒绝一切内网/回环/元数据目标。
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-prod-'));
delete process.env.BOT_TEST;
// Keep production URL validation, without starting HTTP, Telegram or a real instance lock.
process.env.BOT_NO_START = '1';
delete process.env.FETCH_HOST_ALLOW;
process.env.BOT_TOKEN = 'TEST-NO-SEND';
process.env.DB_FILE = path.join(folder, 'test.json');
process.env.SUBSTORE_URL = 'http://127.0.0.1:9';
// 不能占 8790（生产 node bot 正在监听）。PORT=0 让内核分配空闲端口。
process.env.PORT = '0';
fs.writeFileSync(process.env.DB_FILE, JSON.stringify({ users: {}, codes: {}, shorts: {} }));
const m = await import('../bot.mjs');

const cases = [
  ['http://127.0.0.1/x', '回环 v4'],
  ['http://localhost:8080/x', 'localhost 名'],
  ['http://[::1]/x', '回环 v6'],
  ['http://169.254.169.254/latest/meta-data/', '云元数据'],
  ['http://10.0.0.5/x', '内网 10/8'],
  ['http://192.168.1.1/x', '内网 192.168/16'],
  ['http://172.16.0.1/x', '内网 172.16/12'],
  ['http://100.64.0.1/x', 'CGNAT'],
  ['file:///etc/passwd', '非 http 协议'],
  ['gopher://127.0.0.1:6379/_INFO', 'gopher 协议'],
];

let pass = 0, fail = 0;
const ck = (ok, label) => { if (ok) { pass++; console.log('  PASS ' + label); } else { fail++; console.log('  FAIL ' + label); } };

for (const [url, label] of cases) {
  const flow = await m.fetchFlow(url, 3000);
  // fetchFlow 必须把这次抓取判为失败（ok=false），不能真的连上内网
  ck(flow.ok !== true, `拦截 ${label} (${url})`);
  ck(!flow.nodes, `无节点产出 ${label}`);
}

// 对照：公网 http 允许（不拦截，只测闸门放行，不关心内容）
const okFlow = await m.fetchFlow('http://example.invalid/', 1500);
ck(okFlow && typeof okFlow === 'object', '公网目标未被闸门误杀（走正常失败路径）');

console.log(`\n通过 ${pass} / 失败 ${fail}`);
// 2026-11-27：bot.mjs 被 import 时会启动 TG 轮询长连接，进程不会自己退。
// 断言结果已经打完，直接 exit —— 否则 runner 等不到 code=0，整套算失败。
process.exit(fail ? 1 : 0);
