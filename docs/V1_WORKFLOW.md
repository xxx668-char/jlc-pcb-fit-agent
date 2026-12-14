# V1.5 工作流

## 联合审查

从[联合审查与流式对话](JOINT_REVIEW.md)确认输入范围。核对原理图归属、网表来源、PCB 哈希和测量单位。用独立原理图验证对应关系，PCB 网表回读只验证格式。压降估算只合计可确认的连续路径。模型复核只用四项匿名计数，必须由用户本轮明确选择。增量消息只显示正文，禁止执行未完整结束的工具请求。

## 电赛审板与交付

先读[电赛审板指南](LAYOUT_REVIEW.md)。用 `review_pcb_layout` 只读检查已保存图页，区分超出偏好、证据不足及范围内。需要加粗时传结构化单网参数、目标宽度与当前哈希。只对可执行项请求用户确认，独立副本必须通过格式、PCB 几何和原生 DRC。装配状态单独报告。交付按钮默认后台验证完立即关闭。要在客户端编辑，手动解压下载包并打开工程。

用 `npm run ext:status` 区分仓库构建版本和嘉立创实际注册版本。该命令仅读取独立无头会话的扩展索引，建议单独运行。

## 启动与排查

运行 `npm run studio:start`。端口冲突可用 `-- --port 4175`。状态接口 `/api/status` 返回进程启动时读取的根包版本、`extension` 和 `localModel`。检查旧版本提示时先核对端口与运行实例。缺少 GGUF 或本机 4184 未返回预期模型时保留 Web 服务。模型单独用 `npm run model:local` 启动。

`node scripts/diagnose.mjs` 核对预期文件、包内身份和 SHA-256。重建用 `npm run ext:build`。本地构建清单用于发现版本与文件错配，不能证明发行者身份。运行 `npm run ext:status` 核对客户端启用的版本。运行 `npm run test:installed-link` 验证已安装面板与打包桌面端，检查结果见[原生联动验收](V1_5_NATIVE_ACCEPTANCE.md)。

后台会话在同一 Node 进程内排队，完整改板事务也按顺序执行。普通挂载等待 25 秒，包含内层或至少 1 MiB 的 PCB 改板等待 30 秒。仅可重试一次同会话只读探测，仍超时需先关闭已核实的本次后台会话，最多重建一次。没有可见回退，不重放改板。常规退出信号触发清理，强制终止进程或断电无法保证执行退出钩子。

## 从现象找到代码

| 现象 | 首先检查 | 验证 |
| --- | --- | --- |
| 嘉立创抢焦点 | packages/eda-bridge/src/cli-client.js，packages/ui-dashboard/src/repairs.js 的 quietDelivery 调用方 | 自动流程只开后台副本，只有用户明确点击打开才可出现窗口 |
| 累计修改丢失 | packages/ui-dashboard/public/versions.js 和 src/repairs.js | 预览、提交、回退、恢复，拒绝过期哈希 |
| 线路绕障失败 | packages/core-geometry/src/route-plans.js、electrical.js | 用 benchmarks/routing-fixtures.mjs 复现，检查线宽、铜距和折点，两层间逐层验证 |
| 原生回读不符 | packages/eda-bridge/src/drc.js、transaction.js | 比较图元、层、网络、尺寸、方向、错误签名和回滚字节 |
| 装配位置 | packages/ui-dashboard/public/assembly.js、mesh-fit.js、src/step.js | 检查单位、剖面、基准点、板厚和坐标系 |
| 生产导出 | packages/ui-dashboard/src/production.js、packages/fit-agent/src/ecosystem/production.js | 验证 DRC 清零、ZIP CRC、成员和哈希 |
| 助手解释 | packages/fit-agent/src/diagnostics.js、agent.js、skills/jlc-pcb-fit/references/diagnostics.json | 用 npm test 核对分类、回滚与拦截，保留 AI 原文并让工具状态优先 |

## 使用边界

打开本机工作台后导入本地工程。按 Shift 多选焊盘，打开“布线与铜区”。建议可切换对比，只有确认后才写隔离副本。最多比较四种已通过预检的路线。先尝试直连和折线，再用八方向网格 A* 搜索。顶底两面可用最多两个 0.7/0.3 mm 通孔。内层铜箔参与通孔检查，内电层不作为信号走线层。网格默认 0.25 mm，大板自适应加粗，受 1.8 秒候选预算和 34 点上限约束。复杂封装、铜区和板框保守估算。超时、禁布和未知铜箔均可能导致没有可用路线。线宽默认 0.2 mm，铜距至少 0.20 mm，板边至少 0.30 mm，电源线宽须按电流核对。

