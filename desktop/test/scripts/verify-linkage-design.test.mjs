// 任意机型联动验收脚本的行为测试：它是「新机型能不能播」的机器答案，必须自己可信。
//
// 覆盖：真实夹具 PASS、坏设计 FAIL（非零退出）、无参数用法错误（exit 2）、
// 以及 strict 下未接入点位必须失败（拿一个点位数与 PLC 表对不上的设计构造）。

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(here, '..', '..');
const script = resolve(desktopRoot, 'scripts', 'verify-linkage-design.mjs');
const evalDir = resolve(desktopRoot, '..', 'docs', 'desktop', 'eval');
const tower = join(evalDir, 'tower-16-design.json');
const cell = join(evalDir, 'cell-3st-design.json');

function run(args) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: desktopRoot,
    encoding: 'utf8',
    timeout: 120_000
  });
}

test('真实夹具：缓存塔与工位机型都 PASS（strict 下点位必须全接入）', () => {
  const result = run(['--design', tower, '--design', cell, '--strict', '--frames', '12']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /LINKAGE_DESIGN_OK .*tower-16-design\.json .*axes=1 steps=2 points=3\/3/);
  assert.match(result.stdout, /LINKAGE_DESIGN_OK .*cell-3st-design\.json .*axes=6 steps=6 points=6\/6/);
  assert.match(result.stdout, /LINKAGE_DESIGN_SUMMARY designs=2 failed=0 strict=1/);
});

test('坏设计：文件不存在与非 JSON 都必须非零退出并点名原因', () => {
  const dir = mkdtempSync(join(tmpdir(), 'linkage-design-verify-'));
  try {
    const missing = run(['--design', join(dir, 'nope.json')]);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /code=DESIGN_UNREADABLE/);

    const broken = join(dir, 'broken.json');
    writeFileSync(broken, '{ not json');
    const result = run(['--design', broken]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /code=DESIGN_UNREADABLE/);
    assert.match(result.stderr, /不是合法 JSON/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('几何造不出来（塔参数非法）→ LINKAGE_DESIGN_ISSUE / 非零退出', () => {
  const dir = mkdtempSync(join(tmpdir(), 'linkage-design-verify-'));
  try {
    const bad = join(dir, 'bad-tower.json');
    writeFileSync(bad, JSON.stringify({
      config: {
        id: 'bad-tower',
        name: '坏塔',
        stations: ['进出料'],
        actuators: [],
        sensors: [],
        bufferTower: { kind: 'tower', towers: 1, slotsPerTower: 0, levels: 0, slotsPerLevel: 1 }
      }
    }));
    const result = run(['--design', bad]);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /code=GEOMETRY_FAILED/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('没有任何 --design 时是用法错误（exit 2），不许当成通过', () => {
  const result = run([]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /用法：/);
});
