// 台面升降通道**规格**：用户口径已定「通道由我定」，这一组锁的是规格与缺口，不是假装已修好。
//
// 与 `buffer-tower-channel.test.mjs` 的分工：
// - 那个文件锁「通道验证器」的既有证据（146/147 件语义、405 处 sweep、M1 夹具）；
// - 本文件锁「按台面轮廓算出的开口规格 + 挡路件清单 + 与运动包络一致」。
// 两者都不许把 60/405 处命中改小或藏起来。

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bufferTowerParamsFromConfig,
  buildBufferTowerParts,
  liftChannelSpec
} from '../../src/machine/buffer-tower-assembly.ts';
import { buildBufferTowerDesign } from '../../src/machine/model-builders.ts';
import { resolveMachineGeometry } from '../../src/machine/machine-geometry.ts';
import { buildLinkage } from '../../src/machine/linkage.ts';
import { checkMotionEnvelope } from '../../src/machine/motion-envelope.ts';

const TOWER = {
  kind: 'tower', towers: 1, slotsPerTower: 16, levels: 16, slotsPerLevel: 1, layerPitchMm: 180,
  panel: { lengthMm: 2278, widthMm: 1134, thicknessMm: 35, massKg: 32 },
  inbound: { lengthMm: 2400, widthMm: 1200, beltHeightMm: 900 },
  frame: { material: 'AL6063', sectionMm: 40 }
};

function spec(levels = 16, channel = true) {
  const params = bufferTowerParamsFromConfig({
    bufferTower: { ...TOWER, levels, slotsPerTower: levels, frame: { ...TOWER.frame, channel } }
  });
  return liftChannelSpec(buildBufferTowerParts(params), params);
}

test('通道规格：开口 = 台面轮廓 + 两侧各 20 mm，挡路件逐件列出（旧几何对照）', () => {
  const result = spec(16, false);
  assert.equal(result.platformLengthMm, 320);
  assert.equal(result.platformWidthMm, 1080);
  assert.equal(result.clearanceMm, 20);
  assert.equal(result.openingLengthMm, 360);
  assert.equal(result.openingWidthMm, 1120);
  assert.equal(result.blockingPartIds.length, 60, '15 层 × 4 件');
  assert.deepEqual(result.blockedLevels, Array.from({ length: 15 }, (_, index) => index + 2));
  assert.ok(result.blockingPartIds.includes('tray-2'));
  assert.ok(result.blockingPartIds.includes('tray-rail-2-left'));
  assert.ok(result.blockingPartIds.includes('tray-rail-16-right'));
});

test('8 层塔：挡路层数随层数变化（旧几何对照）', () => {
  const result = spec(8, false);
  assert.deepEqual(result.blockedLevels, [2, 3, 4, 5, 6, 7, 8]);
  assert.equal(result.blockingPartIds.length, 28, '7 层 × 4 件');
});

test('规格与运动包络一致：挡路件数 = sweep 命中数', () => {
  const { config } = buildBufferTowerDesign(TOWER);
  const geometry = resolveMachineGeometry(config).geometry;
  const motion = checkMotionEnvelope(geometry, buildLinkage(geometry));
  const channel = spec(16);
  // 默认已是通道模式：挡路 0、sweep 0；对照旧几何（channel=false）仍是 60
  assert.equal(channel.blockingPartIds.length, 0);
  assert.equal(motion.suspects.length, channel.blockingPartIds.length, '两边口径必须一致，否则规格是编的');
  for (const suspect of motion.suspects) {
    const pair = [suspect.a, suspect.b];
    assert.ok(pair.includes('lift-platform'), `命中对里没有台面：${pair.join('×')}`);
    for (const id of pair) {
      if (id === 'lift-platform') continue;
      assert.ok(channel.blockingPartIds.includes(id), `sweep 命中了规格里没有的件：${id}`);
    }
  }
});

test('几何 assumption 写明通道状态与用户口径（板走输送机 / 层位绝对值）', () => {
  const { config } = buildBufferTowerDesign(TOWER);
  const assumptions = resolveMachineGeometry(config).geometry.assumptions;
  assert.ok(assumptions.some((line) => line.includes('台面升降通道已满足') && line.includes('320×1080')));
  assert.ok(assumptions.some((line) => line.includes('板走输送机')));
  assert.ok(assumptions.some((line) => line.includes('层位反馈为绝对值')));
});
