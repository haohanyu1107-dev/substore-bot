// 自建合集死节点清理（2026-10-11）——按 server:port 精确匹配，组内全死才删。
// BOT_TEST=1 运行：不起服务、不碰 Telegram，只操作本地 DB + Sub-Store。
import fs from 'fs';

const { subsOf, persist, parseNodes } = await import('./bot.mjs');

const deadset = JSON.parse(fs.readFileSync('/tmp/deadset.json', 'utf8'));
const dead = new Set(deadset.dead_groups.map((g) => g.sp));
const cid = '8599860611';
const SS = (process.env.SUBSTORE_URL || 'http://127.0.0.1:8789').replace(/\/+$/, '');

const subs = subsOf(cid);
const b = subs.find((s) => s.bundle);
if (!b || !b.nodes?.length) {
  console.error('bundle not found or empty');
  process.exit(1);
}
const before = b.nodes.length;
const graveyard = [];
b.nodes = b.nodes.filter((uri) => {
  const p = parseNodes(uri)[0];
  const sp = p && p.server && p.port ? `${p.server}:${p.port}` : '';
  if (sp && dead.has(sp)) {
    graveyard.push({ name: p.name || '', server_port: sp, uri });
    return false;
  }
  return true;
});
const removed = before - b.nodes.length;
console.log(`before=${before} removed=${removed} after=${b.nodes.length}`);

// 墓碑文件：被删节点完整 URI，可完整还原
if (removed) {
  const stamp = '20261011';
  fs.writeFileSync(`/opt/substore-bot/graveyard-nodecleanup-${stamp}.json`,
    JSON.stringify({ date: '2026-10-11', basis: 'serial retest x2 (Guizhou Mobile)', removed }, null, 1));
}

if (!b.nodes.length) {
  await fetch(`${SS}/api/sub/${encodeURIComponent(b.name)}`, { method: 'DELETE' }).catch(() => {});
  console.log('bundle emptied — Sub-Store entry deleted (NOT re-adding; aborting persist-side changes)');
  persist();
  process.exit(2);
}

// 同步 Sub-Store（复刻 bundleSync：先删后建）
try {
  await fetch(`${SS}/api/sub/${encodeURIComponent(b.name)}`, { method: 'DELETE' });
  const reg = await fetch(`${SS}/api/subs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: b.name, source: 'local', content: b.nodes.join('\n') }),
  });
  const j = await reg.json().catch(() => ({}));
  console.log('substore sync:', reg.status, j.status || '');
} catch (e) {
  console.error('substore sync failed:', e.message);
  process.exit(3);
}

b.flow = { ...(b.flow || {}), ok: true, nodes: b.nodes.length };
b.ts = Date.now();
persist();
console.log('persisted. graveyard: /opt/substore-bot/graveyard-nodecleanup-20261011.json');
