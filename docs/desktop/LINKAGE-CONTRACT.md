# 机型联动合同（新机型族接 3D 联动 + 点位显示的唯一入口）

> 适用：以后新增的**任何**机型族（AGV、机器人、堆垛机、专机……）。
> 目标：新机型接进来后，3D 联动播放与点位显示**不需要改联动代码**，只需要满足本文件的合同。
> 现状：合同由 `desktop/src/machine/linkage-contract.ts` 机器判定，CI 用
> `scripts/verify-linkage-design.mjs` 跑真实设计夹具；本文件是给人看的同一份契约。

## 1. 管线分层（谁负责什么）

```
机型 config（含 actuators/sensors 或派生参数）
   │  resolveMachineGeometry()            ← 机型族建造器注册表（见 §2）
   ▼
MachineGeometry（parts + moving 轴 + workpiece）
   │  validateLinkageGeometry()           ← 本合同的机器判定（§3）
   ▼
buildLinkage 时间线 → poseAt 逐帧位姿
   │  buildLinkageDocument()              ← 唯一生成入口（时间线 + 帧 + 点位状态 + 警告）
   ▼
panels：步序表 / 点位面板（已接入·未接入 PLC）/ ▶ 播放 → __cadApplyLinkagePose
```

联动、帧、点位面板、播放控制都已经是通用的；**新机型族只需要供两样东西**：
① 几何（parts + moving 轴），② 点位来源（config 里的 actuator/sensor 点位，或几何显式给）。

## 2. 几何从哪来：建造器注册表

新机型族 = 写一个 builder 并注册（`registerMachineGeometryBuilder`）：

```ts
registerMachineGeometryBuilder({
  id: 'my-family-assembly',                       // 会出现在 geometrySource 里
  matches: ({ config }) => isMyFamily(config),    // 只看 config/形态，不看机型名/brief
  build: ({ config }) => {                        // 参数不足 → 返回 null（调度方回落并写原因）
    const parts = buildMyParts(params);           // 参数矛盾 → 直接抛错，不回落
    return { geometry, source: 'my-family-assembly', partCount, assemblyPartCount, reason };
  }
});
```

约束（违反会被合同校验或既有测试挡住）：

- `matches` 只准看 `config` / `form`；不许看 brief、文件名、界面状态。
- 参数不足一律 `return null`，回落由调度方统一做并写进 `assumptions`；**不许返回半截几何**。
- 参数矛盾一律抛错：回落等于「拿另一台机器冒充当前机型」。
- 注册顺序有意义：更具体的族先注册（缓存塔先于输送线，因为塔的 formId 仍是 `belt-line`）。
- builder 产出的 `geometry.moving` 每根轴必须带 `partIds`，并且带 `points`（IO 点号）或 `labels`（中文说明）。

已注册的族：`buffer-tower-assembly`（塔身）、`conveyor-assembly`（输送/转向/移载）；
其余形态走 `station-generator`（工位生成器）。

## 3. 合同判据（机器可判，`validateLinkageGeometry`）

| 码 | 级别 | 含义 / 怎么修 |
|---|---|---|
| `NO_PARTS` | error | 几何没有零件 → 建造器没产出东西 |
| `AXIS_WITHOUT_ID` | error | 轴没有 `actuatorId` → 无法与步序/点位对账 |
| `AXIS_DUPLICATE_ID` | error | 同一 `actuatorId` 出现两次 → 步序/点位会串 |
| `AXIS_WITHOUT_PARTS` | error | 轴没有随动件 → 播放时不动任何东西 |
| `AXIS_UNKNOWN_PART` | error | 轴引用了几何里不存在的零件 id |
| `AXIS_WITHOUT_POINTS_OR_LABELS` | error | 既无点位也无说明 → 无法解释这一步做什么 |
| `POINT_HAS_LABEL_TEXT` | error | `points` 里出现中文 → 点位必须是 IO 点号，中文放 `labels` |
| `AXIS_WITHOUT_STROKE` / `AXIS_WITHOUT_RANGE` | error | 直线轴缺行程 / 旋转轴缺转角 |
| `NO_MOTION` | warning | 没有运动轴：允许静态展示（确实无机构时正常） |
| `AXIS_LABELS_WITHOUT_IO` | warning | 只有说明没有 IO：能播，但 PLC 侧没有点位 |

