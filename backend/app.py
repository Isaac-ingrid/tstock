from __future__ import annotations

import asyncio
from collections import deque
import json
import os
import time
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Any, Optional
from urllib.parse import urlsplit

import httpx
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field

from backend.auth import (
    COOKIE_NAME,
    SESSION_TTL_SECONDS,
    change_user_password,
    create_login_challenge,
    get_auth_settings,
    get_auth_status,
    is_setup_needed,
    list_invites,
    list_users_with_vault_stats,
    login_with_challenge,
    mutate_invite,
    owner_mutate_user,
    register_with_invite,
    revoke_user_sessions,
    setup_initial_owner,
    update_auth_settings,
    verify_session_token,
)
from backend.coach import get_coach_config, test_coach_connection, generate_coach_review
from backend.diagnosis import get_stock_diagnosis
from backend.historical_replay import run_historical_replay
from backend.ignition import (
    _fetch_stock_notice_risk,
    diagnose_ignition_stock,
    get_ignition_pool,
    get_ignition_tracking_pool,
    mutate_ignition_tracking,
)
from backend.internal_auth import (
    is_valid_internal_cron_request,
    is_valid_internal_proxy_request,
    resolve_internal_cron_token,
)
from backend.limitup import get_limitup_pool, invalidate_limitup_cache
from backend.market_breadth import (
    FIVE_STATE_META,
    FIVE_STATE_ORDER,
    ensure_market_breadth_ledger,
    load_saved_market_breadth,
)
from backend.market_data import build_tencent_fqkline_payload, fetch_em_klines, to_em_secid
from backend.meme_radar import get_meme_radar_overview, diagnose_stock_meme
from backend.storage import resolve_data_dir
from backend.strategy_ledger import (
    get_strategy_performance,
    read_daily_paper,
    invalidate_strategy_perf_cache,
    snapshot_strategies,
)
from backend.strong_herd import mutate_herd_pool
from backend.subprocess_utils import run_subprocess_capture
from backend.trade_calendar import cn_now_str, cn_today, get_market_calendar_snapshot
from backend.user_vault import load_user_vault, save_user_vault

ALLOWED_HOSTS = {
    "qt.gtimg.cn",
    "proxy.finance.qq.com",
    "web.ifzq.gtimg.cn",
    "ifzq.gtimg.cn",
    "stock.gtimg.cn",
    "datacenter-web.eastmoney.com",
}


@dataclass
class CacheEntry:
    expires_at: float
    status_code: int
    content: bytes
    content_type: str


_cache: dict[str, CacheEntry] = {}
_cache_lock = asyncio.Lock()
_PROXY_MAX_ENTRIES = 1000
_PROXY_MAX_TOTAL_BYTES = 24 * 1024 * 1024  # 24MB 代理响应缓存总字节上限
_PROXY_RATE_LIMIT_MAX = 240  # 普通单 IP 每 60 秒最多 240 次代理请求
_INTERNAL_PROXY_RATE_LIMIT_MAX = 1200  # 内部作用域回环代理每 60 秒有限配额
_PROXY_RATE_WINDOW = 60.0
_proxy_rate_hits: dict[str, deque[float]] = {}


def _evict_proxy_cache_unlocked(now: float) -> None:
    expired = [k for k, v in _cache.items() if v.expires_at <= now]
    for k in expired:
        _cache.pop(k, None)
    total_bytes = sum(len(v.content) for v in _cache.values())
    while _cache and (len(_cache) > _PROXY_MAX_ENTRIES or total_bytes > _PROXY_MAX_TOTAL_BYTES):
        oldest_k = min(_cache.keys(), key=lambda k: _cache[k].expires_at)
        removed = _cache.pop(oldest_k, None)
        if removed:
            total_bytes -= len(removed.content)


def _check_proxy_rate_limit(client_key: str, max_hits: int = _PROXY_RATE_LIMIT_MAX) -> None:
    now = time.monotonic()
    q = _proxy_rate_hits.setdefault(client_key, deque())
    while q and now - q[0] > _PROXY_RATE_WINDOW:
        q.popleft()
    if len(q) >= max_hits:
        raise HTTPException(status_code=429, detail="行情代理请求过于频繁，请稍候重试")
    q.append(now)
    if len(_proxy_rate_hits) > 2048:
        stale_ips = [ip for ip, dq in _proxy_rate_hits.items() if not dq or now - dq[-1] > _PROXY_RATE_WINDOW]
        for ip in stale_ips:
            _proxy_rate_hits.pop(ip, None)


def _cors_config() -> tuple[list[str], Optional[str]]:
    if (os.getenv("TSTOCK_ALLOW_ANY_CORS") or "").strip() == "1":
        return ["*"], None
    raw = (os.getenv("TSTOCK_CORS_ORIGINS") or os.getenv("STOCK_API_CORS_ORIGINS") or "").strip()
    if raw:
        origins = [item.strip() for item in raw.split(",") if item.strip()]
        if "*" in origins:
            return ["*"], None
        return origins, None
    return (
        [
            "http://localhost:3000",
            "http://127.0.0.1:3000",
            "http://localhost:8000",
            "http://127.0.0.1:8000",
        ],
        r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$",
    )


def _validate_upstream(url: str) -> str:
    parsed = urlsplit(url)
    if parsed.scheme != "https" or parsed.hostname not in ALLOWED_HOSTS:
        raise HTTPException(status_code=400, detail="不允许的股票数据源")
    if parsed.username or parsed.password or parsed.port not in (None, 443):
        raise HTTPException(status_code=400, detail="上游地址格式不合法")
    return url


def _cache_ttl(url: str) -> int:
    parsed = urlsplit(url)
    if parsed.hostname == "qt.gtimg.cn":
        return 2
    if "minute" in parsed.path or "detail" in parsed.query:
        return 5
    if parsed.hostname == "datacenter-web.eastmoney.com":
        return 300
    return 60


