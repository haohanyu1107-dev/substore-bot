import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 2026-12-24 订阅源站 429 限流（Retry-After）回归测试 —— Node bot
// 锁死：429+Retry-After 只打 1 次（不轮询 5 个 UA）、冷却期不发请求、
//       notice=rate-limited、subHealth / addSub 文案带解锁时刻。
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sub-rl429-'));
process.env.BOT_TEST = '1';
process.env.BOT_TOKEN = 'TEST-NO-SEND';
process.env.DB_FILE = path.join(folder, 'test.json');
process.env.SUBSTORE_URL = 'http://127.0.0.1:9';
fs.writeFileSync(process.env.DB_FILE, JSON.stringify({ users: {}, codes: {}, shorts: {} }));

const m = await import('../bot.mjs');

let hits = 0;
const server = http.createServer((req, res) => {
  hits++;
  if (req.url === '/rl') {
    res.statusCode = 429;
    res.setHeader('content-type', 'text/plain; charset=UTF-8');
    res.setHeader('retry-after', '60');
    res.end('订阅拉取已暂停，请在北京时间 2026-12-24 15:04:07 后重试。已导入的节点配置仍可使用。');
  } else {
    res.statusCode = 404;
    res.end('not found');
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
let checks = 0;
const ck = (c, msg) => { checks++; assert.ok(c, msg); console.log('  ok:', msg); };

try {
  const link = base + '/rl';
  const f1 = await m.fetchFlow(link);
  ck(f1.ok === false && f1.status === 429, '429 返回 ok=false / status=429');
  ck(f1.retryAfter > 0 && f1.rateLimitUntil > Date.now() / 1000, 'retryAfter / rateLimitUntil 已记录');
  ck(f1.notice === 'rate-limited', '中文限流正文识别为 rate-limited 公告');
  ck(hits === 1, `只打 1 次，不轮询 5 个 UA（hits=${hits}）`);

  const f2 = await m.fetchFlow(link);
  ck(hits === 1, `冷却期内不再发请求（hits=${hits}）`);
  ck(f2.status === 429 && f2.rateLimitUntil === f1.rateLimitUntil, '冷却期返回同一解锁时刻');

  const s = { flow: { ok: false, err: 'HTTP 429', status: 429, failStreak: 1,
    rateLimitUntil: Math.floor(Date.now() / 1000) + 600 } };
  const h = m.subHealth(s);
  ck(h.cat === 'temporary' && /源站限流/.test(h.why) && /后自动恢复/.test(h.why), `subHealth 文案: ${h.why}`);

  const r = await m.addSub('12345', link);
  ck(r.invalid === true && /源站限流/.test(r.text), 'addSub 失败文案带解锁时刻');
  ck(hits === 1, `addSub 也走冷却（hits=${hits}）`);
} finally {
  server.close();
}
console.log(`\nPASS ${checks} checks`);
