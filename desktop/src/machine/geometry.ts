// 机型参数化几何生成器：纯函数，无 DOM / three.js / 文件 IO。
//
// 输入 MachineConfig（或 synthMachine 返回的 MachineDesign），输出一份带真实毫米尺寸与
// 位置的参数化装配：机架（台面 + 立腿 + 下横梁）、输送线或分度转盘、每工位底板 + 门架、
// 气缸（缸体 + 活塞杆，缩回位）、夹爪（本体 + 双指，张开位）、旋转台（底座 + 台面 + 治具）、
// 传感器（接近 / 光电 / 压力）与安全光栅立柱。运动件带轴向、行程/角度、点位与时长元数据，
// 供 3D 联调动画、STL/glTF 导出与 build123d sidecar 实体化共用同一份数据。
//
// 坐标系：Z 向上、单位 mm；X 为物料流向（左 → 右），-Y 指向操作侧；原点在机架地面中心。
//
// 诚实边界：这是「按规则摆放的标准件外形」，不是结构设计。尺寸来自固定的典型值（缸径 32、
// M12 接近开关、50 方立柱等），不做强度/刚度/干涉求解、不选型号、不生成紧固件与钣金，
// 工位与输送线/转盘之间的上下料机构不建模。

import type { ActuatorConfig, MachineConfig, SensorConfig } from '../commission/machine-config.ts';
import { DEFAULT_ACTUATOR_TRAVEL_MM, DEFAULT_ROTATION_RANGE_DEG } from '../commission/machine-config.ts';
import { validateMachineConfig } from '../commission/machine-config.ts';
import type { MachineProcess, MachineSensorKind } from './spec.ts';

export type Vec3 = [number, number, number];

export type GeomShape =
  | { type: 'box'; size: Vec3 }
  | { type: 'cylinder'; radius: number; length: number; axis: 'x' | 'y' | 'z' };

export type GeomRole =
  | 'frame'
  | 'transfer'
  | 'plate'
  | 'structure'
  | 'fixture'
  | 'actuator'
  | 'sensor'
  | 'safety'
  /**
   * 工件（被加工的板/料，不是机台零件）：只有移载机型才建。
   *
   * 它必须能当**普通件**参与干涉（板能不能推出出料口是几何问题，不是机构问题），
   * 但**不是**设备零件：不进 BOM、不进成本、不进装配件数，3D/平面视图也不画它。
   */
  | 'workpiece';

export type GeomBomGroup =
  | 'actuator:cylinder'
  | 'actuator:gripper'
  | 'actuator:rotary'
  | 'sensor:proximity'
  | 'sensor:photoelectric'
  | 'sensor:pressure'
  | 'sensor:safety'
  | 'structure';

export interface GeomPart {
  /** 全装配唯一，仅 [a-z0-9-]。 */
  id: string;
  name: string;
  role: GeomRole;
  shape: GeomShape;
  /** 形体中心，世界坐标 mm。 */
  center: Vec3;
  /** 绕自身中心、世界 Z 轴的转角（度）。 */
  rotationZDeg: number;
  color: string;
  material: string;
  bomGroup: GeomBomGroup;
  /** 当前整机生成器输出的概念占位体，不是型号级制造几何。 */
  estimated?: true;
  stationId?: string;
  actuatorId?: string;
  sensorPoint?: string;
  /** true 表示属于某个运动轴的随动件（活塞杆、夹指、旋转台面）。 */
  moving?: boolean;
}

export interface GeomMovingAxis {
  actuatorId: string;
  stationId: string;
  /** linear=气缸直线；gripper=夹爪双指对向；rotary=旋转台。 */
  kind: 'linear' | 'gripper' | 'rotary';
  /** 随动零件 id（gripper 为全部夹指）。 */
  partIds: string[];
  /** 世界坐标单位向量：linear 为伸出方向；gripper 为左指闭合方向；rotary 为转轴。 */
  axis: Vec3;
  /** rotary 的转轴通过点；linear/gripper 为本体安装点。 */
  pivot: Vec3;
  /** linear：全行程；gripper：双指合计行程（每指一半）。rotary 为 0。 */
  strokeMm: number;
  /** rotary：0 → rangeDeg；其余为 0。 */
  rangeDeg: number;
  home: 'retracted' | 'open' | 'zero';
  durationMs: number;
  points: { extend?: string; retract?: string; grip?: string; point?: string };
  /**
   * 各动作阶段的人工可读说明（如缓存塔「到第 16 层」）。
   *
   * **只用于展示**：`points` 里必须是 IO 点位名，不能塞中文标签 —— 否则联动点位表与
   * PLC 对账会把标签当点位（缓存塔曾如此）。判定「已接入 PLC」只看 `points`。
   */
  labels?: { extend?: string; retract?: string; grip?: string };
  /**
   * 轴的点位（联动视图按它判「这条轴有没有点位可点亮」）。
   *
   * 与 `points` 的区别：`points` 是「每个动作阶段点哪个 IO」，`point` 是「这条轴自己叫什么点位」。
   * 缓存塔没有 config.actuators，轴是几何标注出来的，只能在这里给点位；
   * 缺了它联动视图会报「N 个运动轴没有点位，联动播放不会驱动它们」。
   */
  point?: string;
  /**
   * 行程来源：`config` = 来自 `config.actuators[].travelMm`；`geometry` = 几何标注自带
   * （缓存塔：`config.actuators` 为空，行程由塔参数 `(层数−1)×层距` 派生）。
   * 干涉检查靠它标精度：几何标注的行程不是工程师给的伺服参数。
   */
  strokeSource?: 'config' | 'geometry';
  /** gripper：每个夹指闭合时沿 axis 的符号（+1 / -1）。 */
  jaws?: { partId: string; sign: 1 | -1 }[];
  /**
   * 个别随动件的**拾取空行程**（mm）：`{ partId: 空行程 }`。
   *
   * 工件必须这样建模：它静止时压在 X 带面上（850），而 Y 短带静止位比带面低 25 mm。
   * 轴走前 5 mm 只是台板贴向板底、板不动；板真正的位移是「轴位移 − 5」（行程 70 → 板升 65，850 → 915）。
   * 按轴行程原样平移会得出「板底 920、悬在辊面上方 5 mm」—— 那是个不存在的位姿，
   * 会让「板底 915 比挡边顶 911 高 4 mm」这条关键余量被算成 9 mm。
   */
  partPickupGapMm?: Record<string, number>;
}

export interface GeomFootprint {
  stationId: string;
  /** 世界坐标中心（XY，mm）。 */
  center: [number, number];
  /** 局部半宽（沿工位局部 X）与半深（沿局部 Y）。 */
  half: [number, number];
  rotationZDeg: number;
}

export interface GeomStation {
  id: string;
  name: string;
  index: number;
  /** 工位底板顶面中心（世界 mm）。 */
  origin: Vec3;
  rotationZDeg: number;
  plateSize: Vec3;
  /** 工作点（世界 mm）：门架正下方、底板中心。 */
  workPoint: Vec3;
  footprint: GeomFootprint;
  actuatorIds: string[];
  sensorPoints: string[];
}

export type GeomLayout = 'single' | 'linear' | 'dial' | 'gantry' | 'dual' | 'hybrid' | 'cell';

/** 生成器自己建立的结构连接：这两件本来就该相接（立柱插横梁），干涉初筛据此放行。 */
export interface GeomJoint {
  a: string;
  b: string;
  reason: string;
}

export interface MachineGeometry {
  schemaVersion: 1;
  kind: 'machine-geometry';
  machineId: string;
  name: string;
  units: 'mm';
  upAxis: 'z';
  /**
   * 几何来源：`conveyor-assembly` = 输送类参数化整机（与 STEP/GLB/BOM 同一份零件表），
   * `buffer-tower-assembly` = 缓存塔塔身（同样是 ConveyorPart 管线，但层数不适用输送线的
   * 1–8 层语义），`station-generator` = 工位生成器代理体。由 `machine-geometry.ts` 的唯一入口标注；
   * 直接调 `generateMachineGeometry` 的老调用方留空（等价于 station-generator）。
   */
  geometrySource?: 'conveyor-assembly' | 'buffer-tower-assembly' | 'station-generator';
  /**
   * 映射前的整机装配件数（BOM/STEP 的口径）。只在几何刚体数与装配件数不一致时出现：
   * 输送类的顶升气缸在 BOM 里是一件，但缸体与活塞杆是两个刚体（顶升时只动杆），
   * 所以 `parts.length` 会比装配件数多 2。缺省与 parts.length 相同。
   */
  assemblyPartCount?: number;
  /** 几何精度口径；当前生成器只输出概念估算占位体。 */
  geometryFidelity: 'conceptual-estimate';
  process: MachineProcess;
  layout: GeomLayout;
  /** 外形包络（mm）：X 长 × Y 宽 × Z 高。 */
  envelope: Vec3;
  bounds: { min: Vec3; max: Vec3 };
  tableHeight: number;
  stations: GeomStation[];
  parts: GeomPart[];
  moving: GeomMovingAxis[];
  /** 生成器显式产出的结构连接（不靠命名规则猜），干涉初筛只放行这些。 */
  joints: GeomJoint[];
  /**
   * 板（工件）占位体的**投影**：由 `parts` 里与占位体**同一工件身份**的那件派生 —— 同 id +
   * `role='workpiece'` + box `size`/`center` 在 ±EPS 内一致 + `rotationZDeg` **有限**且与占位体
   * **周期等价**（`360° ≡ 0°`、`−90° ≡ 270°` 同向；`NaN`/`Infinity`/字符串 `'90'` 都不是可核对的
   * 朝向），四条缺一不算。**只同 id 不够**：同 id 的托板/夹具件、同尺寸同中心但转 90° 的件都是
   * 另一个刚体位姿，不算同一块板。位姿供承托断言读。
   *
   * 口径（T2 起）：缓存塔的板是 `parts` 里的**普通 `GeomPart`**（`role=workpiece`、`moving:false`），
   * 所以 **`geometry.parts` / `partCount` = 碰撞刚体 = `ConveyorPart` 表 + 1 块板**（2/8/16 层 = 49/91/147）；
   * **BOM（16 层 96 行 / qty 146）、成本、容量一件不动**（只从 `ConveyorPart` 表出）。
   * 但 **STL / glTF / sidecar → STEP 不是「一件不动」** —— 制造导出是独立契约：
   * `geometry-export.ts` 的 `machineExportParts(geometry)` 在塔整机上把这块板**排除**，
   * 导出件集 = `ConveyorPart` 件集（2/8/16 层 = 48/90/146，16 层即 BOM qty 146），
   * 而碰撞几何 `geometry.parts` 是 49/91/147；两套数不要互相校验。
   * 板进碰撞集但**不挂升降轴**，因此静止位姿只与带上表面贴面（不计命中），`sweep` 命中数与板不在
   * 碰撞集时逐项相等（405 = 270 确认 + 135 待复核）。
   *
   * `inCollisionSet` 是**判据字段**：消费方（`panel-channel.ts`）不认这里手写的值，而是自己按
   * 「`parts` 里有没有**同一工件身份的件**（同 id + `role=workpiece` + `size`/`center` 在 ±EPS 内一致
   * + `rotationZDeg` 有限且周期等价）」再判一次 —— id 相同但 role/尺寸/中心/朝向不符的件不是同一件
   * 成员（同 id 的托板/夹具件、同尺寸同中心但转 90° 的件都不算）；板只在占位体里时该字段没有任何证据效力。
   */
  workpiecePlaceholder?: GeomWorkpiecePlaceholder;
  /** 结构件 BOM（机架、底板、门架、输送线等），与 bomDraft 的执行机构/传感器分开。 */
  structureBom: { name: string; spec: string; qty: number; material: string }[];
  assumptions: string[];
  warnings: string[];
}

/**
 * 板件占位体（见 `MachineGeometry.workpiecePlaceholder`）：由 `parts` 里的**同一件板**投影出来，
 * 不是另建的一份只读数据；字段与转移工位的老工件件（`workpiece-plate`）同口径。
 */
export interface GeomWorkpiecePlaceholder extends GeomPart {
  /** 长×宽×厚（mm） */
  sizeMm: Vec3;
  /** 静止位姿的板底 z（mm） */
  bottomZmm: number;
  /**
   * 是否在碰撞件表里。**只由 `parts` 里是否真有这块板本身派生** —— 同一工件身份：同 id +
   * `role='workpiece'` + box `size`/`center` 在 ±EPS 内一致 + `rotationZDeg` **有限**且与占位体
   * **周期等价**，四条缺一不算。**只同 id 不够**：同 id 的托板/夹具件、同尺寸同中心但转 90° 的件
   * 都不是同一件成员，不计入碰撞集。`panel-channel.ts` 的 `panelSourceOfGeometry` 按同一判据自己
   * 再判一次，不认手写值。false 时板只作承托诊断、不参与 AABB 判据。
   */
  inCollisionSet: boolean;
}

