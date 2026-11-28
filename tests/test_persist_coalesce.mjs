// 2026-11-26 回归：访问日志写放大治理
// 目标：多次 logAccess 只产生一次落盘，且落盘确实发生（不是吞掉不写）。
// 运行：node --test tests/test_persist_coalesce.mjs
delete process.env.BOT_TEST; delete process.env.DB_FILE;  // [2026-11-28] 外层环境隔离
process.env.BOT_NO_START = '1';            // 不启轮询/定时器，只加载模块
process.env.DB_FILE = '/tmp/coalesce-test-db.json';
process.env.ACCESS_FLUSH_MS = '1000';
process.env.BOT_TOKEN = 'TEST-NO-SEND';
process.env.ALLOWED_IDS = '8599860611';
process.env.SUBSTORE_URL = 'http://127.0.0.1:18990';
import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';

fs.writeFileSync('/tmp/coalesce-test-db.json', JSON.stringify({ users: {}, shorts: {} }));
const m = await import(new URL('../bot.mjs', import.meta.url).pathname);
const mtime = () => fs.statSync('/tmp/coalesce-test-db.json').mtimeMs;

test('连续 10 次访问日志只落盘一次', async () => {
  const before = mtime();
  const flushesBefore = m.dbStats.flushes;
  for (let i = 0; i < 10; i++) {
    m.logAccess('8599860611', { ip: '203.0.113.9', ua: 'okhttp/4', code: 'abc', fmt: 'Clash' });
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(mtime(), before, '写入窗口内不应有落盘');
  assert.equal(m.dbStats.flushes, flushesBefore);

  await new Promise((r) => setTimeout(r, 1400));
  assert.ok(mtime() > before, '窗口结束后必须落盘');
  assert.equal(m.dbStats.flushes, flushesBefore + 1, '10 次访问只允许一次全量写');
  assert.equal(m.accessLogOf('8599860611').length, 10);
});
