#!/usr/bin/env node
// 整机方案 CLI：给 Qt 客户端用（也方便脚本/CI）。
// 用法：node scripts/machine-design-cli.mjs --brief "六工位锁螺丝机，节拍 20 件/分钟" [--out case.json] [--quiet]
// 输出：stdout 只有 JSON（machine-case，schemaVersion=1）；日志走 stderr，方便客户端直接 JSON.parse。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { buildMachineCase } from '../src/machine/case.ts';
import { generateMachineGeometry } from '../src/machine/geometry.ts';
import { screenInterference, partBounds } from '../src/machine/interference.ts';
import { resolveConflicts, resolveClearance } from '../src/machine/resolve.ts';
import { resolveLayout, complianceStamp, maxFeasibleClearance } from '../src/machine/layout.ts';
import { minWidening } from '../src/machine/widen.ts';
import { recheckPairs } from '../src/machine/recheck.ts';
import { CATALOG, buildInsertPart } from '../src/machine/catalog.ts';
import { screenClearance } from '../src/machine/clearance.ts';
import { buildLinkage, poseAt, cycleMsFromThroughput } from '../src/machine/linkage.ts';
import { buildLinkageDocument } from '../src/machine/linkage-document.ts';
import { resolveMachineGeometry } from '../src/machine/machine-geometry.ts';
import { buildMachineIoMap } from '../src/machine/io-map.ts';
import { checkMotionEnvelope } from '../src/machine/motion-envelope.ts';
import { planPlcGaps, repairPlcConfig } from '../src/plcgen/machine-gaps.ts';
import { convertLinkagePerStation } from '../src/plcgen/per-station.ts';
import { generateProject } from '../src/plcgen/generate.ts';


/** 两个 AABB 的关系：三轴都真交叠=overlap；有一轴只贴面（≤0.5mm）=touching；其余=clear */
function relationOf(a, b) {
  const EPS = 0.5;
  let touching = false;
  for (let axis = 0; axis < 3; axis += 1) {
    const overlap = Math.min(a.max[axis], b.max[axis]) - Math.max(a.min[axis], b.min[axis]);
    if (overlap > EPS) continue;
    if (overlap >= -EPS) { touching = true; continue; }
    return 'clear';
  }
  return touching ? 'touching' : 'overlap';
}

const args = process.argv.slice(2);

// 构件库清单：Qt / 拖拽面板都从这里取，不要各自写死一份
if (args.includes('--catalog')) {
  process.stdout.write(JSON.stringify({ kind: 'machine-catalog', schemaVersion: 1, catalog: CATALOG }) + '\n');
  process.exit(0);
}

// 参数组合的硬错误要在最前面拦：放进「要几何才执行」的那段里，不带 --with-geometry 时会被静默忽略
if (args.includes('--ignore-pairs') && !args.includes('--layout-compliance')) {
  process.stderr.write('--ignore-pairs 只对 --layout-compliance 生效（没有 --layout-compliance 时不能默默吞掉）\n');
  process.exit(2);
}

// --clearance 的取值在解析参数时就校验：不带 --with-geometry 时也不能静默吞掉错误值
const clearanceIndex = args.indexOf('--clearance');
let clearanceThreshold = null;
if (clearanceIndex >= 0) {
  const raw = args[clearanceIndex + 1];
  const value = Number(raw);
  if (raw === undefined || !Number.isFinite(value) || value <= 0) {
    process.stderr.write('--clearance 需要一个正数（mm）\n');
    process.exit(2);
  }
  clearanceThreshold = value;
}
const flag = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && index + 1 < args.length ? args.at(index + 1) : fallback;
};

const briefIndex = args.indexOf('--brief');
const brief = briefIndex >= 0 && briefIndex + 1 < args.length ? args[briefIndex + 1] : '';
/**
 * `--design <file>`：按**已保存的机型设计**出图，而不是按一句话需求重新合成。
 *
 * 为什么需要它：缓存塔/输送线这类机型由 `config`（`bufferTower` / `conveyor`）派生，
 * `synth` 不产它们 —— 只有 brief 入参时这些机型永远拿不到联动时间线。
 * 入参接受两种形状：整份 `<id>.json`（含 `config`），或裸 `config`。
 */
