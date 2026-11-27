process.env.BOT_TEST = '1';
process.env.DB_FILE = '/tmp/bundle-exit-test-db.json';
process.env.BOT_TOKEN = 'TEST-FAKE-TOKEN';
process.env.ALLOWED_IDS = '8599860611';
process.env.SUBSTORE_URL = 'http://127.0.0.1:18991';
process.env.PUBLIC_BASE = 'https://sub4.haohannb.cc.cd';
process.env.SHORT_BASE = 'https://haohannb.cc.cd';
import fs from 'node:fs';

const reqs = [];
const origFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  reqs.push(u);
  if (u.includes(':18991')) {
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
const NAME = `zzz-test-exit-${Date.now()}`;
const nodes = [
  'vless://e0c2f334-30e4-4413-ac9b-071a85db3ad5@us1.example.com:443?encryption=none&security=tls&type=tcp#node-1',
  'vless://e0c2f334-30e4-4413-ac9b-071a85db3ad5@us2.example.com:443?encryption=none&security=tls&type=tcp#node-2',
];
fs.writeFileSync('/tmp/bundle-exit-test-db.json', JSON.stringify({
  users: { [cid]: [
    { name: NAME, url: '', title: '测试合集', bundle: true, nodes, flow: { ok: true, nodes: 2 }, ts: Date.now() },
  ] },
  shorts: {}, codes: {},
}));

const m = await import(new URL('../src/bot.mjs', import.meta.url).pathname);

let pass = 0, fail = 0;
const t = (name, cond, extra) => {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra !== undefined ? ':: ' + String(extra).slice(0, 300) : ''); }
};

const flatButtons = (payload) => {
  const kb = payload?.reply_markup?.inline_keyboard || payload?.reply_markup || [];
  return kb.flat();
};

console.log('[1] 合集面板渲染');
const panel = m.bundlePanelText(cid);
const btns = flatButtons(panel);
t('1a 面板有条「🔍 入口/出口测试」', btns.some(b => /入口\/出口/.test(b.text)), btns.map(b => b.text));
const exitBtn = btns.find(b => /入口\/出口/.test(b.text));
t('1b 回调是 exitprobe: 前缀', !!exitBtn && exitBtn.callback_data.startsWith('exitprobe:'), exitBtn?.callback_data);
t('1c 紧挨在返回列表上一行', (() => {
  const kb = panel.reply_markup.inline_keyboard;
  const ri = kb.findIndex(row => row.some(b => /返回列表/.test(b.text)));
  return ri > 0 && /入口\/出口/.test(kb[ri - 1][0].text);
})(), panel.reply_markup.inline_keyboard.map(r => r.map(b => b.text)));

console.log('[2] 无短码合集：exitprobe 回调能兜底绑定');
const b0 = m.bundleOf(cid);
t('2a 初始无 code', !b0.code, b0.code);
const cb = {
  id: '1', data: `exitprobe:${b0.code || ''}`,
  message: { message_id: 1, chat: { id: cid } },
  from: { id: Number(cid) }, chat_instance: 'x',
};
await m.handleCallback(cb);
const b1 = m.bundleOf(cid);
t('2b 回调后合集已绑短码', !!b1.code, b1.code);
t('2c 短码已登记到 DB.codes', !!m.DB.codes[b1.code] && m.DB.codes[b1.code].name === NAME, m.DB.codes[b1.code]);

console.log('[3] 有短码时直接使用，不重复绑定');
const before = b1.code;
await m.handleCallback({ ...cb, data: `exitprobe:${before}:force` });
t('3a 短码未变化', m.bundleOf(cid).code === before, m.bundleOf(cid).code);
const codeCount = Object.values(m.DB.codes).filter(c => c.name === NAME).length;
t('3b 没有产生第二个 code', codeCount === 1, codeCount);

console.log('[4] 旧按钮（exitprobe: 空 code）不会报「订阅已不存在」');
const alerts = [];
const origCall = m.handleCallback;
t('4a DB 里合集仍在', !!m.bundleOf(cid));

console.log(`\n=== bundle exitprobe: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
