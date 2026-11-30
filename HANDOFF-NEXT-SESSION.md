# AutomationCAD 下一会话交接

更新时间：2026-11-30（**R14：内核导出 0 字节 fail-closed 已落地；本机门禁与独立对抗审查通过；CI 按仓库外同 SHA 回执实查**）
仓库 `owlco001/automation-cad-prototype`；工作目录 `/tmp/automation-cad-prototype`

> 这是**短摘要**：只写「现在什么状态、下一步做什么」。
> 本轮全文 → [docs/desktop/R14-EXPORT-FAIL-CLOSED.md](docs/desktop/R14-EXPORT-FAIL-CLOSED.md)（能力合同 + 失败语义表 + 读数 + 边界 + 登记项 + 复跑命令）；一页读数同文 §3/§4。
> 上一轮 → [R13-ITERATION.md](docs/desktop/R13-ITERATION.md) / [R13-ACCEPTANCE.md](docs/desktop/R13-ACCEPTANCE.md)；通道与归零决策 → [R11-CHANNEL-SWEEP.md](docs/desktop/R11-CHANNEL-SWEEP.md)。

## 现状（截至本文件写入）

- **本轮范围只有 A**：内核导出空文件必须 fail-closed。B（成功 temp 回收）与 C（项目保存）经复测不纳入（保存侧已有 0 字节校验；temp 需协议层 `outDir`/`release`）。
- **改动 2 文件**：`spike/build123d/app.py` 新增 `_require_export(path, stage, fmt, part_id, part_index)`（`:276-301`），要求**存在且 `size>0`**，接入制造 STEP/STL（`:491`）、逐件 STL（`:503`，报错点名「第 N 件「id」」）、identity STEP（`:332`，语义不变）；失败走既有 `try → rmtree → 400`，响应**无 `files`**。测试 `identity-export.test.mjs` **24→27**（R13 那条「制造 0 字节仍 200」的现状断言改为期望 400，不是删除）。
- **审查**：独立对抗审查**通过，0 P0 / 0 P1**，P2 登记 6 项（下方「登记项」）。探针亲证三种 0 字节与文件不存在均 400、无 files、目录建后删（已写好的 29,537 B `part.step` 同删）、逐件第 2 件点名正确、成功路径 200 且 `bytes == 实盘`、token 未泄漏；负向自证裸 `getsize` → **4 红 / 23 绿**。
- **基线**：HEAD `ae85fe8`；工作区另有 `README.md` 测试计数改动（总管改的 3834→3837、3831→3834，非本轮代码）。交付 HEAD / 推送 / CI 以 Git 与仓库外 readback 为准。

## 已实跑读数（本机、同树串行；日志 `scratch/cad-r14-*`）

| 项 | 结果 | 日志 |
|---|---|---|
| `npx tsc --noEmit` | **exit 0**，无诊断 | `cad-r14-baseline/tsc2.log` |
| 定向 `identity-export` | **27 / 27**，0 skip，真内核 0.13.0 | `cad-r14-baseline/targeted2.log` |
| `test:focused` | **431 / 431**，0 skip | `cad-r14-baseline/focused.log` |
| 全量 `npm test` | **3837 tests / 3834 pass / 3 skip / 0 fail**，72,534.8 ms；对比 R13 3834 **+3** | `cad-r14-baseline/full.log` |
| `verify:step` | **7 / 7**；85 件 / 1,930,477 B / 36,277 实体 / 27 solids / 613 面 / 6000×1495×930 | `cad-r14-final/01-verify-step.log` |
| tower 16 / 8 | **27 / 27**（146 件、identity 146/146、150 solids/mesh、unionΔ 0、pollution 0）/ **20 / 20**（90 件、94 solids） | `02-tower-16.jsonl` / `03-tower-8.jsonl` |
| `eval` / `build:ext` / `smoke` | **13/13**（skipped 0、degraded false）/ exit 0（vite 303 modules、ext 2,946,989 B、wasm 7,604,031 B）/ `SMOKE_OK`（102 条 OK、4 SKIP、SwiftShader、viewport/PIP unavailable） | `04`–`06` 日志 |
| `regen` / `doctor` | `ok=true checks=64`（`modelClaim 8/true`、`productClaim 16/false`、`saveReloadCovered:false`）/ dry-run `scanned=322 killed=0`（**不在 CI**） | `07`、`08` 日志 |