@asynccontextmanager
async def lifespan(app: FastAPI):
    await asyncio.to_thread(resolve_internal_cron_token, create_if_missing=True)
    timeout = float(os.getenv("STOCK_API_TIMEOUT_SECONDS", "15"))
    limits_cls = getattr(httpx, "Limits", None)
    http_kwargs: dict[str, object] = {}
    if callable(limits_cls):
        http_kwargs["limits"] = limits_cls(max_connections=80, max_keepalive_connections=40)
    app.state.http = httpx.AsyncClient(
        timeout=httpx.Timeout(timeout),
        follow_redirects=True,
        trust_env=False,
        headers={
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            "Accept": "*/*",
        },
        **http_kwargs,
    )

    async def _warmup_market_caches() -> None:
        await asyncio.sleep(0.8)
        try:
            await get_limitup_pool(http_client=app.state.http)
        except Exception:
            pass

    warmup_task: Optional[asyncio.Task] = None
    if os.getenv("TSTOCK_DISABLE_WARMUP") != "1":
        warmup_task = asyncio.create_task(_warmup_market_caches())
    try:
        yield
    finally:
        if warmup_task and not warmup_task.done():
            warmup_task.cancel()
        await app.state.http.aclose()


app = FastAPI(title="TStock Data API", version="1.1.0", lifespan=lifespan)
origins, origin_regex = _cors_config()
app.add_middleware(
    CORSMiddleware,
    allow_origins=origins,
    allow_origin_regex=origin_regex,
    allow_credentials=False,
    allow_methods=["GET", "POST"],
    allow_headers=["*"],
)


@app.middleware("http")
async def _security_headers_middleware(request: Request, call_next):
    response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
    return response


def _extract_token(request: Request) -> Optional[str]:
    auth_hdr = request.headers.get("authorization") or ""
    if auth_hdr.lower().startswith("bearer "):
        tok = auth_hdr[7:].strip()
        if tok:
            return tok
    cookie_tok = request.cookies.get(COOKIE_NAME)
    if cookie_tok:
        return cookie_tok.strip()
    return None


def _client_ip(request: Request) -> str:
    real_ip = request.headers.get("x-real-ip")
    if real_ip:
        return real_ip.strip()
    xff = request.headers.get("x-forwarded-for")
    if xff:
        return xff.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


def _is_https_request(request: Optional[Request]) -> bool:
    if (os.getenv("TSTOCK_SECURE_COOKIE") or "").strip() == "1":
        return True
    if request is None:
        return False
    xf_proto = (request.headers.get("x-forwarded-proto") or "").split(",")[0].strip().lower()
    if xf_proto == "https":
        return True
    return request.url.scheme == "https"


async def _require_user(request: Request) -> dict[str, Any]:
    user = await asyncio.to_thread(verify_session_token, _extract_token(request))
    if not user:
        raise HTTPException(status_code=401, detail="登录状态已失效或尚未登录，请先登录账号")
    return user


async def _require_owner(request: Request) -> dict[str, Any]:
    user = await _require_user(request)
    if user.get("role") != "owner":
        raise HTTPException(status_code=403, detail="仅主理人主账号可执行该管理操作")
    return user


def _json_with_session_cookie(
    payload: dict[str, Any],
    token: str,
    request: Optional[Request] = None,
) -> JSONResponse:
    resp = JSONResponse(content=payload)
    resp.set_cookie(
        key=COOKIE_NAME,
        value=token,
        max_age=SESSION_TTL_SECONDS,
        path="/",
        httponly=True,
        secure=_is_https_request(request),
        samesite="lax",
    )
    return resp


# ==================== 多账号鉴权与邀请码管理接口 ====================


class AuthSetupOwnerReq(BaseModel):
    username: str = Field(..., min_length=2, max_length=24)
    displayName: str = ""
    salt: Optional[str] = None
    storedKey: Optional[str] = None
    password: Optional[str] = None


class AuthRegisterReq(BaseModel):
    username: str = Field(..., min_length=2, max_length=24)
    displayName: str = ""
    inviteCode: str = Field(default="", max_length=40)
    salt: Optional[str] = None
    storedKey: Optional[str] = None
    password: Optional[str] = None


class AuthSettingsReq(BaseModel):
    allowOpenRegister: bool


class AuthLoginReq(BaseModel):
    username: str = Field(..., min_length=2, max_length=24)
    nonce: str = Field(..., min_length=16, max_length=128)
    clientProof: str = Field(..., min_length=64, max_length=64)


class AuthChangePwdReq(BaseModel):
    nonce: str = Field(..., min_length=16, max_length=128)
    currentProof: str = Field(..., min_length=64, max_length=64)
    newSalt: Optional[str] = None
    newStoredKey: Optional[str] = None
    newPassword: Optional[str] = None


class AuthInviteMutateReq(BaseModel):
    action: str = Field(..., pattern="^(create|revoke|delete)$")
    code: str = ""
    note: str = ""
    maxUses: int = 5


class AuthUserMutateReq(BaseModel):
    action: str = Field(..., pattern="^(reset_password|delete)$")
    username: str = Field(..., min_length=2, max_length=24)
    newSalt: Optional[str] = None
    newStoredKey: Optional[str] = None
    newPassword: Optional[str] = None


@app.get("/api/auth/status")
async def auth_status_api(request: Request) -> dict[str, Any]:
    """查询当前会话登录态、是否处于首次主账号初始化阶段及脱敏旧版金库摘要"""
    return await asyncio.to_thread(get_auth_status, token=_extract_token(request))


@app.get("/api/auth/challenge")
async def auth_challenge_api(username: str = Query(..., min_length=2, max_length=24)) -> dict[str, Any]:
    """获取单次 90 秒有效的随机登录挑战 Nonce 与账号盐值（HTTP 防嗅探重放）"""
    try:
        return await asyncio.to_thread(create_login_challenge, username=username)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/auth/setup_owner")
