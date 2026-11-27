// 第三刀：按名补删 + 从 DB 备份重建墓碑（第一版墓碑误写了计数）+ 同步 + 落盘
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

// 墓碑：从清理前的 DB 备份重建完整被删清单（第一版只写了计数，作废）
const bak = fs.readdirSync('/opt/substore-bot').filter((f) => f.startsWith('bot-data.json.bak-nodecleanup-')).sort().pop();
let prevUris = [];
if (bak) {
  const bd = JSON.parse(fs.readFileSync('/opt/substore-bot/' + bak, 'utf8'));
  const pb = (bd.users?.[cid] || []).find((s) => s.bundle);
  prevUris = pb?.nodes || [];
}
const curSet = new Set(b.nodes);
const gone = prevUris.filter((u) => !curSet.has(u));
console.log(`graveyard from backup: prev=${prevUris.length} gone=${gone.length}`);
fs.writeFileSync('/opt/substore-bot/graveyard-nodecleanup-20261011.json', JSON.stringify({
  date: '2026-10-11',
  basis: 'serial retest x2 (Guizhou Mobile); server:port sweep + name sweep',
  backup: bak,
  removed_count: gone.length,
  removed: gone.map((u) => { const p = parseNodes(u)[0]; return { name: (p && p.name) || '', uri: u }; }),
}, null, 1));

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
