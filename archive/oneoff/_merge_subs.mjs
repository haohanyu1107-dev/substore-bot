// 通用版：把指定订阅合并进合集并删除
// 用法: node merge_subs.mjs <cid> <indices逗号分隔> [--apply]
// 节点来源: ①sub.nodes ②flow.raw(parseNodes) ③Sub-Store /api/sub/<name> content 解码
import fs from 'node:fs';

const cid = process.argv[2];
const IDX = String(process.argv[3] || '').split(',').filter(Boolean).map((n) => parseInt(n, 10) - 1);
const APPLY = process.argv.includes('--apply');
process.env.BOT_TEST = '1';
process.env.BOT_TOKEN = '123:test';
const m = await import('/opt/substore-bot/bot.mjs');
const SS = (process.env.SUBSTORE_URL || 'http://127.0.0.1:8789').replace(/\/+$/, '');

const URI_RX = /^(vless|vmess|trojan|ss|ssr|hysteria2?|tuic|anytls|wireguard|socks5):\/\//i;

function decodeB64(txt) {
  const s = String(txt || '').trim();
  try { return Buffer.from(s, 'base64').toString('utf8'); } catch { return ''; }
}

async function urisFromSubStore(name) {
  const r = await fetch(`${SS}/api/sub/${encodeURIComponent(name)}`, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) return [];
  const j = await r.json();
  const content = j?.data?.content || '';
  if (!content) return [];
  let body = content;
  if (!URI_RX.test(body.trim())) {
    const d = decodeB64(content);
    if (d && (d.includes('://') || URI_RX.test(d.trim()))) body = d;
  }
  return body.split(/\r?\n/).map((l) => l.trim()).filter((l) => URI_RX.test(l));
}

const subs = m.subsOf(cid);
const targets = IDX.map((i) => subs[i]).filter(Boolean);
console.log('=== 目标订阅 ===');
targets.forEach((s, k) => console.log(`  #${IDX[k] + 1} ${JSON.stringify(s.title)}  flow.nodes=${(s.flow || {}).nodes}  code=${s.code}`));

console.log('\n=== 采集节点 ===');
const picked = [];
for (const s of targets) {
  let uris = [];
  let src = '';
  if (Array.isArray(s.nodes) && s.nodes.length) { uris = s.nodes.slice(); src = 'nodes字段'; }
  if (!uris.length && (s.flow || {}).raw) {
    const nodes = m.parseNodes(String(s.flow.raw));
    uris = nodes.map((n) => m.uriFromNodeEx(n)).filter(Boolean);
    if (uris.length) src = `flow.raw(${nodes.length}节点)`;
  }
  if (!uris.length) {
    uris = await urisFromSubStore(s.name);
    if (uris.length) src = 'Sub-Store content';
  }
  console.log(`  ${JSON.stringify(s.title)}: ${uris.length} 条 ← ${src || '❌ 全部失败'}`);
  if (uris.length) picked.push({ s, uris });
}

const total = picked.reduce((a, p) => a + p.uris.length, 0);
const bk = m.bundleOfEx(cid);
console.log(`\n合计 ${total} 条 · 合集现有 ${bk ? bk.nodes.length : 0} 个 · 可删 ${picked.length}/${targets.length}`);
if (!APPLY) { console.log('[DRY-RUN]'); process.exit(0); }
if (!picked.length) { console.log('无可合并内容'); process.exit(1); }

const res = await m.addSingleNodesEx(cid, picked.flatMap((p) => p.uris));
console.log('\n' + res.text.replace(/<[^>]+>/g, ''));
const after = m.bundleOfEx(cid);
console.log(`合集现有 ${after ? after.nodes.length : 0} 个`);

console.log('\n=== 删除源订阅 ===');
for (const { s } of picked) { await m.dropSubEx(cid, s); console.log(`  已删 ${JSON.stringify(s.title)} (${s.code})`); }

m.persistEx();
console.log('\n剩余订阅:');
m.subsOf(cid).forEach((s, i) => console.log(`  ${i + 1}. ${s.title}  nodes=${(s.flow || {}).nodes}`));
console.log('已落盘');
