// Rich Message 原生表格：入口/出口两张表直接显示在对话框里（sendRichMessage）
process.env.BOT_TEST = '1';
process.env.DB_FILE = '/tmp/probe-rich-test-db.json';
process.env.BOT_TOKEN = 'TEST-FAKE-TOKEN';
process.env.ALLOWED_IDS = '8599860611';
process.env.SUBSTORE_URL = 'http://127.0.0.1:18990';
process.env.PUBLIC_BASE = 'https://sub4.example.test';
import fs from 'node:fs';

fs.writeFileSync('/tmp/probe-rich-test-db.json', JSON.stringify({ users: {}, shorts: {}, codes: {}, trash: [] }));

const CALLS = [];
let failRich = false;
let failEdit = false;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.includes('api.telegram.org')) {
    const method = u.split('/').pop();
    let payload = {};
    try { payload = JSON.parse(init?.body || '{}'); } catch { /* multipart */ }
    CALLS.push({ method, payload });
    const bad = (failRich && method === 'sendRichMessage')
      || (failEdit && method === 'editMessageText' && payload.rich_message);
    const body = bad
      ? { ok: false, error_code: 400, description: 'mock failure' }
      : { ok: true, result: { message_id: 500 + CALLS.length } };
    return { ok: !bad, status: bad ? 400 : 200, json: async () => body, text: async () => JSON.stringify(body) };
  }
  return { ok: true, status: 200, headers: new Headers(), json: async () => ({}), text: async () => '' };
};

const m = await import(new URL('../src/bot.mjs', import.meta.url).pathname);

let pass = 0;
let fail = 0;
const ck = (c, label, extra = '') => {
  if (c) { pass++; console.log('  PASS', label); } else { fail++; console.log('  FAIL', label, extra); }
};

const data = {
  total: 3,
  truncated: false,
  results: [
    { name: 'n1', node: { name: '🇭🇰 Hong Kong', type: 'ss', server: 'a.com', port: 443 }, exit: { ip: '177.2.20.29', loc: 'US' } },
    { name: 'n2', node: { name: '🇯🇵 Tokyo T2 <b>&', type: 'ss', server: 'b.com', port: 443 }, exit: { ip: '23.249.25.190', loc: 'JP' } },
    { name: 'n3', node: { name: '🇺🇸 Los Angeles', type: 'ss', server: 'c.com', port: 443 }, exit: { err: 'timeout' } },
  ],
  geo: new Map([
    ['177.2.20.29', { countryCode: 'US', isp: 'Prime', org: 'Prime Security Corp.', as: 'AS400618 Prime' }],
    ['23.249.19.249', { countryCode: 'HK', isp: 'Prime', org: 'Prime', as: 'AS40061 Prime' }],
    ['23.249.25.190', { countryCode: 'JP', isp: 'Neburst', org: 'Neburst', as: 'AS8143 Neburst' }],
  ]),
  entryIps: new Map([['n1', { ips: ['177.2.20.29'] }], ['n2', { ips: ['23.249.19.249'] }]]),
  dns: { doh: ['DoH 1.1.1.1'], system: 0, unresolved: 1 },
};
const entry = { code: 'rich01', title: '富表测试', name: 'rich01' };

console.log('\n[1] HTML 结构');
{
  const html = m.exitProbeRichHtml(entry, data, {});
  const tables = html.match(/<table bordered striped>/g) || [];
  ck(tables.length === 2, '入口 / 出口两张原生表', String(tables.length));
  ck(html.includes('<h3>入口') && html.includes('<h3>出口'), '两张表各有标题');
  ck((html.match(/<tr>/g) || []).length === 2 + 3 * 2, '每表 1 行表头 + 3 行数据');
  ck(html.includes('🇭🇰 Hong Kong'), '节点名保留国旗 emoji');
  ck(html.includes('Tokyo T2 &lt;b&gt;&amp;') && !html.includes('<b>&'), '节点名里的 HTML 被转义');
  ck(html.includes('<th>ASN</th>') && html.includes('AS400618'), 'ASN 列在');
  ck(html.includes('探测失败') && html.includes('解析失败'), '失败行有明确文字');
  ck(html.includes('唯一入口 2 个'), '统计唯一入口数');
  ck(html.length < 32768, '未超 Rich Message 32768 字符上限', String(html.length));
}

console.log('\n[2] 首选 sendRichMessage（无进度消息）');
{
  CALLS.length = 0;
  const ok = await m.presentExitProbe('8599860611', null, entry, data, {});
  const rich = CALLS.find((c) => c.method === 'sendRichMessage');
  ck(ok === true, 'presentExitProbe 成功');
  ck(!!rich, '调用了 sendRichMessage');
  ck(rich?.payload?.rich_message?.skip_entity_detection === true, '关闭自动识别（IP 不被当链接）');
  const kb = JSON.stringify(rich?.payload?.reply_markup || {});
  ck(kb.includes('exitprobe:rich01:force') && kb.includes('exittext:rich01'), '带重新探测 / 文本版按钮');
  ck(!CALLS.some((c) => c.method === 'sendMessage'), '没有再发网页/文本消息');
}

console.log('\n[3] 有进度消息：原地编辑成表格');
{
  CALLS.length = 0;
  const ok = await m.presentExitProbe('8599860611', 77, entry, data, {});
  const edit = CALLS.find((c) => c.method === 'editMessageText');
  ck(ok === true, '成功');
  ck(!!edit && edit.payload.message_id === 77 && !!edit.payload.rich_message, 'editMessageText 带 rich_message');
  ck(!CALLS.some((c) => c.method === 'sendRichMessage'), '编辑成功就不再新发');
}

console.log('\n[4] 编辑失败 → 新发富消息并删除进度消息');
{
  CALLS.length = 0;
  failEdit = true;
  const ok = await m.presentExitProbe('8599860611', 78, entry, data, {});
  failEdit = false;
  ck(ok === true, '成功');
  ck(CALLS.some((c) => c.method === 'sendRichMessage'), '改为 sendRichMessage');
  ck(CALLS.some((c) => c.method === 'deleteMessage' && c.payload.message_id === 78), '删除进度消息');
}

console.log('\n[5] 富消息不可用 → 降级网页版');
{
  CALLS.length = 0;
  failRich = true;
  failEdit = true;
  const ok = await m.presentExitProbe('8599860611', null, entry, data, {});
  failRich = false;
  failEdit = false;
  const web = CALLS.find((c) => c.method === 'sendMessage');
  ck(ok === true, '降级后仍成功');
  ck(!!web && String(web.payload.text || '').includes('/p/rich01'), '发出网页链接消息');
}

console.log(`\n=== probe rich: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
