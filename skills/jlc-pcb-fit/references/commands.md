# 命令与证据

从仓库根目录运行。下列样例使用 `pro-datum` 的 RevA、RevB 和固定基准。

## 几何验收

```sh
npm run fit:cli -- analyze --old benchmarks/pro-datum/RevA --new benchmarks/pro-datum/RevB --new-pcb pcb/PCB1.epcb2 --stl benchmarks/pro-datum/housing.stl --rules benchmarks/pro-datum/fixed.json
```

读取 `result.status` 及其中的 `cavity_checks`、`hole_checks` 和 `pad_net_check`。遇到 `unknown` 时检查输入错误和测量缺项。

## EDA 诊断

```sh
npm run eda:cli -- doctor
npm run eda:cli -- validate --file benchmarks/pro-datum/RevA/pcb/PCB1.epcb2
npm run eda:cli -- drc --project benchmarks/pro-datum/RevA/RevA.eprj3 --pcb PCB1
```

## Agent 闭环

根目录接入 `agent:cli` 后可用 `npm run agent:cli --` 调同一个入口。用 `providers` 查看厂商默认模型及环境变量的配置状态。

```sh
node packages/fit-agent/src/cli.js providers
node packages/fit-agent/src/cli.js run --task "验收固定基准下的候选板，安全时尝试修补" --old benchmarks/pro-datum/RevA --new-project benchmarks/pro-datum/RevB --new-pcb pcb/PCB1.epcb2 --stl benchmarks/pro-datum/housing.stl --rules benchmarks/pro-datum/fixed.json --provider openai --work-dir tmp/fit-run --live-drc
```

`report.json` 的 `latestAnalysis` 含几何及叠图数据，`repairResult` 含副本路径、门禁和修补前后哈希。画布渲染用 `ledger.markers`，人工修改用 `ledger.ecoItems`。在 `agent-trace.json` 查执行次序及反思记录。跳过 DRC 的试修副本结论为 `unknown`。

使用下列命令可离线复现五个评测案例。评测使用固定的格式校验和 DRC 测试实现。

```sh
node benchmarks/eval-suite.mjs --provider mock --out tmp/eval-mock.json
```
