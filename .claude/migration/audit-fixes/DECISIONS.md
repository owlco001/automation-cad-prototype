# Decisions

1. Baseline is ae85fe8, not the original local branch 283b81f. The old destructive same-name project save issue is already fixed and excluded.
2. FeatureTree audit revisions remain monotonic. Undo/redo use separate persisted edit checkpoints. Multi-step jumps retain one inverse checkpoint to preserve the existing tested contract.
3. FeatureTree writes and initialization serialize per Store. Rebuilds use private geometry keys; persistence succeeds before state/geometry key publication and notifications. Discarded and superseded sidecar keys are explicitly released.
4. Authorizations must not use approximate project fingerprints as security identities. Agent scope decisions and cancellation semantics require behavior tests.
5. Windows Core is a local packaging pilot excluding Qt, not a dynamic module installation system. It has separate app metadata, local user/session data and ports, and cannot use the Full update feed. Full packaging remains unchanged; real Windows installation/coexistence and size acceptance remain pending.
6. On 2026-11-21 the user explicitly authorized committing and pushing the current reviewed work to GitHub. Push only fix-audit-findings to the explicit GitHub URL because origin also has a Gitee push URL. Do not merge main or deploy. Night runner's separate joints optimization copy is not included until separately reviewed and integrated.
7. R15 (2026-12-08): build123d export success requires a non-empty geometric result before artifact generation (`solids > 0` and finite `volume > 0`) in addition to R14's post-export file existence and positive-byte checks. This is a fail-closed sanity gate, not a topology-validity or manufacturability proof. Preserve the existing failure cleanup/400 response; successful temp-directory lifecycle remains a separate protocol-level item.
8. R16 (2026-12-09): 联动演示以**机型设计**（`config`）为数据源，不以 brief 为唯一入口。新增 CLI `--design <file>` 与 IPC `machine:linkage({source:'active'})`：缓存塔/输送线这类 `config` 派生机型由此获得时间线与帧（此前只有 `design_machine` 的 brief 产物可播）。几何轴的 `points` 必须是 IO 点位号，人工说明放 `labels`（缓存塔「到第 16 层」已迁出 points）。联动点位若不在 `buildMachineIoMap` 结果中，照样播放但面板标注「未接入 PLC」，并进警告——不伪造点位。输送线族的几何轴（transfer-lift/push、turner-lift/rotary）仍以中文标签充当 `points`，映射到 `config.actuators[].point` 属下一片；在此之前它们显示为未接入，不得据此宣称 PLC 已接通。运动包络命中（缓存塔台面×层托板 60 处）只做告警，不阻塞播放，也不代表机构可行。
9. R16 续（2026-12-09）：三条收口决定。
   (a) 输送线族几何轴的 `points` 改为从 `config.actuators[].point/extendPoint/retractPoint` **按同名 id 精确取**（turner-lift/turner-rotary/transfer-lift/transfer-push），不做模糊匹配；取不到就留空，面板继续显示「未接入 PLC」。
   (b) 单点驱动且 `home='retracted'` 的轴拆成「去程点亮驱动点 + 回程 io 为空」两阶段：回程没有独立输出（弹簧/重力/换向），不许把同一输出在回程再点亮一次；双线圈与旋转轴行为不变。
   (c) 缓存塔补点位模型：`bufferTowerIoPoints(params)` 声明 2 路升降输出 + `DI-TOWER-LIFT-LEVEL` + 逐层 `DI-TOWER-LAYER-<n>`（与几何 `layer-sensor-<n>` 一一对应），由 `collectIoRefs` 在 `config.bufferTower.kind==='tower'` 时追加；非塔机型地址分配与变量表逐字节不变。塔仍无 sequence，PLC 程序生成继续如实报「无步序」；台面升降通道（运动包络 60 处命中）与「板不随轴移动」仍是未解决的机构/产品问题。
   (d) Qt 联动的 brief 入口不变，新增 `--design <design.json>`（与 CLI 同一入参），缓存塔等 config 派生机型由此能在 Qt 工作台播放；Qt 仍不自己实现「找当前机型」，路径由调用方给。
