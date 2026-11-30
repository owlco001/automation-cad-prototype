# R14：内核导出空文件 fail-closed

> 日期：2026-11-30；仓库 `/tmp/automation-cad-prototype`；HEAD `ae85fe8`（本轮起点）。
> 范围只有 **A：内核导出空文件 fail-closed**（总管裁定，见 `scratch/cad-r14-task-contract.md`）。B（成功路径临时产物回收）与 C（项目保存）经复测不纳入：项目保存侧已有 `size===0` 校验；成功 temp 需协议层 `outDir`/`release`。
> 受验改动 2 文件：`spike/build123d/app.py`（+32/−5）、`desktop/test/parametric/identity-export.test.mjs`（+62/−8）；无其它代码/测试/配置改动，本轮文档收口不改代码。
> 一页读数 → 本文 §3/§4；上一轮 → [R13-ITERATION.md](R13-ITERATION.md) / [R13-ACCEPTANCE.md](R13-ACCEPTANCE.md)；下一步 → [`HANDOFF-NEXT-SESSION.md`](../../HANDOFF-NEXT-SESSION.md)。

## 0. 一句话

OCCT/build123d 在退化几何上会「写文件成功但 0 字节」，旧实现把 `getsize=0` 原样写进回执，调用方拿到 `200 ok:true` + `bytes:0`。R14 把四处导出统一到 `_require_export()`：**文件必须存在且 `size>0`**，否则抛 `ValueError`，走既有 `except` → `rmtree` → **400**，响应**没有 `files`**。

## 1. 能力合同

| 位置 | 行为 |
|---|---|
| `spike/build123d/app.py:276-301` | 新增 `_require_export(path, stage, fmt, part_id=None, part_index=None) -> int`：`exists and size>0` 才返回字节数；否则 `ValueError`。文案含**阶段 + 格式**、`第 N 件「id」`（逐件）或 `「id」`、`导出后是空文件（0 字节）` / `导出后文件不存在`、路径、中文处置建议 |
| `app.py:491-492` | 制造导出循环：`export_step` / `export_stl` 之后调用 `_require_export(path, "制造导出", fmt.upper())`，**先判后填** `files[fmt].bytes`，不产生半份条目 |
| `app.py:503-507` | 逐件 STL：`_require_export(part_path, "逐件导出", "STL", part_id=raw_id, part_index=index+1)`，报错点名「第 N 件「id」」 |
| `app.py:332` | identity STEP：原内联 `getsize + size<=0` 改为同一 helper（`"identity 导出", "STEP"`），**判据语义不变**（存在且 >0），仍返回同一 `size` 供 `bytes` 与回读 |
| `app.py:482-537` | 四处都在既有 `try` 内：异常 → `shutil.rmtree(outdir, ignore_errors=True)` → 统一 400 `{ok:false, error, trace}`，**无 `files` 键** |
| 成功路径 | 响应结构、`bytes`/`ms`、默认 `exports` 回退、既有入口 400 文案未改；`files` 保留在 `b123d-build-*` 供客户端取件（不清理，见 §7-2） |

## 2. 失败语义表（实测）

| 场景 | 判据 | 响应 | `files` | 构建目录 | 文案要点 |
|---|---|---|---|---|---|
| 制造 STEP 写 0 字节 | `size<=0` | **400** `ok:false` | 无 `files` 键 | 建后删（`rmtree` 命中 `existed:true`） | `制造导出 STEP 失败：导出后是空文件（0 字节）` |
| 制造 STL 写 0 字节 | `size<=0` | **400** | 无 | 删；**已写好的 29537 B `part.step` 同删** | `制造导出 STL 失败…` |
| 逐件 STL 第 1 件 0 字节 | `size<=0` | **400** | 无 | 删 | `逐件导出 STL 失败：第 1 件「tower-post-01」…` |
| 逐件 STL 第 2 件 0 字节 | `size<=0` | **400** | 无 | 删；第 1 件已成功 | `第 2 件「lift-chain-01」…02-lift-chain-01.stl`（序号/件号指向正确） |
| 文件不存在但导出未抛错 | `exists=false` | **400** | 无 | 删（`leftover:[]`） | `…失败：导出后文件不存在：…`（STEP/STL 两例均验） |
| identity STEP 0 字节 | `size<=0` | **400** | 无 | 删 | `identity 导出 STEP 失败：导出后是空文件（0 字节）`（判据不变，文案随 helper 统一） |
| identity 导出抛错 | 异常 | **400** | 无 | 删 | 原异常原文（未包装） |
| 入口校验（缺 instances / 非法件号） | 既有 | **400** | 无 | — | 逐字未变 |
| 成功路径 | `size>0` | **200** `ok:true` | `step/stl/parts/identity` | 保留 | `bytes == 盘上实际字节`（实测 29537/1284/684/48411） |

