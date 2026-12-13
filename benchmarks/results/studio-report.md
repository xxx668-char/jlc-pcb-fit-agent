# AI 改板助手 · 画板、板壳装配和真机联动验收

> 本文记录早期画板版本。后续已完成扩展安装、原生面板实测、AI 布线和器件移动，请以[后续验收报告](electrical-report.md)为准。

2026-12-12，马来西亚时间。Windows x64 · Node.js v24.16.0 · Chromium 158.0.8127.108 · 嘉立创 EDA 专业版 4.1.126.e878aa07。

**本轮自动化测试全部通过，真机基准 6 项通过，0 失败，0 跳过。** 4 个场景交付了通过检查的工程副本，2 个高风险场景被正确拦截。逐文件比对确认 6 组源文件内容均未改变。已实际连接本机嘉立创并运行原生 DRC。扩展管理器内安装和远程付费模型生成仍未验收，详见下文。

## 如何查看

- 在项目根目录执行 `npm run ui:start`，打开 [本地画板](http://127.0.0.1:4173)。只需本机模型时，首次用 `npm run model:setup` 下载并校验 Windows x64 的 CPU 运行库和权重，然后用 `npm run studio:start` 一起启动画板和模型。在模型设置中选择「本机 Qwen」。不要同时启动两个画板服务。
- 从「打开本地工程」只读加载 PCB。带外壳和规则时可试调板边。选中安装孔可预览移孔，点击「联动」可同时查看 PCB 和透明外壳。仅明确提交的低风险动作可以生成工程副本。
- [演示视频](../../tmp/studio/PCB-Fit-demo.mp4) 使用公开基准板进行浏览器实录，展示内层冲突、调整限值、3D 旋转剖切和改前改后对比。片尾标注独立真机测试结果。H.264，1600 × 900，550 帧，36.67 秒，无音轨，已完整解码。可用 `npm run demo:studio` 重录。
- [联动视图](../../tmp/studio/dual.png) · [改板结果](../../tmp/studio/verified.png) · [读取真机选区](../../tmp/studio/panel-live.png) · [本机运行摘要及产物 SHA-256](../../tmp/studio/validation.json)。这些文件在当前工作区，清理 tmp 后可重新运行对应测试。含本地板卡的截图只供内部查看。

## 验收明细

各行按相应测试工具报告口径统计。Node 测试数包含父测试，部分套件复用了同一块板，不合并计算独立用例总数。所有真机脚本按顺序运行。

| 执行命令 | 通过数 | 证据 |
| --- | ---: | --- |
| `npm test` | 133/133 | [单元及接口回归](../../tmp/final4-unit.log)，覆盖模型异常返回、边界输入、只读、回滚、完整工程归档和校验 |
| `npm run test:ui` | 14/14 | [浏览器巡检](../../tmp/final4-ui.log)，14 个示例，模型配置、草稿、停止生成、防连发、图层和下载 |
| `npm run test:studio` | 5/5 | [画板巡检](../../tmp/final4-studio.log)，3D 像素变化、视图同步、草图、约束、390 px 扩展面板及事件 |
| `npm run test:live-eda -- --out tmp/final4-format.json` | 6/6 | [格式与几何复验](../../tmp/final4-format.json)，此轮未启用 DRC |
| `npm run test:live-eda -- --live-drc` | 6/6 | [原生 DRC 报告及逐文件哈希](live-eda-e2e-latest.json)，共 9 次原生检查 |
| `npm run test:live-agent` | 2/2 | [本地模拟中转站驱动真实 EDA](../../tmp/final4-agent.log)，右边内缩及移孔均为 0 → 0 |
| `npm run test:live-qwen` | 4/4 | [本机模型真实推理](../../tmp/final4-qwen.log)，读孔、给出布线建议、触发缩边及原生复验 |
| `npm run test:live-studio` | 1/1 | [Chrome 到原生 DRC 与选区回读](../../tmp/final5-live-studio.log)，含 ZIP 内容校验及面板问答 |
| `npm run eval:models -- --provider mock --model deterministic-reference-v1 --out tmp/studio/eval.json` | 5/5 | [固定夹具 C1–C5](../../tmp/studio/eval.json)，高风险拦截与回滚完整率均为 100% |
| `npm run ext:build` | 通过 | [扩展包](../../extension/build/dist/jlc-pcb-fit-agent-ext_v0.5.0.eext)，浏览器构建、归档 CRC 与面板依赖检查通过 |

### 六个真机基准

| 夹具 | 原生违规数 | 核对结果 |
| --- | --- | --- |
| pro-datum-repair | 0 → 0 | 矩形板内缩，几何复验通过 |
| pro-datum-rounded-repair | 1 → 1 | 圆角板内缩，既有 1 项保留 |
| four-layer-inner-safe | 24 → 24 | 四层板通过，既有 24 项保留 |
| four-layer-inner-conflict | 24 → 拦截 | 第 16 层 3V3 的 plane_3v3 距板边仅 0.0984 mm，低于 0.30 mm，未生成改板后文件 |
| RevC-test-hole-0p8mm | 0 → 0 | 安装孔偏移 0.800001 mm 归零。原有 4 项格式错误保持不变 |
| RevC-test-net | 锁网检查即拦截 | BT1.2 从 GND 变为 CELL_MID，在 DRC 之前停止 |

四份副本均无新增 DRC 违规。判定依据是与原板逐项比较，无退化仍可能存在历史问题。原板已有的违规和格式问题需要单独评审。以上结果不构成投产许可。未执行真机 DRC 的交付会标记「待验证」。

### 可重复的端到端证据

1. 浏览器中打开 RevA，试调右边内缩 0.25 mm。网页逐步收到装配分析和改板工具状态。服务端对副本执行铜距预检、格式、几何、锁网和原生 DRC 检查。真实模型、画板操作和模拟中转站三条路径交付的 PCB 哈希相同。
2. 下载的样例 ZIP 为 1118 字节，含 `RevA.eprj3` 和 `pcb/PCB1.epcb2`。检查归档 CRC、工程清单和文件内容后，板文件 SHA-256 为 `1b39a2bf9a55852e98e3a8f5e67ad8cf99b0aa74cb1eb98f9b8a0799472505a8`。另一次把无网非金属化安装孔 e2 移到 (−0.5, 0) mm，同样通过原生检查。
3. 在嘉立创中打开隔离工程，核对会话、工程 UUID 和 PCB UUID，选中并读回 e2。面板通过适配层读到真实选区，确认孔径 1 mm。过期工程哈希提交返回 HTTP 409。测试只清理自己打开的会话，最终查询活动会话为 0。
4. 1600、1440、760 px 宽度下页面横向溢出均为 0，四条告警同屏时无重叠。选择收费提供方后只读打开 PCB 的中转请求数为 0。面板在 390 px 下验证了选择变化、图页切换、DRC 通知和旧结果失效。
5. 源工程、外壳和规则作为只读输入。日常交付写入项目内 `output/repairs/<repairId>/`，只清理程序管理的旧副本，默认上限 20 份。自动化使用工作区内的临时目录，测试交付会被清理。未改外部工程，未发布本地工程或密钥。

## 功能边界与尚未验证的部分

- **画板操作**按公开操作说明实现了图层选择、走线、过孔和切换拐角。参考 [单路布线](https://prodocs.lceda.cn/cn/pcb/route-single-routing/)、[布线角度](https://prodocs.lceda.cn/cn/pcb/route-routing-corner/) 和 [图层操作](https://prodocs.lceda.cn/cn/pcb/side-panel-right-layer/)。草图支持吸附、多选、撤销重做及 JSON 导出。走线、过孔、铺铜、禁布和器件移动均限预览，未开放直接修改电气连接。
- **3D 装配**读取本地 STL 三角面和 PCB 板框、钻孔、焊盘、走线。支持旋转、缩放、透明度、位置、剖切与二维联动。器件按焊盘范围及设定高度估算，表面相交提示仅供目视复核。缺少真实封装模型时无法确认器件的完整体积和限高。
- **本机推理**使用 [Qwen2.5-0.5B-Instruct GGUF](https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF) 的 Q4_K_M 权重。初测发现模型误判为只读并遗漏单位，已增加受限意图分类、精确参数比对及单位校验，复测通过。推理负责选择意图和走线方向，坐标、尺寸和最终检查由程序核定。本机服务仅监听 127.0.0.1，画板端口 4173，模型端口 4184。
- **远程模型**的独立联网探测中，DeepSeek 返回 HTTP 401，中转站可以列出 8 个模型，但两次生成请求均返回 HTTP 403，提示额度不足。未获得成功的远程推理结果，也未向这些端点发送外部工程。服务端未保存明文密钥。
- **原生插件**已验证打包后的浏览器面板、模拟宿主事件、真实 CLI 选中和面板读回。受 easyeda-cli 的图形界面操作限制，未全局安装扩展，尚未验证嘉立创客户端内部的悬浮窗和事件回调。可在「高级 → 扩展管理器」中导入本轮 .eext，再从「AI 改板助手」打开面板，切换图页、点选对象并检查同步。只有经过这一步才能确认宿主内运行。
