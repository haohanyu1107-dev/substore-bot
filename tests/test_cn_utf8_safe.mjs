// 延迟测试报告 UTF-8 安全回归（2026-11-30）
// 背景：节点名里带 emoji（📊 ⏳ 国旗）时，short() 按 UTF-16 码元截断会把代理对
// 切成两半 → 孤立代理项 → JSON 序列化成非法 UTF-8 → Telegram 回
// "Bad Request: text must be encoded in UTF-8"，整条报告发不出去。
// 本测试用真实炸过的节点名做边界截断，守住「报告永远是合法 UTF-8」。
process.env.BOT_TEST = '1';
process.env.DB_FILE = '/tmp/test-cn-utf8-db.json';
process.env.BOT_TOKEN = process.env.BOT_TOKEN || 'TEST';
process.env.ALLOWED_IDS = '8599860611';
process.env.CN_CTL = '/bin/true';
import fs from 'node:fs';

fs.writeFileSync('/tmp/test-cn-utf8-db.json', JSON.stringify({ users: {}, shorts: {}, codes: {}, speed: {}, cnres: {}, cnjobs: {} }));
const m = await import(new URL('../src/bot.mjs', import.meta.url).pathname);

let pass = 0, fail = 0;
const t = (name, ok, extra) => {
  if (ok) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, '::', extra === undefined ? '' : String(extra).slice(0, 300)); }
};

// 孤立代理项计数
function loneSurrogates(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xD800 && c <= 0xDBFF) {
      const nx = s.charCodeAt(i + 1);
      if (!(nx >= 0xDC00 && nx <= 0xDFFF)) n++;
    } else if (c >= 0xDC00 && c <= 0xDFFF) {
      const pv = s.charCodeAt(i - 1);
      if (!(pv >= 0xD800 && pv <= 0xDBFF)) n++;
    }
  }
  return n;
}
const utf8Ok = (s) => Buffer.from(s, 'utf8').toString('utf8') === s;

// 这些名字是线上真的把报告炸掉的（📊 正好落在 24 字符截断点上）
const NAMES = [
  'SG-Oracle-tuic 500.00GB📊 35Days⏳',
  'SG-Oracle-tuic 993.99GB📊 36Days⏳',
  'SG-Oraclearm--Hy2 10.00TB📊',
  'US-Racknerd-tuic 1.97TB📊',
  '🇭🇰 香港-HKT-01 家宽-IEPL 1000M',
  '🇯🇵 日本-Tokyo-Premium-BGP 500M',
];
const snap = NAMES.map((n, i) => `- {"name":"${n}","server":"10.0.0.${i + 1}","port":443,"type":"ss","cipher":"aes-128-gcm","password":"x"}`);
const results = NAMES.map((_, i) => ({ name: `n${i + 1}`, delay: i % 2 ? null : 100 + i * 7, server: `10.0.0.${i + 1}`, port: 443 }));
const job = { id: 'utf8test', cid: 8599860611, mid: 1, title: 'UTF8 边界', nodes_count: NAMES.length, snapshot: snap };
const entry = { kind: 'sub', cid: 8599860611, name: '', code: 'utf8test', title: 'UTF8 边界' };
const res = { ok: true, alive: results.filter((r) => r.delay).length, dead: results.filter((r) => !r.delay).length, results };
const c = m.cnResultToSpeed(res, entry, job);
const payload = m.speedReportPayload(8599860611, entry, c);

console.log('[1] 报告文本必须是合法 UTF-8');
t('1a 无孤立代理项', loneSurrogates(payload.text) === 0, 'lone=' + loneSurrogates(payload.text));
t('1b UTF-8 往返一致', utf8Ok(payload.text));
t('1c 按钮 callback_data 合法', utf8Ok(JSON.stringify(payload.reply_markup || {})));

console.log('[2] 报告内容没被截断弄丢');
t('2a 存活/不可用数量正确', payload.text.includes(`存活 <b>${c.ok.length}</b>`), payload.text.slice(0, 200));
t('2b 至少渲染出一个存活节点', c.ok.length > 0);

console.log('[3] 极端输入不炸');
const evil = ['- {"name":"\u0000NUL 开头","server":"1.1.1.1","port":443,"type":"ss"}',
              `- {"name":"截断${'📊'.repeat(30)}","server":"2.2.2.2","port":443,"type":"ss"}`];
const job2 = { ...job, snapshot: evil, nodes_count: 2 };
const res2 = { ok: true, alive: 1, dead: 1, results: [{ name: 'n1', delay: 88, server: '1.1.1.1', port: 443 }, { name: 'n2', delay: null, server: '2.2.2.2', port: 443 }] };
let p2;
try { p2 = m.speedReportPayload(8599860611, entry, m.cnResultToSpeed(res2, entry, job2)); } catch (e) { p2 = null; }
t('3a 含 NUL / 连续 emoji 也不抛异常', !!p2);
t('3b 该报告同样是合法 UTF-8', !!p2 && utf8Ok(p2.text) && loneSurrogates(p2.text) === 0);

console.log(`\n=== cn_utf8_safe: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
