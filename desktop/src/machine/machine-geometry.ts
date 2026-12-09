/**
 * 整机几何的**唯一入口**：`resolveMachineGeometry(config)`。
 *
 * 背景（这次要消除的结构性问题）：同一台输送机原来有两套几何
 *   1. `geometry.ts generateMachineGeometry(config)` —— 48 件代理体（台面/立腿/工位底板/门架），
 *      被评审、三态干涉、3D 联调、STL/glTF 使用；
 *   2. `conveyor-assembly.ts buildConveyorParts(params)` —— 85 件真实结构（窄带×N、滚筒、机架、
 *      顶升单元、梳齿、转向电机），被 STEP/GLB/BOM/截图使用。
 * 两边验的不是同一台机器，于是出现「评审判 FAIL、B-Rep 判 PASS」的自相矛盾。
 *
 * 现在只有一条判定链：
 *   - config 的形态属于输送类（`formId` 落在 CONVEYOR_FORM_IDS，或 `config.conveyor`
 *     存在且能推出线体长/带宽）→ 走 `buildConveyorParts` 的参数化整机，再映射成
 *     `MachineGeometry`（件带 id/name/bbox/role，执行机构件带 actuatorId）；
 *   - 其余 10 种形态 → 原样回落 `generateMachineGeometry`，行为不变。
 *
 * 映射口径（必须写清楚，否则就是第三套几何）：
 *   - 一件 `ConveyorPart` ↔ 一件 `GeomPart`，id/name 原样保留 —— 干涉项里的 partId
 *     和 BOM/STEP 里的件号能直接对上；
 *   - `shape` 取该件所有实体特征的**并集包围盒**：全部实体特征同轴圆柱时给圆柱
 *     （半径/长度正好是包围盒），否则给长方体。所以 AABB 与真实件的外形盒一致，
 *     不会因为「按最大半尺寸取」把不对称件（电机箱 + 输出轴）放大成假重叠；
 *   - 配合面（缸体×活塞杆）在整机装配里是**同一个零件**（真机也是整件采购，
 *     B-Rep 布尔求和后就是一坨实体），所以映射后不会出现「缸体撞活塞杆」的配对，
 *     也就没有需要靠 mateReason 放行的假干涉。mateReason 规则本身未改，
 *     仍服务于把两件建成两个圆柱的几何（工位生成器 / 手写几何）；
 *   - 结构件之间的真实连接（横撑插纵梁、地脚旋入支腿、皮带绕包滚筒、导柱穿台板
 *     过孔……）由 `conveyorJoints()` 显式声明成 joints，干涉初筛据此放行；
 *     放行理由写在每条 joint 的 reason 里，可在评审结果里逐条复核。
 *
 * 诚实边界：映射件的外形是包围盒/主形体（不是 B-rep），`geometryFidelity` 仍是
 * `conceptual-estimate`；真正的实体布尔在 build123d 内核里对同一份 `buildConveyorParts`
 * 结果做（见 extension.ts 的导出链路，那边本来就用整机，未改动）。
 */

import type { MachineConfig } from './validate.ts';
import {
  DEFAULT_CONVEYOR,
  buildConveyorParts,
  conveyorBom,
  transferLayout,
  turnerLayout,
  type ConveyorPart,
  type ConveyorParams,
  type TransferLayout,
  type TurnerLayout
} from './conveyor-assembly.ts';
import {
  BufferTowerGeometryError,
  bufferTowerInboundParams,
  bufferTowerParamsFromConfig,
  buildBufferTowerParts,
  liftChannelSpec,
  isBufferTowerConfig,
  type ResolvedBufferTowerParams
} from './buffer-tower-assembly.ts';
import {
  generateMachineGeometry,
  shapeHalfExtents,
  type GeomBomGroup,
  type GeomJoint,
  type GeomMovingAxis,
  type GeomPart,
  type GeomRole,
  type GeomShape,
  type GeomWorkpiecePlaceholder,
  type MachineGeometry,
  type MachineGeometryOptions,
  type Vec3
} from './geometry.ts';
// 特征/件盒判据与 panel-channel 共用同一份实现（T3 P1-1）：这里不再保留第二套 featureLocalBox。
import { inspectTransform, parsePartLocalBox, worldBoxFromLocal, type FeatureGeometryFault } from './feature-box.ts';

/** 几何来源：三种——输送类参数化整机、缓存塔塔身、工位生成器代理体。 */
export type MachineGeometrySource = 'conveyor-assembly' | 'buffer-tower-assembly' | 'station-generator';

export interface ResolvedMachineGeometry {
  geometry: MachineGeometry;
  source: MachineGeometrySource;
  /** 参与干涉/评审/3D 的几何刚体数（= geometry.parts.length，不是估算） */
  partCount: number;
  /** 整机装配件数（BOM/STEP 口径）：顶升气缸的活塞杆是按刚体拆出来的，故比 partCount 少 2 */
  assemblyPartCount: number;
  /** 为什么走这条源：给工具输出与排错用，一句话 */
  reason: string;
}

/** 输送类形态 id（forms.ts）：只有它们有参数化整机。 */
export const CONVEYOR_FORM_IDS: ReadonlySet<string> = new Set(['belt-line', 'chain-line']);

/** 输送类几何 kind（forms.ts 的 geometry.kind） */
const CONVEYOR_GEOMETRY_KINDS: ReadonlySet<string> = new Set(['conveyor']);

/** 能推出整机的形态：kind 优先（form 可能只有 kind），其次 id。 */
export function isConveyorForm(form: { id?: string | undefined; kind?: string | undefined } | null | undefined): boolean {
  if (!form) return false;
  const kind = typeof form.kind === 'string' ? form.kind : '';
  const id = typeof form.id === 'string' ? form.id : '';
  return CONVEYOR_GEOMETRY_KINDS.has(kind) || CONVEYOR_FORM_IDS.has(id);
}

function isFinitePositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** 转向角：config.conveyor 显式给了就用它，否则从 turner-rotary 的分度角反推。 */
export function turnerAngleFromConfig(config: MachineConfig, explicit?: number | undefined): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) {
    return Math.min(180, Math.round(explicit));
  }
  const actuators = Array.isArray(config.actuators) ? config.actuators : [];
  const rotary = actuators.find((actuator) =>
    typeof actuator?.id === 'string' && /turner-rotary|转向/i.test(`${actuator.id} ${String(actuator.name ?? '')}`)
  );
  const range = Number(rotary?.rotationRangeDeg);
  if (Number.isFinite(range) && range > 0) return Math.min(180, Math.round(range));
  return 0;
}

/**
 * 从 config 推出输送参数。缺线体长或带宽就返回 null（**回落**而不是报错）：
 * 靠猜长度生成一台「看起来对」的整机，比老老实实退回代理体更糟。
 */
export function conveyorParamsFromConfig(config: MachineConfig): ConveyorParams | null {
  const raw = config.conveyor;
  if (!raw || typeof raw !== 'object') return null;
  if (!isFinitePositive(raw.lengthMm) || !isFinitePositive(raw.widthMm)) return null;
  // 以典型值为基线，只覆盖 config 里真给了的字段：这样外面拿到的参数是完整、可复算的一份，
  // 具体夹紧/取整仍由 buildConveyorParts 自己的 normalizeParams 做（单一实现）。
  const overrides: Partial<ConveyorParams> = {};
  for (const key of [
    'beltHeightMm',
    'pulleyDiameterMm',
    'beltThicknessMm',
    'frameSectionMm',
    'layerPitchMm',
    'transferPartLengthMm',
    'transferPartWidthMm',
    'transferPartThicknessMm'
  ] as const) {
    const value = raw[key];
    if (isFinitePositive(value)) overrides[key] = value;
  }
  if (isFinitePositive(raw.layers)) overrides.layers = Math.round(raw.layers);
  if (raw.transferPresent === true) overrides.transferPresent = true;
  // 移载与转向互斥：两个都写时交给 conveyor-assembly 的护栏判（它会给出拒建理由），
  // 这里不做静默取舍——静默取舍正是「参数不生效却看不出来」的来源。
  return {
    ...DEFAULT_CONVEYOR,
    ...overrides,
    lengthMm: raw.lengthMm,
    widthMm: raw.widthMm,
    turnerAngleDeg: turnerAngleFromConfig(config, raw.turnerAngleDeg)
  };
}

/* ------------------------------------------------------------------ *
 * ConveyorPart → GeomPart
 * ------------------------------------------------------------------ */

type LocalBox = { min: Vec3; max: Vec3 };

/**
 * 量不出件盒的**原因码**：进 `MachinePartGeometryError.fault` 与错误文案，调用方可据此分派。
 * 字符串集合本身定义在 `feature-box.ts`（那边是与 `panel-channel` 共用的同一份判据实现），
 * 这里只做类型别名 —— 两处各写一套原因码正是 T3 复审 P1-1 的根因。
 */
export type PartGeometryFault = FeatureGeometryFault;

/**
 * 件盒量不出来 → **fail-closed**，抛这个错。
 *
 * 为什么必须抛而不是返回 null / 零盒（最终复审 P2-2、本轮 P1-2）：
 *   - 旧实现在特征参数坏时 `return null`，调用方 `continue` → 该特征被**静默丢弃**，件盒偏小；
 *   - `Number(v) || 0` 把 `at` 里的 NaN 悄悄变 0 —— 那是编坐标；
 *   - 一件量不出几何的零件变成 `[0,0,0]` 的零体积点，无诊断码。
 * 三种都在「不报错地给出一个看起来正常的数」，下游（干涉/包络/通道 witness/BOM 校验）
 * 拿到的是一个假件。所以这里改成：要么给出真实的盒，要么带件号/特征号/原因码报错。
 *
 * `code` 固定为 `INVALID_PART_GEOMETRY`。判据本身与 `panel-channel` **共用 `feature-box.ts`
 * 的同一份实现**（不是"口径对齐"而是同一段代码）：差别只在遇到坏输入之后怎么办 ——
 * 那边没有诊断通道，所以剔件并把件号塞进 `invalid-shelf-geometry`，这边抛。
 * 「同一组坏特征在两处的结论一致」由 `test/machine/buffer-tower-model.test.mjs` 的
 * 交叉一致性用例直接断言（不是靠文档措辞）。**唯一例外**：件里完全没有实体特征时，
 * 通道侧只是"不成行"（它不是承托面），这边仍抛 `no-solid-feature`（碰撞体必须量得出盒）——
 * 那条政策差异也在同一个用例文件里被显式断言。
 */
export class MachinePartGeometryError extends Error {
  readonly code = 'INVALID_PART_GEOMETRY' as const;
  /** 量不出盒的件号（= ConveyorPart.id，与 BOM/STEP 件号同一套） */
  readonly partId: string;
  readonly fault: PartGeometryFault;
  /** 出问题的特征下标；件级故障（no-solid-feature / degenerate-box）为 -1 */
  readonly featureIndex: number;
  readonly featureId: string;
  readonly featureType: string;

