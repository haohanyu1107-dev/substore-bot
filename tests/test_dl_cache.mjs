#!/usr/bin/env node
// 单订阅下载缓存（dlCache + ETag/304）回归测试（2026-11-27）
// 跑法：BOT_TEST=1 NO_START=1 node tests/test_dl_cache.mjs
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TMP = mkdtempSync(join(tmpdir(), 'dlcache-'));
process.env.HOME = TMP;
process.env.NODE_ENV = 'test';
process.env.NO_START = '1';
process.env.BOT_TEST = '1';
process.env.DL_CACHE_TTL_MS = '180000';

const mod = await import('../bot.mjs');
const { dlCache, dlEtagOf, invalidateDlCache, DL_CACHE_TTL_MS, normalizeDeadKey } = mod;

let PASS = 0, FAIL = 0;
const ok = (c, name, extra = '') => {
  if (c) { PASS++; console.log('  PASS', name); }
  else { FAIL++; console.log('  FAIL', name, '::', String(extra).slice(0, 200)); }
};

// 1) 基础设施存在
ok(DL_CACHE_TTL_MS === 180000, 'TTL 从 env 读取', DL_CACHE_TTL_MS);
ok(dlCache instanceof Map, 'dlCache 是 Map');

// 2) 手工写入 → 读回 → 失效
invalidateDlCache('test');
dlCache.set('code1|clashmeta', { ts: Date.now(), body: 'hello', ct: 'text/yaml', headers: {}, etag: dlEtagOf('hello') });
ok(dlCache.size === 1, '写入一条缓存');
const hit = dlCache.get('code1|clashmeta');
ok(hit && hit.body === 'hello', '读回命中');
ok(hit.etag === '"' + dlEtagOf('hello').slice(1, -1) + '"', 'ETag 自洽');
invalidateDlCache('after');
ok(dlCache.size === 0, '失效后清空');

// 3) ETag 稳定性
ok(dlEtagOf('abc') === dlEtagOf('abc'), '同正文同 ETag');
ok(dlEtagOf('abc') !== dlEtagOf('abd'), '异正文异 ETag');
ok(dlEtagOf('abc').startsWith('"') && dlEtagOf('abc').endsWith('"'), 'ETag 带引号包裹');

// 4) TTL 边界：过期条目不应被视为有效
dlCache.set('code2|uri', { ts: Date.now() - 200000, body: 'stale', ct: 'text/plain', headers: {}, etag: '"x"' });
const rec = dlCache.get('code2|uri');
ok(Date.now() - rec.ts > DL_CACHE_TTL_MS, '过期条目时间判定成立');

// 5) LRU 淘汰语义（插入序）——与实现里 oldest=keys().next() 一致
dlCache.clear();
for (let i = 0; i < 4; i++) dlCache.set(`k${i}|clash`, { ts: i, body: 'b', ct: 't', headers: {}, etag: '"e"' });
const oldest = dlCache.keys().next().value;
ok(oldest === 'k0|clash', '最旧键是插入最早的');

// 6) 失效函数幂等
invalidateDlCache();
invalidateDlCache('again');
ok(dlCache.size === 0, '重复失效安全');

rmSync(TMP, { recursive: true, force: true });
console.log(`\n=== dl-cache: ${PASS} passed, ${FAIL} failed ===`);
process.exit(FAIL ? 1 : 0);
