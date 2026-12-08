// 联动面板的挂载层：把「渲染 HTML + 接播放按钮」这一小段 DOM 逻辑从两处调用点收敛成一份。
//
// 为什么需要单独一层：联动面板现在有两个入口 —— 智能体的机型方案卡（brief 重跑管线）
// 与联调抽屉的「当前机型」（按已应用设计的 config 出图）。两处都在各自文件里重写
// 渲染 + 播放接线，第一版就是这样漂移的（frames 误读、播放按钮永远 disabled）。
// 这里只做挂载，不产生数据：时间线/帧/点位全部来自主进程。

import { formatLinkageView } from '../machine/linkage-view.ts';
import {
  abortLinkagePlayback,
  renderLinkagePanelHtml,
  startLinkagePlayback,
  type LinkagePointRow
} from './linkage-panel.ts';

export interface MountLinkageOptions {
  /** 3D 场景的位姿入口；缺省直接读 window.__cadApplyLinkagePose。 */
  applyPose?: ((pose: unknown) => void) | undefined;
  /** 渲染错误文案（如主进程报错）时用。 */
  escapeHtml?: ((value: unknown) => string) | undefined;
}

const defaultEscape = (value: unknown): string =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

function poseApplier(options: MountLinkageOptions): ((pose: unknown) => void) | undefined {
  if (options.applyPose) return options.applyPose;
  const apply = (globalThis as { __cadApplyLinkagePose?: (pose: unknown) => void }).__cadApplyLinkagePose;
  return typeof apply === 'function' ? apply : undefined;
}

/**
 * 把主进程返回的 linkage 数据画进 `slot` 并接好播放。
 *
 * 返回 true 表示有可播放的帧（播放按钮已可用）；false 表示只有静态结论/步序，
 * 此时按钮保持禁用并给出原因 —— 不允许「点了没反应」。
 */
export function mountLinkagePanel(
  slot: HTMLElement,
  linkage: any,
  options: MountLinkageOptions = {}
): boolean {
  abortLinkagePlayback();
  const frames: any[] = Array.isArray(linkage?.frames) ? linkage.frames : [];
  const view = formatLinkageView(linkage);
  const points: LinkagePointRow[] = Array.isArray(linkage?.io?.points)
    ? linkage.io.points
    : [];
  const reason = frames.length === 0
    ? (linkage?.cycleMs ? '主进程没有返回帧（需 --linkage-frames）' : '方案缺循环时间，无法生成帧')
    : undefined;
  slot.innerHTML = renderLinkagePanelHtml(view, {
    canPlay: frames.length > 0,
    disabledReason: reason,
    points
  });
  const play = slot.querySelector<HTMLButtonElement>('[data-linkage-play]');
  const clock = slot.querySelector<HTMLElement>('[data-linkage-clock]');
  if (!play || !clock || frames.length === 0) return false;
  const total = Number(linkage?.cycleMs ?? 0);
  const apply = poseApplier(options);
  const pointRows = [...slot.querySelectorAll<HTMLElement>('[data-linkage-point]')];
  play.addEventListener('click', () => {
    play.disabled = true;
    startLinkagePlayback({
      frames,
      cycleMs: total,
      onSample: ({ tMs, stepNo, activeStepNos, activeIO, pose }) => {
        clock.textContent = `${Math.round(tMs)} / ${total} ms`;
        const active = new Set(activeStepNos ?? (stepNo === undefined ? [] : [stepNo]));
        slot.querySelectorAll<HTMLElement>('[data-linkage-step]').forEach((row) => {
          row.classList.toggle('is-active', active.has(Number(row.dataset.linkageStep)));
        });
        // 点位状态：当前帧里 ON 的点位加 is-on，其余保持灭灯（点位是离散状态，不插值）
        const onPoints = new Set<string>(Array.isArray(activeIO) ? activeIO : []);
        for (const row of pointRows) {
          row.classList.toggle('is-on', onPoints.has(String(row.dataset.linkagePoint ?? '')));
        }
        if (apply) apply(pose);
      },
      onDone: () => {
        play.disabled = false;
      }
    });
  });
  return true;
}

/** 统一渲染「联动不可用」错误块，避免两个入口写出两种文案。 */
export function renderLinkageError(slot: HTMLElement, message: unknown, options: MountLinkageOptions = {}): void {
  const escape = options.escapeHtml ?? defaultEscape;
  slot.innerHTML = `<div class="acp-linkage-error">联动不可用：${escape(message)}</div>`;
}