- 探针同时确认 `tokenLeaked=false`（含 `trace` 字段整体扫描）。

## 3. 本机读数（已实跑）

| 项 | 读数 | 日志 |
|---|---|---|
| `npx tsc --noEmit` | **exit 0**，无诊断输出（日志仅 npm 版本通知） | `scratch/cad-r14-baseline/tsc2.log` |
| 定向 `identity-export`（真内核 0.13.0） | **27 / 27 pass / 0 fail / 0 skip**（24→27），7,159.1 ms | `scratch/cad-r14-baseline/targeted2.log`；审查复跑 `scratch/cad-r14-review/review-test.log` |
| `npm run test:focused` | **431 / 431 pass / 0 skip**，15,473.6 ms | `scratch/cad-r14-baseline/focused.log` |
| 全量 `npm test` | **3837 tests / 3834 pass / 3 skip / 0 fail / 0 todo**，72,534.8 ms；对比 R13 3834 **+3**（新增三条 0 字节用例），3 个 skip 沿用 R12/R13 环境缺失解释 | `scratch/cad-r14-baseline/full.log` |

## 4. 业务门禁 8 条（串行，raw exit 全 0）

| # | 命令 | 读数 | 日志 |
|---|---|---|---|
| 1 | `npm run verify:step` | **7/7**；85 件 / 1,930,477 B / 36,277 实体 / 27 solids / 613 面 / 6000×1495×930 MM | `01-verify-step.log` |
| 2 | `verify-step-tower --levels 16 --require-full --json` | **27/27**，`ok:true`；146 件、identity 146/146、150 solids / 150 mesh、unionΔ 0/0/0、bboxMaxΔ 0.182 mm、pollution 0；2,301,982 B / 43,376 实体 | `02-tower-16.jsonl` |
| 3 | 同脚本 `--levels 8` | **20/20**，`ok:true`；90 件、94 solids；1,622,322 B / 30,502 实体 | `03-tower-8.jsonl` |
| 4 | `npm run eval:tasks -- --require-full` | **13/13**、skipped 0、degraded false | `04-eval-tasks.log` |
| 5 | `npm run build:ext` | exit 0；vite **303 modules**、extension **2,946,989 B**（gzip 922,141）、wasm **7,604,031 B** | `05-build-ext.log` |
| 6 | `npm run smoke` | **`SMOKE_OK`**；102 条 `SMOKE_*_OK`；4 条 SKIP（placeholder dims `no-webgl` / parametric sidecar / parametric UI / drawings UI）；SwiftShader 软渲染；`DESIGN_VIEWPORT_FALLBACK unavailable`、`CANVAS_PIP unavailable` | `06-smoke.log` |
| 7 | `npm run regen:pv-buffer` | `ok=true checks=64 failed=0`；**盘上复查**：`modelClaim{slots:8,aligned:true}`、`productClaim{slots:16,aligned:false,saveReloadCovered:false}` | `07-regen-pv-buffer.log`、`07-report-assert.json` |
| 8 | `npm run doctor:sidecar -- --json` | dry-run：`scanned=322`、`sidecars=0`、**`killed=0`**（**不在 CI**） | `08-doctor-sidecar.log` |

- 汇总：`scratch/cad-r14-final/gates-summary.json`（8 条 `exit` 全 0）。
- **本轮未重跑 `verify:channel`**：8 条清单里没有它，所有日志都不含 `feasible` 字段；`feasible=false` 沿用 R11/R13 既有证据，**不得写成「通道已验」**。

## 5. 独立对抗审查（只读）

- 结论：**通过，0 P0 / 0 P1**，P2 登记 6 项（§7）。证据 `scratch/cad-r14-review.md`。
- 亲跑探针（真 HTTP `/build`，注入 0 字节/不写文件，包 `shutil.rmtree` 记录落盘与残留）：
  - 三种 0 字节（制造 STEP / 制造 STL / 逐件 STL）与「文件不存在」均 **400**、无 `files`、目录建后删；
  - 制造 STL 失败时**已写好的 29537 B `part.step` 同删**（不是只删空文件）；
  - 逐件第 2 件为空时**点名第 2 件**，第 1 件已成功；
  - 成功路径 **200** 且每个 `bytes` == 盘上实际字节；`token` 未泄漏。
- 负向自证（隔离副本）：helper 退化为裸 `getsize` → **4 红 / 23 绿**（只有四条 0 字节断言红，无误伤）。

## 6. 边界（不许读宽）