export interface MachineGeometryOptions {
  /** 工艺；缺省从 config.id（design-<process>-Nst）推断，推断不到为 unknown。 */
  process?: MachineProcess;
  /** 强制布局；缺省按工艺与工位数选择。 */
  layout?: GeomLayout;
  /** 仅用于性能诊断：跳过结果缓存。 */
  bypassCache?: boolean;
}

/** 生产路径上同时保留的整机几何结果数；每项最多数千个零件，避免无界增长。 */
const GEOMETRY_CACHE_LIMIT = 16;
const geometryCache = new Map<string, MachineGeometry>();
let geometryCacheHits = 0;
let geometryCacheMisses = 0;
let geometryCacheEvictions = 0;

export function geometryCacheStats(): {
  size: number;
  limit: number;
  hits: number;
  misses: number;
  evictions: number;
} {
  return {
    size: geometryCache.size,
    limit: GEOMETRY_CACHE_LIMIT,
    hits: geometryCacheHits,
    misses: geometryCacheMisses,
    evictions: geometryCacheEvictions
  };
}

export function clearGeometryCache(): void {
  geometryCache.clear();
  geometryCacheHits = 0;
  geometryCacheMisses = 0;
  geometryCacheEvictions = 0;
}

// ── 典型尺寸（mm），全部集中在此便于评审 ─────────────────────────────────────

export const GEOMETRY_DIMENSIONS = {
  tableHeight: 850,
  topPlateThickness: 20,
  legSection: 60,
  legSpanMax: 1200,
  stringerSection: 40,
  stringerHeight: 150,
  frameMargin: 60,
  stationPlateThickness: 15,
  stationPlateDepth: 300,
  stationPlateMinWidth: 320,
  stationMargin: 50,
  stationGap: 60,
  slotWidth: { cylinder: 110, gripper: 130, rotary: 170 } as Record<ActuatorConfig['kind'], number>,
  uprightSection: 50,
  beamSection: 50,
  cylinderBore: 32,
  cylinderBodyRadius: 20,
  cylinderRodRadius: 6,
  cylinderBodyExtra: 70,
  rodProtrusion: 25,
  /** 顶升台：安装板外形 / 台板外形 / 导柱半径与两列中心距（须落在 cylinder 槽宽 110 内） */
  liftMountSize: [80, 70, 20] as Vec3,
  liftPlateSize: [100, 90, 12] as Vec3,
  liftGuideRadius: 8,
  liftGuideOffset: 40,
  mountBlock: 20,
  gripperBody: [64, 40, 56] as Vec3,
  gripperJaw: [12, 24, 40] as Vec3,
  gripperClosedGap: 20,
  rotaryBaseRadius: 55,
  rotaryBaseHeight: 40,
  rotaryTableRadius: 70,
  rotaryTableHeight: 12,
  fixture: [70, 70, 30] as Vec3,
  workClearance: 60,
  sensorRowInset: 30,
  /** 传感器支架外形（宽×厚×高）；宽度决定同排支架的最小节距 */
  sensorBracketSize: [30, 10, 70] as Vec3,
  /** 同排传感器支架之间的净间隙 mm（相邻支架中心距 = 支架宽 + 该值） */
  sensorBracketGap: 6,
  safetyPostSection: 35,
  safetyPostHeight: 600,
  safetyPostOffset: 40,
  safetyFenceHeight: 1800,
  safetyRailSection: 30,
  safetyFenceMargin: 80,
  hybridTransferWidth: 180,
  hybridTransferLength: 140,
  cellGroupGap: 120,
  conveyorWidth: 140,
  conveyorHeight: 70,
  conveyorBeltWidth: 110,
  conveyorOverhang: 120,
  conveyorClearance: 60,
  dialIndexerSize: 260,
  dialIndexerHeight: 120,
  dialThickness: 20,
  dialMinRadius: 280,
  dialClearance: 60
} as const;

const D = GEOMETRY_DIMENSIONS;
export const DIAL_PROCESSES: ReadonlySet<MachineProcess> = new Set(['screw', 'assembly']);
export const DIAL_MAX_STATIONS = 8;

const COLORS = {
  frame: '#5c646b',
  top: '#8a949c',
  plate: '#b7c0c7',
  upright: '#6f7a83',
  conveyor: '#4b5563',
  belt: '#1f2937',
  dial: '#9aa7b2',
  cylinderBody: '#9aa7b2',
  rod: '#d7dde2',
  gripperBody: '#68747e',
  jaw: '#23b7a5',
  rotaryBase: '#59636b',
  rotaryTable: '#f59e0b',
  fixture: '#3b82f6',
  sensor: '#5d666e',
  safety: '#ef4444',
  bracket: '#7c8790'
} as const;

const PROCESSES: readonly MachineProcess[] = ['screw', 'dispense', 'assembly', 'inspection', 'packaging', 'unknown'];

function round(value: number, digits = 3): number {
  const scale = 10 ** digits;
  const result = Math.round(value * scale) / scale;
  return Object.is(result, -0) ? 0 : result;
}

function roundVec(value: Vec3): Vec3 {
  return [round(value[0]), round(value[1]), round(value[2])];
}

export function geometryIdPart(value: string): string {
  const ascii = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (ascii) return ascii;
  // 纯中文等无 ASCII 的名称：用稳定哈希保证唯一且可复现。
  let hash = 2166136261;
  for (const char of value) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return `u${hash.toString(36)}`;
}

export function inferProcess(config: Pick<MachineConfig, 'id'>): MachineProcess {
  const match = /^design-([a-z]+)-\d+st/.exec(config.id);
  const candidate = match?.[1];
  return PROCESSES.find((process) => process === candidate) ?? 'unknown';
}

export function sensorKindOf(sensor: Pick<SensorConfig, 'point'>): MachineSensorKind {
  const point = sensor.point.toUpperCase();
  if (point.includes('-SAFE-')) return 'safety';
  if (point.includes('-PRS-')) return 'pressure';
  if (point.includes('-PHT-')) return 'photoelectric';
  return 'proximity';
}

export function chooseLayout(process: MachineProcess, stations: number): GeomLayout {
  if (stations <= 1) return 'single';
  if (DIAL_PROCESSES.has(process) && stations <= DIAL_MAX_STATIONS) return 'dial';
  return 'linear';
}

