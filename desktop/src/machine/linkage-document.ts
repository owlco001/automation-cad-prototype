// 「任何机型都能联动」的唯一生成入口。
//
// 为什么单独一层：联动的数据本来就有三份来源（几何运动轴、PLC 点位表、工件刚体），
// 但历史上只有 design_machine 的 brief 路径能取到时间线 —— 缓存塔/输送线这类
// `config` 派生机型在界面上没有播放入口。这里把「config + geometry → 时间线 + 帧 +
// 点位状态 + 警告」收敛成一个纯函数，CLI、主进程与渲染层都只认它。
//
// 边界（不要在这里放宽）：
// - 本模块只做纯计算，不读文件、不起进程、不碰 DOM。
// - 帧的位姿来自 `poseAt`，插值由播放侧负责；这里不发明运动学。
// - 点位只在 `buildMachineIoMap` 里有行才算「已接入 PLC」。没有行的点位照样播出动作，
//   但会进 `io.missing` 并给出警告 —— 这正是「3D 动了但 PLC 没这个点」的显式表达。

import { buildLinkage, poseAt, type Linkage, type LinkageStep } from './linkage.ts';
import { checkMotionEnvelope } from './motion-envelope.ts';
import { buildMachineIoMap } from './io-map.ts';
import { describeLinkageErrors, validateLinkageGeometry } from './linkage-contract.ts';
import type { MachineConfig } from './validate.ts';
import type { MachineGeometry } from './geometry.ts';

export interface LinkagePointState {
  /** 联动里实际用到的点位名。 */
  point: string;
  /** 是否出现在 PLC 点位表（config → buildMachineIoMap）。 */
  bound: boolean;
  direction: '输入' | '输出' | '未知';
  address: string;
  owner: string;
  /** 用到该点位的步号，便于面板按步高亮。 */
  steps: number[];
}

export interface LinkageFrame {
  tMs: number;
  activeStepNos: number[];
  offsets: Record<string, [number, number, number]>;
  rotZDeg: Record<string, number>;
  activeIO: string[];
  activeSteps: string[];
}

export interface LinkageStepRow extends LinkageStep {
  /** 人工可读的说明（几何给了 labels 才有；缓存塔的「到第 16 层」在这里，不在点位里）。 */
  label?: string;
}

export interface LinkageMotionSummary {
  suspects: number;
  intraStation: number;
  /** 出现最多的碰撞对（归一化件号），面板用一句话说明是什么撞什么。 */
  topPairs: string[];
  maxDepthMm: number;
}

export interface LinkageDocument {
  schemaVersion: 1;
  kind: 'machine-linkage';
  geometryRevision: string;
  geometrySource: string;
  partCount: number;
  cycleMs: number;
  cycleMsSource: 'caller' | 'computed-from-axis-durations';
  axisCount: number;
  stepCount: number;
  steps: LinkageStepRow[];
  frames: LinkageFrame[];
  io: {
    used: string[];
    bound: string[];
    missing: string[];
    matched: number;
    points: LinkagePointState[];
  };
  motion?: unknown;
  /** 运动包络的可读摘要（面板/警告用）；`motion` 仍是原始回执，保持既有消费者兼容。 */
  motionSummary?: LinkageMotionSummary;
  /** 面板/CLI 直接展示的警告；顺序稳定，便于测试。 */
  warnings: string[];
}

export interface LinkageDocumentOptions {
  /** 预生成帧数；默认 120，夹到 [2, 600]（与 CLI 口径一致）。 */
  frameCount?: number;
  /** 是否跑运动包络（缓存塔这种长行程机型会比较慢）。 */
  motionCheck?: boolean;
  /** 显式循环时长；缺省由轴时长推导。 */
  cycleMs?: number;
}

const DEFAULT_FRAME_COUNT = 120;
const MAX_FRAME_COUNT = 600;

function frameCountOf(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_FRAME_COUNT;
  return Math.max(2, Math.min(MAX_FRAME_COUNT, Math.round(value)));
}

/** 点位的展示方向：PLC 表里有就按表，没有就标「未知」，不猜。 */
function pointDirection(row: { direction?: string } | undefined): LinkagePointState['direction'] {
  const value = row?.direction;
  return value === '输入' || value === '输出' ? value : '未知';
}

function normalizePair(a: string, b: string): string {
  return [a, b].sort().join('×').replace(/-(\d+)-/g, '-N-');
}

/**
 * 把「机型 config + 该机型的几何」变成可播放的联动文档。
 *
 * 调用方必须给**同一份** config/geometry：几何是 config 派生的结果（缓存塔/输送线走
 * 各自建造器，工位机型走生成器），两者错配会得到「轴对不上零件」的假联动。
 */
