// 缓存塔的 PLC 侧合同：升降台是真执行机构，点位、步序（含到位等待）与程序必须能生成。
//
// 这一组用例锁的是 R18 的三件事：
// 1. `buildBufferTowerDesign` 声明升降台 + 方向化限位，塔不再「没有动作」；
// 2. 预检/变量表/点位表看到同一批点位（之前是「变量表有，预检说不存在」）；
// 3. 步序转换能给出到位等待，程序能真生成（此前 generated=false）。

import assert from 'node:assert/strict';
import test from 'node:test';
import { buildBufferTowerDesign } from '../../src/machine/model-builders.ts';
import { resolveMachineGeometry } from '../../src/machine/machine-geometry.ts';
import { buildLinkage } from '../../src/machine/linkage.ts';
import { buildMachineIoMap } from '../../src/machine/io-map.ts';
import { buildTags } from '../../src/plcgen/tags.ts';
import { buildSequenceFromLinkage } from '../../src/plcgen/linkage-program.ts';
import { convertLinkagePerStation } from '../../src/plcgen/per-station.ts';
import { planPlcGaps, repairPlcConfig } from '../../src/plcgen/machine-gaps.ts';
import { generateProject } from '../../src/plcgen/generate.ts';

function towerDesign(levels = 16) {
  return buildBufferTowerDesign({
    kind: 'tower', towers: 1, slotsPerTower: levels, levels, slotsPerLevel: 1, layerPitchMm: 180,
    panel: { lengthMm: 2278, widthMm: 1134, thicknessMm: 35, massKg: 32 },
    inbound: { lengthMm: 2400, widthMm: 1200, beltHeightMm: 900 },
    frame: { material: 'AL6063', sectionMm: 40 }
  });
}

test('塔设计声明升降台与方向化限位（塔不再「没有执行机构」）', () => {
  const { config } = towerDesign(16);
  const lift = config.actuators.find((actuator) => actuator.id === 'tower-lift');
  assert.ok(lift, '必须声明 tower-lift');
  assert.equal(lift.extendPoint, 'DO-TOWER-LIFT-UP');
  assert.equal(lift.retractPoint, 'DO-TOWER-LIFT-DOWN');
  assert.equal(lift.travelMm, 2700, '16 层行程 = (16−1)×180');
  const bound = (point) => config.sensors.find((sensor) => sensor.point === point)?.part;
  assert.equal(bound('DI-TOWER-LIFT-UP-POS'), 'tower-lift');
  assert.equal(bound('DI-TOWER-LIFT-DOWN-POS'), 'tower-lift');
  assert.equal(bound('DI-TOWER-LIFT-LEVEL'), 'tower-lift');
});

test('预检/变量表/点位表看到同一批塔点位（不许「变量表有、预检说不存在」）', () => {
  const { config } = towerDesign(16);
  const io = buildMachineIoMap(config);
  assert.equal(io.rows.length, 26, '升降 2 出 + 限位 2 入 + 层位 + 层目标址 + 16 层光电 + 层内输送 2 出 2 入');
  const tags = buildTags(config);
  assert.equal(tags.rows.length, 26);
  const points = tags.rows.map((row) => row.comment);
  assert.ok(tags.rows.every((row) => (/^[IQ]\d+\.\d+$/.test(row.address) && row.type === 'BOOL') || (/^[IQ]W\d+$/.test(row.address) && row.type === 'INT')), '每行都必须分到与类型匹配的地址');
  assert.ok(points.some((text) => text.includes('DO-TOWER-LIFT-UP')), '变量表必须含升降上行');
});

test('步序转换：上行/下行各自带方向化到位等待，不再开环', () => {
  const { config } = towerDesign(16);
  const geometry = resolveMachineGeometry(config).geometry;
  const linkage = buildLinkage(geometry);
  const steps = buildSequenceFromLinkage(linkage, config);
  assert.equal(steps.length, 2);
  assert.deepEqual(steps.map((step) => step.sets), [['DO-TOWER-LIFT-UP'], ['DO-TOWER-LIFT-DOWN']]);
  assert.deepEqual(steps.map((step) => step.waits), [['DI-TOWER-LIFT-UP-POS'], ['DI-TOWER-LIFT-DOWN-POS']]);
});

test('塔的 PLC 程序能生成：2 步 / 11 文件 / 等待齐全 / 对账 0 缺口', () => {
  const { config } = towerDesign(16);
  const geometry = resolveMachineGeometry(config).geometry;
  const linkage = buildLinkage(geometry);
  const plan = planPlcGaps(config);
  const repair = repairPlcConfig(config, plan);
  assert.deepEqual(repair.remainingErrors, [], '安全缺口必须可补齐');
  const conversion = convertLinkagePerStation(linkage, repair.config, { namePrefix: 'audit' });
  assert.equal(conversion.generated, true, '塔的 PLC 程序必须生成');
  assert.equal(conversion.sequenceSteps, 2);
  assert.equal(conversion.files, 11);
  assert.equal(conversion.stationAudits.length, 1);
  const station = conversion.stationAudits[0];
  assert.equal(station.pointsDriven, 2);
  assert.equal(station.pointsWithWait, 2, '两步都必须等到位');
  assert.equal(station.gaps, 0);
  assert.equal(station.ok, true);
  assert.equal(conversion.audit?.ok, true, '3D 联动 ↔ PLC 对账必须通过');
  assert.deepEqual(conversion.audit?.gaps, []);
});

test('板走输送机的工艺链：进板 → 上行 → 出板 → 下行，4 步各自带到位等待', () => {
  const { config } = towerDesign(16);
  const plan = planPlcGaps(config);
  const repaired = repairPlcConfig(config, plan).config;
  const generated = generateProject({ config: repaired });
  assert.equal(generated.ok, true, JSON.stringify((generated.errors ?? []).map((error) => error.code)));
  assert.equal(generated.files.length, 11);
  const mapping = JSON.parse(generated.files.find((file) => file.path === 'mapping.json').content);
  assert.deepEqual(mapping.sequence.map((step) => [step.name, step.sets, step.waits]), [
    ['第 1 层进板', ['DO-TOWER-TRANSFER-IN'], ['DI-TOWER-TRANSFER-IN-DONE']],
    ['上行到第 16 层', ['DO-TOWER-LIFT-UP'], ['DI-TOWER-LIFT-UP-POS']],
    ['目标层出板', ['DO-TOWER-TRANSFER-OUT'], ['DI-TOWER-TRANSFER-OUT-DONE']],
    ['下行回第 1 层', ['DO-TOWER-LIFT-DOWN'], ['DI-TOWER-LIFT-DOWN-POS']]
  ]);
  // 层目标址条件：S2 必须带上 INT 位置读数的比较（见 C 片测试）
  assert.match(mapping.sequence[1].condition, />= 16/);
});

test('8 层塔同样成立（不把 16 层口径写死）', () => {
  const { config } = towerDesign(8);
  const lift = config.actuators.find((actuator) => actuator.id === 'tower-lift');
  assert.equal(lift.travelMm, 1260, '8 层行程 = 7×180');
  const conversion = convertLinkagePerStation(
    buildLinkage(resolveMachineGeometry(config).geometry),
    repairPlcConfig(config, planPlcGaps(config)).config,
    { namePrefix: 'audit' }
  );
  assert.equal(conversion.generated, true);
  assert.equal(conversion.stationAudits[0].pointsWithWait, 2);
});
