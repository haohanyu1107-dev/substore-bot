// 授权认证（申请-审批）单元测试
// 覆盖：默认拒绝 / 自助申请 / 管理员通知 / 一键批准 / 拒绝 / 收回 / 订阅链接联动
process.env.BOT_TEST = '1';
process.env.DB_FILE = '/tmp/auth-test-db.json';
process.env.BOT_TOKEN = 'TEST:TOKEN';
process.env.ALLOWED_IDS = '8599860611';          // 管理员
import fs from 'node:fs';
fs.writeFileSync('/tmp/auth-test-db.json', JSON.stringify({ users: {}, shorts: {}, codes: {} }));

// ── mock Telegram API：把所有出站请求记下来，便于断言 ──
const SENT = [];
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.includes('api.telegram.org')) {
    const method = u.split('/').pop();
    let payload = {};
    try { payload = JSON.parse(init?.body || '{}'); } catch { payload = {}; }
    SENT.push({ method, payload });
    return { json: async () => ({ ok: true, result: { message_id: 100 + SENT.length } }) };
  }
  return { json: async () => ({ ok: true }), text: async () => '' };
};
const last = (m) => [...SENT].reverse().find(x => x.method === m);
const allTo = (m, cid) => SENT.filter(x => x.method === m && String(x.payload.chat_id) === String(cid));

const m = await import(new URL('../bot.mjs', import.meta.url).pathname);

let pass = 0, fail = 0;
const ck = (c, l) => { if (c) { pass++; console.log('  ✅', l); } else { fail++; console.log('  ❌', l); } };

const ADMIN = '8599860611';
const NEWBIE = '777888999';
const NEWBIE2 = '111222333';

console.log('\n【1】基础判定');
ck(m.ADMIN_IDS.includes(ADMIN), '管理员来自 ALLOWED_IDS');
ck(m.isAdmin(ADMIN) === true, 'isAdmin(管理员) = true');
ck(m.isAdmin(NEWBIE) === false, 'isAdmin(陌生人) = false');
ck(m.allowed(ADMIN) === true, '管理员天然放行');
ck(m.allowed(NEWBIE) === false, '陌生人默认拒绝');

console.log('\n【2】未授权用户发消息 → 看到申请入口（而不是被静默丢弃）');
SENT.length = 0;
await m.handleMessage({ chat: { id: NEWBIE }, from: { first_name: '小明', username: 'xiaoming' }, text: '/list' });
const gate = allTo('sendMessage', NEWBIE).pop();
ck(!!gate, '陌生人发消息有回复');
ck(/需要授权/.test(gate.payload.text), '文案说明需要授权');
const kb = gate.payload.reply_markup?.inline_keyboard?.flat() || [];
ck(kb.some(b => b.callback_data === 'auth:req'), '带「申请使用」按钮');
ck(!/订阅列表|流量/.test(gate.payload.text), '未泄露任何订阅数据');

console.log('\n【3】点「申请使用」→ 进待审批队列 + 通知管理员');
SENT.length = 0;
await m.handleAuthCallback(
  { id: 'q1', from: { first_name: '小明', username: 'xiaoming' }, message: { chat: { id: NEWBIE }, message_id: 5 } },
  NEWBIE, 5, 'req', [],
);
ck(!!m.authPendingOf(NEWBIE), '申请人进入 pending');
ck(m.authPendingOf(NEWBIE).name === '小明', '记下了申请人昵称');
ck(m.authPendingOf(NEWBIE).username === 'xiaoming', '记下了申请人 username');
const adminNote = allTo('sendMessage', ADMIN).pop();
ck(!!adminNote, '管理员收到通知');
ck(/新的使用申请/.test(adminNote.payload.text), '通知标题正确');
ck(adminNote.payload.text.includes(NEWBIE), '通知里带申请人 ID');
const ab = adminNote.payload.reply_markup?.inline_keyboard?.flat() || [];
ck(ab.some(b => b.callback_data === `auth:ok:${NEWBIE}`), '通知带「批准」按钮');
ck(ab.some(b => b.callback_data === `auth:no:${NEWBIE}`), '通知带「拒绝」按钮');
ck(m.allowed(NEWBIE) === false, '申请中仍是未授权状态');

