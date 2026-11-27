import { subsOf, fetchFlow, countNodes } from '/opt/substore-bot/bot.mjs';

const CID = 8599860611;
const subs = subsOf(CID);
console.log(`node 侧共 ${subs.length} 条订阅`);
let ok = 0, fail = 0;
const zero = [];
const targets = subs.filter((s) => s.url && !s.local && !s.bundle);
for (const s of targets) {
  const r = await fetchFlow(s.url);
  const body = r?.body || '';
  const n = body ? countNodes(body) : 0;
  if (r?.ok) {
    ok++;
    if (!n) zero.push([s.name, r.status, body.length]);
  } else {
    fail++;
  }
  console.log(`${String(s.name || '').slice(0, 22).padEnd(24)} ok=${!!r?.ok} nodes=${n} status=${r?.status}`);
}
console.log(`\n结果：成功 ${ok} / 失败 ${fail} / 节点数为 0 的 ${zero.length}`);
for (const z of zero) console.log('  零节点:', JSON.stringify(z));
process.exit(0);