const designIndex = args.indexOf('--design');
const designFile = designIndex >= 0 && designIndex + 1 < args.length ? resolve(args[designIndex + 1]) : null;
if (!designFile && !brief.trim()) {
  console.error('FT_MACHINE_CLI_USAGE --brief "一句话需求" | --design <design.json> [--out path]');
  process.exit(2);
}
const outIndex = args.indexOf('--out');
const outFile = outIndex >= 0 && outIndex + 1 < args.length ? resolve(args[outIndex + 1]) : null;

const desktopRoot = resolve(import.meta.dirname, '..');
const repoRoot = resolve(desktopRoot, '..');
const partsDir = join(repoRoot, 'packs', 'builtin');
const pricebookFile = join(partsDir, 'pricebook-cn', 'pricebook.json');

const withGeometry = args.includes('--with-geometry');
let caseData;
let design;
if (designFile) {
  // 设计文件路径：不做需求合成，纯粹按 config 出图。缺 config 时立刻报错，
  // 不能回落成「拿 brief 空跑」——那会得到一台不是用户保存的机器。
  let raw;
  try {
    raw = JSON.parse(readFileSync(designFile, 'utf8'));
  } catch (error) {
    process.stderr.write(`FT_MACHINE_CLI_DESIGN_FAIL 读不到设计文件 ${designFile}：${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }
  const config = raw && typeof raw === 'object' && raw.config ? raw.config : raw;
  if (!config || typeof config !== 'object' || !Array.isArray(config.stations)) {
    process.stderr.write(`FT_MACHINE_CLI_DESIGN_FAIL ${designFile} 里没有可用的 config（需要 { config } 或裸 config）\n`);
    process.exit(2);
  }
  design = { ...(raw && typeof raw === 'object' ? raw : {}), config };
  caseData = {
    schemaVersion: 1,
    kind: 'machine-case',
    source: 'design',
    brief: String(config.name ?? design.name ?? '当前机型'),
    design
  };
  // 设计文件里已经存了节拍（apply_machine_design 落的 design.cycle），联动循环要按它走：
  // 否则「当前机型」播放速度与方案卡片上写的产能不一致，用户会以为哪一份数字是错的。
  const designThroughput = Number(design?.cycle?.throughputPerMin ?? 0);
  if (Number.isFinite(designThroughput) && designThroughput > 0) {
    caseData.cycleAnalysis = { throughputPerMin: designThroughput };
  }
} else {
  const built = buildMachineCase({
    brief,
    partsDir,
    ...(existsSync(pricebookFile) ? { pricebookFile } : {}),
    pricingAssumptions: ['命令行未读取 userData/machine-pricing.json，使用工程默认系数与工时单价。']
  });
  caseData = built.caseData;
  design = built.design;
}

// --move <partId>:<dx>,<dy>,<dz>：试摆位用。可重复；只改中心点，不改尺寸/旋转。
const moves = [];
for (let i = 0; i < args.length; i += 1) {
  if (args[i] !== '--move') continue;
  const raw = args[i + 1] || '';
  const [id, delta] = raw.split(':');
  const parts = String(delta || '').split(',').map(Number);
  if (!id || parts.length !== 3 || parts.some((v) => !Number.isFinite(v))) {
    console.error(`FT_MACHINE_CLI_BAD_MOVE 需要 <partId>:<dx>,<dy>,<dz>，收到 ${raw}`);
    process.exit(2);
  }
  moves.push({ id, delta: parts });
}

if (withGeometry) {
  // 设计文件走「按 config 派生」的统一入口（缓存塔 / 输送线 / 工位机型各有建造器）；
  // brief 路径保持原有口径不变，避免影响既有评估与截图基线。
  caseData.geometry = designFile
    ? resolveMachineGeometry(design.config).geometry
    : generateMachineGeometry(design.config, {});
  // 点位表是「点位是否接入 PLC」的判据，设计文件路径必须自己补：brief 路径由
  // buildMachineCase 一并给出。
  if (designFile) caseData.ioMap = buildMachineIoMap(design.config);
  const insertIndex = args.indexOf('--insert-part');
  if (insertIndex >= 0) {
    const spec = args[insertIndex + 1] ?? '';
    const [type, coords] = spec.split('@');
    const [x, y, z] = (coords ?? '').split(',').map(Number);
    const sizeIndex = args.indexOf('--part-size');
    let size;
    if (sizeIndex >= 0) {
      const raw = args[sizeIndex + 1] ?? '';
      const parsed = raw.split('x').map(Number);
      if (parsed.length !== 3 || !parsed.every((value) => Number.isFinite(value))) {
        process.stderr.write('FT_MACHINE_CLI_INSERT_FAIL --part-size 需要 长x宽x高（mm），如 60x60x1200\n');
        process.exit(2);
      }
      size = parsed;
    }
    const partial = buildInsertPart({ type: type ?? '', at: [x, y, z], ...(size ? { size } : {}), existingIds: caseData.geometry.parts.map((part) => part.id) });
    if (!partial.ok) {
      process.stderr.write(`FT_MACHINE_CLI_INSERT_FAIL ${partial.reason}\n`);
      process.exit(2);
    }
    caseData.geometry.parts = [...caseData.geometry.parts, partial.part];
    caseData.geometry.inserted = { type: type, partId: partial.part.id, at: [x, y, z] };
  }
  // 干涉初筛（AABB）：只是「疑似」，不是布尔交集；结构件共位是正常装配
  if (moves.length > 0) {
    const byId = new Map(caseData.geometry.parts.map((part) => [part.id, part]));
    for (const move of moves) {
      const part = byId.get(move.id);
      if (!part) {
        console.error(`FT_MACHINE_CLI_UNKNOWN_PART ${move.id}`);
        process.exit(2);
      }
      part.center = [part.center[0] + move.delta[0], part.center[1] + move.delta[1], part.center[2] + move.delta[2]];
      part.movedBy = move.delta;
    }
    caseData.geometry.moves = moves;
  }
  if (args.includes('--resolve')) {
    // 批量解开未声明的重叠：逐轮挪一件再重算，收敛不了要如实写进 resolution
    const resolution = resolveConflicts(caseData.geometry);
    caseData.geometry.parts = resolution.parts;
    caseData.geometry.resolution = {
      before: resolution.before,
      after: resolution.after,
      moves: resolution.moves,
      iterations: resolution.iterations,
      converged: resolution.converged,
      ...(resolution.stopReason ? { stopReason: resolution.stopReason } : {})
    };
  }
  const ignoreIndex = args.indexOf('--ignore-pairs');
  const ignorePairs = ignoreIndex >= 0 && args[ignoreIndex + 1] && !args[ignoreIndex + 1].startsWith('--')
    ? args[ignoreIndex + 1].split(',').map((item) => item.trim()).filter(Boolean)
    : [];
  if (ignorePairs.length && args.indexOf('--layout-compliance') < 0) {
    process.stderr.write('--ignore-pairs 只对 --layout-compliance 生效\n');
    process.exit(2);
  }
  const wideningIndex = args.indexOf('--min-widening');
  if (wideningIndex >= 0) {
    const target = Number(args[wideningIndex + 1]);
    if (!Number.isFinite(target) || target <= 0) {
      process.stderr.write('--min-widening 需要一个正数（目标间距 mm）\n');
      process.exit(2);
    }
    caseData.geometry.widening = minWidening(caseData.geometry, { clearanceMm: target });
  }
  if (args.includes('--max-clearance')) {
    // 二分找「还能排开的最大间距」，口径与排布合规一致
    const feasible = maxFeasibleClearance(caseData.geometry, { minMm: 5, maxMm: 60 });
    caseData.geometry.maxClearance = feasible;
  }
  const clearanceResolveIndex = args.indexOf('--resolve-clearance');
  if (clearanceResolveIndex >= 0) {
    const threshold = Number(args[clearanceResolveIndex + 1]);
    if (!Number.isFinite(threshold) || threshold <= 0) {
      process.stderr.write('--resolve-clearance 需要一个正数（mm）\n');
      process.exit(2);
    }
    const resolved = resolveClearance(caseData.geometry, { thresholdMm: threshold });
    caseData.geometry.parts = resolved.parts;
    caseData.geometry.clearanceResolution = {
      thresholdMm: resolved.thresholdMm,
      before: resolved.before,
      after: resolved.after,
      moves: resolved.moves,
      iterations: resolved.iterations,
      converged: resolved.converged,
      ...(resolved.stopReason ? { stopReason: resolved.stopReason } : {})
    };
  }
  const layoutIndex = args.indexOf('--layout-compliance');
  if (layoutIndex >= 0) {
    const threshold = Number(args[layoutIndex + 1]);
    if (!Number.isFinite(threshold) || threshold <= 0) {
      process.stderr.write('--layout-compliance 需要一个正数（mm）\n');
      process.exit(2);
    }
    const layout = resolveLayout(caseData.geometry, { clearanceMm: threshold, ...(ignorePairs.length ? { ignorePairs } : {}) });
    caseData.geometry.parts = layout.parts;
    caseData.geometry.layoutCompliance = {
      clearanceMm: layout.clearanceMm,
      rounds: layout.rounds,
      moves: layout.moves,
      suspects: layout.suspects,
      clearance: layout.clearance,
      converged: layout.converged,
      ...(layout.stopReason ? { stopReason: layout.stopReason } : {}),
      // 被跳过的「复核确认误报」对：不写出来的话，数字会显得莫名比上次好
      ...(ignorePairs.length ? { ignoredPairs: ignorePairs.length, ignoredKeys: ignorePairs } : {}),
      ...(layout.advice ? { advice: layout.advice } : {}),
      // 还差多少对：converged:false 时界面要给得出“哪几对、往哪挪多少”，而不是只说没排开
      ...(layout.remainingPairs ? { remainingPairs: layout.remainingPairs } : {}),
      ...(layout.remainingClearances ? { remainingClearances: layout.remainingClearances } : {})
    };
    // 同时把结论写到文档顶层：打开方案时不用翻 geometry 也知道「按多少 mm 检查过、结论如何」
    caseData.compliance = {
      ...complianceStamp(layout),
      // 如果同一份方案也测过「最大可行间距」，把上限一起写进戳：
      // 打开方案时才能回答「这份是按 25 排的，机器上限也是 25」还是「按 20 排的，其实还能到 25」
      ...(caseData.geometry.maxClearance
        ? { maxFeasibleMm: caseData.geometry.maxClearance.feasibleMm }
        : {})
    };
  }
  const recheckIndex = args.indexOf('--boolean-recheck');
  if (recheckIndex >= 0) {
    const url = args[recheckIndex + 1];
    if (!url || url.startsWith('--')) {
      process.stderr.write('--boolean-recheck 需要 sidecar 地址（如 http://127.0.0.1:18151）\n');
      process.exit(2);
    }
    const screen = screenInterference(caseData.geometry);
    const suspects = screen.pairs.filter((pair) => pair.kind === 'suspect').map((pair) => ({ a: pair.a, b: pair.b }));
    // 复核失败也必须落盘：要能看出「没复核」和「复核过没问题」的区别
    caseData.geometry.booleanRecheck = { suspects: suspects.length, ...(await recheckPairs(caseData.geometry.parts, suspects, { buildUrl: url })) };
  }
  const geometryRevision = createHash('sha256').update(JSON.stringify({parts: caseData.geometry.parts, moving: caseData.geometry.moving})).digest('hex');
  caseData.geometry.revision = geometryRevision;
  let preparedLinkage;
  const finalLinkage = () => preparedLinkage ??= buildLinkage(caseData.geometry, cycleMsFromThroughput(Number(caseData.cycleAnalysis?.throughputPerMin ?? 0)) ? {cycleMs: cycleMsFromThroughput(Number(caseData.cycleAnalysis?.throughputPerMin ?? 0))} : {});
  let preparedMotion;
  const finalMotion = () => preparedMotion ??= checkMotionEnvelope(caseData.geometry, finalLinkage());
  // 3D 联动调试：把几何里的运动轴排成时间线，并把 IO 点位与 PLC IO 表对账。
  // 统一走 buildLinkageDocument：三类机型（工位/输送线/缓存塔）同一份生成逻辑，
  // 点位状态（是否已接入 PLC）也由它给，界面上不再各算一套。
  const linkageIndex = args.indexOf('--linkage');
  if (linkageIndex >= 0) {
    const throughput = Number(caseData.cycleAnalysis?.throughputPerMin ?? 0);
    const cycleMs = cycleMsFromThroughput(throughput) ?? undefined;
    const framesIndex = args.indexOf('--linkage-frames');
    const motionWanted = args.indexOf('--motion-check') >= 0;
    const doc = buildLinkageDocument(
      { config: design.config, geometry: caseData.geometry },
      {
        frameCount: framesIndex >= 0 ? Number(args[framesIndex + 1]) || 60 : 60,
        motionCheck: motionWanted,
        ...(cycleMs === undefined ? {} : { cycleMs })
      }
    );
    caseData.linkage = {
      geometryRevision,
      cycleMs: doc.cycleMs,
      cycleMsSource: cycleMs
        ? (designFile ? 'design.cycle.throughputPerMin' : 'cycleAnalysis.throughputPerMin')
        : 'computed-from-axis-durations',
      axisCount: doc.axisCount,
      stepCount: doc.stepCount,
      steps: doc.steps,
      frames: doc.frames,
      io: doc.io,
      warnings: doc.warnings,
      ...(doc.motion ? { motion: doc.motion } : {}),
      ...(doc.motionSummary ? { motionSummary: doc.motionSummary } : {})
    };
  }
  // PLC 深度体检：预检缺口 → 最小补齐 → 逐工位切片生成步序 → 生成工程 → 程序↔3D 逐站对账
  if (args.indexOf('--plc-audit') >= 0) {
    if (!caseData.design?.config) {
      process.stderr.write('--plc-audit 需要整机方案里的 design.config\n');
      process.exit(2);
    }
    const linkage = finalLinkage();
    const plan = planPlcGaps(caseData.design.config);
    const repair = repairPlcConfig(caseData.design.config, plan);
    // 并行只发生在工位之间，站内本就串行：按 stationId 切片后各站都能合法转换。
    // 聚合结果里如实标注 conversionScope='per-station' —— 不再宣称「整机时序等价」。
    const conversion = convertLinkagePerStation(linkage, repair.config, { namePrefix: 'audit' });
    const auditBlock = {
      geometryRevision,
      conversionSemantics: 'event-driven; timed parallel preview is not an equivalent PLC program',
      conversionScope: conversion.conversionScope,
      stations: conversion.stations,
      parallelStations: conversion.parallelStations,
      projects: conversion.projects,
      gapsFound: plan.errors.length,
      autoFixable: plan.autoFixable,
      fixes: plan.errors.map((gap) => ({ code: gap.code, message: gap.message, fix: gap.fix?.detail ?? null })),
      applied: repair.applied,
      remainingErrors: repair.remainingErrors,
      generated: conversion.generated,
      sequenceSteps: conversion.sequenceSteps,
      generateErrors: conversion.generateErrors,
      files: conversion.files,
      plcPoints: conversion.plcPoints,
      stationAudits: conversion.stationAudits,
      ...(conversion.audit ? { audit: conversion.audit } : {})
    };
    caseData.plcAudit = auditBlock;

    // 调试时序表：每个点位在循环里的 ON 区间，现场调试/示波器对点用
    const timingIndex = args.indexOf('--linkage-timing-csv');
    if (timingIndex >= 0) {
      const targetPath = args[timingIndex + 1];
      if (!targetPath) {
        process.stderr.write('--linkage-timing-csv 需要输出路径\n');
        process.exit(2);
      }
      // 点位→地址表：各站 mapping 的点位表相同，取并集；一站都没生成出来时退回预览工程
      let timingPoints = conversion.points;
      if (timingPoints.length === 0) {
        const preview = generateProject({ config: { ...repair.config, sequence: [] }, namePrefix: 'preview' });
        timingPoints = preview.ok
          ? (JSON.parse(preview.files.find((file) => file.path === 'mapping.json').content).points ?? [])
          : [];
      }
      const byPoint = new Map(timingPoints.map((point) => [point.point, point]));
      const header = ['步号', '执行机构', '点位', '地址', '变量', '开始ms', '结束ms', '时长ms'];
      const rows = [];
      for (const step of [...linkage.steps].sort((a, b) => a.startMs - b.startMs)) {
        for (const point of step.io) {
          const mapped = byPoint.get(point) ?? {};
          rows.push([
            `S${step.stepNo}`,
            step.actuatorId,
            point,
            mapped.address ?? '',
            mapped.variable ?? '',
            String(step.startMs),
            String(step.endMs),
            String(step.endMs - step.startMs)
          ]);
        }
      }
      const csv = '\uFEFF' + [header, ...rows].map((row) => row.join(',')).join('\r\n') + '\r\n';
      writeFileSync(targetPath, csv, 'utf8');
      caseData.linkageTiming = {
        semantics: 'preview-timeline; not PLC execution timing',
        plcGenerated: conversion.generated,
        path: targetPath,
        rows: rows.length,
        steps: linkage.steps.length,
        cycleMs: linkage.cycleMs,
        unmatched: rows.filter((row) => !row[3]).map((row) => row[2])
      };
    }
  }

  // 运动包络初筛：静态不撞 ≠ 运动中不撞
  if (args.indexOf('--motion-check') >= 0) {
    const throughput = Number(caseData.cycleAnalysis?.throughputPerMin ?? 0);
    const cycleMs = cycleMsFromThroughput(throughput) ?? undefined;
    const linkage = finalLinkage();
    const result = finalMotion();
    caseData.motionCheck = { geometryRevision, cycleMs: linkage.cycleMs, ...result };
  }

  const linkageAtIndex = args.indexOf('--linkage-at');
  if (linkageAtIndex >= 0) {
    const atMs = Number(args[linkageAtIndex + 1]);
    if (!Number.isFinite(atMs) || atMs < 0) {
      process.stderr.write('--linkage-at 需要非负毫秒数\n');
      process.exit(2);
    }
    const throughput = Number(caseData.cycleAnalysis?.throughputPerMin ?? 0);
    const cycleMs = cycleMsFromThroughput(throughput) ?? undefined;
    const linkage = finalLinkage();
    caseData.linkagePose = { atMs, ...poseAt(linkage, atMs) };
  }

  if (clearanceThreshold !== null) {
    caseData.geometry.clearance = screenClearance(caseData.geometry, { thresholdMm: clearanceThreshold });
  }
  caseData.geometry.interference = screenInterference(caseData.geometry);
  // 包围盒一并输出：Qt 拖动预览要在本地快速判「会不会撞」，不能每次问求解器
  caseData.geometry.bounds = caseData.geometry.parts.map((part) => ({
    id: part.id,
    ...partBounds(part)
  }));
  // 未声明贴面的处置清单：列出是哪两件、贴在哪一轴，并给出建议（供人确认后补 joints）
  if (args.includes('--touching-report')) {
    const boundsById = new Map(caseData.geometry.bounds.map((entry) => [entry.id, entry]));
    caseData.geometry.touchingReport = (caseData.geometry.interference.touchingPairs ?? [])
      .filter((pair) => !pair.declared)
      .map((pair) => {
        const a = boundsById.get(pair.a);
        const b = boundsById.get(pair.b);
        if (!a || !b) return { ...pair, axis: null, suggestion: '找不到包围盒' };
        let axis = 'z';
        let bestOverlap = Number.POSITIVE_INFINITY;
        for (const [index, name] of [[0, 'x'], [1, 'y'], [2, 'z']]) {
          const overlap = Math.min(a.max[index], b.max[index]) - Math.max(a.min[index], b.min[index]);
          if (Math.abs(overlap) < bestOverlap) { bestOverlap = Math.abs(overlap); axis = name; }
        }
        return {
          ...pair,
          axis,
          suggestion: axis === 'z'
            ? '上下贴合：若确实是承载/安装关系，补进 joints.ts'
            : '侧向贴合：确认是否装错位置（同类件应留间隙）'
        };
      });
    caseData.geometry.touchingReportCount = caseData.geometry.touchingReport.length;
  }

  // 移动视角：挪完之后这个件离谁最近（拖动与插入要有对等的可测结论）
  const moveSpecs = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] !== '--move') continue;
    const spec = args[i + 1] ?? '';
    const [partId] = spec.split(':');
    if (partId) moveSpecs.push(partId);
  }
  if (moveSpecs.length) {
    const movedId = moveSpecs[moveSpecs.length - 1];
    const moved = caseData.geometry.bounds.find((entry) => entry.id === movedId);
    if (moved) {
      let best = Number.POSITIVE_INFINITY;
      let bestId;
      for (const other of caseData.geometry.bounds) {
        if (other.id === movedId) continue;
        const gaps = [0, 1, 2].map((axis) => Math.max(0, other.min[axis] - moved.max[axis], moved.min[axis] - other.max[axis]));
        const gap = Math.hypot(gaps[0], gaps[1], gaps[2]);
        if (gap < best) { best = gap; bestId = other.id; }
      }
      const nearBound = caseData.geometry.bounds.find((entry) => entry.id === bestId);
      caseData.geometry.moveNearest = {
        partId: movedId,
        nearPart: bestId,
        nearGapMm: Number.isFinite(best) ? Math.round(best * 10) / 10 : null,
        relation: nearBound ? relationOf(moved, nearBound) : null
      };
    }
  }

  // 新件视角：离谁最近、差多少（CI 要守住这条，不能只在 Qt 日志里）
  if (caseData.geometry.inserted) {
    const selfId = caseData.geometry.inserted.partId;
    const self = caseData.geometry.bounds.find((entry) => entry.id === selfId);
    if (self) {
      let best = Number.POSITIVE_INFINITY;
      let bestId;
      for (const other of caseData.geometry.bounds) {
        if (other.id === selfId) continue;
        const gaps = [0, 1, 2].map((axis) => Math.max(0, other.min[axis] - self.max[axis], self.min[axis] - other.max[axis]));
        const gap = Math.hypot(gaps[0], gaps[1], gaps[2]);
        if (gap < best) { best = gap; bestId = other.id; }
      }
      caseData.geometry.inserted.nearPart = bestId;
      caseData.geometry.inserted.nearGapMm = Number.isFinite(best) ? Math.round(best * 10) / 10 : null;
      const bestBound = caseData.geometry.bounds.find((entry) => entry.id === bestId);
      caseData.geometry.inserted.relation = bestBound ? relationOf(self, bestBound) : null;
    }
  }
}

const json = `${JSON.stringify(caseData, null, 2)}\n`;
if (outFile) {
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, json, 'utf8');
  console.error(`FT_MACHINE_CLI_WROTE ${outFile}`);
}
process.stdout.write(json);
