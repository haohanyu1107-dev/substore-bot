// 面板「👥 授权管理 / ♻️ 撤销删除」按钮 + 回收站功能回归测试
// 覆盖：面板按钮 / 文字触发 / 回收站存取 / 恢复流程 / 权限控制
//
// ⚠️ 安全纪律（2026-10-01 事故教训）：
//   ① mock Sub-Store（18990）+ mock Telegram API，任何写操作不落到生产；
//   ② 测试名带 zzz-test 前缀。
process.env.BOT_TEST = '1';
process.env.DB_FILE = '/tmp/panel-auth-undo-test-db.json';
process.env.BOT_TOKEN = 'TEST-FAKE-TOKEN';
process.env.ALLOWED_IDS = '8599860611';
process.env.SUBSTORE_URL = 'http://127.0.0.1:18990';
process.env.PUBLIC_BASE = 'https://sub4.haohannb.cc.cd';
process.env.SHORT_BASE = 'https://haohannb.cc.cd';
import fs from 'node:fs';

// ── mock：18990（Sub-Store）+ telegram api ──
const origFetch = globalThis.fetch;
const SENT = [];
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.includes(':18990')) {
    return {
      ok: true, status: 200,
      json: async () => ({ status: 'success', data: [] }),
      text: async () => 'proxies:\n  - {name: mock, type: ss, server: mock.example.com, port: 1}',
    };
  }
  if (u.includes('api.telegram.org')) {
    let payload = {};
    try { payload = JSON.parse(init?.body || '{}'); } catch {}
    SENT.push({ method: u.split('/').pop(), payload });
    return { ok: true, json: async () => ({ ok: true, result: { message_id: 100 + SENT.length } }) };
  }
  return origFetch(url, init);
};

const cid = '8599860611';
const TEST_SUB = {
  name: 'zzz-test-undo-sub-01', url: 'https://example.com/zzz-test',
  title: '测试订阅', code: 'zzu001',
  flow: { ok: true, nodes: 5, total: 100 * 1024**3, upload: 10 * 1024**3 },
};
fs.writeFileSync('/tmp/panel-auth-undo-test-db.json', JSON.stringify({
  users: { [cid]: [TEST_SUB] },
  shorts: {}, codes: {
    zzu001: { code: 'zzu001', kind: 'sub', cid, name: TEST_SUB.name, title: TEST_SUB.title },
  },
  trash: [],
}));

// 复制 bot.mjs → 临时文件，追加内部函数导出（不改动源文件）
// 2026-10-25：原来读的是 ../src/bot.mjs（10 月 3 日的陈旧副本），
// 导致这两个测试一直在测旧代码、假绿。改读真正的 bot.mjs。
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const tmpBot = path.join(os.tmpdir(), `bot-panel-undo-${process.pid}.mjs`);
fs.writeFileSync(tmpBot, fs.readFileSync(path.join(here, '..', 'bot.mjs'))); // copy→write：tmpfs 上 copy 出来的文件再 append 会 EACCES

/// 2026-11-08：复制 bot.mjs 的相对 import 依赖，否则 ERR_MODULE_NOT_FOUND
const BOT_DEPS = ['mini-api.mjs', 'qr.mjs', 'compat_node.mjs', 'ai_probe.mjs'];
for (const dep of BOT_DEPS) {
  const depSrc = path.join(here, '..', dep);
  const dst = path.join(os.tmpdir(), dep);
  try { if (fs.existsSync(dst)) fs.unlinkSync(dst); } catch {}
  fs.writeFileSync(dst, fs.readFileSync(depSrc));
}
fs.appendFileSync(tmpBot, '\nexport { pushTrash, restoreFromTrash };\n');

const m = await import(tmpBot);

let pass = 0, fail = 0;
const t = (name, cond, extra) => {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra !== undefined ? ':: ' + String(extra).slice(0, 220) : ''); }
};
const lastSent = () => SENT[SENT.length - 1];

// ── [1] 面板按钮 ──
console.log('\n[1] 面板按钮');
{
  const kb = m.MAIN_KEYBOARD.keyboard.flat().map(b => b.text);
  t('1a 含「👥 授权管理」', kb.includes('👥 授权管理'), kb);
  t('1b 含「♻️ 撤销删除」', kb.includes('♻️ 撤销删除'), kb);
  t('1c 原按钮保留（订阅列表/单节点合集/测速/帮助）',
    kb.includes('📦 订阅列表') && kb.includes('🧩 单节点合集') && kb.includes('📶 延迟测试') && kb.includes('❓ 帮助菜单'), kb);
}