async def auth_setup_owner_api(request: Request, req: AuthSetupOwnerReq) -> JSONResponse:
    """首次初始化主理人主账号，并自动将原有 data/user_vault.json 绑定迁移至该主账号"""
    try:
        res = await asyncio.to_thread(
            setup_initial_owner,
            username=req.username,
            display_name=req.displayName,
            salt=req.salt,
            stored_key=req.storedKey,
            password=req.password,
        )
        return _json_with_session_cookie(res, res["token"], request)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/auth/register")
async def auth_register_api(request: Request, req: AuthRegisterReq) -> JSONResponse:
    """凭有效邀请码注册独立子账号，并自动创建干净物理隔离的专属金库"""
    try:
        res = await asyncio.to_thread(
            register_with_invite,
            username=req.username,
            invite_code=req.inviteCode,
            display_name=req.displayName,
            salt=req.salt,
            stored_key=req.storedKey,
            password=req.password,
            client_ip=_client_ip(request),
        )
        return _json_with_session_cookie(res, res["token"], request)
    except PermissionError as exc:
        msg = str(exc)
        code = 429 if "频繁" in msg else 403
        raise HTTPException(status_code=code, detail=msg) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/auth/login")
async def auth_login_api(request: Request, req: AuthLoginReq) -> JSONResponse:
    """校验挑战证明并签发 30 天长效会话"""
    try:
        res = await asyncio.to_thread(
            login_with_challenge,
            username=req.username,
            nonce=req.nonce,
            client_proof=req.clientProof,
            client_ip=_client_ip(request),
        )
        return _json_with_session_cookie(res, res["token"], request)
    except PermissionError as exc:
        msg = str(exc)
        code = 429 if "频繁" in msg else 401
        raise HTTPException(status_code=code, detail=msg) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/auth/logout")
async def auth_logout_api(request: Request) -> JSONResponse:
    """退出当前会话：服务端吊销该账号全部旧令牌并清除 Cookie"""
    tok = _extract_token(request)
    if tok:
        try:
            user = await asyncio.to_thread(verify_session_token, tok)
            if user and user.get("username"):
                await asyncio.to_thread(revoke_user_sessions, str(user["username"]))
        except Exception:
            pass
    resp = JSONResponse(content={"ok": True})
    resp.delete_cookie(
        key=COOKIE_NAME,
        path="/",
        httponly=True,
        secure=_is_https_request(request),
        samesite="lax",
    )
    return resp


