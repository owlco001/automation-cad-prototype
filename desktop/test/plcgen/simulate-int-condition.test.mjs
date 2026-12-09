// INT 层目标址在**仿真器**里的行为：ST 已经渲染 `"DB_IO".位置值 >= N`，
// 仿真必须能按 INT 读数判这条条件，而不是把 INT 变量当 BOOL 恒 false（那会让第 2 步假超时）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildBufferTowerDesign } from '../../src/machine/model-builders.ts';
import { generateProject } from '../../src/plcgen/generate.ts';
import { planPlcGaps, repairPlcConfig } from '../../src/plcgen/machine-gaps.ts';
import { simulate } from '../../src/plcgen/simulate.ts';

const BASE = {
  kind: 'tower', towers: 1, slotsPerTower: 16, levels: 16, slotsPerLevel: 1, layerPitchMm: 180,
  panel: { lengthMm: 2278, widthMm: 1134, thicknessMm: 35, massKg: 32 },
  inbound: { lengthMm: 2400, widthMm: 1200, beltHeightMm: 900 },
  frame: { material: 'AL6063', sectionMm: 40 }
};

function towerProject(targetLevel = 8) {
  const config = buildBufferTowerDesign({ ...BASE, targetLevel }).config;
  const repaired = repairPlcConfig(config, planPlcGaps(config)).config;
  const project = generateProject({ config: repaired });
  assert.equal(project.ok, true, JSON.stringify((project.errors ?? []).map((error) => error.code)));
  return { config: repaired, project };
}

test('没有层位读数时：第 2 步（去第 8 层）条件不成立 → 超时，不假装到位', () => {
  const { config, project } = towerProject(8);
  const result = simulate({ project, config, timeScale: 100 });
  const step2 = result.steps.find((step) => step.stepNo === 2);
  assert.ok(step2, '第 2 步必须存在');
  assert.equal(step2.ok, false);
  assert.match(String(step2.reason ?? ''), /超时|timeout/i);
});

test('层位读数 = 8 时：第 2 步条件成立，四步全部走完', () => {
  const { config, project } = towerProject(8);
  const result = simulate({
    project,
    config,
    timeScale: 100,
    analogs: { 'DI-TOWER-LIFT-POSITION': 8 }
  });
  assert.deepEqual(result.steps.map((step) => step.ok), [true, true, true, true]);
  assert.equal(result.ok, true, JSON.stringify(result.steps.map((s) => [s.stepNo, s.ok, s.reason])));
});

test('读数低于目标（7 < 8）仍然超时：比较是 >= 不是「有读数就算」', () => {
  const { config, project } = towerProject(8);
  const result = simulate({
    project,
    config,
    timeScale: 100,
    analogs: { 'DI-TOWER-LIFT-POSITION': 7 }
  });
  const step2 = result.steps.find((step) => step.stepNo === 2);
  assert.equal(step2?.ok, false);
});

test('模拟量 token 不在 IO 表里 → 报警，不是静默忽略', () => {
  const { config, project } = towerProject(8);
  const result = simulate({
    project,
    config,
    timeScale: 100,
    analogs: { 'DI-NOT-A-POINT': 8 }
  });
  assert.ok(result.alarms.some((alarm) => /ANALOG_UNRESOLVED/.test(alarm)), JSON.stringify(result.alarms));
});
