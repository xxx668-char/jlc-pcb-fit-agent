---
name: jlc-pcb-fit
description: 验收嘉立创 EDA 专业版 PCB 改版与既有 STL 外壳的装配，复核固定基准、多截面、安装孔和锁定焊盘网络，并通过工程副本安全修补或生成人工 ECO。
---

# PCB 改版装配验收

1. 收集基线 PCB、候选 `.eprj3` 工程目录、目标 PCB 成员、外壳 STL 和规则 JSON。沿用规则中的固定装配基准、截面、净距与锁网引脚。
2. 仅需验收或定位偏差时用 `fit:cli analyze`。需检查本机 EDA 连接、文件格式或原生 DRC 时用 `eda:cli`。需按测量结果选择修补、生成 ECO、导出证据时用 `agent:cli run`，修复放行需启用 `--live-drc`。
3. 严禁口算坐标。只调用工具推导目标并修补工程副本，白名单限矩形板框内缩和非金属化圆孔归位。格式、几何与锁网、原生 DRC 任一门禁失败即回滚。涉铜、未知铜图元或锁网变更走人工 ECO。
4. 遇到 `blocked_with_eco` 或 `rolled_back_with_eco` 时停止自动修补。交付 ECO、原始 PCB `mil` 标记和哈希证据。按 JSON 中的 `finalStatus` 报告最终结论。

执行命令或读取证据时，按需查阅[命令与证据](references/commands.md)。
