// ai_probe.mjs — AI API 地址 + Key 识别与探测（2026-12-26）
//
// 与 /opt/subs-bot/ai_probe.py 使用同一套识别口径（两个 bot 行为一致）：
//   - 从任意文本里识别成对的 (AI API 地址, API Key)：
//       地址|Key、地址 Key、Key 地址、.env / JSON / YAML 片段、curl 命令、
//       URL 里的 ?key= / ?api_key= 参数……
//   - 识别「只有 AI API 地址」「只有 API Key」；已知前缀的 Key 自动推断官方地址
//   - 对每组执行 GET {base}/models 探测（OpenAI 兼容；Anthropic / Gemini 走各自端点），
//     返回 HTTP 状态、耗时、可用模型列表
//   - Key 永不回显（报告里只出现地址、状态、模型名）
//
// 入口：
//   parsed = parseAiInput(text)
//   report = await buildAiReport(text, guardedFetchText)   // 没有任何 AI 信号时返回 null

const MAX_PAIRS = 20;
const MAX_AI_URLS = 10;
const MAX_KEYS = 10;
const PROBE_TIMEOUT_MS = 12000;
const PROBE_CONCURRENCY = 5;
const PROBE_MAX_BYTES = 65536;
const AI_PROBE_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) '
  + 'Chrome/124.0 Safari/537.36 subs-bot-ai-probe/1.0';

// ── 地址识别 ────────────────────────────────────────────────
const AI_HOSTS = new Set([
  'api.openai.com', 'api.anthropic.com', 'api.deepseek.com',
  'generativelanguage.googleapis.com', 'aiplatform.googleapis.com',
  'openrouter.ai', 'api.groq.com', 'api.mistral.ai', 'api.x.ai',
  'api.together.xyz', 'api.fireworks.ai', 'api.perplexity.ai',
  'api.cohere.ai', 'api.cohere.com', 'api.cerebras.ai',
  'api.moonshot.cn', 'api.moonshot.ai', 'api.siliconflow.cn', 'api.siliconflow.com',
  'api.deepinfra.com', 'api.hyperbolic.xyz', 'api.lingyiwanwu.com',
  'api.baichuan-ai.com', 'api.01.ai', 'api.minimax.chat', 'api.minimaxi.com',
  'api.minimax.io', 'api.stepfun.com', 'api.hunyuan.cloud.tencent.com',
  'api.lkeap.cloud.tencent.com', 'dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com',
  'open.bigmodel.cn', 'ark.cn-beijing.volces.com', 'ark.ap-southeast.bytepluses.com',
  'qianfan.baidubce.com', 'aip.baidubce.com',
  'integrate.api.nvidia.com', 'api.nvidia.com',
  'api.githubcopilot.com', 'models.inference.ai.azure.com',
  'api.venice.ai', 'api.novita.ai', 'api.aimlapi.com', 'api.302.ai',
  'api.ohmygpt.com', 'api.chatanywhere.tech', 'api.chatanywhere.com.cn',
  'api.closeai-asia.com', 'api.jina.ai', 'api.voyageai.com',
  'api.elevenlabs.io', 'api.runpod.ai', 'api.replicate.com',
  'api.sambanova.ai', 'api.scaleway.ai', 'api.targon.ai', 'api.featherless.ai',
  'api.kluster.ai', 'api.lambdalabs.com', 'api.ai21.com', 'api.coze.cn', 'api.coze.com',
  'api.dify.ai', 'api.longcat.chat', 'api.intern-ai.org.cn', 'api.sensenova.cn',
  'router.huggingface.co', 'api.baseten.co', 'api.anyscale.com',
  'api.endpoints.anyscale.com', 'api.octoai.cloud', 'api.mistral.com',
]);
const AI_HOST_SUFFIXES = [
  '.openai.azure.com', '.cognitiveservices.azure.com',
  '.models.ai.azure.com', '.ai.azure.com',
];
const AI_HOST_KEYWORDS = [
  'openai', 'anthropic', 'claude', 'deepseek', 'moonshot', 'kimi', 'siliconflow',
  'dashscope', 'bigmodel', 'zhipu', 'volces', 'volcengine', 'openrouter', 'groq',
  'mistral', 'perplexity', 'gemini', 'generativelanguage', 'qwen', 'doubao',
  'baichuan', 'minimax', 'stepfun', 'hunyuan', 'lingyiwanwu', 'cohere', 'cerebras',
  'together', 'fireworks', 'xai', 'coze', 'dify', '302.ai', 'oneapi', 'newapi',
  'chatgpt', 'aihubmix', 'ohmygpt', 'chatanywhere', 'closeai', 'copilot', 'nvidia',
  'sambanova', 'novita', 'aimlapi', 'jina', 'voyage', 'elevenlabs', 'huggingface',
  'ollama', 'vllm', 'litellm', 'open-webui', 'llm', 'aiproxy',
];
const AI_PATH_STRONG = [
  '/chat/completions', '/completions', '/responses', '/v1/messages',
  '/v1/models', '/v1beta/models', '/v1/embeddings', '/embeddings',
  '/v1/images/generations', '/images/generations', '/v1/audio/speech',
  '/audio/speech', '/v1/audio/transcriptions', '/v1/rerank', '/rerank',
  '/v1beta/openai', '/compatible-mode/v1', '/api/paas/v4', '/openai/v1',
  '/v1/chat', '/api/v1/chat',
];
const AI_PATH_WEAK_RE = /\/(?:v\d+(?:\.\d+)?(?:beta\d*)?|openai|compatible-mode|api\/paas|chat|llm|ai)(?:\/|$)/i;
// 订阅链接（/subscribe、/sub/xxx、短链 /s/xxx）即使域名里带 llm/openai 字样也不算 AI 地址
const SUB_PATH_RE = /\/(?:subscribe|subscription|sub|s)(?:\/|$)/i;

