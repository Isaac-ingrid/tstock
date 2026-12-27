"""Shanghai local times. Minute timestamps denote bar starts, never an auction print."""
import math
from datetime import datetime, timedelta
from decimal import Decimal, ROUND_HALF_UP

POST = "post_auction_confirm"
IDEAL = "legacy_open_ideal"
# Explicit scenario assumption, not a calibrated estimate. In addition to broker slippage.
CONFIRM_IMPACT = 0.0012


def cents(value):
    return float(Decimal(str(value)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


def auction_execution(day, prev, limit_pct, minutes, mode, delay, impact):
    if mode not in (POST, IDEAL) or not 0 <= delay <= 7200 or not math.isfinite(impact) or impact < 0:
        raise ValueError("invalid auction execution scenario")
    date, ideal = day["date"], day["open"]
    auction = date + "T09:25:00+08:00"
    start = datetime.fromisoformat(date + "T09:30:00+08:00") + timedelta(seconds=delay)
    meta = dict(executionMode=mode, auctionFinalAt=auction, decisionAt=auction,
                submittedAt=start.isoformat() if mode == POST else auction,
                idealOpenPrice=ideal, effectiveEntryPrice=None, implementationShortfallPct=None,
                fillAt=None, confirmationImpactPct=0.0)
    limit = cents(Decimal(str(prev)) * (1 + Decimal(str(limit_pct)) / 100))
    if not math.isfinite(ideal) or ideal <= 0:
        return meta, "UNFILLED_POST_AUCTION"
    if ideal >= limit:
        return meta, "BLOCKED_LIMIT_UP"
    price, at = ideal, auction
    if mode == POST:
        if minutes is not None:
            quotes = []
            for bar in minutes:
                stamp = str(bar.get("time") or bar.get("datetime") or bar.get("date") or "")
                if len(stamp) <= 8:
                    stamp = str(bar.get("date", ""))[:10] + "T" + stamp
                try:
                    when = datetime.fromisoformat(stamp)
                    when = when.astimezone(start.tzinfo) if when.tzinfo else when.replace(tzinfo=start.tzinfo)
                    px = float(bar.get("open") or 0)
                    volume = float((bar.get("vol", 1) if bar.get("volume") is None else bar["volume"]) or 0)
                except (ValueError, TypeError):
                    continue
                if (when.date() == start.date() and when >= start
                        and (when.hour, when.minute) <= (11, 30)
                        and 0 < volume < math.inf and 0 < px < limit):
                    quotes.append((when, px))
            if not quotes:
                return meta, "UNFILLED_POST_AUCTION"
            when, price = min(quotes, key=lambda q: q[0])
            at = when.isoformat()
        else:
            # Make the order using only the auction. The subsequent range is unknown.
            price = cents(ideal * (1 + impact))
            meta["confirmationImpactPct"] = round(impact * 100, 6)
            if price >= limit:
                return meta, "UNFILLED_POST_AUCTION"
            at = start.isoformat()
    meta.update(effectiveEntryPrice=price, fillAt=at,
                implementationShortfallPct=round((price / ideal - 1) * 100, 6))
    return meta, None