function rotateXY(x: number, y: number, deg: number): [number, number] {
  const rad = (deg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return [x * cos - y * sin, x * sin + y * cos];
}

/** 形体在自身局部（未旋转）坐标中的半尺寸。 */
export function shapeHalfExtents(shape: GeomShape): Vec3 {
  if (shape.type === 'box') return [shape.size[0] / 2, shape.size[1] / 2, shape.size[2] / 2];
  const r = shape.radius;
  const h = shape.length / 2;
  if (shape.axis === 'x') return [h, r, r];
  if (shape.axis === 'y') return [r, h, r];
  return [r, r, h];
}

/** 零件世界轴对齐包围盒（考虑绕 Z 旋转）。 */
export function partBounds(part: Pick<GeomPart, 'shape' | 'center' | 'rotationZDeg'>): { min: Vec3; max: Vec3 } {
  const [hx, hy, hz] = shapeHalfExtents(part.shape);
  const rad = (part.rotationZDeg * Math.PI) / 180;
  const cos = Math.abs(Math.cos(rad));
  const sin = Math.abs(Math.sin(rad));
  const ex = hx * cos + hy * sin;
  const ey = hx * sin + hy * cos;
  return {
    min: [part.center[0] - ex, part.center[1] - ey, part.center[2] - hz],
    max: [part.center[0] + ex, part.center[1] + ey, part.center[2] + hz]
  };
}

/** 两个绕 Z 旋转的矩形（工位占地）是否重叠；分离轴定理，边界接触不算重叠。 */
export function footprintsOverlap(a: GeomFootprint, b: GeomFootprint, tolerance = 1e-6): boolean {
  const corners = (fp: GeomFootprint): [number, number][] =>
    ([[-1, -1], [1, -1], [1, 1], [-1, 1]] as const).map(([sx, sy]) => {
      const [dx, dy] = rotateXY(sx * fp.half[0], sy * fp.half[1], fp.rotationZDeg);
      return [fp.center[0] + dx, fp.center[1] + dy];
    });
  const axes = (fp: GeomFootprint): [number, number][] => [
    rotateXY(1, 0, fp.rotationZDeg),
    rotateXY(0, 1, fp.rotationZDeg)
  ];
  const ca = corners(a);
  const cb = corners(b);
  for (const [ax, ay] of [...axes(a), ...axes(b)]) {
    const project = (points: [number, number][]): [number, number] => {
      let min = Infinity;
      let max = -Infinity;
      for (const [x, y] of points) {
        const value = x * ax + y * ay;
        min = Math.min(min, value);
        max = Math.max(max, value);
      }
      return [min, max];
    };
    const [minA, maxA] = project(ca);
    const [minB, maxB] = project(cb);
    if (maxA <= minB + tolerance || maxB <= minA + tolerance) return false;
  }
  return true;
}

// ── 工位局部构建 ─────────────────────────────────────────────────────────────

interface LocalPart extends Omit<GeomPart, 'center' | 'rotationZDeg'> {
  /** 工位局部坐标（原点为底板顶面中心）。 */
  local: Vec3;
}

interface LocalAxis extends Omit<GeomMovingAxis, 'axis' | 'pivot'> {
  axisLocal: Vec3;
  pivotLocal: Vec3;
}

interface StationBuild {
  station: string;
  stationId: string;
  index: number;
  width: number;
  parts: LocalPart[];
  axes: LocalAxis[];
  /** 局部占地 AABB（XY）。 */
  local: { minX: number; maxX: number; minY: number; maxY: number };
  actuatorIds: string[];
  sensorPoints: string[];
  warnings: string[];
}

function strokeOf(actuator: ActuatorConfig): number {
  return actuator.travelMm ?? DEFAULT_ACTUATOR_TRAVEL_MM;
}

/**
 * 顶升/举升类直线轴：几何必须建成「自下向上顶升的台板 + 导柱」，
 * 而不是门架下压的压机（缸体朝下 + 压头 + 治具）。
 *
 * 为什么必须分开建：config 把 turner-lift 声明为 `position=[0,0,+1]`（向上顶 60 mm），
 * 而压机几何的伸出方向是 -Z。状态化干涉按 config 方向翻转后成了「反向平移」，
 * 活塞杆被整根推进缸体（10744.2 mm³ = 杆 100% 体积）、压头钻进自己的缸筒
 * （11259.5 mm³ = 压头 100% 体积）——那是建模假象，不是设计干涉。
 * 判定口径与 `interference-states.ts` 的 resolveLiftAxis 保持一致（id=turner-lift 或含 lift/顶升）。
 */
function isLiftActuator(actuator: ActuatorConfig): boolean {
  return actuator.kind === 'cylinder'
    && (actuator.id === 'turner-lift' || /lift|顶升/i.test(`${actuator.id} ${actuator.name ?? ''}`));
}

function buildStation(
  config: MachineConfig,
  station: string,
  index: number,
  usedIds: Set<string>
): StationBuild {
  const stationId = `st${index + 1}`;
  const actuators = config.actuators.filter((actuator) => actuator.station === station);
  const sensors = config.sensors.filter((sensor) => sensor.station === station);
  const parts: LocalPart[] = [];
  const axes: LocalAxis[] = [];
  const warnings: string[] = [];

  const claim = (raw: string): string => {
    let id = geometryIdPart(raw);
    if (usedIds.has(id)) {
      let suffix = 2;
      while (usedIds.has(`${id}-${suffix}`)) suffix += 1;
      id = `${id}-${suffix}`;
    }
    usedIds.add(id);
    return id;
  };
  const add = (part: Omit<LocalPart, 'id'> & { id: string }): string => {
    const id = claim(part.id);
    parts.push({ ...part, id });
    return id;
  };

  const slotsWidth = actuators.reduce((sum, actuator) => sum + D.slotWidth[actuator.kind], 0);
  const width = Math.max(D.stationPlateMinWidth, slotsWidth + 2 * D.stationMargin);
  const depth = D.stationPlateDepth;
  const plateT = D.stationPlateThickness;

  // 底板：局部原点在底板顶面中心。
  add({
    id: `${stationId}-plate`,
    name: `${station} 底板`,
    role: 'plate',
    shape: { type: 'box', size: [width, depth, plateT] },
    local: [0, 0, -plateT / 2],
    color: COLORS.plate,
    material: 'AL6061',
    bomGroup: 'structure',
    stationId
  });

  // 门架高度按最长气缸与旋转台计算，保证伸出到位不撞治具。
  const maxStroke = actuators.reduce(
    (max, actuator) => (actuator.kind === 'cylinder' ? Math.max(max, strokeOf(actuator)) : max),
    0
  );
  const gripperDrop = D.mountBlock + D.gripperBody[2] + D.gripperJaw[2];
  const cylinderDrop = maxStroke > 0 ? D.mountBlock + maxStroke + D.cylinderBodyExtra + D.rodProtrusion + maxStroke : 0;
  const workTop = Math.max(D.rotaryBaseHeight + D.rotaryTableHeight + D.fixture[2], D.fixture[2]);
  const beamBottom = Math.round(workTop + D.workClearance + Math.max(cylinderDrop, gripperDrop, 120));
  const uprightHeight = beamBottom + D.beamSection;
  const uprightX = width / 2 - D.uprightSection / 2;

  for (const side of [-1, 1] as const) {
    add({
      id: `${stationId}-upright-${side < 0 ? 'l' : 'r'}`,
      name: `${station} 门架立柱${side < 0 ? '左' : '右'}`,
      role: 'structure',
      shape: { type: 'box', size: [D.uprightSection, D.uprightSection, uprightHeight] },
      local: [side * uprightX, 0, uprightHeight / 2],
      color: COLORS.upright,
      material: 'AL6063-T5 型材',
      bomGroup: 'structure',
      stationId
    });
  }
  const beamLength = width - 2 * D.uprightSection;
  add({
    id: `${stationId}-beam`,
    name: `${station} 门架横梁`,
    role: 'structure',
    shape: { type: 'box', size: [beamLength, D.beamSection, D.beamSection] },
    local: [0, 0, beamBottom + D.beamSection / 2],
    color: COLORS.upright,
    material: 'AL6063-T5 型材',
    bomGroup: 'structure',
    stationId
  });

  // 执行机构按槽位沿局部 X 排列。
  const slotCenters = new Map<string, number>();
  let cursor = -slotsWidth / 2;
  for (const actuator of actuators) {
    const slot = D.slotWidth[actuator.kind];
    slotCenters.set(actuator.id, cursor + slot / 2);
    cursor += slot;
  }

  const actuatorIds: string[] = [];
  for (const actuator of actuators) {
    const x = slotCenters.get(actuator.id) ?? 0;
    const key = geometryIdPart(actuator.id);
    const durationMs = actuator.durationMs ?? 400;
    actuatorIds.push(actuator.id);
    const meta = { stationId, actuatorId: actuator.id };

    if (actuator.kind === 'cylinder' && isLiftActuator(actuator)) {
      // 顶升台（自下向上）：安装板 + 缸体 + 活塞杆 + 两列导柱 + 顶升台板。
      // 伸出方向 = +Z，与 config.position 同向，所以 lift/sweep 是几何里真有的位姿。
      const stroke = strokeOf(actuator);
      const mountTop = D.mountBlock;
      const bodyLength = stroke + D.cylinderBodyExtra;
      const bodyTop = mountTop + bodyLength;
      /** 缩回位杆顶：露出 rodProtrusion，其余（stroke 长度）仍在缸孔里 */
      const rodTop = bodyTop + D.rodProtrusion;
      const rodLength = stroke + D.rodProtrusion;
      const rodCenterZ = rodTop - rodLength / 2;
      const plateSize = D.liftPlateSize as Vec3;
      const plateBottom = rodTop;
      const plateTop = plateBottom + plateSize[2];
      add({
        id: `${key}-mount`,
        name: `${actuator.name} 安装板`,
        role: 'structure',
        shape: { type: 'box', size: [D.liftMountSize[0], D.liftMountSize[1], D.mountBlock] },
        local: [x, 0, mountTop / 2],
        color: COLORS.bracket,
        material: 'AL6061',
        bomGroup: 'structure',
        ...meta
      });
      add({
        id: `${key}-body`,
        name: `${actuator.name} 顶升缸缸体 Ø${D.cylinderBore}×${stroke}`,
        role: 'actuator',
        shape: { type: 'cylinder', radius: D.cylinderBodyRadius, length: bodyLength, axis: 'z' },
        local: [x, 0, mountTop + bodyLength / 2],
        color: COLORS.cylinderBody,
        material: '铝合金缸筒',
        bomGroup: 'actuator:cylinder',
        ...meta
      });
      const rodId = add({
        id: `${key}-rod`,
        name: `${actuator.name} 活塞杆`,
        role: 'actuator',
        shape: { type: 'cylinder', radius: D.cylinderRodRadius, length: rodLength, axis: 'z' },
        local: [x, 0, rodCenterZ],
        color: COLORS.rod,
        material: 'S45C 镀铬',
        bomGroup: 'actuator:cylinder',
        moving: true,
        ...meta
      });
      // 导柱画到台板底面为止：台板上的导向过孔/导套不建模，
      // 否则「圆柱穿方板」会被解析式求交算成实体互穿（真实过孔误报）。
      const postLength = rodTop - mountTop;
      for (const side of [-1, 1] as const) {
        add({
          id: `${key}-guide-${side < 0 ? 'l' : 'r'}`,
          name: `${actuator.name} 导柱${side < 0 ? '左' : '右'} φ${D.liftGuideRadius * 2}`,
          role: 'structure',
          shape: { type: 'cylinder', radius: D.liftGuideRadius, length: postLength, axis: 'z' },
          local: [x + side * D.liftGuideOffset, 0, mountTop + postLength / 2],
          color: COLORS.rod,
          material: '45# 镀铬光轴',
          bomGroup: 'structure',
          ...meta
        });
      }
      const plateId = add({
        id: `${key}-tool`,
        name: `${actuator.name} 台板 ${plateSize[0]}×${plateSize[1]}×${plateSize[2]}`,
        role: 'actuator',
        shape: { type: 'box', size: [...plateSize] },
        local: [x, 0, plateBottom + plateSize[2] / 2],
        color: COLORS.bracket,
        material: 'AL6061',
        bomGroup: 'actuator:cylinder',
        moving: true,
        ...meta
      });
      if (plateTop + stroke > beamBottom - 1e-6) {
        warnings.push(`${actuator.name} 顶升到位后台板顶面 ${plateTop + stroke} 高于门架横梁底面，请复核行程`);
      }
      axes.push({
        actuatorId: actuator.id,
        stationId,
        kind: 'linear',
        partIds: [rodId, plateId],
        axisLocal: [0, 0, 1],
        pivotLocal: [x, 0, bodyTop],
        strokeMm: stroke,
        rangeDeg: 0,
        home: 'retracted',
        durationMs,
        points: {
          ...(actuator.extendPoint ? { extend: actuator.extendPoint } : {}),
          ...(actuator.retractPoint ? { retract: actuator.retractPoint } : {})
        }
      });
    } else if (actuator.kind === 'cylinder') {
      const stroke = strokeOf(actuator);
      const bodyLength = stroke + D.cylinderBodyExtra;
      const mountTop = beamBottom;
      const bodyTop = mountTop - D.mountBlock;
      const bodyCenterZ = bodyTop - bodyLength / 2;
      const rodLength = stroke + D.rodProtrusion + 10;
      // 缩回位：活塞杆露出缸体底面 rodProtrusion。
      const rodBottom = bodyTop - bodyLength - D.rodProtrusion;
      const rodCenterZ = rodBottom + rodLength / 2;
      add({
        id: `${key}-mount`,
        name: `${actuator.name} 安装块`,
        role: 'structure',
        shape: { type: 'box', size: [60, 50, D.mountBlock] },
        local: [x, 0, mountTop - D.mountBlock / 2],
        color: COLORS.bracket,
        material: 'AL6061',
        bomGroup: 'structure',
        ...meta
      });
      add({
        id: `${key}-body`,
        name: `${actuator.name} 缸体 Ø${D.cylinderBore}×${stroke}`,
        role: 'actuator',
        shape: { type: 'cylinder', radius: D.cylinderBodyRadius, length: bodyLength, axis: 'z' },
        local: [x, 0, bodyCenterZ],
        color: COLORS.cylinderBody,
        material: '铝合金缸筒',
        bomGroup: 'actuator:cylinder',
        ...meta
      });
      const rodId = add({
        id: `${key}-rod`,
        name: `${actuator.name} 活塞杆`,
        role: 'actuator',
        shape: { type: 'cylinder', radius: D.cylinderRodRadius, length: rodLength, axis: 'z' },
        local: [x, 0, rodCenterZ],
        color: COLORS.rod,
        material: 'S45C 镀铬',
        bomGroup: 'actuator:cylinder',
        moving: true,
        ...meta
      });
      const toolId = add({
        id: `${key}-tool`,
        name: `${actuator.name} 压头`,
        role: 'actuator',
        shape: { type: 'cylinder', radius: 16, length: 14, axis: 'z' },
        local: [x, 0, rodBottom - 7],
        color: COLORS.bracket,
        material: 'SKD11',
        bomGroup: 'actuator:cylinder',
        moving: true,
        ...meta
      });
      add({
        id: `${key}-nest`,
        name: `${actuator.name} 治具`,
        role: 'fixture',
        shape: { type: 'box', size: [...D.fixture] },
        local: [x, 0, D.fixture[2] / 2],
        color: COLORS.fixture,
        material: 'POM',
        bomGroup: 'structure',
        ...meta
      });
      const extendedBottom = rodBottom - 14 - stroke;
      if (extendedBottom < D.fixture[2] - 1e-6) {
        warnings.push(`${actuator.name} 伸出到位后压头低于治具顶面，请复核行程`);
      }
      axes.push({
        actuatorId: actuator.id,
        stationId,
        kind: 'linear',
        partIds: [rodId, toolId],
        axisLocal: [0, 0, -1],
        pivotLocal: [x, 0, bodyTop],
        strokeMm: stroke,
        rangeDeg: 0,
        home: 'retracted',
        durationMs,
        points: {
          ...(actuator.extendPoint ? { extend: actuator.extendPoint } : {}),
          ...(actuator.retractPoint ? { retract: actuator.retractPoint } : {})
        }
      });
    } else if (actuator.kind === 'gripper') {
      const stroke = strokeOf(actuator);
      const [bw, bd, bh] = D.gripperBody;
      const [jw, jd, jh] = D.gripperJaw;
      const bodyTop = beamBottom - D.mountBlock;
      add({
        id: `${key}-mount`,
        name: `${actuator.name} 安装块`,
        role: 'structure',
        shape: { type: 'box', size: [70, 50, D.mountBlock] },
        local: [x, 0, beamBottom - D.mountBlock / 2],
        color: COLORS.bracket,
        material: 'AL6061',
        bomGroup: 'structure',
        ...meta
      });
      add({
        id: `${key}-body`,
        name: `${actuator.name} 本体（行程 ${stroke}）`,
        role: 'actuator',
        shape: { type: 'box', size: [bw, bd, bh] },
        local: [x, 0, bodyTop - bh / 2],
        color: COLORS.gripperBody,
        material: '铝合金本体',
        bomGroup: 'actuator:gripper',
        ...meta
      });
      // 张开位：两指内侧间距 = 闭合间隙 + 行程。
      const openGap = D.gripperClosedGap + stroke;
      const jawZ = bodyTop - bh - jh / 2;
      const jawIds: { partId: string; sign: 1 | -1 }[] = [];
      for (const side of [-1, 1] as const) {
        const id = add({
          id: `${key}-jaw-${side < 0 ? 'l' : 'r'}`,
          name: `${actuator.name} 夹指${side < 0 ? '左' : '右'}`,
          role: 'actuator',
          shape: { type: 'box', size: [jw, jd, jh] },
          local: [x + side * (openGap / 2 + jw / 2), 0, jawZ],
          color: COLORS.jaw,
          material: 'S45C',
          bomGroup: 'actuator:gripper',
          moving: true,
          ...meta
        });
        jawIds.push({ partId: id, sign: side < 0 ? 1 : -1 });
      }
      add({
        id: `${key}-nest`,
        name: `${actuator.name} 取料位`,
        role: 'fixture',
        shape: { type: 'box', size: [...D.fixture] },
        local: [x, 0, D.fixture[2] / 2],
        color: COLORS.fixture,
        material: 'POM',
        bomGroup: 'structure',
        ...meta
      });
      axes.push({
        actuatorId: actuator.id,
        stationId,
        kind: 'gripper',
        partIds: jawIds.map((jaw) => jaw.partId),
        axisLocal: [1, 0, 0],
        pivotLocal: [x, 0, jawZ],
        strokeMm: stroke,
        rangeDeg: 0,
        home: 'open',
        durationMs,
        points: actuator.gripPoint ? { grip: actuator.gripPoint } : {},
        jaws: jawIds
      });
    } else {
      const baseH = D.rotaryBaseHeight;
      const tableH = D.rotaryTableHeight;
      add({
        id: `${key}-base`,
        name: `${actuator.name} 底座`,
        role: 'actuator',
        shape: { type: 'cylinder', radius: D.rotaryBaseRadius, length: baseH, axis: 'z' },
        local: [x, 0, baseH / 2],
        color: COLORS.rotaryBase,
        material: '铸铝壳体',
        bomGroup: 'actuator:rotary',
        ...meta
      });
      const tableId = add({
        id: `${key}-table`,
        name: `${actuator.name} 台面 Ø${D.rotaryTableRadius * 2}`,
        role: 'actuator',
        shape: { type: 'cylinder', radius: D.rotaryTableRadius, length: tableH, axis: 'z' },
        local: [x, 0, baseH + tableH / 2],
        color: COLORS.rotaryTable,
        material: 'AL6061 阳极',
        bomGroup: 'actuator:rotary',
        moving: true,
        ...meta
      });
      // 偏心治具：让 0°/90° 两个位姿在视觉上可分辨。
      const fixtureId = add({
        id: `${key}-fixture`,
        name: `${actuator.name} 治具`,
        role: 'fixture',
        shape: { type: 'box', size: [60, 30, D.fixture[2]] },
        local: [x + 30, 0, baseH + tableH + D.fixture[2] / 2],
        color: COLORS.fixture,
        material: 'POM',
        bomGroup: 'structure',
        moving: true,
        ...meta
      });
      axes.push({
        actuatorId: actuator.id,
        stationId,
        kind: 'rotary',
        partIds: [tableId, fixtureId],
        axisLocal: [0, 0, 1],
        pivotLocal: [x, 0, baseH],
        strokeMm: 0,
        rangeDeg: actuator.rotationRangeDeg ?? DEFAULT_ROTATION_RANGE_DEG,
        home: 'zero',
        durationMs,
        points: actuator.point ? { point: actuator.point } : {}
      });
    }
  }

  // 传感器：前排（局部 -Y 侧）沿 X 排开，靠近所检测的执行机构槽位；安全光栅在底板外侧前方。
  const sensorPoints: string[] = [];
  const rowY = -depth / 2 + D.sensorRowInset;
  const sensorCountByX = new Map<number, number>();
  const ordinary = sensors.filter((sensor) => sensorKindOf(sensor) !== 'safety');
  const spread = ordinary.length > 1 ? (width - 2 * D.stationMargin - 40) / (ordinary.length - 1) : 0;
  const bracketWidth = D.sensorBracketSize[0];
  const bracketPitch = bracketWidth + D.sensorBracketGap;
  const bracketHalf = bracketWidth / 2;
  const xLo = -width / 2 + bracketHalf + 10;
  const xHi = width / 2 - bracketHalf - 10;
  // 1) 期望位置：优先靠近所检测的槽位，没有槽位就沿底板均布。
  const desiredX = ordinary.map((sensor, order) => {
    const target = slotCenters.get(sensor.part);
    let x = target ?? (ordinary.length > 1 ? -width / 2 + D.stationMargin + 20 + spread * order : 0);
    const used = sensorCountByX.get(Math.round(x)) ?? 0;
    sensorCountByX.set(Math.round(x), used + 1);
    if (target !== undefined && used > 0) x += used * bracketPitch * (used % 2 === 0 ? -1 : 1);
    return x;
  });
  // 2) 按支架真实宽度重排（这是缺陷 B 的根因）：支架宽 30，必须留 sensorBracketGap 的净空。
  //    以前只按槽位/均布给 x，一台机 4 个传感器挤在同一段时支架直接插进对方（实测 17500 mm³），
  //    而 joints 里「传感器接支架」的 /^sensor-/ 规则又把这种互穿当成已声明连接放行。
  const bracketX = desiredX.map((x) => Math.min(xHi, Math.max(xLo, x)));
  const rowOrder = bracketX
    .map((_value, index) => index)
    .sort((a, b) => (bracketX[a] ?? 0) - (bracketX[b] ?? 0) || a - b);
  for (let k = 1; k < rowOrder.length; k += 1) {
    const prev = rowOrder[k - 1] ?? 0;
    const cur = rowOrder[k] ?? 0;
    const prevX = bracketX[prev] ?? 0;
    const curX = bracketX[cur] ?? 0;
    if (curX < prevX + bracketPitch) bracketX[cur] = prevX + bracketPitch;
  }
  const firstInRow = rowOrder[0];
  const lastInRow = rowOrder[rowOrder.length - 1];
  const lastX = lastInRow === undefined ? undefined : bracketX[lastInRow];
  if (lastX !== undefined && lastX > xHi) {
    const overflow = lastX - xHi;
    for (const index of rowOrder) {
      const value = bracketX[index];
      if (value !== undefined) bracketX[index] = value - overflow;
    }
    const firstX = firstInRow === undefined ? undefined : bracketX[firstInRow];
    if (firstX !== undefined && firstX < xLo) {
      warnings.push(
        `${station} 传感器 ${ordinary.length} 个，支架节距 ${bracketPitch} mm 超出底板可用宽度 `
        + `${Math.round(xHi - xLo + bracketWidth)} mm，支架已挤到板边，需加大底板或改成两排布置。`
      );
    }
  }
  ordinary.forEach((sensor, order) => {
    const kind = sensorKindOf(sensor);
    const x = bracketX[order] ?? 0;
    const key = geometryIdPart(sensor.point);
    sensorPoints.push(sensor.point);
    const meta = { stationId, sensorPoint: sensor.point };
    add({
      id: `sensor-${key}-bracket`,
      name: `${sensor.point} 支架`,
      role: 'structure',
      shape: { type: 'box', size: [...D.sensorBracketSize] },
      local: [x, rowY - 15, 35],
      color: COLORS.bracket,
      material: 'SPCC',
      bomGroup: 'structure',
      ...meta
    });
    if (kind === 'proximity') {
      add({
        id: `sensor-${key}`,
        name: `${sensor.point} 接近开关 M12`,
        role: 'sensor',
        shape: { type: 'cylinder', radius: 6, length: 45, axis: 'y' },
        local: [x, rowY + 12.5, 55],
        color: COLORS.sensor,
        material: '黄铜镀镍',
        bomGroup: 'sensor:proximity',
        ...meta
      });
    } else if (kind === 'photoelectric') {
      add({
        id: `sensor-${key}`,
        name: `${sensor.point} 光电传感器`,
        role: 'sensor',
        shape: { type: 'box', size: [18, 32, 40] },
        local: [x, rowY + 6, 50],
        color: COLORS.sensor,
        material: 'PBT',
        bomGroup: 'sensor:photoelectric',
        ...meta
      });
    } else {
      add({
        id: `sensor-${key}`,
        name: `${sensor.point} 压力传感器`,
        role: 'sensor',
        shape: { type: 'cylinder', radius: 16, length: 30, axis: 'y' },
        local: [x, rowY + 5, 50],
        color: COLORS.sensor,
        material: '不锈钢',
        bomGroup: 'sensor:pressure',
        ...meta
      });
    }
  });

  const safety = sensors.filter((sensor) => sensorKindOf(sensor) === 'safety');
  safety.forEach((sensor, order) => {
    const key = geometryIdPart(sensor.point);
    sensorPoints.push(sensor.point);
    const y = -depth / 2 - D.safetyPostOffset - order * (D.safetyPostSection + 10);
    for (const side of [-1, 1] as const) {
      add({
        id: `sensor-${key}-${side < 0 ? 'tx' : 'rx'}`,
        name: `${sensor.point} 安全光栅${side < 0 ? '发射端' : '接收端'}`,
        role: 'safety',
        shape: { type: 'box', size: [D.safetyPostSection, D.safetyPostSection, D.safetyPostHeight] },
        local: [side * (width / 2 - D.safetyPostSection / 2), y, D.safetyPostHeight / 2 - D.stationPlateThickness],
        color: COLORS.safety,
        material: '铝型材外壳',
        bomGroup: 'sensor:safety',
        stationId,
        sensorPoint: sensor.point
      });
    }
  });

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const part of parts) {
    const box = partBounds({ shape: part.shape, center: part.local, rotationZDeg: 0 });
    minX = Math.min(minX, box.min[0]);
    maxX = Math.max(maxX, box.max[0]);
    minY = Math.min(minY, box.min[1]);
    maxY = Math.max(maxY, box.max[1]);
  }

  return {
    station,
    stationId,
    index,
    width,
    parts,
    axes,
    local: { minX, maxX, minY, maxY },
    actuatorIds,
    sensorPoints,
    warnings
  };
}

