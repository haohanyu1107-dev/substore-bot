// 2026-12-04 本地导入取节点回归：
// 1) SS 指向 127.0.0.1 时不能被 SSRF 守卫拦成 blocked internal target
// 2) Clash 多行 YAML 必须整段 parseNodes，不能切成碎块（蛋挞云 48 节点曾整段为 0）
import assert from 'node:assert';
import { assertFetchTargetEx, parseNodes } from '../bot.mjs';

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); console.log('ok  ' + name); pass++; }
  catch (e) { console.log('FAIL ' + name + ' :: ' + e.message); fail++; }
}
async function rejects(name, url) {
  await t(name, async () => {
    let err = null;
    try { await assertFetchTargetEx(url); } catch (e) { err = e; }
    assert.ok(err && /blocked internal target/.test(err.message), '应被拦截：' + url);
  });
}

await t('本机 Sub-Store 自身放行（不再是 SSRF 目标）', async () => {
  const u = await assertFetchTargetEx('http://127.0.0.1:8789/api/sub/x');
  assert.ok(u && u.hostname === '127.0.0.1');
});
// BOT_TEST=1 时测试白名单本身就放行回环 IP，这里只能断言 SS 的 origin 判断存在；
// 非测试环境下回环靠 ipIsBlocked 拦（见 test_fetch_guard_prod.mjs）。
await rejects('内网地址照拦', 'http://192.168.1.1/x');

const clash = `proxies:
    - client-fingerprint: chrome
      method: aes-128-gcm
      name: 香港 01
      network: tcp
      password: abc
      port: 23011
      server: cname-n-auto-tun.cnameip.xyz
      type: ss
      udp: true
    - name: 香港 02
      type: ss
      server: cname-n-auto-iepl.cnameip.xyz
      port: 23012
      cipher: aes-128-gcm
      password: def
rules:
    - MATCH,DIRECT
`;
await t('多行 Clash 整段解析出 2 个节点', async () => {
  const nodes = parseNodes(clash);
  assert.strictEqual(nodes.length, 2);
  assert.strictEqual(nodes[0].server, 'cname-n-auto-tun.cnameip.xyz');
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
