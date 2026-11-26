import fs from 'node:fs';

const DBF = '/tmp/test-latency-db2.json';
fs.writeFileSync(DBF, JSON.stringify({ users: {}, shorts: {}, codes: {}, speed: {}, cnres: {}, cnjobs: {} }));
process.env.BOT_TEST = '1';
process.env.DB_PATH = DBF;
process.env.BOT_TOKEN = '123:test';
process.env.CN_CTL = 'true';

const m = await import(new URL('../src/bot.mjs', import.meta.url).pathname);
let pass = 0, fail = 0;
const t = (name, ok, info) => { ok ? pass++ : fail++; console.log(`  ${ok ? 'PASS' : 'FAIL'} ${name}${ok || !info ? '' : ' :: ' + String(info).slice(0, 300)}`); };

const CID = 9001;
const subs = m.subsOf(CID);
m.setSubs(CID, [...subs, { name: 'zzz-report-test', url: 'https://example.com/sub', title: '测试订阅', code: 'rp01' }]);
// DB 的 codes/cnres 由 loadDB 按需补齐，测试里直接整体赋值
m.DB.codes = { ...(m.DB.codes || {}),
  rp01: { code: 'rp01', kind: 'sub', cid: CID, name: 'zzz-report-test', title: '测试订阅' } };
const entry = m.resolveCode('rp01');

const res = {
  ok: true, ts: Date.now(), alive: 2, dead: 2, id: 'job1',
  results: [
    { name: 'n1', delay: null, server: '2600:1f14:2716:4500::1', port: 8388 },
    { name: 'n2', delay: null, server: 'dead.example.com', port: 443 },
    { name: 'n3', delay: 143, server: 'ok.example.com', port: 443 },
    { name: 'n4', delay: 88, server: 'fast.example.com', port: 8443 },
  ],
};
const c = m.cnResultToSpeed(res, entry, {});
const p = m.speedReportPayload(CID, entry, c);
const text = p.text || '';
const btns = (p.reply_markup?.inline_keyboard || []).flat();

console.log('[1] 报告显示节点地址');
t('1a 可用节点带 地址:端口', text.includes('ok.example.com:443'));
t('1b 不可用节点带 地址:端口', text.includes('dead.example.com:443'));
t('1c 不可用节点列表可见', text.includes('n2'));
t('1d IPv6 地址也显示', text.includes('2600:1f14:2716:4500::1:8388') || text.includes('2600:1f14:2716:4500::1'));

console.log('[2] 测试完有删除按钮');
const del = btns.find((b) => /^sdeldead:/.test(b.callback_data || ''));
t('2a 存在删除不可用按钮', !!del, btns.map((b) => b.text).join(' | '));
t('2b 按钮显示不可用数量', del && /2/.test(del.text), del?.text);
t('2c 与重新测试按钮并存', btns.some((b) => /^speed:/.test(b.callback_data || '')));

console.log('[3] 无不可用时不出删除按钮');
const c2 = m.cnResultToSpeed({ ok: true, ts: Date.now(), alive: 1, dead: 0, results: [{ name: 'n3', delay: 100, server: 'a.example.com', port: 443 }] }, entry, {});
const p2 = m.speedReportPayload(CID, entry, c2);
const b2 = (p2.reply_markup?.inline_keyboard || []).flat();
t('3a 全可用时无删除按钮', !b2.some((b) => /^sdeldead:/.test(b.callback_data || '')), b2.map((b) => b.text).join(' | '));

console.log(`\n=== report: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
