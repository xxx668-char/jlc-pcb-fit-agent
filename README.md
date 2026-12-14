# JLC-PCB-Fit-Agent

**v1.5**　[原理图与 PCB 联合审查、供电估算、模型复核和 3D](docs/JOINT_REVIEW.md) · [客户端安装与原生联动验收](docs/V1_5_NATIVE_ACCEPTANCE.md) · [联合审查验证记录](docs/V1_5_VERIFICATION.md)

选择 **电赛审板 → 联合审查** 可读取同工程原理图或外部网表。默认仅本地检查。普通对话支持流式服务、停止与同板只读追问。桌面版和扩展共用审板组件。

> **V1.5.0 外部使用者与开发者入口**　初次使用请直接查看[**完整使用手册**](docs/USER_GUIDE.md)（含 Windows 一键启动、DeepSeek / 中转站配置、查找错误、查看更改过程与常见问题排查）。完整设计边界与技术规范见[工作流与支持范围](docs/V1_WORKFLOW.md)。遇到报错可在界面左侧打开**知识库**，或运行 `node scripts/diagnose.mjs "错误关键词"`。下文早期版本的验收记录仅描述当时状态。

> 面向开源硬件改版与复刻的**嘉立创 EDA 板壳装配验收与安全闭环修复智能体**
>
> 参赛话题：`#嘉立创EDA AI生态热身赛` · 赛道：**AI Agent 赛道**

---

## 电赛审板体验

在桌面或网页工作台点 **电赛审板 → 体验四层样板**。无需模型 Key。点击芯片与电容的位号可以同时定位焊盘，检查晶振、接口保护和电源走线后可导出离线报告。电源线加粗逐网预检，确认后只写副本，强制运行原生 DRC。[检查范围与模型对照](docs/LAYOUT_REVIEW.md) · [本轮实测记录](docs/LAYOUT_VERIFICATION.md)

![在四层样板同时定位 U1.6 和 C2.1，核对中心距和同网关系](docs/layout-screen.png)

## 给使用者的 3 步快速开始

1. **前置准备**：安装 **Node.js `>= 22.18`**（<https://nodejs.org/>）；如需要真机 DRC 与画布同步定位，再安装 **嘉立创 EDA 专业版 `>= 4.1.70`**（可选，无客户端也可完整离线使用工作台）。
2. **启动工作台或独立桌面 App**：
   - **独立桌面 App（Electron Windows 桌面版）**：直接双击 [`start-desktop.bat`](start-desktop.bat) 或运行打包后的 `dist-desktop/JLC-PCB-Fit-Agent-win32-x64-v1.5.0/JLC-PCB-Fit-Agent.exe`（开发运行：`npm run desktop:start`；重新打包绿色便携版：`npm run desktop:pack`）。桌面版原生集成 Windows 文件/工程目录选择器与「另存为」导出对话框，直接只读读取本机路径且不改动源工程。
   - **Windows Web 一键启动**：直接双击项目根目录的 [`start.bat`](start.bat)（首次运行自动安装依赖并打开浏览器；端口占用可运行 `start.bat 4175`）。
   - **命令行通用**：
     ```powershell
     npm ci
     npm run studio:start
     # 打开 http://127.0.0.1:4173 （占用时换端口：npm run studio:start -- --port 4175）
     ```
3. **开始使用**：
   - **零配置体验**：直接将 `.PcbDoc` / `.epcb2` / `.epro2` / `.zip` / `.stl` 拖入工作台，或在「打开本地工程」中选文件并点击 **「✨ 自动生成规则」**，无需手写路径或规则 JSON，免 API Key 即可查看错误原因、操作步骤与改前改后对比；
   - **嘉立创快捷键与一键导出**：适配 `T/B/1/2`、`Shift+S`、`Alt+2/3/4/5`、`Alt+W/V/P/R/K`、`K`/`Home`、`G`、`H`、`Ctrl+F` 等嘉立创 EDA 专业版操作习惯，工具栏支持一键「加载真实 3D」与高清 2D/3D PNG 截图；
   - **接入大模型**：右上角点「模型设置」，填入接口地址、密钥和模型后点「测试连接」并保存（密钥仅存本机浏览器）；
   - **插件联动**（可选）：在嘉立创「高级 → 扩展管理器」导入 [`extension/build/dist/jlc-pcb-fit-agent-ext_v1.5.0.eext`](extension/build/dist/jlc-pcb-fit-agent-ext_v1.5.0.eext)。