// ── 整机装配 ─────────────────────────────────────────────────────────────────

interface Placement {
  origin: Vec3;
  rotationZDeg: number;
}

function toWorld(placement: Placement, local: Vec3): Vec3 {
  const [x, y] = rotateXY(local[0], local[1], placement.rotationZDeg);
  return [placement.origin[0] + x, placement.origin[1] + y, placement.origin[2] + local[2]];
}

function directionToWorld(placement: Placement, local: Vec3): Vec3 {
  const [x, y] = rotateXY(local[0], local[1], placement.rotationZDeg);
  return [x, y, local[2]];
}

function footprintFor(build: StationBuild, placement: Placement): GeomFootprint {
  const cx = (build.local.minX + build.local.maxX) / 2;
  const cy = (build.local.minY + build.local.maxY) / 2;
  const [wx, wy] = toWorld(placement, [cx, cy, 0]);
  return {
    stationId: build.stationId,
    center: [round(wx), round(wy)],
    half: [round((build.local.maxX - build.local.minX) / 2), round((build.local.maxY - build.local.minY) / 2)],
    rotationZDeg: round(placement.rotationZDeg)
  };
}

function partsBounds(parts: readonly Pick<GeomPart, 'shape' | 'center' | 'rotationZDeg'>[]): {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
} {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const part of parts) {
    const box = partBounds(part);
    minX = Math.min(minX, box.min[0]);
    maxX = Math.max(maxX, box.max[0]);
    minY = Math.min(minY, box.min[1]);
    maxY = Math.max(maxY, box.max[1]);
  }
  return { minX, maxX, minY, maxY };
}

function footprintAabb(fp: GeomFootprint): { minX: number; maxX: number; minY: number; maxY: number } {
  const rad = (fp.rotationZDeg * Math.PI) / 180;
  const ex = fp.half[0] * Math.abs(Math.cos(rad)) + fp.half[1] * Math.abs(Math.sin(rad));
  const ey = fp.half[0] * Math.abs(Math.sin(rad)) + fp.half[1] * Math.abs(Math.cos(rad));
  return {
    minX: fp.center[0] - ex,
    maxX: fp.center[0] + ex,
    minY: fp.center[1] - ey,
    maxY: fp.center[1] + ey
  };
}

/** 在工位与控制件外围加一圈安全围栏（立柱 + 上下横杆）。 */
function addSafetyFence(
  target: GeomPart[],
  usedIds: Set<string>,
  content: { minX: number; maxX: number; minY: number; maxY: number }
): void {
  const margin = D.safetyFenceMargin;
  const section = D.safetyPostSection;
  const rail = D.safetyRailSection;
  const height = D.safetyFenceHeight;
  const x0 = Math.floor((content.minX - margin) / 10) * 10;
  const x1 = Math.ceil((content.maxX + margin) / 10) * 10;
  const y0 = Math.floor((content.minY - margin) / 10) * 10;
  const y1 = Math.ceil((content.maxY + margin) / 10) * 10;
  const add = (part: GeomPart): void => {
    usedIds.add(part.id);
    target.push(part);
  };
  const corners: Array<[string, number, number]> = [
    ['fl', x0, y0],
    ['fr', x1, y0],
    ['bl', x0, y1],
    ['br', x1, y1]
  ];
  corners.forEach(([label, x, y], index) => {
    add({
      id: `safety-fence-post-${index + 1}`,
      name: `安全围栏立柱 ${label.toUpperCase()}`,
      role: 'safety',
      shape: { type: 'box', size: [section, section, height] },
      center: [x, y, height / 2],
      rotationZDeg: 0,
      color: COLORS.safety,
      material: 'AL6063-T5 型材',
      bomGroup: 'structure'
    });
  });
  for (const [level, z] of [['low', 600], ['top', height - rail / 2]] as const) {
    for (const [label, y] of [['front', y0], ['back', y1]] as const) {
      add({
        id: `safety-fence-rail-x-${level}-${label}`,
        name: `安全围栏横杆（${label === 'front' ? '前' : '后'}，${level === 'low' ? '下' : '上'}）`,
        role: 'safety',
        shape: { type: 'box', size: [x1 - x0, rail, rail] },
        center: [(x0 + x1) / 2, y, z],
        rotationZDeg: 0,
        color: COLORS.safety,
        material: 'AL6063-T5 型材',
        bomGroup: 'structure'
      });
    }
    for (const [label, x] of [['left', x0], ['right', x1]] as const) {
      add({
        id: `safety-fence-rail-y-${level}-${label}`,
        name: `安全围栏横杆（${label === 'left' ? '左' : '右'}，${level === 'low' ? '下' : '上'}）`,
        role: 'safety',
        shape: { type: 'box', size: [rail, y1 - y0, rail] },
        center: [x, (y0 + y1) / 2, z],
        rotationZDeg: 0,
        color: COLORS.safety,
        material: 'AL6063-T5 型材',
        bomGroup: 'structure'
      });
    }
  }
}

