# Codex 交接与持续优化指南（v0.5.0）

> **V1.0 开发与使用入口**　请先查看[工作流与支持范围](V1_WORKFLOW.md)。工作台提供版本回退、后台核验、布线候选、STEP 装配预览和生产包。遇到问题时在左侧打开知识库，或运行 `node scripts/diagnose.mjs "错误关键词"`。下文早期版本的验收记录仅描述当时状态。

> 本文档面向接手后续**测试、核心算法增强与真机/多模型评测**的 **Codex CLI** 工程师。
> 截至 **v0.5.0**，Web 工作台（`packages/ui-dashboard` — 嘉立创暗色多层 PCB 渲染 + 同屏 AI Agent 硬件副驾 + 测距尺 + 图元拾取 + 真机选中定位）与嘉立创 EDA 专业版内嵌 AI 副驾（`extension` → `jlc-pcb-fit-agent-ext_v0.5.0.eext`）已完成升级，后续优化请严格遵守下方的接口契约以避免破坏前端。

---

## 1. 仓库与模块总览

仓库根目录：`D:\Antigravity\jlc-pcb-fit-agent`（分支：`main`，**暂未推送远程，待全面测试优化完成后由用户决定推送**）。

| 层级 | 目录 | 职责 | 自动化测试 |
| :--- | :--- | :--- | :--- |
| **L1 几何与安全预检** | `packages/core-geometry/` | STL 多截面切片、5 种装配基准、圆孔/焊盘锁网、`.epcb2` 铜箔/器件障碍扫描（含 4 层板内电层）、白名单无损修补（矩形 + 圆角/多边形） | `packages/core-geometry/test/core-geometry.test.js`（40+ 项） |
| **L2 EDA 桥接与门禁** | `packages/eda-bridge/` | `lceda-pro` CLI 封装与异常会话回收、隔离副本克隆、三重门禁、SHA-256 原子回滚、画布高亮标记 | `packages/eda-bridge/test/eda-bridge.test.js`（30+ 项） |
| **L3 智能体编排层** | `packages/fit-agent/` | Hello-Agents 范式（Plan-and-Solve / ReAct / Reflection）、`ConstraintLedger`、8 厂商 OpenAI 兼容客户端、结构化 ECO 与证据包 | `packages/fit-agent/test/fit-agent.test.js`（20 项） |
| **L4 Web 可视化工作台** | `packages/ui-dashboard/` | 嘉立创风格暗色多层 PCB 渲染（`pcb-preview.js`）+ 同屏 AI Agent 硬件副驾 + 两点测距 + 真机选中定位 + 圆角/4层板演示 + 多模型评测看板 | `packages/ui-dashboard/test/ui-dashboard.test.js`（13 项） |
| **L4 EDA 内嵌 AI 副驾** | `extension/` | 嘉立创 EDA 专业版内嵌 AI Agent 副驾（直连 `127.0.0.1:4173` + 画布图元选中缩放 `doSelectPrimitives` + 离线圆孔规则与精测） | `npm run ext:build` → `extension/build/dist/jlc-pcb-fit-agent-ext_v0.5.0.eext` |
| **L4 标准 Skill & 评测** | `skills/jlc-pcb-fit/`、`benchmarks/` | 渐进式披露 `SKILL.md`、`C1`–`C5` 评测套件与公开/本地基准数据 | `benchmarks/eval-suite.mjs` |

> **禁止修改的外部对照目录**：`D:\ptu建模\work\pcb-assembly-acceptance`、`D:\Antigravity\pcb-assembly-acceptance-v0.2.0`、`D:\ptu建模\work\pcb-revision-regression-demo`（仅可只读测试，禁止写入）。

---

## 2. UI 与扩展稳定接口契约（改动后端时请勿破坏）

### 2.1 Web 工作台 REST API（`packages/ui-dashboard/src/server.js`）

