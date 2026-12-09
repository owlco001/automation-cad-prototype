# AutomationCAD 下一会话交接

更新时间：**2026-12-09**（v0.6.6 已发包并清理 Release 资产；CHANGELOG 落版本段；交接回到当前实际状态）
仓库 `owlco001/automation-cad-prototype`；主工作目录 `/root/workspace/automation-cad-prototype`（旧目录 `/tmp/automation-cad-prototype` 是易失副本，不再作为主树）

> 这是**短摘要**：只写「现在什么状态、下一步做什么」。
> 历史轮次全文：R14 → [docs/desktop/R14-EXPORT-FAIL-CLOSED.md](docs/desktop/R14-EXPORT-FAIL-CLOSED.md)；R13 → [R13-ITERATION.md](docs/desktop/R13-ITERATION.md) / [R13-ACCEPTANCE.md](docs/desktop/R13-ACCEPTANCE.md)；通道口径 → [R11-CHANNEL-SWEEP.md](docs/desktop/R11-CHANNEL-SWEEP.md)。

## 现状（截至本文件写入）

- **HEAD `53b271c`**，本地 `main` = `origin/main` = `gitee/main`（三处同 SHA）。
  tag **`v0.6.6` → `1eb707f`**：tag 之后只有两个 docs/ci 提交（`3318d8c` CHANGELOG 落版本段、`53b271c` 发布资产规则 + 守卫），**不影响已发产物**。
- **v0.6.6 已发（Pre-release、未签名）**，Release 上只剩两个资产：
  `AutomationCAD-Setup-0.6.6.exe` 147,500,779 B（140.7 MB）、`AutomationCAD-Portable-0.6.6.zip` 269,398,349 B（256.9 MB）。
  `latest.yml` / `*.blockmap` / `builder-debug.yml` **已手工删除**。
- **发布规则已改并上守卫**：`windows.yml` 的 GitHub Release 上传按 `signed` 拆成两条 —— 未签名只传 `exe` + 便携 `zip` 且硬写 `prerelease: true`；已签名仍带 `*.yml` / `*.blockmap`。
  守卫 `desktop/test/meta/release-assets-unsigned.test.mjs`（4 条）只认真正的 `files:` 列表；**注入 `*.yml` 负向自证红过、恢复后绿**。
- **CHANGELOG**：`## [0.6.6] - 2026-12-09`（原 `[未发布]` 三节并入、日期从误写的 10-29 改正、提交数 66 → 70，补缓冲塔 / 导出 fail-closed / 通道诊断 / Perf），顶部留空 `## [未发布]（暂无）`。
- **代码能力（本版实际交付）**：移载机型按新构型重做（3 条 X 窄带 + 4 段 Y 短带 + 顶升送料，机台 6000 → 3000，零旋转轴、四信号握手）；参数化导出 0 字节 fail-closed（400、响应无 `files`）；逐件 STEP 身份 + 遮挡豁免限定声明宿主；缓冲塔纯数据模型 → 几何 → design/config 落盘；通道/面板诊断 M1 接入 `run_interference_check`。
- **仍未转绿（关键，不许当已验证）**：`sweep` 405 fail（口径 = 270 确认 + 135 待复核，判据一字未改）、`feasible=false`、`structure.accepted:false`，结构/安全/电气/PLC 全未做。

## 已实跑读数（本机、2026-12-09）

| 项 | 结果 |
|---|---|
| `env -u PYTHONPATH npm test`（desktop） | **3838 tests / 3836 pass / 2 skip / 0 fail**，62,500 ms，exit 0 |
| `node --test test/meta/release-assets-unsigned.test.mjs` | **4 / 4**（注入 `*.yml` → 1 红，恢复 → 全绿） |
| `node --test test/machine/recheck.test.mjs` | **7 / 7**（去掉 PYTHONPATH 污染后，含真 build123d 布尔那条） |
| `node --test test/update-release-preflight.test.mjs` | **7 / 7** |
| CI `1eb707f` | `ci` success、`windows-build` success（同 SHA 两 job 绿） |
| CI `3318d8c` / `53b271c` | 写入本文件时 `ci` 仍在跑；**不预写结论，以 run 实况为准** |

## 本机跑测试的硬纪律（踩过两次）

