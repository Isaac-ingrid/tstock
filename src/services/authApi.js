/* ============================================================
   A股做T执行台 · 多账号认证与令牌管理接口 (authApi.js)
   ============================================================ */

/* 所有股票数据统一经过独立后端。静态导出时该值会由 NEXT_PUBLIC_STOCK_API_BASE 写入；
   线上公网或局域网访问时若检测到残留的 localhost/127.0.0.1（如来自本地 .env.local），自动切回同域 /stock-api 反代。 */
const RAW_API_BASE = (process.env.NEXT_PUBLIC_STOCK_API_BASE || '').trim().replace(/\/$/, '');
export const STOCK_API_BASE = (() => {
  if (typeof window !== 'undefined') {
    const host = window.location.hostname || '';
    const isLocalHost = host === 'localhost' || host === '127.0.0.1' || window.location.protocol === 'file:';
    if (!isLocalHost && (!RAW_API_BASE || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(RAW_API_BASE))) {
      return '/stock-api';
    }
  }
  return RAW_API_BASE || '/stock-api';
})();

const AUTH_TOKEN_KEY = 't-auth-token';
export const AUTH_LAST_USER_KEY = 't-auth-last-user';

export function getAuthToken() {
  try {
    return typeof localStorage !== 'undefined' ? (localStorage.getItem(AUTH_TOKEN_KEY) || '') : '';
  } catch (_) {
    return '';
  }
}

export function setAuthToken(token) {
  try {
    if (typeof localStorage !== 'undefined') {
      if (token) localStorage.setItem(AUTH_TOKEN_KEY, String(token));
      else localStorage.removeItem(AUTH_TOKEN_KEY);
    }
  } catch (_) {}
}

export function clearAuthToken() {
  setAuthToken('');
}

export function authHeaders(extra = {}) {
  const tok = getAuthToken();
  return tok ? { ...extra, Authorization: `Bearer ${tok}` } : { ...extra };
}

/* ===================== 多账号登录、邀请码注册与成员管理接口 ===================== */

async function authJsonFetch(path, options = {}, timeoutMs = 10000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(`${STOCK_API_BASE}${path}`, {
      cache: 'no-store',
      ...options,
      headers: authHeaders({
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers || {}),
      }),
      signal: ctl.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.detail || `请求异常 (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  } finally {
    clearTimeout(t);
  }
}

export async function fetchAuthStatus() {
  return authJsonFetch('/api/auth/status', { method: 'GET' }, 7000);
}

export async function fetchAuthChallenge(username) {
  const u = encodeURIComponent(String(username || '').trim().toLowerCase());
  return authJsonFetch(`/api/auth/challenge?username=${u}`, { method: 'GET' }, 8000);
}

export async function postSetupOwner({ username, displayName = '', salt, storedKey }) {
  const data = await authJsonFetch('/api/auth/setup_owner', {
    method: 'POST',
    body: JSON.stringify({ username, displayName, salt, storedKey }),
  });
  if (data?.token) setAuthToken(data.token);
  return data;
}

export async function postRegisterWithInvite({ username, displayName = '', inviteCode = '', salt, storedKey }) {
  const data = await authJsonFetch('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify({ username, displayName, inviteCode, salt, storedKey }),
  });
  if (data?.token) setAuthToken(data.token);
  return data;
}

export async function postLoginWithProof({ username, nonce, clientProof }) {
  const data = await authJsonFetch('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username, nonce, clientProof }),
  });
  if (data?.token) setAuthToken(data.token);
  return data;
}

export async function postLogout() {
  try {
    await authJsonFetch('/api/auth/logout', { method: 'POST' }, 5000);
  } catch (_) {
    // 离线或已过期时静默清理本地令牌即可
  }
  clearAuthToken();
}

export async function postChangePassword({ nonce, currentProof, newSalt, newStoredKey }) {
  const data = await authJsonFetch('/api/auth/change_password', {
    method: 'POST',
    body: JSON.stringify({ nonce, currentProof, newSalt, newStoredKey }),
  });
  if (data?.token) setAuthToken(data.token);
  return data;
}

export async function fetchAuthInvites() {
  return authJsonFetch('/api/auth/invites', { method: 'GET' });
}

export async function postUpdateAuthSettings({ allowOpenRegister }) {
  return authJsonFetch('/api/auth/settings', {
    method: 'POST',
    body: JSON.stringify({ allowOpenRegister: Boolean(allowOpenRegister) }),
  });
}

export async function postMutateInvite({ action, code = '', note = '', maxUses = 5 }) {
  return authJsonFetch('/api/auth/invites', {
    method: 'POST',
    body: JSON.stringify({ action, code, note, maxUses }),
  });
}

export async function fetchAuthUsers() {
  return authJsonFetch('/api/auth/users', { method: 'GET' });
}

export async function postMutateAuthUser({ action, username, newSalt = '', newStoredKey = '' }) {
  return authJsonFetch('/api/auth/users', {
    method: 'POST',
    body: JSON.stringify({ action, username, newSalt, newStoredKey }),
  });
}
