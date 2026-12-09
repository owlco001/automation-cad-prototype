// 未签名预览包的 Release 资产守卫。
//
// 约定（老王 2026-12-09 拍板，不是可选项）：**未签名预览包只传 exe（+ 便携 zip）**。
// `latest.yml` / `*.blockmap` 是 electron-updater 的“可自动更新到这一版”的钥匙——
// 一旦跟着未签名包一起挂到 Release 上，就等于允许老用户被推到未签名版本。
//
// 事故背景：`windows.yml` 的发布步骤原本用一条 `files:` 通吃两种通道，只在
// `prerelease:` 上区分签名与否，于是 v0.6.6（未签名预览）把 latest.yml / blockmap /
// builder-debug.yml 一起传了上去，只能事后手工删。
//
// 本文件只认「真正会被 action 读到的 `files:` 列表」，不认步骤名、不认注释：
// 注释里写着“不传 yml”而 `files:` 里照样有 `*.yml`，恰恰是最容易蒙混过关的形状。
//
// 断言：
//   1. 发布到 GitHub Release 的步骤按 `signed` 分出两条（未签名 / 已签名），缺一条 → 红；
//   2. 未签名那条的 `files:` 里**没有任何** `*.yml` / `*.blockmap`；
//   3. 未签名那条的 `prerelease:` 必须是字面 `true`（否则未签名包会被当正式版）；
//   4. 已签名那条仍保留 `*.yml` 与 `*.blockmap`（别把规则反向误伤自动更新）；
//   5. 两条都必须传 exe（否则“只传 exe”退化成“什么都不传”）。

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const here = import.meta.dirname;
const workflow = readFileSync(resolve(here, '..', '..', '..', '.github', 'workflows', 'windows.yml'), 'utf8');

/** 取出所有 `- name: ...` 步骤块（缩进 6 空格起），按 YAML 结构切段。 */
function steps() {
  const lines = workflow.split('\n');
  const starts = [];
  lines.forEach((line, index) => {
    if (/^ {6}- (?:name|uses):/.test(line)) starts.push(index);
  });
  return starts.map((start, i) => ({
    body: lines.slice(start, starts[i + 1] ?? lines.length).join('\n'),
    line: start + 1
  }));
}

/** 只要发布到 GitHub Release 的步骤。 */
function releaseSteps() {
  return steps().filter((step) => /uses: softprops\/action-gh-release/.test(step.body));
}

/** 读 `files: |` 块里的每一行（去掉缩进与尾部注释）。 */
function filesList(step) {
  const lines = step.body.split('\n');
  const index = lines.findIndex((line) => /^\s+files: \|\s*$/.test(line));
  if (index === -1) return [];
  const indent = lines[index].match(/^\s*/)[0].length;
  const out = [];
  for (const line of lines.slice(index + 1)) {
    if (!line.trim()) continue;
    const lineIndent = line.match(/^\s*/)[0].length;
    if (lineIndent <= indent) break;
    out.push(line.trim());
  }
  return out;
}

const releases = releaseSteps();
const unsigned = releases.filter((step) => /signed != 'true'/.test(step.body));
const signed = releases.filter((step) => /signed == 'true'/.test(step.body));

test('Release 发布步骤按 signed 分成两条（未签名 / 已签名）', () => {
  assert.equal(releases.length, 2, `应只有两条 release 上传步骤，实际 ${releases.length} 条（第 ${releases.map((s) => s.line).join('/')} 行）`);
  assert.equal(unsigned.length, 1, '缺少 `signed != \'true\'`（未签名预览）那条');
  assert.equal(signed.length, 1, '缺少 `signed == \'true\'`（已签名）那条');
});

test('未签名预览只传 exe 与便携 zip：不出现 *.yml / *.blockmap', () => {
  const files = filesList(unsigned[0]);
  assert.ok(files.length > 0, '未签名那条没有 files 列表');
  const leaked = files.filter((entry) => /\.ya?ml$|\.blockmap$/.test(entry));
  assert.deepEqual(leaked, [], `未签名预览不许上传更新元数据，实际包含：${leaked.join(', ')}`);
  assert.ok(files.some((entry) => /\.exe$/.test(entry)), '未签名那条必须传 exe');
  assert.ok(files.some((entry) => /Portable-\*\.zip$/.test(entry)), '未签名那条必须传便携 zip');
});

test('未签名那条必须硬写 prerelease: true', () => {
  assert.match(unsigned[0].body, /^\s+prerelease: true\s*$/m, '未签名预览必须字面 prerelease: true，不能靠表达式兜底');
});

test('已签名那条仍带更新元数据（规则不许反向误伤自动更新）', () => {
  const files = filesList(signed[0]);
  assert.ok(files.some((entry) => /\.ya?ml$/.test(entry)), '已签名那条丢了 *.yml：自动更新会失效');
  assert.ok(files.some((entry) => /\.blockmap$/.test(entry)), '已签名那条丢了 *.blockmap：差分包会失效');
  assert.ok(files.some((entry) => /\.exe$/.test(entry)), '已签名那条必须传 exe');
});