  constructor(input: {
    partId: string;
    fault: PartGeometryFault;
    detail: string;
    featureIndex?: number;
    featureId?: string;
    featureType?: string;
  }) {
    const where = input.featureIndex === undefined || input.featureIndex < 0
      ? `零件 ${input.partId}`
      : `零件 ${input.partId} 的第 ${input.featureIndex + 1} 条特征 ${input.featureId}（type=${input.featureType}）`;
    super(
      `${where} 的几何量不出（INVALID_PART_GEOMETRY / ${input.fault}）：${input.detail}。`
        + '不按旧口径静默丢特征、不拿 0 顶替、不给零盒——请修参数，'
        + '或在建造器/导入侧把这条特征显式标成 suppressed（内核编译时本来就跳过它）'
    );
    this.name = 'MachinePartGeometryError';
    this.partId = input.partId;
    this.fault = input.fault;
    this.featureIndex = input.featureIndex ?? -1;
    this.featureId = input.featureId ?? '';
    this.featureType = input.featureType ?? '';
  }
}

/** 一件的实体特征解析结果：并集盒 + 圆柱清单 + 参与外形的特征（供缸体/活塞杆拆件用）。 */
interface PartSolidGeometry {
  box: LocalBox;
  cylinders: { axis: 'x' | 'y' | 'z'; radius: number }[];
  features: { node: ConveyorPart['features'][number]; parsed: { kind: 'box' | 'cylinder'; axis: 'x' | 'y' | 'z'; box: LocalBox } }[];
}

type PartSolidParse =
  | { kind: 'ok'; geometry: PartSolidGeometry }
  | {
    kind: 'invalid';
    fault: PartGeometryFault;
    detail: string;
    /** 出问题的特征下标；件级故障为 -1 */
    featureIndex: number;
    featureId: string;
    featureType: string;
  };

/**
 * 零件实体特征的并集包围盒 + 「是否全部为同轴圆柱」的材料。
 *
 * 判据**不在本文件里**：整件解析走 `feature-box.ts` 的 `parsePartLocalBox`，那份实现由
 * `panel-channel`（承托面行表）与本文件共用，所以「未知类型 / suppressed / 退化零盒 /
 * NaN 参数」在同一件表上不可能出现两种结论（T3 复审 P1-1）。本函数只把共享结果落成本文件
 * 的消费形状（圆柱清单 + 供拆件的特征表）。
 */
function parsePartSolids(part: ConveyorPart): PartSolidParse {
  const parsed = parsePartLocalBox(part.features);
  if (parsed.kind === 'invalid') {
    return {
      kind: 'invalid',
      fault: parsed.fault,
      detail: parsed.detail,
      featureIndex: parsed.featureIndex,
      featureId: parsed.featureId,
      featureType: parsed.featureType
    };
  }
  const cylinders: { axis: 'x' | 'y' | 'z'; radius: number }[] = [];
  const features: PartSolidGeometry['features'] = [];
  for (const entry of parsed.features) {
    features.push({
      node: entry.node,
      parsed: { kind: entry.box.shape, axis: entry.box.axis, box: { min: entry.box.min, max: entry.box.max } }
    });
    // 有长方体特征 → 不是纯圆柱件（radius = -1）；圆柱取 diameter/2，与旧口径同一个数
    cylinders.push({ axis: entry.box.axis, radius: entry.box.shape === 'cylinder' ? entry.radius : -1 });
  }
  return { kind: 'ok', geometry: { box: { min: parsed.min, max: parsed.max }, cylinders, features } };
}

