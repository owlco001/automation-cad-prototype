# AutomationCAD 下一会话交接

更新时间：2026-12-08（**R15：空几何导出 fail-closed 已落地；真实内核定向测试 28/28 通过**）
仓库 `owlco001/automation-cad-prototype`；工作目录 `/root/workspace/automation-cad-audit-main`

> 这是**短摘要**：只写「现在什么状态、下一步做什么」。
> 本轮全文 → [docs/desktop/R15-EMPTY-GEOMETRY-FAIL-CLOSED.md](docs/desktop/R15-EMPTY-GEOMETRY-FAIL-CLOSED.md)（R15 能力合同 + 真实回归读数 + 边界）；上一轮 → [R14-EXPORT-FAIL-CLOSED.md](docs/desktop/R14-EXPORT-FAIL-CLOSED.md)。
> 上一轮更早资料 → [R13-ITERATION.md](docs/desktop/R13-ITERATION.md) / [R13-ACCEPTANCE.md](docs/desktop/R13-ACCEPTANCE.md)；通道与归零决策 → [R11-CHANNEL-SWEEP.md](docs/desktop/R11-CHANNEL-SWEEP.md)。

## 现状（截至本文件写入）

- **本轮范围**：R15 空几何导出 fail-closed。`spike/build123d/app.py` 新增 `_require_solid_geometry(shape, stage, fmt, part_id, part_index)`，制造 STEP/STL 和逐件 STL 导出前必须满足 `solids > 0` 且 `volume` 为有限正数；失败沿既有 `try → rmtree → 400`，响应无 `files`。R14 的实际文件存在/`size > 0` 检查仍保留。
- **本轮改动**：源码 `app.py`、行为测试 `identity-export.test.mjs`、R15 专项文档 `docs/desktop/R15-EMPTY-GEOMETRY-FAIL-CLOSED.md`、本交接文件；`.claude/migration/audit-fixes/` 控制面同步记录见最新决策与 handoff。
- **真实证据**：空 fixture `box 10×10×10 + slot 100×100` 先由底层导出器证明 `solids=0`、`volume=0` 仍能写出非空 STEP，再经 HTTP `/build` 得 `400`、`ok:false`、错误点名 `solids=0`、无 `files`、构建目录清理；定向 identity-export **28/28 pass、0 skip、0 fail**。
- **审查边界**：独立对抗审查的 R14 结论仍有效；R15 只证明实体/体积门禁，不证明拓扑有效、可制造、通道可行或发布可交付。
- **分支基点**：`81a16eb` 记录 R14 文档；R15 交付后的实际 SHA 以 `git rev-parse HEAD` 和远端 readback 为准。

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

1. `git status -sb` / `git log --oneline -5`：确认当前分支与远端功能分支同步，且无未提交变更。
2. 检查 `fix-audit-findings` 的 GitHub Actions run；只认 `headSha == 当前交付 HEAD` 的同一 run，按 job 级读回。本机测试与构建通过不等于 CI 通过。
3. 若同 SHA CI 通过，记录回执在仓库外 scratch；不为记 CI 再推一笔。若未通过，先定位失败并保持不合入 `main`。
4. 持续后续欠账：成功 temp 生命周期 → 通道拍板（405 → 0，需机构决策）→ 结构/安全/电气/PLC → Windows 安装包、硬件和真实发布验证 → 逐实体拓扑身份。

## 登记项（本轮仍不修）

1. **成功 temp 生命周期未回收**：需协议层 `outDir`/`release`，不许用自动删除历史 temp 凑结论。
2. **`hasFiles` 断言比「`files` 键缺失」松一档**：实测响应无 `files` 键，但测试可再收紧为键存在性断言。
3. **逐件「第 2 件为空」未入套件**：人工探针已证路径正确；R15 已对每个逐件 STL 导出前做实体/体积门禁。
4. **`spike/cadquery/app.py` 同型裸 `getsize`** 未接入 desktop，不得说「全仓已 fail-closed」。
5. **`exists` 对目录会误判**：导出函数不造目录，风险暂低。
6. **通道、结构、安全、电气、PLC、Windows/硬件/Release**：不因 R15 定向测试通过而获得新证据。

## 结论限制（任何一轮都不许越过）

1. **不是完整几何有效/可制造证明**：R14 覆盖文件存在且 `size>0`，R15 另加 `solids>0` 且有限正体积；这些条件仍不蕴含拓扑、尺寸、公差或工艺合格。
2. **不是拓扑等价**：identity STEP 是另一次导出，件号/计数/±1 mm 包络对上只等于导出侧身份齐全。
3. **不是通道/结构可行**：`feasible=false`、`sweep` 405 fail、`structure.accepted:false` 未变；无安装包、无 Release。
4. **不是性能已修**：R13 的 `5.01x` 性能失败仍根因未定，本轮未动该用例。
5. **本机 ≠ CI**：只认同 SHA run；`doctor:sidecar` 不在 CI；不预写 CI 结果与最终 SHA。

## 文档与 KB / 安全

- R14/R15 专项文档与本 handoff 均不在 `desktop/src/agent/kb/index.ts` 的 `KB_DOC_FILES`（13 份业务文档）中；本轮文档更新不需要 `kb:build`。
- 不删除/覆盖 `/tmp/automationcad-pv-buffer-live`、`/tmp/automationcad-pv-buffer-iter`；不把其中密钥复制进仓库或文档。
- 失败点用例自建隔离 `TMPDIR`；不要指向共享目录，否则残留会让 `newDirs:[]` 变成噪声。
