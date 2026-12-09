# Handoff — audited fixes

## Changed
- FeatureTree now serializes per-document writes, persists candidate state before publication, isolates geometry revisions, recovers legacy undo data, and uses persisted undo/redo checkpoints.
- Added transaction and geometry publication regressions in `featuretree-service/transaction-tests.mjs`; CI runs them.
- Domain fixes: strict cost placement/finite totals, flat MQTT station normalization, complete package search, pre-commit package hash verification, and collision-count-safe layout advice.
- Agent fixes: per-request approval queue, cancellation/unknown write outcome records with bounded dedupe, origin-bound LLM credentials, maxToolCalls preservation, and MCP resource/status wiring.
- CI material gate now creates the current transfer screenshot in RUNNER_TEMP and checks only that artifact; added negative/auth regressions.

## Latest: FeatureTree lightweight reads
- `GET /v1/tree?includeHistory=0` returns the same tree without cloning the audit history, marked `historyOmitted:true`; default responses are unchanged.
- `GET /v1/revisions?limit=&offset=` pages history (`total/offset/limit/entries/nextOffset`); no params keeps the original full array; invalid params are 422.
- Measured at 1000 edits: full envelope 182,075 B → light 302 B (99.8% smaller); a 50-entry page is 9,045 B.
- New behaviour test `history-read-tests.mjs` (7 cases) plus all existing FeatureTree acceptance (transaction/storage/store/HTTP 35/MCP/multi-doc/persistence) pass.

## Latest: chunk migration ratchet
- `desktop/modules/bundled-allowlist.json` records optional modules still inside the core bundle. `npm run modules:verify` now fails when an optional module is neither chunked nor allowlisted, when an allowlisted module disappears, or when an already-chunked module is still listed. It also prints `MODULE_CHUNKS_PROGRESS chunked=1/12 stillInCore=11`.
- Guarded by `test/modules/bundled-allowlist.test.mjs`; full suite passes with no owned-process survivors.

## Latest: first module moved to a chunk (drawings.techdraw)
- The renderer UI of `drawings.techdraw` is no longer statically imported by `extension.ts`; it ships as `dist/modules/drawings.techdraw.js` and is loaded on first mount of the parametric drawer through the verified loader.
- Delivery path: preload `window.desktop.moduleChunks` -> main `modules:manifest` / `modules:chunk` (trusted main-window main-frame only, ids from the manifest only) -> `ModuleChunkReader` verifies bytes+sha256 -> renderer loader re-verifies and executes a classic script that self-registers.
- Measured: core `dist/extension.js` 2,949,013 -> 2,937,823 B (gzip 922,777 -> 919,183); chunk 22,408 B. Net on-disk is slightly larger (separate bundle duplicates shared helpers); the win is 11 KB less code parsed/executed at startup and a real on-demand path.
- Guard: `modules/chunks.json` declares `coreMustNotContain` per chunk; `npm run modules:verify` fails if that marker reappears in `dist/extension.js`. Drawings UI degrades to an explicit "module not loaded (<code>)" note when the chunk is absent/disabled/incompatible.
- Tests: chunk contract 1, loader 9, manifest 4, build 4, main reader 4; full suite result recorded below.

## Latest: module chunk infrastructure
- Optional-module code can now ship as separate classic-script chunks with a manifest carrying per-file sha256/bytes. Renderer loader enforces whitelist -> module/dependency/API state -> size -> hash -> self-registration before executing; main-process reader resolves only ids from the manifest and re-verifies before handing source over.
- Production `modules/chunks.json` is empty, so no behavioural change ships yet: this slice is the pipeline plus its gates, not a migrated module.
- `npm run build:modules` builds chunks, `npm run modules:verify` gates manifest/hash consistency and is wired into CI after `build:ext`.
- Tests: manifest 4, loader 9, build 4, main-process reader 4. Full suite 3924 total / 3921 passed / 0 failed / 3 skipped, no owned-process survivors.
- Remaining (documented in `docs/desktop/MODULE-CHUNKS.md`): move the first real module out of `extension.ts`, wire the IPC/preload surface under security review, and only then measure size/startup deltas or add independent signed packages.

