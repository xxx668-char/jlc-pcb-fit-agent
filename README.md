# JLC-PCB-Fit-Agent

> 面向开源硬件改版与复刻的**嘉立创 EDA 板壳装配验收与安全闭环修复智能体**
>
> 参赛话题：`#嘉立创EDA AI生态热身赛` · 赛道：**AI Agent 赛道**

---

## 项目简介

在 OSHWHub 开源硬件社区复刻或迭代升级 PCB（换接口、增减模块、调整板框尺寸）时，最常见的返工坑是：**原理图与常规 DRC 全绿，打样贴片回来却装不进既有 3D 打印/开模外壳、定位孔偏了零点几毫米，或者改版误把关键焊盘换了网**。

**`JLC-PCB-Fit-Agent`** 吸收 [Datawhale Hello-Agents](https://github.com/datawhalechina/hello-agents) 的核心架构思想（**脆弱操作确定性工具化锁死 + Plan-ReAct-Reflect 复合范式 + 结构化约束账本 + 三级渐进式披露 Agent Skill + 多模型统一评测**），深度接入 **嘉立创 EDA 专业版 CLI（`lceda-pro` 4.1.126）** 与 **`.eprj3` / `.epcb2` 工程源文件**，打造「**零几何幻觉测量 → 隔离副本安全自动修复 → 三重门禁原子回滚 → 高风险涉铜精准拦截输出 ECO**」的完整硬件改版闭环。

---

## 系统四层架构

```mermaid
flowchart TD
    User["开发者 / AI 宿主 (Antigravity · Codex · Claude Code · Trae)"] --> Skill["L4 · 标准渐进式披露 Skill (skills/jlc-pcb-fit/SKILL.md)"]
    User --> WebUI["L4 · 嘉立创风格多层 PCB 与 AI 协同工作台 (packages/ui-dashboard · v0.5.0)"]
    User --> Ext["L4 · 嘉立创 EDA 专业版内嵌 AI 副驾 (extension · v0.5.0 .eext)"]

    Skill --> Agent["L3 · Fit-Agent 编排层 (packages/fit-agent)<br/>Plan-and-Solve · ReAct · Reflection · Constraint Ledger · 多厂商 LLM 客户端"]
    WebUI --> Bridge
    WebUI --> Core

    Agent --> Core["L1 · 确定性几何与安全预检内核 (packages/core-geometry)<br/>STL 多截面切片 · 5 种装配基准 · 圆孔/焊盘锁网 · 铜箔/器件障碍扫描 · 白名单 .epcb2 修补"]
    Agent --> Bridge["L2 · 嘉立创 EDA 桥接与三重门禁层 (packages/eda-bridge)<br/>隔离副本克隆 · Gate 1 format validate · Gate 2 几何/锁网 · Gate 3 PCB_Drc · 原子回滚 · 画布无损高亮"]
    Bridge --> JLC["嘉立创 EDA 专业版 CLI (lceda-pro 4.1.126)"]
```

### 安全边界设计（绝不盲改铜箔与走线）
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
- **入口 C · 嘉立创 EDA 专业版内嵌 AI 副驾扩展（`.eext`，100% 保留正版嘉立创画板功能）**：
  ```powershell
  npm run ext:build
  # 在嘉立创 EDA 专业版：高级 → 扩展管理器 → 导入 extension/build/dist/jlc-pcb-fit-agent-ext_v0.5.0.eext
  # 菜单进入：AI 板壳副驾 → 打开 AI Agent 板壳副驾面板（支持在画板界面内直接对话调用 Fit-Agent、一键选中缩放冲突铜线与运行原生 DRC）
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
四个模块的自动化测试应以退出码 `0` 结束。安装嘉立创 CLI 后，可在工作台选择「圆角板·自动内缩」对照前后板框，也可运行以下真机测试。

```powershell
npm run test:live-eda
npm run test:live-eda -- --live-drc --out benchmarks/results/live-eda-drc.json
```

默认只运行真机格式校验和确定性几何、锁网门禁，报告写入 `benchmarks/results/live-eda-e2e-latest.json`。加上 `--live-drc` 会打开临时工程并调用原生 PCB_Drc。脚本核对源工程 SHA-256 并清理临时副本。可用 `PCB_CARD_DEMO` 指定卡套灯板夹具目录，目录不存在时会跳过两个本地用例。

#### 四层板对照与人工 ECO

[MIT 四层高密板夹具](benchmarks/four-layer-dense/)复用固定基准和壳体。顶底走线、贴片焊盘、过孔及内层（`INNER_1..30`）铜区都参与预检。工作台选择「4层板·内层铺铜拦」，开启顶层显示，紫色为内层铜区与走线。对照同屏 AI 副驾中的 ECO 查看第 16 层、网络及图元 ID。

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

| 厂商 (`--provider`) | 默认环境变量 | 默认模型示例 |
| :--- | :--- | :--- |
| `openai` | `OPENAI_API_KEY` | `gpt-4.1-mini` |
| `deepseek` | `DEEPSEEK_API_KEY` | `deepseek-chat` |
| `qwen` | `DASHSCOPE_API_KEY` | `qwen-plus` |
| `glm` | `ZHIPU_API_KEY` | `glm-4.5-air` |
| `gemini` | `GEMINI_API_KEY` | `gemini-2.5-flash` |
| `openrouter` | `OPENROUTER_API_KEY` | `openai/gpt-4.1-mini` |
| `ollama` | 本地免密钥 (`http://localhost:11434/v1`) | `qwen3:8b` |

---

## 开源许可与致谢

- 本项目主体代码与 `benchmarks/pro-datum` 采用 [MIT License](LICENSE)。
- `benchmarks/exi-ccw` 公开复测规则引用开源工程 [circinusX1/exi-ccw](https://github.com/circinusX1/exi-ccw)（遵循 TAPR OHL 1.0 许可）。
- 智能体架构设计借鉴 [Datawhale Hello-Agents](https://github.com/datawhalechina/hello-agents) 开源教程。

`#嘉立创EDA AI生态热身赛`
