// 2026-11-26 回归：下载热路径不再触发全量落盘 + /health 自检字段
// 运行：node --test tests/test_hotpath_health.mjs
process.env.BOT_TEST = '1';
process.env.DB_FILE = '/tmp/hotpath-test-db.json';
process.env.BOT_TOKEN = 'TEST-NO-SEND';
process.env.ALLOWED_IDS = '8599860611';
process.env.SUBSTORE_URL = 'http://127.0.0.1:18990';   // mock，禁止碰生产 8789
process.env.PUBLIC_BASE = 'https://sub4.haohannb.cc.cd';
process.env.SHORT_BASE = 'https://haohannb.cc.cd';
import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';

fs.writeFileSync('/tmp/hotpath-test-db.json', JSON.stringify({
  users: { '8599860611': [] }, shorts: {}, codes: {},
}));
const m = await import(new URL('../bot.mjs', import.meta.url).pathname);

function fakeRes() {
  return {
    code: 0, headers: {}, body: '',
    writeHead(c, h) { this.code = c; Object.assign(this.headers, h || {}); },
    end(b) { this.body = String(b ?? ''); },
  };
}
const req = (url) => ({ url, headers: {}, socket: { remoteAddress: '127.0.0.1' } });

test('访问日志按用户封顶 50 条，且不因日志写入而抛错', () => {
  for (let i = 0; i < 60; i++) {
    m.logAccess('8599860611', { ip: '203.0.113.7', ua: 'curl/8', code: 'abc', fmt: 'Clash' });
  }
  const logs = m.accessLogOf('8599860611');
  assert.equal(logs.length, 50);
  assert.equal(logs[0].ip, '203.0.113.7');
});

test('/health 返回自检快照，且不泄露用户数据', async () => {
  const res = fakeRes();
  await m.httpRequest(req('/health'), res);
  assert.equal(res.code, 200);
  const j = JSON.parse(res.body);
  assert.equal(j.ok, true);
  assert.equal(j.bot, 'node-substore-bot');
  assert.equal(typeof j.db.bytes, 'number');
  assert.equal(typeof j.db.flushes, 'number');
  assert.equal(typeof j.caches.raw, 'number');
  assert.ok(j.uptimeSec >= 0);
  assert.ok(!res.body.includes('8599860611'), 'health 不允许回显用户 id');
});

test('BOT_TEST 模式下 logAccess 不落盘（防止测试污染真实库）', async () => {
  const before = fs.statSync('/tmp/hotpath-test-db.json').mtimeMs;
  m.logAccess('8599860611', { ip: '203.0.113.8', ua: 'curl/8', code: 'abc', fmt: 'Clash' });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(fs.statSync('/tmp/hotpath-test-db.json').mtimeMs, before);
});
