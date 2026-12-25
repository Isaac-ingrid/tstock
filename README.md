# A股做T与量化风控工作台 (`tstock`)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/readme/zh-CN/hero-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="./assets/readme/zh-CN/hero-light.svg">
    <img src="./assets/readme/zh-CN/hero-light.svg" width="100%" alt="tstock A股做T与量化风控工作台四阶段架构图：T0盘后无前视选股、T+1三因子1R定仓、盘中分时与MA60执行防守、680日双轨复盘与滑点压测">
  </picture>
</p>

自托管的 A 股量化选股、盘中 T+0 执行、三因子以损定仓与 680 日无前视回放工作台。前端基于 Next.js 静态导出（`output: 'export'`），行情数据、210 日筹码峰、策略战绩双轨回溯与多用户隔离金库由独立 FastAPI 后端统一承载。

[快速开始](#快速开始) · [三因子风控架构](#三因子定仓与风控架构) · [680日无偏回放实证](#680-日无偏回放与滑点压测) · [本地回归测试](#本机回归测试与构建校验) · [部署与跑批](#进阶运维选股跑批与部署)

---

## 适用场景与明确边界

- **适合使用**：需要把「盘后选股 → 盘前 09:25 竞价过滤 → 1R 以损定仓 → 盘中做 T 与节前控仓 → 实盘台账复盘」固化为可审计纪律、且希望数据与金库完全留在自有机器的 A 股交易者。
- **非目标 · 不做自动实盘下单**：所有买卖建议与风控拦截均为人工复核与条件单辅助，不直连券商交易柜台。
- **非目标 · 不覆盖高频 Tick 撮合**：历史回放基于前复权日 K 保守撮合（同日止损优先、TP1 回落保本、单边滑点与税费显式扣除）；`tail` / `board` 日线代理赛道默认受实盘前向熔断约束。
- **已知样本边界**：680 日回放按申万二级行业从当前存续主板名录分层抽样（180 只），严格无前视但未纳入历史已退市标的。

---

## 快速开始

### 环境前置

- **Node.js** `20+`（前端构建与选股引擎）
- **Python** `3.12+` 与 [`uv`](https://docs.astral.sh/uv/)（FastAPI 量化与金库后端）

### 两步启动本机工作台

```bash
# 1. 安装前后端依赖
npm install
cd backend
uv venv --python 3.12
uv pip install -r requirements.txt
cd ..

# 2. 跨平台一键后台启动（后端 18765 + 前端 3000 + 定时调度器，支持 Windows / macOS）
npm run start:local
npm run status:local
```

> **Done when（启动验收标准）：** `npm run status:local` 显示后端（`18765`）、前端（`3000`）与调度器均在线，浏览器打开 `http://127.0.0.1:3000` 正常加载交易台且无红框接口报错。

常用启停与分终端调试命令：

```bash
npm run stop:local        # 停止本机全部托管进程（白名单校验，不误杀其他项目）
.\start.bat / .\stop.bat  # Windows 批处理快捷启停

# 分终端手动调试（macOS / Linux）
python3 -m uvicorn backend.app:app --host 127.0.0.1 --port 18765 --reload
cp -n .env.example .env.local && npm run dev
```

---

## 核心能力

<table width="100%">
  <tr>
    <td width="50%" valign="top">
      <strong>1. 三因子 1R 以损定仓与全入口门禁</strong><br>
      所有下单入口（快捷弹窗、展开卡片内联买单、卡片算手数、尾盘建仓）统一收敛至 <code>effectiveR = min(trustR, regimeR, auctionR)</code>，叠加单票上限、天时总仓（严格尊重 0% 红灯空仓）、A 股 100 股整手与 14:30 前尾盘弹药预留。
    </td>
    <td width="50%" valign="top">
      <strong>2. 680 日无偏 PIT 回放与双轨准入闸门</strong><br>
      严格按 <code>&lt;= t</code> 时点前复权日 K 与 <code>99.98%</code> 换手率覆盖率还原历史动态市值（稳健 <code>≥ 200 亿</code> Fail-Closed），用统一累计 + 平滑 <code>EWMA(25)</code> 双轨评估六大策略 <code>L0~L3</code> 实盘准入。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>3. 盘中 T+0 因果执行与 MA60 趋势防守</strong><br>
      分时历史买卖点纯因果锁定不重绘；均线反压阴跌期自动锁死假反抽买点；稳健底仓采用 <code>TP1 +4.8%</code> 推保本 + <code>MA60</code> 中长线趋势防守（替代机械 15 日时间止损），叠加上头熔断与长假前降仓预检。
    </td>
    <td width="50%" valign="top">
      <strong>4. 210 日筹码诊断与多用户隔离金库</strong><br>
      独立 FastAPI 后端提供多源行情代理、210 日筹码峰与形态诊断、公告排雷、券商交割单/持仓导入，以及 <code>localStorage</code> + 后端原子落盘双写用户金库（支持导出备份与复盘教练）。
    </td>
  </tr>
</table>

---

## 三因子定仓与风控架构

```mermaid
flowchart LR
  S0["T0 盘后选股与建档<br/>(六步法 / 尾盘 / 稳健 / 起爆)"] --> G1["因子 1 · trustR<br/>L0~L3 双轨 EWMA 可信度<br/>急性失血 >=10 笔锁 0R"]
  S0 --> G2["因子 2 · regimeR<br/>五态市场环境与 O'Neil 派发日<br/>广度缺失 Fail-Closed"]
  S0 --> G3["因子 3 · auctionR<br/>起爆 T+1 09:25 竞价红开<br/>0.0% ~ +2.5% 窗口"]
  G1 --> M["effectiveR = min(trustR, regimeR, auctionR)"]
  G2 --> M
  G3 --> M
  M --> SZ["1R 以损定仓 × 整手 × 总仓/单票/现金上限"]
  SZ --> EX["交易台执行与审计打标<br/>(QuickTModal / StockCard / TailSection)"]
  EX --> RV["L3 人机对账与 680d 双轨复盘<br/>(PerfPage)"]
```

- **Fail-Closed 门禁**：任一因子判定暂停（如实盘急性失血触发 `L0_FREEZE`、大盘 `BROAD_SELLOFF` 红灯、广度数据缺失或起爆 09:25 绿开/高开超 `+2.5%`），建议股数立即归 `0`；强行越权记录会强制弹出二次核验并写入 `against_trend` / `overcap` 违纪标签，进入 L3 人机对账。
- **实时情绪优先**：前端定仓仅在实时 `macroTiming` 缺失时才回退读取昨日静态 `data/latest.json`，防止昨日下行标签在次日反转行情中误锁全天仓位。

---

## 680 日无偏回放与滑点压测

以下数据来自本机 `2024-03-08 ~ 2026-12-24`（`680` 交易日、`180` 只申万二级分层样本、单边滑点 + 双边 `0.102%` 税费、同日止损优先、TP1 回落保本与 `late_exits_today` 日内因果上限）实测落盘结果：

| 组合与滑点压测档位 | 680 日净值收益 / 年化 | 最大回撤 | 年化夏普 / PF | 实盘底线检验 |
| --- | --- | --- | --- | --- |
| **Core-2（起爆 + 稳健）· 理想基线 (`0.12%`)** | `+28.55%` / `+9.35%` | `-8.29%` | `0.83` / `1.47` | `PASS` |
| **Core-2（起爆 + 稳健）· 手工底线 (`0.25%`)** | `+19.53%` / `+6.56%` | `-9.46%` | `0.55` / `1.33` | `PASS` (`Sharpe ≥ 0.50 & PF ≥ 1.15`) |
| **Core-2（起爆 + 稳健）· 严苛冲击 (`0.35%`)** | `+13.26%` / `+4.53%` | `-10.31%` | `0.34` / `1.22` | `FAIL` |
| **全 5 策略 (`optimizedShadow`, `0.12%`)** | `+19.17%` / `+6.44%` | `-11.20%` | `0.46` / `1.21` | `FAIL`（弱势赛道拖累） |

> [!NOTE]
> **当前实盘前向约束（截至 2026-12-25）：** 尽管 Core-2 在 680 日历史压测中通过 `0.25%` 手工滑点底线，但近期实盘前向样本外（`2026-10-29 ~ 2026-12-24`）中 `ignition`、`short`、`tail`、`board`、`bottom` 五条赛道均已触发统一因果熔断锁定 **`L0_FREEZE (0R)`**，仅 `steady` 处于 **`L3 (0.5R)`**。历史回测仅用于淘汰负期望规则与校准风控，不代表未来实盘收益。

---

## 本机回归测试与构建校验

修改日历、三因子定仓、契约撮合、影子组合或前端组件后，在根目录运行以下命令完成全量验证：

```bash
# 1. Python 后端全量单测（89 项：契约撮合、Trust Gate 单调性穷举格、210日筹码峰、日历、金库、API 鉴权）
npm run test:backend
# Windows 虚拟环境直接执行：
.\backend\.venv\Scripts\python.exe -m unittest discover -s backend/tests -p "test_*.py"

# 2. 前端核心引擎与双引擎单测（46 项：分时因果防重绘、A股费用、三因子决策穷举、组件弹性）
npm run test:unit

# 3. 交易日历与工作台双时区全链路回归（本地时区 + 美东时区各 266 项断言）
npm run test:calendar
TZ=America/New_York node timing_task/test_trade_calendar.js

# 4. 静态契约同步（data/ -> public/data/）与 Next.js 生产构建校验
npm run build
```

> **Done when（检验通过标准）：** 后端 `89/89 OK`、前端单测 `46/46 pass`、双时区日历两次各 `266 assertions` 通过，且 `npm run build` 以 `exit code 0` 导出全部静态页面。

---

## 核心目录与两条硬约定

| 路径 | 职责 |
| --- | --- |
| `app/` · `src/` | Next.js 静态入口与 React 交易台（`positionPlan.js` / `positionPolicy.js` / `positionSizing.js` / `tradingLifecycle.js` 及 `TradePage` / `IgnitionPage` / `TailPage` / `PerfPage`） |
| `backend/` | FastAPI 服务：行情代理、210 日筹码峰、五态宽度与缓存（`market_breadth.py`）、保守撮合（`contract_matcher.py`）、680 日回放（`historical_replay.py`）、影子组合与 Trust Gate（`shadow_portfolio.py`）、实盘账本（`strategy_ledger.py`） |
| `backend/tests/` · `scripts/` | 89 项 Python 单测、46 项 Node 前端单测及本机/服务器启停更新脚本 |
| `选股引擎/` | Node 盘后选股流水线（`macro_gate.js` / `plan.js` / `publish.js`）与历史台账归档（`ledger/`） |
| `data/` · `timing_task/` | 统一选股契约（`latest.json` / `latest.js`）、`2024–2027` 沪深北交易日历（`trade_calendar.json`）与交易时段定时调度器 |
| `docs/` · `deploy.sh` | 方法论口径文档、Nginx / Systemd 模板与双模态部署脚本 |

**两条工程硬约定：**

1. **选股产出与实盘金库严格解耦**：选股引擎只写 `data/`，个人实盘持仓与交割流水只走 `localStorage` 与后端用户金库（`/api/user_vault`）。任意一日跑批失败绝不污染实盘持仓与台账。
2. **界面动词直白统一**：坚持使用符合交易直觉的标准动词（「加入自选」「底仓建仓」「节前控仓」「0R 暂停」），不自造晦涩术语。

---

## 进阶运维：选股跑批与部署

<details>
<summary><strong>1. 本地盘后选股跑批与定时调度器</strong></summary>

收盘后（或交易日 `15:10` 自动调度触发，周末与法定节假日自动跳过）在 `选股引擎/` 下按顺序运行：

```bash
node engine.js      # 盘后重跑需加 --force，避免复用盘前 out/snapshot-<日期>.json 缓存
node returns.js
node report.js
node plan.js
node plan-report.js
node dashboard.js
node publish.js
```

每周收官交易日（遇节假日自动提前至节前最后交易日）追加 `node steady.js` 与 `node steady-report.js`，再执行一次 `node publish.js`；或直接执行 `node run_all.js` 串联完成。

定时调度器独立管理：

```bash
npm run timer:start
npm run timer:status
npm run timer:stop
```

</details>

<details>
<summary><strong>2. 服务器部署、线上更新与 Nginx / Systemd 模板同步</strong></summary>

线上采用 Next.js 静态站点配合 Nginx 托管，并将 `/stock-api/` 反向代理至本机 `127.0.0.1:8000` 的 FastAPI 服务（`tstock-api.service`）。

**方式一：服务器本机一键拉码与发布（推荐日常更新）**

自动备份线上实时跟踪池与策略账本、拉取 `origin/main`、按需更新依赖、重启 `tstock-api`、构建前端并执行 `8000` / Nginx 双链路健康自检：

```bash
npm run update:server                 # 或 bash deploy.sh --update
npm run update:server -- --data-only  # 仅同步 data/ 选股契约，免重新编译前端
npm run update:server -- --force-deps # 强制重装 npm 与 Python 依赖
```

**方式二：本地开发机 SSH 推送或指定模式发布**

```bash
bash deploy.sh              # 自动识别本机直同步或远程 SSH 推送并校验字节数与 tradeDate
bash deploy.sh --data-only  # 仅同步 data/latest.js 与 data/latest.json
bash deploy.sh --dry-run    # 仅预演待同步文件清单，不写入
bash deploy.sh --local      # 强制本机同步模式 (out/ -> dist/)
bash deploy.sh --remote     # 强制远程 SSH 推送模式
bash deploy.sh --soft       # 失败不返回非零退出码（定时任务容灾）
```

**首次装机或模板变更时同步 Systemd 与 Nginx 配置**（`npm run update:server` 不会自动覆写 `/etc/` 系统配置）：

```bash
# 1. Systemd 后端常驻服务（127.0.0.1:8000）
cp docs/tstock-api.service /etc/systemd/system/tstock-api.service
systemctl daemon-reload
systemctl enable --now tstock-api
systemctl status tstock-api

# 2. Nginx 站点模板（/stock-api/ 代理至 127.0.0.1:8000，/data/ 走 no-cache，/_next/static/ 走长缓存）
cp docs/deploy_nginx.conf /etc/nginx/sites-available/default
ln -sf /etc/nginx/sites-available/default /etc/nginx/sites-enabled/default
nginx -t && systemctl reload nginx
```

</details>

---

## 免责声明

本项目为个人量化研究与交易纪律复盘辅助工具，所有历史回溯、选股筛选与风控提示均不构成任何投资建议。