interface FormGeometryHint {
  layout: GeomLayout;
  heads?: number;
  rows?: number;
  cols?: number;
  dialStations?: number;
  linearStations?: number;
}

type MachineGeometryInput = MachineConfig | {
  config: MachineConfig;
  form?: { geometry?: { kind?: unknown }; layout?: unknown };
};

function isMachineDesignLike(value: unknown): value is { config: MachineConfig; form?: { geometry?: { kind?: unknown }; layout?: unknown } } {
  return typeof value === 'object' && value !== null && 'config' in value && typeof (value as { config: unknown }).config === 'object';
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

function formGeometryHint(value: unknown): FormGeometryHint | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const form = (value as { form?: unknown }).form;
  if (!form || typeof form !== 'object') return undefined;
  const geometry = (form as { geometry?: unknown }).geometry;
  if (!geometry || typeof geometry !== 'object') return undefined;
  const record = geometry as Record<string, unknown>;
  const kind = record.kind;
  const layout = kind === 'dial' || kind === 'linear' || kind === 'gantry'
    || kind === 'dual' || kind === 'hybrid' || kind === 'cell'
    ? kind
    : undefined;
  if (!layout) return undefined;
  const heads = positiveInteger(record.heads) ?? positiveInteger(record.axes);
  const rows = positiveInteger(record.rows);
  const cols = positiveInteger(record.cols);
  const dialStations = positiveInteger(record.dialStations);
  const linearStations = positiveInteger(record.linearStations);
  return {
    layout,
    ...(heads === undefined ? {} : { heads }),
    ...(rows === undefined ? {} : { rows }),
    ...(cols === undefined ? {} : { cols }),
    ...(dialStations === undefined ? {} : { dialStations }),
    ...(linearStations === undefined ? {} : { linearStations })
  };
}

/**
 * 从 MachineConfig / MachineDesign 生成参数化整机几何。纯函数：相同输入产生相同输出。
 */
