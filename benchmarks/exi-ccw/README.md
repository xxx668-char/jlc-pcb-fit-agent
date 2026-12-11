# EXI‑CCW 开源工程复测

规则和校验表引用上游提交 `a35a24cb10e275b48dc703855d079d3b65c988f6`。项目受 TAPR OHL 1.0 许可约束，PCB 和 STL 可从上游取得。[上游完整快照](https://github.com/circinusX1/exi-ccw/archive/a35a24cb10e275b48dc703855d079d3b65c988f6.zip) · [上游许可](https://github.com/circinusX1/exi-ccw/blob/a35a24cb10e275b48dc703855d079d3b65c988f6/LICENSE)

| 在插件中选择 | 上游原始文件 |
|---|---|
| 旧版 PCB | [VERSION-4.json](https://raw.githubusercontent.com/circinusX1/exi-ccw/a35a24cb10e275b48dc703855d079d3b65c988f6/EasyEDA/6coils-blue-v3/VERSION-4.json) |
| 新版 PCB | [EXI-6-routed-v5-round.json](https://raw.githubusercontent.com/circinusX1/exi-ccw/a35a24cb10e275b48dc703855d079d3b65c988f6/EasyEDA/6coils-blue-v3/EXI-6-routed-v5-round.json) |
| 常规外壳 | [6-EXI-NORMAL.stl](https://raw.githubusercontent.com/circinusX1/exi-ccw/a35a24cb10e275b48dc703855d079d3b65c988f6/3d/6-EXI-NORMAL.stl) |
| 旧外壳 | [EXI-6-FINAL.stl](https://raw.githubusercontent.com/circinusX1/exi-ccw/a35a24cb10e275b48dc703855d079d3b65c988f6/3d/old/EXI-6-FINAL.stl) |

选择常规壳时导入 `normal-case.json`，选择旧壳时导入 `old-case.json`。常规壳下新版最小余量 0.33157 mm，结论为通过。旧壳下新版最小余量 0.03157 mm，低于 0.10 mm 限值。可比对 [`sources.json`](sources.json) 中的 SHA-256 与报告中的校验值。
