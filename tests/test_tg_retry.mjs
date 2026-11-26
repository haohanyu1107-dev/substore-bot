// TG 传输层重试：连接级错误必须重试，超时类只对幂等方法重试（防重复发消息）。
// 背景：journal 里每天 30–50 条 "tg xxx: fetch failed"，实测链路本身正常，
// 是 keep-alive 连接被中间设备掐断后 undici 冒错 —— 一次重试即可恢复。
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.BOT_TEST = '1';
process.env.BOT_NO_START = '1';
process.env.BOT_TOKEN = 'TEST:NO-SEND';
process.env.TG_NET_RETRY = '2';

const { fetchTgEx, netErrCode, isIdempotentTgMethod } = await import('../bot.mjs');

const realFetch = globalThis.fetch;
function stubFetch(fn) { globalThis.fetch = fn; }
function restore() { globalThis.fetch = realFetch; }

test('连接级错误（ECONNRESET）自动重试并最终成功', async () => {
  let calls = 0;
  stubFetch(async () => {
    calls++;
    if (calls < 3) {
      const e = new TypeError('fetch failed');
      e.cause = { code: 'ECONNRESET' };
      throw e;
    }
    return { ok: true, status: 200, async json() { return { ok: true, result: [] }; } };
  });
  try {
    const r = await fetchTgEx('getUpdates', { method: 'POST' });
    assert.equal(r.ok, true);
    assert.equal(calls, 3, '应该重试到第 3 次才成功');
  } finally { restore(); }
});

test('sendMessage + TIMEOUT 不重试（避免重复发送）', async () => {
  let calls = 0;
  stubFetch(async () => {
    calls++;
    const e = new Error('The operation was aborted due to timeout');
    e.name = 'TimeoutError';
    throw e;
  });
  try {
    await assert.rejects(() => fetchTgEx('sendMessage', { method: 'POST' }));
    assert.equal(calls, 1, '非幂等方法遇到超时只发一次');
  } finally { restore(); }
});

test('幂等方法（getMe）+ TIMEOUT 会重试', async () => {
  let calls = 0;
  stubFetch(async () => {
    calls++;
    const e = new Error('timeout');
    e.name = 'TimeoutError';
    throw e;
  });
  try {
    await assert.rejects(() => fetchTgEx('getMe', {}));
    assert.equal(calls, 3, '1 次原始 + 2 次重试');
  } finally { restore(); }
});

test('错误码提取与幂等判定', () => {
  assert.equal(netErrCode({ cause: { code: 'ECONNRESET' } }), 'ECONNRESET');
  assert.equal(netErrCode({ name: 'TimeoutError' }), 'TIMEOUT');
  assert.equal(netErrCode(null), '');
  assert.equal(isIdempotentTgMethod('getMe'), true);
  assert.equal(isIdempotentTgMethod('answerCallbackQuery'), true);
  assert.equal(isIdempotentTgMethod('sendMessage'), false);
  assert.equal(isIdempotentTgMethod('sendRichMessage'), false);
});
