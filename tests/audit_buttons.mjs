// 按钮可用性审计：检查所有 callback_data 是否都有对应处理分支
process.env.BOT_TEST = '1';
process.env.DB_FILE = '/tmp/audit-db.json';
import fs from 'node:fs';
fs.writeFileSync('/tmp/audit-db.json', JSON.stringify({ users: {}, shorts: {}, codes: {} }));
const src = fs.readFileSync(new URL('../bot.mjs', import.meta.url).pathname, 'utf8');

// 1. 找出所有生成的 callback_data 模式
const produced = new Set();
const prodRx = /callback_data:\s*`([^`]+)`|callback_data:\s*'([^']+)'/g;
let m;
while ((m = prodRx.exec(src))) {
  const raw = m[1] || m[2];
  // 提取操作前缀
  const op = raw.split(':')[0].replace(/\$\{[^}]+\}/g, 'X');
  produced.add(op + ':' + raw);
}
console.log('=== 生成的 callback_data 操作类型 ===');
const ops = new Set();
for (const p of produced) ops.add(p.split(':')[0]);
console.log([...ops].join(', '));

// 2. 找出所有处理分支
const handled = new Set();
const h1 = /op === '([a-z0-9]+)'/g;
while ((m = h1.exec(src))) handled.add(m[1]);
const h2 = /if \(op === '([a-z0-9]+)'\)/g;
while ((m = h2.exec(src))) handled.add(m[1]);
console.log('\n=== 处理分支 ===');
console.log([...handled].join(', '));

// 3. 对比
// auth:* 由 handleAuthCallback 统一处理（不是 op === 形式），正则拍不到，不算缺失
// sclean 已无新按钮触发，但保留用于兼容聊天记录里的旧消息
const SPECIAL_HANDLERS = new Set(['auth']);
const LEGACY_OPS = new Set(['sclean']);
const missing = [...ops].filter(o => !handled.has(o) && o !== 'X' && !SPECIAL_HANDLERS.has(o));
console.log('\n=== 缺失处理的操作 ===');
if (missing.length) console.log('❌', missing.join(', '));
else console.log('✅ 全部有处理');

// 4. 检查未使用的处理分支
const unused = [...handled].filter(h => !ops.has(h) && !LEGACY_OPS.has(h));
console.log('\n=== 未被任何按钮触发的处理 ===');
console.log(unused.length ? unused.join(', ') : '(无)');

// 5. callback_data 长度检查（TG 限制 64 字节）
console.log('\n=== callback_data 长度 ===');
const tooLong = [];
for (const p of produced) {
  // 模拟最坏情况（code 为 6 字符）
  const sample = p.replace(/\$\{entry\.code\}|\$\{code\}/g, 'abc123');
  if (sample.length > 64) tooLong.push(sample);
}
console.log(tooLong.length ? '❌ 超长: ' + tooLong.join(', ') : '✅ 全部 ≤64 字节');
