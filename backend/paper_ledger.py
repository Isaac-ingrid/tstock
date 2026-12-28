"""Public paper books are account-free. Only the authenticated route supplies vault logs."""
import re
from collections import Counter, defaultdict
from math import isfinite
from .contract_versioning import eligible
from .execution_costs import order
from .strategy_validation import inventory_t, segment_stats


def reasons(row):
    ce = row["contractEval"]
    errors = list(row.get("eligibilityReasons") or [])
    if row.get("legacyMissingMeta") or not row.get("strategyVersion"):
        errors.append("LEGACY_VERSION")
    if row.get("strategy") == "short" and not str(row.get("action") or "").startswith("按计划挂单"):
        errors.append("SHORT_NOT_LIMIT_PLAN")
    if row.get("env") == "UNKNOWN":
        errors.append("UNKNOWN_ENV")
    if row.get("executablePlan") is False:
        errors.append("NOT_EXECUTABLE")
    if not eligible(row):
        errors.append("INELIGIBLE")
    if ce.get("gateBlocked"):
        errors.append(ce.get("filterReason") or "MARKET_GATE")
    return sorted(set(errors))


def build_four_ledgers(rows, portfolio):
    blocked, statuses, filled = Counter(), Counter(), []
    audit_rows = [r for r in rows if r.get("legacyMissingMeta") and r["strategy"] in ("board", "ignition")]
    for row in rows:
        why = reasons(row)
        if why:
            blocked.update(why)
            continue
        ce = row["contractEval"]
        statuses[ce["fillStatus"]] += 1
        if ce["fillStatus"] == "FILLED":
            filled.append(row)
    return dict(RawSignal=dict(count=len(rows), rejected=len(rows)-sum(statuses.values()),
                               rejectionReasons=dict(blocked), legacyAuditOnly=segment_stats(audit_rows)),
                EligiblePaper=dict(passed=sum(statuses.values()), fills=len(filled),
                                   closed=sum(bool(r["contractEval"]["closed"]) for r in filled),
                                   byStatus=dict(statuses), segments=segment_stats(filled)),
                PortfolioPaper={k: portfolio.get(k) for k in ("initialCapital", "finalEquity", "totalTrades",
                    "openPositionsCount", "totalReturnPct", "maxDrawdownPct", "skippedByCapOrCash", "skippedBySectorGuard")},
                BrokerActual={"authenticated": False, "fills": []})


def daily_book(rows, portfolio, bars, days):
    """Use separate signal and execution cohorts. Never assign tomorrow's fill to today."""
    day = days[-1]["date"] if days else max((x["signalDate"] for x in rows), default="")
    previous = days[-2]["date"] if len(days) > 1 else ""
    raw, passed, attempts, denied, rejections = [], [], [], [], Counter()
    for r in rows:
        ce, why = r["contractEval"], reasons(r)
        key = dict(id=r.get("id"), code=r["code"], strategy=r["strategy"], version=r.get("strategyVersion"))
        if r["signalDate"] == day:
            raw.append(dict(key, reasons=why))
            if not why:
                passed.append(key)
            rejections.update(why)
        due = day if r["strategy"] in ("tail", "board") else previous
        if ce.get("entryDate") != day and (r["signalDate"] != due or ce.get("entryDate")):
            continue
        target = denied if why else attempts
        target.append(dict(key, status=ce["fillStatus"], price=ce.get("entryPrice"),
                           slip=ce.get("slippageSide", .0012), reasons=why))
    orders = [o for d in portfolio["curve"] if d["date"] == day for o in d.get("orders", [])]
    marks = {}
    for code, seq in bars.items():
        last = ""
        for bar in seq:
            stamp = bar.get("date") or ""
            if not last < stamp <= day:
                continue
            try:
                close = float(bar.get("close"))
            except (TypeError, ValueError):
                continue
            if isfinite(close) and close > 0:
                last, marks[code] = stamp, close
    return dict(date=day, raw=raw, passed=passed, attempts=attempts, denied=denied, rejectionReasons=dict(rejections),
                statuses=dict(Counter(x["status"] for x in attempts)), orders=orders, marks=marks)


def _actual(logs, day):
    for x in logs:
        if not isinstance(x, dict) or x.get("date") != day or not x.get("code"):
            continue
        try:
            qty = float(x["qty"])
            sell = float(x.get("sell") or 0)
            price = sell if sell > 0 else float(x.get("buy") or 0)
            fee = None
            if not x.get("feeEstimated") and not isinstance(x.get("fee"), bool):
                try:
                    fee = float(x["fee"])
                except (ValueError, TypeError, KeyError, OverflowError):
                    pass
        except (ValueError, TypeError, KeyError):
            continue
        if not (qty.is_integer() and qty > 0 and isfinite(price) and price > 0):
            continue
        if fee is not None and (fee < 0 or not isfinite(fee)):
            fee = None
        side = "PAIR" if x.get("dir") in ("正T", "倒T") else "SELL" if sell > 0 else "BUY"
        symbol = re.fullmatch(r"(?:(sh|sz|bj))?([0-9]{6})(?:\.(sh|sz|bj))?", str(x["code"]).strip().lower())
        if not symbol or (symbol[1] and symbol[3] and symbol[1] != symbol[3]):
            continue
        yield dict(source=str(x.get("source") or "unknown"), code=symbol[2], side=side, qty=int(qty), price=price, fee=fee,
                   dir=x.get("dir"), buy=x.get("buy"), sell=x.get("sell"), date=day,
                   buyDate=x.get("buyDate", day), sellDate=x.get("sellDate", day))