export function generateMachineGeometry(
  input: MachineGeometryInput,
  options: MachineGeometryOptions = {}
): MachineGeometry {
  const config = validateMachineConfig(isMachineDesignLike(input) ? input.config : input);
  const process = options.process ?? inferProcess(config);
  const formHint = formGeometryHint(input);
  const formLayout = formHint?.layout;
  const layout = options.layout
    ?? (config.stations.length <= 1 ? 'single' : undefined)
    ?? formLayout
    ?? chooseLayout(process, config.stations.length);
  const cacheKey = options.bypassCache
    ? ''
    : JSON.stringify({
        config,
        process,
        layout,
        formLayout: formLayout ?? null,
        formHint: formHint ?? null
      });
  if (cacheKey) {
    const cached = geometryCache.get(cacheKey);
    if (cached) {
      geometryCacheHits += 1;
      // Map 保持插入顺序，命中的项移到末尾即 LRU。
      geometryCache.delete(cacheKey);
      geometryCache.set(cacheKey, cached);
      return cached;
    }
    geometryCacheMisses += 1;
  }
  const usedIds = new Set<string>();
  const warnings: string[] = [];
  const assumptions: string[] = [
    'CAD 几何精度：概念估算占位体（所有输出零件均标记 estimated），不是型号级 STEP/制造几何；不可作为安装、干涉定论或加工依据。',
    '元件库 dims 仅定义本体外形 w×h×d（mm），未定义本生成器所需的安装基准、朝向、孔位与运动件拆分；本次不把该外形框冒充装配几何，也未载入 asset。',
    '机架、工位结构、执行机构与传感器按规则摆放的典型尺寸估算，不含强度、刚度、精确干涉求解与紧固件/钣金细节。',
    `台面高度 ${D.tableHeight} mm；工位底板 ${D.stationPlateThickness} mm 厚、深 ${D.stationPlateDepth} mm，宽度按执行机构槽位累加（最小 ${D.stationPlateMinWidth} mm）。`,
    `气缸按缸径 Ø${D.cylinderBore}、竖直下压、缩回位建模；夹爪按张开位建模；旋转台按 0° 位建模。`
  ];
  warnings.push('三维模型为估算占位几何；请勿据此确认型号包络、安装空间、运动干涉或制造尺寸。');
  const strokeDescription = (actuator: ActuatorConfig): string =>
    `${actuator.station}·${actuator.name} ${actuator.travelMm ?? DEFAULT_ACTUATOR_TRAVEL_MM} mm`;
  const engineerStrokes = config.actuators.filter((actuator) =>
    actuator.kind !== 'rotary' && actuator.travelSource === 'engineer-input');
  const estimatedStrokes = config.actuators.filter((actuator) =>
    actuator.kind !== 'rotary' && actuator.travelSource !== 'engineer-input');
  const rotaryDescription = (actuator: ActuatorConfig): string =>
    `${actuator.station}·${actuator.name} ${actuator.rotationRangeDeg ?? DEFAULT_ROTATION_RANGE_DEG}°`;
  const engineerRotations = config.actuators.filter((actuator) =>
    actuator.kind === 'rotary' && actuator.rotationRangeSource === 'engineer-input');
  const estimatedRotations = config.actuators.filter((actuator) =>
    actuator.kind === 'rotary' && actuator.rotationRangeSource !== 'engineer-input');
  if (estimatedStrokes.length > 0) {
    const values = estimatedStrokes.map(strokeDescription).join('；');
    assumptions.push(`直线行程（方案/系统估算）：${values}。已用于概念占位几何与运动轴；选型和实物行程待核验。`);
    warnings.push(`直线行程为方案/系统估算值（待核验）：${values}；仅驱动概念估算占位几何与运动预览，不代表型号级制造数据。`);
  }
  if (engineerStrokes.length > 0) {
    const values = engineerStrokes.map(strokeDescription).join('；');
    assumptions.push(`直线行程（工程师输入·待复核）：${values}。输入值已用于概念占位几何与运动轴，不代表具体型号或制造几何。`);
    warnings.push(`工程师输入的直线行程尚待复核：${values}；请按工艺、厂商样本与实际安装基准确认，概念占位体仍非型号级制造模型。`);
  }
  if (estimatedRotations.length > 0) {
    const values = estimatedRotations.map(rotaryDescription).join('；');
    assumptions.push(`旋转轴分度角（方案/系统估算）：${values}。未填写时默认 90°；仅驱动概念估算占位体的旋转运动预览，不代表具体旋转台型号、安装或制造数据。`);
    warnings.push(`旋转轴分度角为方案/系统估算值（待核验）：${values}；请按机构工艺与选定型号复核；整机仍为概念估算占位体，不代表旋转台型号、安装或制造数据。`);
  }
  if (engineerRotations.length > 0) {
    const values = engineerRotations.map(rotaryDescription).join('；');
    assumptions.push(`旋转轴分度角（工程师输入·待复核）：${values}。输入值已用于 GeomMovingAxis.rangeDeg 与概念占位体的运动预览，不代表具体旋转台型号、安装或制造数据。`);
    warnings.push(`工程师输入的旋转轴分度角尚待复核：${values}；请按工艺、厂商样本与实际安装基准确认；整机仍为概念估算占位体，不代表旋转台型号、安装或制造数据。`);
  }
  const selectedModelLabels = [
    ...config.actuators
      .filter((item) => item.model || item.partId || item.packId)
      .map((item) => `${item.station}·${item.name}=${item.model ?? item.partId ?? '型号待确认'}`),
    ...config.sensors
      .filter((item) => item.model || item.partId || item.packId)
      .map((item) => `${item.station}·传感器 ${item.point}=${item.model ?? item.partId ?? '型号待确认'}`)
  ];
  if (selectedModelLabels.length > 0) {
    const shown = selectedModelLabels.slice(0, 5).join('；');
    const remainder = selectedModelLabels.length > 5 ? `；另有 ${selectedModelLabels.length - 5} 个绑定` : '';
    warnings.push(`型号绑定未联动到 CAD 几何：${shown}${remainder}。当前仍使用通用典型占位尺寸，未读取元件库尺寸或模型文件；请按厂商样本/实际模型复核。`);
  }
  // 预占整机级 id，避免与工位件冲突。
  for (const id of ['frame-top', 'conveyor-frame', 'conveyor-belt', 'conveyor-motor', 'dial-indexer', 'dial-plate']) usedIds.add(id);

  const builds = config.stations.map((station, index) => buildStation(config, station, index, usedIds));
  for (const build of builds) warnings.push(...build.warnings);
  const requestedGantryHeads = formHint?.heads ?? 2;
  const gantryHeads = layout === 'gantry'
    ? Math.min(builds.length, Math.max(2, requestedGantryHeads))
    : 0;

  const stationTopZ = D.tableHeight + D.stationPlateThickness;
  const placements: Placement[] = [];
  const machineParts: GeomPart[] = [];
  const layoutPart = (part: GeomPart): void => {
    machineParts.push(part);
  };

  if (layout === 'dial') {
    const n = builds.length;
    const halfDepthMax = Math.max(...builds.map((build) => (build.local.maxY - build.local.minY) / 2));
    const dialRadius = Math.max(D.dialMinRadius, Math.round(n * 70));
    let radius = dialRadius + D.dialClearance + halfDepthMax;
    const angleOf = (index: number): number => 90 + (360 / n) * index;
    const tryPlace = (r: number): Placement[] =>
      builds.map((build, index) => {
        const theta = angleOf(index);
        const [cx, cy] = rotateXY(r, 0, theta);
        // 局部原点与占地中心不重合：先按占地中心落位，再反推原点，保证 -Y 指向转盘中心。
        const rotation = theta - 90;
        const offsetY = (build.local.minY + build.local.maxY) / 2;
        const [ox, oy] = rotateXY(0, offsetY, rotation);
        return { origin: [cx - ox, cy - oy, stationTopZ], rotationZDeg: rotation };
      });
    let candidate = tryPlace(radius);
    for (let guard = 0; guard < 400; guard += 1) {
      const fps = builds.map((build, index) => footprintFor(build, candidate[index] as Placement));
      let clash = false;
      for (let i = 0; i < fps.length && !clash; i += 1) {
        for (let j = i + 1; j < fps.length; j += 1) {
          if (footprintsOverlap(fps[i] as GeomFootprint, fps[j] as GeomFootprint)) {
            clash = true;
            break;
          }
        }
      }
      if (!clash) break;
      radius += 20;
      candidate = tryPlace(radius);
    }
    // 留出 stationGap/2 的间距，避免相邻工位刚好贴边。
    radius += D.stationGap / 2;
    placements.push(...tryPlace(radius));
    const indexerZ = D.tableHeight + D.dialIndexerHeight / 2;
    layoutPart({
      id: 'dial-indexer',
      name: '凸轮分度器',
      role: 'transfer',
      shape: { type: 'box', size: [D.dialIndexerSize, D.dialIndexerSize, D.dialIndexerHeight] },
      center: [0, 0, indexerZ],
      rotationZDeg: 0,
      color: COLORS.conveyor,
      material: '铸铁壳体',
      bomGroup: 'structure'
    });
    layoutPart({
      id: 'dial-plate',
      name: `分度转盘 Ø${dialRadius * 2}×${D.dialThickness}`,
      role: 'transfer',
      shape: { type: 'cylinder', radius: dialRadius, length: D.dialThickness, axis: 'z' },
      center: [0, 0, D.tableHeight + D.dialIndexerHeight + D.dialThickness / 2],
      rotationZDeg: 0,
      color: COLORS.dial,
      material: 'AL6061',
      bomGroup: 'structure'
    });
    for (let index = 0; index < n; index += 1) {
      const [x, y] = rotateXY(dialRadius - D.fixture[0] / 2 - 20, 0, angleOf(index));
      const id = `dial-nest-${index + 1}`;
      usedIds.add(id);
      layoutPart({
        id,
        name: `转盘治具 ${index + 1}`,
        role: 'fixture',
        shape: { type: 'box', size: [...D.fixture] },
        center: [x, y, D.tableHeight + D.dialIndexerHeight + D.dialThickness + D.fixture[2] / 2],
        rotationZDeg: angleOf(index) - 90,
        color: COLORS.fixture,
        material: 'POM',
        bomGroup: 'structure'
      });
    }
    assumptions.push(`分度转盘布局：${n} 工位沿 Ø${dialRadius * 2} 转盘均布，工位中心半径约 ${Math.round(radius)} mm；转盘分度运动未接入点位。`);
  } else if (layout === 'hybrid') {
    // 转盘段在前、直线段沿 +X 延伸；两段只保留一个转接位。
    const n = builds.length;
    const requestedDial = formHint?.dialStations ?? Math.min(4, n);
    const dialCount = Math.max(1, Math.min(n, requestedDial));
    const dialBuilds = builds.slice(0, dialCount);
    const linearBuilds = builds.slice(dialCount);
    const dialRadius = Math.max(D.dialMinRadius, Math.round(dialCount * 70));
    const halfDepthMax = Math.max(...dialBuilds.map((build) => (build.local.maxY - build.local.minY) / 2));
    const angleOf = (index: number): number => 90 + (360 / dialCount) * index;
    let dialPlaceRadius = dialRadius + D.dialClearance + halfDepthMax;
    const tryDial = (r: number): Placement[] =>
      dialBuilds.map((build, index) => {
        const theta = angleOf(index);
        const [cx, cy] = rotateXY(r, 0, theta);
        const rotation = theta - 90;
        const offsetY = (build.local.minY + build.local.maxY) / 2;
        const [ox, oy] = rotateXY(0, offsetY, rotation);
        return { origin: [cx - ox, cy - oy, stationTopZ], rotationZDeg: rotation };
      });
    let dialPlacements = tryDial(dialPlaceRadius);
    for (let guard = 0; guard < 400; guard += 1) {
      const fps = dialBuilds.map((build, index) => footprintFor(build, dialPlacements[index] as Placement));
      let clash = false;
      for (let i = 0; i < fps.length && !clash; i += 1) {
        for (let j = i + 1; j < fps.length; j += 1) {
          if (footprintsOverlap(fps[i] as GeomFootprint, fps[j] as GeomFootprint)) {
            clash = true;
            break;
          }
        }
      }
      if (!clash) break;
      dialPlaceRadius += 20;
      dialPlacements = tryDial(dialPlaceRadius);
    }
    dialPlaceRadius += D.stationGap / 2;
    dialPlacements = tryDial(dialPlaceRadius);
    placements.push(...dialPlacements);

    layoutPart({
      id: 'dial-indexer',
      name: '混合线转盘分度器',
      role: 'transfer',
      shape: { type: 'box', size: [D.dialIndexerSize, D.dialIndexerSize, D.dialIndexerHeight] },
      center: [0, 0, D.tableHeight + D.dialIndexerHeight / 2],
      rotationZDeg: 0,
      color: COLORS.conveyor,
      material: '铸铁壳体',
      bomGroup: 'structure'
    });
    layoutPart({
      id: 'dial-plate',
      name: `混合线分度转盘 Ø${dialRadius * 2}×${D.dialThickness}`,
      role: 'transfer',
      shape: { type: 'cylinder', radius: dialRadius, length: D.dialThickness, axis: 'z' },
      center: [0, 0, D.tableHeight + D.dialIndexerHeight + D.dialThickness / 2],
      rotationZDeg: 0,
      color: COLORS.dial,
      material: 'AL6061',
      bomGroup: 'structure'
    });
    for (let index = 0; index < dialCount; index += 1) {
      const [x, y] = rotateXY(dialRadius - D.fixture[0] / 2 - 20, 0, angleOf(index));
      layoutPart({
        id: `dial-nest-${index + 1}`,
        name: `混合线转盘治具 ${index + 1}`,
        role: 'fixture',
        shape: { type: 'box', size: [...D.fixture] },
        center: [x, y, D.tableHeight + D.dialIndexerHeight + D.dialThickness + D.fixture[2] / 2],
        rotationZDeg: angleOf(index) - 90,
        color: COLORS.fixture,
        material: 'POM',
        bomGroup: 'structure'
      });
    }

    const dialFps = dialBuilds.map((build, index) => footprintFor(build, dialPlacements[index] as Placement));
    const dialMaxX = Math.max(...dialFps.map((fp) => footprintAabb(fp).maxX));
    if (linearBuilds.length > 0) {
      let cursor = 0;
      const startX = dialMaxX + D.stationGap * 2;
      const linearCenters: number[] = [];
      for (const build of linearBuilds) {
        const span = build.local.maxX - build.local.minX;
        linearCenters.push(startX + cursor + span / 2);
        cursor += span + D.stationGap;
      }
      const total = cursor - D.stationGap;
      linearBuilds.forEach((build, index) => {
        const localCenterX = (build.local.minX + build.local.maxX) / 2;
        placements.push({
          origin: [(linearCenters[index] ?? startX) - localCenterX, 0, stationTopZ],
          rotationZDeg: 0
        });
      });
      const frontMax = Math.max(...linearBuilds.map((build) => -build.local.minY));
      const conveyorY = -frontMax - D.conveyorClearance - D.conveyorWidth / 2;
      const length = total + 2 * D.conveyorOverhang;
      const conveyorX = startX + total / 2;
      layoutPart({
        id: 'hybrid-conveyor-frame',
        name: `混合线直线段输送机架 ${Math.round(length)}×${D.conveyorWidth}`,
        role: 'transfer',
        shape: { type: 'box', size: [length, D.conveyorWidth, D.conveyorHeight] },
        center: [conveyorX, conveyorY, D.tableHeight + D.conveyorHeight / 2],
        rotationZDeg: 0,
        color: COLORS.conveyor,
        material: 'AL6063-T5 型材',
        bomGroup: 'structure'
      });
      layoutPart({
        id: 'hybrid-conveyor-belt',
        name: `混合线直线段输送皮带 宽 ${D.conveyorBeltWidth}`,
        role: 'transfer',
        shape: { type: 'box', size: [length - 40, D.conveyorBeltWidth, 6] },
        center: [conveyorX, conveyorY, D.tableHeight + D.conveyorHeight + 3],
        rotationZDeg: 0,
        color: COLORS.belt,
        material: 'PVC',
        bomGroup: 'structure'
      });
      layoutPart({
        id: 'hybrid-transfer',
        name: '转盘-直线转接滑台',
        role: 'transfer',
        shape: { type: 'box', size: [D.hybridTransferLength, D.hybridTransferWidth, 80] },
        center: [dialMaxX + D.stationGap, 0, stationTopZ + 40],
        rotationZDeg: 0,
        color: COLORS.rotaryBase,
        material: 'AL6061',
        bomGroup: 'structure'
      });
    }
    assumptions.push(
      `混合布局：前 ${dialCount} 工位沿 Ø${dialRadius * 2} 转盘均布，后 ${linearBuilds.length} 工位沿 +X 直线延伸；` +
      `转盘工位中心半径约 ${Math.round(dialPlaceRadius)} mm，中间只保留 1 处转接滑台。`
    );
  } else if (layout === 'cell') {
    // rows × cols 矩阵：组内沿列串行、组间并排。
    const n = builds.length;
    const requestedCols = formHint?.cols;
    const requestedRows = formHint?.rows;
    let cols = requestedCols ?? (requestedRows ? Math.ceil(n / requestedRows) : Math.ceil(Math.sqrt(n)));
    cols = Math.max(1, Math.min(n, cols));
    const rows = Math.max(1, requestedRows ?? Math.ceil(n / cols));
    const maxSpanX = Math.max(...builds.map((build) => build.local.maxX - build.local.minX));
    const maxDepthY = Math.max(...builds.map((build) => build.local.maxY - build.local.minY));
    const pitchX = maxSpanX + D.stationGap;
    const pitchY = maxDepthY + D.cellGroupGap;
    const totalX = cols * maxSpanX + (cols - 1) * D.stationGap;
    const totalY = rows * maxDepthY + (rows - 1) * D.cellGroupGap;
    builds.forEach((build, index) => {
      const row = Math.floor(index / cols);
      const col = index % cols;
      const centerX = -totalX / 2 + maxSpanX / 2 + col * pitchX;
      const centerY = totalY / 2 - maxDepthY / 2 - row * pitchY;
      const localCenterX = (build.local.minX + build.local.maxX) / 2;
      const localCenterY = (build.local.minY + build.local.maxY) / 2;
      placements.push({
        origin: [centerX - localCenterX, centerY - localCenterY, stationTopZ],
        rotationZDeg: 0
      });
    });
    assumptions.push(
      `单元矩阵布局：${n} 工位按 ${rows} 行 × ${cols} 列排布，行/组间距 ${D.cellGroupGap} mm；` +
      `组内工位串行、组间并行，矩阵外框约 ${Math.round(totalX)}×${Math.round(totalY)} mm。`
    );
  } else if (layout === 'dual') {
    // 双轨：两排工位各自沿 X 排开，外侧各一条输送线。
    const laneCount = 2;
    const perLane = Math.max(1, Math.ceil(builds.length / laneCount));
    const lanes = [builds.slice(0, perLane), builds.slice(perLane)];
    const laneDepth = lanes.map((lane) => Math.max(0, ...lane.map((build) => build.local.maxY - build.local.minY)));
    const pitch = Math.max(...laneDepth) + D.stationGap * 2;
    const laneY = [-pitch / 2, pitch / 2];
    let placementIndex = 0;
    for (const [laneIndex, lane] of lanes.entries()) {
      let x = 0;
      const xs: number[] = [];
      for (const build of lane) {
        const span = build.local.maxX - build.local.minX;
        xs.push(x - build.local.minX);
        x += span + D.stationGap;
      }
      const total = x - D.stationGap;
      const y = laneY[laneIndex] ?? 0;
      for (const [index] of lane.entries()) {
        placements[placementIndex] = { origin: [(xs[index] ?? 0) - total / 2, y, stationTopZ], rotationZDeg: 0 };
        placementIndex += 1;
      }
      const frontMax = Math.max(0, ...lane.map((build) => -build.local.minY));
      const conveyorY = laneIndex === 0
        ? y - frontMax - D.conveyorClearance - D.conveyorWidth / 2
        : y + frontMax + D.conveyorClearance + D.conveyorWidth / 2;
      const length = total + 2 * D.conveyorOverhang;
      layoutPart({
        id: `conveyor-frame-l${laneIndex + 1}`,
        name: `轨道${laneIndex + 1}输送线机架 ${Math.round(length)}×${D.conveyorWidth}`,
        role: 'transfer',
        shape: { type: 'box', size: [length, D.conveyorWidth, D.conveyorHeight] },
        center: [0, conveyorY, D.tableHeight + D.conveyorHeight / 2],
        rotationZDeg: 0,
        color: COLORS.conveyor,
        material: 'AL6063-T5 型材',
        bomGroup: 'structure'
      });
      layoutPart({
        id: `conveyor-belt-l${laneIndex + 1}`,
        name: `轨道${laneIndex + 1}输送皮带 宽 ${D.conveyorBeltWidth}`,
        role: 'transfer',
        shape: { type: 'box', size: [length - 40, D.conveyorBeltWidth, 6] },
        center: [0, conveyorY, D.tableHeight + D.conveyorHeight + 3],
        rotationZDeg: 0,
        color: COLORS.belt,
        material: 'PVC',
        bomGroup: 'structure'
      });
    }
    assumptions.push(`双轨布局：${builds.length} 工位分 ${laneCount} 轨、每轨约 ${perLane} 工位，轨间距 ${Math.round(pitch)} mm；两轨可独立停线/换型。`);
  } else if (layout === 'gantry' && gantryHeads > 2) {
    // 多个独立龙门头：按 heads 分成矩阵，每个龙门头独立覆盖一个工位。
    const cols = Math.ceil(Math.sqrt(gantryHeads));
    const rows = Math.ceil(builds.length / cols);
    const maxSpanX = Math.max(...builds.map((build) => build.local.maxX - build.local.minX));
    const maxDepthY = Math.max(...builds.map((build) => build.local.maxY - build.local.minY));
    const pitchX = maxSpanX + D.stationGap * 2;
    const pitchY = maxDepthY + D.cellGroupGap;
    const totalX = cols * maxSpanX + (cols - 1) * D.stationGap * 2;
    const totalY = rows * maxDepthY + (rows - 1) * D.cellGroupGap;
    builds.forEach((build, index) => {
      const row = Math.floor(index / cols);
      const col = index % cols;
      const centerX = -totalX / 2 + maxSpanX / 2 + col * pitchX;
      const centerY = totalY / 2 - maxDepthY / 2 - row * pitchY;
      const localCenterX = (build.local.minX + build.local.maxX) / 2;
      const localCenterY = (build.local.minY + build.local.maxY) / 2;
      placements.push({
        origin: [centerX - localCenterX, centerY - localCenterY, stationTopZ],
        rotationZDeg: 0
      });
    });
    const gantryHeight = 760;
    builds.forEach((build, index) => {
      const fp = footprintFor(build, placements[index] as Placement);
      const span = fp.half[0] * 2 + 2 * D.frameMargin;
      const uprightX = span / 2;
      const beamSpan = span + D.uprightSection;
      for (const side of [-1, 1] as const) {
        layoutPart({
          id: `gantry-head-${index + 1}-upright-${side < 0 ? 'l' : 'r'}`,
          name: `龙门头${index + 1}立柱（${side < 0 ? '左' : '右'}）`,
          role: 'frame',
          shape: { type: 'box', size: [D.uprightSection, D.uprightSection, gantryHeight] },
          center: [fp.center[0] + side * uprightX, fp.center[1], stationTopZ + gantryHeight / 2],
          rotationZDeg: 0,
          color: COLORS.upright,
          material: 'AL6063-T5 型材',
          bomGroup: 'structure'
        });
      }
      layoutPart({
        id: `gantry-head-${index + 1}-beam`,
        name: `龙门头${index + 1}横梁 ${Math.round(beamSpan)}×${D.beamSection}`,
        role: 'frame',
        shape: { type: 'box', size: [beamSpan, D.beamSection, D.beamSection] },
        center: [fp.center[0], fp.center[1], stationTopZ + gantryHeight - D.beamSection / 2],
        rotationZDeg: 0,
        color: COLORS.upright,
        material: 'AL6063-T5 型材',
        bomGroup: 'structure'
      });
      layoutPart({
        id: `gantry-head-${index + 1}-carriage`,
        name: `龙门头${index + 1}三轴滑台`,
        role: 'transfer',
        shape: { type: 'box', size: [180, 120, 90] },
        center: [fp.center[0], fp.center[1], stationTopZ + gantryHeight - D.beamSection - 45],
        rotationZDeg: 0,
        color: COLORS.rotaryBase,
        material: 'AL6061',
        bomGroup: 'structure'
      });
    });
    assumptions.push(
      `龙门多工位布局：${builds.length} 个独立龙门头按 ${rows} 行 × ${cols} 列排布，每个龙门头只覆盖 1 个工位；` +
      `单头横梁约 ${Math.round(maxSpanX + 2 * D.frameMargin)} mm，避免大件跨工位搬运。`
    );
  } else {
    // single / linear / gantry：工位沿 X 排开。
    const frontMax = Math.max(...builds.map((build) => -build.local.minY));
    let x = 0;
    const xs: number[] = [];
    for (const build of builds) {
      const span = build.local.maxX - build.local.minX;
      xs.push(x - build.local.minX);
      x += span + D.stationGap;
    }
    const total = x - D.stationGap;
    for (const [index] of builds.entries()) {
      placements.push({ origin: [(xs[index] ?? 0) - total / 2, 0, stationTopZ], rotationZDeg: 0 });
    }
    if (layout === 'linear') {
      const conveyorY = -frontMax - D.conveyorClearance - D.conveyorWidth / 2;
      const length = total + 2 * D.conveyorOverhang;
      layoutPart({
        id: 'conveyor-frame',
        name: `输送线机架 ${Math.round(length)}×${D.conveyorWidth}`,
        role: 'transfer',
        shape: { type: 'box', size: [length, D.conveyorWidth, D.conveyorHeight] },
        center: [0, conveyorY, D.tableHeight + D.conveyorHeight / 2],
        rotationZDeg: 0,
        color: COLORS.conveyor,
        material: 'AL6063-T5 型材',
        bomGroup: 'structure'
      });
      layoutPart({
        id: 'conveyor-belt',
        name: `输送皮带 宽 ${D.conveyorBeltWidth}`,
        role: 'transfer',
        shape: { type: 'box', size: [length - 40, D.conveyorBeltWidth, 6] },
        center: [0, conveyorY, D.tableHeight + D.conveyorHeight + 3],
        rotationZDeg: 0,
        color: COLORS.belt,
        material: 'PVC',
        bomGroup: 'structure'
      });
      layoutPart({
        id: 'conveyor-motor',
        name: '输送线减速电机',
        role: 'transfer',
        shape: { type: 'cylinder', radius: 40, length: 120, axis: 'y' },
        center: [length / 2 - 60, conveyorY - D.conveyorWidth / 2 - 60, D.tableHeight + 45],
        rotationZDeg: 0,
        color: COLORS.rotaryBase,
        material: '电机',
        bomGroup: 'structure'
      });
      assumptions.push(`直线布局：${builds.length} 工位沿 X 排开、间距 ${D.stationGap} mm，操作侧输送线 ${Math.round(length)} mm；输送线驱动未接入点位。`);
    } else if (layout === 'gantry') {
      const gantryHeight = 760;
      const gantryZ = stationTopZ + gantryHeight / 2;
      for (const [label, sx] of [['left', -1], ['right', 1]] as const) {
        layoutPart({
          id: `gantry-upright-${label}`,
          name: `龙门立柱（${label === 'left' ? '左' : '右'}）`,
          role: 'frame',
          shape: { type: 'box', size: [D.uprightSection, D.uprightSection, gantryHeight] },
          center: [sx * (total / 2 + D.frameMargin), 0, gantryZ],
          rotationZDeg: 0,
          color: COLORS.upright,
          material: 'AL6063-T5 型材',
          bomGroup: 'structure'
        });
      }
      layoutPart({
        id: 'gantry-beam',
        name: `龙门横梁 ${Math.round(total + 2 * D.frameMargin)}×${D.beamSection}`,
        role: 'frame',
        shape: { type: 'box', size: [total + 2 * D.frameMargin, D.beamSection, D.beamSection] },
        center: [0, 0, stationTopZ + gantryHeight - D.beamSection / 2],
        rotationZDeg: 0,
        color: COLORS.upright,
        material: 'AL6063-T5 型材',
        bomGroup: 'structure'
      });
      layoutPart({
        id: 'gantry-carriage',
        name: '龙门双轴滑台',
        role: 'transfer',
        shape: { type: 'box', size: [180, 120, 90] },
        center: [0, 0, stationTopZ + gantryHeight - D.beamSection - 45],
        rotationZDeg: 0,
        color: COLORS.rotaryBase,
        material: 'AL6061',
        bomGroup: 'structure'
      });
      assumptions.push(`龙门布局：${builds.length} 工位沿 X 排开，上方 ${gantryHeight} mm 双轴龙门覆盖全部工位；龙门运动未接入点位。`);
    } else {
      assumptions.push('单工位布局：不生成输送线/转盘。');
    }
  }

  // 工位件落到世界坐标。
  const parts: GeomPart[] = [];
  const moving: GeomMovingAxis[] = [];
  const stations: GeomStation[] = [];
  builds.forEach((build, index) => {
    const placement = placements[index] as Placement;
    for (const part of build.parts) {
      const { local, ...rest } = part;
      parts.push({ ...rest, center: roundVec(toWorld(placement, local)), rotationZDeg: round(placement.rotationZDeg) });
    }
    for (const axis of build.axes) {
      const { axisLocal, pivotLocal, ...rest } = axis;
      moving.push({
        ...rest,
        axis: roundVec(directionToWorld(placement, axisLocal)),
        pivot: roundVec(toWorld(placement, pivotLocal))
      });
    }
    stations.push({
      id: build.stationId,
      name: build.station,
      index,
      origin: roundVec(placement.origin),
      rotationZDeg: round(placement.rotationZDeg),
      plateSize: [build.width, D.stationPlateDepth, D.stationPlateThickness],
      workPoint: roundVec(toWorld(placement, [0, 0, 0])),
      footprint: footprintFor(build, placement),
      actuatorIds: build.actuatorIds,
      sensorPoints: build.sensorPoints
    });
  });
  if (layout === 'hybrid' || layout === 'cell' || (layout === 'gantry' && gantryHeads > 2)) {
    const content = partsBounds([...parts, ...machineParts]);
    addSafetyFence(machineParts, usedIds, content);
    assumptions.push(
      `安全围栏：沿机体外轮廓加 ${Math.round(D.safetyFenceHeight)} mm 高立柱与上下横杆，围栏边距 ${D.safetyFenceMargin} mm。`
    );
  }
  parts.push(...machineParts);

  // 机架：按内容 XY 包络 + 边距生成台面、立腿与下横梁。
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const part of parts) {
    const box = partBounds(part);
    minX = Math.min(minX, box.min[0]);
    maxX = Math.max(maxX, box.max[0]);
    minY = Math.min(minY, box.min[1]);
    maxY = Math.max(maxY, box.max[1]);
  }
  const frameLength = Math.ceil((maxX - minX + 2 * D.frameMargin) / 10) * 10;
  const frameWidth = Math.ceil((maxY - minY + 2 * D.frameMargin) / 10) * 10;
  const shiftX = -(minX + maxX) / 2;
  const shiftY = -(minY + maxY) / 2;
  const shift = (part: { center: Vec3 }): void => {
    part.center = roundVec([part.center[0] + shiftX, part.center[1] + shiftY, part.center[2]]);
  };
  for (const part of parts) shift(part);
  for (const axis of moving) axis.pivot = roundVec([axis.pivot[0] + shiftX, axis.pivot[1] + shiftY, axis.pivot[2]]);
  for (const station of stations) {
    station.origin = roundVec([station.origin[0] + shiftX, station.origin[1] + shiftY, station.origin[2]]);
    station.workPoint = roundVec([station.workPoint[0] + shiftX, station.workPoint[1] + shiftY, station.workPoint[2]]);
    station.footprint.center = [round(station.footprint.center[0] + shiftX), round(station.footprint.center[1] + shiftY)];
  }

  const topT = D.topPlateThickness;
  const legH = D.tableHeight - topT;
  const frameParts: GeomPart[] = [
    {
      id: 'frame-top',
      name: `机架台面 ${frameLength}×${frameWidth}×${topT}`,
      role: 'frame',
      shape: { type: 'box', size: [frameLength, frameWidth, topT] },
      center: [0, 0, D.tableHeight - topT / 2],
      rotationZDeg: 0,
      color: COLORS.top,
      material: 'Q235 磨床板',
      bomGroup: 'structure'
    }
  ];
  const legInset = D.legSection / 2 + 10;
  const bays = Math.max(1, Math.ceil((frameLength - 2 * legInset) / D.legSpanMax));
  const legXs = Array.from({ length: bays + 1 }, (_unused, i) => -frameLength / 2 + legInset + ((frameLength - 2 * legInset) * i) / bays);
  let legNo = 0;
  for (const y of [-frameWidth / 2 + legInset, frameWidth / 2 - legInset]) {
    for (const lx of legXs) {
      legNo += 1;
      const id = `frame-leg-${legNo}`;
      usedIds.add(id);
      frameParts.push({
        id,
        name: `机架立腿 ${legNo}（${D.legSection}×${D.legSection}×${legH}）`,
        role: 'frame',
        shape: { type: 'box', size: [D.legSection, D.legSection, legH] },
        center: roundVec([lx, y, legH / 2]),
        rotationZDeg: 0,
        color: COLORS.frame,
        material: 'Q235 方管',
        bomGroup: 'structure'
      });
    }
  }
  const stringerLength = frameLength - 2 * legInset - D.legSection;
  for (const [label, y] of [['front', -frameWidth / 2 + legInset], ['back', frameWidth / 2 - legInset]] as const) {
    const id = `frame-stringer-${label}`;
    usedIds.add(id);
    frameParts.push({
      id,
      name: `机架下横梁（${label === 'front' ? '前' : '后'}）`,
      role: 'frame',
      shape: { type: 'box', size: [stringerLength, D.stringerSection, D.stringerSection] },
      center: roundVec([0, y, D.stringerHeight]),
      rotationZDeg: 0,
      color: COLORS.frame,
      material: 'Q235 方管',
      bomGroup: 'structure'
    });
  }
  const crossLength = frameWidth - 2 * legInset - D.legSection;
  for (const [label, x] of [['left', -frameLength / 2 + legInset], ['right', frameLength / 2 - legInset]] as const) {
    const id = `frame-cross-${label}`;
    usedIds.add(id);
    frameParts.push({
      id,
      name: `机架下横梁（${label === 'left' ? '左' : '右'}）`,
      role: 'frame',
      shape: { type: 'box', size: [D.stringerSection, crossLength, D.stringerSection] },
      center: roundVec([x, 0, D.stringerHeight]),
      rotationZDeg: 0,
      color: COLORS.frame,
      material: 'Q235 方管',
      bomGroup: 'structure'
    });
  }
  // 结构连接由生成器直接产出：立柱↔台面、立柱↔下横梁、横梁交汇。
  // 干涉初筛只放行这里声明过的对，新增构件类型必须在这里登记，否则会被报成「需人工确认」（有意为之）。
  const frameJoints: GeomJoint[] = [];
  const addJoint = (a: string, b: string, reason: string, contactOnly = false): void => {
    if (a === b) return;
    frameJoints.push({ a, b, reason, ...(contactOnly ? { contactOnly: true } : {}) });
  };
  const legIds = frameParts.filter((part) => part.id.startsWith('frame-leg-')).map((part) => part.id);
  const stringerIds = frameParts.filter((part) => part.id.startsWith('frame-stringer-')).map((part) => part.id);
  const crossIds = frameParts.filter((part) => part.id.startsWith('frame-cross-')).map((part) => part.id);
  for (const leg of legIds) {
    addJoint(leg, 'frame-top', '立柱接台面');
    for (const stringer of stringerIds) addJoint(leg, stringer, '立柱插横梁');
    for (const cross of crossIds) addJoint(leg, cross, '立柱插下横梁');
  }
  for (const stringer of stringerIds) {
    for (const cross of crossIds) addJoint(stringer, cross, '下横梁交汇');
    addJoint(stringer, 'frame-top', '横梁接台面');
  }

  const allParts = [...frameParts, ...parts].map((part) => ({ ...part, estimated: true as const }));

  const boundsMin: Vec3 = [Infinity, Infinity, Infinity];
  const boundsMax: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const part of allParts) {
    const box = partBounds(part);
    for (let axis = 0; axis < 3; axis += 1) {
      boundsMin[axis] = Math.min(boundsMin[axis] as number, box.min[axis] as number);
      boundsMax[axis] = Math.max(boundsMax[axis] as number, box.max[axis] as number);
    }
  }

  // 叠装关系：声明成「只许贴合」。它们本来就面贴面，允许贴合但**不允许互穿**——
  // 否则一张白名单会把「工位底板被推穿台面」也当成已声明连接放过去（实测会让 40 mm 排布假装收敛）。
  for (const part of parts) {
    if (/^st\d+-plate$/.test(part.id)) addJoint(part.id, 'frame-top', '工位底板坐台面', true);
  }
  const stationOf = (id: string): string | null => {
    const match = /^(?:st(\d+)-|sensor-st(\d+)-)/.exec(id);
    return match ? (match[1] ?? match[2] ?? null) : null;
  };
  for (const lower of parts) {
    for (const upper of parts) {
      if (lower.id === upper.id) continue;
      if (stationOf(lower.id) !== stationOf(upper.id)) continue;
      if (/^st\d+-plate$/.test(lower.id) && /^st\d+-rotary-\d+-base$/.test(upper.id)) addJoint(lower.id, upper.id, '底板上装转台底座', true);
      if (/^st\d+-rotary-\d+-base$/.test(lower.id) && /^st\d+-rotary-\d+-table$/.test(upper.id)) addJoint(lower.id, upper.id, '转台底座上装转台面', true);
      if (/^st\d+-rotary-\d+-table$/.test(lower.id) && /^st\d+-rotary-\d+-fixture$/.test(upper.id)) addJoint(lower.id, upper.id, '转台面上装夹具', true);
      if (/^st\d+-plate$/.test(lower.id) && /^sensor-st\d+-.*-bracket$/.test(upper.id)) addJoint(lower.id, upper.id, '底板上装传感器支架', true);
    }
  }
  if (parts.some((part) => part.id === 'conveyor-frame')) addJoint('frame-top', 'conveyor-frame', '输送线框坐台面', true);
  // frame-top 不在 parts 里，跟它配对的要单独处理（之前写在循环里等于没生效）
  for (const part of parts) {
    if (/^sensor-st\d+-safe-/.test(part.id)) addJoint('frame-top', part.id, '台面上装安全光栅', true);
  }
  if (parts.some((part) => part.id === 'dial-indexer')) {
    addJoint('frame-top', 'dial-indexer', '台面上装分度器', true);
    if (parts.some((part) => part.id === 'dial-plate')) addJoint('dial-indexer', 'dial-plate', '分度器上装转盘', true);
    for (const part of parts) {
      if (/^dial-nest-\d+$/.test(part.id)) addJoint('dial-plate', part.id, '转盘上装定位座', true);
    }
  }

  // 六工位这类组合机还有几层：气爪本体→夹爪、横梁→气爪座、底板→气爪座
  for (const lower of parts) {
    for (const upper of parts) {
      if (lower.id === upper.id) continue;
      if (/^st\d+-gripper-\d+-body$/.test(lower.id) && /^st\d+-gripper-\d+-jaw-[lr]$/.test(upper.id)) addJoint(lower.id, upper.id, '气爪本体上装夹爪', true);
      if (/^st\d+-beam$/.test(lower.id) && /^st\d+-gripper-\d+-mount$/.test(upper.id)) addJoint(lower.id, upper.id, '横梁上装气爪座', true);
      if (/^st\d+-plate$/.test(lower.id) && /^st\d+-gripper-\d+-nest$/.test(upper.id)) addJoint(lower.id, upper.id, '底板上装定位座', true);
    }
  }

  const structureBom = buildStructureBom(allParts, bays + 1, frameLength, frameWidth, legH);
  if (layout === 'dial' && config.stations.length > 6) {
    warnings.push(`分度转盘 ${config.stations.length} 工位，整机直径较大，建议评估改为直线输送布局。`);
  }
  if (layout === 'dual' && config.stations.length > 6) {
    warnings.push(`双轨 ${config.stations.length} 工位超出标准 2×3 配置，几何按两轨均分，需复核节拍与换型。`);
  }

  const result: MachineGeometry = {
    schemaVersion: 1,
    kind: 'machine-geometry',
    machineId: config.id,
    name: config.name,
    units: 'mm',
    upAxis: 'z',
    // 本函数产出的都是工位生成器的代理体；输送类整机由 machine-geometry.ts 的唯一入口
    // 改走参数化整机，并把这里标成 conveyor-assembly。
    geometrySource: 'station-generator',
    geometryFidelity: 'conceptual-estimate',
    process,
    layout,
    envelope: roundVec([boundsMax[0] - boundsMin[0], boundsMax[1] - boundsMin[1], boundsMax[2] - boundsMin[2]]),
    bounds: { min: roundVec(boundsMin), max: roundVec(boundsMax) },
    tableHeight: D.tableHeight,
    stations,
    joints: frameJoints,
    parts: allParts,
    moving,
    structureBom,
    assumptions,
    warnings
  };
  if (cacheKey) {
    geometryCache.set(cacheKey, result);
    while (geometryCache.size > GEOMETRY_CACHE_LIMIT) {
      const oldest = geometryCache.keys().next().value;
      if (oldest === undefined) break;
      geometryCache.delete(oldest);
      geometryCacheEvictions += 1;
    }
  }
  return result;
}

