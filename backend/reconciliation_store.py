"""One reviewed broker account per installation, one evidence record per trading day."""
import json
import math
import sys
from datetime import date
from pathlib import Path

from .paper_ledger import _compare
from .storage import atomic_write_json, file_lock, resolve_data_dir
from .trade_calendar import cn_today_iso, is_trade_day

FILE = "paper_broker_reconciliation.json"
REQUIRED = 10


def _finite(value):
    return type(value) in (int, float) and abs(value) <= sys.float_info.max and math.isfinite(value)


def _valid_fill(fill, day):
    if (fill.get("source") != "broker_import" or fill.get("date") != day or not _finite(fill.get("fee")) or fill["fee"] < 0
            or not _finite(fill.get("qty")) or fill["qty"] <= 0):
        return False
    if fill.get("side") == "PAIR":
        return (fill.get("dir") in ("正T", "倒T")
                and all(_finite(fill.get(k)) and fill[k] > 0 for k in ("buy", "sell")))
    return fill.get("side") in ("BUY", "SELL") and _finite(fill.get("price")) and fill["price"] > 0


def reasons(report, account, as_of):
    day = report["date"]
    problems = []
    if not account or report.get("accountId") != account or report.get("reviewed") is not True:
        problems.append("账户或复核标记不符")
    if not day or date.fromisoformat(day).isoformat() != day or not is_trade_day(day) or day > as_of:
        problems.append("无有效交易日")
    broker = report["BrokerActual"]
    fills = broker["fills"]
    if broker["authenticated"] is not True or not fills or any(f.get("source") != "broker_import" for f in fills):
        problems.append("须有券商导入成交且不能混入手工流水")
    if not all(_valid_fill(f, day) for f in fills):
        problems.append("成交日期、数量、价格或费用缺失或无效")
    attr = report["attribution"]
    parts = [attr[k] for k in ("selection", "gate", "execution", "sizingAndExits", "manual")]
    if (not all(_finite(v) for v in parts + [attr["brokerNet"]])
            or abs(sum(parts) - attr["brokerNet"]) > .01):
        problems.append("五问归因与券商净额不平")
    actual = report["comparison"]
    if (any(o.get("date", day) != day for o in report["execution"]["orders"])
            or not actual or list(_compare(report["execution"], fills)) != actual
            or not all(all(_finite(x.get(k)) and x[k] > 0 for k in ("actualQty", "portfolioQty", "actualPrice"))
                       and all(_finite(x.get(k)) for k in ("actualFee", "vsPaperSlipPct", "vsPaperFee"))
                       for x in actual)):
        problems.append("纸面订单与实盘成交未完整匹配")
    return problems


def _read(path, account=None):
    if not path.exists():
        return dict(accountId=account, reports=[])
    return json.loads(path.read_text(encoding="utf8"))


def _count(data, as_of):
    return len({r["date"] for r in data["reports"] if not reasons(r, data["accountId"], as_of)})


def _reconciled_days(root, as_of, account=None):
    data = _read(root / FILE)
    if account is not None and account != data.get("accountId"):
        return 0, None
    return _count(data, as_of), data.get("totalAssets")


def reconciliation(account, payload, *, total_assets=None):
    """Preview is read-only. Only an explicitly reviewed POST supplies assets."""
    path = Path(resolve_data_dir()) / FILE
    today = cn_today_iso()
    report = dict(payload, accountId=account, reviewed=True)

    def evaluate():
        problems = reasons(report, account, today)
        if report["date"] != today:
            problems.append("尚无今日收盘账本")
        data = _read(path, account)
        rows = data["reports"]
        if data["accountId"] != account or any(r.get("accountId") != account for r in rows):
            problems.append("归档已绑定其他账户或存在混账")
            count = 0
        else:
            count = _count(data, today)
        if total_assets is not None and not problems:
            if not _finite(total_assets) or total_assets <= 0:
                raise ValueError("invalid totalAssets")
            data.update(totalAssets=total_assets, reports=[r for r in rows if r["date"] != today] + [report])
            count = _count(data, today)
            atomic_write_json(path, data)
        # A qualified preview alone is not a review. Changed fills require a fresh confirmation.
        today_reconciled = not problems and report in data["reports"]
        return dict(ok=True, qualified=not problems, reasons=problems, reconciledDays=count,
                    requiredDays=REQUIRED, todayReconciled=today_reconciled)

    if total_assets is None:
        return evaluate()
    path.parent.mkdir(parents=True, exist_ok=True)
    with file_lock(path):
        return evaluate()
