// 订阅正文外置：DB 里只留 rawFile，正文落 data/raw/<name>-<hash>.txt，
// 进程内仍能读到 flow.raw（读写调用点零改动），重复 flush 不重写同一份正文。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'raw-ext-'));
const dbFile = path.join(dir, 'bot-data.json');
const rawDir = path.join(dir, 'raw');
const BIG = 'proxy:\n' + '  - name: n\n    server: 1.1.1.1\n'.repeat(2000);
fs.writeFileSync(dbFile, JSON.stringify({
  users: { 1: [{ name: 'sub-a', url: 'https://example.com/sub', flow: { ok: true, raw: BIG } }] },
  shorts: {},
  trash: {},
}));

process.env.DB_FILE = dbFile;
process.env.RAW_DIR = rawDir;
process.env.BOT_TEST = '1';
process.env.BOT_NO_START = '1';
process.env.BOT_TOKEN = 'TEST:NO-SEND';

const bot = await import('../bot.mjs');

test('flushDb 把 flow.raw 外置为文件，DB 只剩 rawFile', () => {
  const before = fs.statSync(dbFile).size;
  assert.equal(bot.forceFlushEx(), true);
  const db = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
  const flow = db.users['1'][0].flow;
  assert.equal(typeof flow.raw, 'undefined', 'DB 文件里不应再有 raw 全文');
  assert.match(flow.rawFile, /^raw\/sub-a-[0-9a-f]{10}\.txt$/);
  const onDisk = fs.readFileSync(path.join(dir, flow.rawFile), 'utf8');
  assert.equal(onDisk, BIG, '落盘正文必须与内存一致');
  const after = fs.statSync(dbFile).size;
  assert.ok(after < before / 10, `DB 应显著变小：${before} → ${after}`);
});

test('内存中的 flow.raw 保持不变（调用点零改动）', () => {
  assert.equal(bot.DB.users['1'][0].flow.raw, BIG);
});

test('内容未变时不重复写文件', () => {
  const first = fs.readdirSync(rawDir).map((f) => fs.statSync(path.join(rawDir, f)).mtimeMs).sort();
  const t0 = Date.now();
  bot.forceFlushEx();
  const second = fs.readdirSync(rawDir).map((f) => fs.statSync(path.join(rawDir, f)).mtimeMs).sort();
  assert.deepEqual(second, first, '同内容不应重写');
  assert.ok(Date.now() - t0 < 500, '第二次 flush 不应重写正文（时间只反映 JSON 落盘）');
});
