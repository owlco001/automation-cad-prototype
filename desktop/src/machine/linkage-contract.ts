// 联动的**几何合同**校验：新机型族能不能直接播放，由这里判定，而不是靠人肉记忆。
//
// 为什么需要它：联动管线（时间线 → 帧 → 位姿 → 点位面板）早就通用了，但「一台新机型
// 的几何够不够格进这条管线」以前没有机器可查的门槛 —— 少一个 partId、把中文标签塞进
// points、两个轴抢同一个 id，都要等到现场点「播放」才发现（甚至发现不了）。
//
// 判据分两级：
//   - error：几何自相矛盾，**必须**修建造器（拿不到可解释的动作）；
//   - warning：能播但残缺（没有运动轴、只有说明没有 IO 点位），允许存在但要显式报出来。
//
// 纯函数：不读文件、不碰 DOM、不依赖 config 之外的运行时状态。

import type { MachineConfig } from './validate.ts';
import type { MachineGeometry } from './geometry.ts';

export type LinkageIssueSeverity = 'error' | 'warning';

export interface LinkageIssue {
  code: string;
  severity: LinkageIssueSeverity;
  message: string;
}

export interface LinkageValidation {
  ok: boolean;
  issues: LinkageIssue[];
  errors: LinkageIssue[];
  warnings: LinkageIssue[];
}

/** 点位名里出现中文 → 说明有人把人工说明当点位写（缓存塔踩过一次）。 */
const LABEL_LIKE_POINT = /[\u3400-\u9fff]/;

function pointValues(axis: MachineGeometry['moving'][number]): string[] {
  const points = axis.points ?? {};
  return [points.extend, points.retract, points.grip, points.point]
    .filter((value): value is string => typeof value === 'string' && value !== '');
}

function labelValues(axis: MachineGeometry['moving'][number]): string[] {
  const labels = axis.labels ?? {};
  return [labels.extend, labels.retract, labels.grip]
    .filter((value): value is string => typeof value === 'string' && value !== '');
}

/**
 * 校验「几何 + config」是否满足联动合同。
 *
 * `config` 可选：只做几何自洽检查时可以不传；传了也不在这里判断点位是否进 PLC 点位表
 * （那是 io-map 的职责，由 linkage-document 统一算）。
 */
export function validateLinkageGeometry(input: {
  geometry: MachineGeometry;
  config?: MachineConfig | undefined;
}): LinkageValidation {
  const issues: LinkageIssue[] = [];
  const geometry = input.geometry;
  const parts = Array.isArray(geometry.parts) ? geometry.parts : [];
  const ids = new Set(parts.map((part) => String(part?.id ?? '')).filter(Boolean));

  if (parts.length === 0) {
    issues.push({ code: 'NO_PARTS', severity: 'error', message: '几何里没有任何零件：无从建立联动' });
  }

  const axes = Array.isArray(geometry.moving) ? geometry.moving : [];
  if (axes.length === 0) {
    issues.push({
      code: 'NO_MOTION',
      severity: 'warning',
      message: '该机型没有任何运动轴：联动只能静态展示（若确实没有动作机构，这是正常结果）'
    });
  }

  const seenAxisIds = new Set<string>();
  for (const axis of axes) {
    const axisId = String(axis?.actuatorId ?? '');
    if (!axisId) {
      issues.push({ code: 'AXIS_WITHOUT_ID', severity: 'error', message: '存在没有 actuatorId 的运动轴：无法与 PLC/步序对账' });
      continue;
    }
    if (seenAxisIds.has(axisId)) {
      issues.push({
        code: 'AXIS_DUPLICATE_ID',
        severity: 'error',
        message: `运动轴 ${axisId} 重复：同一轴身份出现两次会让步序/点位对不上`
      });
    }
    seenAxisIds.add(axisId);

    const partIds = Array.isArray(axis.partIds) ? axis.partIds : [];
    if (partIds.length === 0) {
      issues.push({ code: 'AXIS_WITHOUT_PARTS', severity: 'error', message: `运动轴 ${axisId} 没有随动零件：播放时不会动任何东西` });
    }
    const unknown = partIds.filter((id) => !ids.has(String(id)));
    if (unknown.length > 0) {
      issues.push({
        code: 'AXIS_UNKNOWN_PART',
        severity: 'error',
        message: `运动轴 ${axisId} 引用了几何里不存在的零件（${unknown.slice(0, 3).join('、')}${unknown.length > 3 ? ' 等' : ''}）：位姿会写不到任何网格上`
      });
    }

    const points = pointValues(axis);
    const labels = labelValues(axis);
    if (points.length === 0 && labels.length === 0 && typeof axis.point !== 'string') {
      issues.push({
        code: 'AXIS_WITHOUT_POINTS_OR_LABELS',
        severity: 'error',
        message: `运动轴 ${axisId} 既没有点位也没有说明：无法解释这一步在做什么`
      });
    }
    const labelLike = points.filter((point) => LABEL_LIKE_POINT.test(point));
    if (labelLike.length > 0) {
      issues.push({
        code: 'POINT_HAS_LABEL_TEXT',
        severity: 'error',
        message: `运动轴 ${axisId} 的 points 里出现中文说明（${labelLike.slice(0, 2).join('、')}）：point 必须是 IO 点号，人工说明请放 labels`
      });
    }
    if (points.length === 0 && labels.length > 0) {
      issues.push({
        code: 'AXIS_LABELS_WITHOUT_IO',
        severity: 'warning',
        message: `运动轴 ${axisId} 只有说明没有 IO 点位：能播但 PLC 侧不会有点位（若该轴确实无 IO，请忽略）`
      });
    }
    if (partIds.length > 0 && !Number.isFinite(axis.strokeMm) && axis.kind !== 'rotary') {
      issues.push({
        code: 'AXIS_WITHOUT_STROKE',
        severity: 'error',
        message: `运动轴 ${axisId} 缺少有效行程（strokeMm）：动作幅度无法确定`
      });
    }
    if (axis.kind === 'rotary' && !Number.isFinite(axis.rangeDeg)) {
      issues.push({ code: 'AXIS_WITHOUT_RANGE', severity: 'error', message: `旋转轴 ${axisId} 缺少有效转角（rangeDeg）` });
    }
  }

  const errors = issues.filter((issue) => issue.severity === 'error');
  const warnings = issues.filter((issue) => issue.severity === 'warning');
  return { ok: errors.length === 0, issues, errors, warnings };
}

/** 把 error 列表压成一行可读文案（异常信息里要能直接看到缺口码）。 */
export function describeLinkageErrors(validation: LinkageValidation): string {
  return validation.errors.map((issue) => `${issue.code}: ${issue.message}`).join('；');
}