10. R17（2026-12-09）：把「任意机型联动」升级为**新机型自动可用的合同**，不再逐机型打补丁。
   (a) 几何建造器注册表：`registerMachineGeometryBuilder` 是新增机型族的唯一插入点（塔/输送线已迁入，行为与 reason 文案逐字保持）；`matches` 只准看 config/形态，参数不足 `build` 返回 null 由调度方回落并写原因，参数矛盾抛错。
   (b) `validateLinkageGeometry` 成为机器可判的合同：缺 partId、轴 id 重复、中文当点位、缺行程/转角一律 error；无运动轴/只有说明无 IO 是 warning。`buildLinkageDocument` 对 error **fail-loud 抛错**，不再产出「看着能播、实际动不了」的文档。
   (c) 验收脚本 `verify-linkage-design.mjs`（`--design` 可重复、`--strict` 要求点位全接入、`--motion` 只报告命中）接入 CI，夹具为塔（config 派生）与工位（brief 派生）各一份；新增机型族必须让它 PASS 并把设计 JSON 加进 CI。
   (d) 人读契约固化在 `docs/desktop/LINKAGE-CONTRACT.md`（分层、判据表、4 步接入清单、三类机型对照、诚实边界）。
   (e) 边界不变：联动仍是示意级；塔升降通道/板不动/塔无 sequence/输送线仅同名 id 映射仍按原样登记，不得据本合同宣称机构可行或 PLC 已生成。
11. R18（2026-12-09）：缓存塔补执行机构与 PLC 可生成性，并把「点位定义」统一到一处。
   (a) 塔不再声明 `actuators: []`：`buildBufferTowerDesign` 给出升降台（双线圈 `DO-TOWER-LIFT-UP/DOWN`）与方向化限位（`DI-TOWER-LIFT-UP-POS/DOWN-POS`）+ 层位（`DI-TOWER-LIFT-LEVEL`），行程按塔参数派生 `(层数−1)×层距`。这是把塔的既有升降轴（几何已有）落到 config，不是新增机构。
   (b) 行程上限：校验器只对 `bufferTower.kind='tower'` 放宽到派生值（16 层 2700 mm），其它机型仍 2000 mm 上限；建造器在参数非法时不抛错（判定留给校验/建模入口）。
   (c) 点位定义单一来源：`machineExtraPointDefinitions`（塔的升降/层位/层光电）同时被预检、变量表、点位表消费；预检对 config 已定义的点跳过，避免 ADDRESS_DUPLICATE。修掉「变量表有、预检说不存在」。
   (d) 结果：塔 PLC 可生成——2 步（上行/下行）、11 文件、每步有方向化到位等待、程序↔3D 对账 0 缺口；验收脚本新增 `--plc`，塔与工位夹具均 `plc=generated`。
   (e) 仍未解决的塔问题（不得夸大）：台面升降通道 60 处运动包络命中（机构缺口）、工件板不随台面移动、塔只有「升降往返」两脚步序——**没有板进出/层间转移的工艺步序**，也没有层数目标址（`DI-TOWER-LIFT-LEVEL` 只当层位反馈，未做多段标定）。
12. R19（2026-12-09）：「联动合同」进产品路径。`apply_machine_design` 在生成几何后顺手跑 `validateLinkageGeometry` + `buildLinkageDocument(8 帧)`，把结论作为 `linkage` 字段随结果返回（ok/axes/steps/pointsBound/pointsTotal/pointsMissing/warnings 或 errors+issues）；渲染层在应用成功后直接播报「联动可用/不可用」及点位数。合同不合格**不阻断**应用与落盘（几何/点位缺口是设计问题，不是写盘失败），但必须显示。`withGeometry=false` 时不返回该字段（不假装跑过合同）。Electron 冒烟新增 `SMOKE_MACHINE_LINKAGE_CONTRACT_OK` 断言。
13. R20（2026-12-09）：用户口径落地。
   (a) **板走输送机**：工件板由「第 1 层进出料输送线 + 层内传动辊」搬运，升降台只承载台面、不带动板。`tower-lift.partIds` 因此不含工件板（维持既有 carried=null），并把这条写成几何 assumption 与合同文档的明文口径；「取板/放板」步序需要台面自带输送段（几何改动）才能建模，未做。
   (b) **层位用绝对值**：`DI-TOWER-LIFT-LEVEL` 按绝对值读层；当前 PLC 变量表只支持 BOOL，字（WORD/INT）点位尚未建模，所以它仍以 BOOL 点进表，层目标址（去第 N 层）不能据此生成步序——这是明确的欠账，不假装已支持。
   (c) **台面升降通道由我方定**：先出**规格**再动结构。`liftChannelSpec()` 从台面轮廓派生开口（16 层：台面 320×1080 → 开口 360×1120，两侧各 20 mm），逐件列出挡路件（60 件 / 15 层，第 2–16 层），并与运动包络命中数交叉校验（规格 60 = sweep 60）。断开托板/托条会改件数（146 起）与 BOM/STEP 基线（`verify-step-tower` 常量、文档数值、Cargo 截图），属单独一片，本轮不做，避免用半截改动弄红基线。
   (d) 事故记录：本轮曾误用 write 覆盖既有 `test/machine/buffer-tower-channel.test.mjs`（原有 23 例通道证据断言），已 `git checkout` 恢复，新用例改放 `buffer-tower-lift-channel-spec.test.mjs`；恢复后全量 4018 例、0 失败。

