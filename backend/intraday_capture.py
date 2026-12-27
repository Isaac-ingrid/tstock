"""Offline capture: python -m backend.intraday_capture < snapshot.json
Times are Shanghai offset-aware end-of-observation stamps. No daily OHLC accepted.
"""
import json
import os
from contextlib import contextmanager
from .auction_execution import cents
import math
import re
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from threading import Lock
from .storage import resolve_data_dir
from .trade_calendar import is_trade_day, next_trade_day

TAIL = ("14:30", "14:40", "14:50")
EXIT = ("09:25", "09:30", "09:35", "10:00")
CN = timezone(timedelta(hours=8))
NUMERIC = {"price", "amount", "vwap", "bid1", "ask1", "netFlow30m"}
LIMITS = {"limitUpPrice", "limitDownPrice"}
FIELDS = NUMERIC | {"signalDate", "code", "point", "sourceAt", "flowStart", "flowEnd"}
_LOCK = Lock()


def _target(signal_date, code, point):
    if (not isinstance(signal_date, str) or not isinstance(code, str)
            or date.fromisoformat(signal_date).isoformat() != signal_date or not is_trade_day(signal_date)
            or not re.fullmatch("[0-9]{6}", code) or point not in TAIL + EXIT):
        raise ValueError("invalid session, symbol or point")
    day = signal_date if point in TAIL else next_trade_day(signal_date)
    return datetime.fromisoformat(day + "T" + point + ":00+08:00")


def _aware(value):
    if not isinstance(value, datetime) or value.utcoffset() is None:
        raise ValueError("timezone required")
    return value


def validate_snapshot(row, *, now=None):
    if not isinstance(row, dict) or set(row) - LIMITS != FIELDS:
        raise ValueError("unexpected or missing fields")
    cutoff = _target(row["signalDate"], row["code"], row["point"])
    stamps = ("sourceAt", "flowStart", "flowEnd")
    if not all(isinstance(row[k], str) for k in stamps):
        raise ValueError("invalid timestamp")
    times = [datetime.fromisoformat(row[k]) for k in stamps]
    if any(t.utcoffset() != timedelta(hours=8) for t in times):
        raise ValueError("Shanghai timestamps required")
    source, start, end = times
    if (source != cutoff or end != source or start != end-timedelta(minutes=30)
            or cutoff > _aware(now if now is not None else datetime.now(CN))):
        raise ValueError("stale, future or inconsistent snapshot")
    for k in NUMERIC | (LIMITS & row.keys()):
        n = row[k]
        if type(n) not in (float, int) or not math.isfinite(n):
            raise ValueError(k)
        if k != "netFlow30m" and (n < 0 or (n == 0 and k not in ("bid1", "ask1"))):
            raise ValueError(k)
    bid, ask = row["bid1"], row["ask1"]
    if 0 < bid <= ask:
        return dict(row, limitSide=None, spread=round(ask-bid, 4))
    for side, price, empty, key in (("UP", bid, ask, "limitUpPrice"), ("DOWN", ask, bid, "limitDownPrice")):
        if (price > 0 and empty == 0 and key in row
                and cents(row["price"]) == cents(price) == cents(row[key]) > 0):
            return dict(row, limitSide=side, spread=None)
    raise ValueError("invalid or unverified limit quote")


@contextmanager
def _stream_lock(path):
    with _LOCK, path.with_suffix(".lock").open("a+b") as handle:
        handle.seek(0)
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl
            fcntl.flock(handle, fcntl.LOCK_EX)
        try:
            yield
        finally:
            if os.name == "nt":
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(handle, fcntl.LOCK_UN)


def _file(day, code, data_dir):
    _target(day, code, TAIL[0])
    return Path(data_dir or resolve_data_dir()) / "intraday_paper" / day / (code + ".jsonl")


def read_snapshots(day, code, *, as_of, data_dir=None):
    _aware(as_of)
    path = _file(day, code, data_dir)
    if not path.exists():
        return []
    with _stream_lock(path):
        return _read_stream(path, day, code, as_of)


def _read_stream(path, day, code, as_of):
    if not path.exists():
        return []
    result = []
    with path.open(encoding="utf8") as source:
        for line in source:
            line = line.strip()
            if not line:
                continue
            row = json.loads(line)
            if row["code"] != code or row["signalDate"] != day:
                raise ValueError("wrong stream")
            if _target(day, code, row["point"]) <= as_of:
                result.append(validate_snapshot(row, now=as_of))
    return result


def capture(row, *, data_dir=None, now=None):
    now = now or datetime.now(CN)
    snapshot = validate_snapshot(row, now=now)
    day, code = row["signalDate"], row["code"]
    path = _file(day, code, data_dir)
    path.parent.mkdir(parents=True, exist_ok=True)
    with _stream_lock(path):
        existing = _read_stream(path, day, code, now)
        if any(x["point"] == row["point"] for x in existing):
            raise ValueError("point already frozen")
        with path.open("a", encoding="utf8") as dest:
            dest.write(json.dumps(row, allow_nan=False) + "\n")
            dest.flush()
            os.fsync(dest.fileno())
    return snapshot


if __name__ == "__main__":
    print(json.dumps(capture(json.load(sys.stdin))))