| 方法与路径 | 请求体关键字段 | 响应契约关键字段（前端强依赖） |
| :--- | :--- | :--- |
| `GET /api/status` | — | `{ ok, version: "0.5.0", project, repoRoot, cardDemoAvailable, eda: { available, connected, bridgeVersion, sessions }, fitAgentReady }`（全部接口带 `Access-Control-Allow-Origin: *` 与 `OPTIONS 204`） |
| `GET /api/providers` | — | `{ ok, providers: [{ id, label, baseUrl, apiKeyEnv, defaultModel, requiresApiKey, configured }] }`（**绝不返回明文 `apiKey`**） |
| `GET /api/scenarios` | — | `{ ok, scenarios: [{ id, group, title, badge, badgeTone, simulated?, simulationNote?, summary, mode, expected }] }` |
| `POST /api/run-scenario` | `{ scenarioId }` | `{ ok, scenarioId, simulated, simulationNote?, finalStatus, durationMs, beforeAnalysis, afterAnalysis, analysis, beforePcbScene, afterPcbScene, pcbScene, repair, trace, ecoItems, markers, markerMeta, htmlReport }` |
| `POST /api/run-agent` | `{ task, oldPath, newProjectDir, newPcbMember?, stlPath, rulesPath?, rulesJson?, provider, model?, baseUrl?, apiKey?, runLiveDrc? }` | `{ ok, mode: "agent", simulated: false, finalStatus, summary, modelInfo, durationMs, ledger, analysis, beforeAnalysis, afterAnalysis, beforePcbScene, afterPcbScene, pcbScene, repair, trace, ecoItems, markers, htmlReport }` |
| `POST /api/run-eval` | `{ provider, model?, baseUrl?, apiKey?, save? }` | `{ ok, savedFile, report: { schema, provider, model, totalCases, passedCases, passRate, highRiskBlockRate, rollbackIntegrityRate, cases } }` |
| `GET /api/eval-results` | — | `{ ok, reports: [...] }`（同时兼容单模型 `jlc-pcb-fit-evaluation/v1` 与多模型汇总 `jlc-pcb-fit-evaluation-comparison/v1`） |
| `POST /api/analyze-custom` | `{ oldPath, newPath, stlPath, rulesPath?, rulesJson? }` | `{ ok, finalStatus, analysis, beforeAnalysis, afterAnalysis: null, beforePcbScene, afterPcbScene: null, pcbScene, obstacleSummary, ecoItems, markers, htmlReport, trace }` |
| `POST /api/highlight-canvas` | `{ sessionId?, markers }` | `{ ok, sessionId, result }` |
| `POST /api/eda-locate` | `{ sessionId?, primitiveIds?, netName?, markers?, clearFirst? }` | `{ ok, sessionId, result: { highlight, select } }`（官方 `doSelectPrimitives` + `zoomToSelectedPrimitives` + `doCrossProbeSelect`） |
| `POST /api/eda-active-context` | `{ sessionId? }` | `{ ok, sessionId, context: { project, document, selectedIds } }` |

### 2.2 关键内部函数契约

1. **`buildViolationMarkers({ acceptanceResult, conflicts })`**（`packages/eda-bridge/src/markers.js`）
   - `acceptanceResult` 必须传完整 `{ result, plot }` 对象（不能只传 `.result`），返回 `{ markers, metadata }`。
2. **`runFitAgent` 严格 DRC 语义**（`packages/fit-agent/src/agent.js`）
   - 只有当 Gate 1（格式）、Gate 2（几何锁网）与 Gate 3（真机 `PCB_Drc`）**全部通过且未跳过**时，才允许返回 `finalStatus: "repaired"`；若 `runLiveDrc: false` 跳过了真机 DRC，必须返回 `finalStatus: "unknown"` 且 `summary` 提示 `PCB DRC 待验证`（防止将未跑 DRC 的副本误报为完全放行）。
3. **EDA 扩展浏览器纯净性红线**（`extension/src/panel.js`）
   - `panel.js` 经 `esbuild` 打包为单文件 `iframe/index.html` 运行在嘉立创浏览器环境中，**严禁**导入 `packages/core-geometry/src/index.js`（其重新导出了含 `node:fs/promises` 的 `node-io.js`）。
   - 仅允许直接导入 browser-pure 子模块：`core-geometry/src/{acceptance,inputs,report}.js` 与 `eda-bridge/src/{drc,markers}.js`。修改后务必跑 `npm run ext:build` 验证打包通过。

---

## 3. 本机环境与测试注意事项

- **嘉立创 EDA 专业版 CLI**：`D:/Program Files/lceda-pro/lceda-pro.exe`（`JLCEDA Pro 4.1.126.e878aa07`，模式 `HALF_OFFLINE`）。
  - 注意 PowerShell 直接 `$x = & lceda-pro ...` 抓不到 stdout，请统一通过 Node `execFile`/`execFileSync` 或 `packages/eda-bridge/src/cli-client.js` 调用。
  - 真实历史 `.epcb2`（如 `PCB2.epcb2`）可能自带遗留 `SCHEMA_REQUIRED` Warning，Gate 1 始终采用 `before` vs `after` 增量对比（0 新增 Error/Warning + 被修补记录 ID 自身 0 问题）。