export function cleanUrl(u) {
  let s = String(u || '').trim();
  while (s && '<>"\'`'.includes(s[0])) s = s.slice(1);
  while (s && '<>"\'`'.includes(s[s.length - 1])) s = s.slice(0, -1);
  const TRAIL = '.,;:!?)]}>\'"，。；：！？）】」』';
  while (s && TRAIL.includes(s[s.length - 1])) s = s.slice(0, -1);
  return s;
}

// 'strong' = 已知 AI 域名 / 明确的 AI 接口路径；'weak' = 只有 /v1、api. 前缀等弱特征。
export function aiUrlLevel(url) {
  let p;
  try { p = new URL(String(url)); } catch { return null; }
  if (p.protocol !== 'http:' && p.protocol !== 'https:') return null;
  const host = (p.hostname || '').toLowerCase();
  if (!host) return null;
  const path = (p.pathname || '').toLowerCase();
  if (SUB_PATH_RE.test(path)) return null;
  if (AI_HOSTS.has(host)
      || AI_HOST_SUFFIXES.some((s) => host.endsWith(s))
      || AI_HOST_KEYWORDS.some((k) => host.includes(k))
      || AI_PATH_STRONG.some((m) => path.includes(m))) return 'strong';
  if (AI_PATH_WEAK_RE.test(path) || /^(?:api|ai|llm|chat|gpt)\./.test(host)) return 'weak';
  return null;
}

// 跨行兜底配对时，这些站点下的链接不算 API 地址（Telegram / 代码托管 / 视频 / 社交）
const PAIR_SKIP_HOSTS = new Set([
  't.me', 'telegram.me', 'telegram.dog', 'github.com', 'gist.github.com',
  'youtube.com', 'youtu.be', 'twitter.com', 'x.com',
]);

// 强 Key 跨行配对用：域名不带 ai/api/v1 字样的普通 http 地址也可当 API 地址
// （中转站 / 自建网关常是裸域名，如 https://djb.yrr.bbroot.com），
// 只排除订阅链接与明显的非 API 站点。
export function pairCandidateUrl(url) {
  let p;
  try { p = new URL(String(url)); } catch { return false; }
  if (p.protocol !== 'http:' && p.protocol !== 'https:') return false;
  const host = (p.hostname || '').toLowerCase();
  if (!host || !host.includes('.')) return false;
  if (PAIR_SKIP_HOSTS.has(host) || host.endsWith('.telegram.org')) return false;
  const path = (p.pathname || '').toLowerCase();
  if (SUB_PATH_RE.test(path) || path.includes('subscribe')) return false;
  return true;
}

// ── Key 识别 ────────────────────────────────────────────────
// 顺序：长前缀在前（正则交替是 leftmost-first）
const KNOWN_KEY_SRC = 'sk-ant-[A-Za-z0-9_-]{20,}'
  + '|sk-proj-[A-Za-z0-9_-]{20,}'
  + '|sk-svcacct-[A-Za-z0-9_-]{20,}'
  + '|sk-or-v1-[A-Za-z0-9]{20,}'
  + '|sk-[A-Za-z0-9_-]{16,}'
  + '|AIza[0-9A-Za-z_-]{30,}'
  + '|xai-[A-Za-z0-9]{16,}'
  + '|gsk_[A-Za-z0-9]{20,}'
  + '|pplx-[A-Za-z0-9]{20,}'
  + '|nvapi-[A-Za-z0-9_-]{20,}';
const KNOWN_KEY_RE = new RegExp(KNOWN_KEY_SRC);
const KNOWN_KEY_RE_G = new RegExp(KNOWN_KEY_SRC, 'g');
const KNOWN_KEY_FULL_RE = new RegExp('^(?:' + KNOWN_KEY_SRC + ')$');

const INFER_URL_BY_PREFIX = [
  ['sk-ant-', 'https://api.anthropic.com'],
  ['sk-proj-', 'https://api.openai.com/v1'],
  ['sk-svcacct-', 'https://api.openai.com/v1'],
  ['sk-or-v1-', 'https://openrouter.ai/api/v1'],
  ['AIza', 'https://generativelanguage.googleapis.com/v1beta'],
  ['xai-', 'https://api.x.ai/v1'],
  ['gsk_', 'https://api.groq.com/openai/v1'],
  ['pplx-', 'https://api.perplexity.ai'],
  ['nvapi-', 'https://integrate.api.nvidia.com/v1'],
];
const KEY_CHARS_RE = /^[A-Za-z0-9._~+/=-]{12,256}$/;
const MODEL_NAME_RE = /^(?:gpt|chatgpt|claude|gemini|gemma|llama|qwen|deepseek|glm|moonshot|kimi|o[134]|text-|davinci|whisper|tts-|embed|bge|mistral|mixtral|doubao|ernie|hunyuan|step-|minimax|abab|yi-|baichuan|internlm)[-_a-z0-9.:]*$/i;