## Latest: broad-phase candidate filtering
- Interference/clearance now screen only candidate pairs (X-sorted sweep + at-least-two-axis penetration test for interference, all-axes-below-threshold for clearance), while enumerating in the original `i<j` order so stable-sort tie order is unchanged. <32 parts, non-finite bounds, or non-finite/non-positive thresholds fall back to full enumeration.
- Solver loops reuse identical adjacent screening results (`resolveClearance` always; `resolveConflicts` when `ignorePairs` is empty), and `buildAdvice` skips clearance for trial directions whose overlap count cannot beat the best.
- Complete ordered reports match frozen pre-change oracles on six fixtures × six thresholds; layout fingerprints match on three machines. Sparse 1000-part screening: interference 60.5 → 9.0 ms, clearance 147.5 → 1.7 ms; six-station layout 494.5 → 284.4 ms.
- Full suite: 3903 tests, 3900 passed, 0 failed, 3 skipped, 59.1 s, no owned-process survivors; `npm run build:ext` passed. Details: `BROAD-PHASE.md`.

## Latest: joints rule precomputation
- `declaredJoints` now profiles each part once (two 6-bit rule masks, sensor stem, sensor-body flag) and enumerates only parts that can be one end of a connection. First-match priority, sensor same-stem semantics, duplicate IDs and output order are unchanged; the frozen pre-optimization oracle and the pinned interference/clearance hashes both pass.
- Re-run benchmark (`allEquivalent: true`, 12 scenarios): joints matching 1000 sparse 171.6 → 0.4 ms, 1000 named dense 188.6 → 6.2 ms; end-to-end interference 1000 sparse 217.1 → 47.5 ms, named dense 361.3 → 185.4 ms. Pair enumeration remains quadratic.
- Integrated from the night run's isolated copy by porting only the joints files after review. Full suite in the main worktree: 3889 tests, 3886 passed, 0 failed, 3 skipped, no owned-process survivors; `npm run build:ext` passed.
- Details and raw data: `JOINTS-PERFORMANCE.md`, `.claude/migration/audit-fixes/baselines/joints-benchmark-2026-11-20.json`.

## Latest: interference screening
- Reused per-part bounds and extent volume in exact checks and displacement suggestions. Replaced repeated pair membership scans with one aggregation pass in existing sort order.
- Three deterministic assemblies retained identical full ordered JSON fingerprints. Local median (9 samples): 100 sparse parts 3.528 → 2.845 ms; 500 sparse parts 49.145 → 49.131 ms; 200 dense parts with 18,204 hits 112.543 → 54.484 ms. Pair enumeration is still quadratic.
- Focused geometry tests: 63/63. Supervised desktop suite: 3875 total, 3872 passed, 3 skipped, 0 failed, no owned survivors. Production build passed. Logs: `/root/workspace/automation-cad-interference-{tests,full,build}.log`.
- Release checks still pending: remote CI, Windows and real kernel/hardware acceptance. Next local benchmark: `node desktop/scripts/bench-interference.mjs`.

## Prior evidence
- Pack search iteration: loaded packs now cache normalized search text; unloading/disable/remove invalidates it. 612-part repeated-query benchmark improved p50 18.991ms to 0.498ms with equal results and ~164KiB loaded cache. Details in `PACK-SEARCH.md` and `/root/workspace/automation-cad-pack-search-benchmark-final.json`.
- Latest full desktop suite: 3872 tests, 3869 passed, 0 failed, 3 skipped; `/root/workspace/automation-cad-pack-search-full.log`.
- Render cleanup iteration: owned-process tracking includes detached/reparented sidecars; success, cancellation, launcher crash and startup timeout all passed on final built Electron with no descendants/ports left. `/root/workspace/automation-cad-cleanup-release-check.log`; details in `RENDER-CLEANUP.md`.
- Latest iteration: clearance screening about 3.1x faster in local 100/500/1000-part benchmark; enclosure drag coalesces frame renders and persists once at completion. See `INTERACTION-PERFORMANCE.md` for raw measurements, equivalence tests and default-concurrency timing fluctuation.
- Prior Agent follow-up full suite: 3853 tests, 3850 passed, 0 failed, 3 skipped; `/root/workspace/automation-cad-agent-followup-full.log`.
- Agent follow-up: caller-known MCP write IDs, cancellation/status integration, audit failure isolation, token-generation abort, bounded large-result terminal summaries; see `AGENT-FOLLOWUP.md`.
- Latest TypeScript/Vite/Electron/MCP build passed; `/root/workspace/automation-cad-pack-search-build.log`.
- Agent focused suite: 31 tests, 31 passed after removing Node strip-only parameter properties.
- Domain + material focused suite: 234 tests, 234 passed; `/root/workspace/automation-cad-fix-domain-tests-2.log`.
- FeatureTree transaction and existing acceptance all passed.
- Current transfer Electron E2E: steps=4, failed=0, 106 parts rendered/colored; all material pixel thresholds passed; `/root/workspace/automation-cad-fix-material-run-3.log`.
- Audit guard and `git diff --check` passed.

