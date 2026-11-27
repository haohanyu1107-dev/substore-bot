#!/usr/bin/env node
// 测试总入口：逐个独立进程跑 tests/*.mjs，用真实退出码判定成败。
// 旧 run_all.sh 的问题：手写清单里 20 个文件不存在、16 个存在的测试从不运行、
// 且 `node "$t" | tail -2` 无 pipefail，退出码取 tail，永远打印通过。
// 现在：按目录发现、缺文件直接失败、超时即失败、任一失败整体退出码非 0。
import { readdirSync, existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';

const DIR = path.dirname(new URL(import.meta.url).pathname);
const ROOT = path.dirname(DIR);
const TIMEOUT_MS = Math.max(10_000, Number(process.env.TEST_TIMEOUT_MS || 180_000));
const SELF = path.basename(new URL(import.meta.url).pathname);

// 部分测试按作者本地布局 import('../src/bot.mjs')，而生产目录是扁平的（bot.mjs 在根）。
// 这里补一层符号链接，让两套布局都能跑——否则这些测试在线上永远 ERR_MODULE_NOT_FOUND，
// 看起来"有测试"，实际一条都没执行过。
const SRC = path.join(ROOT, 'src');
const DEPS = readdirSync(ROOT).filter((f) => f.endsWith('.mjs'));
if (!existsSync(SRC)) mkdirSync(SRC);
for (const f of DEPS) {
  const link = path.join(SRC, f);
  try {
    if (!existsSync(link)) symlinkSync(path.join('..', f), link);
  } catch (e) {
    console.error(`src 兼容链接失败 ${f}: ${e?.message || e}`);
  }
}

const files = readdirSync(DIR)
  .filter((f) => f.endsWith('.mjs') && f !== SELF)
  .sort();

function run(file) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(DIR, file)], {
      cwd: path.dirname(DIR),
      stdio: ['ignore', 'pipe', 'pipe'],
      // 不注入 BOT_TEST：每个测试自己决定要隔离什么（有的测试专门验证不落盘路径）。
      env: { ...process.env },
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ ok: code === 0 && !signal, code, signal, out });
    });
  });
}

let failed = 0;
for (const f of files) {
  const r = await run(f);
  if (r.ok) {
    console.log(`✅ ${f}`);
  } else {
    failed++;
    const tail = r.out.trim().split('\n').slice(-6).join('\n    ');
    console.log(`❌ ${f} (code=${r.code}${r.signal ? ` signal=${r.signal}` : ''})\n    ${tail}`);
  }
}
console.log(`\n${files.length - failed}/${files.length} 通过${failed ? `，${failed} 个失败` : ''}`);
process.exit(failed ? 1 : 0);