@app.post("/api/auth/change_password")
async def auth_change_password_api(request: Request, req: AuthChangePwdReq) -> JSONResponse:
    """修改当前登录账号的密码并立即吊销该账号旧会话"""
    user = await _require_user(request)
    try:
        res = await asyncio.to_thread(
            change_user_password,
            username=user["username"],
            nonce=req.nonce,
            current_proof=req.currentProof,
            new_salt=req.newSalt,
            new_stored_key=req.newStoredKey,
            new_password=req.newPassword,
        )
        return _json_with_session_cookie(res, res["token"], request)
    except PermissionError as exc:
        raise HTTPException(status_code=401, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/auth/invites")
async def auth_list_invites_api(request: Request) -> dict[str, Any]:
    """主理人查看全部邀请码与当前开放注册设置"""
    await _require_owner(request)
    invites, settings = await asyncio.gather(
        asyncio.to_thread(list_invites),
        asyncio.to_thread(get_auth_settings),
    )
    return {"ok": True, "invites": invites, "settings": settings}


@app.post("/api/auth/settings")
async def auth_update_settings_api(request: Request, req: AuthSettingsReq) -> dict[str, Any]:
    """主理人一键开启或关闭免邀请码开放注册"""
    await _require_owner(request)
    return await asyncio.to_thread(update_auth_settings, allow_open_register=req.allowOpenRegister)


@app.post("/api/auth/invites")
async def auth_mutate_invite_api(request: Request, req: AuthInviteMutateReq) -> dict[str, Any]:
    """主理人生成新邀请码、作废或删除邀请码"""
    await _require_owner(request)
    try:
        return await asyncio.to_thread(
            mutate_invite,
            action=req.action,
            code=req.code,
            note=req.note,
            max_uses=req.maxUses,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/auth/users")
async def auth_list_users_api(request: Request) -> dict[str, Any]:
    """主理人查看全部注册账号及各自金库持仓/流水概览（不含他人私密明细）"""
    await _require_owner(request)
    users = await asyncio.to_thread(list_users_with_vault_stats)
    return {"ok": True, "users": users}


@app.post("/api/auth/users")
async def auth_mutate_users_api(request: Request, req: AuthUserMutateReq) -> dict[str, Any]:
    """主理人重置成员密码或移除成员账号"""
    owner = await _require_owner(request)
    try:
        res = await asyncio.to_thread(
            owner_mutate_user,
            owner_username=owner["username"],
            action=req.action,
            target_username=req.username,
            new_salt=req.newSalt,
            new_stored_key=req.newStoredKey,
            new_password=req.newPassword,
        )
        users = await asyncio.to_thread(list_users_with_vault_stats)
        return {**res, "users": users}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


# ==================== 股票数据与业务接口 ====================


class HerdActionReq(BaseModel):
    action: str = Field(..., pattern="^(add|remove|restore|pin)$")
    code: str = Field(..., min_length=6, max_length=6, pattern="^[0-9]{6}$")
    name: str = ""
    hybk: str = ""
    price: float = 0.0
    reason: str = ""


class IgnitionTrackActionReq(BaseModel):
    action: str = Field(..., pattern="^(add|remove)$")
    code: str = Field(..., min_length=6, max_length=6, pattern="^[0-9]{6}$")
    name: str = ""
    hybk: str = ""
    price: float = 0.0
    strategy: str = "ignition"
    subType: str = ""
    verdict: str = ""


class IgnitionBaselineResetReq(BaseModel):
    includeCyb: bool = False
    lookbackDays: int = Field(default=20, ge=5, le=30)
    sectorDdMin: float = Field(default=30.0, ge=10.0, le=70.0)
    stockDdMin: float = Field(default=40.0, ge=15.0, le=80.0)
    customMappings: Optional[list[dict[str, Any]]] = None


@app.get("/")
async def root() -> dict[str, object]:
    return {
        "ok": True,
        "service": "tstock-data",
        "message": "股票数据后端运行正常",
        "health": "/health",
        "docs": "/docs",
    }


@app.get("/health")
async def health() -> dict[str, object]:
    return {
        "ok": True,
        "service": "tstock-data",
        "upstreams": len(ALLOWED_HOSTS),
        "tradeCalendar": get_market_calendar_snapshot(),
    }


@app.get("/api/stock/trade_calendar")
async def stock_trade_calendar(
    date: str | None = Query(None, min_length=8, max_length=10),
) -> dict[str, object]:
    """查询指定日期或当前北京时间的 A 股交易日历、法定节假日休市标签及前后交易日"""
    return {"ok": True, **get_market_calendar_snapshot(date)}


@app.get("/api/stock/diagnosis")
async def stock_diagnosis(
    request: Request,
    code: str = Query(min_length=6, max_length=6, pattern="^[0-9]{6}$"),
) -> dict[str, object]:
    """个股全景体检报告：聚合行情、公告排雷、板块风口、公司主营、筹码分布与做T自救处方"""
    try:
        http_client = getattr(request.app.state, "http", None)
        return await get_stock_diagnosis(code, http_client=http_client)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"体检诊断聚合失败: {exc}") from exc


@app.get("/api/stock/batch_notice_risk")
async def stock_batch_notice_risk(
    request: Request,
    codes: str = Query(..., min_length=6, max_length=260),
) -> dict[str, object]:
    """盘前批量公告排雷：并发扫描持仓/自选股近 35 天高危与提示公告（复用带上限缓存）"""
    import datetime

    raw_codes = [c.strip().zfill(6) for c in codes.split(",") if c.strip()]
    uniq_codes = list(dict.fromkeys(c for c in raw_codes if len(c) == 6 and c.isdigit()))[:30]
    if not uniq_codes:
        return {"ok": True, "items": {}, "redCount": 0, "yellowCount": 0, "checkedAt": ""}

    http_client = getattr(request.app.state, "http", None)
    close_client = http_client is None
    client = http_client or httpx.AsyncClient(timeout=httpx.Timeout(10.0), trust_env=False)
    try:
        sem = asyncio.Semaphore(4)
        results = await asyncio.gather(
            *[_fetch_stock_notice_risk(client, c, sem) for c in uniq_codes],
            return_exceptions=True,
        )
    finally:
        if close_client:
            await client.aclose()

    today_dt = cn_today()
    items: dict[str, Any] = {}
    red_count = 0
    yellow_count = 0
    for c, res in zip(uniq_codes, results):
        info = res if isinstance(res, dict) else {"riskLevel": "安全", "redFlags": [], "yellowAlerts": []}
        red_flags = info.get("redFlags") or []
        yellow_alerts = info.get("yellowAlerts") or []
        recent_3d = False
        for entry in (*red_flags, *yellow_alerts):
            try:
                if (today_dt - datetime.date.fromisoformat(str(entry.get("date") or "")[:10])).days <= 3:
                    recent_3d = True
                    break
            except Exception:
                pass
        if red_flags:
            red_count += 1
        elif yellow_alerts:
            yellow_count += 1
        items[c] = {
            **info,
            "hasRecent3dAlert": recent_3d,
        }

    return {
        "ok": True,
        "items": items,
        "redCount": red_count,
        "yellowCount": yellow_count,
        "checkedAt": cn_now_str("%H:%M:%S"),
    }


@app.get("/api/stock/limitup_pool")
async def stock_limitup_pool(
    request: Request,
    date: str | None = Query(None, min_length=8, max_length=8, pattern="^[0-9]{8}$"),
    mystic_roots: str | None = Query(None, max_length=200),
) -> dict[str, object]:
    """全市场连板天梯与打板股池：聚合连板高度、首封时点、封单额与封成比、热点题材、玄学字根共振与双轨评分"""
    try:
        http_client = getattr(request.app.state, "http", None)
        return await get_limitup_pool(date, mystic_roots=mystic_roots, http_client=http_client)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"连板池数据拉取失败: {exc}") from exc


@app.post("/api/stock/herd_action")
async def stock_herd_action(request: Request, payload: HerdActionReq) -> dict[str, object]:
    """抱团自动跟踪池的手动干预接口（需登录权限）"""
    await _require_user(request)
    try:
        res = await mutate_herd_pool(
            action=payload.action,
            code=payload.code,
            name=payload.name,
            hybk=payload.hybk,
            price=payload.price,
            reason=payload.reason,
        )
        await invalidate_limitup_cache()
        return res
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"抱团池更新失败: {exc}") from exc


@app.get("/api/stock/readiness_audit")
async def stock_readiness_audit(request: Request) -> JSONResponse:
    from backend.readiness_audit import cached_readiness
    user = await _require_user(request)
    account = str(user.get("username") or "").strip().lower()
    return JSONResponse(await asyncio.to_thread(cached_readiness, account),
                        headers={"Cache-Control": "private, no-store"})


@app.get("/api/stock/paper_attribution")
async def stock_paper_attribution(request: Request) -> JSONResponse:
    user = await _require_user(request)
    return await _paper_report(user)


@app.post("/api/stock/paper_reconciliation")
async def stock_paper_reconciliation(request: Request) -> JSONResponse:
    from backend.reconciliation_store import _finite
    user = await _require_user(request)
    try:
        body = await request.json()
    except ValueError:
        body = None
    if (not isinstance(body, dict) or body.get("reviewed") is not True
            or not _finite(body.get("totalAssets")) or body["totalAssets"] <= 0):
        raise HTTPException(status_code=400, detail="须确认复核并提供有效账户总资产")
    return await _paper_report(user, body["totalAssets"])