def _compare(book, actual):
    # Compare VWAPs per symbol and side. Never reuse a partial fill for several paper orders.
    groups = defaultdict(lambda: defaultdict(list))
    for x in book["attempts"]:
        if x["status"] == "FILLED":
            groups[x["code"], "BUY"]["eligible"].append(x)
    for x in book["orders"]:
        groups[x["code"], "BUY" if x["side"] == "BUY" else "SELL"]["paper"].append(x)
    for x in actual:
        if x["side"] != "PAIR":
            groups[x["code"], x["side"]]["actual"].append(x)
    for (code, side), group in groups.items():
        paper, obs, signals = group["paper"], group["actual"], group["eligible"]
        refs = [x["price"] for x in signals]
        eq = refs[0] if len(refs) == 1 else None
        pq, aq = sum(p["shares"] for p in paper), sum(p["qty"] for p in obs)
        px = sum(p["amount"] for p in paper) / pq if pq else None
        ax = sum(p["price"] * p["qty"] for p in obs) / aq if aq else None
        af = round(sum(p["fee"] for p in obs), 2) if aq and all(p["fee"] is not None for p in obs) else None
        pf = round(sum(p["fee"] for p in paper), 2)
        ef = order("BUY", eq, aq, signals[0]["slip"])["fee"] if eq and aq and aq % 100 == 0 else None
        def impact(b):
            return round((ax/b - 1) * (100 if side == "BUY" else -100), 4) if b and ax else None
        yield dict(code=code, side=side, eligiblePrices=refs, portfolioPrice=px, actualPrice=ax,
                   actualQty=aq, portfolioQty=pq, actualFee=af, portfolioFee=pf, eligibleFeeAtActualQty=ef,
                   vsPaperFee=round(af-pf, 2) if af is not None and pq else None,
                   vsEligibleFee=round(af-ef, 2) if af is not None and ef is not None else None,
                   vsPaperSlipPct=impact(px), vsEligibleSlipPct=impact(eq))


def build_daily_paper_attribution(book, *, vault_logs=None):
    authenticated = vault_logs is not None
    actual = list(_actual(vault_logs or [], book["date"]))
    imported = sum(x["source"] == "broker_import" for x in actual)
    comparisons = list(_compare(book, actual)) if authenticated else []
    t = inventory_t(actual)
    marks = book["marks"]
    # Daily change in exposure vs doing nothing. Existing inventory cancels out.
    def marked(code, qty, cash):
        return qty * marks[code] + cash if code in marks else None
    def total(vals):
        vals = list(vals)
        return round(sum(vals), 2) if None not in vals else None
    refs = [x for x in book["attempts"] if x["status"] == "FILLED"]
    hypothetical = [x for x in book["denied"] if x["status"] == "FILLED"]
    selection = total(marked(x["code"], 100, -100*x["price"]) for x in refs + hypothetical)
    allowed = total(marked(x["code"], 100, -100*x["price"]) for x in refs)
    executable = total(marked(x["code"], 100, order("BUY", x["price"], 100, x["slip"])["cashDelta"]) for x in refs)
    paper = total(marked(o["code"], o["shares"] * (1 if o["side"] == "BUY" else -1), o["cashDelta"])
                  for o in book["orders"])
    paired = [o for o in actual if o["side"] == "PAIR"]
    broker = total(marked(o["code"], q, -q*o["price"]-o["fee"]) if o["fee"] is not None else None
                   for o in actual if o["side"] != "PAIR"
                   for q in [o["qty"] * (1 if o["side"] == "BUY" else -1)]) if authenticated else None
    if broker is not None:
        broker = round(broker + (t["tAlphaNet"] or 0), 2) if len(paired) == t["pairs"] else None
    def delta(a, b):
        return round(a-b, 2) if a is not None and b is not None else None
    return dict(date=book["date"], rawSignals=book["raw"], allowed=book["passed"],
                execution={k: book[k] for k in ("attempts", "denied", "statuses", "rejectionReasons", "orders")},
                BrokerActual=dict(authenticated=authenticated, fills=actual, inventory_T=t,
                                  brokerImportedCount=imported, manualCount=len(actual)-imported,
                                  brokerVerified=bool(actual) and imported == len(actual)),
                comparison=comparisons, attribution=dict(
                    basis="CNY trades marked to close vs unchanged inventory; raw would-fill buys 100 shares each",
                    selection=selection, gate=delta(allowed, selection), gateRejected=len(book["denied"]),
                    execution=delta(executable, allowed), sizingAndExits=delta(paper, executable),
                    portfolioNet=paper, manual=delta(broker, paper), brokerNet=broker))