## Remaining
- GitHub Actions post-change run is complete: run `48073768831` has `headSha=a66f662146939b36ab29f2277bfc25efb2c4c567` and conclusion `success`; Electron smoke, unit, FeatureTree real geometry, Qt/OCCT, and Windows jobs all passed.
- Real Windows installer, PLC/broker hardware and B-rep kernel acceptance were not run. Material gate proves the current Electron CAD canvas pixel output, not B-rep truth.
- Full suite includes expected diagnostic stderr from negative tests; no failed assertions.

## Latest: R15 empty geometry fail-closed
- `spike/build123d/app.py` now validates final geometry before manufacturing STEP/STL and per-part STL export: at least one solid and finite positive volume. Empty or degenerate results raise into the existing cleanup path, returning `400` without `files`; R14's post-export existence/`size > 0` check remains.
- Behaviour test `desktop/test/parametric/identity-export.test.mjs` now proves the regression is not merely an empty-file case: `box 10×10×10 + slot 100×100` has `solids=0`, `volume=0`, while the underlying exporter can still write a non-empty STEP. The HTTP request is rejected, the error names `solids=0`, and the build directory is removed.
- Real build123d targeted suite: **28/28 passed, 0 failed, 0 skipped**. Syntax checks passed. R15 evidence and explicit limits: `docs/desktop/R15-EMPTY-GEOMETRY-FAIL-CLOSED.md`.
- R15 does not prove topology validity, manufacturability, channel feasibility, successful temp lifecycle, Windows packaging, hardware, or release readiness. The `spike/cadquery` sidecar remains outside this slice.

## Handoff — R15 next steps
- Local evidence is complete: real-kernel targeted test 28/28, `build:ext`, `modules:verify` (7/12 chunks) and `git diff --check` passed.
- CI verification is complete: GitHub run `48073768831` matches `headSha=a66f662146939b36ab29f2277bfc25efb2c4c567` and all jobs passed.
- Do not merge `main`, deploy, or push Gitee. Keep the remaining items below separate from R15.
- Remaining highest-value items: successful temp lifecycle protocol, channel decision, and platform/hardware/release acceptance.

## Latest: CI smoke follow-up — 2026-12-08
- 修复 `desktop/src/extension.ts` 的分块清单桥接：主进程 IPC 返回 `{ ok, manifest }` 时先检查 `ok`，成功只把原始 `manifest` 交给 `ModuleChunkLoader`；失败带固定错误码退出，不再把包装对象误交给清单校验。
- 修复 Electron 冒烟的时序：模块断言前先点击 CAD 入口并等待 `project.portable` 的 3 个档案入口挂载；保留模块开关关闭/恢复与 IPC fail-closed 验证。
- 修正过期的 pack 懒加载断言：全文搜索按当前契约加载全部 9 个含零件的启用包（而非旧的 2 个），本地实测 `loaded=9`, `parts=617`。
- 本地验收：`npm run build:ext` exit 0；`npm run modules:verify` exit 0（`chunked=7/12`）；完整 Electron 冒烟 `SMOKE_OK`、`OWNED_PROCESS_STOP remaining=[]`；`npm test` **3982 tests / 3979 pass / 3 skipped / 0 fail**；`git diff --check` exit 0；复查无 Electron/Xvfb/sidecar 残留。
- 预期 stderr（模块关闭 IPC、参数化 sidecar 未启动、审计坏行）来自既有负向场景，未造成断言失败。
- GitHub CI receipt: https://github.com/owlco001/automation-cad-prototype/actions/runs/48073768831 — all 7 jobs passed for `a66f662`; no merge, deployment, release, or Gitee branch remains.

