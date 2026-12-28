/* ============================================================
   A股做T执行台 · FastAPI 后端业务与云端金库接口 (backendApi.js)
   ============================================================ */

import { STOCK_API_BASE, authHeaders } from './authApi.js';

async function privateStockRequest(endpoint, body) {
  const res = await fetch(STOCK_API_BASE + '/api/stock/' + endpoint, {
    credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(20000),
    method: body ? 'POST' : 'GET', headers: authHeaders(body ? { 'Content-Type': 'application/json' } : {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  const result = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(result.detail || '账户核验失败');
  return result;
}

export const fetchReadinessAudit = () => privateStockRequest('readiness_audit');
export const fetchPaperAttribution = () => privateStockRequest('paper_attribution');
export const submitPaperReconciliation = ({ reviewed, totalAssets }) =>
  privateStockRequest('paper_reconciliation', { reviewed, totalAssets });

export function resolveUrl(url) {
  return STOCK_API_BASE + '/api/proxy?url=' + encodeURIComponent(url);
}

/* 带超时的 fetch —— 优先访问自有后端代理与缓存；若后端不可用或响应异常(如501/502)，无缝自动降级为直接请求腾讯官方源(支持 CORS *) */
export async function fetchT(url, ms){
  const ctl = new AbortController();
  const t = setTimeout(()=> ctl.abort(), ms || 8000);
  try {
    const res = await fetch(resolveUrl(url), { cache:'no-store', credentials: 'include', headers: authHeaders(), signal: ctl.signal });
    if (res.ok) return res;
    // 代理返回 501 / 502 / 504 等非 200 响应时，自动降级为直连腾讯行情源
    return await fetch(url, { cache:'no-store', signal: ctl.signal });
  } catch (_) {
    // 代理不可达时同样自动直连
    return await fetch(url, { cache:'no-store', signal: ctl.signal });
  } finally {
    clearTimeout(t);
  }
}

/* 获取任意股票全景体检报告（行情 + 排雷公告 + 板块风口 + 公司主营 + 筹码结构 + 做T处方） */
export async function fetchStockDiagnosis(code) {
  const c6 = String(code).trim().padStart(6, '0');
  const url = `${STOCK_API_BASE}/api/stock/diagnosis?code=${c6}`;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 15000);
  try {
    const res = await fetch(url, { cache: 'no-store', signal: ctl.signal });
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      throw new Error(errJson.detail || `请求体检接口异常 (${res.status})`);
    }
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

/* 批量盘前公告排雷（一次校验全部持仓与自选股近 35 天高危/提示公告） */
export async function fetchBatchNoticeRisk(codes = []) {
  const clean = Array.from(
    new Set(
      (codes || [])
        .map((c) => String(c || '').trim().padStart(6, '0'))
        .filter((c) => /^\d{6}$/.test(c))
    )
  ).slice(0, 30);
  if (!clean.length) return { ok: true, items: {}, redCount: 0, yellowCount: 0 };
  const url = `${STOCK_API_BASE}/api/stock/batch_notice_risk?codes=${encodeURIComponent(clean.join(','))}`;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 12000);
  try {
    const res = await fetch(url, { cache: 'no-store', signal: ctl.signal });
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      throw new Error(errJson.detail || `批量公告排雷异常 (${res.status})`);
    }
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

/* 获取全市场连板天梯与打板股池（含强势多标签、玄学字根共振、双轨评分与抱团跟踪池） */
export async function fetchLimitUpPool(date, mysticRoots = '') {
  const qs = new URLSearchParams();
  if (date) qs.set('date', date);
  if (mysticRoots && String(mysticRoots).trim()) qs.set('mystic_roots', String(mysticRoots).trim());
  const qStr = qs.toString();
  const url = `${STOCK_API_BASE}/api/stock/limitup_pool${qStr ? `?${qStr}` : ''}`;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 18000);
  try {
    const res = await fetch(url, { cache: 'no-store', signal: ctl.signal });
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      throw new Error(errJson.detail || `连板池接口异常 (${res.status})`);
    }
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

/* 手动操作自动抱团跟踪池（add / remove / restore / pin） */
export async function postHerdAction({ action, code, name = '', hybk = '', price = 0, reason = '' }) {
  const url = `${STOCK_API_BASE}/api/stock/herd_action`;
  const res = await fetch(url, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ action, code: String(code).padStart(6, '0'), name, hybk, price: +price || 0, reason }),
  });
  if (!res.ok) {
    const errJson = await res.json().catch(() => ({}));
    throw new Error(errJson.detail || `抱团池操作异常 (${res.status})`);
  }
  return await res.json();
}

/* 获取四维策略战绩统计（稳健长线 / 短线双列 / 尾盘黑马 / 连板打板） */
export async function fetchStrategyPerf(refresh = false) {
  const url = `${STOCK_API_BASE}/api/stock/strategy_perf${refresh ? '?refresh=true' : ''}`;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 25000);
  try {
    const res = await fetch(url, { cache: 'no-store', headers: authHeaders(), signal: ctl.signal });
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      throw new Error(errJson.detail || `战绩接口异常 (${res.status})`);
    }
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

/* 手动触发策略战绩当日建档快照 */
export async function triggerStrategySnapshot() {
  const url = `${STOCK_API_BASE}/api/stock/strategy_snapshot`;
  const res = await fetch(url, { method: 'POST', headers: authHeaders() });
  if (!res.ok) {
    const errJson = await res.json().catch(() => ({}));
    throw new Error(errJson.detail || `策略建档异常 (${res.status})`);
  }
  return await res.json();
}

/* 触发近 2.5~3 年跨周期五态环境回溯与 L2 影子标准账户仿真 */
export async function runHistoricalBacktest({
  days = 680,
  universeSize = 180,
  initialCapital = 100000,
  riskPerTradePct = 1.5,
  forceRefreshKlines = false,
  timeoutMs = 310000,
} = {}) {
  const url = `${STOCK_API_BASE}/api/stock/perf_backtest_run`;
  const effTimeout = Math.max(15000, Number(timeoutMs) || 310000);
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), effTimeout);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        days,
        universeSize,
        initialCapital,
        riskPerTradePct,
        forceRefreshKlines,
      }),
      signal: ctl.signal,
    });
    const rawText = await res.text();
    let parsed = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      const rawDetail = parsed?.detail;
      const msg = Array.isArray(rawDetail)
        ? rawDetail.map((item) => item?.msg || JSON.stringify(item)).join('；')
        : typeof rawDetail === 'string' && rawDetail
        ? rawDetail
        : `跨周期回溯异常 (${res.status})`;
      throw new Error(msg);
    }
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('跨周期回溯服务返回非 JSON 响应，请检查后端或反向代理状态');
    }
    return parsed;
  } catch (err) {
    if (err?.name === 'AbortError') {
      const sec = Math.round(effTimeout / 1000);
      throw new Error(`跨周期回溯请求已超时（${sec}秒），后端可能仍在后台计算，请稍后刷新查看结果`);
    }
    throw err;
  } finally {
    clearTimeout(t);
  }
}

