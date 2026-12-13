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

## 四层板与圆角板回归

```sh
npm run test:live-eda
npm run test:live-eda -- --live-drc --out benchmarks/results/live-eda-drc.json
npm run ext:build
npm run ui:start
```

默认查看 `benchmarks/results/live-eda-e2e-latest.json`。矩形及圆角多边形 `POLY` 由 `patchTrimOutline` 在隔离副本内缩。四层安全板检查 `gates.format.addedErrors` 和 `addedWarnings` 均为空、`gates.geometry.status` 为 `pass`。内层（`INNER_1..30`）也要校验铺铜和走线。冲突板应在写入前拦截，`plane_3v3` 位于第 16 层，净距 0.0984 mm。核对 `sourceUnchanged` 和 `copySha256`。

仅第二条命令启用桌面原生 DRC，强制后台且禁用可见回退。查看每例的 `error`、`cleanupError` 和汇总。跳过原生 DRC 时，脚本的 `repaired` 只表示副本试修成功。

打开 http://127.0.0.1:4173，在 v1.0 同屏 AI 副驾工作台选择「圆角板·自动内缩」或「4层板·内层铺铜拦」。分别切换顶层和内电层以查看独立显示效果。EDA 内嵌副驾扩展位于 `extension/build/dist/jlc-pcb-fit-agent-ext_v1.0.0.eext`。
