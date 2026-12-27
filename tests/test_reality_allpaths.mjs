// Reality 字段全路径回归（2026-10-18）
// 背景：同一份节点数据，公钥在节点对象里有 4 种落法：
//   node.pbk / node.sid                  ← URI 解析器
//   node.publicKey / node.shortId        ← 部分 JSON 来源
//   node.reality['public-key']           ← Clash YAML / JSON 流式解析器
//   node['reality-opts']['public-key']   ← Sub-Store 直出
// 历史上各输出路径各读一种，导致「换个格式就丢公钥」——Clash 修好之后
// Egern / Surge / Loon / Surfboard / URI(V2Ray·Shadowrocket) 仍然是空的。
// 本测试对 4 种输入形态 × 5 个输出路径做参数化断言。
process.env.BOT_TEST = '1';
process.env.BOT_TOKEN = 'TEST-NO-SEND';
process.env.DB_FILE = '/tmp/reality-test-db.json';
process.env.SUBSTORE_URL = 'http://127.0.0.1:18990';   // mock，绝不碰生产
import fs from 'node:fs';

fs.writeFileSync('/tmp/reality-test-db.json', JSON.stringify({ users: {}, shorts: {}, codes: {} }));

const SRC = new URL('../bot.mjs', import.meta.url).pathname;
const TMP = '/tmp/bot-reality-' + process.pid + '.mjs';
fs.writeFileSync(TMP, fs.readFileSync(SRC, 'utf8') + '\nexport { realityKeys, isRealityNode, egernYamlFromNodes, uriFromNode };\n'); // 一次写出，避免 tmpfs 上 copy/append 的 EACCES
// bot.mjs 在 /tmp 下运行，必须能解析它的本地依赖
for (const dep of ['compat_node.mjs', 'qr.mjs', 'ai_probe.mjs']) {
  fs.writeFileSync('/tmp/' + dep, fs.readFileSync(new URL('../' + dep, import.meta.url).pathname, 'utf8'));
}
const m = await import(TMP);

const PBK = 'SBOz1K1bsLHUApE1s-cdjnj7T9Fe7T8tMngbva-kYj0';
const SID = 'f55cf9e1';

const shapes = {
  'node.pbk/sid（URI 解析器形态）': { pbk: PBK, sid: SID },
  'node.publicKey/shortId（JSON 来源）': { publicKey: PBK, shortId: SID },
  "node.reality['public-key']（Clash YAML 解析器）": { reality: { 'public-key': PBK, 'short-id': SID } },
  "node['reality-opts']（Sub-Store 直出）": { 'reality-opts': { 'public-key': PBK, 'short-id': SID } },
};

function mkNode(extra) {
  return {
    name: 'reality-test', type: 'vless', server: '1.2.3.4', port: 443,
    uuid: '11111111-1111-1111-1111-111111111111',
    flow: 'xtls-rprx-vision', network: 'tcp', tls: 'Reality',
    servername: 'www.apple.com', 'client-fingerprint': 'chrome',
    ...extra,
  };
}

let pass = 0, fail = 0;
const ok = (cond, label) => {
  if (cond) { pass++; console.log('  PASS ' + label); }
  else { fail++; console.log('  FAIL ' + label); }
};

for (const [shapeName, extra] of Object.entries(shapes)) {
  console.log('\n[' + shapeName + ']');
  const node = mkNode(extra);

  // 1) 共享解析器
  const rk = m.realityKeys(node);
  ok(rk.pbk === PBK, 'realityKeys 取到公钥');
  ok(rk.sid === SID, 'realityKeys 取到短 ID');

  // 2) Clash
  const clash = m.clashYamlFromNodes([node]);
  ok(clash.includes(PBK), 'Clash 输出含公钥');
  ok(clash.includes(SID), 'Clash 输出含短 ID');
  ok(clash.includes('client-fingerprint'), 'Clash 输出含 uTLS 指纹');

  // 3) Egern
  const egern = m.egernYamlFromNodes([node]);
  ok(egern.includes(PBK), 'Egern 输出含公钥');
  ok(egern.includes(SID), 'Egern 输出含短 ID');

  // 4) Loon / Surge 行格式
  const loon = m.legacyProxyLinesFromNodes([node], 'loon').join('\n');
  ok(loon.includes('reality-public-key=' + PBK), 'Loon 行含 reality-public-key');
  ok(loon.includes('reality-short-id=' + SID), 'Loon 行含 reality-short-id');

  // 5) URI（V2Ray / Shadowrocket / URI 共用）
  const uri = m.uriFromNode(node);
  ok(uri.includes('security=reality'), 'URI 输出 security=reality');
  ok(uri.includes('pbk=' + PBK), 'URI 输出含 pbk');
  ok(uri.includes('sid=' + SID), 'URI 输出含 sid');

  // 6) sing-box
  const sb = JSON.stringify(m.singboxOutboundFromNode(node));
  ok(sb.includes(PBK), 'sing-box 输出含 public_key');
  ok(sb.includes('utls') || sb.includes('fingerprint'), 'sing-box 输出含 uTLS');
}

// 7) 反向：普通 TLS 节点不能被误标成 reality
console.log('\n[普通 TLS 节点不应被标成 reality]');
const plain = mkNode({ tls: 'TLS' });
delete plain.pbk; delete plain.reality;
ok(!m.isRealityNode(plain), 'isRealityNode 对普通 TLS 返回 false');
ok(!m.uriFromNode(plain).includes('security=reality'), 'URI 输出不是 reality');

// 8) ws + reality 也要带公钥（Egern ws 分支曾漏挂）
console.log('\n[ws + reality]');
const wsNode = mkNode({ network: 'ws', path: '/x', host: 'cdn.example.com', reality: { 'public-key': PBK, 'short-id': SID } });
ok(m.egernYamlFromNodes([wsNode]).includes(PBK), 'Egern ws 分支含公钥');
ok(m.uriFromNode(wsNode).includes('pbk=' + PBK), 'URI ws 分支含 pbk');

try { fs.unlinkSync(TMP); } catch {}

console.log(`\n=== reality allpaths: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
