"""Read-only admission review. No snapshot, network, or access to private vaults."""
import asyncio
from functools import lru_cache
from threading import Lock
from time import monotonic
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import math
import subprocess
from pathlib import Path
from statistics import mean

from .contract_versioning import EXECUTION_VERSION, IGNITION_VERSION, IGNITION_TYPES, ignition_subtype
from .historical_replay import load_saved_historical_replay
from .reconciliation_store import REQUIRED, _finite, _valid_fill, _reconciled_days
from .storage import resolve_data_dir
from .strategy_ledger import _get_strategy_performance_locked, _resolve_live_bar_freshness, has_global_data_gap
from .strategy_validation import closed
from .trade_calendar import cn_now

ROOT = Path(__file__).resolve().parents[1]
THRESHOLDS = dict(liveVersionedClosedCount=20, liveSignalDays=15, liveSymbols=10,
                  positiveMeanNetAndR=True, nonL0=True, paperVsBrokerReconciledDays=REQUIRED,
                  minCapitalForPilot=50000)
STRATEGIES = {"steady", "short", "ignition", "bottom", "tail", "board"}


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest().upper()


@lru_cache(maxsize=1)
def _pilot():
    source = """
      import { PILOT_POS_RULES as r, evaluatePilotEligibility as eligible } from './src/services/risk.js';
      import { checkPreTrade } from './src/services/preTradeGuard.js';
      import { computeOneRSizing } from './src/services/positionSizing.js';
      import { inventoryStatus } from './src/services/inventory.js';
      import { mergeVault } from './src/services/vaultSync.js';
      import { parseBrokerTrades } from './src/services/brokerImport.js';
      const now = Date.now(), meta = {loaded:true,lastUpdatedAt:now};
      const pilot = {pilotMode:true, now, openHoldings:[], kind:'buy', qty:100, price:10, cash:50000,
        totalAssets:50000,marketValue:0,outflow:1006,stock:{planStrategy:'steady',strategyVersion:'steady-v2'},
        trustGates:{steady:{tier:'L3',recR:.5}},trustGateMeta:meta,sentimentMeta:meta,
        sentiment:{riskValve:'GREEN',rotationGate:{fiveState:'BROAD_RALLY'}},readinessMeta:meta,
        readinessAudit:{evaluatedAt:new Date(now).toISOString(),ttlSeconds:300,overallVerdict:'READY_FOR_LIMITED_PILOT',
          authorizedCandidates:[{candidate:'steady',strategyVersion:'steady-v2'}],
          forwardSampleGate:{checks:{slippageFloor:true},todayAllowedCandidates:['steady']}}};
      console.log(JSON.stringify({rules:r, immutable:Object.isFrozen(r) && Object.isFrozen(r.paperOnlyStrategies),
        accepted:eligible({totalAssets:50000,posRules:r}).ok, rejected:!eligible({totalAssets:49999}).ok,
        guards:[inventoryStatus,mergeVault,parseBrokerTrades].every(x=>typeof x==='function')
          && computeOneRSizing({riskPctOverride:0.25}).riskPct===0.25
          && checkPreTrade(pilot).ok && !checkPreTrade({...pilot,readinessAudit:null}).ok
          && checkPreTrade({kind:'sell',inventory:{sellableShares:100},price:10,qty:100,pilotMode:true}).ok}));
    """
    result = subprocess.run(["node", "--input-type=module", "-e", source], cwd=ROOT,
                            capture_output=True, timeout=30,
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if result.returncode:
        raise ValueError(f"pilot check failed ({result.returncode}): {result.stderr.decode('utf8', 'replace')}")
    return json.loads(result.stdout)


def _samples(rows, gate):
    # Do not pool multiple strategy revisions or count several recommendations of the same stock/day.
    versions = {}
    for row in rows:
        if (row.get("track") == "historical" or not row.get("strategyVersion")
                or (row.get("strategy") == "ignition" and row.get("strategyVersion") != IGNITION_VERSION)
                or row.get("executionContractVersion") != EXECUTION_VERSION):
            continue
        versions.setdefault(row["strategyVersion"], []).append(row)
    version = max(versions, key=lambda v: max(r["signalDate"] for r in versions[v]), default=None)
    items = {(x["signalDate"], x["code"]): x for x in closed(versions.get(version, []))}
    n = len(items)
    days = len({d for d, _ in items})
    symbols = len({c for _, c in items})
    net = mean(x["netReturnPct"] for x in items.values()) if n else None
    avg_r = mean(x["rMultiple"] for x in items.values()) if n and all(
        x.get("rMultiple") is not None for x in items.values()) else None
    passed = (n >= THRESHOLDS["liveVersionedClosedCount"] and days >= THRESHOLDS["liveSignalDays"]
              and symbols >= THRESHOLDS["liveSymbols"] and (net or 0) > 0 and (avg_r or 0) > 0
              and gate["tier"] != "L0" and gate["recR"] > 0 and not gate.get("paperOnly")
              and not gate["legacyVeto"] and not gate.get("inheritedLegacyVeto"))
    return dict(strategyVersion=version, liveVersionedClosedCount=n, liveSignalDays=days, liveSymbols=symbols,
                meanNetPct=net, avgR=avg_r, legacyClosedCount=gate["legacyClosedCount"],
                legacyVeto=gate["legacyVeto"], inheritedLegacyVeto=gate.get("inheritedLegacyVeto", False),
                trustTier=gate["tier"], code=gate["code"], recR=gate["recR"], todayRecR=gate["todayRecR"],
                paperOnly=gate.get("paperOnly", False), passed=passed)


def _trust_locks(gates):
    if set(gates) != STRATEGIES:
        return False
    parent = gates["ignition"]
    children = parent.get("subTypeGates", {})
    if set(children) != set(IGNITION_TYPES):
        return False

    def frozen(gate):
        return gate["code"] == "L0_FREEZE" and gate["recR"] == gate["todayRecR"] == 0

    for name in ("tail", "board"):
        if gates[name].get("paperOnly") is not True or not frozen(gates[name]):
            return False
    for gate in (*gates.values(), *children.values()):
        if any(type(gate[key]) not in (int, float) for key in ("recR", "todayRecR")):
            return False
        if not 0 <= gate["todayRecR"] <= gate["recR"] <= 1:
            return False
        requires_freeze = (gate["tier"] == "L0" or gate["code"] == "L0_FREEZE"
                           or gate["legacyVeto"] or gate.get("inheritedLegacyVeto"))
        if requires_freeze and not frozen(gate):
            return False
    return all(child["recR"] <= parent["recR"] and child["todayRecR"] <= parent["todayRecR"]
               for child in children.values())


def verdict(engineering, forward):
    if not engineering:
        return "BLOCKED"
    return "READY_FOR_LIMITED_PILOT" if forward else "PAPER_ONLY"


def _read_perf(root):
    def run():
        return asyncio.run(_get_strategy_performance_locked(cache_only=True, data_dir=str(root)))

    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return run()
    with ThreadPoolExecutor(max_workers=1) as pool:
        return pool.submit(run).result()


def _candidates(samples):
    leaves = {"steady", "short", "bottom", *("ignition." + s for s in IGNITION_TYPES)}
    passed = [name for name, sample in samples.items() if name in leaves and sample["passed"]]
    return passed, [name for name in passed if samples[name]["todayRecR"] > 0]


def _slippage_floor(replay, allowed):
    def passes(rows):
        if not isinstance(rows, list):
            return False
        tier = [r for r in rows if isinstance(r, dict) and r.get("slippageSidePct") == .25]
        if len(tier) != 1 or tier[0].get("passLiveFloor") is not True:
            return False
        row = tier[0]
        return (all(_finite(row.get(k)) for k in ("totalReturnPct", "sharpeRatio", "profitFactor"))
                and row["totalReturnPct"] > 0 and row["sharpeRatio"] >= .5 and row["profitFactor"] >= 1.15)

    if not passes(replay.get("core2SlippageStressTest")):
        return False
    for key in ("candidateSlippageStressTest", "candidateSlippageStressTests", "slippageStressByCandidate",
                "slippageStressTestByCandidate", "strategySlippageStressTest"):
        tests = replay.get(key, {})
        if not isinstance(tests, dict):
            return False
        for name in allowed:
            for candidate in {name, name.split(".")[0]}:
                if candidate in tests and not passes(tests[candidate]):
                    return False
    for name in allowed:
        key = name + "SlippageStressTest"
        if key in replay and not passes(replay[key]):
            return False
    return True


_audit_lock = Lock()
_audit_cache = {}


def invalidate_readiness_cache():
    with _audit_lock:
        _audit_cache.clear()


def cached_readiness(account):
    root = resolve_data_dir()
    with _audit_lock:
        key = (root, account, _resolve_live_bar_freshness()[0])
        if _audit_cache.get("key") != key or monotonic() >= _audit_cache.get("expires", 0):
            _audit_cache.update(key=key, result=evaluate_live_readiness(root, account=account),
                                expires=monotonic()+60)
        return _audit_cache["result"]


def evaluate_live_readiness(data_dir=None, *, account=None):
    result = _evaluate(data_dir, account)
    gate = result["forwardSampleGate"]
    authorized = []
    if result["overallVerdict"] == "READY_FOR_LIMITED_PILOT":
        authorized = [dict(candidate=k, strategyVersion=gate["strategies"][k]["strategyVersion"])
                      for k in gate["todayAllowedCandidates"]]
    return dict(result, evaluatedAt=cn_now().isoformat(), ttlSeconds=300, authorizedCandidates=authorized)


def _evaluate(data_dir, account):
    root = Path(resolve_data_dir(data_dir))
    checks = {}
    try:
        paths = [root / name for name in ("strategy_ledger.json", "historical_replay_ledger.json")]
        before = [digest(p) for p in paths]
        perf = _read_perf(root)
        replay = load_saved_historical_replay(str(root))
        latest = json.loads((root / "latest.json").read_text(encoding="utf8"))
        coverage = latest["evaluationCoverage"]
        source = latest["dataProvenance"]
        prov = perf["dataProvenance"]
        flags = prov["qualityFlags"]
        checks["dataContract"] = bool(
            coverage["verdict"] == "complete" and coverage["universe_size"] == coverage["evaluated"] > 0
            and coverage["not_evaluated"] == 0 and source["degraded"] is False
            and source["as_of"] == latest["tradeDate"] and replay["actualTradingDays"] >= 680
            and replay["records"] and replay["dataProvenance"]["point_in_time"]
            and perf["rawSignalCount"] and perf["marketBreadth"]["ok"] and flags["cacheOnly"] is True
            and prov["degraded"] is True and isinstance(flags["allKlinesStale"], bool))
        pilot = _pilot()
        checks["guardModules"] = pilot["guards"]
        checks["pilotProfile"] = (pilot["accepted"] and pilot["rejected"] and pilot["immutable"]
            and pilot["rules"] == dict(riskPerTradePct=.35, singleMaxPct=12, maxOpenPositions=2,
                greenMaxPct=25, yellowMaxPct=15, redMaxPct=0, minCapitalForPilot=50000,
                paperOnlyStrategies=["tail", "board"]))
        gates = perf["trustGates"]
        checks["trustLocks"] = _trust_locks(gates)
        children = gates["ignition"]["subTypeGates"]
        frozen = [k for k, g in gates.items() if g["code"] == "L0_FREEZE"]
        active = [k for k, g in gates.items() if g["recR"] > 0]
        rows = perf["records"]
        samples = {k: _samples([r for r in rows if r["strategy"] == k], g) for k, g in gates.items()}
        for subtype, gate in children.items():
            samples["ignition." + subtype] = _samples(
                [r for r in rows if r["strategy"] == "ignition" and ignition_subtype(r) == subtype], gate)
        capital = [dict(initialCapital=x["initialCapital"], totalReturnPct=x["totalReturnPct"],
                        sharpeRatio=x["sharpeRatio"], viable=x["initialCapital"] >= THRESHOLDS["minCapitalForPilot"]
                        and x["totalReturnPct"] > 0 and x["sharpeRatio"] > 0) for x in replay["capitalScaleTest"]]
        checks["capitalStudy"] = {x["initialCapital"] for x in capital} >= {10000, 20000, 50000}
        reconciliation_error = None
        try:
            days, assets = _reconciled_days(root, prov["as_of"], account)
            if assets is not None and not _finite(assets):
                raise ValueError("invalid totalAssets")
        except (OSError, ValueError, TypeError, AttributeError, KeyError, IndexError, ArithmeticError, RecursionError) as exc:
            days, assets, reconciliation_error = 0, None, str(exc)
        passed, allowed = _candidates(samples)
        requirements = dict(
            slippageFloor=_slippage_floor(replay, allowed),
            independentSamples=bool(passed),
            reconciliation=days >= THRESHOLDS["paperVsBrokerReconciledDays"],
            capital=assets is not None and math.isfinite(assets) and assets >= THRESHOLDS["minCapitalForPilot"]
                    and any(x["initialCapital"] == 50000 and x["viable"] for x in capital),
            currentData=bool(prov["expectedBarDate"] and latest["tradeDate"] >= prov["expectedBarDate"]
                             and not has_global_data_gap(flags)),
            todayAllowed=bool(allowed))
        forward = dict(passed=all(requirements.values()), checks=requirements, strategies=samples,
                       paperVsBrokerReconciledDays=days, reconciliationError=reconciliation_error, verifiedAssets=assets, capitalViability=capital,
                       thresholds=THRESHOLDS, passedCandidates=passed, todayAllowedCandidates=allowed)
        checks["readOnly"] = before == [digest(p) for p in paths]
        engineering = dict(passed=all(checks.values()), checks=checks, dataProvenance=prov,
                           frozenStrategies=frozen, activeStrategies=active,
                           coverage=coverage, pilotProfile=pilot["rules"], ledgerSHA256=before[0])
        return dict(engineeringGate=engineering, forwardSampleGate=forward,
                    overallVerdict=verdict(engineering["passed"], forward["passed"]))
    except (OSError, ValueError, KeyError, IndexError, TypeError, AttributeError, subprocess.SubprocessError) as exc:
        return dict(engineeringGate=dict(passed=False, checks=checks, error=str(exc)),
                    forwardSampleGate=dict(passed=False, thresholds=THRESHOLDS, checks=dict(slippageFloor=False)),
                    overallVerdict="BLOCKED")