## Latest: R16 generic linkage（任意机型 3D 联动 + 点位显示）— 2026-12-09
- 新增 `desktop/src/machine/linkage-document.ts`：`config + geometry → 时间线 + 帧 + 点位状态 + 警告` 的唯一纯函数入口；帧数夹在 [2,600]，`motion` 保留原始回执、另给 `motionSummary`。
- CLI 新增 `--design <file>`（接受 `{config}` 或裸 config），设计路径用 `resolveMachineGeometry`（缓存塔/输送线/工位三类建造器统一），brief 路径行为不变（六工位实测 12 轴/12 步/1890 ms/0 未接入）。
- 主进程 `loadActiveMachineLinkage`：把已应用设计落成临时文件 → CLI `--design` → finally 删除；IPC `machine:linkage` 接受字符串或 `{source:'active'|'brief', frames}`。
- 渲染层：联调抽屉新增「联动调试（当前机型）…」；两处播放接线收敛到 `agent/linkage-mount.ts`；面板新增点位清单（已接入/未接入 PLC + 步号 + 播放时 ON 高亮）。
- 点位契约：`GeomMovingAxis.points` 只能是 IO 点号，人工说明移到 `labels`；缓存塔改为 `DO-TOWER-LIFT-UP/DOWN` + labels「到第 16 层」。
- 证据：新增/扩展测试 10 例（linkage-document 5、点位面板 2、`--design` 传参与临时清理 1、activeIO 透传 2）；全量 `npm test` **3992 / 3989 pass / 3 skip / 0 fail**；`npm run build:ext` exit 0；完整 Electron 冒烟 `SMOKE_MACHINE_LINKAGE_ACTIVE_OK axes=6 steps=6 points=6 unbound=0 frames=24` + 既有 `SMOKE_MACHINE_LINKAGE_OK axes=12 steps=12 frames=120 ioMissing=0`，`SMOKE_OK`，`remaining=[]`。
- 播放循环与方案节拍对齐：`--design` 路径读取 `design.cycle.throughputPerMin`（apply_machine_design 落盘的那份），实测六工位设计 31.75 件/分钟 → 1890 ms，与 brief 路径一致；缺节拍时才回落「按轴时长推导」。
- 仍未做：输送线族几何轴 → `config.actuators[].point` 映射（现显示未接入）；缓存塔 PLC 点位模型（`config.actuators/sensors` 为空，io-map 无行）；缓存塔台面升降通道（60 处命中属机构缺口）。

## Latest: R16 收口（点位映射 / 缓存塔点位模型 / Qt 设计入口）— 2026-12-09
- 输送线族点位：几何轴 `points` 从 `config.actuators` 按同名 id 精确取（`turner-lift`/`turner-rotary`/`transfer-lift`/`transfer-push`），中文说明移到 `labels`；实测转向机型 2 点位、移载机型 2 点位全部 `bound`，`missing=[]`。
- 单点驱动回程：`home='retracted'` 的单点轴拆「去程点亮 + 回程 io 空」两阶段（不伪造回程线圈）；双线圈/旋转轴不变。既有 linkage 用例按新合同更新（气缸去程到行程、回程不再点亮输出）。
- 缓存塔点位模型：`bufferTowerIoPoints` 声明 2 路升降输出 + `DI-TOWER-LIFT-LEVEL` + 逐层 `DI-TOWER-LAYER-<n>`，`collectIoRefs` 仅在 `bufferTower.kind==='tower'` 时追加；16 层 19 行（I0.0..I2.0 / Q0.0,Q0.1），8 层 11 行；非塔机型点位表不变。联动里塔的升降点位从「未接入」变为**已接入**，`motion` 60 处命中仍如实告警。
- Qt 联动支持 `--design <design.json>`（brief 入口不变）：本地 OCCT 构建实测
  `FT_QT_LINKAGE_OK frames=120 cycleMs=13500 axes=1 ioMissing=0 movedQuarter=1 movedMid=1 motionSuspects=60`；
  brief 回归 `frames=120 cycleMs=1890 axes=12 ioMissing=0`。CI 的 Qt+OCCT job 新增塔设计自检（`docs/desktop/eval/tower-16-design.json`）。