function buildStructureBom(
  parts: readonly GeomPart[],
  legsPerSide: number,
  frameLength: number,
  frameWidth: number,
  legHeight: number
): MachineGeometry['structureBom'] {
  const rows: MachineGeometry['structureBom'] = [];
  rows.push({ name: '机架台面', spec: `${frameLength}×${frameWidth}×${D.topPlateThickness} mm`, qty: 1, material: 'Q235 磨床板' });
  rows.push({ name: '机架立腿', spec: `${D.legSection}×${D.legSection}×${legHeight} mm`, qty: legsPerSide * 2, material: 'Q235 方管' });
  rows.push({ name: '机架下横梁', spec: `${D.stringerSection}×${D.stringerSection} mm`, qty: 4, material: 'Q235 方管' });
  const plates = parts.filter((part) => part.role === 'plate');
  const plateSpecs = new Map<string, number>();
  for (const plate of plates) {
    if (plate.shape.type !== 'box') continue;
    const [x, y, z] = plate.shape.size;
    const spec = `${x}×${y}×${z} mm`;
    plateSpecs.set(spec, (plateSpecs.get(spec) ?? 0) + 1);
  }
  for (const [spec, qty] of plateSpecs) rows.push({ name: '工位底板', spec, qty, material: 'AL6061' });
  const uprights = parts.filter((part) => /-upright-[lr]$/.test(part.id)).length;
  if (uprights > 0) rows.push({ name: '门架立柱', spec: `${D.uprightSection}×${D.uprightSection} 型材`, qty: uprights, material: 'AL6063-T5' });
  const beams = parts.filter(
    (part) => /^st\d+-beam$/.test(part.id) || /^gantry-(?:head-\d+-)?beam$/.test(part.id)
  ).length;
  if (beams > 0) rows.push({ name: '门架横梁', spec: `${D.beamSection}×${D.beamSection} 型材`, qty: beams, material: 'AL6063-T5' });
  const fixtures = parts.filter((part) => part.role === 'fixture').length;
  if (fixtures > 0) rows.push({ name: '治具（占位）', spec: '按产品定制', qty: fixtures, material: 'POM' });
  const conveyors = parts.filter((part) => /(?:^|-)(?:hybrid-)?conveyor-frame$/.test(part.id)
    || /^conveyor-frame-l\d+$/.test(part.id)).length;
  if (conveyors > 0) rows.push({ name: '皮带输送线', spec: `宽 ${D.conveyorBeltWidth} mm`, qty: conveyors, material: '型材 + PVC' });
  if (parts.some((part) => part.id === 'dial-plate')) rows.push({ name: '分度转盘 + 凸轮分度器', spec: '分度数 = 工位数', qty: 1, material: 'AL6061 / 铸铁' });
  const fencePosts = parts.filter((part) => /^safety-fence-post-\d+$/.test(part.id)).length;
  if (fencePosts > 0) {
    rows.push({ name: '安全围栏', spec: `${D.safetyFenceHeight} mm 高，${D.safetyPostSection} 方立柱`, qty: fencePosts, material: 'AL6063-T5 + 钣金网片' });
  }
  return rows;
}