/** 取件盒；量不出就抛 —— 消费方没有「静默回落」这条路。 */
function requirePartSolids(part: ConveyorPart): PartSolidGeometry {
  // 结构级坏件（review P2，第二轮）：`part.transform` 缺失时 `part.transform.rz` 会抛 TypeError，
  // 件号丢失并被归成 INTERNAL_ERROR。transform 是件级数据，同样必须按 INVALID_ARGUMENT 分类。
  const transform = inspectTransform(part?.transform);
  if (!transform.ok) {
    throw new MachinePartGeometryError({
      partId: String(part?.id ?? '?'),
      fault: 'malformed-part',
      detail: transform.detail
    });
  }
  const parsed = parsePartSolids(part);
  if (parsed.kind === 'ok') return parsed.geometry;
  throw new MachinePartGeometryError({
    partId: part.id,
    fault: parsed.fault,
    detail: parsed.detail,
    featureIndex: parsed.featureIndex,
    featureId: parsed.featureId,
    featureType: parsed.featureType
  });
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

/**
 * 外形：纯圆柱件给圆柱（包围盒就是圆柱外接盒，轴向长度即盒长），其余给长方体。
 * 这样 `screenInterference` 的 AABB 与真实件一致，`exactOverlapMm3` 也能给出
 * 圆柱的解析体积（而不是把圆柱当方块算）。
 */
function shapeOf(box: LocalBox, cylinders: { axis: 'x' | 'y' | 'z'; radius: number }[]): GeomShape {
  const size: Vec3 = [box.max[0] - box.min[0], box.max[1] - box.min[1], box.max[2] - box.min[2]];
  const axis = cylinders[0]?.axis ?? 'z';
  const allCylinders = cylinders.length > 0 && cylinders.every((item) => item.radius > 0 && item.axis === axis);
  if (allCylinders) {
    const radius = Math.max(...cylinders.map((item) => item.radius));
    // 圆柱外接盒：两个径向尺寸都应等于 2r（不满足说明还有别的特征撑开，退回长方体）
    const radial = axis === 'x' ? [1, 2] : axis === 'y' ? [0, 2] : [0, 1];
    const matches = radial.every((index) => Math.abs((size[index] ?? 0) - radius * 2) < 0.51);
    if (matches) {
      const length = axis === 'x' ? size[0] : axis === 'y' ? size[1] : size[2];
      return { type: 'cylinder', radius: round2(radius), length: round2(length), axis };
    }
  }
  return { type: 'box', size: [round2(size[0]), round2(size[1]), round2(size[2])] };
}

interface PartSemantics {
  role: GeomRole;
  bomGroup: GeomBomGroup;
  color: string;
}

const COLORS = {
  frame: '#5c646b',
  structure: '#8a949c',
  transfer: '#1f2937',
  fixture: '#f59e0b',
  actuator: '#9aa7b2',
  sensor: '#5d666e'
} as const;

/**
 * 材质 → 颜色：3D 里**不同材质必须不同色**，否则铝型材机架、Q235 加工件、45# 钢导柱
 * 在视口里是同一种灰，看图上分不出「哪件是外购钢件、哪件是铝件」。
 * 取色原则：**标识色**——四种材质必须在屏幕上能一眼分开。真实涂装里铝与钢都是灰的，
 * 那样「不同材质不同颜色」就等于没做（旧色板 AL6063 #b9c4cc 与 STEEL45 #e3eaf0 的
 * CIE76 色差只有 13.9，肉眼分不出）。改用四组不同色相：铝蓝 / 防锈红棕 / 镀锌黄 / 皮带绿，
 * 任意两色 ΔE76 ≥ 55（`machine-geometry-colors.test.mjs` 锁死这条下限）。
 * 与 `ConveyorMaterial` 一一对应，新增材质必须在这里给色，否则 type 检查会失败。
 */
export const MATERIAL_COLORS: Record<string, string> = {
  AL6063: '#7fb2e5',
  Q235: '#b0553a',
  PVC: '#2f7d4f',
  STEEL45: '#d9c24a'
};

const SEMANTICS: Array<{ test: RegExp; role: GeomRole; bomGroup: GeomBomGroup; color: string }> = [
  { test: /^dock-sensor-/, role: 'sensor', bomGroup: 'sensor:photoelectric', color: COLORS.sensor },
  { test: /^sensor-|^layer-sensor-/, role: 'sensor', bomGroup: 'sensor:photoelectric', color: COLORS.sensor },
  // 顶升移载：气缸/短带电机是执行机构，Y 短带与接料段皮带/滚筒是传动件，升降架/安装板是结构件
  { test: /^transfer-lift-cyl-|^transfer-y-motor-/, role: 'actuator', bomGroup: 'actuator:cylinder', color: COLORS.actuator },
  { test: /^transfer-y-(belt|belt-return|pulley|cheek|shaft)|^dock(?!-sensor)-/, role: 'transfer', bomGroup: 'structure', color: COLORS.transfer },
  { test: /^transfer-y-base-/, role: 'frame', bomGroup: 'structure', color: COLORS.frame },
  { test: /^turner-lift-cyl-/, role: 'actuator', bomGroup: 'actuator:cylinder', color: COLORS.actuator },
  { test: /^turner-motor$|^gearmotor$|^lift-motor$/, role: 'actuator', bomGroup: 'actuator:rotary', color: COLORS.actuator },
  { test: /^belt-|^pulley-|^tray-roller-/, role: 'transfer', bomGroup: 'structure', color: COLORS.transfer },
  { test: /^transfer-mount-plate$|^transfer-lift-beam-|^transfer-lift-riser-|^transfer-hanger-/, role: 'frame', bomGroup: 'structure', color: COLORS.frame },
  { test: /^turner-finger-|^turner-table$|^turner-ring$|^turner-lift-plate$/, role: 'fixture', bomGroup: 'structure', color: COLORS.fixture },
  { test: /^rail-|^leg-|^cross-|^endplate-|^foot-/, role: 'frame', bomGroup: 'structure', color: COLORS.frame },
  { test: /^guard-/, role: 'safety', bomGroup: 'structure', color: COLORS.structure }
];

function semanticsOf(id: string): PartSemantics {
  for (const entry of SEMANTICS) {
    if (entry.test.test(id)) return { role: entry.role, bomGroup: entry.bomGroup, color: entry.color };
  }
  return { role: 'structure', bomGroup: 'structure', color: COLORS.structure };
}

/* ------------------------------------------------------------------ *
 * 运动轴
 * ------------------------------------------------------------------ */

/** 顶升随动件：台板 / 回转支承 / 转台盘 / 支撑指 + 活塞杆（缸体固定、杆随台板走）。 */
function liftPartIds(parts: readonly ConveyorPart[]): string[] {
  return parts
    .map((part) => part.id)
    .filter((id) => /^turner-lift-plate$|^turner-ring$|^turner-table$|^turner-finger-\d+$|^turner-lift-cyl-\d+$/.test(id))
    // 气缸只取活塞杆（拆件后的 `<件号>-rod`）：缸体是固定件
    .flatMap((id) => (/^turner-lift-cyl-\d+$/.test(id) ? [`${id}-rod`] : [id]));
}

/** 转向随动件：转台盘 + 支撑指（4 折对称，转 90° 后落回同一组带缝）。 */
function rotaryPartIds(parts: readonly ConveyorPart[]): string[] {
  return parts.map((part) => part.id).filter((id) => /^turner-table$|^turner-ring$|^turner-finger-\d+$/.test(id));
}

/** 顶升随动件（移载）：升降架（横梁/侧梁/立柱）+ 4 段 Y 短带（带/回程/端滚筒/底板/侧颊）+ 同步轴 + 活塞杆。 */
function transferLiftPartIds(parts: readonly ConveyorPart[]): string[] {
  return parts
    .map((part) => part.id)
    // 升降架上的一切都随顶升轴走：横梁/侧梁/立柱 + 4 段 Y 短带（带/回程/端滚筒/底板/侧颊）+ 同步轴 + 活塞杆
    .filter((id) => /^transfer-lift-(beam-x\d+|beam-y-(left|right)|riser-\d+|cyl-\d+)$/.test(id)
      || /^transfer-y-(belt|belt-return|base)-\d+$/.test(id)
      || /^transfer-y-pulley-\d+-(in|out)$/.test(id)
      || /^transfer-y-cheek-\d+-(left|right)$/.test(id)
      || /^transfer-y-shaft-\d+$/.test(id))
    // 气缸只取活塞杆（拆件后的 `<件号>-rod`）：缸体固定在安装板上
    .flatMap((id) => (/^transfer-lift-cyl-\d+$/.test(id) ? [`${id}-rod`] : [id]));
}

/**
 * 移载随动件（+Y）：这一版移载**没有平移机构** —— 板是被 4 段 Y 短带的摩擦力搬走的，
 * 带的转动不改变任何机台零件的位姿。所以这条轴在几何里只带工件本身
 * （工件由 conveyorMovingAxes 补进去，见下方 push 轴的注释）。
 * 留这个函数是为了「哪天加了平移机构，只改这里」有唯一落点。
 */
function transferPushPartIds(_parts: readonly ConveyorPart[]): string[] {
  return [];
}

/**
 * 工件（板）占位体：**只进几何/干涉模型**，不进 BOM、不进成本、不进装配件数。
 *
 * 为什么必须有：以前 `push` 态只比机构件之间的碰撞，所以「板能不能从出料口送出去」
 * 这件事在产品检查里根本看不见 —— 只能靠单测手工注入一个 1200×800×35 的盒子才发现
 * 「板角扫切挡边 2520 mm³」。要让它成为产品级可验证项，工件就必须是一个普通零件：
 * 同一套 AABB 初筛 + 解析式确认，出现在所有碰撞对里，不写任何专用判定。
 *
 * 位姿（由下面的两条移载轴给出，见 conveyorMovingAxes）：
 * - rest： 底面 = X 带面（850），顶面 885；
 * - lift： 随升降架抬 90（前 25 mm 是拾取空行程）→ 底面 915（= Y 短带面），顶面 950；
 * - push： 在 lift 位姿上再沿 +Y 平移 1180（落到 +Y 接料段，带面同为 915）；
 * - sweep：顶升全程都带着工件（per step 平移）。
 *
 * 口径（写进报告，不许含糊）：`partCount`（几何刚体数）+1，`assemblyPartCount`（BOM/STEP 口径）不变。
 */
export const WORKPIECE_PART_ID = 'workpiece-plate';

function workpiecePart(transfer: TransferLayout): GeomPart {
  const thicknessMm = transfer.partThicknessMm;
  return {
    id: WORKPIECE_PART_ID,
    name: '工件（板件占位体）',
    role: 'workpiece',
    shape: {
      type: 'box',
      size: [round2(transfer.partLengthMm), round2(transfer.partWidthMm), round2(thicknessMm)]
    },
    // 定位在主线中心线上、底面贴带面：与真机「板压在带上」一致
    center: [0, 0, round2(transfer.partBottomRestZ + thicknessMm / 2)],
    rotationZDeg: 0,
    // 工件不是机台零件：给一个和机台都不同的颜色，并且用独立材质名（同一材质必须同一色，见 MATERIAL_COLORS）
    color: '#0ea5e9',
    material: 'PV-GLASS',
    bomGroup: 'structure',
    estimated: true,
    moving: true
  };
}

/**
 * 几何轴 id → config 执行机构的驱动点位。
 *
 * 为什么必须从 config 取：输送线族的几何轴（`transfer-lift` / `transfer-push` /
 * `turner-lift` / `turner-rotary`）以前把中文标签（"顶升到位"）塞进 `points`，
 * 而 PLC 点位表里真正存在的是 `config.actuators[].point`（`ST-TRANSFER-LIFT` 等）。
 * 两边不同源 → 联动点位显示成「未接入 PLC」。
 *
 * 只在 **id 精确相同** 时才绑定：几何轴与 config 执行机构同名是既有约定
 * （见 `transfer-unit.test.mjs` / `conveyor-turner.test.mjs`），不做模糊匹配、
 * 不按名称猜；查不到就返回 undefined，由调用方留空并让面板如实标注。
 */
function axisDriveBindings(config: unknown): (actuatorId: string) => { extend?: string; retract?: string } | undefined {
  const byId = new Map<string, { extend?: string; retract?: string }>();
  const actuators = (config as { actuators?: unknown })?.actuators;
  if (Array.isArray(actuators)) {
    for (const raw of actuators) {
      if (!raw || typeof raw !== 'object') continue;
      const record = raw as Record<string, unknown>;
      if (typeof record.id !== 'string' || record.id === '') continue;
      const binding: { extend?: string; retract?: string } = {};
      if (typeof record.extendPoint === 'string' && record.extendPoint !== '') binding.extend = record.extendPoint;
      if (typeof record.retractPoint === 'string' && record.retractPoint !== '') binding.retract = record.retractPoint;
      // 单点驱动（一个输出管两个方向）只填 extend：回程没有独立输出，不能伪造一个。
      if (binding.extend === undefined && typeof record.point === 'string' && record.point !== '') {
        binding.extend = record.point;
      }
      if (binding.extend !== undefined || binding.retract !== undefined) byId.set(record.id, binding);
    }
  }
  return (actuatorId: string) => byId.get(actuatorId);
}

/** 把驱动点位与人工说明装到轴上：points 只放 IO 点号，label 只放中文。 */
function driveOf(
  binding: { extend?: string; retract?: string } | undefined,
  labels: { extend?: string; retract?: string }
): Pick<GeomMovingAxis, 'points' | 'labels' | 'point'> {
  const points: GeomMovingAxis['points'] = {};
  if (binding?.extend) points.extend = binding.extend;
  if (binding?.retract) points.retract = binding.retract;
  return {
    points,
    labels,
    // 轴自己的点位：单点驱动就用那个驱动点；多线圈没有唯一身份，不填。
    ...(binding?.extend && binding.retract === undefined ? { point: binding.extend } : {})
  };
}

function conveyorMovingAxes(
  parts: readonly ConveyorPart[],
  turner: TurnerLayout | null,
  stationId: string,
  transfer: TransferLayout | null = null,
  bindingFor: (actuatorId: string) => { extend?: string; retract?: string } | undefined = () => undefined
): GeomMovingAxis[] {
  const axes: GeomMovingAxis[] = [];
  if (!turner && !transfer) return axes;
  if (transfer) {
    // 移载两条轴：顶升（Z）+ 移载（+Y）。3D 里先按顶升挂组（升降架 + Y 短带）
    //（buildThreeMachine 里同一件只能挂一个运动组，后写的胜出，与转向工位同一约定）。
    // 工件两条轴都要挂：先随 Y 短带抬起、再沿 +Y 送出。它不属于任何 ConveyorPart，
    // 所以在这里按 id 补进去（否则工件会永远停在 rest 位姿，push 态等于没查板）。
    const lift = [...transferLiftPartIds(parts), WORKPIECE_PART_ID];
    if (lift.length > 0) {
      // 工件的拾取空行程：板压在 X 带面（850），Y 带面静止位比带面低 25，先走 25 mm 才贴到板底。
      // 于是板在顶升轴上的位移是「轴位移 − 25」（行程 90 → 板升 65，850 → 915 = 顶升后的 Y 带面）。
      const workpiecePickupGapMm = Math.max(0, Math.round(transfer.partBottomRestZ - transfer.yBeltFaceRestZ));
      axes.push({
        actuatorId: 'transfer-lift',
        stationId,
        kind: 'linear',
        partIds: lift,
        axis: [0, 0, 1],
        pivot: [0, 0, transfer.beamBottomZ],
        strokeMm: transfer.strokeMm,
        rangeDeg: 0,
        home: 'retracted',
        durationMs: Math.round(transfer.liftSeconds * 1000),
        ...driveOf(bindingFor('transfer-lift'), { extend: '顶升到位', retract: '顶升原位' }),
        ...(workpiecePickupGapMm > 0
          ? { partPickupGapMm: { [WORKPIECE_PART_ID]: workpiecePickupGapMm } }
          : {})
      });
    }
    const push = [...transferPushPartIds(parts), WORKPIECE_PART_ID];
    if (push.length > 0) {
      axes.push({
        actuatorId: 'transfer-push',
        stationId,
        kind: 'linear',
        partIds: push,
        // 移载方向固定 +Y（板不转，整块被 Y 短带送进下游接料段）。
        // 这一版移载**没有平移机构**：Y 短带的转动只搬工件、不动任何机台零件，
        // 所以这条轴的 partIds 只有工件本身。轴本身仍是真轴（行程/时长/点位都在 config 里，
        // PLC 的 step2「移载台伸出」按它生成），只是它的「动件」是料，不是机构。
        axis: [0, 1, 0],
        pivot: [0, 0, transfer.partBottomLiftZ],
        strokeMm: transfer.pushStrokeMm,
        rangeDeg: 0,
        home: 'retracted',
        durationMs: Math.round(transfer.pushSeconds * 1000),
        ...driveOf(bindingFor('transfer-push'), { extend: '移载到位', retract: '移载回位' })
      });
    }
    return axes;
  }
  if (!turner) return axes;
  // 顺序有讲究：buildThreeMachine 里同一件只能挂一个运动组，后写的胜出。
  // 转向轴在前、顶升轴在后 —— 3D 里看到的是「台板顶着工件上升」（工位主动作），
  // 旋转在 90° 分度下落到同一组带缝，视觉上由支撑指的对称性表达。
  const rotary = rotaryPartIds(parts);
  if (rotary.length > 0) {
    axes.push({
      actuatorId: 'turner-rotary',
      stationId,
      kind: 'rotary',
      partIds: rotary,
      axis: [0, 0, 1],
      pivot: [0, 0, turner.tableCenterZ],
      strokeMm: 0,
      rangeDeg: turner.angleDeg,
      home: 'zero',
      durationMs: Math.round(turner.rotateSeconds * 1000),
      ...driveOf(bindingFor('turner-rotary'), { extend: '转向分度' })
    });
  }
  const lift = liftPartIds(parts);
  if (lift.length > 0) {
    axes.push({
      actuatorId: 'turner-lift',
      stationId,
      kind: 'linear',
      partIds: lift,
      // 几何里缸体向上伸出、config.position=[0,0,1] 同向 → 不再触发 direction-overridden
      axis: [0, 0, 1],
      pivot: [0, 0, turner.plateCenterZ],
      strokeMm: turner.strokeMm,
      rangeDeg: 0,
      home: 'retracted',
      durationMs: Math.round(turner.liftSeconds * 1000),
      ...driveOf(bindingFor('turner-lift'), { extend: '顶升到位', retract: '顶升回落' })
    });
  }
  return axes;
}

/* ------------------------------------------------------------------ *
 * 结构连接（joints）
 *
 * 只声明**装配上真实存在的连接**：横撑插纵梁、地脚旋入支腿、皮带绕包滚筒、
 * 导柱穿台板过孔…… 每条都带中文原因，评审里可以逐条看。
 * 不在这里的件对依然按 suspect 报出来 —— 声明表不是「全部放行」的白名单。
 * ------------------------------------------------------------------ */

const ID = {
  rail: /^rail-(left|right)$/,
  // ── 顶升移载 ──
  transferMount: /^transfer-mount-plate$/,
  transferHanger: /^transfer-hanger-\d+$/,
  transferCyl: /^transfer-lift-cyl-\d+$/,
  transferCylRod: /^transfer-lift-cyl-\d+-rod$/,
  transferGuide: /^transfer-guide-post-\d+$/,
  transferPlate: /^transfer-lift-plate$/,
  transferLiftBeam: /^transfer-lift-(beam-x\d+|beam-y-(left|right))$/,
  transferRiser: /^transfer-lift-riser-\d+$/,
  transferYBelt: /^transfer-y-(belt|belt-return)-\d+$/,
  transferYPulley: /^transfer-y-pulley-\d+-(in|out)$/,
  transferYBase: /^transfer-y-base-\d+$/,
  transferYCheek: /^transfer-y-cheek-\d+-(left|right)$/,
  transferYShaft: /^transfer-y-shaft-\d+$/,
  transferYMotor: /^transfer-y-motor-\d+$/,
  dockRail: /^dock-rail-(left|right)$/,
  dockBelt: /^dock-belt-(top|return)$/,
  dockPulley: /^dock-pulley-\d+$/,
  dockLeg: /^dock-leg-\d+$/,
  dockGuard: /^dock-guard-(left|right)$/,
  dockStop: /^dock-stop$/,
  dockSensor: /^dock-sensor-(inlet|outlet)$/,
  cross: /^cross-\d+$/,
  endplate: /^endplate-(head|tail)$/,
  leg: /^leg-\d+$/,
  foot: /^foot-\d+$/,
  tension: /^tension-(left|right)$/,
  beltTop: /^belt-(top|\d+)$/,
  beltReturn: /^belt-return-/,
  pulley: /^pulley-(drive|idle|tail)(-\d+)?$/,
  gearmotor: /^gearmotor$/,
  guard: /^guard-(left|right)$/,
  sensor: /^sensor-(inlet|outlet)$/,
  column: /^column-(fl|fr|bl|br)$/,
  topBeam: /^top-beam-(front|back)$/,
  trayRail: /^tray-rail-\d+-(left|right)$/,
  tray: /^tray-\d+$/,
  trayRoller: /^tray-roller-\d+-(in|out)$/,
  stop: /^stop-\d+$/,
  layerSensor: /^layer-sensor-\d+$/,
  liftPost: /^lift-post-(left|right)$/,
  liftChain: /^lift-chain-(left|right)$/,
  liftPlatform: /^lift-platform$/,
  liftMotor: /^lift-motor$/,
  turnerBase: /^turner-base-(left|right)$/,
  turnerHanger: /^turner-hanger-\d+$/,
  turnerFrame: /^turner-lift-frame$/,
  turnerCyl: /^turner-lift-cyl-\d+$/,
  turnerGuide: /^turner-guide-post-\d+$/,
  turnerPlate: /^turner-lift-plate$/,
  turnerRing: /^turner-ring$/,
  turnerTable: /^turner-table$/,
  turnerFinger: /^turner-finger-\d+$/,
  turnerMotor: /^turner-motor$/
} as const;

interface JointRule {
  a: RegExp;
  b: RegExp;
  reason: string;
}

const JOINT_RULES: readonly JointRule[] = [
  // ── 机架：纵梁 / 横撑 / 端板 / 支腿 / 地脚 ──
  { a: ID.rail, b: ID.cross, reason: '横撑两端靠角件与螺栓固定在纵梁内侧（型材 T 槽连接）' },
  { a: ID.rail, b: ID.endplate, reason: '头尾端板贴纵梁端面用螺栓固定（滚筒轴承座安装面）' },
  { a: ID.rail, b: ID.leg, reason: '支腿顶板与纵梁底面贴合，角件 + 螺栓固定' },
  { a: ID.rail, b: ID.tension, reason: '尾部张紧滑座骑在纵梁上，沿纵梁滑动调张紧' },
  { a: ID.leg, b: ID.foot, reason: '可调地脚螺杆旋入支腿底面螺纹孔' },
  { a: ID.leg, b: ID.tension, reason: '张紧调节螺杆旋入支腿上的 M10 螺纹孔（滑座本身骑在纵梁上）' },
  { a: ID.leg, b: ID.cross, reason: '下横撑与支腿用角件连接（同一安装节点）' },
  { a: ID.cross, b: ID.gearmotor, reason: '减速电机安装座固定在横撑/纵梁外侧，输出轴插入滚筒轴端' },
  { a: ID.rail, b: ID.gearmotor, reason: '减速电机用安装法兰夹在纵梁外侧（留 5 mm 安装面间隙）' },
  { a: ID.leg, b: ID.gearmotor, reason: '减速电机安装座与支腿共用尾部安装节点' },
  { a: ID.guard, b: ID.rail, reason: '侧挡边支架固定在纵梁上沿' },
  { a: ID.sensor, b: ID.rail, reason: '光电支架夹在纵梁外侧' },
  // ── 输送面：皮带 / 滚筒 ──
  { a: ID.beltTop, b: ID.pulley, reason: '皮带上行程绕包头尾滚筒（包角处切向接触）' },
  { a: ID.beltReturn, b: ID.pulley, reason: '皮带回程绕包头尾滚筒（包角处切向接触）' },
  { a: ID.tension, b: ID.pulley, reason: '尾部张紧滑座夹持尾滚筒轴承座（螺杆推拉调张紧）' },
  // ── 立体缓存：立柱 / 顶部横梁 / 托架层 ──
  { a: ID.column, b: ID.topBeam, reason: '顶部横梁与立柱端面用角件连成门架' },
  { a: ID.column, b: ID.rail, reason: '缓存立柱坐在纵梁外侧的安装板上' },
  { a: ID.column, b: ID.trayRail, reason: '托条两端搭在缓存立柱上（层高由立柱孔位决定）' },
  { a: ID.trayRail, b: ID.tray, reason: '托板放在两根托条上（留 5 mm 装配间隙）' },
  { a: ID.tray, b: ID.trayRoller, reason: '层内传动辊装在托板缺口处' },
  { a: ID.tray, b: ID.stop, reason: '层挡停板用螺栓固定在托板上' },
  { a: ID.column, b: ID.layerSensor, reason: '层到位光电支架夹在立柱上' },
  { a: ID.liftPost, b: ID.rail, reason: '升降导柱下端固定在纵梁上的安装座' },
  { a: ID.liftPost, b: ID.liftChain, reason: '升降链条沿导柱布置（链轮挂在导柱顶端）' },
  { a: ID.liftPost, b: ID.liftPlatform, reason: '升降台沿两根导柱上下滑动（导套配合）' },
  { a: ID.liftChain, b: ID.liftPlatform, reason: '升降台由两侧链条牵引' },
  { a: ID.column, b: ID.liftMotor, reason: '升降减速电机挂在立柱外侧（留 5 mm 安装面）' },
  // ── 转向工位：底座框架 / 下沉框架 / 顶升气缸 / 导柱 / 台板 / 回转支承 / 转台盘 / 支撑指 ──
  { a: ID.turnerBase, b: ID.rail, reason: '底座框架坐在两侧纵梁上沿（螺栓固定）' },
  { a: ID.turnerBase, b: ID.turnerHanger, reason: '吊柱上端焊在底座框架上' },
  { a: ID.turnerHanger, b: ID.rail, reason: '吊柱上端挂在纵梁内侧（角件固定）' },
  { a: ID.turnerHanger, b: ID.turnerFrame, reason: '吊柱下端与下沉底盘焊接（底盘吊在纵梁下方）' },
  { a: ID.turnerFrame, b: ID.turnerCyl, reason: '顶升气缸法兰坐在下沉底盘上（螺栓固定）' },
  { a: ID.turnerFrame, b: ID.turnerGuide, reason: '升降导向柱下端装在底盘上' },
  { a: ID.turnerFrame, b: ID.turnerMotor, reason: '转向减速电机坐在底盘上（不随台板升降）' },
  { a: ID.turnerGuide, b: ID.turnerPlate, reason: '导向柱穿过台板 φ26 过孔（滑动配合，孔径比柱径大 4 mm）' },
  { a: ID.turnerPlate, b: ID.turnerCyl, reason: '顶升气缸活塞杆顶住台板底面（推力面）' },
  { a: ID.turnerPlate, b: ID.turnerRing, reason: '回转支承外圈用螺栓固定在升降台板上' },
  { a: ID.turnerRing, b: ID.turnerTable, reason: '转台盘坐在回转支承内圈上（随内圈转动）' },
  { a: ID.turnerTable, b: ID.turnerFinger, reason: '支撑指立柱装在转台盘上（4 折对称，穿带缝升降）' },
  { a: ID.turnerPlate, b: ID.turnerFinger, reason: '支撑指立柱穿过台板定位孔，随台板一起升降' },
  { a: ID.turnerMotor, b: ID.turnerTable, reason: '转向电机输出轴与转台盘同轴（齿轮/联轴器传动）' },
  // ── 顶升移载：安装板 / 气缸 / 导柱 / 升降架 / Y 短带 / 同步轴 / 接料段 ──
  { a: ID.transferMount, b: ID.transferHanger, reason: '吊柱下端与安装板焊接（安装板吊在纵梁之间）' },
  { a: ID.transferHanger, b: ID.rail, reason: '吊柱上端挂在纵梁内侧面（角件固定）' },
  { a: ID.transferMount, b: ID.transferCyl, reason: '顶升气缸法兰坐在安装板上（螺栓固定）' },
  { a: ID.transferMount, b: ID.transferCylRod, reason: '活塞杆穿过安装板中心导套（滑动配合；杆尾缩回时插在缸体内）' },
  { a: ID.transferMount, b: ID.transferGuide, reason: '导向柱下端装在安装板上' },
  { a: ID.transferCyl, b: ID.transferLiftBeam, reason: '顶升气缸活塞杆顶住升降架横梁底面（推力面，两缸同步）' },
  { a: ID.transferGuide, b: ID.transferLiftBeam, reason: '导向柱穿过升降架横梁导套（滑动配合，全程抗偏载）' },
  { a: ID.transferLiftBeam, b: ID.transferRiser, reason: '立柱（Y 短带模块支座）立在升降架横梁上（螺栓固定）' },
  { a: ID.transferRiser, b: ID.transferYBase, reason: 'Y 短带底板坐在立柱顶面（同一条升降架上，四段同步升降）' },
  { a: ID.transferYBase, b: ID.transferYBelt, reason: 'Y 短带绕在底板两端的端滚筒上（带上行程/回程）' },
  { a: ID.transferYBase, b: ID.transferYPulley, reason: '端滚筒轴承座装在短带底板上' },
  { a: ID.transferYBase, b: ID.transferYCheek, reason: '侧颊用螺栓固定在短带底板两侧（挡住皮带跑偏）' },
  { a: ID.transferYBelt, b: ID.transferYPulley, reason: '短带绕包端滚筒（包角处切向接触）' },
  { a: ID.transferYShaft, b: ID.transferYPulley, reason: '同一带缝的两段短带共用同步轴（同速，否则板会歪）' },
  { a: ID.transferYShaft, b: ID.transferYCheek, reason: '同步轴穿过侧颊上的轴承孔（两端各一只轴承座）' },
  { a: ID.transferYMotor, b: ID.transferMount, reason: '短带驱动电机挂在安装板下方（经伸缩万向轴驱动同步轴）' },
  { a: ID.dockRail, b: ID.dockPulley, reason: '接料段滚筒的轴承座装在两侧纵梁上' },
  { a: ID.dockRail, b: ID.dockBelt, reason: '接料段皮带绕包两端滚筒（包角处切向接触）' },
  { a: ID.dockBelt, b: ID.dockPulley, reason: '接料段皮带绕包两端滚筒（包角处切向接触）' },
  { a: ID.dockRail, b: ID.dockLeg, reason: '对接段支腿顶板与纵梁底面贴合' },
  { a: ID.dockRail, b: ID.dockGuard, reason: '对接段挡边支架固定在纵梁上沿' },
  { a: ID.dockGuard, b: ID.dockStop, reason: '挡停板两端与挡边螺栓连接（同一端部安装节点）' },
  { a: ID.dockRail, b: ID.dockSensor, reason: '对接段光电支架夹在纵梁外侧' }
];

/** 某对零件是否属于已声明的装配连接；不属于返回 null（交回干涉初筛判 suspect）。 */
export function conveyorJointReason(a: string, b: string): string | null {
  for (const rule of JOINT_RULES) {
    if ((rule.a.test(a) && rule.b.test(b)) || (rule.a.test(b) && rule.b.test(a))) return rule.reason;
  }
  return null;
}

/**
 * 零件在世界坐标里的外形盒（并集包围盒 + 绕 Z 旋转后的中心偏移）。
 *
 * 件盒量不出（`INVALID_PART_GEOMETRY`）时**抛错**，不回落旧静默路径：这里没有诊断通道，
 * 而返回零盒/偏小的盒都会让干涉、包络、通道 witness 一起变成假数据。
 * 需要「逐件记账」而不是整体失败时，调用方应先自己 `try/catch` 并把件号记进报表
 * （本模块的消费方 `conveyorGeometryFromParts` 选择整机 fail-closed）。
 */
export function partWorldBounds(part: ConveyorPart): { min: Vec3; max: Vec3; center: Vec3; half: Vec3 } {
  return worldBoundsOfBox(part, requirePartSolids(part).box);
}

/**
 * 由「已量出的局部盒」算世界盒：`partWorldBounds` 与拆件映射共用一个实现。
 *
 * 旋转 + 平移 + 旋转后 AABB **不在本文件里**：走 `feature-box.ts` 的 `worldBoxFromLocal`，
 * 与 `panel-channel` 的承托面行表是同一段代码（review P2 第二轮把两份手写 `rotateLocal` /
 * `rotate2` 合成一份）。本文件只保留消费政策（坏件抛错）。
 */
function worldBoundsOfBox(part: ConveyorPart, box: LocalBox): { min: Vec3; max: Vec3; center: Vec3; half: Vec3 } {
  return worldBoxFromLocal(part.transform, box);
}

/** 整机装配里所有真实连接（每对只出一条；只出「装配上确实相接」的对）。 */
export function conveyorJoints(parts: readonly ConveyorPart[]): GeomJoint[] {
  // 只声明**几何上确实相接**的件对：按外形盒判定（含 1 mm 装配容差）。
  // 不按 id 规则全量铺开 —— 全量声明等于给所有同名件族开后门，真互穿会被一起放行。
  const boxes = parts.map(partWorldBounds);
  const touches = (a: number, b: number): boolean => {
    const boxA = boxes[a];
    const boxB = boxes[b];
    if (!boxA || !boxB) return false;
    for (let axis = 0; axis < 3; axis += 1) {
      const overlap = Math.min(boxA.max[axis] ?? 0, boxB.max[axis] ?? 0) - Math.max(boxA.min[axis] ?? 0, boxB.min[axis] ?? 0);
      if (overlap < -1) return false;
    }
    return true;
  };
  const joints: GeomJoint[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    for (let j = i + 1; j < parts.length; j += 1) {
      const a = parts[i]?.id;
      const b = parts[j]?.id;
      if (!a || !b) continue;
      if (!touches(i, j)) continue;
      const reason = conveyorJointReason(a, b);
      if (reason) joints.push({ a, b, reason });
    }
  }
  return joints;
}

/* ------------------------------------------------------------------ *
 * 映射 + 整机几何
 * ------------------------------------------------------------------ */

export interface ConveyorGeometryOptions {
  /** 运动轴挂在哪个工位名下；参数化整机没有工位底板，缺省空串 */
  stationId?: string;
  /**
   * 几何来源标注。缺省 `conveyor-assembly`；缓存塔塔身（同一个 ConveyorPart 管线）
   * 传 `buffer-tower-assembly`，让评审/干涉/3D 知道这不是「输送线的多层缓存」。
   */
  geometrySource?: MachineGeometry['geometrySource'];
}

/**
 * 一件（或拆成两件）映射结果。为什么会「一式两件」：
 *
 * 顶升气缸在整机 BOM 里是一件（真机整件采购，B-Rep 布尔求并后也是一坨实体），
 * 但**几何上缸体与活塞杆是两个刚体**：顶升时只有活塞杆随台板走、缸体不动。
 * 把两者放进一件，rest/lift 两态的重叠就完全一样 —— 三态检查退化成复制静态位姿
 * （eval t05 直接判 FAIL），行程也表达不出来。所以这一对按刚体拆开：
 * 缸体沿用原件号，活塞杆用 `<件号>-rod`，两件同属 turner-lift 执行机构，
 * 配合面交给干涉层的 mateReason 判定（同轴嵌套，不是设计干涉）。
 */
export interface MappedSolid {
  id: string;
  name: string;
  shape: GeomShape;
  center: Vec3;
  /** 来自哪个整机装配件（BOM/STEP 按它归属） */
  parentId: string;
  /** 是否随顶升轴运动 */
  moving: boolean;
}

/** 把一件整机零件拆成几何刚体：默认 1:1，只有「同轴双径圆柱」按缸体/活塞杆拆两件。 */
function mappedSolids(part: ConveyorPart): MappedSolid[] {
  // 与 partWorldBounds 用**同一个**三态解析：参数坏 / 类型不认识 → 当场抛 INVALID_PART_GEOMETRY。
  // 旧实现在这里 `.filter(parsed !== null)`，坏特征被静默剔掉，件盒偏小且无诊断码。
  const solid = requirePartSolids(part);
  const features = solid.features;

  // 只认「全部实体特征都是同轴 Z 向圆柱、且恰好两种直径」的件（顶升气缸就是这一种）。
  const allZCylinders = features.length >= 2
    && features.every(({ parsed }) => parsed.kind === 'cylinder' && parsed.axis === 'z');
  const coaxial = allZCylinders && features.every(({ parsed }) => {
    const centerX = (parsed.box.min[0] + parsed.box.max[0]) / 2;
    const centerY = (parsed.box.min[1] + parsed.box.max[1]) / 2;
    return Math.abs(centerX) < 0.51 && Math.abs(centerY) < 0.51;
  });
  const radii = new Set(features.map(({ node }) => Number((node.params as Record<string, unknown>).diameter)));
  if (coaxial && radii.size === 2) {
    const sorted = [...radii].sort((a, b) => b - a);
    const bodyDiameter = sorted[0] ?? 0;
    const rodDiameter = sorted[1] ?? 0;
    const pick = (diameter: number) => features.filter(({ node }) => Number((node.params as Record<string, unknown>).diameter) === diameter);
    const bodyBox = unionBox(pick(bodyDiameter).map((entry) => entry.parsed.box));
    const rodBox = unionBox(pick(rodDiameter).map((entry) => entry.parsed.box));
    const base = part.transform;
    return [
      {
        id: part.id,
        name: part.name,
        shape: { type: 'cylinder', radius: round2(bodyDiameter / 2), length: round2(bodyBox.max[2] - bodyBox.min[2]), axis: 'z' },
        center: [round2(base.x), round2(base.y), round2(base.z + (bodyBox.min[2] + bodyBox.max[2]) / 2)],
        parentId: part.id,
        moving: false
      },
      {
        id: `${part.id}-rod`,
        name: `${part.name} 活塞杆`,
        shape: { type: 'cylinder', radius: round2(rodDiameter / 2), length: round2(rodBox.max[2] - rodBox.min[2]), axis: 'z' },
        center: [round2(base.x), round2(base.y), round2(base.z + (rodBox.min[2] + rodBox.max[2]) / 2)],
        parentId: part.id,
        moving: true
      }
    ];
  }

  const { box, cylinders } = solid;
  const bounds = worldBoundsOfBox(part, box);
  return [{
    id: part.id,
    name: part.name,
    shape: shapeOf(box, cylinders),
    center: [round2(bounds.center[0]), round2(bounds.center[1]), round2(bounds.center[2])],
    parentId: part.id,
    moving: false
  }];
}

function unionBox(boxes: LocalBox[]): LocalBox {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const box of boxes) {
    for (let axis = 0; axis < 3; axis += 1) {
      min[axis] = Math.min(min[axis] ?? Infinity, box.min[axis] ?? 0);
      max[axis] = Math.max(max[axis] ?? -Infinity, box.max[axis] ?? 0);
    }
  }
  return { min, max };
}

