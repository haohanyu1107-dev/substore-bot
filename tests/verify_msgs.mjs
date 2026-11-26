// 验证所有消息模板能被 Telegram 接受(检查 HTML 标签合法性)
process.env.BOT_TEST = '1';
process.env.DB_FILE = '/tmp/preview-msg-db.json';
// 2026-10-18：原先依赖外部预置的 DB 文件，/tmp 被清理后测试直接崩
// （subs is not iterable）。改为自包含种子，任何机器上都能跑。
import fs from 'node:fs';
fs.writeFileSync('/tmp/preview-msg-db.json', JSON.stringify({
  users: { '8599860611': [
    { name: 'tg1-t1', url: 'https://x.com/1', title: 'Test Sub 1', code: 'c1',
      flow: { ok: true, nodes: 10, total: 100 * 1024 ** 3, upload: 85 * 1024 ** 3, download: 5 * 1024 ** 3, expire: Math.floor(Date.now() / 1000) + 86400 * 5 } },
    { name: 'tg1-t2', url: 'https://x.com/2', title: 'Test Sub 2', code: 'c2',
      flow: { ok: true, nodes: 20, total: 100 * 1024 ** 3, upload: 30 * 1024 ** 3, expire: Math.floor(Date.now() / 1000) + 86400 * 200 } },
    { name: 'tg1-t3', url: 'https://x.com/3', title: 'Test Sub 3', code: 'c3',
      flow: { ok: false, nodes: 0 } },
    { name: 'tg1-single', url: '', title: '单节点合集', code: 'c4', bundle: true,
      nodes: ['vless://a@us1.x.com:443#n1', 'vmess://eyJhZGQiOiJqcDEueC5jb20ifQ==#n2', 'ss://YWVzOnB3@hk1.x.com:8388#n3'],
      flow: { ok: true, nodes: 3 } },
  ] },
  shorts: {}, codes: {
    c1: { code: 'c1', kind: 'sub', cid: '8599860611', name: 'tg1-t1', title: 'Test Sub 1' },
    c2: { code: 'c2', kind: 'sub', cid: '8599860611', name: 'tg1-t2', title: 'Test Sub 2' },
    c3: { code: 'c3', kind: 'sub', cid: '8599860611', name: 'tg1-t3', title: 'Test Sub 3' },
    c4: { code: 'c4', kind: 'sub', cid: '8599860611', name: 'tg1-single', title: '单节点合集' },
  },
}));
const m = await import(new URL('../bot.mjs', import.meta.url).pathname);
const cid = '8599860611';
const subs = m.DB.users[cid];

// 收集所有消息模板
const msgs = [];
msgs.push(['menu', m.menuText(subs, cid)]);
msgs.push(['help', m.helpText()]);
msgs.push(['soon', m.soonText(subs)]);
for (const p of await m.listPayload(subs, cid)) msgs.push(['list', p]);

// 检查 HTML 标签配对
function checkTags(text) {
  const opens = (text.match(/<(b|i|code|pre|u|s|blockquote|a[^>]*)>/g) || []);
  const closes = (text.match(/<\/(b|i|code|pre|u|s|blockquote|a)>/g) || []);
  const count = {};
  for (const t of opens) {
    const name = t.replace(/^<(\w+).*$/, '$1');
    count[name] = (count[name] || 0) + 1;
  }
  for (const t of closes) {
    const name = t.replace(/^<\/(\w+)>$/, '$1');
    count[name] = (count[name] || 0) - 1;
  }
  const bad = Object.entries(count).filter(([k, v]) => v !== 0);
  return bad.length ? JSON.stringify(bad) : null;
}

let fail = 0;
for (const [name, payload] of msgs) {
  const bad = checkTags(payload.text);
  if (bad) { console.log('❌', name, 'tag mismatch:', bad); fail++; }
  else console.log('✅', name, `(len ${payload.text.length})`);
}
console.log(fail ? `\n${fail} FAILED` : '\nALL OK');
process.exit(fail ? 1 : 0);
