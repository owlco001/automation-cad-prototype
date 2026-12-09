#!/usr/bin/env node
// 任意机型设计的「联动可用性」验收：给一份设计 JSON，判它能不能进 3D 联动 + 点位显示。
//
// 为什么要有它：新机型族上线时，最容易漏的不是联动代码（那层已通用），而是几何合同
// （轴缺 partId、点位写成中文、轴 id 重复……）。这个脚本把合同检查变成一条可跑的命令，
// 让「新机型能不能播」有机器答案，而不是等现场点播放。
//
// 用法（desktop/ 目录）：
//   node scripts/verify-linkage-design.mjs --design ../docs/desktop/eval/tower-16-design.json
//   node scripts/verify-linkage-design.mjs --design a.json --design b.json --strict --motion
//
// 判定：
//   - 几何合同 error → FAIL（exit 1）
//   - 没有运动轴 → 允许（静态机型），但打印 note
//   - `--strict`：点位必须全部进 PLC 点位表（missing=0），否则 FAIL
//   - `--motion`：顺带跑运动包络，只报告命中数，不作为失败条件（机构缺口 ≠ 联动不可用）
//
// 输出带前缀的行，便于 CI grep：
//   LINKAGE_DESIGN_OK / LINKAGE_DESIGN_ISSUE / LINKAGE_DESIGN_SUMMARY

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { resolveMachineGeometry } from '../src/machine/machine-geometry.ts';
import { buildLinkageDocument } from '../src/machine/linkage-document.ts';
import { describeLinkageErrors, validateLinkageGeometry } from '../src/machine/linkage-contract.ts';
import { buildLinkage } from '../src/machine/linkage.ts';
import { convertLinkagePerStation } from '../src/plcgen/per-station.ts';
import { planPlcGaps, repairPlcConfig } from '../src/plcgen/machine-gaps.ts';
import { generateProject } from '../src/plcgen/generate.ts';

const args = process.argv.slice(2);
const designPaths = [];
const issues = [];
let strict = false;
let motion = false;
let plc = false;
let frames = 60;

for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === '--design') {
    const value = args[index + 1];
    if (!value) issues.push('--design 需要一个文件路径');
    else designPaths.push(resolve(value));
    index += 1;
  } else if (arg === '--frames') {
    const value = Number(args[index + 1]);
    if (!Number.isSafeInteger(value) || value < 2) issues.push('--frames 需要 ≥2 的整数');
    else frames = value;
    index += 1;
  } else if (arg === '--strict') {
    strict = true;
  } else if (arg === '--motion') {
    motion = true;
  } else if (arg === '--plc') {
    plc = true;
  } else {
    issues.push(`未知参数：${arg}`);
  }
}

if (issues.length > 0 || designPaths.length === 0) {
  for (const issue of issues) console.error(`LINKAGE_DESIGN_USAGE_FAIL ${issue}`);
  console.error('用法：node scripts/verify-linkage-design.mjs --design <design.json> [--design ...] [--frames N] [--strict] [--motion] [--plc]');
  process.exit(2);
}

function readDesign(path) {
  if (!existsSync(path)) return { error: `文件不存在：${path}` };
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    return { error: `不是合法 JSON：${error instanceof Error ? error.message : String(error)}` };
  }
  const config = raw && typeof raw === 'object' && raw.config ? raw.config : raw;
  if (!config || typeof config !== 'object' || !Array.isArray(config.stations)) {
    return { error: '设计文件里没有可用的 config（需要 { config } 或裸 config）' };
  }
  return { config, name: String(raw.name ?? config.name ?? '') };
}