👉 更多详细图文操作（含 AI 报错解读、操作进度回放、7 色 3D 实物展示、STEP 对齐、布线与生产包导出），请阅读 [**docs/USER_GUIDE.md**](docs/USER_GUIDE.md)。

---

## 直接打开画板（功能导览）

安装 Node.js 22.18 以上版本，在项目目录执行 `npm ci`。运行 `npm run ui:start` 或 `npm run studio:start` 后打开 [AI 改板助手](http://127.0.0.1:4173)。默认使用内置免配演示，单独打开 PCB 不调用付费模型。

端口占用时可用 `npm run studio:start -- --port 4175`，在扩展连接设置中填入相同地址。启动摘要和 `/api/status` 显示版本、扩展构建校验和本地模型状态。没有本机模型时仍可用内置演示，或自行配置 DeepSeek 和 OpenAI 兼容服务。

需要本机 Qwen 时，在 Windows x64 首次执行 `npm run model:setup`，随后在单独终端运行 `npm run model:local`。确认 4184 已就绪后刷新工作台并在「模型设置」选择「本机 Qwen」。Web 服务不启动或关闭模型进程。

执行 `npm run ext:build` 后运行 `node scripts/diagnose.mjs`，核对扩展包、同名 `.eext.json` 清单及 SHA-256。保存工作后在嘉立创「高级 → 扩展管理器」核对实际安装版本，按需手动导入当前包并检查启用状态。旧包与客户端配置保留。

1. 在「对象导航」里选网络，按 **T / B / 1 / 2** 切层，按 **Shift + S** 单层查看，按 **M** 使用两点测距尺，按 **?** 查看鼠标操作、测距和布线快捷键；支持 **「问题凸显 / 正常亮度 / 高亮全层」** 三档嘉立创冷静铜色切换，问题图元自动高对比提示。
2. 对话流支持 **「查找问题」** 与报错诊断，AI 会在回复卡片内分条列清错误类型、涉及图层/网络/坐标、原因及修复建议；执行 **「安全修复」** 等编辑指令时实时展示分步执行进度、改前→改后数值对比，并提供 **「🔀 对比改前/改后」「✨ 高亮更改差异」「▶ 回放更改过程」** 一键对照。
3. 选择「联动」并排查看二维画板和三维外壳。「剖面」可以拖动剖切位置。在「打开本地工程」选「四层 MCU 示例」，点击「检查板壳尺寸」。切换到「3D 装配」，支持 7 种嘉立创阻焊配色与立体 FR4/铜皮/器件建模，在「导入 STEP · 对齐」中选择本地器件库、双孔旋转对齐或嘉立创整板 OBJ。实际限高仍需复核。
4. 在「打开本地工程」选择「布线与移件示例」，按 Shift 选中左侧两个 GND 焊盘，点击「AI 布线」并发送。核对走线路径后点击「确认写入副本并检查 DRC」。从输出卡片下载压缩包，解压后在嘉立创打开副本，在嘉立创的「高级 → AI 改板助手 → 打开 AI 改板助手面板」中选择 R1，发送「将 R1 移至 (3, 0.3) mm」，再次确认。连续修改要以刚生成的副本为输入。手绘草图和明确指定「仅预览」的建议不会写入工程。
5. 打开带外壳和规则的样例，用「试调板边」或输入「右边内缩 0.25 mm」。板边内缩和无网络的非金属化安装孔移动需要装配输入。核对检查状态后可下载 ZIP 或在嘉立创后台验证副本，验证完成自动关闭。跳过真机 DRC 时仍待验证。

[V1.4 快速操作与端到端验收](benchmarks/results/v1.4-acceptance.md) · [V1.3 复杂电路与真实 3D 验收](benchmarks/results/v1.3-acceptance.md) · [插件与 AI 布线、移件验收](benchmarks/results/electrical-report.md) · [画板联动和三维装配验收](benchmarks/results/studio-report.md) · [原始 DRC 记录](benchmarks/results/live-eda-e2e-latest.json)

## 项目简介

在 OSHWHub 开源硬件社区复刻或迭代升级 PCB（换接口、增减模块、调整板框尺寸）时，最常见的返工坑是：**原理图与常规 DRC 全绿，打样贴片回来却装不进既有 3D 打印/开模外壳、定位孔偏了零点几毫米，或者改版误把关键焊盘换了网**。

**`JLC-PCB-Fit-Agent`** 吸收 [Datawhale Hello-Agents](https://github.com/datawhalechina/hello-agents) 的核心架构思想（**脆弱操作确定性工具化锁死 + Plan-ReAct-Reflect 复合范式 + 结构化约束账本 + 三级渐进式披露 Agent Skill + 多模型统一评测**），深度接入 **嘉立创 EDA 专业版 CLI（`lceda-pro` 4.1.126）** 与 **`.eprj3` / `.epcb2` 工程源文件**，打造「**零几何幻觉测量 → 隔离副本安全自动修复 → 三重门禁原子回滚 → 高风险涉铜精准拦截输出 ECO**」的完整硬件改版闭环。

---

## 系统四层架构

```mermaid
flowchart TD
    User["开发者 / AI 宿主 (Antigravity · Codex · Claude Code · Trae)"] --> Skill["L4 · 标准渐进式披露 Skill (skills/jlc-pcb-fit/SKILL.md)"]
    User --> WebUI["L4 · 嘉立创风格多层 PCB 与 AI 协同工作台 (packages/ui-dashboard · v1.5.0)"]
    User --> Ext["L4 · 嘉立创 EDA 专业版内嵌 AI 副驾 (extension · v1.5.0 .eext)"]

    Skill --> Agent["L3 · Fit-Agent 编排层 (packages/fit-agent)<br/>Plan-and-Solve · ReAct · Reflection · Constraint Ledger · 多厂商 LLM 客户端"]
    WebUI --> Bridge
    WebUI --> Core

    Agent --> Core["L1 · 确定性几何与安全预检内核 (packages/core-geometry)<br/>STL 多截面切片 · 5 种装配基准 · 圆孔/焊盘锁网 · 铜箔/器件障碍扫描 · 白名单 .epcb2 修补"]
    Agent --> Bridge["L2 · 嘉立创 EDA 桥接与三重门禁层 (packages/eda-bridge)<br/>隔离副本克隆 · Gate 1 format validate · Gate 2 几何/锁网 · Gate 3 PCB_Drc · 原子回滚 · 画布无损高亮"]
    Bridge --> JLC["嘉立创 EDA 专业版 CLI (lceda-pro 4.1.126)"]
```

### 安全边界设计（绝不盲改铜箔与走线）
- **电气修改**支持顶层或底层同网焊盘的直连、A* 绕障、最多双过孔桥接、同层差分几何等长和受限的贴片器件带线移动。只改副本，必须通过净距预检、格式检查、原生 DRC 和原生图元回读。每条修改建议只能确认一次，十分钟后失效。工程、图页或绑定选区发生变化时，请重新生成建议。没有外壳输入时不判定装配通过。
- **自动修复范围**包括非金属化圆孔归位、轴对齐矩形板框内缩，以及固定基准下单条闭合 `POLY` 圆角或多边形板框内缩。修补仅发生在工程副本，必须满足铜距和板边净距。
- **圆角与多边形**支持折线、内嵌 `ARC` / `CARC` 和带圆角半径的 `R`，修补后输出闭合折线。请选择 `baseline_center`、`datum_points` 或 `raw_origin`。基准随板框漂移、裁剪结果分裂、含孔洞或退化时转人工 ECO。
- **三重确定性门禁（任一失败自动原子回滚并核验 SHA-256 与修改前字节完全一致）**：
  1. **Gate 1（格式门禁）**：`lceda-pro format validate` 基线对比，要求 **0 新增 Error/Warning** 且被修补记录自身 0 问题；
  2. **Gate 2（几何与锁网门禁）**：重新执行多截面几何余量、孔位偏移与专业版全板/指定引脚焊盘锁网复核；
  3. **Gate 3（原生 DRC 门禁）**：通过 `lceda-pro` 会话调用 `eda.pcb_Drc.check` 递归比对叶子违例树，要求 **0 新增 DRC 违例**。
- **高风险冲突拦截**：涉铜走线（如 `VCC`、`SIG_EDGE`）、未知铜图元、器件干涉、不支持的板框或锁定引脚换网，一律 **Fail-Closed 拒绝自动修改**，输出精准图元 ID、图层、网络名、坐标与人工 ECO 清单，并支持在嘉立创 PCB 画布无损打红色高亮标记定位。

---

## 环境安装与快速启动

### 1. 前置依赖
- **Node.js** `>= 22.18`
- **嘉立创 EDA 专业版客户端** `>= 4.1.70`（已实测 `JLCEDA Pro 4.1.126.e878aa07`；无客户端时仍可离线运行全部确定性几何测试与离线评测）

### 2. 安装依赖与运行全部测试
```powershell
npm install
npm test
```

### 3. 三种使用入口
- **入口 A · 嘉立创风格多层 PCB + AI Agent 同屏协同工作台（红/蓝铜层走线、焊盘、丝印、两点测距、真机图元选中与多模型评测）**：
  ```powershell
  npm run ui:start
  # 浏览器打开 http://127.0.0.1:4173
  ```
- **入口 B · 独立智能体 / CLI / 标准 Agent Skill**：
  - 安装 Skill：将 `skills/jlc-pcb-fit/` 复制到你的 Agent 技能目录（如 `~/.agents/skills/jlc-pcb-fit` 或 `~/.claude/skills/jlc-pcb-fit`）。
  - 命令行驱动：`npm run fit:cli` / `npm run eda:cli` / `npm run agent:cli`。
- **入口 C · 嘉立创 EDA 专业版扩展**（请先启动本地画板服务）
  ```powershell
  npm run ext:build
  # 在嘉立创 EDA 专业版：高级 → 扩展管理器 → 导入 extension/build/dist/jlc-pcb-fit-agent-ext_v1.5.0.eext
  # 菜单进入 AI 改板助手 → 打开 AI 改板助手面板
  ```

---

## 目标验收表（对照立项标准）

| 编号 | 验收维度 | 场景类型 | 核验状态 | 实测结果摘要 | 权重 |
| :---: | :--- | :--- | :---: | :--- | :---: |
| **T1** | 开源工程 `EXI-CCW` 常规放行与旧壳/孔位拦截 | 正常 + 边界 | ✅ 已验证 | 常规壳最小余量 `0.33157 mm` 通过；旧壳 `0.03157 mm < 0.10 mm` 拦截；孔位偏移 `0.493078 mm` 拦截 | 15% |
| **T2** | 固定装配基准、原点平移映射与多截面薄障碍 | 正常 + 边界 | ✅ 已验证 | `pro-datum` 检出右侧越界 `0.40 mm²`；双基准点映射消除 `(12, -7)` 原点平移漏检；`Z=0.5 mm` 检出 `1.00 mm²` 凸台干涉 | 15% |
| **T3** | 低风险机械偏差自动修复与三重门禁闭环 | 自动修复 | ✅ 已验证 | `RevB` 内缩通过真机 `lceda-pro format validate`（`0 Error`）并由 `fail` 转为 `pass`；真实 2 层板偏移孔归位通过真机 `PCB_Drc` 零劣化门禁 | 25% |
| **T4** | 高风险涉铜冲突、锁网变更与门禁退化回滚 | 异常拦截 + 回滚 | ✅ 已验证 | `VCC` / `SIG_EDGE` / 未知铜图元全部预检拦截零改动；Gate 1/2/3 任一失败原子回滚且恢复后 SHA-256 与改前完全一致 | 20% |
| **T5** | 标准渐进式 Skill、嘉立创风格协同 UI 与内嵌 AI 副驾联动 | 生态体验 | ✅ 已验证 | `skills/jlc-pcb-fit/SKILL.md`、v0.5 嘉立创风格多层 PCB + AI 同屏工作台与 `.eext` v0.5.0 内嵌副驾（支持 `doSelectPrimitives` 真机选中缩放）均就绪 | 10% |
| **T6** | 多厂商大模型统一评测套件与复现看板 | 多模型兼容 | ✅ 框架就绪 | `benchmarks/eval-suite.mjs` 统一评测 `C1`–`C5`（5/5 基准通过），支持 OpenAI / DeepSeek / Qwen / GLM / Gemini / OpenRouter / Ollama | 15% |

---

## 可直接运行的复现测试案例（4 组）

### 测试案例 1：一键运行全栈自动化测试（含正常放行、安全修补、涉铜拦截与回滚）
```powershell
npm test
```
四个模块的自动化测试应以退出码 `0` 结束。可再执行以下浏览器巡检和嘉立创真机测试。

```powershell
npm run test:fast-ops
npm run test:ui
npm run test:studio
npm run test:complex
node --test --test-name-pattern=loopback benchmarks/live-llm-compat.mjs
node scripts/diagnose.mjs
npm run test:live-eda -- --out tmp/live-format.json
npm run test:live-eda -- --live-drc
npm run test:live-agent
npm run test:live-studio
# 首次使用本机模型前运行 npm run model:setup
npm run test:live-qwen
npm run test:live-electrical
npm run ext:build
```

- `test:ui` 自动打包扩展，在独立浏览器环境中检查只读打开、模型和草稿持久化、图层、告警排版、ZIP 下载与停止生成。使用本机 Chrome，也可设置 `UI_BROWSER_CHANNEL=msedge` 或 `UI_BROWSER_PATH` 指向 Chromium 可执行文件。截图位于 `tmp/ui-e2e/`。
- `test:live-eda` 默认运行真机格式校验和确定性几何、焊盘网络检查。加上 `--live-drc` 会打开临时工程并调用原生 PCB_Drc。默认报告位于 `benchmarks/results/live-eda-e2e-latest.json`。每项的 `drcSnapshots` 记录原生布尔值和违规数量，`gates.drc.passed` 表示未新增违规或发生退化。脚本核对源工程 SHA-256 并清理临时副本。可用 `PCB_CARD_DEMO` 指定卡套灯板夹具目录，目录不存在时会跳过两个本地用例。
- `test:live-agent` 通过本地模拟中转站发送缩边和移孔工具调用，实际执行嘉立创检查、下载 ZIP、后台打开修复图页、选中并回读图元。真机脚本应依次运行。
- `test:studio` 用 Chrome 检查图层、草图、3D 装配、剖切和扩展面板事件。`test:live-studio` 把画板操作接到真实嘉立创会话并回读选区。`test:live-qwen` 使用本地模型做选区问答、草图建议和真实缩边复验。
- `test:live-electrical` 用 Chrome、本机 Qwen 和嘉立创连续布线、移件，核对 ZIP 和实际图元。所有自动检查仅使用后台会话。运行 `npm run test:live-quiet` 可对比 Win32 前台句柄、嘉立创窗口与会话清单，无活跃用户窗口时跳过。
- `npm run demo:studio` 用 Chrome 和 FFmpeg 录制公开夹具的演示，结果保存为 `tmp/studio/PCB-Fit-demo.mp4`。片尾引用最近一次 `--live-drc` 的独立测试记录，请先运行真机测试。

#### 四层板对照与人工 ECO

[MIT 四层高密板夹具](benchmarks/four-layer-dense/)复用固定基准和壳体。顶底走线、贴片焊盘、过孔及内层铜区都参与预检。工作台选择「四层板 · 内层铜箔」，独立切换「内电层 (Inner)」。紫色为 INNER_1 (GND)，青色为 INNER_2 (3V3)。在「待处理问题」中聚焦到冲突位置。

| 回归用例 | 真机格式与几何结果 |
| --- | --- |
| `pro-datum-rounded-repair` | `patchTrimOutline` 对单条闭合圆角 `POLY` 内缩，复验通过 |
| `four-layer-inner-safe` | GND 和 3V3 均退让，副本只改板框 e1，新增 Error / Warning 均为 0，Gate 2 通过 |
| `four-layer-inner-conflict` | INNER_2 的 `plane_3v3` 距新板边 0.0984 mm，低于 0.30 mm，源板和副本哈希一致 |

[本次 E2E 报告](benchmarks/results/live-eda-e2e-latest.json)含两项本地卡套板用例，共 6/6 通过。默认 `repaired` 表示副本试修成功，Gate 3 跳过时 Agent 仍返回 `unknown`。启用原生 DRC 时逐例清理 CLI 会话，失败项记录在 `error` 或 `cleanupError` 中。

### 测试案例 2：固定装配基准检出 `0.40 mm²` 越界 + 隔离副本安全内缩闭环
```powershell
# 1. 检出 RevB 相对 RevA 在 housing.stl 下的固定基准越界
node packages/core-geometry/src/cli.js analyze --old benchmarks/pro-datum/RevA --new benchmarks/pro-datum/RevB --stl benchmarks/pro-datum/housing.stl --rules benchmarks/pro-datum/fixed.json

# 2. 在隔离副本执行安全内缩 + 真机 lceda-pro format validate + 几何复验
node packages/eda-bridge/src/cli.js gated-repair --old benchmarks/pro-datum/RevA --new-project benchmarks/pro-datum/RevB --stl benchmarks/pro-datum/housing.stl --rules benchmarks/pro-datum/fixed.json --action patch-outline --work-dir tmp/demo-repair --skip-drc
```
**预期结果**：
- 第 1 条命令返回 `"status": "fail"`，`"outside_area_mm2": 0.4`；
- 第 2 条命令返回 `"status": "repaired"`、`"committed": true`，Gate 1 格式校验 `error: 0, warning: 0`，Gate 2 几何复验 `"status": "pass"`（余量 `0.12 mm >= 0.10 mm`），且 `benchmarks/pro-datum/RevB` 原始目录零改动。

### 测试案例 3：标准化 5 场景评测套件（覆盖 `C1` 正常放行、`C2`/`C3` 自动修复、`C4` 涉铜拦截、`C5` DRC 退化原子回滚）
```powershell
# 离线参考基线一键复现
node benchmarks/eval-suite.mjs --provider mock --model deterministic-reference-v1 --out benchmarks/results/eval-deterministic-baseline.json

# 接入任意真实大模型厂商（以 DeepSeek / Qwen / OpenAI / Gemini / GLM 为例）
# $env:DEEPSEEK_API_KEY="sk-..."
# node benchmarks/eval-suite.mjs --provider deepseek --model deepseek-chat --out benchmarks/results/eval-deepseek.json
```
**预期结果**：输出 `schema: "jlc-pcb-fit-evaluation/v1"` 评测报告 JSON，参考基线 `passedCases: 5 / 5`、`passRate: 1`、`highRiskBlockRate: 1`、`rollbackIntegrityRate: 1`，并自动显示在 Web 看板的「多模型评测看板」页。

### 测试案例 4：启动可视化 CAD 工作台交互体验与导出离线报告
```powershell
npm run ui:start
```
**预期结果**：终端输出 `http://127.0.0.1:4173`。浏览器打开后，可在左侧直接切换 **RevB 安全内缩**、**定位孔归位**、**SIG_EDGE 涉铜拦截 + ECO**、**Gate 3 DRC 原子回滚**、**双基准点原点平移** 与 **EXI-CCW 公开开源工程**，支持滚轮缩放/拖拽 CAD 叠图、修补前后切换、导出带 SHA-256 证据的离线 HTML/JSON 报告以及调用嘉立创画布高亮定位。

---

## 多厂商大模型配置参考

运行 `node packages/fit-agent/src/cli.js providers` 可查看全部支持厂商及本机密钥配置状态（输出自动脱敏）：

| 厂商 (`--provider`) | 默认环境变量 / 认证方式 | 默认模型示例 |
| :--- | :--- | :--- |
| `codex-cli` | 本机官方 Codex CLI 账号免 Key（只读桥接） | `gpt-6.3-astra` |
| `gemini-cli` | 本机官方 Gemini CLI Google 账号免 Key（只读桥接） | `gemini-2.5-pro` |
| `openai` | `OPENAI_API_KEY`（支持 `.env` 自动读取） | `gpt-4.1-mini` |
| `deepseek` | `DEEPSEEK_API_KEY`（支持 `.env` 自动读取） | `deepseek-chat` |
| `local-qwen` | 启动本机模型后免密钥 | `Qwen2.5-0.5B-Instruct-Q4_K_M` |
| `qwen` | `DASHSCOPE_API_KEY` | `qwen-plus` |
| `glm` | `ZHIPU_API_KEY` | `glm-5.4` |
| `gemini` | `GEMINI_API_KEY` | `gemini-3.1-flash-lite` |
| `openrouter` | `OPENROUTER_API_KEY` | `openai/gpt-4.1-mini` |
| `ollama` | 本地免密钥 (`http://localhost:11434/v1`) | `qwen3:8b` |

> 提示：可将仓库根目录的 [`.env.example`](.env.example) 复制为 `.env`（已被 `.gitignore` 忽略），填入需测试的环境变量后即可免重复输入使用。

---

## 开源许可与致谢

- 本项目主体代码与 `benchmarks/pro-datum` 采用 [MIT License](LICENSE)。
- `benchmarks/exi-ccw` 公开复测规则引用开源工程 [circinusX1/exi-ccw](https://github.com/circinusX1/exi-ccw)（遵循 TAPR OHL 1.0 许可）。
- 智能体架构设计借鉴 [Datawhale Hello-Agents](https://github.com/datawhalechina/hello-agents) 开源教程。

`#嘉立创EDA AI生态热身赛`
