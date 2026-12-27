// 延迟测试回归：唯一的延迟测试 = 国内实测（手机侧），VPS 不再自测，也没有「中国侧」这个说法
process.env.BOT_TEST = '1';
process.env.DB_FILE = '/tmp/test-latency-db.json';
process.env.BOT_TOKEN = process.env.BOT_TOKEN || 'TEST';
process.env.ALLOWED_IDS = '8599860611';
process.env.CN_CTL = '/bin/true';       // 让 cnAvailable() 判为已部署
import fs from 'node:fs';
fs.writeFileSync('/tmp/test-latency-db.json', JSON.stringify({ users: {}, shorts: {}, codes: {}, speed: {}, cnres: {}, cnjobs: {} }));
const m = await import(new URL('../src/bot.mjs', import.meta.url).pathname);
const src = fs.readFileSync(new URL('../src/bot.mjs', import.meta.url).pathname, 'utf8');

let pass = 0, fail = 0;
const t = (name, ok, extra) => {
  if (ok) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra === undefined ? '' : '::', typeof extra === 'string' ? extra.slice(0, 300) : extra); }
};

console.log('[1] 按钮文案统一为「延迟测试」');
t('1a 订阅详情按钮叫延迟测试', /text: '📶 延迟测试', callback_data: `speed:/.test(src));
t('1b 不再有「节点测速」按钮文案', !/text: '⚡ 节点测速'/.test(src));
t('1c 底部键盘含延迟测试', /'📶 延迟测试'/.test(src));
t('1d 文字消息「延迟测试」可选订阅', /延迟测试|节点测速|测速/.test(src));

console.log('[2] 延迟测试由本地 mihomo 内核直测（2026-10-30 架构）');
t('2a runSpeedFlow 接入手机队列 cnSubmit（本机网络实测）', /async function runSpeedFlow[\s\S]{0,1200}cnSubmit/.test(src));
// 2026-11-29：默认路径是手机队列，量程要包住整段（含 VPS 兜底分支）
t('2b runSpeedFlow 在缺内核时优雅提示', /async function runSpeedFlow[\s\S]{0,4000}mihomoAvailable/.test(src));

console.log('[3] 实测结果 → 报告适配');
const res = {
  ts: Date.now(), ok: true, alive: 2, dead: 1,
  results: [
    { name: 'n1', delay: 320, server: 'a.example.com', port: 443 },
    { name: 'n2', delay: null, server: 'b.example.com', port: 8388 },
    { name: 'n3', delay: 88, server: 'c.example.com', port: 443 },
  ],
};
const c = m.cnResultToSpeed(res, { kind: 'sub', code: 'x1', title: 'T' });
t('3a 存活 2 个按延迟升序', c.ok.length === 2 && c.ok[0].delay === 88);
t('3b 不可用 1 个', c.dead.length === 1 && c.dead[0].server === 'b.example.com');
t('3c count/total 对齐', c.count === 3 && c.total === 3);
t('3d 标记为国内实测结果', c.cn === true);

console.log('[4] 报告渲染不抛错且显示国内口径');
let payload;
try { payload = m.speedReportPayload('1', { kind: 'sub', code: 'x1', title: 'T', name: 'T' }, c); } catch (e) { payload = { text: 'THROW ' + e.message }; }
t('4a 渲染成功', !/THROW/.test(payload.text || ''), payload.text);
t('4b 有延迟数值', /88/.test(payload.text || ''));
t('4c 按钮含重新测试', JSON.stringify(payload.reply_markup || {}).includes('重新测试'), JSON.stringify(payload.reply_markup));

console.log('[5] speedResultOf 优先读国内实测结果');
const orig = m.DB.cnres;
m.DB.cnres = { 'cn_x1': { ...res, title: 'T' } };
m.DB.cnjobs = { 'cn_x1': { snapshot: ['vless://uuid@a.example.com:443?type=tcp#n1'] } };
const got = m.speedResultOf('x1');
t('5a 读到国内实测结果', got && got.cn === true && got.ok.length === 2);
t('5b 按 server:port 回填原文', /vless:\/\/uuid@a\.example\.com:443/.test(got.ok.find((r) => r.server === 'a.example.com').orig || ''));
m.DB.cnres = orig;

console.log('[6] 报告里不再单列复测按钮');
t('6a 无 cnretest 按钮推送', !/rows\.push\(\[\{ text: label, callback_data: `cnretest:/.test(src));

console.log('[7] 用户界面不再出现「中国侧」字样');
const uiLines = src.split('\n').filter((ln) => !ln.trimStart().startsWith('//'));
const cnHits = uiLines.filter((ln) => /中国侧/.test(ln));
t('7a 无中国侧文案', cnHits.length === 0, cnHits.slice(0, 3).join(' | '));
t('7b 旧 cnretest 回调并入延迟测试', /op === 'cnretest'.*runSpeedFlow/.test(src));

console.log(`\n=== latency: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