let failed = 0;
for (const path of designPaths) {
  const loaded = readDesign(path);
  if (loaded.error) {
    console.error(`LINKAGE_DESIGN_ISSUE file=${path} code=DESIGN_UNREADABLE message=${loaded.error}`);
    failed += 1;
    continue;
  }
  const config = loaded.config;
  let geometry;
  try {
    geometry = resolveMachineGeometry(config).geometry;
  } catch (error) {
    console.error(`LINKAGE_DESIGN_ISSUE file=${path} code=GEOMETRY_FAILED message=${error instanceof Error ? error.message : String(error)}`);
    failed += 1;
    continue;
  }

  const validation = validateLinkageGeometry({ geometry, config });
  if (!validation.ok) {
    console.error(`LINKAGE_DESIGN_ISSUE file=${path} code=LINKAGE_CONTRACT message=${describeLinkageErrors(validation)}`);
    failed += 1;
    continue;
  }
  for (const issue of validation.warnings) {
    console.log(`LINKAGE_DESIGN_NOTE file=${path} code=${issue.code} message=${issue.message}`);
  }

  let document;
  try {
    document = buildLinkageDocument(
      { config, geometry },
      { frameCount: frames, ...(motion ? { motionCheck: true } : {}) }
    );
  } catch (error) {
    console.error(`LINKAGE_DESIGN_ISSUE file=${path} code=DOCUMENT_FAILED message=${error instanceof Error ? error.message : String(error)}`);
    failed += 1;
    continue;
  }

  const notes = [];
  if (document.axisCount === 0) notes.push('无运动轴（静态机型）');
  if (document.stepCount === 0) notes.push('无步序（只能静态展示）');
  if (document.frames.length < 2) notes.push(`帧数不足：${document.frames.length}`);
  if (document.cycleMs <= 0) notes.push(`循环时长非法：${document.cycleMs}`);
  if (strict && document.io.missing.length > 0) {
    notes.push(`点位未接入 PLC：${document.io.missing.slice(0, 3).join('、')}${document.io.missing.length > 3 ? ' 等' : ''}`);
  }
  const hardNotes = notes.filter((note) => !note.startsWith('无运动轴') && !note.startsWith('无步序'));
  if (hardNotes.length > 0) {
    console.error(`LINKAGE_DESIGN_ISSUE file=${path} code=LINKAGE_INCOMPLETE message=${hardNotes.join('；')}`);
    failed += 1;
    continue;
  }

  // `--plc`：顺带跑一次 PLC 体检（缺口补齐 → 逐工位转换 → 对账）。
  // 有运动轴却生成不出程序，是点位/等待缺口，不是联动问题；`--strict` 时按失败处理。
  let plcText = '';
  if (plc) {
    try {
      const plan = planPlcGaps(config);
      const repair = repairPlcConfig(config, plan);
      // 程序口径优先：config 有显式 sequence 时（缓存塔的进板/上行/出板/下行）以生成的程序为准；
      // 没有时回落到联动推导（逐工位转换），两条路径都要求 generated。
      // 只有 config 显式给了 sequence 才以程序为准（缓存塔的工艺链）；
      // 否则程序的「自动序列」和联动时间线不是同一口径，仍按联动逐工位转换报告。
      const hasExplicitSequence = Array.isArray(config.sequence) && config.sequence.length > 0;
      const program = hasExplicitSequence ? generateProject({ config: repair.config }) : { ok: false, files: [], errors: [] };
      let converted = null;
      if (!program.ok) {
        converted = convertLinkagePerStation(buildLinkage(geometry), repair.config, { namePrefix: 'audit' });
      }
      const mapping = program.ok
        ? JSON.parse(program.files.find((file) => file.path === 'mapping.json').content)
        : null;
      const steps = mapping ? mapping.sequence.length : (converted?.sequenceSteps ?? 0);
      const files = mapping ? program.files.length : (converted?.files ?? 0);
      const waits = mapping
        ? mapping.sequence.reduce((sum, step) => sum + ((step.waits ?? []).length), 0)
        : (converted?.stationAudits ?? []).reduce((sum, entry) => sum + (entry.pointsWithWait ?? 0), 0);
      const generatedOk = Boolean(mapping) || Boolean(converted?.generated);
      plcText = ` plc=${generatedOk ? 'generated' : 'blocked'} plcSteps=${steps} plcFiles=${files} plcWaits=${waits}`;
      if (!generatedOk && strict) {
        const reason = (program.errors ?? converted?.generateErrors ?? []).map((error) => error.code).join(',') || 'PL_NOT_GENERATED';
        console.error(`LINKAGE_DESIGN_ISSUE file=${path} code=PLC_NOT_GENERATED message=${reason}`);
        failed += 1;
        continue;
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (strict) {
        console.error(`LINKAGE_DESIGN_ISSUE file=${path} code=PLC_FAILED message=${reason}`);
        failed += 1;
        continue;
      }
      plcText = ' plc=blocked';
    }
  }

  const motionText = document.motion
    ? ` motionHits=${(document.motion.suspects ?? []).length}`
    : '';
  console.log(
    `LINKAGE_DESIGN_OK file=${path} axes=${document.axisCount} steps=${document.stepCount} `
    + `points=${document.io.bound.length}/${document.io.points.length} frames=${document.frames.length} `
    + `cycleMs=${document.cycleMs}${motionText}${plcText}${notes.length > 0 ? ` note=${notes.join('|')}` : ''}`
  );
}

const total = designPaths.length;
console.log(`LINKAGE_DESIGN_SUMMARY designs=${total} failed=${failed} strict=${strict ? 1 : 0}`);
process.exitCode = failed > 0 ? 1 : 0;