/** 参数化整机 → MachineGeometry（同一份零件表；缸体/活塞杆按刚体拆两件）。 */
export function conveyorGeometryFromParts(
  parts: readonly ConveyorPart[],
  config: MachineConfig,
  params: ConveyorParams,
  options: ConveyorGeometryOptions = {}
): MachineGeometry {
  const stationId = options.stationId ?? '';
  const turner = turnerLayout(params);
  const transfer = transferLayout(params);
  const axes = conveyorMovingAxes(parts, turner, stationId, transfer, axisDriveBindings(config));
  const liftIds = new Set(liftPartIds(parts));
  const rotaryIds = new Set(rotaryPartIds(parts));
  const transferLiftIds = new Set(transferLiftPartIds(parts));
  const transferPushIds = new Set(transferPushPartIds(parts));
  const solids = parts.flatMap(mappedSolids);
  const materialOf = new Map(parts.map((part) => [part.id, part.material]));

  let min: Vec3 = [Infinity, Infinity, Infinity];
  let max: Vec3 = [-Infinity, -Infinity, -Infinity];
  const geometryParts: GeomPart[] = solids.map((solid) => {
    const lift = solid.moving || liftIds.has(solid.id) || transferLiftIds.has(solid.id);
    const semantics = semanticsOf(solid.parentId);
    const actuatorId = transferLiftIds.has(solid.id)
      ? 'transfer-lift'
      : transferPushIds.has(solid.id)
        ? 'transfer-push'
        : lift
          ? 'turner-lift'
          : rotaryIds.has(solid.id)
            ? 'turner-rotary'
            : actuatorOfPart(solid.parentId);
    const geomPart: GeomPart = {
      id: solid.id,
      name: solid.name,
      role: semantics.role,
      shape: solid.shape,
      center: solid.center,
      rotationZDeg: 0,
      // 材质定色：视口里铝件 / Q235 件 / 45# 钢件 / PVC 皮带必须一眼能分开
      color: MATERIAL_COLORS[materialOf.get(solid.parentId) ?? ''] ?? semantics.color,
      material: materialOf.get(solid.parentId) ?? 'Q235',
      bomGroup: semantics.bomGroup,
      ...(actuatorId ? { actuatorId } : {}),
      ...(lift ? { moving: true as const } : {})
    };
    const half = shapeHalfExtents(solid.shape);
    for (let axis = 0; axis < 3; axis += 1) {
      min[axis] = Math.min(min[axis] ?? Infinity, (solid.center[axis] ?? 0) - (half[axis] ?? 0));
      max[axis] = Math.max(max[axis] ?? -Infinity, (solid.center[axis] ?? 0) + (half[axis] ?? 0));
    }
    return geomPart;
  });

  if (!Number.isFinite(min[0])) {
    min = [0, 0, 0];
    max = [0, 0, 0];
  }

  // 工件（板）占位体：只在移载机型上产出（rest 底 = 带面，随两条移载轴走）。
  // 它作为**普通件**参与全部碰撞对（含 sweep），但不进 BOM / 成本 / 装配件数：
  // 后三者都从 `parts`（ConveyorPart 表，见 conveyorBom/conveyorAssembly）出，工件只加在几何刚体层。
  if (transfer) {
    const workpiece = workpiecePart(transfer);
    geometryParts.push(workpiece);
    const half = shapeHalfExtents(workpiece.shape);
    for (let axis = 0; axis < 3; axis += 1) {
      min[axis] = Math.min(min[axis] ?? Infinity, (workpiece.center[axis] ?? 0) - (half[axis] ?? 0));
      max[axis] = Math.max(max[axis] ?? -Infinity, (workpiece.center[axis] ?? 0) + (half[axis] ?? 0));
    }
  }

  const envelope: Vec3 = [round2(max[0] - min[0]), round2(max[1] - min[1]), round2(max[2] - min[2])];
  const bom = conveyorBom(parts).map((row) => ({
    name: row.name,
    spec: row.spec,
    qty: row.qty,
    material: row.material
  }));

  return {
    schemaVersion: 1,
    kind: 'machine-geometry',
    machineId: config.id,
    name: config.name,
    units: 'mm',
    upAxis: 'z',
    geometrySource: options.geometrySource ?? 'conveyor-assembly',
    // 装配件数与几何刚体数分开报：85 件装配 + 2 根活塞杆 = 87 个刚体（见 mappedSolids）
    assemblyPartCount: parts.length,
    // 件的外形是参数化整机零件的包围盒/主形体（不是 B-rep）；实体布尔在 build123d 内核里对
    // 同一份 buildConveyorParts 结果做，两边零件表一致。
    geometryFidelity: 'conceptual-estimate',
    process: 'conveyor',
    layout: 'linear',
    envelope,
    bounds: { min, max },
    tableHeight: params.beltHeightMm ?? 850,
    // 参数化整机没有工位底板/门架：stations 为空，工位信息仍在 config.stations 里。
    stations: [],
    parts: geometryParts,
    moving: axes,
    joints: conveyorJoints(parts),
    structureBom: bom,
    assumptions: [
      `几何来源：conveyor-assembly 参数化整机（${parts.length} 件），与 STEP/GLB/BOM 同一份零件表`,
      `输送参数：线体长 ${params.lengthMm} mm、带宽 ${params.widthMm} mm、皮带面高 ${params.beltHeightMm ?? 850} mm` +
        `${turner ? `、转向工位 ${turner.angleDeg}°（顶升行程 ${turner.strokeMm} mm、${turner.beltCount} 条窄带并联）` : ''}` +
        `${transfer ? `、顶升移载（顶升 ${transfer.strokeMm} mm + 沿 +Y 移载 ${transfer.pushStrokeMm} mm、${transfer.beltCount} 条窄带并联、下游对接段 ${Math.round(transfer.dockWidthMm)}×${Math.round(transfer.dockLengthMm)} mm）` : ''}`,
      '零件外形取参数化件的并集包围盒（纯圆柱件给圆柱），是代理体而不是 B-rep；'
        + '实体布尔干涉在 build123d 内核里对同一份零件表做，本模块只做 AABB 初筛与解析式确认',
      `${transfer
        ? `工件（板）${transfer.partLengthMm}×${transfer.partWidthMm}×${transfer.partThicknessMm} mm 作为占位体进几何：`
          + `rest 底面贴带面 ${transfer.partBottomRestZ}、lift 抬到底面 ${transfer.partBottomLiftZ}、push 再沿 +Y 移 ${transfer.pushStrokeMm}；`
        : '本机型没有移载工位，不建工件占位体；'}`
        + '它只参与干涉检查，不进 BOM/成本/装配件数（几何刚体数含它，装配件数不含）'
    ],
    warnings: []
  };
}

