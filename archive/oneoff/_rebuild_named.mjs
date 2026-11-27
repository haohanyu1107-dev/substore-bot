const SS = 'http://127.0.0.1:8789';
const CID = '8599860611';
const BUNDLE = 'tg8599860611-single';
const SRC = ['tg8599860611-1g2ony9', 'tg8599860611-yoyuzh', 'tg8599860611-1eahky4'];

process.env.BOT_TEST = '1';
process.env.DB_FILE = '/tmp/rebuild_named_db.json';
const m = await import('/opt/substore-bot/bot.mjs');

async function getSub(name) {
  const r = await fetch(`${SS}/api/sub/${encodeURIComponent(name)}`);
  if (!r.ok) throw new Error(`${name} HTTP ${r.status}`);
  const j = await r.json();
  const c = (j && j.data && j.data.content) || (j && j.content) || '';
  return c;
}

// 1. 现有合集里已有的节点（除来源三组外的 106+ 条），保持原样
const curRaw = await getSub(BUNDLE);
const curLines = curRaw.split('\n').map(s => s.trim()).filter(Boolean);
const srcSet = new Set();
for (const n of SRC) {
  const c = await getSub(n);
  if (typeof c !== 'string' || !c) {
    const dl = await fetch(`${SS}/download/${encodeURIComponent(n)}/V2Ray`);
    if (dl.ok) { const t = await dl.text(); if (t.trim()) { for (const l of t.split('\n').map(x=>x.trim()).filter(Boolean)) srcSet.add(l); console.log(`  ${n}: 走 download 接口 ${t.trim().split('\n').length} 行`); } }
    else console.log('BAD content for', n, 'download', dl.status);
    continue;
  }
  for (const l of c.split('\n').map(s => s.trim()).filter(Boolean)) srcSet.add(l);
}
const keep = curLines.filter(l => !srcSet.has(l));
console.log(`现有合集 ${curLines.length} 行，移除来源三组 ${curLines.length - keep.length} 行，保留 ${keep.length} 行`);

// 2. 来源三组用 bot 自己的 parseNodes 解析，再 uriFromNode 还原（带名称）
const added = [];
for (const n of SRC) {
  const content = await getSub(n);
  const nodes = m.parseNodesEx(content);
  let cnt = 0;
  for (const nd of nodes) {
    const u = m.uriFromNodeEx(nd);
    if (u) { added.push(u); cnt++; }
  }
  console.log(`  ${n}: ${nodes.length} 节点 -> ${cnt} URI`);
}

// 3. 合并去重
const seen = new Set();
const out = [];
for (const u of [...keep, ...added]) {
  const k = u;
  if (seen.has(k)) continue;
  seen.add(k);
  out.push(u);
}
const noname = out.filter(u => !u.includes('#')).length;
console.log(`合并后: ${out.length} 条，无名节点: ${noname}`);

// 4. 写回 Sub-Store
await fetch(`${SS}/api/sub/${encodeURIComponent(BUNDLE)}`, { method: 'DELETE' });
const body = { name: BUNDLE, displayName: '自建合集', source: 'local', type: 'local', content: out.join('\n') };
const r2 = await fetch(`${SS}/api/subs`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
});
console.log('写入:', r2.status, (await r2.text()).slice(0, 100));