export function buildLinkageDocument(
  input: { config: MachineConfig; geometry: MachineGeometry },
  options: LinkageDocumentOptions = {}
): LinkageDocument {
  const { config, geometry } = input;
  // 先过几何合同：新机型族若轴/零件/点位不自洽，这里直接抛错（fail-loud），
  // 不许产出一份「看起来能播、实际动不了」的联动文档。
  const validation = validateLinkageGeometry({ geometry, config });
  if (!validation.ok) {
    throw new Error(`联动几何不自洽（${geometry ? 'geometry' : 'unknown'}）：${describeLinkageErrors(validation)}`);
  }
  const linkage: Linkage = buildLinkage(
    geometry,
    options.cycleMs !== undefined && Number.isFinite(options.cycleMs) && options.cycleMs > 0
      ? { cycleMs: options.cycleMs }
      : {}
  );

  const ioRows = buildMachineIoMap(config).rows;
  const byPoint = new Map(ioRows.map((row) => [row.point, row]));

  const steps: LinkageStepRow[] = linkage.steps.map((step) => {
    const axis = linkage.axes.find((candidate) => candidate.actuatorId === step.actuatorId);
    // labels 只用于说明列；点位列永远是 IO 点号（缓存塔曾把中文写进 points，已纠正）。
    const labels = axis?.labels;
    const label = step.direction === 'extend' ? labels?.extend
      : step.direction === 'retract' ? labels?.retract
        : undefined;
    return label ? { ...step, label } : { ...step };
  });

  const used = [...new Set(linkage.steps.flatMap((step) => step.io))];
  // 轴自己的点位（`axis.point`，如缓存塔的 DI-TOWER-LIFT-LEVEL）也要进点位面板：
  // 它不被某一步点亮，但它是这条轴的身份点位；漏掉它，面板就只剩两个驱动输出。
  const axisPoints = linkage.axes
    .map((axis) => axis.point)
    .filter((point): point is string => typeof point === 'string' && point !== '');
  const declared = [...new Set([...used, ...axisPoints])];
  const bound = declared.filter((point) => byPoint.has(point));
  const missing = declared.filter((point) => !byPoint.has(point));
  const points: LinkagePointState[] = declared.map((point) => {
    const row = byPoint.get(point);
    return {
      point,
      bound: row !== undefined,
      direction: pointDirection(row),
      address: row?.address ?? '',
      owner: row?.owner ?? '',
      steps: linkage.steps.filter((step) => step.io.includes(point)).map((step) => step.stepNo)
    };
  });

  const frameCount = frameCountOf(options.frameCount);
  const frames: LinkageFrame[] = [];
  for (let index = 0; index < frameCount; index += 1) {
    const tMs = Math.round((linkage.cycleMs * index) / frameCount);
    const pose = poseAt(linkage, tMs);
    frames.push({
      tMs,
      activeStepNos: linkage.steps
        .filter((step) => tMs >= step.startMs && tMs < step.endMs)
        .map((step) => step.stepNo),
      offsets: pose.offsets,
      rotZDeg: pose.rotZDeg,
      activeIO: pose.activeIO,
      activeSteps: pose.activeSteps
    });
  }

  const warnings: string[] = validation.warnings.map((issue) => issue.message);
  const axesWithoutPoint = linkage.axes.filter((axis) => !axis.point && !axis.points?.point
    && !axis.points?.extend && !axis.points?.retract && !axis.points?.grip);
  if (axesWithoutPoint.length > 0) {
    warnings.push(`${axesWithoutPoint.length} 个运动轴没有点位（${axesWithoutPoint.map((axis) => axis.actuatorId).slice(0, 3).join('、')}），联动播放不会驱动它们`);
  }
  if (missing.length > 0) {
    warnings.push(`${missing.length} 个联动点位不在 PLC 点位表（${missing.slice(0, 3).join('、')}${missing.length > 3 ? ' 等' : ''}）：3D 会动，但程序里没有这些点`);
  }
  // 工件不随轴移动：缓存塔的板是典型（台面走、板不动）。这是产品行为不是渲染缺陷，
  // 必须显式说出来，否则用户会当成「联动没生效」。
  const movingIds = new Set(linkage.axes.flatMap((axis) => axis.partIds));
  const stationaryWorkpieces = (geometry.parts ?? [])
    .filter((part) => part.role === 'workpiece' && !movingIds.has(part.id));
  if (stationaryWorkpieces.length > 0) {
    warnings.push(`${stationaryWorkpieces.length} 件工件不随运动轴移动（${stationaryWorkpieces.map((part) => part.id).slice(0, 3).join('、')}），播放时停在原位`);
  }

  const document: LinkageDocument = {
    schemaVersion: 1,
    kind: 'machine-linkage',
    geometryRevision: String((geometry as { revision?: unknown }).revision ?? ''),
    geometrySource: String((geometry as { geometrySource?: unknown }).geometrySource ?? ''),
    partCount: Array.isArray(geometry.parts) ? geometry.parts.length : 0,
    cycleMs: linkage.cycleMs,
    cycleMsSource: options.cycleMs !== undefined ? 'caller' : 'computed-from-axis-durations',
    axisCount: linkage.axes.length,
    stepCount: linkage.steps.length,
    steps,
    frames,
    io: { used, bound, missing, matched: bound.length, points },
    warnings
  };

  if (options.motionCheck === true) {
    const motion = checkMotionEnvelope(geometry, linkage);
    const suspects = motion.suspects ?? [];
    const pairCounts = new Map<string, number>();
    for (const suspect of suspects) {
      const key = normalizePair(String(suspect.a ?? ''), String(suspect.b ?? ''));
      pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
    }
    const topPairs = [...pairCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 3)
      .map(([pair, count]) => `${pair}（${count}）`);
    document.motion = motion;
    document.motionSummary = {
      suspects: suspects.length,
      intraStation: Number(motion.intraStation ?? 0),
      topPairs,
      maxDepthMm: Number(motion.maxDepthMm ?? 0)
    };
    if (suspects.length > 0) {
      warnings.push(`运动包络 ${suspects.length} 处疑似碰撞（${topPairs.join('、')}）：这是机构缺口不是渲染问题，演示仅供示意`);
    }
  }

  return document;
}