console.log('\n【4】重复点申请 → 不重复入队、不重复打扰管理员');
SENT.length = 0;
await m.handleAuthCallback(
  { id: 'q2', from: { first_name: '小明' }, message: { chat: { id: NEWBIE }, message_id: 5 } },
  NEWBIE, 5, 'req', [],
);
ck(allTo('sendMessage', ADMIN).length === 0, '第二次点击不再通知管理员');
ck(m.authPendingList().length === 1, '队列里仍只有 1 条');

console.log('\n【5】管理员一键批准');
SENT.length = 0;
await m.handleAuthCallback(
  { id: 'q3', from: { first_name: '管理员' }, message: { chat: { id: ADMIN }, message_id: 9 } },
  ADMIN, 9, 'ok', [NEWBIE],
);
ck(m.allowed(NEWBIE) === true, '批准后立刻可用了');
ck(!m.authPendingOf(NEWBIE), '已从待审批移除');
ck(!!m.authStore().approved[NEWBIE], '进入已授权名单');
ck(m.authStore().approved[NEWBIE].by === ADMIN, '记录了批准人');
const notify = allTo('sendMessage', NEWBIE).pop();
ck(!!notify && /已获授权/.test(notify.payload.text), '申请人收到批准通知');
ck(/已授权/.test(last('editMessageText').payload.text), '管理员面板已刷新');

console.log('\n【6】批准后正常使用');
SENT.length = 0;
await m.handleMessage({ chat: { id: NEWBIE }, text: '/list' });
const listMsg = allTo('sendMessage', NEWBIE).pop();
ck(!!listMsg && !/需要授权/.test(listMsg.payload.text), '不再看到授权门槛');

console.log('\n【7】拒绝流程');
SENT.length = 0;
await m.handleMessage({ chat: { id: NEWBIE2 }, from: { first_name: '路人' }, text: '/start' });
await m.handleAuthCallback(
  { id: 'q4', from: { first_name: '路人' }, message: { chat: { id: NEWBIE2 }, message_id: 7 } },
  NEWBIE2, 7, 'req', [],
);
ck(!!m.authPendingOf(NEWBIE2), '第二个申请人入队');
SENT.length = 0;
await m.handleAuthCallback(
  { id: 'q5', from: { first_name: '管理员' }, message: { chat: { id: ADMIN }, message_id: 9 } },
  ADMIN, 9, 'no', [NEWBIE2],
);
ck(m.allowed(NEWBIE2) === false, '拒绝后仍不可用');
ck(!m.authPendingOf(NEWBIE2), '已从待审批移除');
ck(!m.authStore().approved[NEWBIE2], '不在已授权名单');
ck(/未通过/.test(allTo('sendMessage', NEWBIE2).pop().payload.text), '申请人收到拒绝通知');

console.log('\n【8】普通用户不能审批（越权防护）');
SENT.length = 0;
await m.handleMessage({ chat: { id: NEWBIE2 }, from: { first_name: '路人' }, text: '/auth' });
ck(!/授权管理/.test(allTo('sendMessage', NEWBIE2).pop().payload.text), '未授权者看不到管理面板');
SENT.length = 0;
await m.handleAuthCallback(
  { id: 'q6', from: { first_name: '路人' }, message: { chat: { id: NEWBIE2 }, message_id: 7 } },
  NEWBIE2, 7, 'ok', [NEWBIE],
);
ck(/仅管理员/.test(last('answerCallbackQuery').payload.text), '非管理员点批准被拒');
ck(m.allowed(NEWBIE2) === false, '越权操作没有生效');

console.log('\n【9】收回授权');
SENT.length = 0;
await m.handleAuthCallback(
  { id: 'q7', from: { first_name: '管理员' }, message: { chat: { id: ADMIN }, message_id: 9 } },
  ADMIN, 9, 'rev', [NEWBIE],
);
ck(m.allowed(NEWBIE) === false, '收回后立即失效');
ck(/收回/.test(allTo('sendMessage', NEWBIE).pop().payload.text), '被收回者收到通知');

