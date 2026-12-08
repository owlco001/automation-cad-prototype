import assert from 'node:assert/strict';
import test from 'node:test';
import { formatLinkageView } from '../../src/machine/linkage-view.ts';
import { renderLinkagePanelHtml } from '../../src/agent/linkage-panel.ts';

const base = () => formatLinkageView({
  cycleMs: 1890,
  axes: [{ id: 'st1-gripper-1', point: 'ST1-GRIP-A1' }],
  steps: [{ stepNo: 1, actuator: 'st1-gripper-1', point: 'ST1-GRIP-A1', startMs: 0, durationMs: 280 }]
});

test('面板渲染：结论、步序行、播放按钮都在', () => {
  const html = renderLinkagePanelHtml(base(), { canPlay: true });
  assert.match(html, /1 轴 \/ 1 步 \/ 循环 1\.89 s/);
  assert.match(html, /data-linkage-play/);
  assert.match(html, /data-linkage-step="1"/);
  assert.match(html, /ST1-GRIP-A1/);
  assert.doesNotMatch(html, /disabled/);
});

test('不可播放时按钮禁用并给出原因（不能点了没反应）', () => {
  const html = renderLinkagePanelHtml(base(), { canPlay: false, disabledReason: '没有步序' });
  assert.match(html, /disabled/);
  assert.match(html, /没有步序/);
});

test('没有步序时表格位置给空态说明，而不是空表', () => {
  const view = formatLinkageView({ cycleMs: 1000, axes: [], steps: [] });
  const html = renderLinkagePanelHtml(view, { canPlay: false });
  assert.match(html, /没有步序/);
  assert.match(html, /acp-linkage-empty/);
  assert.doesNotMatch(html, /<tbody><\/tbody>/);
});

test('告警照原样显示且经过转义', () => {
  const view = formatLinkageView({ cycleMs: 1000, axes: [{ id: '<b>x</b>' }], steps: [] });
  const html = renderLinkagePanelHtml(view, { canPlay: false });
  assert.match(html, /acp-linkage-warn/);
  assert.match(html, /&lt;b&gt;x&lt;\/b&gt;/);
  assert.doesNotMatch(html, /<b>x<\/b>/);
});

test('点位面板：已接入 / 未接入 PLC 分开标注，并带步号', () => {
  const points = [
    { point: 'ST1-ROT-A1', bound: true, direction: '输出', address: 'Y0', owner: '工位1旋转轴1', steps: [1] },
    { point: 'DO-TOWER-LIFT-UP', bound: false, direction: '未知', address: '', owner: '', steps: [2] }
  ];
  const html = renderLinkagePanelHtml(base(), { canPlay: true, points });
  assert.match(html, /1\/2 已接入 PLC/);
  assert.match(html, /data-linkage-point="ST1-ROT-A1"/);
  assert.match(html, /data-linkage-point="DO-TOWER-LIFT-UP"/);
  assert.match(html, /未接入 PLC/);
  assert.match(html, /is-unbound/);
  assert.match(html, /S1/);
  assert.match(html, /S2/);
});

test('没有点位数据时不渲染点位块（旧调用方 HTML 不变）', () => {
  const html = renderLinkagePanelHtml(base(), { canPlay: true });
  assert.doesNotMatch(html, /acp-linkage-points/);
});
