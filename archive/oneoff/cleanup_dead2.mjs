// 第二刀：按节点名（归一化）补删 server:port 键漏掉的 IPv6 等残余。
import fs from 'fs';

const { subsOf, persist, parseNodes } = await import('./bot.mjs');

const deadset = JSON.parse(fs.readFileSync('/tmp/deadset.json', 'utf8'));
const norm = (s) => String(s || '')
  .normalize('NFKC')
  .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g, '')
  .replace(/[\u2010\u2011\u2212]/g, '-')
  .replace(/\s*#\d+\s*$/, '')
  .toLowerCase().trim();
const deadNames = new Set();
for (const g of deadset.dead_groups) for (const it of g.items) deadNames.add(norm(it.name));

const cid = '8599860611';
const SS = (process.env.SUBSTORE_URL || 'http://127.0.0.1:8789').replace(/\/+$/, '');
const b = subsOf(cid).find((s) => s.bundle);
if (!b) { console.error('no bundle'); process.exit(1); }
const before = b.nodes.length;
const removed = [];
b.nodes = b.nodes.filter((uri) => {
  const p = parseNodes(uri)[0];
  const nm = norm(p && p.name);
  if (deadNames.has(nm) || /Lightsail-Tokyo/i.test(uri)) {
    removed.push({ name: (p && p.name) || '', uri });
    return false;
  }
  return true;
});
console.log(`before=${before} removed=${removed.length} after=${b.nodes.length}`);
for (const r of removed) console.log('  -', r.name);

// 墓碑追加
const gyPath = '/opt/substore-bot/graveyard-nodecleanup-20261011.json';
let gy = {};
try { gy = JSON.parse(fs.readFileSync(gyPath, 'utf8')); } catch {}
gy.removed = (gy.removed || []).concat(removed);
fs.writeFileSync(gyPath, JSON.stringify(gy, null, 1));

if (b.nodes.length) {
  await fetch(`${SS}/api/sub/${encodeURIComponent(b.name)}`, { method: 'DELETE' }).catch(() => {});
  const reg = await fetch(`${SS}/api/subs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: b.name, source: 'local', content: b.nodes.join('\n') }),
  });
  console.log('substore:', reg.status);
}
b.flow = { ...(b.flow || {}), ok: true, nodes: b.nodes.length };
b.ts = Date.now();
persist();
console.log('persisted');