/* 起爆点挖掘双方向扫描：横盘多周期试盘起爆 + 板块深跌腰斩龙头抗跌抄底 */
export async function fetchIgnitionPool({
  includeCyb = false,
  lookbackDays = 20,
  sectorDdMin = 30,
  stockDdMin = 40,
  customMappings = [],
  refresh = false,
  fastSnapshot = false,
  timeoutMs = 35000,
} = {}) {
  const qs = new URLSearchParams();
  qs.set('include_cyb', includeCyb ? 'true' : 'false');
  qs.set('lookback_days', String(lookbackDays));
  qs.set('sector_dd_min', String(sectorDdMin));
  qs.set('stock_dd_min', String(stockDdMin));
  if (refresh) qs.set('refresh', 'true');
  if (fastSnapshot) qs.set('fast_snapshot', 'true');
  if (Array.isArray(customMappings) && customMappings.length > 0) {
    qs.set('custom_mappings', JSON.stringify(customMappings));
  }
  const url = `${STOCK_API_BASE}/api/stock/ignition_pool?${qs.toString()}`;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { cache: 'no-store', headers: authHeaders(), signal: ctl.signal });
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      throw new Error(errJson.detail || `起爆挖掘接口异常 (${res.status})`);
    }
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

/* 清空当日指定参数组合的起爆基准池并执行全新锚定扫盘（POST + 鉴权） */
export async function postResetIgnitionBaseline({
  includeCyb = false,
  lookbackDays = 20,
  sectorDdMin = 30,
  stockDdMin = 40,
  customMappings = [],
  timeoutMs = 35000,
} = {}) {
  const url = `${STOCK_API_BASE}/api/stock/ignition_baseline_reset`;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      cache: 'no-store',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        includeCyb: Boolean(includeCyb),
        lookbackDays: Number(lookbackDays),
        sectorDdMin: Number(sectorDdMin),
        stockDdMin: Number(stockDdMin),
        customMappings: Array.isArray(customMappings) && customMappings.length > 0 ? customMappings : null,
      }),
      signal: ctl.signal,
    });
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      throw new Error(errJson.detail || `重置基准池失败 (${res.status})`);
    }
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