14. R21（2026-12-09）：路线 1（通道默认开启）**执行中遇到基线迁移成本，按计划分步、当前不落地**。
   (a) 结构改法已验证（补丁留档 `patches/tower-channel-split.patch`）：台面移到塔中心、托板在开口处断成 2 块/层、托条断成 4 段/层，开口 360 mm。实测挡路件 60→**0**、运动包络命中 60→**0**；装配件 146→**191**（8 层 90→**111**），货位/可用储位仍 16/15（容量算式已改为「每层托板件数 ÷ 每层块数」）。
   (b) 该改动引爆 **40 处既有断言 / 10 个文件**：`buffer-tower-assembly` 25、`buffer-tower-channel` 18（405 处 sweep、M1 夹具）、`verify-step-tower` 14（含真内核实体/合并基线）、`geometry-export` 6、`buffer-tower-model` 6、`linkage-document` 2 等。其中「sweep 必须命中」是**防止静默吞缺口**的守卫，不能简单改数字，要改写成「未断开时必须命中 / 断开后必须 0」的对照。
   (c) 真内核基线（实体数、合并比例、包络、导出边界）本地无 build123d，只能在 CI 迭代定稿；一次盲目改常量会把 CI 弄红且难以定位。
   (d) 决定：**不把半迁移的改动留在默认路径上**。结构补丁与迁移清单已入库，按下一步分片（见 SLICES `tower-channel-migration`）逐个文件迁移；迁移完成前默认基线保持 146/90、通道规格仍是「未建」。
15. R22（2026-12-09）：升降通道以 **opt-in** 落地（`config.bufferTower.frame.channel = true`），默认路径不变。
   (a) 原因：默认断开会把件数 146→191（8 层 90→111）、BOM/STEP/截图与 `verify-step-tower` 真内核基线全部改掉；40 处断言的迁移是独立一片（`tower-channel-migration`），在迁移完成前把默认改掉会让 CI 与文档长期处于"半真"状态。
   (b) 通道模式实测：托板 2 块/层、托条 4 段/层、台面移到塔中心、开口 360×1120；零件 191（8 层 111）、几何 192；`liftChannelSpec` 挡路 **0**、运动包络命中 **60 → 0**；货位/可用储位仍 16/15、8/7（每层储位 = 托板件数 ÷ 每层块数）。
   (c) 默认模式保持不变：146/90、挡路 60、sweep 60；`frame.channel` 只接受布尔，非法值报 CONFIG_SHAPE。
   (d) 下一步（默认翻转）仍需：40 处断言迁移 + 真内核基线（CI 迭代）+ 文档/截图数值同步；在完成前对外口径是"通道可选、默认未开"。
16. R23（2026-12-09）：「板走输送机」落成 PLC 工艺链（B 片）。
   (a) 点位模型扩 4 点：`DO-TOWER-TRANSFER-IN`（层内进板正转）、`DO-TOWER-TRANSFER-OUT`（出板反转）、`DI-TOWER-TRANSFER-IN-DONE`、`DI-TOWER-TRANSFER-OUT-DONE`（各自完成判据）。点位表 21→25 行。
   (b) `buildBufferTowerDesign` 增加 `tower-transfer` 执行机构（双线圈进/出）与两个方向化完成传感器，并给出显式 `config.sequence`：S1 第 1 层进板 → S2 上行到目标层 → S3 目标层出板 → S4 下行回第 1 层；每步都带到位等待（timeout = 行程/200 mm·s⁻¹ ×2，下限 1 s）。
   (c) 程序实测：安全缺口补齐后 `generateProject` 成功，11 文件、4 步、每步 waits 齐全；联动时间线仍是升降两轴（板不是随动件），两者互补而非重复。
   (d) 验收脚本 `--plc` 口径修正：只有 config 显式给 sequence 才以「程序」报告步数（塔 4 步）；否则仍按联动逐工位转换报告（工位机型 6 步），避免两种序列混口径。
   (e) 仍未做：台面自带输送段的**几何**（会改件数基线）、层目标址（C 片）、通道默认翻转（A 收口）。
