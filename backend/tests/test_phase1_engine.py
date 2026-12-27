"""Run the real JS entry points with isolated, deterministic market inputs."""
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from backend import strategy_ledger as ledger
from backend.contract_versioning import eligible


class EngineRegression(unittest.TestCase):
    def test_engine_contracts(self):
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)
            engine = base / "engine"
            out = engine / "out"
            out.mkdir(parents=True)
            (engine / "ledger").mkdir()
            (base / "scripts").mkdir()
            day = "2026-11-20"
            pick = dict(code="sh600001", name="A", score=70, volRatio=2, verdict="可做")
            (engine / "ledger" / f"picks-{day}.json").write_text(json.dumps(dict(picks=[pick])))
            (engine / "steady-pool.json").write_text(json.dumps([dict(pick, code=f"sh60000{i}") for i in range(1, 5)]))
            (engine / "vwap.js").write_text("""
                exports.fetchDailyKline = async code => Array.from({length: code.endsWith('1') ? 79 : 80},
                    () => ({date: '2026-11-20', open:10, close:10, low:9.7, high:code.endsWith('2') ? NaN : 10.3,
                            amount:code.endsWith('3') ? -1 : 2e8}));
            """)
            (engine / "macro_gate.js").write_text("""
                global.fetch = async () => { throw Error('offline'); };
                exports.evaluateLiveMacroGate = async () => ({level:'OK',
                    distributionDays:{sh:{riskLevel:'NORMAL'},zz:{riskLevel:'SEVERE'}}});
                exports.evaluateRotationStrictGate = opts => {
                    require('assert').strictEqual(opts.worstDdRisk, 'SEVERE');
                    return {fiveState:'BROAD_RALLY'};
                };
                exports.resolveMainThemeSectors = () => new Set();
                exports.computeStockMacroMetrics = () => ({});
                exports.evaluateShortCandidateRotation = () => ({qualified:false});
            """)
            (engine / "backtest.js").touch()
            (base / "scripts" / "tencent_market_snapshot.cjs").write_text("""
                exports.fetchTencentUniverseSnapshot = async () => ({totalMarket:200,
                    rows:Array(200).fill({code:'sh600001', name:'A', price:10, chgPct:0})});
            """)
            for module in ("plan.js", "steady.js", "tail.js"):
                shutil.copyfile(Path(__file__).resolve().parents[2] / "选股引擎" / module, engine / module)
                result = subprocess.run(["node", module, day], cwd=engine, capture_output=True, timeout=15,
                                        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                self.assertEqual(result.returncode, 0, result.stderr.decode("utf8", "replace"))
            plan = json.loads((out / f"plan-{day}.json").read_text(encoding="utf8"))["rows"][0]
            self.assertTrue(plan["executablePlan"] and plan["rotationStrictPass"])
            steady = json.loads((out / "steady.json").read_text(encoding="utf8"))["rows"]
            self.assertEqual(len(steady), 4)
            for row, reason in zip(steady, ("HISTORY", "OHLC", "AMOUNT20", "MV")):
                self.assertFalse(row["passedHardGate"])
                self.assertIn(reason, row["eligibilityReasons"])
                self.assertIsNone(row["mv"])
            signals = {}
            with patch.object(ledger, "ENGINE_OUT_DIR", str(out)):
                ledger._ingest_node_engine_outputs_sync(signals, day)
            self.assertTrue(eligible(signals[f"short:{day}:600001"]))
            self.assertEqual(sum(s["strategy"] == "steady" and not eligible(s) for s in signals.values()), 4)