- 副产物：新增 `docs/desktop/eval/tower-16-design.json` 作为可复现的塔设计夹具。
- 仍未解决：缓存塔台面升降通道（60 处运动包络命中＝真实机构缺口）、工件板不随轴移动、塔无 sequence 导致 PLC 程序仍不可生成；输送线族「轴→点位」只覆盖同名 id，其它命名仍需显式映射表。

## Latest: R17 新机型自动可用（注册表 + 合同校验 + 验收脚本）— 2026-12-09
- 几何建造器注册表：`registerMachineGeometryBuilder` 成为新增机型族唯一插入点；塔与输送线（含转向/移载）迁入注册表，`source`/`reason`/`assumptions` 文案与旧实现逐字一致（geometry/conveyor/transfer/tower 套件 75/75 通过）。
- `validateLinkageGeometry`（`desktop/src/machine/linkage-contract.ts`）成为机器可判合同：`AXIS_UNKNOWN_PART`/`AXIS_DUPLICATE_ID`/`POINT_HAS_LABEL_TEXT`/`AXIS_WITHOUT_STROKE|RANGE` 等为 error，`NO_MOTION`/`AXIS_LABELS_WITHOUT_IO` 为 warning；`buildLinkageDocument` 对 error 直接抛错（坏几何不许出文档）。四类真实机型全过。
- 验收脚本 `desktop/scripts/verify-linkage-design.mjs`：任意设计 JSON → PASS/FAIL + 缺口码；`--strict` 要求点位全接入，`--motion` 只报告命中。实测：
  `LINKAGE_DESIGN_OK tower-16 axes=1 steps=2 points=3/3 frames=60 cycleMs=13500 motionHits=60`
  `LINKAGE_DESIGN_OK cell-3st axes=6 steps=6 points=6/6 frames=60 cycleMs=1633 motionHits=0`
- CI unit job 新增「联动几何合同（任意设计 JSON）」步骤（塔 + 工位夹具，strict + motion）；新机型族上线必须让它 PASS 并加夹具。
- 人读契约：`docs/desktop/LINKAGE-CONTRACT.md`（分层、判据表、4 步接入清单、三类机型对照、诚实边界）。新增夹具：`docs/desktop/eval/tower-16-design.json`、`docs/desktop/eval/cell-3st-design.json`。
- 仍未解决（与 R16 相同，不得夸大）：塔升降通道 60 处命中、板不随轴移动、塔无 sequence 无法生成 PLC 程序、输送线轴→点位仅同名 id 映射。

## Latest: R18 缓存塔 PLC 可生成 + 点位定义单一来源 — 2026-12-09
- 塔补执行机构：`buildBufferTowerDesign` 声明升降台（`DO-TOWER-LIFT-UP/DOWN`，双线圈）+ 方向化限位（`DI-TOWER-LIFT-UP-POS/DOWN-POS`）+ 层位（`DI-TOWER-LIFT-LEVEL`），行程 `(层数−1)×层距`；16 层 2700 mm、8 层 1260 mm。
- 校验器：行程上限只对 `bufferTower.kind='tower'` 放宽到派生值，其它机型仍 2000 mm；建造器参数非法时不抛错（判定留给校验/建模入口），`buffer-tower-model` 既有负例恢复通过。
- 点位定义单一来源：`machineExtraPointDefinitions` 被预检/变量表/点位表共同消费，预检对 config 已定义点去重（修 ADDRESS_DUPLICATE 与「变量表有、预检说不存在」）。点位表 21 行（2 出 + 2 限位 + 层位 + 16 层光电）。
- 结果：塔 PLC **可生成** —— `generated=true`、2 步、11 文件、每步带方向化到位等待、程序↔3D 对账 `gaps=0`、`pointsWithWait=2`。
- 验收脚本新增 `--plc`：`LINKAGE_DESIGN_OK tower-16 ... plc=generated plcSteps=2 plcFiles=11 plcWaits=2`；工位夹具 `plc=generated plcSteps=6 plcFiles=33 plcWaits=6`；CI 步骤加 `--plc`。
- 新增测试 `test/machine/buffer-tower-plc.test.mjs`（5 例：执行机构声明/点位同源/方向化等待/生成与对账/8 层成立）；全量套件 **4007 tests / 4004 pass / 3 skip / 0 fail**。
- 仍未解决：台面升降通道 60 处运动包络命中（机构缺口）、工件板不随台面移动、塔只有升降往返两步骤序（没有板进出/层间转移，也没有层目标址标定）。

