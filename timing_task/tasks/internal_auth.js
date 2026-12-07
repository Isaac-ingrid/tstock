/**
 * timing_task/tasks/internal_auth.js
 *
 * 与 FastAPI `backend/internal_auth.py` 对齐的内部共享密钥管理、作用域子凭据派生及策略建档回调工具：
 * 1. 按 `.env.local` > `.env` > `backend/.env` 优先级读取配置，支持 `envRoot` / `disableDotenv` 隔离；
 * 2. 使用跨进程锁 + `0o600` 临时文件 + 原子重命名安全初始化并自愈空 `internal_cron_token` 文件；
 * 3. 基于主密钥 HMAC-SHA256 派生仅限本机回环 `/api/proxy` 使用的 `X-Internal-Proxy-Token`。
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const TASKS_DIR = __dirname;
const PROJECT_ROOT = path.resolve(TASKS_DIR, '..', '..');
const DEFAULT_DATA_DIR = path.join(PROJECT_ROOT, 'data');
const PROXY_TOKEN_DOMAIN = 'tstock-internal-proxy-v1';

const _tokenCache = new Map();
const _sleepBuf = new Int32Array(new SharedArrayBuffer(4));

function syncSleepMs(ms) {
  try {
    Atomics.wait(_sleepBuf, 0, 0, Math.max(1, ms | 0));
  } catch (_) {}
}

function readEnvCronToken(envPath) {
  try {
    if (!fs.existsSync(envPath)) return '';
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const m = trimmed.match(/^TSTOCK_INTERNAL_CRON_TOKEN\s*=\s*(.*)$/);
      if (m && m[1]) {
        const val = m[1].trim().replace(/^['"]|['"]$/g, '');
        if (val) return val;
      }
    }
  } catch (_) {}
  return '';
}

function readCronTokenFromEnvFiles(opts = {}) {
  if (opts.disableDotenv || process.env.TSTOCK_DISABLE_DOTENV === '1') return '';
  const envRoot = opts.envRoot
    ? path.resolve(String(opts.envRoot))
    : process.env.TSTOCK_ENV_ROOT
      ? path.resolve(process.env.TSTOCK_ENV_ROOT)
      : PROJECT_ROOT;
  const candidates = [
    path.join(envRoot, '.env.local'),
    path.join(envRoot, '.env'),
    path.join(envRoot, 'backend', '.env'),
  ];
  for (const p of candidates) {
    const val = readEnvCronToken(p);
    if (val) return val;
  }
  return '';
}

function readTokenFileCached(tokFile) {
  try {
    const st = fs.statSync(tokFile);
    if (!st.size) {
      _tokenCache.delete(tokFile);
      return '';
    }
    const prev = _tokenCache.get(tokFile);
    if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) {
      return prev.token;
    }
    const tok = fs.readFileSync(tokFile, 'utf8').trim();
    if (!tok) {
      _tokenCache.delete(tokFile);
      return '';
    }
    _tokenCache.set(tokFile, { mtimeMs: st.mtimeMs, size: st.size, token: tok });
    return tok;
  } catch (_) {
    _tokenCache.delete(tokFile);
    return '';
  }
}

function acquireFileLockSync(lockPath, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeSync(fd, `${process.pid}\n`);
      } catch (_) {}
      return fd;
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        try {
          const st = fs.statSync(lockPath);
          if (Date.now() - st.mtimeMs > 5000) {
            try { fs.unlinkSync(lockPath); } catch (_) {}
            continue;
          }
        } catch (_) {}
        if (Date.now() >= deadline) return null;
        syncSleepMs(20);
        continue;
      }
      return null;
    }
  }
}

function writeTokenAtomicallySync(tokFile, tokenValue) {
  const tmpFile = path.join(
    path.dirname(tokFile),
    `${path.basename(tokFile)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  );
  const fd = fs.openSync(tmpFile, 'wx', 0o600);
  try {
    fs.writeSync(fd, tokenValue + '\n', null, 'utf8');
    try { fs.fsyncSync(fd); } catch (_) {}
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmpFile, tokFile);
    try { fs.chmodSync(tokFile, 0o600); } catch (_) {}
  } catch (err) {
    try { fs.unlinkSync(tmpFile); } catch (_) {}
    throw err;
  }
}

function getInternalCronToken(opts = {}) {
  const fromEnv = String(process.env.TSTOCK_INTERNAL_CRON_TOKEN || '').trim();
  if (fromEnv) return fromEnv;
  const fromFile = readCronTokenFromEnvFiles(opts);
  if (fromFile) return fromFile;

  const dataDir = opts.dataDir
    ? path.resolve(String(opts.dataDir))
    : process.env.TSTOCK_DATA_DIR
      ? path.resolve(process.env.TSTOCK_DATA_DIR)
      : DEFAULT_DATA_DIR;
  const tokFile = path.join(dataDir, 'internal_cron_token');
  const cached = readTokenFileCached(tokFile);
  if (cached) return cached;

  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const lockPath = path.join(dataDir, 'internal_cron_token.lock');
    const lockFd = acquireFileLockSync(lockPath, 2000);
    try {
      const rechecked = fs.existsSync(tokFile) ? fs.readFileSync(tokFile, 'utf8').trim() : '';
      if (rechecked) {
        readTokenFileCached(tokFile);
        return rechecked;
      }
      const generated = crypto.randomBytes(32).toString('hex');
      writeTokenAtomicallySync(tokFile, generated);
      readTokenFileCached(tokFile);
      return generated;
    } finally {
      if (lockFd !== null) {
        try { fs.closeSync(lockFd); } catch (_) {}
        try { fs.unlinkSync(lockPath); } catch (_) {}
      }
    }
  } catch (_) {
    return readTokenFileCached(tokFile);
  }
}

function deriveInternalProxyToken(masterToken) {
  const tok = String(masterToken || '').trim();
  if (!tok) return '';
  return crypto.createHmac('sha256', tok).update(PROXY_TOKEN_DOMAIN).digest('hex');
}

function getInternalProxyToken(opts = {}) {
  return deriveInternalProxyToken(getInternalCronToken(opts));
}

function isLoopbackHttpUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch (_) {
    return false;
  }
}

function hasExplicitEnvCronToken(opts = {}) {
  return Boolean(String(process.env.TSTOCK_INTERNAL_CRON_TOKEN || '').trim() || readCronTokenFromEnvFiles(opts));
}

async function notifyStrategySnapshot({
  timeoutMs = 8000,
  onSuccess = null,
  onFail = null,
  fetchImpl = fetch,
} = {}) {
  const explicitBase = process.env.STOCK_API_BASE ? process.env.STOCK_API_BASE.replace(/\/$/, '') : '';
  const candidates = explicitBase ? [explicitBase] : ['http://127.0.0.1:8000', 'http://127.0.0.1:18765'];
  const cronToken = getInternalCronToken();
  const allowRemoteToken = hasExplicitEnvCronToken();
  let lastErr = '';

  for (const apiBase of candidates) {
    const sendToken = Boolean(cronToken) && (isLoopbackHttpUrl(apiBase) || (explicitBase && allowRemoteToken));
    const reqHeaders = sendToken ? { 'X-Internal-Cron-Token': cronToken } : {};
    try {
      const res = await fetchImpl(`${apiBase}/api/stock/strategy_snapshot`, {
        method: 'POST',
        headers: reqHeaders,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status >= 300 && res.status < 400) {
        lastErr = `${apiBase} blocked unexpected redirect HTTP ${res.status}`;
        continue;
      }
      if (res.ok) {
        const sj = await res.json();
        if (onSuccess) onSuccess(apiBase, sj);
        return { ok: true, apiBase, data: sj };
      }
      lastErr = `${apiBase} HTTP ${res.status}`;
    } catch (err) {
      lastErr = `${apiBase} ${err?.message || err}`;
    }
  }
  if (onFail) onFail(lastErr);
  return { ok: false, error: lastErr };
}

module.exports = {
  getInternalCronToken,
  deriveInternalProxyToken,
  getInternalProxyToken,
  isLoopbackHttpUrl,
  notifyStrategySnapshot,
};
