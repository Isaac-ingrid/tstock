import json
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


class CaptureTask(unittest.TestCase):
    def test_windows_limits_and_calendar(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            signal = "2026-06-05"
            code = "600001"
            (root / "latest.json").write_text(json.dumps(dict(tradeDate=signal, candidates=[dict(code=code)])))
            target = root / "intraday_paper" / signal
            stream = target / (code + ".jsonl")

            def run(day, point, time, down=False):
                quote = dict(code=code, price=10, amount=50000, vwap=10, bid1=0 if down else 10,
                             ask1=10 if down else 0, limitDownPrice=10 if down else 8,
                             limitUpPrice=12 if down else 10, netFlow30m=-100)
                return subprocess.run(["node", "timing_task/tasks/task_intraday_capture.js",
                    "--data-dir", folder, "--now", day+"T"+time+"+08:00", "--point", point,
                    "--quote-fixture", json.dumps([quote])], cwd=ROOT, capture_output=True, encoding="utf8")

            for time in ["14:29:59", "14:33:01"]:
                self.assertNotEqual(run(signal, "14:30", time).returncode, 0)
                self.assertFalse(stream.exists())
            self.assertEqual(len((target / "_missed.jsonl").read_text("utf8").splitlines()), 2)
            for result, side in [(run(signal, "14:30", "14:30:22"), "UP"),
                                 (run("2026-06-08", "09:25", "09:28:00", True), "DOWN")]:
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(json.loads(result.stdout)["limitSide"], side)
            self.assertEqual([json.loads(x)["point"] for x in stream.read_text().splitlines()], ["14:30", "09:25"])

    def test_live_parser_rejects_shifted_quotes(self):
        with tempfile.TemporaryDirectory() as folder:
            subprocess.run(["node", "-e", """
              delete process.env.TSTOCK_INTRADAY_QUOTE_URL;
              const assert = require("node:assert/strict");
              const {liveQuote} = require("./timing_task/tasks/task_intraday_capture.js");
              const f = Array(52).fill(0);
              Object.assign(f, {2:"600001",3:10,9:9.99,19:10,30:"20260605144000",37:8,47:11,48:9,51:10});
              const data = {code:"600001",klines:["2026-06-05 14:10,100", "2026-06-05 14:40,75"]};
              global.fetch = async url => ({ok:true,text:async()=>f.join("~"),json:async()=>({data})});
              const read = (point="14:40", clock) =>
                liveQuote("600001", Date.parse("2026-06-05T"+point+":00+08:00"), clock);
              (async () => {
                const cutoff = Date.parse("2026-06-05T14:40:00+08:00");
                f[30] = "20260605144002";
                assert.deepEqual(await read("14:40", cutoff), {price:10,amount:80000,vwap:10,bid1:9.99,ask1:10,
                  limitUpPrice:11,limitDownPrice:9,netFlow30m:-25});
                for (const time of ["20260605143930", "20260605144301", "20260604144000", "bad"]) {
                  f[30] = time;
                  await assert.rejects(() => read());
                }
                f[30] = "20260605144006";
                await assert.rejects(() => read("14:40", cutoff));
                f[30] = "20260605143945";
                data.klines = ["2026-06-05 14:09,40", "2026-06-05 14:39,20"];
                assert.equal((await read()).netFlow30m, -20);
                f[30] = "20260605144300";
                data.klines = ["2026-06-05 14:10,40", "2026-06-05 14:40,0"];
                assert.equal((await read()).netFlow30m, -40);
                data.klines = ["2026-06-05 14:08,40", "2026-06-05 14:40,20"];
                await assert.rejects(() => read());
                data.klines = ["2026-06-05 14:10,40", "2026-06-05 14:38,20", "2026-06-05 15:00,80"];
                await assert.rejects(() => read());

                f[30] = "20260605092502";
                f[51] = 0;
                data.klines = [];
                const auction = await read("09:25");
                assert.equal(auction.netFlow30m, 0);
                assert.equal(auction.vwap, 10);
                f[3] = 0;
                await assert.rejects(() => read("09:25"));
                f[3] = 10;
                f[30] = "20260605093000";
                f[36] = 100;
                await assert.rejects(() => read("09:30"));
                f[30] = "20260605100002";
                data.klines = ["2026-06-05 09:31,5", "2026-06-05 10:00,35"];
                const ten = await read("10:00");
                assert.equal(ten.netFlow30m, 35);
                assert.equal(ten.vwap, 8);
                f[36] = 0;
                await assert.rejects(() => read("10:00"));
              })().catch(err => {console.error(err);process.exitCode=1;});
            """], cwd=ROOT, check=True)

    def test_no_backoff(self):
        with tempfile.TemporaryDirectory() as folder:
            subprocess.run(["node", "-e", """
              const assert = require("node:assert/strict");
              const fs = require("node:fs");
              const path = require("node:path");
              const { promisify } = require("node:util");
              const exec = promisify(require("node:child_process").execFile);
              const common = require("./timing_task/tasks/common.js");
              const today = "2026-06-05";
              const dir = process.argv[1];
              Object.assign(common, {
                LOGS_DIR: dir, log: () => {}, todayStr: () => today,
                runScriptAsync: (script, args) => exec(process.execPath, [script, ...args,
                  "--data-dir", dir, "--now", today+"T09:35:00+08:00"], {windowsHide:true}),
              });
              const {SCHEDULE, captureDue, shouldProbeExchange, executeTask} = require("./timing_task/scheduler.js");
              for (const time of ["09:25", "09:26", "09:30"]) assert.equal(shouldProbeExchange(time, "", today), false);
              assert.ok(shouldProbeExchange("09:31", "", today));
              assert.equal(shouldProbeExchange("09:31", today, today), false);
              const tasks = SCHEDULE.filter(t => t.noBackoffRetry);
              assert.equal(tasks.length, 7);
              for (const task of tasks) assert.ok(captureDue(task, {}, today, task.time));
              (async () => {
                const task = tasks.find(t => t.id === "capture_0925");
                assert.equal(await executeTask(task), false);
                const state = JSON.parse(fs.readFileSync(path.join(dir, "scheduler_state.json"), "utf8"));
                assert.equal(state.lastRun[task.id], today);
                assert.equal(state.lastStatus[task.id], "failed");
                assert.equal(Object.hasOwn(state.nextRetryAt, task.id), false);
                for (const time of ["09:35","09:50","15:30"]) assert.equal(captureDue(task,state,today,time), false);
              })().catch(err => {console.error(err);process.exitCode=1;});
            """, folder], cwd=ROOT, check=True)
            self.assertEqual(len(list(Path(folder).rglob("_missed.jsonl"))), 1)