const URL_LABEL = '(?:base[_-]?url|baseurl|api[_-]?base|api[_-]?url|apiurl|api[_-]?endpoint|endpoint|host|url|uri)';
const KEY_LABEL = '(?:api[_-]?key|apikey|secret[_-]?key|access[_-]?token|auth[_-]?token|api[_-]?token|bearer[_-]?token|client[_-]?secret|token|key)';
const LABEL_URL_RE = new RegExp('(?<![\\w?&/.-])["\']?((?:[A-Za-z0-9]+[_-])*' + URL_LABEL + ')["\']?\\s*[:=]\\s*["\']?'
  + '(https?://[^\\s"\'<>|｜,，;；]+)', 'gi');
const LABEL_KEY_RE = new RegExp('(?<![\\w?&/.-])["\']?((?:[A-Za-z0-9]+[_-])*' + KEY_LABEL + ')["\']?\\s*[:=]\\s*["\']?'
  + '([A-Za-z0-9._~+/=-]{12,256})["\']?', 'gi');
const BEARER_RE = /\bbearer\s+([A-Za-z0-9._~+/=-]{12,256})/gi;
const URL_LABEL_TAIL_RE = /[_-]?(?:base[_-]?url|baseurl|api[_-]?base|api[_-]?url|apiurl|api[_-]?endpoint|endpoint|host|url|uri)$/i;
const KEY_LABEL_TAIL_RE = /[_-]?(?:api[_-]?key|apikey|secret[_-]?key|access[_-]?token|auth[_-]?token|api[_-]?token|bearer[_-]?token|client[_-]?secret|token|key)$/i;