/** 按 BOM 分组统计执行机构/传感器数量（每个执行机构/传感器只计 1 次），用于与 bomDraft 对账。 */
export function geometryComponentCounts(geometry: MachineGeometry): Record<GeomBomGroup, number> {
  const counts: Record<GeomBomGroup, number> = {
    'actuator:cylinder': 0,
    'actuator:gripper': 0,
    'actuator:rotary': 0,
    'sensor:proximity': 0,
    'sensor:photoelectric': 0,
    'sensor:pressure': 0,
    'sensor:safety': 0,
    structure: 0
  };
  const seen = new Set<string>();
  for (const part of geometry.parts) {
    // 工件不是设备零件：它只进干涉模型，不进「执行机构/传感器/结构件」计数。
    if (part.role === 'workpiece') continue;
    if (part.bomGroup === 'structure') {
      counts.structure += 1;
      continue;
    }
    const owner = part.actuatorId ?? part.sensorPoint ?? part.id;
    const key = `${part.bomGroup}|${owner}`;
    if (seen.has(key)) continue;
    seen.add(key);
    counts[part.bomGroup] += 1;
  }
  return counts;
}

/** 给工具结果/摘要用的紧凑描述。 */
export function summarizeGeometry(geometry: MachineGeometry): {
  layout: GeomLayout;
  parts: number;
  movingAxes: number;
  envelopeMm: Vec3;
  stations: number;
  structureBomRows: number;
} {
  return {
    layout: geometry.layout,
    parts: geometry.parts.length,
    movingAxes: geometry.moving.length,
    envelopeMm: geometry.envelope,
    stations: geometry.stations.length,
    structureBomRows: geometry.structureBom.length
  };
}