硬性规则（都是踩过的坑）：

1. **`points` 只能放 IO 点号**（如 `ST-TRANSFER-LIFT`、`DO-TOWER-LIFT-UP`）；人工说明放 `labels`。
2. **点位优先从 config 取**：`config.actuators[].point / extendPoint / retractPoint`，按**同名 id**
   精确匹配几何轴；匹配不到就留空，面板显示「未接入 PLC」，不许编点位。
3. **单点驱动 + `home='retracted'`**：拆成「去程点亮驱动点 + 回程 `io` 为空」两阶段
   （回程没有独立线圈，不能把同一输出再点亮一次）；双线圈照常 extend/retract 两点。
4. **未接入 PLC 的点位照常播放**，但必须在面板标注并进警告 —— 3D 动了 ≠ PLC 有点。

## 4. 新机型族接入清单（4 步）

1. 写 builder（§2）并注册；
2. 给 config 补点位（`actuators[].point` / `sensors[].point`），或让几何轴显式带 `points`；
3. 跑验收：`cd desktop && node scripts/verify-linkage-design.mjs --design <你的设计.json> --strict --motion --plc`
   —— 必须 `LINKAGE_DESIGN_OK` 且 `LINKAGE_DESIGN_SUMMARY ... failed=0`；
   应用机型时产品界面也会就地播报同一结论（`apply_machine_design` 结果的 `linkage` 摘要）；
4. 把该设计 JSON 放进 `docs/desktop/eval/` 并加进 CI 的「联动几何合同」步骤（与塔、工位夹具并列）。

## 5. 现有三类机型对照

| 机型族 | 点位从哪来 | 轴 | 备注 |
|---|---|---|---|
| 工位机型（`station-generator`） | 几何生成器直接写 `points`（分度/夹爪/气缸） | 按执行机构 | 点位与 io-map 同源 |
| 输送/转向/移载（`conveyor-assembly`） | 几何轴按同名 id 从 `config.actuators` 取 | `turner-lift/rotary`、`transfer-lift/push` | 单点驱动走「去程亮、回程空」 |
| 缓存塔（`buffer-tower-assembly`） | config 声明升降台 + 方向化限位 + 层位 + 层目标址（INT）+ 层内输送，逐层光电由 `bufferTowerIoPoints` 补 | `tower-lift` | PLC 可生成（工艺链 4 步：进板→上行到第 N 层→出板→下行）；板走输送机；通道默认已断开设开口 360×1120（件数 191）；层目标址条件只进映射，ST 侧 INT 比较未实现 |

## 6. 诚实边界（不要用联动结论替代这些验证）

- 联动是**示意级**：线性插值逐帧位姿，无伺服曲线/加减速/动力学；不代表节拍或机构动力学等价。
- 运动包络命中（如缓存塔 60 处台面×层托板）是**真实机构缺口**，只做告警，不阻塞播放，也不代表可行。
- 缓存塔的 PLC 程序现在能生成，但它只是**升降往返两步**（上行→到位→下行→到位）；板由输送机搬运（用户口径）、层目标址需要 PLC 字点位（未建模），因此不能当完整塔节拍用。
- 台面升降通道：**默认已开**（`config.bufferTower.frame.channel` 默认 true）。托板断成 2 块/层、托条 4 段/层，开口 360×1120 mm，挡路件与 sweep 均由 60 归零；件数 146→191（8 层 90→111）。显式 `frame.channel:false` 才回到旧的整块托板几何（147 刚体、sweep 60），仅用于历史对照。
- 输送线族「轴 → config 点位」只覆盖同名 id；其它命名需要显式映射表（登记在 SLICES.yaml）。
- 点位绑定只说明「点位表里有这个点」，不等于「PLC 程序已生成且验证过」。
