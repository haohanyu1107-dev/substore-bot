process.env.BOT_TEST = '1';
process.env.BOT_TOKEN = '123:test';
process.env.DB_FILE = '/tmp/d6.json';
import fs from 'node:fs';
fs.writeFileSync('/tmp/d6.json', '{"users":{},"shorts":{},"codes":{},"speed":{},"cnres":{},"cnjobs":{}}');
const m = await import('/opt/substore-bot/bot.mjs');

const prod = JSON.parse(fs.readFileSync('/opt/substore-bot/bot-data.json', 'utf8'));
const u = prod.users['8599860611'];
console.log('总订阅数:', u.length);

// 找合集
const b = u.find((s) => s.bundle);
console.log('合集:', b ? `${b.title} nodes=${b.nodes.length} code=${b.code}` : '❌ 没有合集');

// 前 3 个目标的详情
for (let i = 0; i < 3; i++) {
  const s = u[i];
  const raw = (s.flow || {}).raw || '';
  const nodes = raw ? m.parseNodes(String(raw)) : [];
  console.log(`\n#${i + 1} title=${JSON.stringify(s.title)}`);
  console.log(`    name=${s.name} code=${s.code} local=${!!s.local} url=${String(s.url).slice(0, 60)}`);
  console.log(`    flow.nodes=${(s.flow || {}).nodes}  parseNodes=${nodes.length}  s.nodes字段=${(s.nodes || []).length}`);
  const uris = nodes.map((n) => m.uriFromNodeEx(n)).filter(Boolean);
  console.log(`    uriFromNode=${uris.length}`);
  // 独立 nodes 字段（本地导入的节点可能存在这里）
  if ((s.nodes || []).length) console.log(`    nodes[0]=${String(s.nodes[0]).slice(0, 90)}`);
  if (uris.length) console.log(`    uri[0]=${uris[0].slice(0, 90)}`);
}
