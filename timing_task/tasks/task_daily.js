/**
 * timing_task/tasks/task_daily.js
 * 
 * 每日交易日 15:10 收盘全自动选股、收益回算、明日预案、历史跟踪与契约发布流水线
 * 运行时间：15:10
 * 
 * 执行流程：
 *   1. engine.js      —— 全市场扫描，严格六步法 + VWAP复核，产出候选与收盘快照
 *   2. returns.js     —— 回算历史选股 T+1..T+20 双轨收益并更新 ledger/returns.csv
 *   3. report.js      —— 生成候选网页报告
 *   4. plan.js        —— 计算挂单价位与止损止盈预案
 *   5. plan-report.js —— 挂单预案可视化报告
 *   6. dashboard.js   —— 生成选股工作台全景看板
 *   7. [周五额外]      —— steady.js + steady-report.js（稳健型底仓评选）
 *   8. tracker.js     —— 选股全量历史建档、排查利空、收益跟踪
 *   9. publish.js     —— 统一契约发布，更新 data/ 与 public/data/
 *  10. [可选] deploy  —— 若处于本地环境且配置了云服务器部署密钥，执行 bash deploy.sh --soft
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  PROJECT_ROOT,
  ENGINE_DIR,
  DATA_DIR,
  todayStr,
  getTradeDayStatus,
  nextTradeDay,
  isLastTradeDayOfWeek,
  log,
  runScript,
  cleanEnv,
} = require('./common');

async function main() {
  const force = process.argv.includes('--force');
  const dateArg = process.argv.find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a))
    || (process.argv.includes('--date') ? process.argv[process.argv.indexOf('--date') + 1] : null);
  const today = dateArg || todayStr();
  const tdStatus = getTradeDayStatus(today);
  const isWeekEndClose = isLastTradeDayOfWeek(today) || process.argv.includes('--force-steady');
  const dayArgs = dateArg ? [dateArg] : [];

  log(`════════════════════════════════════════════════════════════`);
  log(`🚀 [15:10 定时任务] 启动收盘选股、回算、预案与发布完整流水线 (${today})`);
  log(`════════════════════════════════════════════════════════════`);

  if (!dateArg && !tdStatus.isTradeDay && !force) {
    log(`⚠️ 今日为【${tdStatus.label}】（下一交易日 ${nextTradeDay(today)}），跳过收盘选股流水线（使用 --force 可强制运行）`);
    return;
  }

  const startPipelineTime = Date.now();

  try {
    // 1. 全市场扫描
    log(`[1/9] 全市场扫描与收盘定盘 (engine.js ${dayArgs.join(' ')})...`);
    runScript('engine.js', dayArgs);

    // 2. 台账双轨收益回算
    log(`[2/9] 回算历史选股 T+1~T+20 收益台账 (returns.js)...`);
    runScript('returns.js');

    // 3. 今日候选报告（可选静态页，异常不阻断契约发布）
    try {
      log(`[3/9] 生成当日候选报告页面 (report.js)...`);
      runScript('report.js', dayArgs);
    } catch (repErr) {
      log(`⚠️ 生成当日候选报告失败（不影响契约发布）: ${repErr.message}`, 'WARN');
    }

    // 4. 明日做T挂单计划
    log(`[4/9] 计算明日做T网格价位与多重风控闸门 (plan.js)...`);
    runScript('plan.js', dayArgs);

    // 5. 挂单计划可视化（可选静态页，异常不阻断契约发布）
    try {
      log(`[5/9] 生成明日做T挂单计划报告 (plan-report.js)...`);
      runScript('plan-report.js');
    } catch (planRepErr) {
      log(`⚠️ 生成挂单计划报告失败（不影响契约发布）: ${planRepErr.message}`, 'WARN');
    }

    // 6. 稳健型底仓（每周最后一个交易日例行更新——兼容周五节假日提前至周四/周三收官，或缺失 steady.json 时兜底）
    const steadyJsonPath = path.join(ENGINE_DIR, 'out', 'steady.json');
    const needSteadyInit = !fs.existsSync(steadyJsonPath);
    if (isWeekEndClose || needSteadyInit) {
      log(`[6/9] ${isWeekEndClose ? '今日为本周收官交易日例行重选' : '检测到本地缺少 steady.json 自动触发初始化兜底'}，更新稳健底仓候选 (steady.js)...`);
      runScript('steady.js');
      try {
        runScript('steady-report.js');
      } catch (stRepErr) {
        log(`⚠️ 生成稳健底仓报告页失败（不影响契约发布）: ${stRepErr.message}`, 'WARN');
      }
    } else {
      log(`[6/9] 非本周收官交易日，复用最新稳健底仓 (${steadyJsonPath})，跳过稳健重选。`);
    }

    // 7. 选股工作台看板（放于 steady.js 之后，确保 steady.json 已就绪；缺失历史回测文件时不阻断发布）
    try {
      log(`[7/9] 更新全景看板 (dashboard.js)...`);
      runScript('dashboard.js');
    } catch (dashErr) {
      log(`⚠️ 更新全景看板页面失败（不影响契约发布）: ${dashErr.message}`, 'WARN');
    }

    // 8. 选股历史建档与收益跟踪
    log(`[8/9] 历史建档、利空排查与收益增厚计算 (tracker.js)...`);
    runScript('tracker.js');

    // 9. 统一契约发布
    log(`[9/9] 发布统一数据契约至 data/ 与 public/data/ (publish.js)...`);
    runScript('publish.js');

    // 9b. 同步通知策略战绩账本建档（优先环境变量，其次探测线上 8000 / 本地 18765）
    {
      const candidates = process.env.STOCK_API_BASE
        ? [process.env.STOCK_API_BASE.replace(/\/$/, '')]
        : ['http://127.0.0.1:8000', 'http://127.0.0.1:18765'];
      const cronToken = (process.env.TSTOCK_INTERNAL_CRON_TOKEN || '').trim();
      const reqHeaders = cronToken ? { 'X-Internal-Cron-Token': cronToken } : {};
      let synced = false;
      let lastErr = '';
      for (const apiBase of candidates) {
        try {
          const snapRes = await fetch(`${apiBase}/api/stock/strategy_snapshot`, {
            method: 'POST',
            headers: reqHeaders,
            signal: AbortSignal.timeout(30000),
          });
          if (snapRes.ok) {
            const sj = await snapRes.json();
            log(`✓ 策略收益账本建档已同步 [${apiBase}] (共 ${sj.totalSignals || 0} 条，本日新增引擎 ${sj.engineAdded || 0} / 打板 ${sj.boardAdded || 0})`);
            synced = true;
            break;
          }
          lastErr = `${apiBase} HTTP ${snapRes.status}`;
        } catch (err) {
          lastErr = `${apiBase} ${err?.message || err}`;
        }
      }
      if (!synced) {
        log(`⚠️ 策略战绩后端回调失败 (${lastErr || '未响应'})，请核对 STOCK_API_BASE 与 TSTOCK_INTERNAL_CRON_TOKEN。`);
      }
    }

    // 10. 可选的云端同步部署（若在本地运行并需向远程服务器部署）
    const deployScript = path.join(PROJECT_ROOT, 'deploy.sh');
    const shouldDeploy = process.env.DEPLOY_AFTER_DAILY === '1' || process.argv.includes('--deploy');
    if (shouldDeploy && fs.existsSync(deployScript)) {
      log(`[部署] 检测到部署开关，执行 deploy.sh 同步至线上服务器...`);
      try {
        const dep = spawnSync('bash', ['deploy.sh', '--soft'], {
          cwd: PROJECT_ROOT,
          env: cleanEnv(),
          windowsHide: true,
          stdio: 'inherit',
          encoding: 'utf8'
        });
        if (dep.status === 0) {
          log(`✓ 线上站点同步成功！`);
        } else {
          log(`⚠️ 线上同步返回非0状态，请检查服务器网络或凭据。`, 'WARN');
        }
      } catch (depErr) {
        log(`⚠️ 执行 deploy.sh 异常: ${depErr.message}`, 'WARN');
      }
    }

    // 读取契约文件以生成报告
    const latestFile = path.join(DATA_DIR, 'latest.json');
    let latest = null;
    if (fs.existsSync(latestFile)) {
      try {
        latest = JSON.parse(fs.readFileSync(latestFile, 'utf8'));
      } catch (_) {}
    }

    const totalSec = ((Date.now() - startPipelineTime) / 1000).toFixed(1);

    log(`────────────────────────────────────────────────────────────`);
    log(`🎉 收盘任务全部完成！总耗时: ${totalSec} 秒`);
    if (latest) {
      log(`  · 交易日: ${latest.tradeDate}`);
      log(`  · 大盘环境闸门: ${latest.market?.status || latest.sources?.plan || '已更新'} ｜ 短线候选: ${(latest.candidates || []).length} 只 ｜ 稳健底仓: ${(latest.steady || []).length} 只`);
      if (latest.counts) {
        log(`  · 评级统计: 可做 ${latest.counts.canDo || 0} 只 ｜ 小做 ${latest.counts.smallDo || 0} 只 ｜ 观察 ${latest.counts.watch || 0} 只`);
      }
      if (latest.ledger) {
        log(`  · 台账累计: ${latest.ledger.days || 0} 个交易日 / ${latest.ledger.records || 0} 条收益期记录`);
      }
    }
    log(`────────────────────────────────────────────────────────────`);

    log(`✅ [15:10 收盘选股流水线] 执行完毕！`);
  } catch (err) {
    log(`❌ [15:10 收盘选股流水线] 运行失败: ${err.message}`, 'ERROR');
    process.exit(1);
  }
}

main();
