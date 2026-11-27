// 自建合集面板「⚡ 测速 / 🔄 更新」按钮回归测试
// 覆盖：面板按钮渲染 / bspeed 回调 / bupdate 回调 / 测速合集兜底 / 报告返回键
//
// ⚠️ 安全纪律（2026-10-01 事故教训，同 e2e_bundle_safe.mjs）：
//   ① 测试合集名必须带 zzz-test 前缀，绝不能用 tg<cíd>-single 等与生产撞名的名字
//      （bupdate 会 DELETE+POST Sub-Store，撞名 = 覆盖生产数据）；
//   ② 本测试把 SUBSTORE_URL 指向 mock（127.0.0.1:18990），拦截一切写操作，
//      绝不落到生产 8789。
process.env.BOT_TEST = '1';
process.env.DB_FILE = '/tmp/bundle-btn-test-db.json';
process.env.BOT_TOKEN = 'TEST-FAKE-TOKEN';
process.env.ALLOWED_IDS = '8599860611';
process.env.SUBSTORE_URL = 'http://127.0.0.1:18990';   // ← mock，不碰生产 8789
process.env.PUBLIC_BASE = 'https://sub4.haohannb.cc.cd';
process.env.SHORT_BASE = 'https://haohannb.cc.cd';
import fs from 'node:fs';

// ── mock Sub-Store：拦截所有 18990 调用（含写操作），防止测试数据落到生产 ──
const origFetch = globalThis.fetch;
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
    return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) };
  }
  return origFetch(url, init);
};

const cid = '8599860611';
const TEST_BUNDLE_NAME = `zzz-test-single-${Date.now()}`;   // 唯一测试名，绝不撞生产
const bundleNodes = [
  'vless://e0c2f334-30e4-4413-ac9b-071a85db3ad5@us1.example.com:443?encryption=none&security=tls&type=tcp#node-1',
  'vless://e0c2f334-30e4-4413-ac9b-071a85db3ad5@us2.example.com:443?encryption=none&security=tls&type=tcp#node-2',
];
fs.writeFileSync('/tmp/bundle-btn-test-db.json', JSON.stringify({
  users: { [cid]: [
    { name: TEST_BUNDLE_NAME, url: '', title: '测试合集', code: 'bnd001', bundle: true,
      nodes: bundleNodes, flow: { ok: true, nodes: 2 }, ts: Date.now() },
  ] },
  shorts: {}, codes: {
    bnd001: { code: 'bnd001', kind: 'sub', cid, name: TEST_BUNDLE_NAME, title: '测试合集' },
  },
}));

const m = await import(new URL('../bot.mjs', import.meta.url).pathname);

let pass = 0, fail = 0;
const t = (name, cond, extra) => {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra !== undefined ? ':: ' + String(extra).slice(0, 200) : ''); }
};

// 捕获 console.error 判断逻辑是否抛错（tgCall 失败不算）
const errors = [];
const origErr = console.error;
console.error = (...args) => { errors.push(args.join(' ')); };

async function click(data) {
  errors.length = 0;
  const q = {
    id: 'fake-cb-id',
    data,
    message: { chat: { id: cid }, message_id: 999 },
  };
  let threw = null;
  try { await m.handleCallback(q); } catch (e) { threw = e; }
  const logicErr = errors.filter(e => !/tg (editMessageText|answerCallbackQuery|sendMessage)/.test(e));
  return { threw, logicErr };
}

// ── [1] 面板按钮渲染 ──
console.log('\n[1] 面板按钮渲染');
{
  const panel = m.bundlePanelText(cid);
  const btns = panel.reply_markup.inline_keyboard.flat().map(b => b.text);
  t('1a 含「⚡ 测速」按钮', btns.includes('⚡ 延迟测试'), btns);
  t('1b 含「🔄 更新」按钮', btns.includes('🔄 更新'), btns);
  const callbacks = panel.reply_markup.inline_keyboard.flat().map(b => b.callback_data);
  t('1c 测速指向 lf:list:bspeed', callbacks.includes('lf:list:bspeed'), callbacks);
  t('1d 更新指向 lf:list:bupdate', callbacks.includes('lf:list:bupdate'), callbacks);
}

