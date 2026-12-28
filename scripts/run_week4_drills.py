"""Run isolated failure drills and print the JSON decision on stdout, table on stderr."""
import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from backend.storage import resolve_data_dir
from backend.readiness_audit import digest, evaluate_live_readiness, verdict


def main():
    parser = argparse.ArgumentParser(description="限额实盘准入评审")
    parser.add_argument("--require-engineering-pass", action="store_true")
    parser.add_argument("--require-pilot-ready", action="store_true")
    args = parser.parse_args()
    data = Path(resolve_data_dir())
    ledger = data / "strategy_ledger.json"
    before = digest(ledger) if ledger.exists() else None
    runs = {}
    for label, cmd in (
        ("python", [sys.executable, "-m", "unittest", "backend.tests.test_week4_drills"]),
        ("node", ["node", "--test", "scripts/test-week4-drills.mjs"]),
    ):
        try:
            result = subprocess.run(cmd, cwd=ROOT, capture_output=True, timeout=120,
                                    env={**os.environ, "PYTHONUTF8": "1"})
            runs[label] = result.returncode == 0
            if not runs[label]:
                print((result.stdout + result.stderr).decode("utf8", "replace"), file=sys.stderr)
        except (OSError, subprocess.TimeoutExpired) as exc:
            runs[label] = False
            print(exc, file=sys.stderr)
    report = evaluate_live_readiness(data)
    after = digest(ledger) if ledger.exists() else None
    engineering, forward = report["engineeringGate"], report["forwardSampleGate"]
    engineering.update(drills=runs, sha256Before=before, sha256After=after)
    engineering["checks"].update(drills=all(runs.values()), unchanged=bool(before and before == after))
    engineering["passed"] = engineering["passed"] and all(engineering["checks"].values())
    report["overallVerdict"] = verdict(engineering["passed"], forward["passed"])
    if report["overallVerdict"] != "READY_FOR_LIMITED_PILOT":
        report["authorizedCandidates"] = []
    print(json.dumps(report, ensure_ascii=False, allow_nan=False))
    print("策略                   新闭环  日数  标的  遗留  否决  等级  建议R/今日R", file=sys.stderr)
    for name, s in forward.get("strategies", {}).items():
        print(f"{name:25} {s['liveVersionedClosedCount']:3} {s['liveSignalDays']:5} "
              f"{s['liveSymbols']:5} {s['legacyClosedCount']:5} {str(s['legacyVeto']):5} "
              f"{s['trustTier']:5} {s['recR']}/{s['todayRecR']}", file=sys.stderr)
    print(f"工程 {engineering['passed']}  前向 {forward['passed']}  "
          f"已核对 {forward.get('paperVsBrokerReconciledDays', '未知')} 日  {report['overallVerdict']}",
          file=sys.stderr)
    return int(not engineering["passed"] or
               (args.require_pilot_ready and report["overallVerdict"] != "READY_FOR_LIMITED_PILOT"))


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    sys.exit(main())
