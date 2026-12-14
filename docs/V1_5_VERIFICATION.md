# JLC-PCB-Fit-Agent v1.5.0 联合审查验证报告

> 本页记录安装前的验收。2026-12-15 已在专业版升级并实测 1.5.0。当前包哈希、测试结果和安装状态见[客户端安装与原生联动验收](V1_5_NATIVE_ACCEPTANCE.md)。

2026-12-14 · Windows x64 · Node 24.16.0 · npm 11.13.0 · Chrome 158.0.8127.108 · Electron 45.7.0 · 嘉立创专业版 CLI 4.1.126.e878aa07

本阶段基于桌面版工作区本地构建，整理提交说明后基线对应 `deb5860`。分阶段执行，修复后复测。下表每个套件取最终结果，部分套件共享用例，不累加成独立测试总数。版本号是本地应用版本，未发布新的 Git 标签或远端版本。

**结论**　所列回归最终失败 0 项。嘉立创真机基准 6/6，采集 9 份 DRC 快照，4 个成功修改案例均无新增违例。真实单板工程 70/70 引脚对应，6 个源文件哈希一致。仍有历史 DRC 问题，详见下表。客户端启用的旧版扩展尚未升级。

[使用指南](JOINT_REVIEW.md) · [联合审查截图](v15-joint.png) · [原生 3D 截图](v15-native.png) · [结构化结果](V1_5_RESULTS.json)

## 回归矩阵

| 命令 | 最终结果 | 证据范围 |
| --- | --- | --- |
| `npm test` | 268/268 | 包含网表、供电、模型权限、流式解析、装配、拒绝和回滚 |
| `npm run test:ui` | 18/18 | 开板零模型请求、流式首段、追问、停止、导出、定位、扩展面板 |
| `npm run test:studio` | 5/5 | 三维、剖面、图层、草图、390 px 打包面板，上下文变更拦截 |
| `npm run test:fast-ops` | 1/1 | 操作耗时、三维与版本约束 |
| `npm run test:desktop` | 6/6，Electron 冒烟通过 | 沙箱、IPC、端口回退、关闭与装配检查 |
| `npm run ext:build` | 通过 | 扩展身份、版本及 ZIP 校验 |
| `node scripts/diagnose.mjs "联合审查 压降 流式"` | 通过 | 命中 SCHEMATIC_COMPARE、DC_RAIL、CHAT_STREAM |
| `npm run desktop:pack` | 通过 | 独立的 1.5.0 目录，2659 个文件，约 423.9 MB |
| `node scripts/desktop-smoke.mjs --packed` | 通过 | 真实 EXE 的版本、沙箱、8 项审板、两处定位、供电估算，页面错误 0 |
| `node scripts/desktop-smoke.mjs --launcher` | 通过 | 经 start-desktop.bat 实际启动同一版本，页面错误 0 |
| `npm run ext:status` | 查询通过，版本不一致 | 后台索引找到同 UUID 扩展，启用版本 0.5.0，已构建 1.5.0 |
| `npm run test:live-eda` | 6/6 | 仅格式及确定性逻辑基线，本组不调用 DRC |
| `npm run test:live-eda -- --live-drc --out tmp/v15-live-eda.json` | 6/6 | 真实 PCB_Drc，6 组源输入未改动 |
| `npm run test:live-agent` | 2/2 | 脚本模型，真实缩边、移孔、归档、原生读回与过期哈希拒绝 |
| `npm run test:live-studio` | 1/1 | 浏览器手势、原生 DRC、ZIP、选区及打包面板联动 |
| `npm run test:live-electrical` | 1/1 | Qwen、Chrome、真实同网连接 2→0，带线移动 0→0 |
| `npm run test:release-routing` | 5/5 | 过孔 2→0、铺铜 2→0、线对 4→0、悬空回滚 3→3、跟随走线 2→2 |
| `npm run test:release-production` | 1/1 | 样板原生 Gerber、BOM、贴片坐标、校验及 DRC，无下单 |
| `npm run test:complex` | 9/9 | 多层布线、真实只读源、模拟失败恢复、真机 DRC 47→45，新增 0、双过孔回读和 OBJ |
| `npm run test:live-layout` | 1/1 | 供电建议、单网隔离加粗、后台重开、归档复读 |
| `npm run test:live-schematic` | 1/1 | 真机双格式回读、人为互换引脚、无独立图纸时拒绝 |
| `node --test benchmarks/live-linked.mjs` | 1/1 | 显式选择有原理图的真实项目，隔离副本原生取网表，6 文件哈希一致 |
| `node --test benchmarks/complex-assembly-e2e.mjs` | 1/1 | JLC_TEST_NATIVE_3D=1，浏览器本地库、原生材质、换色、缓存首次及命中 |
| `npm run test:live-quiet` | 1/1 | Win32 采样 80 次，未出现新主窗口，前台句柄和会话前后一致 |
| `npm run test:live-qwen` | 5/5 | 真实 0.5B 模型、孔径问答、布线建议、晶振证据、受保护修改及真实 DRC |
| `npm run test:live-joint` | 2/2 | Codex 账号两次请求完成一次合成工具交互，再与 Qwen 独立给出优先项 |
| `node --test --test-name-pattern=loopback benchmarks/live-llm-compat.mjs` | 7/7 | 仅本机模拟中转，含推理字段续传、401 脱敏、429/503 重试和几何拦截 |
| `npm run eval:models -- --provider mock --model deterministic-reference-v1` | 5/5 | 离线确定性基线，安全修复、高风险拦截、恢复完整率均为 1 |
| `npm run eval:layout -- --models local-qwen,local-qwen-1.5b` | 各 8/8 | 工具辅助后的答案，原始模型结果见下文 |

