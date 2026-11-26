// 命令表一致性：菜单、按钮、setMyCommands 三处必须来自同一张表。
// 背景（2026-11-26）：命令面曾散在四处，出现「按钮在但命令没实现」「别名重复定义」等漂移。
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.BOT_TEST = '1';
process.env.BOT_NO_START = '1';
process.env.BOT_TOKEN = 'TEST:NO-SEND';

const { COMMANDS, MENU_TEXT_RE, checkCommandTable } = await import('../bot.mjs');

test('命令表无重复 cmd / 别名', () => {
  const r = checkCommandTable();
  assert.equal(r.commands, COMMANDS.length);
  assert.ok(r.aliases > 20, `别名数量异常: ${r.aliases}`);
});

test('每个按钮文案都能被 MENU_TEXT_RE 命中（无死按钮）', () => {
  const r = checkCommandTable();
  assert.deepEqual(r.deadButtons, []);
});

test('每个别名的中文菜单文本都能被识别', () => {
  const miss = COMMANDS.flatMap((c) => c.alias).filter((a) => !MENU_TEXT_RE.test(a));
  assert.deepEqual(miss, []);
});

test('MENU_TEXT_RE 是完整锚定，避免子串误判', () => {
  assert.equal(MENU_TEXT_RE.test('延迟测试'), true);
  assert.equal(MENU_TEXT_RE.test('我要看延迟测试'), false);
  assert.equal(MENU_TEXT_RE.test('帮助我'), false);
});

test('setMyCommands 用的 command 都是合法 Telegram 命令名', () => {
  const bad = COMMANDS.filter((c) => !/^[a-z0-9_]{1,32}$/.test(c.cmd));
  assert.deepEqual(bad.map((c) => c.cmd), []);
});