const URL_TOKEN_RE = /https?:\/\/[^\s<>"'|｜,，;；、)\]}]+/gi;
const BARE_HOST_RE = /(?<![\w@./:-])((?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,}(?::\d{1,5})?(?:\/[^\s<>"'|｜,，;；、)\]}]*)?)/g;
const FILE_TLDS = new Set([
  'yaml', 'yml', 'json', 'jsonl', 'txt', 'md', 'js', 'mjs', 'ts', 'py', 'sh', 'log',
  'conf', 'cfg', 'ini', 'toml', 'xml', 'html', 'htm', 'css', 'png', 'jpg', 'jpeg',
  'gif', 'svg', 'zip', 'gz', 'tar', 'db', 'sqlite', 'sql', 'pdf', 'exe', 'bin', 'env',
  'lock', 'csv', 'tsv', 'bak', 'tmp', 'local',
]);
const QUERY_KEY_NAMES = new Set(['key', 'api_key', 'apikey', 'api-key']);
const AI_LABEL_PREFIX_RE = /^(?:API|AI|LLM|CHAT|GPT|MODEL|OPENAI|ANTHROPIC|CLAUDE|GEMINI|GOOGLE|VERTEX|DEEPSEEK|MOONSHOT|KIMI|QWEN|DASHSCOPE|ALIYUN|ZHIPU|GLM|BIGMODEL|GROQ|MISTRAL|OPENROUTER|SILICON|SILICONFLOW|XAI|PERPLEXITY|TOGETHER|FIREWORKS|COHERE|CEREBRAS|MINIMAX|HUNYUAN|BAIDU|QIANFAN|VOLC|VOLCES|ARK|DOUBAO|STEP|AZURE|COPILOT|NVIDIA|GITHUB|HF|HUGGINGFACE|CODE|CURSOR|WINDSURF|TABNINE|TRAE|CLINE|ROO)(?:_|$)/;

function labelOk(prefix) {
  return (!prefix) || AI_LABEL_PREFIX_RE.test(prefix);
}

export function looksLikeKey(v) {
  v = String(v || '').trim().replace(/^["'`]+|["'`]+$/g, '');
  if (!KEY_CHARS_RE.test(v)) return false;
  if (v.includes('://') || ['true', 'false', 'null', 'none', 'undefined'].includes(v.toLowerCase())) return false;
  if (KNOWN_KEY_FULL_RE.test(v)) return true;
  if (MODEL_NAME_RE.test(v)) return false;
  if (v.length < 16) return false;
  return /\d/.test(v) && /[A-Za-z]/.test(v);
}

export function inferUrlForKey(key) {
  for (const [pre, url] of INFER_URL_BY_PREFIX) if (String(key).startsWith(pre)) return url;
  return null;
}

function normalizeText(t) {
  return String(t || '')
    .replace(/[\u200b\u200c\u200d\ufeff]/g, '')
    .replace(/｜/g, '|').replace(/＝/g, '=').replace(/：/g, ':')
    .replace(/\u3000/g, ' ').replace(/\xa0/g, ' ');
}

function labelPrefix(label) {
  let p = String(label || '').replace(/^["']+|["']+$/g, '').toUpperCase();
  p = p.replace(URL_LABEL_TAIL_RE, '').replace(KEY_LABEL_TAIL_RE, '');
  p = p.replace(/^[_-]+|[_-]+$/g, '');
  if (['X', 'MY', 'THE', 'YOUR'].includes(p)) return '';
  if (/^(?:MY_|YOUR_|THE_)/.test(p)) p = p.slice(p.indexOf('_') + 1);
  return p;
}

// 从 URL 查询串里摘出 key/api_key 参数（Gemini 风格），返回 [去掉该参数的地址, key]。
export function splitQueryKey(url) {
  let p;
  try { p = new URL(String(url)); } catch { return [url, null]; }
  if (!p.search) return [url, null];
  const kept = new URLSearchParams();
  let key = null;
  for (const [k, v] of p.searchParams.entries()) {
    if (key === null && QUERY_KEY_NAMES.has(k.toLowerCase()) && looksLikeKey(v)) key = v;
    else kept.append(k, v);
  }
  if (key === null) return [url, null];
  const qs = kept.toString();
  const out = p.protocol + '//' + p.host + p.pathname + (qs ? '?' + qs : '');
  return [out.replace(/\/+$/, ''), key];
}

// 抽出 block 里带标签的 URL 赋值与 Key 赋值：{pos, pre, val}
function assignments(block) {
  const urls = [];
  const keys = [];
  for (const m of block.matchAll(LABEL_URL_RE)) {
    const u = cleanUrl(m[2]);
    if (/^https?:\/\//i.test(u)) urls.push({ pos: m.index, pre: labelPrefix(m[1]), val: u });
  }
  for (const m of block.matchAll(LABEL_KEY_RE)) {
    const v = String(m[2]).replace(/^["'`]+|["'`]+$/g, '');
    if (looksLikeKey(v)) keys.push({ pos: m.index, pre: labelPrefix(m[1]), val: v });
  }
  for (const m of block.matchAll(BEARER_RE)) {
    const v = String(m[1]).replace(/^["'`]+|["'`]+$/g, '');
    if (looksLikeKey(v)) keys.push({ pos: m.index, pre: '', val: v });
  }
  return [urls, keys];
}

function pairByPrefix(urls, keys, addPair) {
  const usedU = new Set();
  const usedK = new Set();
  // 第一轮只认同前缀（OPENAI_* 配 OPENAI_*，DEEPSEEK_* 配 DEEPSEEK_*）
  for (const strict of [true, false]) {
    for (let ui = 0; ui < urls.length; ui++) {
      if (usedU.has(ui) || (strict && !urls[ui].pre)) continue;
      for (let ki = 0; ki < keys.length; ki++) {
        if (usedK.has(ki) || keys[ki].pre !== urls[ui].pre) continue;
        if (addPair(urls[ui].val, keys[ki].val)) { usedU.add(ui); usedK.add(ki); break; }
      }
    }
  }
  const remU = urls.map((_, i) => i).filter((i) => !usedU.has(i));
  const remK = keys.map((_, i) => i).filter((i) => !usedK.has(i));
  if (remU.length && remK.length) {
    if (remU.length === remK.length) {
      remU.forEach((ui, n) => {
        const ki = remK[n];
        if (addPair(urls[ui].val, keys[ki].val)) { usedU.add(ui); usedK.add(ki); }
      });
    } else if (remU.length === 1) {
      for (const ki of remK) {
        if (addPair(urls[remU[0]].val, keys[ki].val)) usedK.add(ki);
      }
    } else if (remK.length === 1) {
      const pick = remU.find((i) => aiUrlLevel(urls[i].val)) ?? remU[0];
      if (addPair(urls[pick].val, keys[remK[0]].val)) { usedU.add(pick); usedK.add(remK[0]); }
    } else {
      for (const ui of remU) {
        for (const ki of remK) {
          if (usedK.has(ki)) continue;
          if (addPair(urls[ui].val, keys[ki].val)) { usedU.add(ui); usedK.add(ki); break; }
        }
      }
    }
  }
  return [usedU, usedK];
}

function blank(text, spans) {
  const chars = text.split('');
  for (const [a, b] of spans) {
    for (let i = Math.max(0, a); i < Math.min(chars.length, b); i++) chars[i] = ' ';
  }
  return chars.join('');
}

// 识别文本里的 AI API 地址 + Key。
// 返回 { pairs: [{url, key, source}], ai_urls: [str], keys: [str] }；source ∈ text|env|json|query|inferred
export function parseAiInput(text) {
  const out = { pairs: [], ai_urls: [], keys: [] };
  if (!text || !String(text).trim()) return out;
  let work = normalizeText(text);
  const seen = new Set();
  const leftUrls = [];
  const leftKeys = []; // [key, ok]

  const addPair = (url, key, source) => {
    url = normalizeBase(url);
    key = String(key || '').trim().replace(/^["'`]+|["'`]+$/g, '');
    if (!url || !key || !/^https?:\/\//i.test(url) || !looksLikeKey(key)) return false;
    const k = url + '\u0000' + key;
    if (seen.has(k)) return false;
    seen.add(k);
    out.pairs.push({ url, key, source });
    return true;
  };
  const addAiUrl = (url) => {
    const raw = cleanUrl(url).replace(/\/+$/, '');
    const u = normalizeBase(raw);
    if ((aiUrlLevel(raw) === 'strong' || aiUrlLevel(u) === 'strong') && !out.ai_urls.includes(u)) out.ai_urls.push(u);
  };
  const addLeftUrl = (u) => {
    u = cleanUrl(u).replace(/\/+$/, '');
    if (u && !leftUrls.includes(u)) leftUrls.push(u);
  };
  const addLeftKey = (k, ok) => {
    for (let i = 0; i < leftKeys.length; i++) {
      if (leftKeys[i][0] === k) { if (ok && !leftKeys[i][1]) leftKeys[i] = [k, true]; return; }
    }
    leftKeys.push([k, ok]);
  };

  // ── 1) JSON 对象块：{"base_url": "...", "api_key": "..."} ──
  let spans = [];
  for (const m of work.matchAll(/\{[^{}]*\}/g)) {
    const block = m[0];
    if (!block.includes('://')) continue;
    const [urls, keys] = assignments(block);
    if (!urls.length && !keys.length) continue;
    const [usedU, usedK] = pairByPrefix(urls, keys, (u, k) => addPair(u, k, 'json'));
    urls.forEach((x, i) => { if (!usedU.has(i)) addLeftUrl(x.val); });
    keys.forEach((x, i) => { if (!usedK.has(i)) addLeftKey(x.val, labelOk(x.pre)); });
    spans.push([m.index, m.index + block.length]);
  }
  if (spans.length) work = blank(work, spans);

  // ── 2) 带标签的赋值（.env / YAML / JSON 残留 / curl -H）──
  const [urlsA, keysA] = assignments(work);
  if (urlsA.length || keysA.length) {
    const [usedU, usedK] = pairByPrefix(urlsA, keysA, (u, k) => addPair(u, k, 'env'));
    urlsA.forEach((x, i) => { if (!usedU.has(i)) addLeftUrl(x.val); });
    keysA.forEach((x, i) => { if (!usedK.has(i)) addLeftKey(x.val, labelOk(x.pre)); });
    // 赋值片段已处理完，抹掉避免行级再配一次
    spans = [];
    for (const m of work.matchAll(LABEL_URL_RE)) spans.push([m.index, m.index + m[0].length]);
    for (const m of work.matchAll(LABEL_KEY_RE)) spans.push([m.index, m.index + m[0].length]);
    for (const m of work.matchAll(BEARER_RE)) spans.push([m.index, m.index + m[0].length]);
    work = blank(work, spans);
  }

  // ── 3) 逐行配对：地址|Key、地址 Key、Key 地址、curl、裸域名 ──
  for (const rawLine of work.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const urls = [];
    const lspans = [];
    for (const m of line.matchAll(URL_TOKEN_RE)) {
      const u = cleanUrl(m[0]);
      if (u) { urls.push(u); lspans.push([m.index, m.index + m[0].length]); }
    }
    for (const m of line.matchAll(BARE_HOST_RE)) {
      if (lspans.some(([a, b]) => m.index >= a && m.index < b)) continue;
      const host = m[1];
      const tld = host.split('/', 1)[0].split(':', 1)[0].split('.').pop().toLowerCase();
      if (FILE_TLDS.has(tld)) continue;
      const cand = 'https://' + host;
      if (aiUrlLevel(cand) || KNOWN_KEY_RE.test(line)) {
        urls.push(cand);
        lspans.push([m.index, m.index + m[0].length]);
      }
    }
    const rest = blank(line, lspans);

    const keys = [];
    const addk = (v, ok) => {
      v = String(v || '').trim().replace(/^["'`]+|["'`]+$/g, '');
      if (!v || !looksLikeKey(v)) return;
      for (let i = 0; i < keys.length; i++) {
        if (keys[i][0] === v) { if (ok && !keys[i][1]) keys[i] = [v, true]; return; }
      }
      keys.push([v, ok]);
    };
    for (const m of rest.matchAll(KNOWN_KEY_RE_G)) addk(m[0], true);
    for (const m of rest.matchAll(BEARER_RE)) addk(m[1], true);
    for (const m of rest.matchAll(LABEL_KEY_RE)) addk(m[2], labelOk(labelPrefix(m[1])));
    for (let tok of rest.split(/[\s|,，;；、]+/)) {
      tok = tok.replace(/^[\s"'`()[\]{}]+|[\s"'`()[\]{}]+$/g, '');
      if (!tok || tok.includes('=') || tok.includes(':') || tok.length < 16) continue;
      addk(tok, KNOWN_KEY_FULL_RE.test(tok));
    }

    // URL 查询串里的 key（Gemini 风格）：只在地址本身够像 AI、或 key 是已知格式时采纳
    const lineUrls = [];
    for (const u of urls) {
      const [baseU, qkey] = splitQueryKey(u);
      if (qkey && (aiUrlLevel(baseU) === 'strong' || KNOWN_KEY_FULL_RE.test(qkey))) addPair(baseU, qkey, 'query');
      else lineUrls.push(u);
    }

    const usedK = new Set();
    const pairedUrls = new Set();
    const keyVals = keys.map((x) => x[0]);
    if (lineUrls.length && keyVals.length) {
      if (lineUrls.length === 1) {
        keyVals.forEach((k, ki) => { if (addPair(lineUrls[0], k, 'text')) usedK.add(ki); });
        pairedUrls.add(0);
      } else if (lineUrls.length === keyVals.length) {
        lineUrls.forEach((u, ui) => {
          if (addPair(u, keyVals[ui], 'text')) { usedK.add(ui); pairedUrls.add(ui); }
        });
      } else if (keyVals.length === 1) {
        let pick = lineUrls.findIndex((u) => aiUrlLevel(u));
        if (pick < 0) pick = 0;
        if (addPair(lineUrls[pick], keyVals[0], 'text')) { usedK.add(0); pairedUrls.add(pick); }
      } else {
        lineUrls.forEach((u, ui) => {
          for (let ki = 0; ki < keyVals.length; ki++) {
            if (usedK.has(ki)) continue;
            if (addPair(u, keyVals[ki], 'text')) { usedK.add(ki); pairedUrls.add(ui); break; }
          }
        });
      }
    }
    lineUrls.forEach((u, ui) => { if (!pairedUrls.has(ui)) addLeftUrl(u); });
    keys.forEach(([k, ok], ki) => { if (!usedK.has(ki)) addLeftKey(k, ok); });
  }

  // ── 4) 跨行兜底：一行只有地址、下一行只有 Key ──
  let remU = leftUrls.filter((u) => aiUrlLevel(u));
  let remK = leftKeys.slice();
  if (remU.length && remK.length) {
    if (remU.length === remK.length) {
      remU.forEach((u, i) => addPair(u, remK[i][0], 'text'));
      remU = []; remK = [];
    } else if (remU.length === 1) {
      for (const item of remK.slice()) {
        if (addPair(remU[0], item[0], 'text')) remK.splice(remK.indexOf(item), 1);
      }
      remU = [];
    } else if (remK.length === 1) {
      const k0 = remK[0][0];
      for (const u of remU.slice()) {
        if (addPair(u, k0, 'text')) remU.splice(remU.indexOf(u), 1);
      }
      remK = [];
    }
  }
  for (const u of remU) addAiUrl(u);

  // ── 4b) 强 Key + 域名不带 AI 特征的地址（如 https://djb.yrr.bbroot.com）──
  //   很多中转站 / 自建网关就是裸域名。Key 是已知格式（sk-… 等）或标签像 AI 时，
  //   同条消息里任意一条不像订阅链接的 http 地址都拿来配。
  const strongK = remK.filter(([k, ok]) => KNOWN_KEY_FULL_RE.test(k) || ok);
  if (strongK.length && leftUrls.length) {
    const cand = leftUrls.filter((u) => !remU.includes(u)
      && !out.pairs.some((p) => p.url === u || p.url === normalizeBase(u))
      && pairCandidateUrl(u));
    if (cand.length) {
      if (cand.length === 1) {
        for (const item of strongK.slice()) {
          if (addPair(cand[0], item[0], 'text')) remK.splice(remK.indexOf(item), 1);
        }
      } else if (strongK.length === 1) {
        if (addPair(cand[0], strongK[0][0], 'text')) remK.splice(remK.indexOf(strongK[0]), 1);
      } else if (cand.length === strongK.length) {
        cand.forEach((u, i) => {
          if (addPair(u, strongK[i][0], 'text')) remK.splice(remK.indexOf(strongK[i]), 1);
        });
      }
    }
  }

  // ── 5) 只有 Key：已知前缀推断官方地址；其余只在格式/标签像 AI Key 时提示 ──
  const finalKeys = [];
  for (const [k, ok] of remK) {
    if (out.pairs.some((p) => p.key === k)) continue;
    const iu = inferUrlForKey(k);
    if (iu && addPair(iu, k, 'inferred')) continue;
    if ((KNOWN_KEY_FULL_RE.test(k) || ok) && !finalKeys.includes(k)) finalKeys.push(k);
  }
  out.keys = finalKeys.slice(0, MAX_KEYS);
  out.ai_urls = out.ai_urls.filter((u) => !out.pairs.some((p) => p.url === u)).slice(0, MAX_AI_URLS);
  out.pairs = out.pairs.slice(0, MAX_PAIRS);
  return out;
}

export function hasAiSignal(parsed) {
  return !!(parsed && ((parsed.pairs && parsed.pairs.length) || (parsed.ai_urls && parsed.ai_urls.length)
    || (parsed.keys && parsed.keys.length)));
}

// ── 探测 ────────────────────────────────────────────────────
const ENDPOINT_SUFFIXES = [
  '/chat/completions', '/completions', '/responses', '/messages', '/embeddings',
  '/images/generations', '/audio/speech', '/audio/transcriptions', '/rerank', '/models',
];
function stripEndpointSuffix(url) {
  const u = String(url).replace(/\/+$/, '');
  const low = u.toLowerCase();
  for (const suf of ENDPOINT_SUFFIXES) {
    if (low.endsWith(suf)) return u.slice(0, -suf.length).replace(/\/+$/, '');
  }
  return u;
}
const GEMINI_BASE_RE = /^(https?:\/\/generativelanguage\.googleapis\.com(?:\/v1(?:beta|alpha)?\d*)?)(?:\/models(?:\/.*)?)?$/i;

// 把任意 AI 接口地址归一成探测用的 base：去掉 /chat/completions 等端点后缀，
// Gemini 的 /v1beta/models/xxx:generateContent 收成 /v1beta。
export function normalizeBase(url) {
  const u = stripEndpointSuffix(cleanUrl(url).replace(/\/+$/, ''));
  let host = '';
  try { host = new URL(u).hostname.toLowerCase(); } catch { return u; }
  if (host === 'generativelanguage.googleapis.com') {
    const m = u.match(GEMINI_BASE_RE);
    if (m) {
      let root = m[1];
      if (!/\/v1(?:beta|alpha)?\d*$/i.test(root)) root += '/v1beta';
      return root;
    }
  }
  return u;
}

// 返回 [[探测地址, 请求头]]；按顺序尝试，404/405 换下一个候选。
export function buildProbeTargets(url, key) {
  const base = normalizeBase(url);
  let p;
  try { p = new URL(base); } catch { return []; }
  if (p.protocol !== 'http:' && p.protocol !== 'https:') return [];
  const host = (p.hostname || '').toLowerCase();
  if (!host) return [];
  if (host === 'generativelanguage.googleapis.com' && !base.toLowerCase().endsWith('/openai')) {
    return [[base + '/models', { 'x-goog-api-key': key, Accept: 'application/json', 'User-Agent': AI_PROBE_UA }]];
  }
  const headers = {
    Authorization: `Bearer ${key}`,
    'X-API-Key': key,
    Accept: 'application/json',
    'User-Agent': AI_PROBE_UA,
  };
  if (host === 'api.anthropic.com') {
    headers['x-api-key'] = key;
    headers['anthropic-version'] = '2023-06-01';
  }
  const versioned = /\/v\d+(?:\.\d+)?(?:beta\d*)?(?:\/openai)?$/i.test(base)
    || /(?:\/openai\/v1|\/compatible-mode\/v1|\/api\/paas\/v4|\/api\/v1)$/i.test(base);
  if (versioned) return [[base + '/models', headers]];
  return [[base + '/v1/models', headers], [base + '/models', headers]];
}

export function summarizeModels(body) {
  let data;
  try { data = JSON.parse(body); } catch { return []; }
  let arr = null;
  if (Array.isArray(data)) arr = data;
  else if (data && typeof data === 'object') {
    arr = data.data || data.models || data.result;
    if (arr && !Array.isArray(arr) && typeof arr === 'object') arr = arr.data || arr.models || [];
  }
  const ids = [];
  if (Array.isArray(arr)) {
    for (const it of arr) {
      let mid = null;
      if (it && typeof it === 'object') mid = it.id || it.name || it.model;
      else if (typeof it === 'string') mid = it;
      if (typeof mid === 'string' && mid.trim()) {
        mid = mid.trim();
        if (mid.startsWith('models/')) mid = mid.slice('models/'.length);
        if (!ids.includes(mid)) ids.push(mid);
      }
    }
  }
  return ids;
}

export function extractError(body) {
  body = String(body || '').trim();
  if (!body) return '';
  let data;
  try { data = JSON.parse(body); } catch {
    return body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
  }
  let msg = '';
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const err = data.error;
    if (err && typeof err === 'object' && !Array.isArray(err)) msg = err.message || err.msg || err.type || err.code || '';
    else if (typeof err === 'string') msg = err;
    else msg = data.message || data.msg || data.detail || data.error_msg || '';
  } else if (typeof data === 'string') msg = data;
  if (msg && typeof msg === 'object') msg = JSON.stringify(msg);
  return String(msg ?? '').replace(/\s+/g, ' ').trim().slice(0, 100);
}

const STATUS_HINTS = {
  400: '请求被拒',
  401: 'Key 无效或已失效',
  403: 'Key 无权限或地区受限',
  404: '地址不对（未找到模型列表）',
  405: '方法不被允许',
  429: '限流或额度不足',
  500: '上游错误',
  502: '上游网关错误',
  503: '上游不可用',
};

// fetchText 由调用方注入：bot.mjs 传 guardedFetchText（逐跳 SSRF 闸门 + 超时 + 字节上限）
export async function probeAiPair(url, key, fetchText) {
  const t0 = Date.now();
  const targets = buildProbeTargets(url, key);
  if (!targets.length) {
    return { ok: false, url, status: null, elapsed: 0, error: '地址格式不对', models: [], total: 0, msg: '' };
  }
  let last = null;
  for (let idx = 0; idx < targets.length; idx++) {
    const [probeUrl, headers] = targets[idx];
    let got;
    try {
      got = await fetchText(probeUrl, { headers, timeoutMs: PROBE_TIMEOUT_MS, maxBytes: PROBE_MAX_BYTES });
    } catch (e) {
      const msg = String(e && e.message ? e.message : e || '');
      const errName = /^blocked|invalid url|blocked scheme/.test(msg) ? msg : ((e && e.name) || 'Error');
      last = { ok: false, url, status: null, elapsed: (Date.now() - t0) / 1000, error: errName, models: [], total: 0, msg: '' };
      continue;
    }
    const status = Number(got && got.res ? got.res.status : 0);
    const body = String(got && got.text != null ? got.text : '');
    const elapsed = (Date.now() - t0) / 1000;
    if ((status === 404 || status === 405) && idx + 1 < targets.length) {
      last = { ok: false, url, status, elapsed, error: '', models: [], total: 0, msg: extractError(body) };
      continue;
    }
    const ok = status >= 200 && status < 300;
    const models = ok ? summarizeModels(body) : [];
    return { ok, url, status, elapsed, error: '', models: models.slice(0, 8), total: models.length, msg: ok ? '' : extractError(body) };
  }
  return last || { ok: false, url, status: null, elapsed: 0, error: '请求失败', models: [], total: 0, msg: '' };
}

export async function runAiProbe(parsed, fetchText) {
  const pairs = ((parsed && parsed.pairs) || []).slice(0, MAX_PAIRS);
  if (!pairs.length) return [];
  if (typeof fetchText !== 'function') throw new Error('ai_probe: fetchText is required');
  const results = new Array(pairs.length);
  let next = 0;
  const worker = async () => {
    while (next < pairs.length) {
      const i = next++;
      results[i] = await probeAiPair(pairs[i].url, pairs[i].key, fetchText);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, pairs.length) }, () => worker()));
  return results;
}

export function formatProbeResult(r) {
  const url = (r && r.url) || '';
  const el = Number((r && r.elapsed) || 0).toFixed(1);
  if (r && r.ok) {
    const head = `✅ ${url} → HTTP ${r.status} (${el}s)`;
    const total = Number(r.total || 0);
    const models = r.models || [];
    if (total && models.length) {
      const shown = models.slice(0, 6).join('、');
      const tail = total > models.slice(0, 6).length ? ` 等 ${total} 个` : `（共 ${total} 个）`;
      return `${head} · 模型：${shown}${tail}`;
    }
    return `${head} · 接口可用`;
  }
  const status = r ? r.status : null;
  if (status === null || status === undefined) return `❌ ${url} → ${(r && r.error) || '请求失败'} (${el}s)`;
  const hint = STATUS_HINTS[Number(status)] || '';
  const msg = String((r && r.msg) || '').trim();
  const tail = msg ? `：${msg}` : '';
  return `❌ ${url} → HTTP ${status} (${el}s) ${hint}${tail}`.replace(/\s+$/, '');
}

export function formatAiReport(parsed, results) {
  const lines = [];
  const pairs = (parsed && parsed.pairs) || [];
  if (pairs.length) {
    lines.push(`🤖 识别到 ${pairs.length} 组 AI API 地址 + Key，测试结果：`);
    for (const r of results || []) lines.push(formatProbeResult(r));
  }
  for (const u of ((parsed && parsed.ai_urls) || []).slice(0, MAX_AI_URLS)) {
    lines.push(`🔎 识别到 AI API 地址：${u}\n   缺少 Key —— 请发送「地址|Key」测试，例如：\n   ${u}|sk-xxxx`);
  }
  const nKeys = ((parsed && parsed.keys) || []).slice(0, MAX_KEYS).length;
  for (let i = 0; i < nKeys; i++) {
    lines.push('🔑 识别到 API Key（已隐藏），但未找到 API 地址。\n   请一并发送地址，例如：https://api.deepseek.com/v1|sk-xxxx');
  }
  return lines.join('\n');
}

// 识别 + 探测 + 格式化。没有任何 AI 信号时返回 null（调用方按原逻辑继续）。
export async function buildAiReport(text, fetchText) {
  const parsed = parseAiInput(text);
  if (!hasAiSignal(parsed)) return null;
  const results = await runAiProbe(parsed, fetchText);
  return formatAiReport(parsed, results);
}


// ── Rich Message 原生表格（sendRichMessage，与 bot.mjs 的 richTable 同一套样式）──
// 表格直接显示在对话框里：带边框、斑马纹，列宽超出时表格本身左右滑动。
export const RICH_MAX_MODEL_ROWS = 60;
export const RICH_MAX_CHARS = 32000;

function richEsc(v) {
  const s = v == null ? '' : String(v).replace(/\s+/g, ' ').trim();
  return (s || '-').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function richTable(head, rows) {
  const h = '<tr>' + head.map((x) => `<th>${richEsc(x)}</th>`).join('') + '</tr>';
  const body = rows.map((r) => '<tr>' + r.map((c) => `<td>${richEsc(c)}</td>`).join('') + '</tr>').join('');
  return `<table bordered striped>${h}${body}</table>`;
}

function aiRichAssemble(apiRows, shown, extra, nGroups, okN, totalModels) {
  const parts = [
    '<p><b>🤖 AI API 可用性测试</b></p>',
    `<p>📋 共 ${nGroups} 组 · 可用 ${okN} · 不可用 ${nGroups - okN} · 模型 ${totalModels} 个</p>`,
    '<h3>接口可用性</h3>',
    richTable(['接口地址', '可用性', 'HTTP', '耗时', '说明'], apiRows),
    '<h3>模型清单</h3>',
  ];
  if (shown.length) parts.push(richTable(['模型', '可用性', '来源接口'], shown));
  if (extra > 0) {
    parts.push(`<p><i>另有 ${extra} 个模型未列出（每个接口最多列 8 个，表内最多列 ${RICH_MAX_MODEL_ROWS} 行）</i></p>`);
  } else if (!shown.length) {
    parts.push('<p><i>没有可用的模型列表</i></p>');
  }
  parts.push('<p><i>可用性按 GET /models 的 HTTP 状态判定（2xx = 可用）· Key 已隐藏</i></p>');
  return parts.join('');
}

// 探测结果 → Rich Message 原生表格（接口可用性表 + 模型清单表）。
// 没有探测结果、或整条超过 Rich Message 长度上限时返回 ''，调用方回退到 formatAiReport 文本。
export function buildAiRichHtml(parsed, results) {
  const list = results || [];
  if (!list.length) return '';
  const okN = list.filter((r) => r && r.ok).length;
  const totalModels = list.reduce((s, r) => s + (r && r.ok ? Number(r.total || 0) : 0), 0);
  const apiRows = [];
  const modelRows = [];
  for (const r of list) {
    if (!r) continue;
    const url = r.url || '-';
    const el = `${Number(r.elapsed || 0).toFixed(1)}s`;
    const status = r.status;
    if (r.ok) {
      const total = Number(r.total || 0);
      const models = r.models || [];
      apiRows.push([url, '✅ 可用', String(status), el, total ? `${total} 个模型` : '接口可用（未返回模型列表）']);
      for (const m of models.slice(0, 8)) modelRows.push([m, '✅ 可用', url]);
    } else {
      let http = '-';
      let note;
      if (status === null || status === undefined) {
        note = String(r.error || '请求失败');
      } else {
        http = String(status);
        const hint = STATUS_HINTS[Number(status)] || '';
        const msg = String(r.msg || '').trim();
        note = [hint, msg].filter(Boolean).join('：') || '请求失败';
      }
      apiRows.push([url, '❌ 不可用', http, el, note]);
    }
  }
  let shown = modelRows.slice(0, RICH_MAX_MODEL_ROWS);
  for (;;) {
    const out = aiRichAssemble(apiRows, shown, modelRows.length - shown.length, list.length, okN, totalModels);
    if (out.length <= RICH_MAX_CHARS) return out;
    if (!shown.length) return '';
    shown = shown.slice(0, Math.floor(shown.length / 2));
  }
}