/** 零件 id → 是否为执行机构件（无运动轴的电机/气缸） */
function actuatorOfPart(id: string): string | undefined {
  if (/^gearmotor$/.test(id)) return 'conveyor-drive';
  if (/^turner-motor$|^lift-motor$/.test(id)) return 'lift-motor';
  if (/^turner-lift-cyl-/.test(id)) return 'turner-lift';
  // 移载：气缸固定件与 Y 短带驱动电机归到对应轴（随动件在上面按 id 集单独判定，优先）
  if (/^transfer-lift-cyl-/.test(id)) return 'transfer-lift';
  if (/^transfer-push-/.test(id)) return 'transfer-push';
  return undefined;
}


/* ------------------------------------------------------------------ *
 * 唯一入口
 * ------------------------------------------------------------------ */

/** 与 generateMachineGeometry 相同的入参口径：config 或「带 config 的方案对象」。 */
export type MachineGeometryInput = MachineConfig | {
  config: MachineConfig;
  form?: { id?: unknown; geometry?: { kind?: unknown } } | undefined;
};

function isDesignLike(value: MachineGeometryInput): value is { config: MachineConfig; form?: { id?: unknown; geometry?: { kind?: unknown } } } {
  return typeof value === 'object' && value !== null && 'config' in value && typeof (value as { config: unknown }).config === 'object';
}

