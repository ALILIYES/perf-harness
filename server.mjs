// Perf Harness - single-file dev server
// Node 24 ESM, no web framework.
// Static file host + command queue API + pi agent chat bridge (SSE).

import { createServer } from 'node:http';
import { createReadStream, createWriteStream, promises as fs, statSync, existsSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { resolve, join, relative, isAbsolute, extname } from 'node:path';
import { WebSocketServer } from 'ws';
import pty from 'node-pty';
import {
  createAgentSession,
  ModelRuntime,
  SessionManager,
  DefaultResourceLoader,
  getAgentDir,
} from '@earendil-works/pi-coding-agent';

const PORT = Number(process.env.PORT) || 8033;
const HOST = '127.0.0.1';
const JSON_LIMIT = 10 * 1024 * 1024; // 10 MB
const POLL_ONLINE_MS = 5000;
const OWNER_EXPIRE_MS = 10000; // 控制器租约：owner 超过 10s 未轮询则过期可被接管
const DONE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const DONE_MAX = 500;

const ROOT = process.cwd();
const HARNESS_DIR = resolve(ROOT, 'harness');
const UI_DIR = resolve(ROOT, 'perfetto-ui');
const TRACES_DIR = resolve(ROOT, 'traces');
// Whitelisted /vendor/<name>/* static roots (see handleStatic).
const VENDOR_DIRS = {
  'xterm': resolve(ROOT, 'node_modules', '@xterm', 'xterm'),
  'xterm-addon-fit': resolve(ROOT, 'node_modules', '@xterm', 'addon-fit'),
};

// ========================================================================
// MIME map
// ========================================================================
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.pftrace': 'application/octet-stream',
  '.gz': 'application/gzip',
  '.json.gz': 'application/gzip',
};

function mimeFor(path) {
  // Try longest suffix first so .json.gz wins over .gz.
  const lower = path.toLowerCase();
  if (lower.endsWith('.json.gz')) return 'application/gzip';
  if (lower.endsWith('.pftrace')) return 'application/octet-stream';
  const ext = extname(lower);
  return MIME[ext] || 'application/octet-stream';
}

// ========================================================================
// Command queue
// ========================================================================
const queue = new Map(); // request_id -> job
let lastPollTime = null;
let ownerCtl = null;      // 当前队列消费者（控制器实例 id）
let ownerLastSeen = 0;    // owner 最近一次 /api/next 时间戳

function nowMs() {
  return Date.now();
}

function stateCounts() {
  let queued = 0;
  let dispatched = 0;
  let done = 0;
  for (const job of queue.values()) {
    if (job.status === 'queued') queued++;
    else if (job.status === 'dispatched') dispatched++;
    else if (job.status === 'done') done++;
  }
  return { queued, dispatched, done };
}

function dequeueNext() {
  // Find the earliest queued job (by insertion order in Map + enqueued_at).
  let candidate = null;
  for (const job of queue.values()) {
    if (job.status === 'queued') {
      if (!candidate || job.enqueued_at < candidate.enqueued_at) {
        candidate = job;
      }
    }
  }
  if (candidate) {
    candidate.status = 'dispatched';
    candidate.dispatched_at = nowMs();
  }
  return candidate;
}

function cleanupDone() {
  const now = nowMs();
  // First pass: remove stale done entries.
  for (const [id, job] of queue) {
    if (job.status === 'done' && now - job.finished_at > DONE_TTL_MS) {
      queue.delete(id);
    }
  }
  // Second pass: cap total done entries to DONE_MAX, dropping oldest.
  const doneEntries = [];
  for (const [id, job] of queue) {
    if (job.status === 'done') doneEntries.push([id, job]);
  }
  if (doneEntries.length > DONE_MAX) {
    doneEntries.sort((a, b) => a[1].finished_at - b[1].finished_at);
    const toDrop = doneEntries.length - DONE_MAX;
    for (let i = 0; i < toDrop; i++) {
      queue.delete(doneEntries[i][0]);
    }
  }
}

