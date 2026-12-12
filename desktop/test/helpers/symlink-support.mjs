/**
 * 本机能不能建符号链接。
 *
 * Windows 上创建符号链接需要 SeCreateSymbolicLinkPrivilege（管理员）或「开发者模式」；
 * 普通账户下 symlinkSync 直接 EPERM。凡是靠软链构造攻击面的安全用例，
 * 在这类机器上没法执行——应当明确跳过并写明原因，而不是当成失败或悄悄放行。
 */
import { mkdtempSync, rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let cached;

export function symlinkSupported() {
  if (cached !== undefined) return cached;
  const root = mkdtempSync(join(tmpdir(), 'symlink-probe-'));
  try {
    const target = join(root, 'target.txt');
    const link = join(root, 'link.txt');
    writeFileSync(target, 'x', 'utf8');
    symlinkSync(target, link);
    cached = readFileSync(link, 'utf8') === 'x';
  } catch (error) {
    cached = !['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(String(error?.code));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  return cached;
}

export const SYMLINK_SKIP_REASON =
  '本机不能创建符号链接（Windows 需管理员或开发者模式，SeCreateSymbolicLinkPrivilege），软链攻击面用例无法执行';

/** 用例开头一行：不能建软链就跳过。 */
export function skipIfNoSymlink(t) {
  if (symlinkSupported()) return false;
  t.skip(SYMLINK_SKIP_REASON);
  return true;
}