/**
 * 地面线守卫：塔件一律不得低于 z=0。
 *
 * 为什么单独导出：`arch §9` 的验收第 5 条写着 `minZ ≥ 0`，但以前只有一条测试拿**好参数**
 * 验过一次，运行时没有任何守卫 —— 建造器基准一改就没人拦。导出后测试可以直接对零件表
 * 注入「整体下移」的负例，不必绕参数校验。
 */
export function assertTowerAboveGround(
  parts: readonly ConveyorPart[],
  context: { inbound: { beltHeightMm: number }; columnHeightMm: number }
): number {
  const minZ = Math.min(...parts.map((part) => partWorldBounds(part).min[2]));
  if (!Number.isFinite(minZ) || minZ < 0) {
    throw new BufferTowerGeometryError(
      `缓存塔零件落到地面以下：最低件 z=${Number.isFinite(minZ) ? Math.round(minZ * 10) / 10 : minZ} mm（`
        + `inbound.beltHeightMm=${context.inbound.beltHeightMm}、柱高 ${context.columnHeightMm}）。`
        + '要么抬高 beltHeightMm，要么修建造器的地面基准'
    );
  }
  return minZ;
}

/**
 * 升降轴的**随动件族**。
 *
 * 现有塔身建造器只建一块 `lift-platform`；通道方案（侧叉 / 梳齿）会把台面拆成
 * 横梁 + 2 根叉臂 / 3 根叉指 —— 运动轴要一次带走**多件**。族名写在这里而不是写死
 * `'lift-platform'`：件号一换轴不用改；反过来，任何方案都必须落在这些前缀里，
 * 否则「轴建起来了但只带走一件」这种半接线会静默通过干涉/联动。
 */
const TOWER_LIFT_PART_PATTERNS: readonly RegExp[] = [
  /^lift-platform$/,
  /^lift-carriage$/,
  /^lift-fork-/,
  /^lift-finger-/
];

/**
 * 缓存塔的升降轴：静态几何只建**一个**台面（或按方案拆成多件），但这条轴必须存在且行程到顶。
 *
 * 为什么不能只靠 `conveyorMovingAxes`：那条函数只认转向/移载工位（turner/transfer），
 * 缓存塔两者都没有，于是塔会报 `movingAxes: 0` —— 一个「有 16 层、但一条运动轴都没有」的塔，
 * 干涉/联动会把它当纯静态货架读。这里按塔的参数显式给出这条轴（仍然只是**示意**：
 * 伺服/抱闸/防坠/层定位都不在本模块内）。
 *
 * 多件口径（本轮新增；旧单件行为一字未改）：
 * - 只找到 `lift-platform` 一件 → `partIds` 仍为 `['lift-platform']`、`pivot` 仍为
 *   `[0, 0, platform.transform.z]`（= 台面建模位，不是层平面）；
 * - 找到多件（横梁 + 叉臂 / 叉指）→ `partIds` 按零件表顺序全带走，`pivot` 取这些件
 *   **世界包围盒 z 的中心**（叉臂与横梁不在同一 z，用第一件的 transform 会给出偏移基准）；
 * - 一件都没有 → 仍然**抛错**：缺件是建造器缺陷，不是「静默 0 条运动轴」。
 */