async def _paper_report(user, total_assets=None):
    from backend.paper_ledger import build_daily_paper_attribution
    from backend.reconciliation_store import reconciliation
    from backend.readiness_audit import invalidate_readiness_cache
    username = str(user.get("username") or "").strip().lower()
    if not username:
        raise HTTPException(status_code=401, detail="缺少登录账号")
    result = await asyncio.to_thread(load_user_vault, username=username)
    if not isinstance(result, dict) or not result.get("ok") or result.get("username") != username:
        raise HTTPException(status_code=503, detail="无法核验当前账户金库")
    vault = result.get("vault")
    if result.get("exists") is False and vault is None:
        logs = []
    elif isinstance(vault, dict) and isinstance(vault.get("logs", []), list):
        logs = vault.get("logs", [])
    else:
        raise HTTPException(status_code=503, detail="账户金库交易记录损坏")
    book = await read_daily_paper()
    payload = build_daily_paper_attribution(book, vault_logs=logs)
    try:
        payload.update(await asyncio.to_thread(reconciliation, username, payload, total_assets=total_assets))
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        raise HTTPException(status_code=503, detail="无法核验对账归档文件")
    if total_assets is not None and payload["qualified"]:
        invalidate_readiness_cache()
    return JSONResponse(payload, headers={"Cache-Control": "private, no-store", "Vary": "Cookie, Authorization"})


@app.get("/api/stock/strategy_perf")
async def stock_strategy_perf(
    request: Request,
    refresh: bool = Query(False),
) -> dict[str, object]:
    """四维策略推荐战绩与胜率统计"""
    if refresh:
        await _require_user_or_cron(request)
    try:
        http_client = getattr(request.app.state, "http", None)
        return await get_strategy_performance(http_client=http_client, force_snapshot=refresh)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"策略战绩统计失败: {exc}") from exc


class PerfBacktestRunReq(BaseModel):
    days: int = Field(default=680, ge=60, le=900)
    universeSize: int = Field(default=180, ge=40, le=500)
    initialCapital: float = Field(default=100000.0, ge=10000.0, le=50000000.0)
    riskPerTradePct: float = Field(default=1.5, ge=0.3, le=5.0)
    forceRefreshKlines: bool = False


_perf_backtest_lock = asyncio.Lock()
_perf_backtest_gen = 0


async def _require_user_or_cron(request: Request, *, owner_only: bool = False) -> bool:
    """统一鉴权助手：内部定时任务密钥直接放行，否则校验已登录用户或主理人账号。返回是否为内部定时调用。"""
    has_cron_hdr = bool((request.headers.get("X-Internal-Cron-Token") or "").strip())
    is_internal_cron = has_cron_hdr and await asyncio.to_thread(is_valid_internal_cron_request, request)
    if is_internal_cron:
        return True
    if owner_only:
        await _require_owner(request)
    else:
        await _require_user(request)
    return False


@app.post("/api/stock/perf_backtest_run")
async def stock_perf_backtest_run(
    request: Request,
    payload: Optional[PerfBacktestRunReq] = None,
) -> dict[str, object]:
    """触发近 2.5~3 年跨周期五态环境回溯与 L2 影子标准账户仿真（需登录或内部定时密钥；覆写全局账本或强刷 K 线仅限主理人/内部定时任务）"""
    global _perf_backtest_gen
    req = payload or PerfBacktestRunReq()
    is_full_global_run = bool(req.days >= 500 and req.universeSize >= 120)
    need_owner = bool(req.forceRefreshKlines or is_full_global_run)
    is_cron = await _require_user_or_cron(request, owner_only=need_owner)
    # 仅主理人或内部定时任务且满足全周期样本门槛时才允许覆写全局 historical_replay_ledger.json
    allow_persist = bool((is_cron or need_owner) and is_full_global_run)

    if _perf_backtest_lock.locked():
        return {
            "ok": False,
            "busy": True,
            "detail": "跨周期历史回溯正在后台计算中，请稍候刷新查看结果…",
        }
    async with _perf_backtest_lock:
        _perf_backtest_gen += 1
        my_gen = _perf_backtest_gen
        try:
            http_client = getattr(request.app.state, "http", None)
            res = await asyncio.wait_for(
                run_historical_replay(
                    http_client=http_client,
                    days=req.days,
                    universe_size=req.universeSize,
                    initial_capital=req.initialCapital,
                    risk_per_trade_pct=req.riskPerTradePct,
                    force_refresh_klines=req.forceRefreshKlines,
                    persist=allow_persist,
                ),
                timeout=300.0,
            )
            if my_gen == _perf_backtest_gen:
                invalidate_strategy_perf_cache()
            # 剥离 4000+ 全量明细 records，前端会立即重新拉取 strategy_perf 聚合视图
            return {k: v for k, v in res.items() if k != "records"}
        except asyncio.TimeoutError as exc:
            raise HTTPException(status_code=504, detail="跨周期历史回溯超时，请缩小窗口或稍后重试") from exc
        except Exception as exc:
            raise HTTPException(status_code=500, detail=f"跨周期历史回溯执行失败: {exc}") from exc


