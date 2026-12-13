# 原生插件与 AI 改板验收

2026-12-12，Windows x64，嘉立创 EDA 专业版 4.1.126.e878aa07，Node.js 24.16.0。使用本机 CPU 运行 Qwen2.5-0.5B-Instruct Q4_K_M。没有调用付费模型或上传工程。

## 原生插件

已在嘉立创扩展管理器的「已安装」页看到 **JLC-PCB-Fit AI 改板助手**，保留原有的 PCB 改版装配验收与 Run API Gateway 扩展。用「高级 → AI 改板助手 → 打开 AI 改板助手面板」实际打开浮窗，再从生成的副本窗口重新打开一次，确认模型设置持久化、当前图页绑定和真实选区同步。

- [原生面板读回文字](../../tmp/native-checks/panel.txt)记录两个独立窗口中的模型、选中图元、修改和检查结果。
- [下载最终工程 ZIP](../../tmp/native-checks/FitElectrical-final.zip) · [仅布线的中间工程](../../tmp/native-checks/FitElectrical-routed.zip) · [重开两个 ZIP 的原生回读](../../tmp/native-checks/native.json)。
- [浏览器布线结果](../../tmp/native-checks/track.png)和[移件结果](../../tmp/native-checks/move.png)来自另一次 Chrome 全链路回归。带 tmp 的链接指向本机测试产物，清理临时目录后不再保留。

## 在同一项目上连续执行两次改板

本轮专门制作了 [FitElectrical 测试工程](../electrical/)。初始板为 10 × 4 mm，带一对未连通的 GND 焊盘、一个安装孔和一个独立贴片封装。先复制测试工程，再从插件发起以下操作。

| 操作 | 客户端回读 | 嘉立创 DRC |
| --- | --- | --- |
| 选中 e5 和 e6，请 Qwen 布线，在面板确认写入副本 | 顶层 GND 导线两段，宽 0.2 mm。依次经过 (−3.683, −0.8128)、(−1.651, −0.8128)、(−1.651, 0.0762) mm | 2 → 0 |
| 从插件打开已布线副本，选中 R1，再让 Qwen 移至 (3, 0.3) mm | 原点从 (2.667, 0) mm 平移到指定位置，两个焊盘和位号同步移动，原有两段导线的 ID、端点、线宽和网络保持一致 | 0 → 0 |

两个 ZIP 都已校验 CRC 和工程文件内容。分别解压到工作区新目录后，重新在嘉立创内加载，调用元件、焊盘、导线和 DRC 接口，两次均为 0 项违规。源测试板 SHA-256 为 `d640abb7a183a07793f431fe4033b109c97cd3c5860d7c39e4eedf36fb4f2d96`，与操作完成后的输入文件一致。

检查中发现本机版本的焊盘接口对样例返回一位小数的 mil 值。器件原点返回 (118.110236, 11.811024) mil，焊盘中心返回 (102.1, 11.8) 和 (134.1, 11.8) mil。初次按 0.001 mil 比较焊盘读数失败，复测按返回精度核对，并独立校验源文件平移量。新增自动回读在焊盘偏移超限、网络不符或走线缺失时回滚副本。

## 全量测试

每行单独计数，Node 测试包含父测试。真机脚本按顺序执行。原有六项基准分别核对修改前后的源文件哈希。

| 命令 | 结果 | 证据 |
| --- | ---: | --- |
| `npm test` | 140/140 | [测试日志](../../tmp/native-checks/unit-final.log)，新增七项电气修改与回滚测试 |
| `npm run test:ui` | 14/14 | [三档视口、模型配置和交互](../../tmp/native-checks/ui.log) |
| `npm run test:studio` | 5/5 | [画板、3D、面板回归](../../tmp/native-checks/board.log) |
| `npm run test:live-eda` | 6/6 | [格式与几何检查](../../tmp/native-checks/format.json) |
| `npm run test:live-eda -- --live-drc` | 6/6 | [后台原生检查](live-eda-e2e-latest.json)和[运行日志](../../tmp/native-checks/drc-hidden.log) |
| `npm run test:live-agent` | 2/2 | [内缩、移孔及真机选区回读](../../tmp/native-checks/agent.log) |
| `npm run test:live-qwen` | 4/4 | [本机模型问答、建议和改板](../../tmp/native-checks/qwen.log) |
| `npm run test:live-studio` | 1/1 | [画板改动、下载与嘉立创打开](../../tmp/native-checks/studio.log) |
| `npm run test:live-electrical` | 1/1 | [Chrome、Qwen、原生导线和焊盘回读](../../tmp/native-checks/electrical.log) |
| `npm run eval:models` 使用内置模型 | 5/5 | [固定夹具 C1–C5](../../tmp/native-checks/eval.json) |
| `npm run ext:build` | 通过 | [浏览器扩展包](../../extension/build/dist/jlc-pcb-fit-agent-ext_v0.5.0.eext) |

六个基准共九次 DRC 采样。矩形板和移孔样例均为 0 → 0，圆角板 1 → 1，四层板 24 → 24。四层板另一例在 3V3 铜距仅 0.0984 mm 时拦截，锁网样例在 BT1.2 换网时拦截。卡套移孔样例原有 4 项格式问题保留。全部源文件哈希一致。自动化通过表示结果符合预期，历史问题仍需评审。

## 使用条件

- 本机启动 `npm run studio:start` 后，在插件或画板选择「本机 Qwen」。普通查看与生成建议不会写板，确认后程序只对工作区内的独立副本执行操作。修改建议十分钟内可用一次。若选择或输入已变化，重新绑定后生成新建议。
- 布线限定同层同网的两个贴片焊盘，支持顶层或底层，宽度固定 0.2 mm。器件限未锁定、未分组、尚未接线且封装资料完整的贴片器件。净距预检使用板边 0.30 mm、障碍 0.20 mm 的最低值，仍需满足原工程 DRC。网络和位置以工具核对结果为准。跨层自动过孔、已接线器件随动重布和任意手绘草图写入未开放。
- 新增电气样例未提供外壳，面板显示「外壳与孔位核对 · 未检查」。没有据此判定装配或生产放行。
- 常规 DRC 和电气修改已设为后台检查，失败时不自动弹出可见窗口。带 `--visible` 的基准测试、主动点击「在嘉立创打开」及专门验证窗口选中的两套脚本会打开副本窗口。验收只关闭本次创建的测试会话。