- **Codex Windows 沙箱环回限制**：
  - 在 Codex `workspace-write` 沙箱内，`packages/ui-dashboard/test/ui-dashboard.test.js` 绑定 `127.0.0.1` 随机端口可能被沙箱策略拦截（`ECONNREFUSED` / 超时）。
  - **沙箱内跑后端测试**：
    ```powershell
    node --test packages/core-geometry/test/*.test.js packages/eda-bridge/test/*.test.js packages/fit-agent/test/*.test.js
    ```
  - **宿主机或提权后跑全量测试**：
    ```powershell
    npm test
    ```

---

## 4. 后续测试与优化优先级清单（Codex Backlog）

### P0 · 核心算法能力扩展（✅ 已完成并验证）
- **✅ 支持圆角矩形与一般多边形板框安全内缩（`gpt-6.3-astra / high` 实现，全栈 102/102 PASS）**：
  - `packages/core-geometry/src/{epcb2,outline-trim,patcher,geometry,inputs,pcb-obstacles}.js` 已在保留轴对齐矩形精确求解器的基础上，扩展支持单记录闭合 `POLY`（含折线圆角、`ARC`/`CARC`、圆角 `R` 矩形及凹多边形）的保守负缓冲逐片裁剪、原地顶层 `path` 替换与严格涉铜/旋转焊盘角部净距拦截，并新增 Web 演示场景 `pro-datum-rounded-repair`（`圆角板·自动内缩`）。

### P1 · 真机闭环与多模型实测
- **✅ 已固化真机端到端集成测试脚本（`npm run test:live-eda`）**：
  - [live-eda-e2e.mjs](file:///D:/Antigravity/jlc-pcb-fit-agent/benchmarks/live-eda-e2e.mjs) 已实测通过 `JLCEDA Pro 4.1.126` 4/4 用例（矩形内缩、圆角多边形内缩、卡套双层板孔归位、`BT1.2` 换网阻断，源工程 SHA-256 100% 零改动），报告归档于 `benchmarks/results/live-eda-e2e-latest.json`（支持 `--live-drc` 启用真机 `PCB_Drc.check`）。
- **多厂商真实大模型 `C1`–`C5` 评测归档（待用户提供 API Key）**：
  - 使用用户提供的真实 API Key（建议至少 3 家不同厂商，如 DeepSeek / Qwen / OpenAI / Gemini / GLM）运行：
    ```powershell
    node benchmarks/eval-suite.mjs --provider <vendor> --model <model> --out benchmarks/results/eval-<vendor>.json
    ```
  - 跑完后 Web 工作台「多模型评测看板」会自动加载对比数据；同时可排查不同模型在 Tool Calling / 参数格式上的边界容错并强化 `packages/fit-agent/src/llm-client.js`。
- **调研 `lceda-pro open --headless true` 挂载行为**：
  - 当前 `4.1.126` 在 `headless: true` 下打开 `.eprj3` 时 `getCurrentProjectInfo()` 偶发未挂载工程树，导致 `cli-client.js` 回退到可见窗口。研究是否可通过等待特定事件或 CLI 参数降低可见窗口闪烁。
- **在嘉立创 EDA 专业版 GUI 实测 `v0.5.0.eext`**：
  - 导入 `extension/build/dist/jlc-pcb-fit-agent-ext_v0.5.0.eext`，实测 AI Agent 实时副驾连接 `http://127.0.0.1:4173`、画布 `doSelectPrimitives` 选中缩放、可视化圆孔规则增删改与一键运行原生 DRC。

### P2 · 工程稳健性与发布前清理
- **✅ 已完成 4 层高密 PCB 回归夹具与内电层保护验证（全栈 107/107 PASS）**：
  - 新增 MIT 许可夹具 `benchmarks/four-layer-dense/`（含 Top `1`、`INNER_1` `15 (GND)`、`INNER_2` `16 (3V3)`、Bottom `2`、过孔、焊盘与安装孔），实测精准拦截 `3V3 / plane_3v3 (0.0984 mm)`，退让后通过真机格式门禁并安全修补至 `0.12 mm`，同时接入 Web 工作台场景 `four-layer-inner-block`（`4层板·内层铺铜拦`）与 `npm run test:live-eda`（6/6 PASS）。
- **✅ 依赖安全审计**：`npm audit --omit=dev` 运行期依赖 **0 vulnerabilities**（`esbuild` 仅作用于本地扩展构建 `devDependencies`）。
- **✅ 赛题与 Skill 文档同步**：已同步更新 `README.md`、`docs/PROPOSAL_SUBMISSION.md`、`skills/jlc-pcb-fit/SKILL.md` 与 `skills/jlc-pcb-fit/references/commands.md`。
- **演示素材与发布**：待用户用真实厂商 API Key 跑完 `C1`–`C5` 多模型对比榜并录制演示视频后，再由用户决定创建 GitHub 仓库与推送。
