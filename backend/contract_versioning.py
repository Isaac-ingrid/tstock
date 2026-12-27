"""Frozen decision provenance, independent of mutable quote and P&L fields."""
from copy import deepcopy
from decimal import Decimal

from .auction_execution import cents

EXECUTION_VERSION = "cn-cash-lots-postauction-v2"
RULE_ALIGNMENT = {
    "steady": {"shared": ["MA20/60", "close>=.99*MA60", "MA60>=.998*MA60[-20]",
                           "MV>=200", "amp20[1.2,3.8]", "dd60<=16", "ret60[-4,26]", "amount20>=1.5"],
               "limits": "PIT float MV vs pool total MV; live ROE/dividend ranking vs PIT price ranking; different universe, weekly cadence and Top K"},
    "short": {"shared": ["buyHi=round(close*.994,2)", "buyLo=round(buyHi*.985,2)"],
              "limits": "Research proxy lacks minute VWAP, plan capacity and live exit targets"},
    "ignition": {"shared": ["auction[0,2.5]", "post_auction_confirm"],
                 "limits": "Daily price impact proxy, no queue data; live stage/sector and universe differ"},
    "sizing": {"shared": ["ATR14/2", "2% tail / 3% floor", "100 shares", "min commission 5"],
               "limits": "No broker inventory, intraday reserve or manual override. Signal R uses proportional fees; portfolio uses per-order fees."},
}


IGNITION_TYPES = ("CONVERGED_WAIT", "SHAKEOUT_READY")
IGNITION_VERSION = "ignition-v3"


def evaluate_ignition_rotation_gate(state, score, main, rs, shakeout, mode=None):
    if state == "BROAD_RALLY":
        return True, "BROAD_RALLY_EXEMPT"
    if state not in ("STRUCTURAL_ROTATION", "CLIMAX_TRANSITION", "WASHOUT_BOUNCE", "BEAR_STRICT"):
        return False, "ROTATION_STATE_BLOCKED"
    if state == "STRUCTURAL_ROTATION" and mode != "BEAR_STRICT":
        passed = score >= 80 and (main or rs >= 1.5) and (shakeout or rs >= .8)
        return passed, "ROTATION_PASS" if passed else "ROTATION_WEAK_LAGGARD"
    passed = score >= 82 and ((main and rs >= 1.2) or (shakeout and rs >= 1.5))
    return passed, "TRANSITION_PASS" if passed else "TRANSITION_STRICT_GUARD"


def ignition_subtype(row):
    value = row.get("ignitionSubtype") or row.get("stage") or row.get("subType")
    return value if value in IGNITION_TYPES else "OTHER"


def short_zone(close):
    hi = cents(Decimal(str(close)) * Decimal(".994"))
    return cents(Decimal(str(hi)) * Decimal(".985")), hi


def legacy_forward(record):
    if record.get("track") == "historical":
        return False
    version = record.get("strategyVersion")
    return not version or (record.get("strategy") == "ignition" and version != IGNITION_VERSION)


def eligible(record):
    sk = record.get("strategy")
    if record.get("strategyVersion") and legacy_forward(record):
        return False
    if record.get("env") == "UNKNOWN":
        return False
    if record.get("legacyMissingMeta") or record.get("executablePlan") is False:
        return False
    if sk == "short" and record.get("track") != "historical":
        if not str(record.get("action", "")).startswith("按计划挂单"):
            return False
    required = {"short": "rotationStrictPass", "ignition": "rotationStrictQualified",
                "steady": "passedHardGate"}.get(sk)
    return not required or record.get(required) is True


def stamp(record, rank, *, research=False):
    row = deepcopy(record)
    sk = row["strategy"]
    if sk == "ignition":
        row["ignitionSubtype"] = ignition_subtype(row)
    row.update(strategyVersion=row.get("strategyVersion") or (IGNITION_VERSION if sk == "ignition" else sk + "-v2"),
               universeVersion="research-stratified-v1" if research else "forward-" + sk + "-v2",
               executionContractVersion=EXECUTION_VERSION,
               featureVersion="pit-daily-v2" if research else "production-v2",
               selectionRank=rank, asOf=row.get("asOf") or row["signalDate"],
               decisionState=row.get("decisionState") or row.get("marketState") or "UNKNOWN",
               eligibilityReasons=list(row.get("eligibilityReasons") or []))
    if sk == "short" and not research:
        row["executablePlan"] = str(row.get("action", "")).startswith("按计划挂单")
    if not eligible(row):
        row["eligibilityReasons"].append("NOT_EXECUTABLE_OR_MISSING_GATE")
    if not research:
        row.pop("initialSnapshot", None)
        row["initialSnapshot"] = deepcopy(row)
    return row


def upsert(signals, record, refresh):
    key = record["id"]
    if key not in signals:
        rank = record.get("selectionRank") or 1 + sum(
            x.get("signalDate") == record["signalDate"] and x.get("strategy") == record["strategy"]
            for x in signals.values())
        signals[key] = stamp(record, rank)
        return True
    if refresh:
        old = signals[key]
        update = {k: record[k] for k in ("latestPrice", "quoteUpdatedAt", "latestDate") if k in record}
        if any(old.get(k) != v for k, v in update.items()):
            old.update(update)
            return True
    return False