@app.get("/api/stock/market_breadth")
async def stock_market_breadth(
    request: Request,
    days: int = Query(default=680, ge=30, le=900),
    refresh: bool = Query(default=False),
) -> dict[str, object]:
    """获取跨周期全市场五态宽度与环境标定账本（refresh=true 或冷启动重建均需登录/内部定时密钥）"""
    if refresh:
        await _require_user_or_cron(request)
    try:
        if not refresh:
            saved = await asyncio.to_thread(load_saved_market_breadth)
            if saved and saved.get("ok"):
                base_out = {k: v for k, v in saved.items() if k != "byDate"}
                if isinstance(base_out.get("days"), list) and len(base_out["days"]) > days:
                    sliced = base_out["days"][-days:]
                    base_out["days"] = sliced
                    base_out["totalDays"] = len(sliced)
                    base_out["startDate"] = sliced[0]["date"] if sliced else base_out.get("startDate", "")
                    base_out["endDate"] = sliced[-1]["date"] if sliced else base_out.get("endDate", "")
                    s_counts: dict[str, int] = {k: 0 for k in FIVE_STATE_ORDER}
                    for d_item in sliced:
                        st_k = str(d_item.get("marketState") or "STRUCTURAL_ROTATION")
                        s_counts[st_k] = s_counts.get(st_k, 0) + 1
                    base_out["stateCounts"] = s_counts
                    tot_s = max(1, len(sliced))
                    base_out["stateDistribution"] = [
                        {
                            **FIVE_STATE_META[k],
                            "days": s_counts.get(k, 0),
                            "sharePct": round((s_counts.get(k, 0) / tot_s) * 100.0, 1),
                        }
                        for k in FIVE_STATE_ORDER
                    ]
                return base_out
            # 冷启动缓存缺失/损坏时严禁匿名触发 184 路外部抓取与落盘 DoS
            await _require_user_or_cron(request)
        http_client = getattr(request.app.state, "http", None)
        built = await asyncio.wait_for(
            ensure_market_breadth_ledger(
                http_client=http_client,
                days=days,
                force_refresh=refresh,
                persist=bool(days >= 500),
            ),
            timeout=180.0,
        )
        return {k: v for k, v in built.items() if k != "byDate"}
    except HTTPException:
        raise
    except asyncio.TimeoutError as exc:
        raise HTTPException(status_code=504, detail="全市场五态宽度重建超时，请稍后重试") from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"全市场五态宽度查询失败: {exc}") from exc


@app.post("/api/stock/strategy_snapshot")
async def stock_strategy_snapshot(request: Request) -> dict[str, object]:
    """触发一次全策略建档快照并更新 data/strategy_ledger.json（仅允许携带内部密钥头的定时任务或已登录用户）"""
    await _require_user_or_cron(request)
    try:
        http_client = getattr(request.app.state, "http", None)
        return await snapshot_strategies(http_client=http_client)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"策略建档失败: {exc or type(exc).__name__}") from exc


@app.get("/api/stock/klines")
async def stock_klines(
    request: Request,
    code: str = Query(..., min_length=6, max_length=12),
    period: str = Query("day"),
    count: int = Query(120, ge=5, le=1200),
) -> dict[str, object]:
    """统一多源前复权 K 线接口（供选股引擎、回算台账与前端共用，内置缓存与防 501 容灾）"""
    from backend.market_data import to_tcode

    tc = to_tcode(code)
    klt_map = {"day": 101, "week": 102, "month": 103}
    p = period if period in klt_map else "day"
    bars = await fetch_em_klines(
        request.app.state.http,
        to_em_secid(tc),
        klt=klt_map[p],
        lmt=count,
        tcode_fallback=tc,
    )
    return {
        "ok": bool(bars),
        "code": tc,
        "period": p,
        "count": len(bars),
        "bars": bars,
    }


@app.get("/api/stock/ignition_pool")
async def stock_ignition_pool(
    request: Request,
    include_cyb: bool = Query(False),
    lookback_days: int = Query(20, ge=5, le=30),
    sector_dd_min: float = Query(30.0, ge=10.0, le=70.0),
    stock_dd_min: float = Query(40.0, ge=15.0, le=80.0),
    custom_mappings: str | None = Query(None, max_length=4000),
    refresh: bool = Query(False),
    fast_snapshot: bool = Query(False),
) -> dict[str, object]:
    """起爆点挖掘双方向扫描：横盘多周期试盘起爆 + 板块深跌腰斩龙头抗跌抄底"""
    parsed_custom = None
    if custom_mappings and custom_mappings.strip():
        try:
            raw = json.loads(custom_mappings)
            if isinstance(raw, list):
                parsed_custom = raw
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"custom_mappings JSON 格式错误: {exc}") from exc
    try:
        http_client = getattr(request.app.state, "http", None)
        return await get_ignition_pool(
            include_cyb=include_cyb,
            lookback_days=lookback_days,
            sector_dd_min=sector_dd_min,
            stock_dd_min=stock_dd_min,
            custom_us_mappings=parsed_custom,
            force_refresh=refresh,
            fast_snapshot=fast_snapshot,
            http_client=http_client,
        )
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"起爆挖掘扫描失败: {exc}") from exc


@app.post("/api/stock/ignition_baseline_reset")
async def stock_ignition_baseline_reset(
    request: Request,
    payload: IgnitionBaselineResetReq,
) -> dict[str, object]:
    """清空当日指定参数组合的起爆基准池并执行全新锚定扫盘（需登录权限）"""
    await _require_user(request)
    try:
        http_client = getattr(request.app.state, "http", None)
        return await get_ignition_pool(
            include_cyb=payload.includeCyb,
            lookback_days=payload.lookbackDays,
            sector_dd_min=payload.sectorDdMin,
            stock_dd_min=payload.stockDdMin,
            custom_us_mappings=payload.customMappings,
            force_refresh=True,
            fast_snapshot=False,
            reset_baseline=True,
            http_client=http_client,
        )
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"重置今日起爆基准池失败: {exc}") from exc


@app.get("/api/stock/ignition_tracking")
async def stock_ignition_tracking(request: Request) -> dict[str, object]:
    """获取起爆挖掘与抗跌抄底在轨生命周期跟踪池"""
    try:
        http_client = getattr(request.app.state, "http", None)
        return await get_ignition_tracking_pool(http_client=http_client)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"起爆在轨跟踪获取失败: {exc}") from exc


@app.post("/api/stock/ignition_tracking_action")
async def stock_ignition_tracking_action(request: Request, payload: IgnitionTrackActionReq) -> dict[str, object]:
    """手动加入或移出在轨生命周期跟踪池（需登录权限）"""
    await _require_user(request)
    try:
        return await mutate_ignition_tracking(
            action=payload.action,
            code=payload.code,
            name=payload.name,
            hybk=payload.hybk,
            price=payload.price,
            strategy=payload.strategy,
            sub_type=payload.subType,
            verdict=payload.verdict,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"在轨跟踪池更新失败: {exc}") from exc


