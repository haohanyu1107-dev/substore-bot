#!/usr/bin/env node
// 回归测试：completeClashConfig 名字重写安全（2026-09-28 name-quote 修复）
// 背景：重名节点加 " #N" 后缀时，旧实现会把名字里的引号错位写回，
// 产生 `name:"X" #2` —— `#` 成为 YAML 注释，配置整体解析失败
// （表现：NekoBox / mihomo 系客户端"导入后获取不了/0 节点"）。
process.env.BOT_TEST = '1';
const bot = await import(new URL('../bot.mjs', import.meta.url));

let pass = 0, fail = 0;
const t = (name, cond, extra) => {
  if (cond) { pass++; }
  else { fail++; console.log('  ❌', name, extra ? ':: ' + String(extra).slice(0, 140) : ''); }
};

// [1] 主案：重名 flow 节点（线上真实场景）
const in1 = `proxies:
  - {name: "US-2e_Telekomunikasyon_Sti", type: "vless", server: "179.254.94.102", port: 53510}
  - {name: "US-2e_Telekomunikasyon_Sti", type: "vmess", server: "179.253.240.117", port: 15496}
  - {name: "US-2e_Telekomunikasyon_Sti", type: "hysteria2", server: "179.254.94.102", port: 53511}
`;
const r1 = bot.completeClashConfig(in1);
t('1a 无 name:" 断行坏格式', !/name\s*:\s*"[^"]*"\s*#/.test(r1.body), r1.body.match(/name:"[^\n]*/)?.[0]);
t('1b #2 后缀存在', r1.body.includes('"US-2e_Telekomunikasyon_Sti #2"'));
t('1c #3 后缀存在', r1.body.includes('"US-2e_Telekomunikasyon_Sti #3"'));
t('1d 无 \\" 污染（策略组）', !r1.body.includes('\\"'));
t('1e dup=2', r1.dup === 2, 'dup=' + r1.dup);
const cn1 = bot.clashProxyNames(r1.body);
t('1f 策略组引用与节点名一致',
  JSON.stringify(cn1.names) === JSON.stringify(['US-2e_Telekomunikasyon_Sti', 'US-2e_Telekomunikasyon_Sti #2', 'US-2e_Telekomunikasyon_Sti #3']),
  JSON.stringify(cn1.names));

// [2] 名字含双引号
const in2 = `proxies:
  - {name: "He said \\"hi\\"", type: "vmess", server: "1.2.3.4", port: 1}
  - {name: "He said \\"hi\\"", type: "vmess", server: "1.2.3.5", port: 2}
`;
const r2 = bot.completeClashConfig(in2);
t('2a 无坏格式', !/name\s*:\s*"[^"]*"\s*#/.test(r2.body));
t('2b 转义引号保留', r2.body.includes('\\"hi\\"'));

// [3] 名字含 #
const r3 = bot.completeClashConfig(`proxies:
  - {name: "CW #1", type: "vmess", server: "1.2.3.4", port: 1}
  - {name: "CW #1", type: "vmess", server: "1.2.3.5", port: 2}
`);
t('3a 名字在引号内', r3.body.includes('"CW #1"'));
t('3b 重名 #2', r3.body.includes('"CW #1 #2"'));

// [4] 名字含 $ 序列（防 String.replace $ 展开）
const r4 = bot.completeClashConfig(`proxies:
  - {name: "a$&b", type: "vmess", server: "1.2.3.4", port: 1}
  - {name: "a$&b", type: "vmess", server: "1.2.3.5", port: 2}
`);
t('4a 名字原样', r4.body.includes('"a$&b"'));
t('4b 重名原样', r4.body.includes('"a$&b #2"'));

// [5] 零宽字符名（清洗回归）
const zw = 'Tok\u200b\u200cVLESS';
const r5 = bot.completeClashConfig(`proxies:
  - {name: "${zw}", type: "vless", server: "1.2.3.4", port: 1}
`);
t('5a 零宽已清洗', !r5.body.includes('\u200b') && !r5.body.includes('\u200c'));
t('5b 名字=TokVLESS', r5.body.includes('"TokVLESS"'));

// [6] 块式行重名（过去不生效的路径）
const r6 = bot.completeClashConfig(`proxies:
  - name: BBB
    type: vmess
    server: 1.2.3.4
  - name: BBB
    type: vmess
    server: 1.2.3.5
`);
t('6a BBB 行重写', r6.body.includes('"BBB #2"'), r6.body.split('\n').filter(l => l.includes('BBB')).join(' | '));
t('6b 块结构保持', r6.body.includes('    type: vmess'));

// [7] name:"X" 无空格形态（冒号后补空格规范化）
const r7 = bot.completeClashConfig(`proxies:
  - {name:"NoSpace", type: "vmess", server: "1.2.3.4", port: 1}
  - {name:"NoSpace", type: "vmess", server: "1.2.3.5", port: 2}
`);
t('7a 冒号后空格规范化', !/name:"/.test(r7.body));
t('7b #2 后缀', r7.body.includes('"NoSpace #2"'));

// [8] renameProxyEntry（测速改名路径）
const o8 = bot.renameProxyEntry('  - {name: "旧名字", type: "vmess", server: "1.2.3.4", port: 1}', 'n1');
t('8a flow 行改名', o8.includes('"n1"') && !o8.includes('旧名字'));
const o8b = bot.renameProxyEntry('  - {name: "x", type: "vmess", server: "1.2.3.4", port: 1}', 'n$&1');
t('8b $ 序列名安全', o8b.includes('"n$&1"'));

// [9] 幂等：无重名不改
const r9 = bot.completeClashConfig(`proxies:
  - {name: "Solo", type: "vmess", server: "1.2.3.4", port: 1}
`);
t('9a 原名保留', r9.body.includes('"Solo"'));
t('9b dup=0', r9.dup === 0);

console.log(`\n=== 名字重写安全: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);