- 8 条业务门禁 raw exit 全 0，汇总 `cad-r14-final/gates-summary.json`。
- **本轮未跑 `verify:channel`**：`feasible=false` 沿用既有轮次，不是本轮实测，不得写「通道已验」。

## 下一步（按顺序）

1. 先读 `docs/desktop/R14-EXPORT-FAIL-CLOSED.md` §1/§2/§6/§7；再读 R13 文档里带「R14 已修」标注的现状句，别把 R13 的历史审查章节当现状。
2. `git status -sb` / `git log --oneline -5`：确认交付 HEAD 与远端 SHA。**不要 `git checkout --`、不要 `git stash`、不要 amend**。
3. 若还要改源码/测试：按 R14 文档 §8 同树串行重跑（定向 identity-export → tsc → focused → 全量 → 8 条门禁 → regen → doctor），不复用旧树结果。
4. 按白名单**逐个** `git add`（app.py、identity-export.test.mjs、本轮 4 份文档、README 计数），**`git add -A` 禁用**，`scratch/` 永不提交，提交后 `git diff --check` 无输出。
5. 推送后找 `headSha == HEAD` 的同一 run，按 job 级读；回执写仓库外 `scratch/FINAL-RECEIPT.json`，不为记录 CI 再推一笔。
6. 然后才是老欠账：**R15 空几何判据**（按 solids/volume 或 STEP 回读，见登记项 1）→ 通道**拍板**（405 → 0，需机构决策）→ 结构/安全/电气/PLC → 成功 temp 生命周期 → 逐实体拓扑身份（D）。

## 登记项（本轮不修，勿当已验证）

1. **空几何 STEP 仍 3,107 B 非空**：`step-only` / `perPart:false` 仍 200（`stats.solids:0` 已暴露）→ R15 按 `solids`/`volume` 或 STEP 回读计数 fail-closed。
2. **成功 temp 生命周期未回收**：需协议层 `outDir`/`release`。
3. **`hasFiles` 断言比「`files` 键缺失」松一档**（实测响应无 `files` 键，无线上缺陷）。
4. **逐件「第 2 件为空」未入套件**：人工探针已证路径正确。
5. **`spike/cadquery/app.py` 同型裸 `getsize`** 未接入 desktop，不得说「全仓已 fail-closed」。
6. **`exists` 对目录会误判**：导出函数不造目录，风险可忽略。

## 结论限制（任何一轮都不许越过）

1. **不是几何非空/可制造**：判据只覆盖 `size<=0` 与文件不存在，`size>0` 不蕴含几何有效。
2. **不是拓扑等价**：identity STEP 是另一次导出，件号/计数/±1 mm 包络对上只等于导出侧身份齐全。
3. **不是通道/结构可行**：`feasible=false`、`sweep` 405 fail、`structure.accepted:false` 未变；无安装包、无 Release。
4. **不是性能已修**：R13 的 `5.01x` 性能失败仍根因未定，本轮未动该用例。
5. **本机 ≠ CI**：只认同 SHA run；`doctor:sidecar` 不在 CI；不预写 CI 结果与最终 SHA。

## 文档与 KB / 安全

- 本轮 5 份文档（`R14-EXPORT-FAIL-CLOSED.md`、`HANDOFF-NEXT-SESSION.md`、`R13-ITERATION.md`、`R13-ACCEPTANCE.md`、`PV-BUFFER-ITERATION-HANDOFF.md`）**都不在 `KB_DOC_FILES`**（`desktop/src/agent/kb/index.ts`，13 份）→ 改动**不需要** `kb:build`。
- 不删除/覆盖 `/tmp/automationcad-pv-buffer-live`、`/tmp/automationcad-pv-buffer-iter`；不把其中密钥复制进仓库或文档。
- 失败点用例自建隔离 `TMPDIR`；不要指向共享目录，否则残留会让 `newDirs:[]` 变成噪声。
