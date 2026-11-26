// 二维码 / 图片订阅识别（2026-11-05）
//
// 背景：客户端（尤其是 TG 内置代理的 fork）导入订阅时会给用户看一张二维码图，
// 用户想直接把那张图转给 bot 识别。此前 bot 只接文本与文档，图片消息直接落到
// 普通消息处理被丢弃。
//
// 依赖外部 zbarimg（Debian: apt-get install --no-install-recommends libzbar0t64 zbar-tools）。
// 缺失时返回明确错误，不静默失败、不 fallback 到「假装没识别到」。
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

// 单次解码上限：Telegram photo 最大 10MB，正常二维码图几百 KB，超限直接拒绝
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

let zbarcache = null;
async function zbarPath() {
  if (zbarcache !== null) return zbarcache;
  const cands = [
    '/usr/bin/zbarimg',
    '/usr/local/bin/zbarimg',
  ];
  for (const p of cands) {
    try {
      await fs.access(p, fs.constants.X_OK);
      zbarcache = p;
      return p;
    } catch { /* 继续找下一个 */ }
  }
  zbarcache = '';
  return '';
}

function runZbar(bin, file) {
  return new Promise((resolve) => {
    // --raw 只出内容，-q 静音，-- 防止文件名被当参数
    execFile(bin, ['--raw', '-q', '--', file], { timeout: 15000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve({ ok: false, code: err.code, stderr: String(err.stderr || err.message || '') });
      resolve({ ok: true, text: String(stdout || '').trim() });
    });
  });
}

// 从图片 buffer 里识别二维码文本。一张图可能贴了多个码，逐行返回。
// 返回 { ok, texts: string[], error? }
export async function decodeQrImage(buffer) {
  if (!buffer || !buffer.length) return { ok: false, texts: [], error: '图片内容为空' };
  if (buffer.length > MAX_IMAGE_BYTES) {
    return { ok: false, texts: [], error: `图片过大（${(buffer.length / 1048576).toFixed(1)}MB，上限 10MB）` };
  }
  const bin = await zbarPath();
  if (!bin) {
    return {
      ok: false,
      texts: [],
      error: '服务端未安装二维码解码组件（zbarimg），请先装 libzbar0t64 与 zbar-tools',
    };
  }
  const tmp = path.join(os.tmpdir(), `qr-${crypto.randomBytes(8).toString('hex')}.img`);
  try {
    await fs.writeFile(tmp, buffer);
    const r = await runZbar(bin, tmp);
    if (!r.ok) {
      // zbar 对「图里没有二维码」返回 exit 4，这是正常结果不是故障
      if (r.code === 4) return { ok: true, texts: [] };
      return { ok: false, texts: [], error: `解码失败：${r.stderr.slice(0, 160)}` };
    }
    const texts = r.text.split('\n').map((s) => s.trim()).filter(Boolean);
    return { ok: true, texts };
  } finally {
    fs.unlink(tmp).catch(() => {});
  }
}

// 从 Telegram photo 消息里取最大的那张图的 file_id
export function largestPhoto(msg) {
  const arr = msg?.photo;
  if (!Array.isArray(arr) || !arr.length) return null;
  let best = arr[0];
  for (const p of arr) {
    if ((p.width || 0) * (p.height || 0) > (best.width || 0) * (best.height || 0)) best = p;
  }
  return best?.file_id || null;
}

// ────────── 二维码生成（导出用）──────────
// 依赖 qrencode（Debian: qrencode 包）。生成 1-bit 单色 PNG，几百字节，
// 直接作为 /q/{code}/{target}.png 的响应体，页面用 <img> 引用即可。
const MAX_QR_TEXT_BYTES = 2048; // 二维码容量上限（byte 模式 M 级约 2331 字节）

let qrenccache = null;
async function qrencodePath() {
  if (qrenccache !== null) return qrenccache;
  for (const p of ['/usr/bin/qrencode', '/usr/local/bin/qrencode']) {
    try {
      await fs.access(p, fs.constants.X_OK);
      qrenccache = p;
      return p;
    } catch { /* 继续找 */ }
  }
  qrenccache = '';
  return '';
}

function runQrencode(bin, txtPath, outPath) {
  return new Promise((resolve) => {
    const cp = spawn(
      bin,
      // -s 8：每模块 8 像素；-m 2：静区 2 模块；-l M：纠错等级（容错与容量的平衡）
      // qrencode 不支持从 stdin 读，必须先落临时文件
      ['-t', 'PNG', '-s', '8', '-m', '2', '-l', 'M', '-o', outPath, '-r', txtPath],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let stderr = '';
    const timer = setTimeout(() => { try { cp.kill('SIGKILL'); } catch { /* 已退出 */ } }, 5000);
    cp.stderr.on('data', (d) => { stderr += String(d); });
    cp.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, stderr: e.message }); });
    cp.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, code, stderr }); });
  });
}

export async function qrPngBuffer(text) {
  const t = String(text || '');
  if (!t) return { ok: false, error: '内容为空' };
  if (Buffer.byteLength(t, 'utf8') > MAX_QR_TEXT_BYTES) {
    return { ok: false, error: `链接过长（${Buffer.byteLength(t)} 字节），二维码容量上限 ${MAX_QR_TEXT_BYTES} 字节` };
  }
  const bin = await qrencodePath();
  if (!bin) return { ok: false, error: '服务端未安装二维码生成组件（qrencode）' };
  const rand = crypto.randomBytes(8).toString('hex');
  const txtPath = path.join(os.tmpdir(), `qg-${rand}.txt`);
  const tmp = path.join(os.tmpdir(), `qg-${rand}.png`);
  try {
    await fs.writeFile(txtPath, t);
    const r = await runQrencode(bin, txtPath, tmp);
    if (!r.ok) return { ok: false, error: `生成失败：${r.stderr.slice(0, 160)}` };
    const buf = await fs.readFile(tmp);
    return { ok: true, buffer: buf };
  } finally {
    fs.unlink(txtPath).catch(() => {});
    fs.unlink(tmp).catch(() => {});
  }
}
