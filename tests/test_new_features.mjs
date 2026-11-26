// 测试新功能：自建合集面板 / 测速选择器 / 彩色进度条 / 键盘按钮
process.env.BOT_TEST = '1';
process.env.DB_FILE = '/tmp/nf-test-db.json';
process.env.BOT_TOKEN = 'TEST-NO-SEND';
process.env.ALLOWED_IDS = '8599860611';
process.env.SUBSTORE_URL = 'http://127.0.0.1:18990';   // ← mock，禁止碰生产 8789
process.env.PUBLIC_BASE = 'https://sub4.haohannb.cc.cd';
process.env.SHORT_BASE = 'https://haohannb.cc.cd';
import fs from 'node:fs';

fs.writeFileSync('/tmp/nf-test-db.json', JSON.stringify({
  users: { '8599860611': [
    { name: 'tg1-t1', url: 'https://x.com/1', title: 'Test Sub 1', code: 'c1',
      flow: { ok: true, nodes: 10, total: 100 * 1024**3, upload: 85 * 1024**3, download: 5 * 1024**3, expire: Math.floor(Date.now()/1000) + 86400 * 5 } },
    { name: 'tg1-t2', url: 'https://x.com/2', title: 'Test Sub 2', code: 'c2',
      flow: { ok: true, nodes: 20, total: 100 * 1024**3, upload: 30 * 1024**3, expire: Math.floor(Date.now()/1000) + 86400 * 200 } },
    { name: 'tg1-single', url: '', title: '单节点合集', code: 'c3', bundle: true,
      nodes: ['vless://a@us1.x.com:443#n1', 'vmess://eyJhZGQiOiJqcDEueC5jb20ifQ==#n2', 'ss://YWVzOnB3@hk1.x.com:8388#n3'],
      flow: { ok: true, nodes: 3 } },
  ] },
  shorts: {}, codes: {
    c1: { code: 'c1', kind: 'sub', cid: '8599860611', name: 'tg1-t1', title: 'Test Sub 1' },
    c2: { code: 'c2', kind: 'sub', cid: '8599860611', name: 'tg1-t2', title: 'Test Sub 2' },
    c3: { code: 'c3', kind: 'sub', cid: '8599860611', name: 'tg1-single', title: '单节点合集' },
  },
}));

const m = await import(new URL('../bot.mjs', import.meta.url).pathname);
const cid = '8599860611';
let pass = 0, fail = 0;
const ck = (c, l) => { if (c) { pass++; console.log('  ✅', l); } else { fail++; console.log('  ❌', l); } };

console.log('=== 1. 底部键盘 ===');
const kb = m.MAIN_KEYBOARD.keyboard.flat().map(b => b.text);
ck(kb.length === 14, `14 个按钮 (实际 ${kb.length})`);
ck(kb.includes('📦 订阅列表'), '有「订阅列表」按钮');
ck(kb.includes('🔄 更新所有'), '有「更新所有」按钮');
ck(kb.includes('🛡 去广告'), '有「去广告」按钮');
ck(kb.includes('🚦 分流规则'), '有「分流规则」按钮');
ck(kb.includes('🧩 格式列表'), '有「格式列表」按钮');
ck(m.MAIN_KEYBOARD.resize_keyboard === true, '自适应大小设置');
ck(m.MAIN_KEYBOARD.input_field_placeholder, '输入框提示文案');

console.log('\n=== 2. 自建合集面板 ===');
const bp = m.bundlePanelText(cid);
ck(bp.text.includes('自建合集'), '标题正确');
ck(bp.text.includes('3'), '显示节点数');
ck(bp.reply_markup.inline_keyboard.flat().some(b => b.text.includes('节点清单')), '有节点清单按钮');
ck(bp.reply_markup.inline_keyboard.flat().some(b => b.text.includes('删除合集')), '有删除按钮');
// 验证没有 del: 前缀（应为 lf:list:delbundle）
ck(!bp.reply_markup.inline_keyboard.flat().some(b => /^del:/.test(b.callback_data)), '无未处理的 del: 回调');

console.log('\n=== 3. 测速选择器 ===');
const sp = m.speedPickerText(cid);
if (m.mihomoAvailable()) {
  ck(sp.text.includes('延迟测试'), '标题正确');
  ck(sp.text.includes('选一个订阅开始延迟测试') || sp.text.includes('只测该订阅'), '说明只测选定订阅');
  const spBtns = sp.reply_markup.inline_keyboard.flat();
  ck(spBtns.some(b => /^speed:/.test(b.callback_data)), '有测速按钮');
  ck(spBtns.filter(b => /^speed:/.test(b.callback_data)).length === 3, '列出全部 3 个订阅供选');
} else {
  ck(sp.text.includes('测速内核未部署'), '无内核时优雅降级（沙箱预期行为）');
  console.log('  ℹ️  沙箱无 mihomo，测速选择器完整测试需在 VPS 运行');
}

console.log('\n=== 4. 彩色进度条 ===');
const barLow = m.bar(30), barMid = m.bar(60), barHigh = m.bar(75), barCrit = m.bar(95);
ck(barLow.startsWith('🟢'), '30% 绿色');
ck(barMid.startsWith('🟡'), '60% 黄色');
ck(barHigh.startsWith('🟠'), '75% 橙色');
ck(barCrit.startsWith('🔴'), '95% 红色');
ck(barLow.includes('█') && barLow.includes('░'), '含填充与空白字符');

console.log('\n=== 5. 列表配色 ===');
const lp = await m.listPagePayload(m.DB.users[cid], cid, 1);
// 列表条目改为内联按钮，状态圆点在按钮文字上（非文本正文）。
const _btnTexts = ((JSON.stringify(lp.reply_markup || {}).match(/"text":"[^"]*"/g) || []).join(' '));
// 第一个订阅 5 天后到期且用量 90% → 应有红色标记
ck(_btnTexts.includes('🔴') && /🔴#1 Test Sub 1/.test(_btnTexts), '高用量/临期项有红色标记');
// 第二个订阅正常 → 不应有红色
ck(/🟢#2 Test Sub 2/.test(_btnTexts), '正常订阅无红色标记');

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
