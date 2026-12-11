# Antigravity × Codex CLI 双智能体协同开发手册

本文档记录 `JLC-PCB-Fit-Agent` 在本机已验证通过的工具链路径、调用约定与分工机制，确保后续开发阶段高效稳定协作。

---

## 一、已验证本地工具链

### 1. 嘉立创 EDA 专业版 CLI（`lceda-pro`）
- **版本**：`JLCEDA Pro 4.1.126.e878aa07`（中国大陆版 `lceda-pro`）
- **路径**：`D:/Program Files/lceda-pro/lceda-pro.exe`（已在 `PATH` 上）
- **关键能力**：
  - `lceda-pro doctor`：探测本地桥接状态
  - `lceda-pro open --path <project.eprj3> --headless true`：打开与磁盘双向同步的无头会话
  - `lceda-pro invoke --session <id> --code-file <script.js>`：调用 `PCB_Drc`、`PCB_Primitive*`、`SCH_Source*` 等接口
  - `lceda-pro format validate --file <path>`：校验生成的 `.epcb2` / `.esch2` 文件格式与交叉引用
  - `lceda-pro session close --session <id> --destroy`：关闭并回收 CLI 创建的会话
- **PowerShell 避坑提示**：PowerShell 无法直接用 `$x = & lceda-pro ...` 捕获其标准输出；请使用 `| Out-String`、`cmd /c "... > out.txt"`，或在 Node.js 中使用 `child_process.execFile` 调用。

### 2. Codex CLI（桌面端已验证可用二进制）
- **重要避坑**：**不要使用**全局 npm 安装的旧版 `C:\Users\X3436\AppData\Roaming\npm\codex.ps1`（`0.137.0`），其模型 schema 与当前账号配置不兼容（会报错 `gpt-6.2-sol` 不可用及 `max` 推理档解析失败）。
- **正确调用路径**：使用 Codex 桌面端自带的新版 CLI：
  ```text
  C:\Program Files\WindowsApps\OpenAI.Codex_26.1201.5006.0_x64__2p2nqsd0c76g0\app\resources\codex.exe
  ```
  - 已实测版本：`codex-cli 0.174.0-alpha.17`
  - 可用模型示例：`gpt-6.2-sol`、`gpt-6.2-astra`、`gpt-6.1-terra`、`gpt-6.1-sol`
- **推荐非交互调用模板**（关闭无关重型 MCP 服务以加速启动）：
  ```powershell
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  $codexExe = 'C:\Program Files\WindowsApps\OpenAI.Codex_26.1201.5006.0_x64__2p2nqsd0c76g0\app\resources\codex.exe'

  # 只读评审/规划模式
  $prompt | & $codexExe exec -s read-only --ephemeral -c 'model_reasoning_effort="medium"' -c 'mcp_servers={}' -C 'D:\Antigravity\jlc-pcb-fit-agent' -

  # 工作区主力编码模式（仅在当前仓库内写入，默认 gpt-6.2-sol + max 推理强度）
  $prompt | & $codexExe exec -s workspace-write -c 'approval_policy="never"' -c 'model_reasoning_effort="max"' -c 'mcp_servers={}' -C 'D:\Antigravity\jlc-pcb-fit-agent' -
  ```

### 3. 运行时与参考基线资产
- **Node.js**：要求 `>= 22.18`（支持原生 `node --test`）
- **v0.2.0 源码参考（只读参考，不直接改动）**：`D:\ptu建模\work\pcb-assembly-acceptance`（MIT 许可，14 项单测全部通过）
- **v0.2.0 交付包参考（只读参考）**：`D:\Antigravity\pcb-assembly-acceptance-v0.2.0`

---

## 二、双智能体分工机制

为充分利用 Codex 充裕额度并避免单一模型盲区，采用**「架构/联调/验收」与「主力实现/单测」分离**的协同模式：

| 角色 | 核心职责 |
| :--- | :--- |
| **Codex CLI（终端与核心后端主力，默认 `gpt-6.2-sol` + `max`）** | 按模块接口契约编写复杂终端与底层核心代码（`core-geometry`、`eda-bridge`、`fit-agent` 编排器与工具集、多模型评测器）、补齐边界单元测试与重构 |
| **Antigravity（架构、UI 制作与联调验收）** | **负责全部 UI 界面设计与实现**（升级版嘉立创 EDA 专业版插件工作台 UI、交互式板壳叠图/三重门禁报告 UI、Agent 轨迹与多模型评测看板）、总体架构把关、派发任务与独立复核、驱动 `lceda-pro` 联调及交付文档 |

---

## 三、Git 提交规范（满足大赛连续开发记录要求）

1. **绑定作者信息**（首次提交前确认并执行）：
   ```powershell
   git -C "D:\Antigravity\jlc-pcb-fit-agent" config user.name "<你的 GitHub 用户名>"
   git -C "D:\Antigravity\jlc-pcb-fit-agent" config user.email "<你的 GitHub 邮箱>"
   ```
2. **小步连续提交**：每个子功能与对应单测验证通过后即独立提交（严禁囤到截止日前一次性上传），推荐采用语义化提交前缀：
   - `docs:` 规划、立项表、README 与使用说明
   - `feat(core):` / `feat(eda):` / `feat(agent):` / `feat(skill):` 分模块功能实现
   - `test:` 单元测试与多模型评测用例
   - `fix:` 缺陷修复与安全门禁加固
3. **必备话题标签**：最终对外公开的仓库 `README.md` 与演示视频说明必须完整保留 `#嘉立创EDA AI生态热身赛`。