/* 获取起爆与抄底在轨生命周期跟踪池（近20日已推荐标的的最新实时行情、收益率、状态与操盘SOP） */
export async function fetchIgnitionTracking() {
  const url = `${STOCK_API_BASE}/api/stock/ignition_tracking`;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 15000);
  try {
    const res = await fetch(url, { cache: 'no-store', signal: ctl.signal });
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      throw new Error(errJson.detail || `起爆跟踪接口异常 (${res.status})`);
    }
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

/* 手动加入或移出在轨跟踪池（支持 00/60 主板与 30/688 双创全市场标的；若后端未启动自动降级本地缓存） */
const LOCAL_TRACK_KEY = 't-local-tracked-codes';

export function loadLocalTrackedCodes() {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(LOCAL_TRACK_KEY) : null;
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.map(c => String(c).padStart(6, '0')) : [];
  } catch (_) {
    return [];
  }
}

export function saveLocalTrackedCodes(codes = []) {
  try {
    if (typeof localStorage !== 'undefined') {
      const uniq = Array.from(new Set(codes.map(c => String(c).padStart(6, '0')).filter(c => /^\d{6}$/.test(c))));
      localStorage.setItem(LOCAL_TRACK_KEY, JSON.stringify(uniq));
    }
  } catch (_) {}
}

export async function postIgnitionTrackingAction({
  action = 'add',
  code,
  name = '',
  hybk = '',
  price = 0,
  strategy = 'ignition',
  subType = '',
  verdict = '',
}) {
  const c6 = String(code || '').trim().padStart(6, '0');
  const curLocal = new Set(loadLocalTrackedCodes());
  if (action === 'add') curLocal.add(c6);
  else if (action === 'remove') curLocal.delete(c6);
  saveLocalTrackedCodes(Array.from(curLocal));

  const url = `${STOCK_API_BASE}/api/stock/ignition_tracking_action`;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 8000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        action,
        code: c6,
        name: String(name || ''),
        hybk: String(hybk || ''),
        price: +price || 0,
        strategy,
        subType,
        verdict,
      }),
      signal: ctl.signal,
    });
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      throw new Error(errJson.detail || `在轨跟踪更新异常 (${res.status})`);
    }
    const json = await res.json();
    // 若为主板 00/60 标的且执行 add，顺带静默同步至连板抱团跟踪池，实现全站跟踪池互通
    if (action === 'add' && (c6.startsWith('00') || c6.startsWith('60'))) {
      postHerdAction({
        action: 'add',
        code: c6,
        name: String(name || ''),
        hybk: String(hybk || '跨页跟踪'),
        price: +price || 0,
        reason: verdict || '起爆/尾盘联动加入跟踪',
      }).catch(() => {});
    }
    return json;
  } catch (_) {
    return {
      ok: true,
      offlineFallback: true,
      action,
      code: c6,
      codes: Array.from(curLocal),
    };
  } finally {
    clearTimeout(t);
  }
}

