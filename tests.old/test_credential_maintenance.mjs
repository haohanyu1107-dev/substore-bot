process.env.BOT_TEST = '1';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const M = await import(new URL('../bot.mjs', import.meta.url));
const { errorEvidenceKindOf, subHealth, failedDetailText,
  changeSubUrlSync, tryChangeSubUrl, validateSubscriptionUrl } = M;
let pass = 0, fail = 0;
function ck(ok, label) { if (ok) { pass++; console.log('  PASS ' + label); } else { fail++; console.log('  FAIL ' + label); } }
console.log('=== 1. 错误正文证据分类 ===');
ck(errorEvidenceKindOf('HTTP 403', 'Forbidden 403 token is error') === 'token_error', 'token is error');
ck(errorEvidenceKindOf('HTTP 404', 'Your MCP account has been DISABLED') === 'account_disabled', 'account disabled');
ck(errorEvidenceKindOf('HTTP 403', '<title>Just a moment...</title>') === 'cf_challenge', 'CF 挑战');
ck(errorEvidenceKindOf('HTTP 403', 'error 1020') === 'waf_blocked', 'WAF 1020');
ck(errorEvidenceKindOf('HTTP 403', '<html>403 Forbidden</html>') === '', '无证据返回空');
ck(errorEvidenceKindOf('HTTP 403', '') === '', '空正文返回空');
console.log('=== 2. 健康分类不受证据影响 ===');
const base = { flow: { err: 'HTTP 403', errKind: 'http_status', errCode: 403,
  bodyHint: 'Forbidden 403 token is error', firstFailAt: Date.now() - 86400000,
  failStreak: 4, lastOk: Date.now() - 86400000 } };
const h1 = subHealth(base);
ck(h1.cat === 'suspect' && h1.why.includes('订阅令牌已失效'), '403 证据拼进文案');
// 2026-11-15：源站明确回 token is error / account disabled 直接判 hard 可删，
// 与 Python bot HARD_EVIDENCE 同口径；此断言随之更新。
ck(h1.hard === true && h1.cat === 'suspect', 'token_error 证据直接判 hard 可删');
const h2 = subHealth({ flow: { err: 'HTTP 403', errKind: 'http_status', errCode: 403,
  bodyHint: '', firstFailAt: base.flow.firstFailAt, failStreak: 4, lastOk: base.flow.lastOk } });
ck(h2.why.includes('源站拒绝访问') && !h2.why.includes('订阅令牌'), '无证据保持原文');
const h3 = subHealth({ flow: { err: 'HTTP 404', errKind: 'http_status', errCode: 404,
  bodyHint: 'Your MCP account has been DISABLED', failStreak: 4, lastOk: base.flow.lastOk } });
ck(h3.cat === 'suspect' && h3.why.includes('账号已被停用'), '404 账号停用证据');
console.log('=== 3. URL 校验 ===');
ck(validateSubscriptionUrl('  https://ok.example/x  ').ok === true, 'https 合法');
ck(validateSubscriptionUrl('ftp://x').ok === false, 'ftp 拒绝');
ck(validateSubscriptionUrl('https://a b').ok === false, '空格拒绝');
ck(validateSubscriptionUrl('  https://ok.example/x  ').url === 'https://ok.example/x', '前后空白清洗');
console.log('=== 4. 原地换链：保留 code / 令牌 / 设定 ===');
const mkSub = () => ({ url: 'https://old.example/sub?token=a', name: 'A', code: 'c1',
  manual: { total: 100, expire: 1893456000 }, note: 'keep-me', idx: 3, rules: ['r1'],
  flow: { err: 'HTTP 403', errKind: 'http_status', errCode: 403,
    bodyHint: 'Forbidden 403 token is error', total: 100, used: 88, expire: 1893456000 },
  failStreak: 8, lastOk: 1000 });
const good = { list: [{ name: 'n1' }, { name: 'n2' }] };
let s = mkSub();
let r = changeSubUrlSync(s, 'https://new.example/sub?token=b', good);
ck(r.ok === true && s.url === 'https://new.example/sub?token=b', '成功替换 url');
ck(s.code === 'c1' && s.idx === 3 && s.note === 'keep-me' && s.manual.total === 100, '保留 code/编号/手动设定');
ck(s.flow.bodyHint === undefined && s.flow.err === undefined && s.flow.total === 100, '清证据保留流量');
ck(s.failStreak === 0 && s.lastOk > 1000, '重置失败计数');
s = mkSub();
r = changeSubUrlSync(s, 'https://bad.example/x', { list: [] });
ck(r.ok === false && s.url === 'https://old.example/sub?token=a', '验证失败不改原 url');
ck(s.flow.bodyHint === 'Forbidden 403 token is error' && s.failStreak === 8, '失败保留原 flow');
ck(changeSubUrlSync(mkSub(), 'ftp://x/y', good).ok === false, '非 http 拒绝');
ck(changeSubUrlSync(mkSub(), 'https://old.example/sub?token=a', good).ok === false, '相同链接拒绝');
console.log('=== 5. 报告文案 ===');
const t = failedDetailText('1', [{ s: mkSub(), why: 'HTTP 403：源站拒绝访问', hard: false }], 15);
ck(String(t).includes('订阅令牌已失效'), 'failed_subs.txt 带结论');
console.log('=== 6. 静态接线检查 ===');
const src = fs.readFileSync(new URL('../bot.mjs', import.meta.url), 'utf8');
ck(src.includes("callback_data: `editurl:${entry.code}`"), '详情页换链按钮');
ck(src.includes("op === 'editurl'"), 'callback 分发已接');
ck(src.includes("field: 'editurl'"), '等待输入状态机已接');
ck(src.includes('await tryChangeSubUrl'), '换链函数被实际调用');
ck(src.includes('bodyHint: r.bodyHint') && src.includes('slice(0, 1000)'), 'C-28 bodyHint 写入保留');
ck(src.includes('noticeSuffixOf(s)') && src.includes('noticeLineOf(subObj)'), '详情页与报告接线');
console.log('');
console.log('=== 结果：PASS ' + pass + ' / FAIL ' + fail + ' ===');
if (fail) process.exit(1);