@app.get("/api/stock/ignition_diagnose")
async def stock_ignition_diagnose(request: Request, query: str = Query(..., min_length=1, max_length=50)) -> dict[str, object]:
    """诊断自选横盘标的的起爆成色"""
    try:
        http_client = getattr(request.app.state, "http", None)
        return await diagnose_ignition_stock(query=query, http_client=http_client)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"起爆成色体检异常: {exc}") from exc


@app.get("/api/stock/meme_radar")
async def stock_meme_radar() -> dict[str, Any]:
    """获取全市场玄学字辈共振全景榜单"""
    try:
        return await asyncio.to_thread(get_meme_radar_overview)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"玄学字辈雷达统计失败: {exc}") from exc


@app.get("/api/stock/meme_diagnose")
async def stock_meme_diagnose(query: str = Query(..., min_length=1, max_length=50)) -> dict[str, Any]:
    """诊断任意单只个股的玄学字辈血统、共振强度与是否属于孤狼自嗨"""
    try:
        return await asyncio.to_thread(diagnose_stock_meme, query=query)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"个股玄学共振诊断失败: {exc}") from exc


_tail_scan_lock = asyncio.Lock()


@app.post("/api/stock/run_tail_scan")
async def run_tail_scan_api(request: Request, force: bool = Query(default=True)) -> dict[str, object]:
    """一键触发全市场尾盘黑马实时选股扫描并更新契约（需登录权限）"""
    await _require_user(request)
    if _tail_scan_lock.locked():
        return {
            "ok": False,
            "busy": True,
            "message": "全市场尾盘黑马扫描正在执行中，请稍候刷新结果…",
        }

    async with _tail_scan_lock:
        project_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        task_script = os.path.join(project_root, "timing_task", "tasks", "task_tail.js")

        cmd = ["node", task_script, "--skip-snapshot"]
        if force:
            cmd.append("--force")

        try:
            returncode, out_str, err_str = await run_subprocess_capture(cmd, cwd=project_root, timeout=60.0)

            if returncode != 0:
                raise HTTPException(
                    status_code=500,
                    detail=f"尾盘扫描执行失败 (code {returncode}): {err_str or out_str}",
                )

            latest_file = os.path.join(resolve_data_dir(), "latest.json")
            tail_data = []
            tail_meta = None
            if os.path.exists(latest_file):
                try:
                    with open(latest_file, "r", encoding="utf-8") as f:
                        lj = json.load(f)
                        tail_data = lj.get("tail", [])
                        tail_meta = lj.get("tailMeta")
                except Exception:
                    pass

            # 后台非阻塞触发策略战绩建档，避免阻塞前端尾盘扫描按钮返回
            http_client = getattr(request.app.state, "http", None)

            async def _bg_snapshot() -> None:
                try:
                    await snapshot_strategies(http_client=http_client)
                except Exception:
                    pass

            asyncio.create_task(_bg_snapshot())

            return {
                "ok": True,
                "message": f"尾盘扫描完成，共精选出 {len(tail_data)} 只隔夜黑马标的",
                "count": len(tail_data),
                "tailMeta": tail_meta,
                "tail": tail_data,
                "logs": [line.strip() for line in out_str.strip().splitlines() if line.strip()][-12:],
            }
        except asyncio.TimeoutError:
            raise HTTPException(status_code=504, detail="尾盘黑马全市场扫描超时 (60s)，已终止后台扫描进程")
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(status_code=500, detail=f"触发尾盘扫描异常: {exc or type(exc).__name__}") from exc


class CoachTestReq(BaseModel):
    apiKey: Optional[str] = None
    apiUrl: Optional[str] = None
    model: Optional[str] = None


class CoachReviewReq(BaseModel):
    trades: list[dict[str, Any]]
    date: str
    marketEnv: Optional[dict[str, Any]] = None
    userNotes: Optional[str] = None
    apiKey: Optional[str] = None
    apiUrl: Optional[str] = None
    model: Optional[str] = None
    mode: str = "auto"


class UserVaultSaveReq(BaseModel):
    pool: list[dict[str, Any]] = Field(default_factory=list)
    logs: list[dict[str, Any]] = Field(default_factory=list)
    tailActives: list[dict[str, Any]] = Field(default_factory=list)
    snapshots: list[dict[str, Any]] = Field(default_factory=list)
    eodArchives: list[dict[str, Any]] = Field(default_factory=list)
    posRules: dict[str, Any] = Field(default_factory=dict)
    initialCapital: float = 100000.0
    availableCash: float = 0.0
    expectedRevision: Optional[int] = None
    force: bool = False


@app.get("/api/user/vault")
async def get_user_vault_api(request: Request) -> dict[str, Any]:
    """读取当前登录账号的独立持久化金库（不同账号物理隔离）"""
    user = await _require_user(request)
    res = await asyncio.to_thread(load_user_vault, username=user["username"])
    return {**res, "user": user}


@app.post("/api/user/vault")
async def save_user_vault_api(request: Request, req: UserVaultSaveReq) -> dict[str, Any]:
    """原子双写当前登录账号的专属金库至磁盘，并自动生成按账号隔离的每日备份"""
    user = await _require_user(request)
    try:
        res = await asyncio.to_thread(
            save_user_vault,
            payload=req.model_dump(),
            force=bool(req.force),
            username=user["username"],
            expected_revision=req.expectedRevision,
        )
        return {**res, "user": user}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"云端金库写入失败: {exc}") from exc


@app.get("/api/coach/config")
async def coach_config_api(request: Request) -> dict[str, Any]:
    """获取天翼云大模型配置状态与可用参数（需登录权限）"""
    await _require_user(request)
    return await asyncio.to_thread(get_coach_config)


