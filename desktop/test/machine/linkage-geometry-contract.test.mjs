// 联动几何合同：新机型族能不能直接播，由校验器判定（不靠人肉记忆）。
//
// 这些用例锁的是**判据**：缺 partId / 中文当点位 / 轴 id 重复必须 error；
// 没有运动轴只是 warning（有些机型本来就没有动作机构）；真实的三类机型必须全过。

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseMachineBrief } from '../../src/machine/spec.ts';
import { synthMachine } from '../../src/machine/synth.ts';
import { buildBufferTowerDesign } from '../../src/machine/model-builders.ts';
import { resolveMachineGeometry } from '../../src/machine/machine-geometry.ts';
import { validateLinkageGeometry } from '../../src/machine/linkage-contract.ts';
import { buildLinkageDocument } from '../../src/machine/linkage-document.ts';

function geometryOf(config) {
  return resolveMachineGeometry(config).geometry;
}

const cellConfig = () => synthMachine(parseMachineBrief('设计一台三工位锁螺丝机，节拍 20 件/分钟')).config;
const turnerConfig = () => synthMachine(parseMachineBrief(
  '光伏板加工输送机：输送 2000mm 光伏板，线体长 6000mm、带宽 1200mm，需要把光伏板旋转 90° 改变方向，节拍 6 件/分钟'
)).config;
const transferConfig = () => synthMachine(parseMachineBrief(
  '顶升移载输送机，线体长 2400mm、带宽 1200mm，顶升移载把光伏板送到下游输送线，节拍 8 件/分钟'
)).config;
const towerConfig = () => buildBufferTowerDesign({
  kind: 'tower', towers: 1, slotsPerTower: 16, levels: 16, slotsPerLevel: 1, layerPitchMm: 180,
  panel: { lengthMm: 2278, widthMm: 1134, thicknessMm: 35, massKg: 32 },
  inbound: { lengthMm: 2400, widthMm: 1200, beltHeightMm: 900 },
  frame: { material: 'AL6063', sectionMm: 40 }
}).config;

const family = (name, config) => [name, { config, geometry: geometryOf(config) }];

test('四类真实机型（工位/转向/移载/缓存塔）全部通过合同校验', () => {
  for (const [name, input] of [
    family('cell', cellConfig()),
    family('turner', turnerConfig()),
    family('transfer', transferConfig()),
    family('tower', towerConfig())
  ]) {
    const result = validateLinkageGeometry(input);
    assert.equal(result.ok, true, `${name} 不该有 error：${result.errors.map((entry) => entry.message).join('；')}`);
    assert.deepEqual(result.errors, [], `${name} 不许有 error`);
    for (const issue of result.issues) {
      assert.ok(issue.code && issue.message, `${name} 的问题项必须带 code 与 message`);
    }
  }
});

test('缺 partId / 中文当点位 / 轴 id 重复 → error（新机型族不能靠运气）', () => {
  const base = geometryOf(cellConfig());
  const broken = {
    ...base,
    moving: [
      { ...base.moving[0], partIds: ['ghost-part'] },
      { ...base.moving[1], actuatorId: base.moving[0].actuatorId },
      { ...base.moving[2], points: { extend: '顶升到位' }, labels: undefined }
    ]
  };
  const result = validateLinkageGeometry({ geometry: broken });
  const codes = result.errors.map((issue) => issue.code);
  assert.ok(codes.includes('AXIS_UNKNOWN_PART'), `缺少 partId 必须报：${codes.join(',')}`);
  assert.ok(codes.includes('AXIS_DUPLICATE_ID'), `轴 id 重复必须报：${codes.join(',')}`);
  assert.ok(codes.includes('POINT_HAS_LABEL_TEXT'), `中文点位必须报：${codes.join(',')}`);
  assert.equal(result.ok, false);
});

test('没有运动轴只是 warning：允许静态展示，但不许装作能联动', () => {
  const base = geometryOf(cellConfig());
  const result = validateLinkageGeometry({ geometry: { ...base, moving: [] } });
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings.map((issue) => issue.code), ['NO_MOTION']);
});

test('文档层 fail-loud：坏几何不许产出联动文档', () => {
  const config = cellConfig();
  const base = geometryOf(config);
  const broken = { ...base, moving: [{ ...base.moving[0], partIds: ['ghost-part'] }] };
  assert.throws(
    () => buildLinkageDocument({ config, geometry: broken }, { frameCount: 4 }),
    /AXIS_UNKNOWN_PART/
  );
});
