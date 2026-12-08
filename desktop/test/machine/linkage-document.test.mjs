// 「任何机型都能联动」的合同测试。
//
// 三类机型各走一遍：工位机型（synth）、缓存塔（bufferTower 建造器）、以及点位未接入
// PLC 时的显式标注。这里锁的是**行为**：轴数/步数/帧数、点位绑定关系、警告文案，
// 不是源码形状。

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseMachineBrief } from '../../src/machine/spec.ts';
import { synthMachine } from '../../src/machine/synth.ts';
import { buildBufferTowerDesign } from '../../src/machine/model-builders.ts';
import { resolveMachineGeometry } from '../../src/machine/machine-geometry.ts';
import { buildLinkageDocument } from '../../src/machine/linkage-document.ts';

const TOWER = {
  kind: 'tower', towers: 1, slotsPerTower: 16, levels: 16, slotsPerLevel: 1, layerPitchMm: 180,
  panel: { lengthMm: 2278, widthMm: 1134, thicknessMm: 35, massKg: 32 },
  inbound: { lengthMm: 2400, widthMm: 1200, beltHeightMm: 900 },
  frame: { material: 'AL6063', sectionMm: 40 }
};

function cellDocument(options = {}) {
  const { config } = synthMachine(parseMachineBrief('设计一台三工位锁螺丝机，节拍 20 件/分钟'));
  const geometry = resolveMachineGeometry(config).geometry;
  return buildLinkageDocument({ config, geometry }, options);
}

function towerDocument(options = {}) {
  const config = buildBufferTowerDesign(TOWER).config;
  const geometry = resolveMachineGeometry(config).geometry;
  return buildLinkageDocument({ config, geometry }, options);
}

test('工位机型：时间线、帧、点位都能出，且点位全部绑定到 PLC 点位表', () => {
  const doc = cellDocument({ frameCount: 12 });
  assert.equal(doc.kind, 'machine-linkage');
  assert.equal(doc.geometrySource, 'station-generator');
  assert.ok(doc.partCount > 0);
  assert.ok(doc.axisCount > 0, '工位机型必须有运动轴');
  assert.equal(doc.steps.length, doc.stepCount);
  assert.equal(doc.frames.length, 12);
  assert.ok(doc.cycleMs > 0);

  // 每个点位都能在 PLC 点位表里找到，且方向/地址被带出来（供点位面板显示）
  assert.deepEqual(doc.io.missing, []);
  assert.equal(doc.io.matched, doc.io.used.length);
  for (const point of doc.io.points) {
    assert.equal(point.bound, true, `${point.point} 应绑定`);
    assert.ok(point.direction === '输入' || point.direction === '输出');
    assert.ok(point.steps.length > 0, '点位必须能追到步号');
  }

  // 帧里的 ON 点位只能是声明过的点位；步号高亮与 steps 一致
  const known = new Set(doc.io.used);
  for (const frame of doc.frames) {
    for (const point of frame.activeIO) assert.ok(known.has(point), `帧里出现未声明点位 ${point}`);
    assert.ok(frame.tMs >= 0 && frame.tMs < doc.cycleMs);
  }
  assert.deepEqual(doc.warnings, []);
});

test('缓存塔：单轴两阶段可播，点位如实标注「未接入 PLC」，工件不动有告警', () => {
  const doc = towerDocument({ frameCount: 8 });
  assert.equal(doc.geometrySource, 'buffer-tower-assembly');
  assert.equal(doc.axisCount, 1);
  assert.equal(doc.steps.length, 2);
  assert.deepEqual(doc.steps.map((step) => step.direction), ['extend', 'retract']);
  assert.deepEqual(doc.io.used, ['DO-TOWER-LIFT-UP', 'DO-TOWER-LIFT-DOWN']);
  assert.deepEqual(doc.io.bound, [], '缓存塔没有 config.actuators，点位表为空');
  assert.deepEqual(doc.io.missing, ['DO-TOWER-LIFT-UP', 'DO-TOWER-LIFT-DOWN']);
  assert.equal(doc.io.matched, 0);

  // 人工说明在 label 里，不在点位里（历史上把中文塞进 points 的缺陷不许回来）
  assert.deepEqual(doc.steps.map((step) => step.label), ['到第 16 层', '回第 1 层（进出料）']);
  for (const point of doc.io.used) assert.doesNotMatch(point, /[\u4e00-\u9fa5]/, '点位名不许是中文标签');

  assert.ok(doc.warnings.some((line) => line.includes('不在 PLC 点位表')));
  assert.ok(doc.warnings.some((line) => line.includes('工件不随运动轴移动')));

  // 台面确实被搬到顶层：行程 2700 mm
  const mid = doc.frames[Math.round(doc.frames.length / 2)];
  assert.deepEqual(mid.offsets['lift-platform'], [0, 0, 2700]);
  assert.deepEqual(doc.steps.map((step) => step.io), [['DO-TOWER-LIFT-UP'], ['DO-TOWER-LIFT-DOWN']]);
});

test('运动包络：缓存塔的台面×层托板命中被算进 motion 并给出可读摘要', () => {
  const doc = towerDocument({ frameCount: 6, motionCheck: true });
  assert.ok(doc.motionSummary, '要求 motionCheck 时必须返回摘要');
  assert.ok(doc.motionSummary.suspects > 0, '16 层塔台面与层托板必然命中（真实机构缺口）');
  assert.equal(doc.motionSummary.intraStation, 0);
  assert.ok(doc.motionSummary.topPairs.length > 0);
  assert.ok(doc.motionSummary.maxDepthMm > 0);
  // 原始回执仍在（既有消费者按数组读运动包络）
  assert.equal(doc.motion.suspects.length, doc.motionSummary.suspects);
  assert.ok(doc.warnings.some((line) => line.includes('运动包络')));
});

test('帧数被夹在 [2, 600]，非法值回落默认 120', () => {
  assert.equal(cellDocument({ frameCount: 1 }).frames.length, 2);
  assert.equal(cellDocument({ frameCount: 10_000 }).frames.length, 600);
  assert.equal(cellDocument({ frameCount: Number.NaN }).frames.length, 120);
  assert.equal(cellDocument().frames.length, 120);
});

test('显式 cycleMs 生效并被如实标注来源', () => {
  const doc = cellDocument({ cycleMs: 4000, frameCount: 8 });
  assert.equal(doc.cycleMs, 4000);
  assert.equal(doc.cycleMsSource, 'caller');
  assert.equal(cellDocument({ frameCount: 4 }).cycleMsSource, 'computed-from-axis-durations');
});
