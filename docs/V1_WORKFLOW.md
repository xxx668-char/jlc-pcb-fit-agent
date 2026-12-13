# V1.1 工作流

## 启动与排查

运行 `npm run studio:start`。端口冲突可用 `-- --port 4175`。状态接口 `/api/status` 返回进程启动时读取的根包版本、`extension` 和 `localModel`。检查旧版本提示时先核对端口与运行实例。缺少 GGUF 或本机 4184 未返回预期模型时保留 Web 服务。模型单独用 `npm run model:local` 启动。

`node scripts/diagnose.mjs` 核对预期文件、包内身份和 SHA-256。重建用 `npm run ext:build`。本地构建清单用于发现版本与文件错配，不能证明发行者身份。客户端实际安装版本须在扩展管理器手动核对。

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

打开本机工作台后导入本地工程。按 Shift 多选焊盘，打开“布线与铜区”。建议可切换对比，只有确认后才写隔离副本。最多比较四种已通过预检的路线，限时搜索，支持两面间单个 0.7/0.3 mm 通孔。电源线宽预设须按电流另行核对。平行等长仅支持几何匹配的四个焊盘，不计算阻抗。铜区是同网矩形实心填充。带线移动仅支持线段端点直接连接到可识别的同网贴片焊盘。无法识别的铜箔或锁网需人工处理。

进入装配页，点击“导入 STEP · 对齐”。可以分别导入已定位的器件和壳体。通过安装柱或连接器中心匹配 XY，单点平移不解算旋转。板体与器件 STEP 检查三角面相交，无法排除包含、模型缺失或公差。切换工程后清除临时装配数据。几何放行仍需原有 STL 和规则检查。

修好副本的卡片展开“生产文件与物料核对”。导入报价 JSON 数组，例如 `[{"code":"C123","price":0.2,"stock":120,"currency":"CNY","heightMm":1.2,"package":"0603","equivalentGroup":"manual-A"}]`。示例数字仅供测试。替代料需相同人工分组与封装且库存足够，须人工复核。可显式查询[立创商城官方单料号签名地址](https://www.lcsc.com/docs/openapi/index.html)，仅发送该地址，不发送 PCB。不自动下单。本地预警阈值并非工厂承诺。签名或返回字段缺失时用已核对的清单。生产包从独立工程重新检查并调用嘉立创原生导出，仍需核对工艺、装配方向与清单。

## 开发验收

单独运行 `node --test benchmarks/live-exit.mjs` 检查真实后台会话退出清理。三次各用一个独立副本，分别触发子进程退出、在子进程内模拟 Node 的 SIGINT 和 SIGTERM 事件。只比较退出前后的活动会话，保留关闭历史。不要与其他原生套件同时执行。

依次运行 npm run ext:build、npm test、npm run test:ui、npm run test:studio。真机验收执行 npm run test:live-eda -- --live-drc --out tmp/drc-new.json 和相关 test:live-*、test:release-*。选择未占用的报告文件名。不要并发操作嘉立创。Windows 本地具备嘉立创 CLI、Chrome、npm 依赖与 tmp/local-model 模型时，node scripts/check-release.mjs 会创建独立阶段快照并执行完整序列。查看 tmp/stage-*/report.json 和各套件日志。结果需注明历史 DRC、跳过项与是否实际安装新版插件。test:live-quiet 需要活跃用户工程和可读的前台句柄，跳过时不得声称已验证用户窗口未受影响。