/* 专属诊断自选横盘标的的起爆成色（六维雷达 + SOP操盘预案） */
export async function fetchIgnitionDiagnose(query) {
  const q = String(query || '').trim();
  const url = `${STOCK_API_BASE}/api/stock/ignition_diagnose?query=${encodeURIComponent(q)}`;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 15000);
  try {
    const res = await fetch(url, { cache: 'no-store', signal: ctl.signal });
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      throw new Error(errJson.detail || `起爆成色体检异常 (${res.status})`);
    }
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

/* 一键触发全市场尾盘黑马实时选股扫描与契约同步 */
export async function runTailScan(force = true) {
  const url = `${STOCK_API_BASE}/api/stock/run_tail_scan?force=${force ? 'true' : 'false'}`;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 65000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: authHeaders(),
      cache: 'no-store',
      signal: ctl.signal,
    });
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      throw new Error(errJson.detail || `尾盘扫描失败 (${res.status})`);
    }
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

/* 获取 AI 交易复盘教练大模型配置（天翼云接口） */
export async function fetchCoachConfig() {
  const url = `${STOCK_API_BASE}/api/coach/config`;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 6000);
  try {
    const res = await fetch(url, { cache: 'no-store', headers: authHeaders(), signal: ctl.signal });
    if (!res.ok) throw new Error(`获取AI配置失败 (${res.status})`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

/* 测试天翼云大模型连通性 */
export async function testCoachConnection(params = {}) {
  const url = `${STOCK_API_BASE}/api/coach/test`;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 25000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(params),
      signal: ctl.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || `连接测试失败 (${res.status})`);
    return data;
  } finally {
    clearTimeout(t);
  }
}

/* 提交实盘交易流水至天翼云大模型或内置量化规则教练进行复盘诊断 */
export async function fetchCoachReview(payload = {}) {
  const url = `${STOCK_API_BASE}/api/coach/review`;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 70000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
      signal: ctl.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || `AI复盘诊断生成失败 (${res.status})`);
    return data;
  } finally {
    clearTimeout(t);
  }
}

/* 读取当前登录账号的独立持久化金库 */
export async function fetchUserVault() {
  const url = `${STOCK_API_BASE}/api/user/vault`;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 5000);
  try {
    const res = await fetch(url, { cache: 'no-store', headers: authHeaders(), signal: ctl.signal });
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

/* 原子双写当前登录账号专属金库至服务器磁盘（含每日滚动快照备份） */
export async function saveUserVault(payload = {}) {
  const url = `${STOCK_API_BASE}/api/user/vault`;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 8000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
      signal: ctl.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.detail || `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return data;
  } finally {
    clearTimeout(t);
  }
}

/* 获取全市场玄学字辈共振全景天梯榜 */
export async function fetchMemeRadar() {
  const url = `${STOCK_API_BASE}/api/stock/meme_radar`;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 12000);
  try {
    const res = await fetch(url, { cache: 'no-store', signal: ctl.signal });
    if (!res.ok) throw new Error(`获取字辈雷达失败 (${res.status})`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

/* 诊断任意单只个股的玄学宗族血统与共振/孤狼状态 */
export async function diagnoseStockMeme(query) {
  const url = `${STOCK_API_BASE}/api/stock/meme_diagnose?query=${encodeURIComponent(query)}`;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 10000);
  try {
    const res = await fetch(url, { cache: 'no-store', signal: ctl.signal });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || `模因共振体检失败 (${res.status})`);
    return data;
  } finally {
    clearTimeout(t);
  }
}