17. R24（2026-12-09）：**升降通道默认开启**（A 收口完成）。
   (a) `frame.channel` 语义翻转：默认 true（未写即通道模式），显式 `false` 才回到旧的整块托板几何。默认件数 146→191（8 层 90→111）、几何刚体 147→192、挡路件 60→0、运动包络命中 60→0；货位/可用储位仍 16/15、8/7（储位 = 托板件数 ÷ 每层块数）。
   (b) 40 处断言迁移完成：塔件族/槽位校验改为「每层块数由模式派生」；`verify-step-tower` 基线常量 191/111，导出边界测试改为从件表派生（不再写死 146/147），`STEP 内核输入仍是 N 件` 标签模板化；`verify-channel` 的通道证据显式跑旧几何（channel:false）复现缺口，并新增「生产默认无台面×托板命中」检查；遮挡 witness 件号更新为 in/out 段；`pv-buffer-regenerate` 槽位件族兼容两种形状。
   (c) 对照守卫保留：拼回整块托板 / 显式 channel:false 时，规格、sweep、可行性必须重新报缺口（不许因为默认开通道而弱化判据）。
   (d) 待验证：真内核实体数/合并比例/包络基线以 CI（verify:step-tower）为准；本地无 build123d，常量按件表派生，若内核比例超界由 CI 暴露再调。
18. R25（2026-12-09）：PLC 字点位（INT）与「去第 N 层」层目标址（C 片完成）。
   (a) 变量表/DB_IO 支持 INT：`TagRow.type` 放宽为 BOOL|INT；IO 收集带 `valueType`；INT 用字地址 `IW<n>`/`QW<n>`（与 BOOL 位地址分开编号，互不冲突）；DB_IO 直接输出 `AT %IW0 : INT;`。
   (b) 塔新增 `DI-TOWER-LIFT-POSITION`（INT，1..层数，绝对值层位读数）进点位表；`DI-TOWER-LIFT-LEVEL` 仍是 BOOL 到位。
   (c) 层目标址：`config.bufferTower.targetLevel`（1..levels，缺省顶层，越界/非整数直接 CONFIG_RANGE）；工艺链 S2 改名为「上行到第 N 层」并带 `condition: DI-TOWER-LIFT-POSITION >= N`；映射里该条件被解析成 `"DB_IO".<变量> >= N`，位置点 `steps=[2]`、`stepUsage=[condition]`。
   (d) 条件解析修了两处「连字符点位名」缺陷：预检分词会把它拆成 DI/TOWER/…（现在先整词剥离已知点位）；`translateCondition` 的标识符正则不含连字符（现在先把 symbols 里的原始点位名整词替换成变量名，再走原分词，避免双层 `"DB_IO"."DB_IO".`）。
   (e) 明确局限：ST/OB 生成器目前没有 INT 比较指令（`condition` 只进映射与说明，用于目标平台实现/现场标定）；`DI-TOWER-LIFT-LEVEL` 仍是 BOOL，绝对值编码方式未在硬件层标定；这些都写进 README/本决策，不得据此声称「层目标址已在 PLC 程序里闭环」。
19. R26（2026-12-09）：**纠正 #18(e)** —— ST 其实已经渲染 INT 比较；本轮把仿真、映射类型与双线圈互斥补齐。
   (a) 事实核对：`FC_AutoSequence.st` 的步转移直接输出 `IF "DB_IO".<到位> AND "DB_IO".<升降位置值> >= N THEN`，`DB_IO.st` 声明 `AT %IW0 : INT`。#18(e) 写的「ST 侧没有 INT 比较实现」是错的，按本条为准。
   (b) 仿真器补 INT 条件：`simulate()` 新增 `analogs`（如 `{'DI-TOWER-LIFT-POSITION': 8}`），按扫描重写；条件求值器支持数值操作数与 `>= <= > < = <>`，INT 点位从 analogs 读数而不是当 BOOL 恒 false；`mapping.json` 解析保留 `point.type`（之前白名单把它丢了，才导致 INT 被当 BOOL）。
   (c) 塔工艺链双线圈互斥：S1 置进板/复出板、S2 置上行/复下行、S3 置出板/复进板、S4 置下行/复上行。否则两个线圈同时为 1，仿真报 `SENSOR_CONFLICT`（这不是仿真苛刻，是程序本身会双线圈同时输出）。
   (d) 证据：新增 `test/plcgen/simulate-int-condition.test.mjs`（4 例：无读数超时 / 读数=8 四步全过 / 7<8 仍超时 / 未映射模拟量报警）；全量 4033 / 4030 pass / 3 skip / 0 fail。
   (e) 仍未做：INT 比较只保证「生成文本 + 仿真行为」，没有真实 ST 编译器/PLC 验证；层位绝对值编码与标定仍需硬件确认。
