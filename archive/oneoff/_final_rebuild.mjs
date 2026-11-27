const SS = 'http://127.0.0.1:8789';
const BUNDLE = 'tg8599860611-single';
const SRC = ['tg8599860611-1g2ony9', 'tg8599860611-yoyuzh', 'tg8599860611-1eahky4'];

process.env.BOT_TEST = '1';
process.env.DB_FILE = '/tmp/fr_db.json';
const m = await import('/opt/substore-bot/bot.mjs');

// 1) 基础：操作前原始合集的 99 条（来自 bot 库备份）
const fs = await import('node:fs');
const bak = JSON.parse(fs.readFileSync('/opt/substore-bot/.bak/bot-data.json.20261115-044605-pre-merge123', 'utf8'));
const base = bak.users['8599860611'].find(s => s.bundle).nodes;
console.log('基础(原始合集):', base.length, '无名:', base.filter(u => !u.includes('#')).length);

// 2) 三个源订阅：解析成节点对象，再用 uriFromNode 还原创带名称 URI
async function getContent(name) {
  const r = await fetch(`${SS}/api/sub/${encodeURIComponent(name)}`);
  if (r.ok) {
    const j = await r.json();
    const c = j?.data?.content;
    if (typeof c === 'string' && c.trim()) return c;
  }
  const dl = await fetch(`${SS}/download/${encodeURIComponent(name)}/V2Ray`);
  if (dl.ok) return await dl.text();
  return '';
}

const added = [];
for (const n of SRC) {
  const c = await getContent(n);
  const nodes = m.parseNodesEx(c || '');
  let cnt = 0, noname = 0;
  for (const nd of nodes) {
    const u = m.uriFromNodeEx(nd);
    if (!u) continue;
    if (!u.includes('#')) noname++;
    added.push(u); cnt++;
  }
  console.log(`  ${n}: 解析 ${nodes.length} -> URI ${cnt} (无名 ${noname})`);
}
console.log('叠加候选:', added.length, '无名:', added.filter(u => !u.includes('#')).length);

// 3) 合并去重（按整条 URI）
const seen = new Set(); const out = [];
for (const u of [...base, ...added]) { if (seen.has(u)) continue; seen.add(u); out.push(u); }
console.log(`合并: ${out.length} 条（去重 ${base.length + added.length - out.length}），无名: ${out.filter(u => !u.includes('#')).length}`);

// 4) 写回 Sub-Store
await fetch(`${SS}/api/sub/${encodeURIComponent(BUNDLE)}`, { method: 'DELETE' });
const r2 = await fetch(`${SS}/api/subs`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ name: BUNDLE, displayName: '自建合集', source: 'local', type: 'local', content: out.join('\n') })
});
console.log('写入:', r2.status);
fs.writeFileSync('/tmp/final_out.json', JSON.stringify(out));