// ── [2] bspeed 回调（沙箱无 mihomo → 优雅降级）──
console.log('\n[2] bspeed 回调');
{
  const r = await click('lf:list:bspeed');
  t('2a 不抛异常', !r.threw, r.threw && r.threw.message);
  t('2b 无逻辑错误', r.logicErr.length === 0, r.logicErr);
}

// ── [3] bupdate 回调 ──
console.log('\n[3] bupdate 回调');
{
  const r = await click('lf:list:bupdate');
  t('3a 不抛异常', !r.threw, r.threw && r.threw.message);
  t('3b 无逻辑错误', r.logicErr.length === 0, r.logicErr);
  // 节点数应保持
  const b = m.bundleOf(cid);
  t('3c 合集节点数保持', b.nodes.length === 2, b.nodes.length);
}

// ── [4] 测速合集兜底（speedTestEntry 对 bundle）──
console.log('\n[4] 测速合集兜底');
{
  const src = fs.readFileSync(new URL('../bot.mjs', import.meta.url).pathname, 'utf8');
  t('4a 兜底代码存在（sub0?.bundle）', src.includes('sub0?.bundle && sub0.nodes?.length'));
  t('4b 用 clashYamlFromNodes 构造', src.includes("const y = clashYamlFromNodes(parseNodes(sub0.nodes.join('\\n')));"));
}

// ── [5] speedReportPayload 返回键（合集）──
console.log('\n[5] 报告返回键');
{
  const c = {
    title: '单节点合集', total: 2, count: 2, dropped: 0, truncated: 0, elapsed: 1200,
    ok: [{ rawname: 'node-1', delay: 88, server: 'us1.example.com', port: 443 }],
    dead: [{ rawname: 'node-2', server: 'us2.example.com', port: 443 }],
  };
  const entry = { kind: 'sub', cid, name: TEST_BUNDLE_NAME, code: 'bnd001', title: '测试合集', bundle: true };
  const payload = m.speedReportPayload(cid, entry, c);
  const rows = payload.reply_markup.inline_keyboard;
  const flat = rows.flat();
  // 2026-10-25：旧按钮「🧹 清理合集死节点」已统一换成「🗑 删除不可用 N」
  // （合集真删、远程订阅写精确排除名单），旧回调 sclean 保留兼容历史消息。
  t('5a 含「删除不可用」按钮', flat.some(b => /删除不可用/.test(b.text)), flat.map(b => b.text));
  t('5b 返回键为「⬅️ 返回合集」→ lf:list:bundle', flat.some(b => b.text === '⬅️ 返回合集' && b.callback_data === 'lf:list:bundle'), flat.map(b => `${b.text}=${b.callback_data}`));
}

// ── [6] cleanDeadBundle 返回键（合集）──
console.log('\n[6] 清理后返回键');
{
  const src = fs.readFileSync(new URL('../bot.mjs', import.meta.url).pathname, 'utf8');
  t('6a 清理返回合集面板', src.includes("text: '⬅️ 返回合集', callback_data: 'lf:list:bundle' }]] },") || /已清理.*返回合集/s.test(src));
}

// ── [7] 空合集边界 ──
console.log('\n[7] 空合集边界');
{
  fs.writeFileSync('/tmp/bundle-btn-test-db.json', JSON.stringify({
    users: { [cid]: [
      { name: `tg${cid}-single`, url: '', title: '单节点合集', code: 'bnd001', bundle: true,
        nodes: [], flow: { ok: true, nodes: 0 }, ts: Date.now() },
    ] },
    shorts: {}, codes: {
      bnd001: { code: 'bnd001', kind: 'sub', cid, name: `tg${cid}-single`, title: '单节点合集' },
    },
  }));
  // 重载 DB（模块内 DB 已载入，直接改内存）
  m.DB.users[cid][0].nodes = [];
  const r1 = await click('lf:list:bspeed');
  t('7a 空合集 bspeed 不抛异常', !r1.threw, r1.threw && r1.threw.message);
  const r2 = await click('lf:list:bupdate');
  t('7b 空合集 bupdate 不抛异常', !r2.threw, r2.threw && r2.threw.message);
}

console.error = origErr;
console.log(`\n=== bundle buttons: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