```
env -u PYTHONPATH npm test
```

本机 shell 的 `PYTHONPATH` 指向 Hermes 自己的 `venv/lib/python3.14/site-packages`，而 `spike/sketch/.venv` 是 py3.11 —— 它会把 3.14 的 numpy 拉进来，`import build123d` 直接炸在 `numpy._core._multiarray_umath`，于是 `recheck.test.mjs` 报「sidecar 未起来」（等满 100 s），看着像产品回归，其实是环境。

## 下一步（按顺序）

1. 确认 `53b271c` 的 `ci` run 绿（`gh run list` 找 `headSha == 53b271c`），只看同 SHA run。
2. **R15 空几何判据**：`step-only` / `perPart:false` 仍返回 200（`stats.solids:0` 已暴露）→ 按 `solids` / `volume` 或 STEP 回读计数 fail-closed。登记项 1，优先级最高。
3. **通道拍板**：`sweep` 405 → 0 要机构决策（不是加个断言就能过），先读 R11 §归零路线再动。
4. 结构 / 安全 / 电气 / PLC 四块（都还是 `false` / `null`）。
5. 可选：plc-mcp-hub 外部编译验证（见登记项 8）——**需要一台 Windows + CODESYS**，没有 Windows 就别起这条。

## 登记项（未做，勿当已验证）

1. **空几何 STEP 仍非 0 字节**：`step-only` / `perPart:false` 仍 200（`stats.solids:0` 已暴露）→ R15。
2. **成功 temp 生命周期未回收**：需协议层 `outDir` / `release`。
3. **`hasFiles` 断言比「`files` 键缺失」松一档**（实测响应无 `files` 键，无线上缺陷）。
4. **逐件「第 2 件为空」未入套件**：人工探针已证路径正确。
5. **`spike/cadquery/app.py` 同型裸 `getsize`** 未接入 desktop，不得说「全仓已 fail-closed」。
6. **`exists` 对目录会误判**：导出函数不造目录，风险可忽略。
7. **多层存取（multi-layer storage）未实现**。
8. **plc-mcp-hub 未接入**（[agentthink/plc-mcp-hub](https://github.com/agentthink/plc-mcp-hub)，Apache-2.0）：router 纯标准库、Linux 上 `pytest` 96 passed；后端全要 Windows + 正版 IDE（TIA V20 / GX Works2 / CODESYS / TwinCAT）。有价值的是 `multiplc/iec_ld.py::to_plcopen` + CODESYS 无头编译，可给我们的 ST 产出补上「真实 IDE 0 错 0 警告 + 回读一致」这一级证据。**前置：一台能装 CODESYS 的 Windows。**

## 结论限制（任何一轮都不许越过）

1. **不是几何非空/可制造**：判据只覆盖 `size<=0` 与文件不存在，`size>0` 不蕴含几何有效。
2. **不是拓扑等价**：identity STEP 是另一次导出，件号/计数/±1 mm 包络对上只等于导出侧身份齐全。
3. **不是通道/结构可行**：`feasible=false`、`sweep` 405 fail、`structure.accepted:false` 未变。
4. **不是性能已修**：R13 的 `5.01x` 性能失败根因仍未定（本版只做了 CLI harness 记忆化，那是测试墙钟，不是产品性能）。
5. **不是已签名/可自动更新**：包未签名（缺 Authenticode），Release 为 Pre-release 且**不带** `latest.yml` / `blockmap`，老用户不会被推到这一版——这是设计，不是遗漏。
6. **本机 ≠ CI**：只认同 SHA run；`doctor:sidecar` 不在 CI；不预写 CI 结果与最终 SHA。

## 文档与 KB / 安全

- 本轮改动的 3 份文档（`HANDOFF-NEXT-SESSION.md`、`CHANGELOG.md`、workflow + 守卫）**都不在 `KB_DOC_FILES`**（`desktop/src/agent/kb/index.ts`，13 份）→ 不需要 `kb:build`。
- 不删除/覆盖 `/tmp/automationcad-pv-buffer-live`、`/tmp/automationcad-pv-buffer-iter`；不把其中密钥复制进仓库或文档。
- 提交纪律：按白名单逐个 `git add`；`scratch/` 永不提交；提交后 `git diff --check` 无输出。