## Latest: R19 应用即验收（合同结论进产品路径）— 2026-12-09
- `apply_machine_design` 现在在生成几何后跑联动合同（`validateLinkageGeometry` + `buildLinkageDocument(8)`），把 `linkage` 摘要随结果返回；不合格只如实回传（errors/issues），不阻断落盘。
- 渲染层：应用成功后播报「联动可用（N 轴 / N 步 · 点位 bound/total[ · N 个未接入 PLC]）」或「联动不可用：<缺口>」；`withGeometry=false` 时不显示（不假装跑过）。
- 证据：`SMOKE_MACHINE_LINKAGE_CONTRACT_OK axes=6 steps=6 points=6/6`；新增 2 例命令级测试（PASS 摘要 / withGeometry=false 无字段）；全量套件 **4014 / 4011 pass / 3 skip / 0 fail**；`build:ext` 通过；冒烟 `SMOKE_OK`、`remaining=[]`。
- 仍未解决（不变）：塔台面升降通道、板随动语义、塔只有升降两步骤序、输送线轴→点位仅同名 id。

## Latest: R20 用户口径落地（板走输送机 / 绝对值层位 / 通道规格）— 2026-12-09
- 口径写进几何 assumption 与 `LINKAGE-CONTRACT.md`：板由输送线/层内辊搬运（升降轴不带动板）；`DI-TOWER-LIFT-LEVEL` 按绝对值读层，但 PLC 字点位未建模 → 层目标址暂不能生成步序（欠账明示）。
- 新增 `liftChannelSpec()`：开口 = 台面轮廓 + 两侧各 20 mm；16 层实测台面 320×1080 → 开口 360×1120，挡路 60 件 / 15 层（第 2–16 层），并与运动包络命中共 60 处交叉校验一致。
- 结构改动（断开托板/托条）**未做**：会改 146 件件数、BOM 行数与 `verify-step-tower` 常量/文档基线，留作单独一片；本轮只把规格与缺口变成可验收数据。
- 事故与修正：误覆盖 `test/machine/buffer-tower-channel.test.mjs`（既有 23 例），已恢复；新用例独立为 `buffer-tower-lift-channel-spec.test.mjs`。
- 证据：全量 **4018 / 4015 pass / 3 skip / 0 fail**；`build:ext` 通过；冒烟 `SMOKE_MACHINE_LINKAGE_ACTIVE_OK`、`SMOKE_MACHINE_LINKAGE_CONTRACT_OK axes=6 steps=6 points=6/6`、`SMOKE_OK`、`remaining=[]`。

## Latest: R22 升降通道 opt-in 落地 — 2026-12-09
- 新增 `config.bufferTower.frame.channel`（布尔，默认 false）：true 时托板断成 2 块/层、托条断成 4 段/层、台面移到塔中心，开口 360×1120 mm。
- 实测通道模式：件数 191（8 层 111）、几何 192、挡路 0、运动包络命中 60→0；货位/可用储位仍 16/15、8/7（储位 = 托板件数 ÷ 每层块数）。
- 默认模式零变化：146/90、挡路 60、sweep 60 —— 既有 BOM/STEP/截图/真内核基线不受影响。
- 证据：新增 `test/machine/buffer-tower-channel-mode.test.mjs`（4 例：默认不变 / 通道模式 / 8 层 / 校验）；全量 **4022 / 4019 pass / 3 skip / 0 fail**。
- 默认翻转仍待 `tower-channel-migration`（40 处断言 + 真内核基线 CI 迭代 + 文档数值）。

