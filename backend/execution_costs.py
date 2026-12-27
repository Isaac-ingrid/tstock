"""Cash-settled board lots. Prices are reference prices, slippage is charged once per fill."""
import math
from .auction_execution import cents


def order_fee(amount, sell=False):
    if amount <= 0:
        return 0.0
    return cents(max(5.0, amount * .00025) + amount * .00001 + (amount * .0005 if sell else 0))


def tp1_shares(shares, tp1_weight=0.5):
    if shares < 0 or shares % 100:
        raise ValueError("not a board lot")
    return shares if tp1_weight >= 1 else int((shares * tp1_weight) // 100) * 100


def risk_distance(cand, bars):
    """Same trailing 14 true ranges as estimateAtr14Pct, excluding the entry session."""
    price = cand["entryPrice"]
    stop = cand.get("stopPrice")
    raw = (price - stop) / price * 100 if stop and 0 < stop < price else cand.get("riskPct") or 0
    window = [b for b in bars if b["date"] < cand["entryDate"]][-15:]
    ranges = []
    if len(window) >= 6:
        for prev, bar in zip(window, window[1:]):
            pc = prev.get("close") or bar.get("open")
            hi, lo = bar.get("high"), bar.get("low")
            if pc and hi and lo:
                ranges.append(max(hi - lo, abs(hi - pc), abs(lo - pc)) / pc * 100)
    atr = sum(ranges) / len(ranges) if ranges else 0
    return max(2 if cand["strategy"] == "tail" else 3, raw, atr / 2)


def order(side, price, qty, slip):
    if qty <= 0 or qty % 100 or price <= 0:
        raise ValueError("invalid order")
    sell = side != "BUY"
    amount = cents(qty * price * (1 - slip if sell else 1 + slip))
    fee = order_fee(amount, sell)
    return dict(side=side, shares=qty, price=price, amount=amount, fee=fee,
                cashDelta=cents((amount if sell else -amount) - fee))


def affordable(shares, price, cash, slip):
    if (not all(type(x) in (int, float) and math.isfinite(x) for x in (shares, price, cash, slip))
            or shares <= 0 or shares % 100 or price <= 0 or cash <= 0 or not 0 <= slip < 1):
        return 0
    qty = min(shares, math.floor(cash / price / 100) * 100)
    while qty > 0 and -order("BUY", price, qty, slip)["cashDelta"] > cash:
        qty -= 100
    return qty


def settle(pos, day, orders):
    """Catch up missed calendar dates. Credit TP1 after morning allocations, exactly once."""
    delta = 0
    selling = bool(pos.get("exitDate") and pos["exitDate"] <= day)
    if pos.get("tp1Date") and pos["tp1Date"] <= day and not pos.get("tp1Processed"):
        pos["tp1Processed"] = True
        weight = pos.get("tp1Weight")
        qty = tp1_shares(pos["shares"], .5 if weight is None else weight)
        if qty:
            leg = order("TP1", pos["tp1FillPrice"], qty, pos["slip"])
            orders.append(dict(code=pos["code"], signalId=pos.get("signalId"), strategy=pos.get("strategy"), **leg))
            delta += leg["cashDelta"]
            pos["remainingShares"] -= qty
            pos["tp1Proceeds"] = delta
    if selling:
        proceeds = pos.get("tp1Proceeds", 0)
        if pos["remainingShares"]:
            leg = order("EXIT", pos["finalFillPrice"], pos["remainingShares"], pos["slip"])
            orders.append(dict(code=pos["code"], signalId=pos.get("signalId"), strategy=pos.get("strategy"), **leg))
            delta += leg["cashDelta"]
            proceeds = cents(proceeds + leg["cashDelta"])
        pnl = cents(proceeds - pos["debit"])
        pos.update(netPnl=pnl, finalProceeds=proceeds, remainingShares=0,
                   accountR=round(pnl / pos["oneR"], 2), netReturnPct=round(pnl / pos["debit"] * 100, 2))
    return cents(delta)


def visible_positions(positions):
    return [dict(code=p["code"], strategy=p["strategy"], shares=p["remainingShares"],
                 entryPrice=p["entryPrice"], close=p["lastClosePx"],
                 tp1Processed=p.get("tp1Processed", False), tp1Proceeds=p.get("tp1Proceeds", 0))
            for p in positions]