export function towerLiftAxis(
  parts: readonly ConveyorPart[],
  params: ResolvedBufferTowerParams
): GeomMovingAxis {
  const moving = parts.filter((part) => TOWER_LIFT_PART_PATTERNS.some((pattern) => pattern.test(part.id)));
  // 缺件不再静默返回 null（那会变成「16 层的塔、0 条运动轴」而没人报错）：
  // 塔的轴是塔身几何的一部分，缺件就是建造器缺陷。
  if (moving.length === 0) {
    throw new BufferTowerGeometryError(
      '缓存塔缺少升降运动件（lift-platform / lift-carriage / lift-fork-* / lift-finger-*）：'
        + '升降轴无法建立（塔身建造器缺陷，不是参数问题）'
    );
  }
  // 单件保持旧口径（pivot = 台面建模位）；多件取包围盒 z 中心（叉臂与横梁不在同一 z）
  let pivotZ: number;
  if (moving.length === 1) {
    pivotZ = moving[0]!.transform.z;
  } else {
    const bounds = moving.map((part) => partWorldBounds(part));
    const minZ = Math.min(...bounds.map((bound) => bound.min[2]));
    const maxZ = Math.max(...bounds.map((bound) => bound.max[2]));
    pivotZ = Math.round(((minZ + maxZ) / 2) * 10) / 10;
  }
  return {
    actuatorId: 'tower-lift',
    // 参数化整机没有工位底板：塔的运动轴不挂工位（与 conveyor-assembly 的轴同一口径）
    stationId: '',
    kind: 'linear',
    partIds: moving.map((part) => part.id),
    axis: [0, 0, 1],
    // pivot = 运动件包围盒 z 中心（不是层平面）：状态化干涉按 strokeMm 平移运动件，pivot 只用于说明基准
    pivot: [0, 0, pivotZ],
    strokeMm: params.liftTravelMm,
    rangeDeg: 0,
    home: 'retracted',
    // 只给一个量级（单层 180 mm 层距、双链牵引的常见速度），不是伺服曲线；
    // 联动时间线如要精确值，必须由工程师给，不能拿这个数当验收。
    durationMs: Math.round((params.liftTravelMm / 200) * 1000),
    points: { extend: 'DO-TOWER-LIFT-UP', retract: 'DO-TOWER-LIFT-DOWN' },
    // 人工说明只放 labels：points 必须是 IO 点号，否则联动点位表/PLC 对账会把
    // 「到第 16 层」当点位名（本轮之前的写法就是这个缺陷）。
    labels: { extend: `到第 ${params.levels} 层`, retract: '回第 1 层（进出料）' },
    // 联动视图只看这个字段：没有它，轴会被判成「没点位、播放不驱动」
    point: 'DI-TOWER-LIFT-LEVEL',
    // 行程不是 config.actuators[].travelMm 给的（塔的 config.actuators 为空），
    // 而是塔参数 (层数−1)×层距 派生的几何标注：干涉/联动必须按「精度更低」读它。
    strokeSource: 'geometry'
  };
}

/**
 * 塔的板件：**真实几何刚体**（`role='workpiece'`、`moving:false`），尺寸/中心/底高一律从
 * `params.panel` + `params.inbound.beltHeightMm` 派生 —— 与 `workpiecePlaceholder` 是同一份来源，
 * 不许各写一套数。
 *
 * 口径（与输送线移载工件的既有先例一致）：**`geometry.parts` = 碰撞刚体 = `ConveyorPart` 表 + 1 块板**
 * （2/8/16 层 = 49/91/147）；板**不进** `ConveyorPart` 表 —— `assemblyPartCount` 仍是建造器件数，
 * 只有 `partCount = assemblyPartCount + 1`，BOM（16 层 96 行 / qty 146）、成本、容量一件不动。
 *
 * **制造导出不是「一件不动」**：STL / glTF / sidecar → STEP 走 `geometry-export.ts` 的
 * `machineExportParts(geometry)`，塔整机上按 id + `role=workpiece` 把这块板**排除** —— 导出件集 =
 * `ConveyorPart` 表 = 48/90/146（16 层即 BOM qty 146），不会跟着碰撞集变成 49/91/147。别把
 * `geometry.parts.length` 或 `partCount` 当 STEP/STL 件数读。
 *
 * 它**不挂**升降轴：`towerLiftAxis` 的 `partIds` 仍只含 `lift-platform`（行程 2700 是台面的，
 * 不是板的）。把板挂进轴会让 sweep 命中从 405 变 1070，那是另一轮机构设计，不是本轮的语义接线。
 */
export function towerWorkpiecePart(params: ResolvedBufferTowerParams): GeomPart {
  const thickness = params.panel.thicknessMm;
  const bottomZ = params.inbound.beltHeightMm;
  return {
    id: WORKPIECE_PART_ID,
    name: '工件（板件 · 真实碰撞件）',
    role: 'workpiece',
    shape: {
      type: 'box',
      size: [round2(params.panel.lengthMm), round2(params.panel.widthMm), round2(thickness)]
    },
    center: [0, 0, round2(bottomZ + thickness / 2)],
    rotationZDeg: 0,
    // 与转移工位的老工件件同色同材质：视口里板必须和机台件一眼分开
    color: '#0ea5e9',
    material: 'PV-GLASS',
    bomGroup: 'structure',
    estimated: true,
    moving: false
  };
}

/**
 * 板件占位体：**由 `towerWorkpiecePart` 的同一件投影出来**（不是另建一份数据）。
 *
 * `inCollisionSet` 由调用方按「`parts` 里是否存在**同一件成员**」显式传入：同 id +
 * `role='workpiece'` + box `size`/`center` 在 ±EPS 内一致 + `rotationZDeg` **有限**且周期等价，缺一不算；
 * id 相同但 role/尺寸/中心/朝向不符的件不是同一件成员（同 id 的托板/夹具件、同尺寸同中心但转 90° 的件都不算）——
 * 建造器这边给的是派生结果（塔几何确实 push 了这件板），不是手写常量；消费方（`panel-channel.ts`
 * 的 `panelSourceOfGeometry`）也不会信这个字段，而是按同一身份判据自己再判一次。
 */
export function towerWorkpiecePlaceholder(part: GeomPart, inCollisionSet: boolean): GeomWorkpiecePlaceholder {
  const size = part.shape.type === 'box'
    ? part.shape.size
    : [0, 0, 0] as Vec3;
  const thickness = Number(size[2] ?? 0);
  return {
    ...part,
    name: '工件（板件占位体 · 由碰撞件投影）',
    sizeMm: [round2(Number(size[0])), round2(Number(size[1])), round2(thickness)],
    bottomZmm: round2(Number(part.center[2]) - thickness / 2),
    inCollisionSet
  };
}

/** 塔身几何的收尾：标 source 派生的假设/告警，并把唯一台面标成随动件。 */
function towerGeometry(
  parts: readonly ConveyorPart[],
  config: MachineConfig,
  params: ResolvedBufferTowerParams
): MachineGeometry {
  const base = conveyorGeometryFromParts(parts, config, bufferTowerInboundParams(params), {
    geometrySource: 'buffer-tower-assembly'
  });
  const axis = towerLiftAxis(parts, params);
  const partsWithMoving = base.parts.map((part) => (axis.partIds.includes(part.id) ? { ...part, moving: true as const, actuatorId: axis.actuatorId } : part));
  // 板：真实碰撞件（几何刚体层）。装配件数仍是建造器件数 —— 它不进 ConveyorPart 表。
  const panelPart = towerWorkpiecePart(params);
  const geometryParts = [...partsWithMoving, panelPart];
  // 引用同一性：板就是刚 push 进去的这一件（同 id + 全字段天然成立），不是按 id 去 parts 里猜。
  const panelInParts = geometryParts.some((part) => part === panelPart);
  const panel = towerWorkpiecePlaceholder(panelPart, panelInParts);
  assertTowerAboveGround(parts, params);
  const channel = liftChannelSpec(parts, params);
  return {
    ...base,
    parts: geometryParts,
    moving: [axis, ...base.moving],
    workpiecePlaceholder: panel,
    assumptions: [
      `几何来源：buffer-tower-assembly 缓存塔塔身（${parts.length} 件，含底层输送线），BOM 与 STEP/STL 都按这份 ConveyorPart 表计件；`
        + `碰撞几何另加 1 块板（geometry.parts = ${parts.length} + 1）`,
      `板件（真实碰撞件）：${panel.sizeMm[0]}×${panel.sizeMm[1]}×${panel.sizeMm[2]} mm、role=workpiece、material=PV-GLASS，`
        + `底面 ${panel.bottomZmm}（= 第 1 层承托面）。它作为普通 \`GeomPart\` 进 \`geometry.parts\`（参与 rest/lift/sweep 的 AABB 判定）：`
        + `**碰撞刚体 = ConveyorPart 表 + 1 块板**（本层 ${geometryParts.length} = ${parts.length} + 1；16 层为 147 = 146 + 1）；`
        + `但**不进 ConveyorPart 表**：装配件数 / BOM / 成本 / 容量一件不动（BOM 16 层 96 行 / qty 146，本层 qty ${parts.length}；partCount = ${geometryParts.length}）。`
        + `**制造导出（STL/glTF/sidecar→STEP）= ConveyorPart 件集 = ${parts.length} 件**（2/8/16 层 48/90/146，16 层即 BOM qty 146）：`
        + `板由 \`machineExportParts\` 按 id + role=workpiece 排除，别把 \`geometry.parts.length\` 当 STEP/STL 件数读。`
        + `\`workpiecePlaceholder\` 是**同一件的投影**；它的 \`inCollisionSet\` 按「parts 里有无**同一件成员**」派生：`
        + `同 id + role=workpiece + box size/center ±EPS + rotationZDeg 有限且周期等价，缺一不算 —— `
        + `id 相同但 role/尺寸/中心/朝向不符的件不是同一件成员，不认手写值`,
      `板不随升降轴移动：\`tower-lift\` 的 partIds 只有 ${axis.partIds.join('/')}（板不在其中）→ carried 位缺位移证据，`
        + `\`workpiece.bottomZ.lift\` 为 null；板进碰撞集但静止，sweep 命中数与现役逐项相等（405 = 270 确认 + 135 待复核），板对 \`workpiecePairs\` 贡献 0`,
      `塔参数：${params.levels} 层 × ${params.slotsPerLevel} 位、层距 ${params.layerPitchMm} mm、柱高 ${params.columnHeightMm} mm、`
        + `立柱截面 ${params.columnSectionMm} mm（${params.columnSectionSource === 'derived' ? '按柱高反算' : '显式给出'}）、`
        + `升降行程 ${params.liftTravelMm} mm（导柱顶 ${params.postTopZMm} ≥ 顶层托板 ${params.topLayerZMm} + 240）`,
      `升降轴 tower-lift：行程 ${params.liftTravelMm} = (${params.levels}−1) × ${params.layerPitchMm}，`
        + `台面建模在 beltHeight + 层距/2 = ${params.inbound.beltHeightMm + params.layerPitchMm / 2} mm（层间中间位，`
        + `不是层平面）：按行程平移后终点比顶层平面 ${params.topLayerZMm} 高 ${params.inbound.beltHeightMm + params.layerPitchMm / 2 + params.liftTravelMm - params.topLayerZMm} mm。`
        + '行程来自几何标注（config.actuators 为空），不是工程师给的伺服 travelMm。',
      '静态概念几何：未做结构强度/挠度/屈曲校核、未做防坠与抱闸；导柱/链条/台面是机构示意，不是伺服装配。',
      channel.blockingPartIds.length > 0
        ? `台面升降通道**未建**：台面 ${channel.platformLengthMm}×${channel.platformWidthMm} mm，需要 ${channel.openingLengthMm}×${channel.openingWidthMm} mm 开口`
          + `（两侧各 ${channel.clearanceMm} mm 间隙）；当前 ${channel.blockingPartIds.length} 件层内零件在台面投影内`
          + `（${channel.blockedLevels.length} 层：第 ${channel.blockedLevels[0]}–${channel.blockedLevels[channel.blockedLevels.length - 1]} 层），`
          + 'sweep 逐层命中是真实机构缺口，不是误报。把托板/托条在开口处断开属结构改动（会改件数、BOM 与 STEP 基线），需单独一片'
        : `台面升降通道已满足：台面 ${channel.platformLengthMm}×${channel.platformWidthMm} mm 投影内没有层内零件`,
      '板走输送机（口径）：板由层内输送辊道与底层输送线搬运，升降台只承载台面、不带动板；因此 `tower-lift` 的 partIds 不含工件板',
      '层位反馈为绝对值（口径）：`DI-TOWER-LIFT-LEVEL` 按绝对值读层；PLC 侧字（WORD/INT）点位尚未建模，当前仍作 BOOL 点进点位表',
      '层数 ≠ 可服务储位数：第 1 层是进出料输送线，单塔 16 层只有 15 个可用储位',
      ...base.assumptions
    ],
    warnings: [
      ...base.warnings,
      `结构：柱高 ${params.columnHeightMm} mm 下按柱高反算最小截面 ${params.requiredColumnSectionMm} mm；`
        + '这只是屈曲手算量级（探针：AL6063 40×40×2 在 K=2 时临界约 88 kg/柱、K=1 约 350 kg；80×80×3 约 1092 kg），'
        + '不是结构校核结论（未组合风载/地震/螺栓/焊缝/疲劳/挠度）。按特征体积估算四柱静载约 0.41 t/柱，'
        + '80×80×3 在 K=2 + 安全系数 3 下许用约 0.36 t，仍差约 13%——截面升级只把量级拉回可讨论范围，定截面必须做正式校核',
      `合规：整机总高 ${Math.round(params.columnHeightMm)} mm，涉及稳定性、消防/通道净高、检修平台与登高作业，`
        + '必须由人工/结构专业确认后才能对外称「可落地」'
    ]
  };
}

