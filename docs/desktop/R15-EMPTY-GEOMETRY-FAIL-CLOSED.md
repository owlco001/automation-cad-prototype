# R15：空几何导出 fail-closed

> 日期：2026-12-08；分支 `fix-audit-findings`。
> 范围：修复 R14 登记项 1——几何被完全切空时仍可能生成非空 STEP 并返回 `200 ok:true`。
> 本轮不处理成功临时目录生命周期、STEP 拓扑等价、通道可行性或 `spike/cadquery` sidecar。

## 0. 一句话

R14 已经拒绝缺失文件和 0 字节文件，但这仍不足以证明导出物包含可制造实体。R15 在每次制造导出和逐件 STL 导出前检查最终形状：必须有至少一个 solid，且体积是有限正数；否则沿用既有清理路径返回 `400`，不执行导出、不返回 `files`。

## 1. 修复合同

| 位置 | 行为 |
|---|---|
| `spike/build123d/app.py` | 新增 `_require_solid_geometry(shape, stage, fmt, part_id=None, part_index=None)`；检查 `len(shape.solids()) > 0`、有限体积和 `volume > 0` |
| 制造导出循环 | `export_step` / `export_stl` 之前先检查整机形状；空几何不会写出伪成功文件 |
| 逐件导出循环 | 每个 placed shape 的 STL 导出前检查；错误点名阶段、格式、序号和件号 |
| 失败处理 | 检查抛出的 `ValueError` 进入既有 `rmtree(outdir)` → `400 {ok:false}` 路径，响应不含 `files` |
| R14 判据 | 仍保留并继续执行：实际导出后必须存在且 `size > 0`；R15 是其前置几何判据，不替代字节检查 |

## 2. 真实回归场景

fixture：

```json
{
  "ops": [
    {"op": "box", "length": 10, "width": 10, "height": 10},
    {"op": "slot", "length": 100, "width": 100}
  ],
  "exports": ["step"]
}
```

该操作把 10×10×10 的实体完全切空。测试驱动先直接调用底层导出器保存一个探针 STEP，记录：

- `solids = 0`
- `volume = 0`
- 探针 STEP `bytes > 0`

随后通过真实 HTTP `/build` 请求同一 fixture，断言：

- HTTP `400`
- `ok:false`
- 错误包含“几何为空或没有实体”和 `solids=0`
- 响应没有 `files`
- 隔离 `TMPDIR` 中没有遗留 `b123d-build-*` 目录

这证明门禁拦截的是“非空文件掩盖空几何”，不是重复测试 R14 的 0 字节路径。

## 3. 本轮验证

| 命令 | 结果 |
|---|---|
| `python3 -m py_compile ../spike/build123d/app.py` | exit 0 |
| `node --check test/parametric/identity-export.test.mjs` | exit 0 |
| `node --test test/parametric/identity-export.test.mjs` | **28/28 pass / 0 fail / 0 skip**；真实 build123d 内核 |
| `npm run build:ext` | exit 0；TypeScript、Vite、Electron/MCP bundles、bundle-size 检查和 chunk 构建通过；`extension.js` 2,783,215 B |
| `npm run modules:verify` | exit 0；`chunked=7/12`，7 个 chunk 哈希全部通过 |
| `git diff --check` | exit 0 |

定向测试仍包含 R14 的制造 STEP/STL、逐件 STL、identity STEP、空文件和异常清理用例；R15 只新增 1 条测试，总数由 27 增至 28。

## 4. 边界与未完成项

- 这是导出前的实体/体积门禁，不是完整的几何可制造性证明；`solids > 0` 不证明拓扑、尺寸、公差或工艺全部合格。
- 仅在制造整机和逐件 STL 导出路径执行；identity STEP 仍依赖前置制造/逐件路径的实体检查和自身的非空文件检查。
- 成功请求仍会留下 `b123d-build-*` 目录，需协议层 `outDir`/`release` 才能安全回收，R15 不修改。
- `spike/cadquery/app.py` 的同型裸 `getsize` 不在本轮范围；不能据此声称全仓所有 sidecar 都已统一。
- 通道、结构、安全、电气、PLC、Windows 安装包和 Release 仍未因此获得新证据。

## 5. 复跑

```bash
cd desktop
node --test test/parametric/identity-export.test.mjs
npx tsc --noEmit
npm run build:ext
npm run modules:verify
```

完整交付前仍应按 `.claude/migration/audit-fixes/SHIP_CHECKLIST.md` 执行全量门禁，并以包含本轮提交 SHA 的 CI run 为准。