## Latest: R23 板走输送机 → PLC 工艺链 — 2026-12-09
- 点位 21→25：层内进板/出板输出 + 进板/出板完成输入；`tower-transfer` 双线圈执行机构 + 方向化完成传感器。
- `buildBufferTowerDesign` 给出显式 `sequence`：进板 → 上行 → 出板 → 下行（4 步，每步带到位等待，timeout 按行程/200 mm·s⁻¹ ×2）。
- 程序实测：`generateProject`（安全补齐后）成功，11 文件 / 4 步 / 4 waits；联动侧仍是升降 2 步（板非随动件），互补。
- 验收 `--plc` 口径修正：显式 sequence 时报告程序步数（塔 4 步 / waits 4），否则按联动转换（工位 6 步 / waits 6）；两夹具 strict 均 PASS。
- 证据：全量 **4023 / 4020 pass / 3 skip / 0 fail**；新增 4 步序列行为测试；`build:ext`、冒烟待本轮提交前复核。

## Latest: R24 升降通道默认开启（A 收口）— 2026-12-09
- `frame.channel` 默认 true：默认件数 146→191（8 层 90→111）、几何 147→192、挡路 60→0、sweep 60→0；显式 `channel:false` 保留旧几何做对照。
- 40 处断言迁移：件族/槽位按模式派生；`verify-step-tower` 常量 191/111、导出边界改为从件表派生、标签模板化；`verify-channel` 通道证据改跑旧几何并新增「生产默认无台面×托板命中」检查；witness 件号更新为 in/out 段；`pv-buffer-regenerate` 槽位族兼容两种形状。
- 对照守卫保留：拼回整块托板 / channel:false 必须重新报缺口。
- 证据：全量 4024 / 4021 pass / 3 skip / 0 fail；`verify:channel` levels 16/17 均 exit 0（自证 31/31）；`verify:step-tower` 真内核基线待 CI 定稿。

## R24 收口证据（2026-12-09）
- `verify:step-tower` 真内核 job 通过：16 层 191 件（fuse 后实体/包络/逐件覆盖判据按件表派生），8 层输送基线恢复 90 件口径（此前误设 111 导致内核门禁红）。
- CI run 48231025336 @ `7495009` 7/7 全绿（unit / Electron smoke / FeatureTree real geometry / Qt×3）。
- 同步修掉反复出现的 sidecar 端口竞争：`ParametricManager.launch` 对 `PORT_UNAVAILABLE` 与 `address-in-use` 做最多 2 次换端口重试（只在本代 generation 未变化且未请求停止时），避免并行测试撞端口把 unit job 弄红。

## Latest: R25 PLC 字点位 + 层目标址（C）— 2026-12-09
- 变量表/DB_IO 支持 INT（`IW0` 字地址与 BOOL 位地址分流）；塔新增 `DI-TOWER-LIFT-POSITION`（INT，1..层数）。
- `targetLevel` 配置（1..levels，缺省顶层）：S2 变「上行到第 N 层」，带 `DI-TOWER-LIFT-POSITION >= N` 条件；映射解析为 `"DB_IO".<变量> >= N`，位置点标注 `steps=[2] / usage=condition`。
- 修两处连字符点位名解析缺陷（预检分词、translateCondition 双层前缀）。
- 证据：新增 5 例 `buffer-tower-word-address.test.mjs`；全量 4029 / 4026 pass / 3 skip / 0 fail；`generateProject` 11 文件 4 步，DB 含 `AT %IW0 : INT;`。
- 局限：ST 侧没有 INT 比较实现，condition 只进映射/说明；LEVEL 的绝对值编码未做硬件标定。

## Latest: R26 ST/仿真层目标址收口 + 双线圈互斥 — 2026-12-09
- 纠正：ST（FC_AutoSequence）本来就会渲染 `"DB_IO".<位置值> >= N`，DECISIONS #18(e) 的「ST 没有 INT 比较」是错的，已在 #19 更正。
- 仿真器支持 INT：`simulate({analogs})` + 数值比较求值；`mapping.json` 保留 point.type（之前被白名单丢掉导致 INT 当 BOOL）。
- 塔工艺链四步改成双线圈互斥（置本向/复反向），仿真不再报 SENSOR_CONFLICT。
- 证据：新增 4 例 `simulate-int-condition.test.mjs`；全量 4033 / 4030 pass / 3 skip / 0 fail。