- 同网端点可选贴片或可验证的金属化通孔。非金属化安装孔不可布线。铜区仍为同网贴片焊盘的矩形实心填充。
- 平行等长模式选择两个网络各两个焊盘。优先尝试 45° 引出和 0.25 mm 边缘间隙的平行段，空间受限时尝试按焊盘原始间距平行布线。两线差值超过 0.05 mm 时尝试在短线直段补偿，最终上限 0.1 mm。结果只比较几何中心线长度，不能保证阻抗、时延或全程耦合。
- 同网直线 LINE 或直线折线 POLY 的唯一端点须在贴片焊盘中心才能随动。锁网、弧线、闭环和无法确认的连接须人工复核。确认时重新解析副本并检查所有线段和过孔。原生 DRC 逐项比较，保留对象、位置和重复次数，忽略有对象 ID 的错误在检查间自动改变的 errN 序号。

### 装配与本地模型

在「打开本地工程」选择「四层 MCU 示例」并点「检查板壳尺寸」。进入「3D 装配 → 导入 STEP · 对齐」。默认按器件变换、标题和标称值依次估算。缺少高度时使用面板估高。壳体 STEP 与已定位的器件 STEP 可一起提交，转换队列先入先出，同时最多两项。双孔对齐把壳体坐标绕 Z 轴旋转后平移到 PCB，孔距不符时对齐中点并显示孔距残差，不缩放。装配预览按 mm 处理。

- 本地库使用 [manifest.json](../assets/3d-models/manifest.json) 的 version 1 结构。把 example 所示记录放入 models 数组，file 使用相对路径和斜杠。仓库不打包第三方网格。可在启动服务前设置 JLC_3D_LIBRARY_DIR，指向只读 OBJ、STEP 或 STP 库，支持同结构索引和根目录按文件名匹配。优先级为模型 UUID、商城编号、模型标题、封装名。单文件最大 24 MiB，网格上限 100 万面。链接、路径穿越和非法扩展名会被拒绝。
- 原生整板选项要求已保存的工程目录和匹配的 PCB 哈希。后台在独立副本导出 OBJ，支持嘉立创返回的 ZIP。启用自动生成模型，不能由导出成功推断每个器件都命中官方实物模型。界面采用半透明叠加，忽略 MTL 和外部纹理。按 PCB SHA-256 在进程内缓存最近两次成功结果。模型库变化后可重启服务刷新。
- GET /api/studio/3d-library 接受 modelUuid、lcscPart、modelTitle、footprint 查询参数。POST /api/studio/native-3d 接受 newProjectDir、可选 newPcbMember 和 expectedSha256。两者成功时返回 Float32 三角形顶点流，每面九个数。模型缺失、尺寸误差和实体包含仍可能漏检。装配几何放行使用原 STL 与规则检查。