setInterval(cleanupDone, 60_000);

// ========================================================================
// Helpers
// ========================================================================
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req, limit = JSON_LIMIT) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let received = 0;
    req.on('data', (chunk) => {
      received += chunk.length;
      if (received > limit) {
        req.destroy();
        reject(new Error('payload too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      try {
        resolve(JSON.parse(raw.toString('utf-8')));
      } catch (err) {
        reject(new Error('invalid json'));
      }
    });
    req.on('error', reject);
  });
}

function safePath(rootDir, relPath) {
  // Resolve inside rootDir and ensure the result is contained within rootDir.
  // path.relative handles both Unix and Windows separators.
  const target = resolve(join(rootDir, relPath));
  const root = resolve(rootDir);
  const rel = relative(root, target);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    return null;
  }
  return target;
}

function serveFile(res, filePath, statusCode = 200, range = null) {
  const stats = statSync(filePath);
  if (!stats.isFile()) {
    res.writeHead(404, { 'Cache-Control': 'no-cache' });
    res.end('Not found');
    return;
  }

  const totalSize = stats.size;
  const mime = mimeFor(filePath);
  const headers = {
    'Cache-Control': 'no-cache',
    'Accept-Ranges': 'bytes',
  };

  let start = 0;
  let end = totalSize - 1;
  let code = statusCode;

  if (range && range.unit === 'bytes' && range.ranges.length === 1) {
    const r = range.ranges[0];
    let s = r.start;
    let e = r.end;
    if (s === undefined && e !== undefined) {
      // suffix range: last N bytes
      s = Math.max(0, totalSize - e);
      e = totalSize - 1;
    } else {
      if (s === undefined) s = 0;
      if (e === undefined || e >= totalSize) e = totalSize - 1;
    }
    if (s > e || s >= totalSize || e < 0) {
      res.writeHead(416, {
        'Content-Range': `bytes */${totalSize}`,
        'Cache-Control': 'no-cache',
      });
      res.end('Range not satisfiable');
      return;
    }
    start = s;
    end = e;
    code = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${totalSize}`;
    headers['Content-Length'] = String(end - start + 1);
  } else {
    headers['Content-Length'] = String(totalSize);
  }

  headers['Content-Type'] = mime;
  res.writeHead(code, headers);
  const stream = createReadStream(filePath, { start, end });
  stream.pipe(res);
  stream.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(500, { 'Cache-Control': 'no-cache' });
      res.end('Read error');
    } else {
      res.destroy();
    }
  });
}

function parseRangeHeader(header, totalSize) {
  if (!header || !header.startsWith('bytes=')) return null;
  const rest = header.slice(6);
  const ranges = [];
  for (const part of rest.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [a, b] = trimmed.split('-');
    const start = a === '' ? undefined : Number(a);
    const end = b === '' ? undefined : Number(b);
    if (a !== '' && Number.isNaN(start)) return null;
    if (b !== '' && Number.isNaN(end)) return null;
    ranges.push({ start, end });
  }
  if (ranges.length === 0) return null;
  return { unit: 'bytes', ranges };
}

// ========================================================================
// Static routes
// ========================================================================
async function handleStatic(req, res, pathname) {
  if (pathname === '/' || pathname === '/harness' || pathname === '/harness/') {
    const indexPath = join(HARNESS_DIR, 'index.html');
    try {
      await fs.access(indexPath);
      serveFile(res, indexPath);
    } catch {
      const body = 'harness/index.html not ready yet (503)';
      res.writeHead(503, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
    }
    return;
  }

  if (pathname.startsWith('/harness/')) {
    const rel = pathname.slice('/harness/'.length);
    const target = safePath(HARNESS_DIR, rel);
    if (!target) {
      res.writeHead(403, { 'Cache-Control': 'no-cache' });
      res.end('Forbidden');
      return;
    }
    try {
      await fs.access(target);
      serveFile(res, target);
    } catch {
      res.writeHead(404, { 'Cache-Control': 'no-cache' });
      res.end('Not found');
    }
    return;
  }

  if (pathname.startsWith('/ui/')) {
    const rel = pathname.slice('/ui/'.length);
    const target = safePath(UI_DIR, rel);
    if (!target) {
      res.writeHead(403, { 'Cache-Control': 'no-cache' });
      res.end('Forbidden');
      return;
    }
    try {
      await fs.access(target);
      serveFile(res, target);
    } catch {
      res.writeHead(404, { 'Cache-Control': 'no-cache' });
      res.end('Not found');
    }
    return;
  }

  if (pathname.startsWith('/traces/')) {
    const rel = pathname.slice('/traces/'.length);
    const target = safePath(TRACES_DIR, rel);
    if (!target) {
      res.writeHead(403, { 'Cache-Control': 'no-cache' });
      res.end('Forbidden');
      return;
    }
    try {
      await fs.access(target);
      const range = parseRangeHeader(req.headers.range);
      serveFile(res, target, 200, range);
    } catch {
      res.writeHead(404, { 'Cache-Control': 'no-cache' });
      res.end('Not found');
    }
    return;
  }

  if (pathname.startsWith('/vendor/')) {
    // Whitelisted node_modules exposure for frontend assets (xterm.js).
    const rest = pathname.slice('/vendor/'.length);
    const slash = rest.indexOf('/');
    const name = slash > 0 ? rest.slice(0, slash) : rest;
    const rootDir = VENDOR_DIRS[name];
    const target = rootDir && slash > 0 ? safePath(rootDir, rest.slice(slash + 1)) : null;
    if (!target) {
      res.writeHead(403, { 'Cache-Control': 'no-cache' });
      res.end('Forbidden');
      return;
    }
    try {
      await fs.access(target);
      serveFile(res, target);
    } catch {
      res.writeHead(404, { 'Cache-Control': 'no-cache' });
      res.end('Not found');
    }
    return;
  }

  res.writeHead(404, { 'Cache-Control': 'no-cache' });
  res.end('Not found');
}

// ========================================================================
// LLM config (perf-harness.config.json, plaintext local file, never served)
// ========================================================================
const CONFIG_PATH = resolve(ROOT, process.env.PERF_HARNESS_CONFIG || 'perf-harness.config.json');
// pi 的 provider id 是 moonshotai/moonshotai-cn；接受常见别名并归一化。
const PROVIDER_ALIASES = {
  moonshot: 'moonshotai',
  'moonshot-cn': 'moonshotai-cn',
  kimi: 'kimi-coding',
};
const PROVIDER_ENV_KEYS = {
  moonshotai: 'MOONSHOT_API_KEY',
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
};

function normalizeProvider(provider) {
  return PROVIDER_ALIASES[provider] || provider;
}

async function readConfigFile() {
  try {
    const raw = await fs.readFile(CONFIG_PATH, 'utf-8');
    const data = JSON.parse(raw);
    return {
      provider: typeof data.provider === 'string' ? data.provider : '',
      api_key: typeof data.api_key === 'string' ? data.api_key : '',
      model: typeof data.model === 'string' ? data.model : '',
    };
  } catch {
    return { provider: '', api_key: '', model: '' };
  }
}

async function writeConfigFile(config) {
  await fs.writeFile(CONFIG_PATH, JSON.stringify(config, null, 2) + '\n', 'utf-8');
}

// Masked preview, e.g. "sk-***ab12". Never return the full key.
function keyPreview(key) {
  if (!key) return '';
  if (key.length <= 7) return '***';
  return `${key.slice(0, 3)}***${key.slice(-4)}`;
}

// sk-ant-* is clearly anthropic; a bare sk-* is ambiguous, default to moonshotai.
function guessProvider(apiKey) {
  if (apiKey.startsWith('sk-ant-')) return 'anthropic';
  return 'moonshotai';
}

// Effective view for GET /api/config: file values, else env-derived.
async function effectiveConfig() {
  const file = await readConfigFile();
  if (file.provider || file.api_key || file.model) {
    return { ...file, source: 'file' };
  }
  let provider = '';
  let model = '';
  let api_key = '';
  const spec = process.env.PERF_HARNESS_MODEL;
  if (spec && spec.includes('/')) {
    provider = spec.slice(0, spec.indexOf('/'));
    model = spec.slice(spec.indexOf('/') + 1);
  }
  for (const [p, envName] of Object.entries(PROVIDER_ENV_KEYS)) {
    const envKey = process.env[envName];
    if (envKey) {
      api_key = envKey;
      if (!provider) provider = p;
      break;
    }
  }
  return { provider, api_key, model, source: provider || api_key ? 'env' : '' };
}

// ========================================================================
// Chat bridge (pi agent session, lazy-init on first use)
// ========================================================================
const CHAT_SYSTEM_PROMPT = [
  '你是 Perfetto 性能分析助手。用户在浏览器里看着一个 Perfetto UI（页面左侧的 iframe），你通过 perfetto_* 系列工具感知和操作这个界面。',
  '',
  '工作方式：',
  '1. 先感知再操作：用 perfetto_get_state / perfetto_query / perfetto_find_tracks / perfetto_trace_bounds 拿到坐标（轨道 utid/uri、boottime 纳秒时间）后，再执行 pin/select/zoom/marker 等操作。',
  '2. 每个操作后查看返回的 receipt.verified 确认是否生效；未 verified 时要如实说明，不要盲目重试。',
  '3. 时间一律使用十进制纳秒字符串（boottime 时间域），不要用秒或毫秒。',
  '4. 回答用中文，结论必须带证据（来自工具返回的具体数据）。',
].join('\n');

const chat = {
  status: 'pending', // pending | ready | failed
  session: null,
  model: null,
  error: null,
  busy: false,
  initPromise: null,
};

async function initChatAgent() {
  const modelRuntime = await ModelRuntime.create();
  // config.json 优先：把网页配置的 key 注入 runtime（内存级，不落 SDK 的 auth.json）
  const fileConfig = await readConfigFile();
  fileConfig.provider = normalizeProvider(fileConfig.provider);
  if (fileConfig.provider && fileConfig.api_key) {
    await modelRuntime.setRuntimeApiKey(fileConfig.provider, fileConfig.api_key);
  }
  const available = await modelRuntime.getAvailable();
  let model;
  // 优先级：config.json > PERF_HARNESS_MODEL env > 第一个可用模型
  if (fileConfig.provider) {
    model = fileConfig.model
      ? available.find((m) => m.provider === fileConfig.provider && m.id === fileConfig.model)
      : available.find((m) => m.provider === fileConfig.provider);
    if (!model) {
      throw new Error(
        fileConfig.model
          ? `网页配置的模型 ${fileConfig.provider}/${fileConfig.model} 不可用（检查 API key 是否有效、模型名是否正确）`
          : `网页配置的 provider "${fileConfig.provider}" 当前无可用模型（检查 API key）`,
      );
    }
  } else if (process.env.PERF_HARNESS_MODEL) {
    const spec = process.env.PERF_HARNESS_MODEL;
    const slash = spec.indexOf('/');
    const provider = normalizeProvider(slash > 0 ? spec.slice(0, slash) : '');
    const id = slash > 0 ? spec.slice(slash + 1) : '';
    model = available.find((m) => m.provider === provider && m.id === id);
    if (!model) {
      const known = provider && id ? modelRuntime.getModel(provider, id) : undefined;
      throw new Error(
        known
          ? `模型 ${spec} 存在但不可用：缺少对应 provider 的 API key/凭证`
          : `PERF_HARNESS_MODEL="${spec}" 未匹配到任何已知模型（格式应为 provider/model-id）`,
      );
    }
  } else {
    if (available.length === 0) {
      throw new Error(
        '没有可用的 LLM 模型。点击页面顶栏「⚙ 设置」直接配置 provider + API key（推荐，立即生效）；或设置 MOONSHOT_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY 后重启；也可用 PERF_HARNESS_MODEL=provider/model-id 指定模型。',
      );
    }
    model = available[0];
  }

  const resourceLoader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: getAgentDir(),
    additionalExtensionPaths: [resolve(ROOT, 'extension', 'perfetto-tools.ts')],
    systemPrompt: CHAT_SYSTEM_PROMPT,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    model,
    thinkingLevel: 'medium',
    modelRuntime,
    resourceLoader,
    sessionManager: SessionManager.inMemory(),
    // tools: [] 的 allowlist 语义会把 extension 工具也过滤掉；
    // noTools: 'builtin' 才是"禁用 read/bash/edit/write，保留 extension 工具"。
    noTools: 'builtin',
  });
  return { session, modelName: `${model.provider}/${model.id}` };
}

function ensureChatAgent() {
  if (chat.status === 'ready') return Promise.resolve(true);
  if (chat.status === 'failed') return Promise.resolve(false);
  if (!chat.initPromise) {
    chat.initPromise = initChatAgent()
      .then(({ session, modelName }) => {
        chat.status = 'ready';
        chat.session = session;
        chat.model = modelName;
        console.log(`Chat agent ready (model: ${modelName})`);
        return true;
      })
      .catch((err) => {
        chat.status = 'failed';
        chat.error = err?.message ?? String(err);
        console.error(`Chat agent unavailable: ${chat.error}`);
        return false;
      });
  }
  return chat.initPromise;
}

// Hot reset after /api/config changes: drop cached state and old session,
// next /api/chat or /api/chat/info lazily re-inits with the new config.
function resetChatAgent() {
  const old = chat.session;
  chat.status = 'pending';
  chat.session = null;
  chat.model = null;
  chat.error = null;
  chat.initPromise = null;
  if (old) {
    if (chat.busy) old.abort().catch(() => {});
    try {
      old.dispose();
    } catch {
      // best effort
    }
  }
}

function sseSend(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

// Pull receipt.verified out of an extension tool result (details.receipt).
function receiptVerified(result) {
  return result?.details?.receipt?.verified === true;
}

async function handleChatPost(req, res) {
  const ok = await ensureChatAgent();
  if (!ok) {
    sendJson(res, 503, { ok: false, error: 'chat agent unavailable', reason: chat.error });
    return;
  }
  if (chat.busy) {
    sendJson(res, 429, { ok: false, error: 'busy' });
    return;
  }
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, 400, { ok: false, error: err.message });
    return;
  }
  const message = typeof body?.message === 'string' ? body.message.trim() : '';
  if (!message) {
    sendJson(res, 400, { ok: false, error: 'message required' });
    return;
  }

  chat.busy = true;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  let closed = false;
  const send = (event, data) => {
    if (closed) return;
    try {
      sseSend(res, event, data);
    } catch {
      closed = true;
    }
  };
  // LLM failures don't reject prompt(): they surface as a message_end with
  // stopReason "error" (or a final failed auto_retry_end). Capture and
  // forward as an SSE error event so the client sees what happened.
  let runError = null;
  const unsubscribe = chat.session.subscribe((event) => {
    if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta') {
      send('delta', { text: event.assistantMessageEvent.delta });
    } else if (event.type === 'tool_execution_start') {
      send('tool', { name: event.toolName, status: 'running' });
    } else if (event.type === 'tool_execution_end') {
      send('tool', {
        name: event.toolName,
        status: event.isError ? 'error' : 'done',
        verified: receiptVerified(event.result),
      });
    } else if (event.type === 'message_end' && event.message?.role === 'assistant' && event.message?.stopReason === 'error') {
      runError = event.message.errorMessage || 'LLM 调用失败';
    } else if (event.type === 'auto_retry_end' && !event.success && event.finalError) {
      runError = event.finalError;
    }
  });
  // Client disconnected mid-prompt: unsubscribe and abort the run.
  // chat.busy is false once the prompt settled, so the close that follows
  // a normal res.end() will not abort anything.
  res.on('close', () => {
    closed = true;
    unsubscribe();
    if (chat.busy) chat.session.abort().catch(() => {});
  });

  try {
    await chat.session.prompt(message);
    if (runError) send('error', { message: runError });
    send('done', {});
  } catch (err) {
    send('error', { message: err?.message ?? String(err) });
  } finally {
    unsubscribe();
    chat.busy = false;
    if (!closed) res.end();
  }
}

// ========================================================================
// Terminal bridge (xterm.js <-> WebSocket /api/terminal <-> node-pty pi CLI)
// ========================================================================
// Protocol: server -> client is raw PTY output as text frames;
// client -> server is JSON: {type:'input', data} writes to the PTY,
// {type:'resize', cols, rows} calls pty.resize().
const PI_CLI_PATH = resolve(ROOT, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'cli.js');
const PTY_DEFAULT_COLS = 120;
const PTY_DEFAULT_ROWS = 30;
const livePtys = new Set();

const wss = new WebSocketServer({ noServer: true });

wss.on('connection', async (ws) => {
  // 网页设置（perf-harness.config.json）以 CLI 参数传给 pi，优先于环境变量；
  // 文件为空时不加参数，pi 走自己的 auth.json（/login）或环境变量。
  const cfg = await readConfigFile();
  const provider = normalizeProvider(cfg.provider);
  const piArgs = [PI_CLI_PATH, '-e', './extension/perfetto-tools.ts'];
  if (cfg.api_key) piArgs.push('--api-key', cfg.api_key);
  if (provider && cfg.model) piArgs.push('--model', `${provider}/${cfg.model}`);
  else if (provider) piArgs.push('--provider', provider);
  const term = pty.spawn(process.execPath, piArgs, {
    name: 'xterm-256color',
    cols: PTY_DEFAULT_COLS,
    rows: PTY_DEFAULT_ROWS,
    cwd: ROOT,
    env: { ...process.env, COLORTERM: 'truecolor' },
  });
  livePtys.add(term);

  term.onData((data) => {
    if (ws.readyState === ws.OPEN) ws.send(data);
  });
  term.onExit(({ exitCode }) => {
    if (ws.readyState === ws.OPEN) {
      ws.send(`\r\n\x1b[31m[pi 进程已退出 (exit ${exitCode})]\x1b[0m\r\n`);
    }
    try {
      ws.close();
    } catch {
      // already closed
    }
  });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return; // ignore non-JSON frames
    }
    if (msg.type === 'input' && typeof msg.data === 'string') {
      term.write(msg.data);
    } else if (msg.type === 'resize' && msg.cols > 0 && msg.rows > 0) {
      try {
        term.resize(Math.min(Math.floor(msg.cols), 500), Math.min(Math.floor(msg.rows), 200));
      } catch {
        // PTY may already be dead
      }
    }
  });

  ws.on('close', () => {
    livePtys.delete(term);
    try {
      term.kill();
    } catch {
      // already dead
    }
  });
});

function killAllPtys() {
  for (const term of livePtys) {
    try {
      term.kill();
    } catch {
      // already dead
    }
  }
  livePtys.clear();
}

process.on('exit', killAllPtys);
process.on('SIGINT', () => {
  killAllPtys();
  process.exit(0);
});
process.on('SIGTERM', () => {
  killAllPtys();
  process.exit(0);
});

// ========================================================================
// API routes
// ========================================================================
async function handleApi(req, res, pathname) {
  if (pathname === '/api/traces' && req.method === 'GET') {
    // 顶栏 trace 选择框的数据源：列出 traces/ 下的文件（不含子目录、隐藏文件）
    try {
      const entries = await fs.readdir(TRACES_DIR, { withFileTypes: true });
      const traces = entries
        .filter((e) => e.isFile() && !e.name.startsWith('.'))
        .map((e) => e.name)
        .sort();
      sendJson(res, 200, { traces });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: `读取 traces/ 失败: ${err.message}` });
    }
    return;
  }

  if (pathname === '/api/traces' && req.method === 'POST') {
    // 上传 trace 文件到 traces/（tab 条「+」按钮）。body 为原始文件字节流，
    // 流式落盘，不走 JSON 大小限制。?name= 原始文件名（只取 basename）。
    const url = new URL(req.url, `http://${HOST}:${PORT}`);
    const rawName = url.searchParams.get('name') || 'trace.pftrace';
    const base = rawName.split(/[\\/]/).pop().replace(/[^\w.() \-一-鿿]/g, '_') || 'trace.pftrace';
    // 重名自动追加 -1/-2… 后缀，不覆盖已有文件
    let name = base;
    for (let i = 1; existsSync(join(TRACES_DIR, name)); i++) {
      const dot = base.lastIndexOf('.');
      name = dot > 0 ? `${base.slice(0, dot)}-${i}${base.slice(dot)}` : `${base}-${i}`;
    }
    try {
      await pipeline(req, createWriteStream(join(TRACES_DIR, name)));
      sendJson(res, 200, { ok: true, name });
    } catch (err) {
      await fs.rm(join(TRACES_DIR, name), { force: true }).catch(() => {});
      sendJson(res, 500, { ok: false, error: `保存上传失败: ${err.message}` });
    }
    return;
  }

  if (pathname === '/api/state' && req.method === 'GET') {
    const now = nowMs();
    const counts = stateCounts();
    sendJson(res, 200, {
      controller_online: lastPollTime !== null && now - lastPollTime < POLL_ONLINE_MS,
      last_poll_ms: lastPollTime,
      owner_ctl: ownerCtl,
      queued: counts.queued,
      dispatched: counts.dispatched,
      done: counts.done,
    });
    return;
  }

  if (pathname === '/api/enqueue' && req.method === 'POST') {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
      return;
    }
    const { request_id, action, params } = body || {};
    if (typeof request_id !== 'string' || request_id === '') {
      sendJson(res, 400, { ok: false, error: 'request_id required' });
      return;
    }
    const existing = queue.get(request_id);
    if (existing && existing.status !== 'done') {
      sendJson(res, 409, { ok: false, error: 'duplicate' });
      return;
    }
    queue.set(request_id, {
      status: 'queued',
      action,
      params: params ?? null,
      receipt: null,
      enqueued_at: nowMs(),
      dispatched_at: null,
      finished_at: null,
    });
    sendJson(res, 200, { ok: true, status: 'queued' });
    return;
  }

  if (pathname === '/api/next' && req.method === 'GET') {
    // 单消费者租约：只有 owner 控制器能取命令（防多页面竞争同一队列）。
    // owner 10s 不轮询则过期，下一个带 ctl 的轮询者接管。
    const url = new URL(req.url, `http://${HOST}:${PORT}`);
    const ctl = url.searchParams.get('ctl');
    const now = nowMs();
    if (ownerCtl !== null && now - ownerLastSeen > OWNER_EXPIRE_MS) {
      ownerCtl = null; // 过期，等待接管
    }
    if (ctl && (ownerCtl === null || ctl === ownerCtl)) {
      ownerCtl = ctl;
      ownerLastSeen = now;
      lastPollTime = now;
      const job = dequeueNext();
      if (!job) {
        sendJson(res, 200, {});
        return;
      }
      sendJson(res, 200, {
        request_id: [...queue.entries()].find(([, v]) => v === job)[0],
        action: job.action,
        params: job.params,
      });
      return;
    }
    // 非 owner（或无 ctl 的旧控制器）：待机，不更新心跳、不派发
    sendJson(res, 200, { standby: true, owner: ownerCtl !== null });
    return;
  }

  if (pathname === '/api/result' && req.method === 'POST') {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
      return;
    }
    const { request_id, receipt } = body || {};
    if (typeof request_id !== 'string' || request_id === '') {
      sendJson(res, 400, { ok: false, error: 'request_id required' });
      return;
    }
    // 只接受 owner 控制器的回执（receipt.ctl 必须匹配当前 owner）
    if (ownerCtl !== null && receipt && receipt.ctl !== undefined && receipt.ctl !== ownerCtl) {
      sendJson(res, 409, { ok: false, error: 'not owner' });
      return;
    }
    const job = queue.get(request_id);
    if (!job) {
      sendJson(res, 404, { ok: false, error: 'not found' });
      return;
    }
    job.receipt = receipt ?? null;
    job.status = 'done';
    job.finished_at = nowMs();
    sendJson(res, 200, { ok: true });
    return;
  }

  if (pathname === '/api/result' && req.method === 'GET') {
    const url = new URL(req.url, `http://${HOST}:${PORT}`);
    const request_id = url.searchParams.get('request_id');
    if (!request_id) {
      sendJson(res, 400, { ok: false, error: 'request_id required' });
      return;
    }
    const job = queue.get(request_id);
    if (!job) {
      sendJson(res, 404, { ok: false, error: 'not found' });
      return;
    }
    const resp = { status: job.status };
    if (job.status === 'done') {
      resp.receipt = job.receipt;
    }
    sendJson(res, 200, resp);
    return;
  }

  if (pathname === '/api/config' && req.method === 'GET') {
    const eff = await effectiveConfig();
    sendJson(res, 200, {
      provider: eff.provider,
      model: eff.model,
      api_key_set: eff.api_key !== '',
      api_key_preview: keyPreview(eff.api_key),
      source: eff.source || null,
    });
    return;
  }

  if (pathname === '/api/config' && req.method === 'POST') {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
      return;
    }
    // Only provider/api_key/model are writable; keys absent from the body
    // keep their current values, api_key: "" explicitly clears.
    const config = await readConfigFile();
    for (const key of ['provider', 'api_key', 'model']) {
      if (key in (body || {})) {
        config[key] = typeof body[key] === 'string' ? body[key].trim() : '';
      }
    }
    config.provider = normalizeProvider(config.provider);
    let providerGuessed = false;
    if (config.api_key && !config.provider) {
      config.provider = guessProvider(config.api_key);
      providerGuessed = true;
    }
    if (config.model && !config.provider) {
      sendJson(res, 400, { ok: false, error: '指定 model 时必须同时提供 provider' });
      return;
    }
    try {
      await writeConfigFile(config);
    } catch (err) {
      sendJson(res, 500, { ok: false, error: `写入 perf-harness.config.json 失败: ${err.message}` });
      return;
    }
    resetChatAgent();
    // 右侧 pi 终端也要吃新配置：杀掉现有 PTY，客户端检测到预期内断连后
    // 会自动重连，新进程以上面的 CLI 参数启动。
    killAllPtys();
    const resp = { ok: true, provider: config.provider, model: config.model };
    if (providerGuessed) {
      resp.provider_guessed = true; // key 前缀推断，sk- 缺省按 moonshot 处理
    }
    sendJson(res, 200, resp);
    return;
  }

  if (pathname === '/api/chat/info' && req.method === 'GET') {
    const ok = await ensureChatAgent();
    if (ok) {
      sendJson(res, 200, { model: chat.model, available: true });
    } else {
      sendJson(res, 200, { model: null, available: false, reason: chat.error });
    }
    return;
  }

  if (pathname === '/api/chat' && req.method === 'POST') {
    await handleChatPost(req, res);
    return;
  }

  sendJson(res, 404, { ok: false, error: 'not found' });
}

// ========================================================================
// Router
// ========================================================================
const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const pathname = url.pathname;

  try {
    if (pathname.startsWith('/api/')) {
      await handleApi(req, res, pathname);
    } else {
      await handleStatic(req, res, pathname);
    }
  } catch (err) {
    console.error('Request handler error:', err);
    if (!res.headersSent) {
      sendJson(res, 500, { ok: false, error: 'internal server error' });
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Perf Harness server running at http://${HOST}:${PORT}/`);
});

// WebSocket upgrade: only /api/terminal, everything else is rejected.
server.on('upgrade', (req, socket, head) => {
  const { pathname } = new URL(req.url, `http://${HOST}:${PORT}`);
  if (pathname === '/api/terminal') {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  } else {
    socket.destroy();
  }
});