@app.post("/api/coach/test")
async def coach_test_api(request: Request, req: CoachTestReq) -> dict[str, Any]:
    """测试天翼云 / OpenAI 兼容接口连接性与模型延迟（需登录权限）"""
    await _require_user(request)
    try:
        return await test_coach_connection(
            api_key=req.apiKey,
            api_url=req.apiUrl,
            model=req.model,
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/coach/review")
async def coach_review_api(request: Request, req: CoachReviewReq) -> dict[str, Any]:
    """调用大模型或内置量化规则教练执行今日操盘与做T实战复盘诊断（需登录权限）"""
    await _require_user(request)
    try:
        return await generate_coach_review(
            trades=req.trades,
            date=req.date,
            market_env=req.marketEnv,
            user_notes=req.userNotes,
            api_key=req.apiKey,
            api_url=req.apiUrl,
            model=req.model,
            mode=req.mode,
        )
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.get("/api/proxy")
async def proxy(request: Request, url: str = Query(min_length=12)) -> Response:
    has_proxy_hdr = bool((request.headers.get("X-Internal-Proxy-Token") or "").strip())
    is_internal = has_proxy_hdr and await asyncio.to_thread(is_valid_internal_proxy_request, request)
    client_ip = _client_ip(request)
    if is_internal:
        _check_proxy_rate_limit(f"internal:{client_ip}", max_hits=_INTERNAL_PROXY_RATE_LIMIT_MAX)
    else:
        if not await asyncio.to_thread(is_setup_needed):
            await _require_user(request)
        _check_proxy_rate_limit(client_ip, max_hits=_PROXY_RATE_LIMIT_MAX)
    upstream = _validate_upstream(url)
    now = time.monotonic()

    async with _cache_lock:
        cached = _cache.get(upstream)
        if cached and cached.expires_at > now:
            return Response(
                content=cached.content,
                status_code=cached.status_code,
                media_type=cached.content_type,
                headers={"X-TStock-Cache": "HIT"},
            )
        if cached:
            _cache.pop(upstream, None)

    parsed_up = urlsplit(upstream)
    host = parsed_up.hostname or ""
    is_fqkline = "/appstock/app/fqkline/get" in parsed_up.path
    synthesized_bytes: Optional[bytes] = None

    try:
        if is_fqkline and host in ("ifzq.gtimg.cn", "web.ifzq.gtimg.cn"):
            qq_proxy_url = f"https://proxy.finance.qq.com/ifzqgtimg{parsed_up.path}?{parsed_up.query}"
            result = await request.app.state.http.get(
                qq_proxy_url,
                headers={"Referer": "https://gu.qq.com/"},
                follow_redirects=False,
            )
        else:
            result = await request.app.state.http.get(
                upstream,
                headers={"Referer": "https://gu.qq.com/" if "ifzq.gtimg.cn" in host else f"https://{host}/"},
                follow_redirects=False,
            )
            if result.status_code == 501 and host in ("ifzq.gtimg.cn", "web.ifzq.gtimg.cn"):
                alt_host = "web.ifzq.gtimg.cn" if host == "ifzq.gtimg.cn" else "ifzq.gtimg.cn"
                for cand_url in (
                    f"https://proxy.finance.qq.com/ifzqgtimg{parsed_up.path}?{parsed_up.query}",
                    upstream.replace(f"https://{host}/", f"https://{alt_host}/", 1),
                ):
                    alt_res = await request.app.state.http.get(
                        cand_url,
                        headers={"Referer": "https://gu.qq.com/"},
                        follow_redirects=False,
                    )
                    if 200 <= alt_res.status_code < 300:
                        result = alt_res
                        break
    except httpx.TimeoutException as exc:
        if not is_fqkline:
            raise HTTPException(status_code=504, detail="股票数据源请求超时") from exc
        result = None
    except httpx.HTTPError as exc:
        if not is_fqkline:
            raise HTTPException(status_code=502, detail="股票数据源暂时不可用") from exc
        result = None

    if is_fqkline and (result is None or not (200 <= result.status_code < 300) or not result.text.lstrip().startswith("{")):
        from urllib.parse import parse_qs

        qs_map = parse_qs(parsed_up.query)
        param_raw = (qs_map.get("param") or [""])[0]
        parts = [p.strip() for p in param_raw.split(",")]
        tc = parts[0] if len(parts) >= 1 else ""
        period = parts[1] if len(parts) >= 2 and parts[1] in ("day", "week", "month") else "day"
        try:
            lmt = int(parts[4]) if len(parts) >= 5 and parts[4] else 120
        except ValueError:
            lmt = 120
        if tc:
            klt_map = {"day": 101, "week": 102, "month": 103}
            bars = await fetch_em_klines(
                request.app.state.http,
                to_em_secid(tc),
                klt=klt_map.get(period, 101),
                lmt=lmt,
                tcode_fallback=tc,
            )
            if bars:
                payload = build_tencent_fqkline_payload(tc, period, lmt, bars)
                synthesized_bytes = json.dumps(payload, ensure_ascii=False).encode("utf-8")

    if synthesized_bytes is not None:
        entry = CacheEntry(
            expires_at=now + _cache_ttl(upstream),
            status_code=200,
            content=synthesized_bytes,
            content_type="application/json",
        )
        async with _cache_lock:
            _cache[upstream] = entry
            _evict_proxy_cache_unlocked(now)
        return Response(
            content=synthesized_bytes,
            status_code=200,
            media_type="application/json",
            headers={"X-TStock-Cache": "FALLBACK"},
        )
    if result is None:
        raise HTTPException(status_code=502, detail="K线数据源暂时不可用")

    content_type = result.headers.get("content-type", "application/octet-stream",).split(";", 1)[0]
    if 200 <= result.status_code < 300:
        entry = CacheEntry(
            expires_at=now + _cache_ttl(upstream),
            status_code=result.status_code,
            content=result.content,
            content_type=content_type,
        )
        async with _cache_lock:
            _cache[upstream] = entry
            _evict_proxy_cache_unlocked(now)

    return Response(
        content=result.content,
        status_code=result.status_code,
        media_type=content_type,
        headers={"X-TStock-Cache": "MISS"},
    )