联合审查真实浏览器回归覆盖 1600、1440、760 px，页面横向溢出均为 0 px。打包面板在 1180、760 px 常规检查通过，390 px 绑定与失效交互另测。SSE 测试使用本机 HTTP 服务，阻塞第二段直到页面显示第一段，确认追加文本不作为 HTML 执行，模型推理内容不进入正文。另有逐字节中文、表情、工具参数分片、截断和取消测试。

## 真机 DRC 基准

| 场景 | 结果 | 之前 → 之后 | 原件 |
| --- | --- | --- | --- |
| pro-datum-repair | 隔离副本通过 | 0 → 0 | 未变 |
| pro-datum-rounded-repair | 隔离副本通过 | 1 → 1 | 未变 |
| four-layer-inner-safe | 隔离副本通过 | 24 → 24 | 未变 |
| four-layer-inner-conflict | 内层净距约 0.0984 mm，写前拦截 | 基线 24，未生成改后快照 | 未变 |
| RevC-test-hole-0p8mm | 隔离副本通过 | 0 → 0 | 未变 |
| RevC-test-net | 连接约束拦截 | 没有进入 DRC | 未变 |

单电源网另测 VCC_SAFE。在 0.81 A 假设下，建议加粗到 0.40 mm，实际从 0.2032 mm 改为 0.40 mm。最高单段估算压降 10.329056 → 5.247138 mV。铜距、格式、几何与真机 DRC 均通过，原有 1 条违例保留，新增 0。关闭后台会话、解包并重读后线宽一致，原件 SHA-256 不变。压降数值来自直流模型，未做实体板测量、交流阻抗或动态电源完整性仿真。

## 原理图、模型和三维实测

**独立原理图**　真实只读样本有 1 页原理图、25 个器件。首次发现 USB 外壳焊脚同号重复。修复后归并 3 条同号同网记录，70 个逻辑引脚全部一致，差异 0。跨网重复引脚仍拒绝。原件仅作读取与哈希核对，EDA 打开位于临时目录的工程副本。另用仓库 MCU 样板验证 PCB 导出与反读格式，Protel2 对应 34 个已连接引脚，嘉立创 JSON 对应 87 个含空网引脚。人为互换晶振脚后准确报告两条差异。后者只证明格式兼容。

**模型能力**　本机 Qwen2.5 0.5B 与 1.5B 的原始分类分别为 6/8、8/8。约束分类结合工具证据后均为 8/8。0.5B 孔径问答实际返回两个文本增量。Codex CLI 0.177.1 使用已登录账号，指定 gpt-6.3-astra，在合成数据上先请求 review_pcb_layout，再复述 U7.11 的 CLK_IN 与 CLK_OUT 差异。另一例只发送四项匿名计数，Qwen 1.5B 与 Codex 都建议先核对原理图。这两例不构成强模型综合评分。未向模型发送个人工程。未对 DeepSeek、Gemini 或收费中转站作在线验收。CLI 当前显示步骤与最终整段正文，HTTP 流式服务和本机 Qwen 普通问答支持增量显示。

**装配**　真机导出 638684 字节，19421 个三角面，27 组材质。浏览器先载入本地测试网格，验证 6 件本地文件、3 件精细估算、3 件通用估算，随后切换到原生整板。网格夹具用于验证模型匹配机制，未宣称是厂商模型。板面允许切换阻焊色预览，几何证据仍然独立。原生整板可能包含自动生成的外形。

## 交付和限制

- 客户端旧版与新包分开核验。未操作用户窗口或改写客户端扩展目录。由用户在专业版「高级 → 扩展管理器」导入新版后再运行 `npm run ext:status`。打包面板与真实后台联动已验证，尚未在客户端内加载新版扩展。
- 旧版桌面正在使用导致初次原位替换遇到 EBUSY。改用版本目录并修复 Windows 启动标记的换行兼容问题。重测 EXE 与批处理均返回 1.5.0。此前运行中的客户端保持原状。使用新版请保留整个目录。
- 静默用例未遇到已打开的嘉立创前台用户图页，已核对无新窗口、会话清理和前台句柄稳定。现有前台工程持续编辑场景未实测。
- 公开报告仅保留样板截图和匿名数字。私人项目、凭证、原始导出及临时日志均不纳入交付源码。
- 扩展包 SHA-256 为 `0c4250ddb84b099057d55c9d6cb170ba1c50552f9a9d2a4b08f41b9d5b5b9810`。
- Windows 主程序 SHA-256 为 `ec4ab5bd768c11b5aa5768faabe122ccd007ebb17718c8280cff4b5c608bbe7e`。此值仅覆盖 EXE，资源版本由应用回读及源码文件比对另行核实。