/* ------------------------------------------------------------------------- *
 * 机型族建造器注册表
 *
 * 为什么需要这一层：联动 / 点位 / 验收早已是「按几何说话」的通用管线，但**几何从哪来**
 * 还是 if/else 硬编码在 resolveMachineGeometry 里 —— 每加一个机型族就得改一次调度代码。
 * 注册表把「新增机型族」收敛成：写一个 builder 文件 + 注册一次；调度、联动、点位、
 * 验收脚本都不用再动。
 *
 * 新增 builder 的硬约束（见 docs/desktop/LINKAGE-CONTRACT.md）：
 * - `matches` 只看 config / 形态字段，**不许**看机型名、brief 或界面状态；
 * - 参数不足 → `build` 返回 null，由调度方回落并在 assumptions 里写清原因；
 * - 参数**矛盾** → 直接抛错，不回落（回落等于拿另一台机器冒充当前机型）；
 * - 产出的 `geometry.moving` 每根轴必须带 `partIds`，并带 `points`（IO 点号）或 `labels`，
 *   否则联动校验会把它判成缺口感。
 * ------------------------------------------------------------------------- */

export interface GeometryBuilderContext {
  config: MachineConfig;
  formId?: string | undefined;
  formKind?: string | undefined;
  hasFormHint: boolean;
  input: MachineGeometryInput;
  options: MachineGeometryOptions;
}

export interface MachineGeometryBuilder {
  /** 建造器身份：原样出现在 ResolvedMachineGeometry.source 里，供验收脚本与日志核对。 */
  readonly id: string;
  matches(context: GeometryBuilderContext): boolean;
  /** 返回 null = 匹配上了但参数不足：交给调度方回落并说明原因。 */
  build(context: GeometryBuilderContext): ResolvedMachineGeometry | null;
  fallbackNote?(context: GeometryBuilderContext): string | undefined;
  fallbackReason?: string;
}

const machineGeometryBuilderList: MachineGeometryBuilder[] = [];

/** 供新机型族注册（重复 id 会抛错：两个建造器抢同一身份是最难查的错）。 */
export function registerMachineGeometryBuilder(builder: MachineGeometryBuilder): void {
  if (!builder || typeof builder.id !== 'string' || builder.id.trim() === '') {
    throw new Error('机型几何建造器必须带非空 id');
  }
  if (typeof builder.matches !== 'function' || typeof builder.build !== 'function') {
    throw new Error(`机型几何建造器 ${builder.id} 缺少 matches/build`);
  }
  if (machineGeometryBuilderList.some((entry) => entry.id === builder.id)) {
    throw new Error(`机型几何建造器 id 重复：${builder.id}`);
  }
  machineGeometryBuilderList.push(builder);
}

export function machineGeometryBuilders(): readonly MachineGeometryBuilder[] {
  return machineGeometryBuilderList;
}

// 缓存塔必须先于输送线注册：塔的 formId 仍是 belt-line，它的第 1 层就是那条输送线。
registerMachineGeometryBuilder({
  id: 'buffer-tower-assembly',
  matches: ({ config }) => isBufferTowerConfig(config.bufferTower),
  build: ({ config }) => {
    const params = bufferTowerParamsFromConfig(config);
    const parts = buildBufferTowerParts(params);
    const geometry = towerGeometry(parts, config, params);
    return {
      geometry,
      source: 'buffer-tower-assembly',
      partCount: geometry.parts.length,
      assemblyPartCount: parts.length,
      reason: `缓存塔（config.bufferTower，${params.levels} 层 × ${params.slotsPerLevel} 位）：`
        + `按塔身建造器出 ${parts.length} 件，${geometry.parts.length} 个几何刚体`
    };
  }
});

// 输送类机型：形态属于输送类（或老方案没写形态、只能靠参数认）且能推出线体长/带宽。
registerMachineGeometryBuilder({
  id: 'conveyor-assembly',
  matches: ({ config, formId, formKind, hasFormHint }) => isConveyorForm({ id: formId, kind: formKind })
    || (!hasFormHint && config.conveyor !== undefined && config.conveyor !== null),
  build: ({ config, formId, formKind }) => {
    const params = conveyorParamsFromConfig(config);
    if (!params) return null;
    const parts = buildConveyorParts(params);
    const geometry = conveyorGeometryFromParts(parts, config, params);
    return {
      geometry,
      source: 'conveyor-assembly',
      partCount: geometry.parts.length,
      assemblyPartCount: parts.length,
      reason: `输送类机型（${formKind ?? formId ?? 'config.conveyor'}）：按 ${params.lengthMm}×${params.widthMm} mm 生成参数化整机，${geometry.parts.length} 件`
    };
  },
  fallbackNote: ({ config }) => (config.conveyor
    ? `config.conveyor 缺线体长/带宽（lengthMm=${String(config.conveyor.lengthMm)}、widthMm=${String(config.conveyor.widthMm)}），`
      + '无法参数化整机，已回落到工位生成器代理体'
    : '输送类形态缺 config.conveyor（线体长/带宽），无法参数化整机，已回落到工位生成器代理体；'
      + '重新跑 design_machine / apply_machine_design 会把参数写进 config'),
  fallbackReason: '输送类形态但缺线体长/带宽：回落到工位生成器（不猜尺寸）'
});

/**
 * 整机几何的唯一入口。
 *
 * 入参与 `generateMachineGeometry` 一致：可以给 `MachineConfig`，也可以给带 `config` 的
 * 方案对象（`design`），此时 `form.id / form.geometry.kind` 参与输送类判定。
 *
 * 判定（一条链，不做二次猜测）：
 *   1. 形态属于输送类（`form.id` ∈ CONVEYOR_FORM_IDS 或 `form.geometry.kind === 'conveyor'`；
 *      老方案没写形态时退回看 config.conveyor）**并且**能推出线体长/带宽
 *      → `buildConveyorParts` + 映射成 MachineGeometry；
 *   2. 其余（含「形态是输送类但缺线体长/带宽」）→ `generateMachineGeometry`，10 种形态行为不变。
 *      形态明确是非输送类时，config 里即使带了 conveyor 参数也不改道（那是脏数据）。
 */
export function resolveMachineGeometry(
  input: MachineGeometryInput,
  options: MachineGeometryOptions = {}
): ResolvedMachineGeometry {
  const designLike = isDesignLike(input)
    ? (input as { config: MachineConfig; form?: { id?: unknown; geometry?: { kind?: unknown } } })
    : null;
  const config: MachineConfig = designLike ? designLike.config : (input as MachineConfig);
  const form = designLike?.form;
  const formId = (typeof form?.id === 'string' && form.id) || config.formId;
  const formKind = typeof form?.geometry?.kind === 'string' ? form.geometry.kind : undefined;
  const hasFormHint = Boolean(formKind || formId);

  const context: GeometryBuilderContext = { config, formId, formKind, hasFormHint, input, options };
  for (const builder of machineGeometryBuilders()) {
    if (!builder.matches(context)) continue;
    const built = builder.build(context);
    if (built) return built;
    // 匹配上了但参数不足：回落工位生成器，并把「为什么回落」写进 assumptions。
    // 不许静默换成另一台机器（同一份 design 两套几何是最难查的一类问题）。
    const fallback = generateMachineGeometry(input as Parameters<typeof generateMachineGeometry>[0], options);
    const note = builder.fallbackNote?.(context);
    return {
      geometry: {
        ...fallback,
        geometrySource: 'station-generator',
        assumptions: note ? [...fallback.assumptions, note] : fallback.assumptions
      },
      source: 'station-generator',
      partCount: fallback.parts.length,
      assemblyPartCount: fallback.parts.length,
      reason: builder.fallbackReason ?? '机型参数不足：回落到工位生成器（不猜尺寸）'
    };
  }

  const geometry = generateMachineGeometry(input as Parameters<typeof generateMachineGeometry>[0], options);
  return {
    geometry: { ...geometry, geometrySource: 'station-generator' },
    source: 'station-generator',
    partCount: geometry.parts.length,
    assemblyPartCount: geometry.parts.length,
    reason: `非输送类形态（${config.formId ?? '未标注'}）：沿用整机几何生成器`
  };
}