- **不声称几何非空 / 可制造**：判据只覆盖 `size<=0` 与文件不存在；`size>0` 不蕴含几何非空（§7-1 的空几何 STEP 仍 3,107 B）。
- **不声称拓扑等价**：identity STEP 仍是另一次导出，件号/计数/±1 mm 包络对上只等于导出侧身份齐全（R12 边界原样有效）。
- **不声称通道/结构可行**：`feasible=false`、`sweep` 405 步 fail、`structure.accepted:false`、IO `null` 均未变；本轮未跑 `verify:channel`。
- **不声称可交付**：无安装包、无 Release。
- **不声称性能已修**：R13 的 `5.01x` 性能用例失败仍**根因未定**，本轮未改该用例，不许写「已修复」。
- **本机 ≠ CI**：CI 只认 `headSha == 交付 HEAD` 的同一 run，按 job 级读；本轮不预写 CI 结果与最终 SHA。`doctor:sidecar` 不在 CI。

## 7. 登记项（本轮不修）

1. **空几何 STEP 仍非空**：`box 10×10×10 + slot{100,100}` 切空后，`exports:["step"]` / 无 `perPart` 仍 **200 `ok:true` + step 3,107 B**（`stats.solids:0` 已暴露）。→ **R15** 按 `solids`/`volume` 或 STEP 回读计数 fail-closed。
2. **成功 temp 生命周期未回收**：每次成功留 1 个 `b123d-build-*`；需协议层 `outDir`/`release`，不许用「自动删历史 temp」凑结论。
3. **`hasFiles` 断言比合同松一档**：驱动用 `bool(body.get("files"))`，`files:{}` 也会过；实测响应**没有 `files` 键**，无线上缺陷。改断言会作废本轮全量证据，登记。
4. **逐件「第 2 件为空」未入套件**：人工探针已证路径正确，套件只钉第 1 件；补用例可钉死「已写过部分产物后失败」。
5. **兄弟 sidecar 同型裸 `getsize`**：`spike/cadquery/app.py:127`，未接入 desktop；不得说「全仓已 fail-closed」。
6. **`exists` 对目录会误判**：`getsize` 对目录返回 4096>0 会被判成功；导出函数不造目录，风险可忽略。

## 8. 复跑命令

```bash
cd /tmp/automation-cad-prototype/desktop
export AUTOMATIONCAD_PYTHON=/root/.venvs/b123d/bin/python
export TMPDIR=/root/.hermes/cache/scratch

# 定向：真内核，期望 27/27、0 skip
node --test test/parametric/identity-export.test.mjs

# 类型 + 常用面
npx tsc --noEmit
npm run test:focused
timeout -k 15 900 npm test        # 期望 3837 / 3834 pass / 3 skip / 0 fail

# 业务门禁（逐条跑，别合成一行）
npm run verify:step
npm run verify:step-tower -- --levels 16 --require-full
npm run verify:step-tower -- --levels 8 --require-full
npm run eval:tasks -- --require-full
npm run build:ext
npm run smoke
npm run regen:pv-buffer -- --user-data <隔离目录>
npm run doctor:sidecar -- --json   # 不在 CI，dry-run
```

- 第 8 条若输出 `PV_REGEN_RESULT`，仍须**重读盘上 `report.json`**（`07-report-assert.json` 的做法），不要以 stdout 代替落盘复核。
- 需要再验 CI 形状时：`featuretree-geometry` job 的内核 identity-export 步骤（独立 TAP + 结构校验器），本机替身 venv ≠ 远端 CI。

## 9. 证据路径

| 目录/文件 | 内容 |
|---|---|
| `scratch/cad-r14-final/` | 8 条门禁日志 + `.exit`、`gates-summary.json`、`07-report-assert.json`、`cad-r14-acceptance.md` |
| `scratch/cad-r14-baseline/` | `tsc2.log`、`targeted2.log`（27/27）、`focused.log`（431）、`full.log`（3837） |
| `scratch/cad-r14-review.md` + `scratch/cad-r14-review/` | 对抗审查、`probe.py`/`probe-out.json`、`neg1*.log`、`neg2.log` |
| `scratch/cad-r14-task-contract.md`、`scratch/cad-r14-a.md` | 合同与实现自报 |

`scratch/` 永不提交。

## 10. 文档 / KB

- 本文与 `R13-ITERATION.md`、`R13-ACCEPTANCE.md`、`PV-BUFFER-ITERATION-HANDOFF.md`、`HANDOFF-NEXT-SESSION.md` **都不在 `KB_DOC_FILES`**（`desktop/src/agent/kb/index.ts`，13 份）→ 改本文**不需要** `kb:build`，统计不变。
