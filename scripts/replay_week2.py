"""Offline Core-2 reproduction. Only --publish replaces the historical ledger."""
import argparse
import asyncio
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from backend.historical_replay import run_historical_replay, scan_historical_signals_pit
from backend.market_breadth import build_stratified_sample_universe, load_cached_symbol_bars, load_saved_market_breadth
from backend.shadow_portfolio import CORE_POSITIVE_STRATEGIES, simulate_shadow_portfolio
from backend.storage import atomic_write_json


def prefix_check(data, payload):
    universe = build_stratified_sample_universe(180)
    prices = {m["tcode"]: load_cached_symbol_bars(m["tcode"], data) for m in universe}
    breadth = load_saved_market_breadth(data)

    def replay(n):
        days = breadth["days"][:n]
        bars = {tc: [b for b in seq if b["date"] <= days[-1]["date"]] for tc, seq in prices.items()}
        records = scan_historical_signals_pit(universe, bars, {"days": days}, eval_days=n)
        return simulate_shadow_portfolio(records, {"days": days}, audit=True,
                                         include_strategies=CORE_POSITIVE_STRATEGIES,
                                         bars_by_code={tc[2:]: seq for tc, seq in bars.items()})

    short, full = replay(660), replay(680)
    if short["curve"] != full["curve"][:660]:
        raise ValueError("prefix mismatch")
    if full["finalEquity"] != payload["optimizationComparison"]["core2Shadow"]["finalEquity"]:
        raise ValueError("non-reproducible equity")
    print("Core-2 exact prefix: 660/660 through", short["endDate"], "equity", full["finalEquity"])


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--baseline", type=Path, help="pre-migration ledger for waterfall attribution")
    cli.add_argument("--publish", action="store_true")
    args = cli.parse_args()
    data = ROOT / "data"
    target = data / "historical_replay_ledger.json"
    if args.publish and (not args.baseline or args.baseline.resolve() == target.resolve()):
        cli.error("--publish requires an independent archived --baseline")
    legacy = json.loads(args.baseline.read_text(encoding="utf-8")) if args.baseline else None
    result = asyncio.run(run_historical_replay(data_dir=str(data), cache_only=True,
                                               legacy_baseline=legacy, persist=False))
    prefix_check(data, result)
    if args.publish:
        atomic_write_json(target, result, indent=None, separators=(",", ":"))
    for name in ("core2Waterfall", "capitalScaleTest", "executionComparison"):
        print(name, json.dumps(result.get(name), ensure_ascii=False))
