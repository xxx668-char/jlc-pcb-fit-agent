# 工作台与扩展快速操控 · V1.4

适用于本机工作台和扩展 iframe。依据 2026-12-13 核对的 Notion 私有归档 `browser-dom-automation` 及其引用的 OCS 页面等待设计，只采用目标状态等待等通用方法。无需安装脚本。

## 1. 语义定位

优先用角色和可访问名称、标签、唯一文案或稳定测试 ID。重复按钮先限定到目标对话框、结果卡或列表行。进入扩展先切到面板 iframe。外壳用 `app-shell` 或 `ext-shell`，画布和装配用 `cadSvg`、`assembly`。关键控件沿用原 ID 作为测试 ID，示例快捷键用 `scenario-<示例 ID>`。不要依赖颜色、元素顺序、CSS 层级或旧坐标。

## 2. 确定性批处理

同一板、同一图页、同一选区下，按依赖顺序执行已确定的操作。不要并发点击。导航、切板、弹窗、异步计算或确认提交都是批次边界。只读综合巡检优先调用一次 `batch_inspect_pcb`，只接受可选铜厚 `copper` 和贴装档位 `smt`。按同一 PCB 哈希合并板概要、完整 DFM 检查、制造预警、诊断和三维元数据。尺寸三轴完整才计入 resolvedDimensions，含标称估算的数量另列。missingModels 指缺 UUID 且缺模型标题，不能据此推断实际网格可用或已通过装配验证。

## 3. 等待目标状态屏障

等外壳 `data-ready="ready"` 且 `data-busy="false"`，再核对 `data-view`、`data-scenario` 和 `data-board-sha` 是否匹配目标。主视图有 workbench、benchmark，面板有 copilot、offline。自选项目通常没有示例 ID。加载中或失败后仍可能保留旧板，单看空闲会误判。等待必须有超时上限，禁用固定延时。

画布与装配以 `data-ready="true"` 表示本次渲染完成，同时核对可见性、`data-stage`、`data-layer`、`data-brightness`、`data-prim-count` 和 `data-conflict-count`。图元计数跟随画板可拾取图元，切层后可变。对话框等可见，知识库等匹配结果，3D 等舞台就绪和实际模型信息。关闭对话框等其隐藏。

## 4. 每批一次只读验证

```js
await page.getByTestId('scenario-four-layer-inner-block').click();
const shell = page.getByTestId('app-shell');
await shell.and(page.locator('[data-ready="ready"][data-busy="false"][data-scenario="four-layer-inner-block"]')).waitFor();
await page.getByTestId('cadSvg').and(page.locator('[data-ready="true"]')).waitFor();
const s = await page.evaluate(() => window.jlcFitReadState());
if (!s.layers.includes('INNER_2') || !s.stats.conflicts) throw Error('目标板或冲突证据不符');
```

快照只返回白名单字段。ready、busy、edaConnected 为布尔值，连接状态来自最近一次探测或宿主，不能证明当前绑定有效。boardSha256 为当前阶段完整哈希，未知返回 null。label 使用固定标签。activeLayer 为数值层号，layers 为可选铜层名称，含 TOP、BOTTOM 和 INNER_n。assemblyMode 为 flat、dual、assembly 或 cut。不可用的模式为 null。stats 汇总当前场景与 ECO，selectionCount 为选中数，verdict 为工具状态。离线轮廓模式没有完整铜层统计，零计数不能充当无冲突证据。不要在 evaluate 中写 DOM、触发事件、读存储或调用 EDA。

## 5. 分层回退与写入边界

1. 定位失效时重读当前状态，核对目标后重建定位器。仍不能唯一识别时改用辅助功能树和原生控件，最后才用新截图定位无歧义的普通控件。结果不明就停下核实。
2. 哈希、图页或选区不符时，工具返回 stale 与 rebindRequired。HTTP 请求检查 409，已开始的 NDJSON 流检查最终 result。丢弃旧建议，重读已保存版本，重绑工程和 PCB 图页，重新定位选区并生成新预览。本次运行禁止重放写入。
3. blocked 或 rolled_back 后只读核对首个失败门禁、原始与恢复哈希、历史及新增 DRC、人工 ECO。禁止改换工具或参数强行提交。
4. DOM 只操控界面。画布原生交互使用官方 EDA API。经用户明确确认的单项修改只走隔离副本事务与格式、几何、原生 DRC 三重门禁。后台强制 headless 为 true、fallbackToVisible 为 false。只关闭自己创建的会话，禁止聚焦或关闭用户窗口。禁止自动下单、付款、上传和推送。

`npm run test:fast-ops` 先打包，再以隔离本机服务串行执行。脚本见 [fast-ops-e2e.mjs](../../../benchmarks/fast-ops-e2e.mjs)。浏览器验证与真实客户端安装、真机 DRC 分开记录。
