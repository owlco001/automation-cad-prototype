// C 片：PLC 字点位（INT）与层目标址。
//
// 锁三件事：
// 1. 变量表/DB_IO 能声明 INT（IW 地址，不和 BOOL 位地址冲突）；
// 2. 塔的 `DI-TOWER-LIFT-POSITION` 是 INT 输入，进变量表与映射；
// 3. 「去第 N 层」步序的 condition 引用的就是这个 INT 点（targetLevel 可配置）。

import assert from 'node:assert/strict';
import test from 'node:test';
import { buildBufferTowerDesign } from '../../src/machine/model-builders.ts';
import { bufferTowerParamsFromConfig } from '../../src/machine/buffer-tower-assembly.ts';
import { buildTags } from '../../src/plcgen/tags.ts';
import { generateProject } from '../../src/plcgen/generate.ts';
import { planPlcGaps, repairPlcConfig } from '../../src/plcgen/machine-gaps.ts';

const BASE = {
  kind: 'tower', towers: 1, slotsPerTower: 16, levels: 16, slotsPerLevel: 1, layerPitchMm: 180,
  panel: { lengthMm: 2278, widthMm: 1134, thicknessMm: 35, massKg: 32 },
  inbound: { lengthMm: 2400, widthMm: 1200, beltHeightMm: 900 },
  frame: { material: 'AL6063', sectionMm: 40 }
};

function tower(targetLevel) {
  return buildBufferTowerDesign({ ...BASE, ...(targetLevel === undefined ? {} : { targetLevel }) }).config;
}

function generated(config) {
  const repaired = repairPlcConfig(config, planPlcGaps(config)).config;
  const result = generateProject({ config: repaired });
  assert.equal(result.ok, true, JSON.stringify((result.errors ?? []).map((error) => error.code)));
  const mapping = JSON.parse(result.files.find((file) => file.path === 'mapping.json').content);
  const db = result.files.find((file) => file.path === 'src/DB_IO.st').content;
  return { result, mapping, db };
}

test('INT 点位进变量表：IW 地址 + INT 类型，BOOL 位地址不受影响', () => {
  const config = tower();
  const rows = buildTags(config).rows;
  const position = rows.find((row) => row.comment.includes('DI-TOWER-LIFT-POSITION'));
  assert.ok(position, '层目标址必须进变量表');
  assert.equal(position.address, 'IW0');
  assert.equal(position.type, 'INT');
  const boolRows = rows.filter((row) => row.type === 'BOOL');
  assert.ok(boolRows.length > 0);
  for (const row of boolRows) assert.match(row.address, /^[IQ]\d+\.\d+$/, `${row.name} 仍是位地址`);
});

test('DB_IO 声明 INT：AT %IW0 : INT；BOOL 行照旧', () => {
  const { db } = generated(tower());
  assert.match(db, /AT %IW0 : INT;/);
  assert.match(db, /AT %I\d+\.\d+ : BOOL;/);
});

test('「去第 N 层」步序：name 与 condition 都带 targetLevel，且 condition 解析成 DB 变量', () => {
  const config = tower(8);
  const { mapping } = generated(config);
  const step2 = mapping.sequence[1];
  assert.equal(step2.name, '上行到第 8 层');
  assert.match(step2.condition, /"DB_IO"\.[^ ]*升降位置值 >= 8/, `condition 实际：${step2.condition}`);
  assert.equal(step2.condition.includes('DI-TOWER-LIFT-POSITION'), false, 'condition 里不该留裸点位名');
  const position = mapping.points.find((point) => point.comment.includes('DI-TOWER-LIFT-POSITION'));
  assert.equal(position.type, 'INT');
  assert.equal(position.address, 'IW0');
  assert.deepEqual(position.steps, [2], '映射要能追到引用它的步号');
  assert.deepEqual(position.stepUsage, [{ stepNo: 2, usage: 'condition' }]);
});

test('缺省 targetLevel = 顶层；生成仍是 11 文件', () => {
  const { result, mapping } = generated(tower());
  assert.equal(result.files.length, 11);
  assert.equal(mapping.sequence.length, 4);
  assert.equal(mapping.sequence[1].name, '上行到第 16 层');
  assert.match(mapping.sequence[1].condition, />= 16/);
});

test('targetLevel 越界/非整数必须报 CONFIG_RANGE（不夹紧）', () => {
  assert.throws(() => bufferTowerParamsFromConfig({ bufferTower: { ...BASE, targetLevel: 17 } }), /targetLevel 必须在 1\.\.16/);
  assert.throws(() => bufferTowerParamsFromConfig({ bufferTower: { ...BASE, targetLevel: 0 } }), /必须是正整数/);
  assert.throws(() => bufferTowerParamsFromConfig({ bufferTower: { ...BASE, targetLevel: 2.5 } }), /整数/);
});