console.log('\n【10】被收回后：机器人拒绝 + 订阅链接同步失效');
SENT.length = 0;
await m.handleMessage({ chat: { id: NEWBIE }, text: '/list' });
ck(/需要授权/.test(allTo('sendMessage', NEWBIE).pop().payload.text), '机器人恢复门槛提示');
const g = m.guardSubRequest({ headers: { 'user-agent': 'clash-verge/v1.7.2' }, socket: { remoteAddress: '1.2.3.4' } }, { cid: NEWBIE, code: 'abc' }, 'Clash');
ck(g && g.code === 403, '订阅下载被 403 拦截');
ck(/unauthorized/.test(g.msg), '拦截原因明确');
const g2 = m.guardSubRequest({ headers: { 'user-agent': 'clash-verge/v1.7.2' }, socket: { remoteAddress: '1.2.3.4' } }, { cid: ADMIN, code: 'xyz' }, 'Clash');
ck(g2 === null, '管理员自己的订阅不受影响');

console.log('\n【11】管理员面板内容');
SENT.length = 0;
await m.handleMessage({ chat: { id: ADMIN }, text: '/auth' });
const panel = allTo('sendMessage', ADMIN).pop();
ck(/授权管理/.test(panel.payload.text), '面板标题');
ck(/待审批/.test(panel.payload.text) && /已授权/.test(panel.payload.text), '显示两个计数');
ck((panel.payload.reply_markup?.inline_keyboard || []).length > 0, '带操作按钮');

console.log('\n【12】命令式审批 /auth approve|revoke');
SENT.length = 0;
await m.handleMessage({ chat: { id: NEWBIE2 }, from: { first_name: '路人' }, text: '/start' });
await m.handleAuthCallback(
  { id: 'q8', from: { first_name: '路人' }, message: { chat: { id: NEWBIE2 }, message_id: 7 } },
  NEWBIE2, 7, 'req', [],
);
SENT.length = 0;
await m.handleMessage({ chat: { id: ADMIN }, text: `/auth approve ${NEWBIE2}` });
ck(m.allowed(NEWBIE2) === true, '/auth approve 生效');
await m.handleMessage({ chat: { id: ADMIN }, text: `/auth revoke ${NEWBIE2}` });
ck(m.allowed(NEWBIE2) === false, '/auth revoke 生效');

console.log('\n【13】持久化：授权名单内存结构就绪（BOT_TEST 下不落盘，属安全设计）');
// BOT_TEST=1 时 persist() 只标脏、不写盘（防止测试污染真实库），
// 因此这里验证内存中的 DB.auth 结构正确，而非检查磁盘文件。
await new Promise(r => setTimeout(r, 100));
ck(!!m.DB.auth, 'DB.auth 结构存在');
ck(m.DB.auth && !!m.DB.auth.approved, 'approved 结构存在');
ck(m.DB.auth && m.DB.auth.pending !== undefined, 'pending 结构存在');
ck(m.allowed(NEWBIE2) === false, 'revoke 后不在内存授权名单');

console.log('\n【14】键盘与命令菜单');
const kbFlat = m.MAIN_KEYBOARD.keyboard.flat().map(b => b.text);
ck(kbFlat.length === 14, `底部键盘 14 个按钮 (实际 ${kbFlat.length})`);
ck(kbFlat.includes('🔐 订阅安全'), '底部键盘含「订阅安全」');
// 「授权管理」已从常驻键盘移除（管理员功能不占位），改由 /auth 命令或文字「授权管理」触发
SENT.length = 0;
await m.handleMessage({ chat: { id: ADMIN }, text: '授权管理' });
const authPanel = allTo('sendMessage', ADMIN).pop();
ck(/授权管理/.test(authPanel?.payload?.text || ''), '文字「授权管理」仍可打开面板（管理员）');
SENT.length = 0;
await m.handleMessage({ chat: { id: NEWBIE2 }, text: '授权管理' });
const denied = allTo('sendMessage', NEWBIE2).pop();
ck(!/授权管理/.test(denied?.payload?.text || ''), '非管理员看不到面板');

console.log(`\n总计: ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
