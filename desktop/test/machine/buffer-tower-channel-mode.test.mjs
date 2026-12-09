// 升降通道（opt-in）：默认机型保持 146/90 基线不变；打开 `frame.channel` 后
// 托板 2 块/层、托条 4 段/层，台面移到塔中心，通道真的通了（挡路 0、sweep 0）。
//
// 为什么做成开关而不是直接改默认：通道断开会把件数从 146 改到 191、BOM/STEP/截图基线
// 全变；在基线与文档迁移完成前，默认路径保持原样、通道作为可选结构（见 DECISIONS #14/#15）。

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bufferTowerParamsFromConfig,
  buildBufferTowerParts,
  bufferTowerSlots,
  liftChannelSpec
} from '../../src/machine/buffer-tower-assembly.ts';
import { buildBufferTowerDesign } from '../../src/machine/model-builders.ts';
import { resolveMachineGeometry } from '../../src/machine/machine-geometry.ts';
import { buildLinkage } from '../../src/machine/linkage.ts';
import { checkMotionEnvelope } from '../../src/machine/motion-envelope.ts';
import { validateDesign } from '../../src/machine/validate.ts';

const BASE = {
  kind: 'tower', towers: 1, slotsPerTower: 16, levels: 16, slotsPerLevel: 1, layerPitchMm: 180,
  panel: { lengthMm: 2278, widthMm: 1134, thicknessMm: 35, massKg: 32 },
  inbound: { lengthMm: 2400, widthMm: 1200, beltHeightMm: 900 },
  frame: { material: 'AL6063', sectionMm: 40 }
};

const channelConfig = (levels = 16) => ({
  ...BASE,
  levels,
  slotsPerTower: levels,
  frame: { ...BASE.frame, channel: true }
});

test('默认即通道模式：191 件、挡路 0、sweep 0', () => {
  const params = bufferTowerParamsFromConfig({ bufferTower: BASE });
  const parts = buildBufferTowerParts(params);
  assert.equal(parts.length, 191);
  assert.equal(parts.filter((part) => /^tray-\d+-(in|out)$/.test(part.id)).length, 30);
  assert.equal(parts.filter((part) => /^tray-rail-\d+-(left|right)-(in|out)$/.test(part.id)).length, 60);
  assert.equal(liftChannelSpec(parts, params).blockingPartIds.length, 0);
  const config = buildBufferTowerDesign(BASE).config;
  const geometry = resolveMachineGeometry(config).geometry;
  assert.equal(checkMotionEnvelope(geometry, buildLinkage(geometry)).suspects.length, 0);
});

test('显式 channel=false 回到旧几何：146 件、挡路 60、sweep 60（历史对照，不是推荐配置）', () => {
  const legacyBase = { ...BASE, frame: { ...BASE.frame, channel: false } };
  const params = bufferTowerParamsFromConfig({ bufferTower: legacyBase });
  const parts = buildBufferTowerParts(params);
  assert.equal(parts.length, 146);
  assert.equal(parts.filter((part) => /^tray-\d+$/.test(part.id)).length, 15);
  assert.equal(liftChannelSpec(parts, params).blockingPartIds.length, 60);
  const config = buildBufferTowerDesign(legacyBase).config;
  const geometry = resolveMachineGeometry(config).geometry;
  assert.equal(checkMotionEnvelope(geometry, buildLinkage(geometry)).suspects.length, 60);
});

test('通道模式（显式 true 与默认一致）：托板 2 块/层、托条 4 段/层，191 件；挡路 0、sweep 0', () => {
  const params = bufferTowerParamsFromConfig({ bufferTower: channelConfig(16) });
  const parts = buildBufferTowerParts(params);
  assert.equal(parts.length, 191, '15 个储位层 × 3 件新增 + 146');
  assert.equal(parts.filter((part) => /^tray-\d+-(in|out)$/.test(part.id)).length, 30);
  assert.equal(parts.filter((part) => /^tray-rail-\d+-(left|right)-(in|out)$/.test(part.id)).length, 60);
  const slots = bufferTowerSlots(params, parts);
  assert.equal(slots.fromGeometry, 16);
  assert.equal(slots.usableStorage, 15);
  assert.equal(slots.slotsPerLevelFromGeometry, 1, '断开后每层仍是 1 个储位（2 块托板 ≠ 2 位）');
  const spec = liftChannelSpec(parts, params);
  assert.equal(spec.blockingPartIds.length, 0);
  assert.equal(spec.openingLengthMm, 360);
  const config = buildBufferTowerDesign(channelConfig(16)).config;
  const geometry = resolveMachineGeometry(config).geometry;
  assert.equal(geometry.parts.length, 192);
  assert.equal(checkMotionEnvelope(geometry, buildLinkage(geometry)).suspects.length, 0, '通道通了就不该再有 sweep 命中');
});

test('通道模式 8 层同样成立：111 件、挡路 0', () => {
  const params = bufferTowerParamsFromConfig({ bufferTower: channelConfig(8) });
  const parts = buildBufferTowerParts(params);
  assert.equal(parts.length, 111);
  assert.equal(liftChannelSpec(parts, params).blockingPartIds.length, 0);
  assert.equal(bufferTowerSlots(params, parts).usableStorage, 7);
});

test('config 校验接受 frame.channel 布尔，非法值必须报错', () => {
  const design = buildBufferTowerDesign(channelConfig(16));
  const result = validateDesign(design.config);
  assert.equal(result.ok, true, JSON.stringify(result.issues).slice(0, 200));
  assert.throws(
    () => bufferTowerParamsFromConfig({ bufferTower: { ...BASE, frame: { ...BASE.frame, channel: 'yes' } } }),
    /frame\.channel 必须是布尔值/
  );
});