// ── [2] 文字触发 ──
console.log('\n[2] 文字触发');
{
  SENT.length = 0;
  await m.handleMessage({ chat: { id: cid }, text: '授权管理' });
  await new Promise(r => setTimeout(r, 60));
  const authMsg = SENT.filter(x => x.method === 'sendMessage').pop();
  t('2a 「授权管理」→ 授权面板', !!authMsg && /授权管理/.test(authMsg.payload.text || ''), authMsg?.payload?.text?.slice(0, 80));

  SENT.length = 0;
  await m.handleMessage({ chat: { id: cid }, text: '撤销删除' });
  await new Promise(r => setTimeout(r, 60));
  const undoMsg = SENT.filter(x => x.method === 'sendMessage').pop();
  t('2b 「撤销删除」→ 回收站面板（空态）', !!undoMsg && /回收站为空/.test(undoMsg.payload.text || ''), undoMsg?.payload?.text?.slice(0, 80));
}

// ── [3] 删除 → 进回收站 ──
console.log('\n[3] 删除进回收站');
{
  // 模拟点击「确认删除」回调：delok:<code>
  SENT.length = 0;
  const q = { id: 'q1', data: 'delok:zzu001', message: { chat: { id: cid }, message_id: 1 } };
  await m.handleCallback(q);
  await new Promise(r => setTimeout(r, 60));
  const trash = m.DB.trash || [];
  t('3a 删除后回收站有记录', trash.length === 1 && trash[0].sub.name === TEST_SUB.name, JSON.stringify(trash.map(x => x.sub?.name)));
  t('3b 订阅已从列表移除', !(m.DB.users[cid] || []).some(s => s.name === TEST_SUB.name));
  t('3c 快照含原 code', trash[0]?.code === 'zzu001', trash[0]?.code);

  SENT.length = 0;
  await m.handleMessage({ chat: { id: cid }, text: '撤销删除' });
  await new Promise(r => setTimeout(r, 60));
  const panel = SENT.filter(x => x.method === 'sendMessage').pop();
  t('3d 回收站面板显示 1 条', !!panel && /回收站/.test(panel.payload.text || '') && /测试订阅/.test(panel.payload.text || ''), panel?.payload?.text?.slice(0, 120));
  const btns = panel?.payload?.reply_markup?.inline_keyboard?.flat() || [];
  t('3e 含恢复按钮', btns.some(b => /^↩️ 恢复/.test(b.text)), btns.map(b => b.text));
}

// ── [4] 恢复 ──
console.log('\n[4] 恢复流程');
{
  const tid = (m.DB.trash || [])[0]?.id;
  SENT.length = 0;
  const q = { id: 'q2', data: `undo:do:${tid}`, message: { chat: { id: cid }, message_id: 1 } };
  await m.handleCallback(q);
  await new Promise(r => setTimeout(r, 80));
  t('4a 订阅已恢复', (m.DB.users[cid] || []).some(s => s.name === TEST_SUB.name), (m.DB.users[cid] || []).map(s => s.name));
  t('4b 回收站已清空', (m.DB.trash || []).length === 0);
  const restored = (m.DB.users[cid] || []).find(s => s.name === TEST_SUB.name);
  t('4c 原短码复用', restored?.code === 'zzu001' && !!m.DB.codes?.['zzu001'], { code: restored?.code, hasCode: !!m.DB.codes?.['zzu001'] });
}

// ── [5] 边界 ──
console.log('\n[5] 边界');
{
  // 5a 重复恢复（不存在的 id）
  const r = await m.restoreFromTrash(cid, 'nonexistent-id');
  t('5a 无效 id → 恢复失败', r.ok === false, r);

  // 5b 同名冲突：手动往 trash 塞一条与现有订阅同名的
  m.DB.trash = m.DB.trash || [];
  m.DB.trash.push({ id: 'conflict-1', cid, sub: { ...TEST_SUB }, code: '', at: Date.now() });
  const r2 = await m.restoreFromTrash(cid, 'conflict-1');
  t('5b 同名冲突 → 拒绝恢复', r2.ok === false && /同名/.test(r2.why || ''), r2);

  // 5c 过期清理：塞一条 40 天前的
  m.DB.trash.push({ id: 'old-1', cid, sub: { name: 'zzz-test-old', url: 'x', code: '' }, code: '', at: Date.now() - 40 * 86400 * 1000 });
  const list = m.trashOf(cid);
  t('5c 过期记录不显示（40 天前）', !list.some(x => x.id === 'old-1'), list.map(x => x.id));
}

// ── [6] 权限 ──
console.log('\n[6] 权限控制');
{
  const src = fs.readFileSync(new URL('../bot.mjs', import.meta.url).pathname, 'utf8');
  t('6a 授权管理仅管理员', /仅管理员可查看授权管理/.test(src));
  t('6b undo 回调有授权检查', /if \(op === 'undo'\) \{\n    if \(!allowed\(cid\)\)/.test(src));
}

console.log(`\n=== panel auth+undo: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
