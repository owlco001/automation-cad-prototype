// 缓存塔的点位模型：塔身几何自带升降驱动与逐层到位光电，点位表必须如实反映它们。
//
// 这一层锁的是行为：行数随层数变化、地址按 I/Q 区连续分配、方向与归属正确；
// 同时确认「别的机型一条都不多」（其它机型没有 bufferTower，地址分配逐字节不变）。

import assert from 'node:assert/strict';
import test from 'node:test';
import { buildBufferTowerDesign } from '../../src/machine/model-builders.ts';
import { buildMachineIoMap } from '../../src/machine/io-map.ts';

function tower(levels) {
  return buildBufferTowerDesign({
    kind: 'tower',
    towers: 1,
    slotsPerTower: levels,
    levels,
    slotsPerLevel: 1,
    layerPitchMm: 180,
    panel: { lengthMm: 2278, widthMm: 1134, thicknessMm: 35, massKg: 32 },
    inbound: { lengthMm: 2400, widthMm: 1200, beltHeightMm: 900 },
    frame: { material: 'AL6063', sectionMm: 40 }
  }).config;
}

test('16 层塔：升降 2 出 + 限位 2 入 + 层位 + 层光电 16 + 层内输送 2 出 2 入，地址连续且不重复', () => {
  const io = buildMachineIoMap(tower(16));
  assert.equal(io.rows.length, 26, '升降 2 出 + 限位 2 入 + 层位 1 + 层目标址 1 + 层光电 16 + 层内输送 2 出 2 入');

  const byPoint = new Map(io.rows.map((row) => [row.point, row]));
  for (const point of ['DO-TOWER-LIFT-UP', 'DO-TOWER-LIFT-DOWN']) {
    const row = byPoint.get(point);
    assert.ok(row, `${point} 必须进点位表`);
    assert.equal(row.direction, '输出');
    assert.match(row.address, /^Q\d+\.\d+$/, `${point} 必须有 Q 区地址`);
    assert.equal(row.station, '进出料');
  }
  const level = byPoint.get('DI-TOWER-LIFT-LEVEL');
  assert.ok(level, '升降层位必须进点位表');
  assert.equal(level.direction, '输入');
  assert.match(level.address, /^I\d+\.\d+$/);

  for (const point of ['DO-TOWER-TRANSFER-IN', 'DO-TOWER-TRANSFER-OUT']) {
    const row = byPoint.get(point);
    assert.ok(row, `${point} 必须进点位表`);
    assert.equal(row.direction, '输出');
  }
  for (const point of ['DI-TOWER-TRANSFER-IN-DONE', 'DI-TOWER-TRANSFER-OUT-DONE']) {
    const row = byPoint.get(point);
    assert.ok(row, `${point} 必须进点位表`);
    assert.equal(row.direction, '输入');
  }

  const layers = io.rows.filter((row) => /^DI-TOWER-LAYER-\d+$/.test(row.point));
  assert.equal(layers.length, 16);
  for (const row of layers) {
    assert.equal(row.direction, '输入');
    assert.match(row.address, /^I\d+\.\d+$/, `${row.point} 缺 I 区地址`);
    assert.match(row.comment, /层到位光电/, `${row.point} 注释必须点明对应几何件`);
  }

  const addresses = io.rows.map((row) => row.address);
  assert.equal(new Set(addresses).size, addresses.length, '地址不许重复');
  // I 区与 Q 区各自从 0.0 起连续分配
  // INT（IW）行不占位地址序号，位地址连续性只按 BOOL 输入算
  const inputAddrs = io.rows.filter((row) => row.direction === '输入' && /^I\d+\.\d+$/.test(row.address)).map((row) => row.address);
  assert.equal(inputAddrs[0], 'I0.0');
  assert.equal(inputAddrs[inputAddrs.length - 1], `I${Math.floor((inputAddrs.length - 1) / 8)}.${(inputAddrs.length - 1) % 8}`);
  const wordRows = io.rows.filter((row) => /^IW\d+$/.test(row.address));
  assert.equal(wordRows.length, 1, '层目标址只占 1 个字地址');
  assert.match(wordRows[0].point, /POSITION/);
  const outputAddrs = io.rows.filter((row) => row.direction === '输出').map((row) => row.address);
  assert.deepEqual(outputAddrs.slice().sort(), ['Q0.0', 'Q0.1', 'Q0.2', 'Q0.3'], '升降 2 + 层内输送 2 共 4 路输出');
});

test('8 层塔：行数随层数变化，不把 16 层口径写死', () => {
  const io = buildMachineIoMap(tower(8));
  assert.equal(io.rows.length, 18);
  assert.equal(io.rows.filter((row) => /^DI-TOWER-LAYER-\d+$/.test(row.point)).length, 8);
});

test('非塔机型不受影响：没有 bufferTower 时点位表里不出现塔点位', () => {
  const config = {
    id: 'cell-1',
    name: '两工位锁螺丝机',
    stations: ['工位1'],
    actuators: [{ id: 'a1', name: '气缸1', kind: 'cylinder', station: '工位1', point: 'DO-A1' }],
    sensors: [{ id: 's1', name: '到位1', kind: 'proximity', station: '工位1', point: 'DI-A1', part: 'a1' }]
  };
  const io = buildMachineIoMap(config);
  assert.equal(io.rows.some((row) => row.point.startsWith('DO-TOWER-') || row.point.startsWith('DI-TOWER-')), false);
  assert.deepEqual(io.rows.map((row) => row.point).sort(), ['DI-A1', 'DO-A1']);
});