修好副本的卡片展开“生产文件与物料核对”。导入报价 JSON 数组，例如 `[{"code":"C123","price":0.2,"stock":120,"currency":"CNY","heightMm":1.2,"package":"0603","equivalentGroup":"manual-A"}]`。示例数字仅供测试。替代料需相同人工分组与封装且库存足够，须人工复核。可显式查询[立创商城官方单料号签名地址](https://www.lcsc.com/docs/openapi/index.html)，仅发送该地址，不发送 PCB。不自动下单。本地预警阈值并非工厂承诺。签名或返回字段缺失时用已核对的清单。生产包从独立工程重新检查并调用嘉立创原生导出，仍需核对工艺、装配方向与清单。

## 制造预检与工程估算

打开交付卡片的“生产文件与物料核对”，点击“查看物料与制造预警”。报告中的数字按规则汇总。调用 `reviewBoard(text, {profile: {copper: '2oz', smt: 'standard'}})` 可以切换档位。默认 1oz、经济型。浏览器可从 `packages/core-geometry/src/jlc-dfm.js` 直接导入 `checkJlcDfm` 和四个计算函数，服务端也可通过 core-geometry 的 index.js 导入。

- 外形按常规 FR4 单板、板厚至少 0.8 mm、当前 XY 朝向判断。层声明缺失时提示人工核对，尺寸及线宽暂按双层。1oz 单双层 / 多层线宽线距为 0.10 / 0.09 mm，2oz 为 0.16 / 0.15 mm。项目线宽推荐 0.15 mm，板边下限与建议分别为 0.20 和 0.30 mm。插件焊环按项目 0.13 mm 与所选工艺分列。详见[嘉立创 PCB 能力表](https://jlcpcb.com/capabilities/pcb-capabilities)。
- 阻容按英制封装，经济型 0402、标准型 0201 是本项目筛选条件。标准型比[嘉立创贴装能力表](https://jlcpcb.com/capabilities/pcb-assembly-capabilities)列出的 01005 更保守。未应用特殊加价、超长板、薄板或拼板豁免。丝印和同网焊盘间距为预警项。线距按同层有网络名的线段折线减半线宽估计，板边检查包括铜区边界、过孔和焊盘。复杂焊盘按旋转矩形保守估算，槽孔按两轴，无法可靠解析的几何须人工复核。
- 线宽使用 [IPC-2221 经验曲线](https://bspicesim.com/calculators/trace)，铜厚 35 / 70 μm，温升默认 10°C。trace 传 currentA 或 widthMm，layer 为 external 或 internal。minimumWidthMm 对应目标电流，safeWidthMm 按 1.5 倍电流反解。via 传成品孔径 holeMm，与默认 20 μm 孔铜构成环形截面，按内层系数估算。
- transmission 传 riseTimeNs，FR4 默认 er 为 4.4，microstrip 以 (er+1)/2 近似，stripline 取 er。采用 [ST 的六分之一传播延时准则](https://www.st.com/content/ccc/resource/technical/document/application_note/group0/6b/b2/e3/f1/50/6d/47/0b/DM00257177/files/DM00257177.pdf/jcr%3Acontent/translations/en.DM00257177.pdf#page=5)和 [TI 膝点带宽估算](https://www.ti.com/lit/ds/symlink/lsf0204.pdf#page=16)，10%～90% 上升时间对应 500/riseTimeNs MHz。skin 传 frequencyHz，按[铜趋肤深度公式](https://tsapps.nist.gov/publication/get_pdf.cfm?pub_id=915483#page=8)返回 μm。实际载流和信号完整性还需要叠层、温度与回流路径资料。

## 模型兼容验收

`npm run test:llm-compat` 先做本地回环。当 DEEPSEEK_API_KEY 或 RELAY_API_KEY 与 RELAY_BASE_URL 已配置时，会向相应服务发送合成数据，可能计费。可用 DEEPSEEK_MODEL 或 RELAY_MODEL 指定模型。真实场景只读，按返回模型名、耗时、token 和工具结果核验，记录在 tmp/llm-compat-*。无密钥跳过，已配置但失败则命令非零退出。仅测本地用 `node --test --test-name-pattern=loopback benchmarks/live-llm-compat.mjs`。重试只针对幂等推理或查询的 429、502、503、504，最多一次。服务要求等待超过 1.5 秒时直接报告失败。

## 开发验收

单独运行 `node --test benchmarks/live-exit.mjs` 检查真实后台会话退出清理。三次各用一个独立副本，分别触发子进程退出、在子进程内模拟 Node 的 SIGINT 和 SIGTERM 事件。只比较退出前后的活动会话，保留关闭历史。不要与其他原生套件同时执行。

依次运行 npm run ext:build、npm test、npm run test:complex、npm run test:ui、npm run test:studio、node scripts/diagnose.mjs。test:complex 在已安装 CLI 时会串行运行原生门禁和整板导出。另用 node --test benchmarks/complex-assembly-e2e.mjs 验证浏览器装配，设置 JLC_TEST_NATIVE_3D=1 可从页面实际导出和复用缓存。真机验收执行 npm run test:live-eda -- --live-drc --out tmp/drc-new.json 和相关 test:live-*、test:release-*。选择未占用的报告文件名。不要并发操作嘉立创。Windows 本地具备嘉立创 CLI、Chrome、npm 依赖与 tmp/local-model 模型时，node scripts/check-release.mjs 会创建独立阶段快照并执行完整序列。查看 tmp/stage-*/report.json 和各套件日志。结果需注明历史 DRC、跳过项与是否实际安装新版插件。test:live-quiet 需要活跃用户工程和可读的前台句柄，跳过时不得声称已验证用户窗口未受影响。
