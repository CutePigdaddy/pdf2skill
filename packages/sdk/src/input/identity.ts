import type { InputIdentity, InputKind, InputSourceIdentity } from '../types';
import { Pdf2SkillError } from '../errors';
import { validatePdfFull } from '../pdf/validator';

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function inspectBundleInput(
  name: string,
  sources: Array<{ name: string; bytes: Uint8Array }>,
): Promise<InputIdentity> {
  if (sources.length < 2) {
    throw new Pdf2SkillError(
      'INPUT_INVALID',
      '多 PDF 合集至少需要 2 份 PDF 文件',
      '请再添加至少 1 份 PDF 文件，或直接以单文件运行',
      'mineru',
    );
  }
  const sourceIdentities: InputSourceIdentity[] = [];
  for (const src of sources) {
    const issue = await validatePdfFull(src.bytes, src.name);
    if (issue) {
      throw new Pdf2SkillError(
        issue.code,
        `${src.name}: ${issue.message}`,
        issue.advice,
        'mineru',
      );
    }
    sourceIdentities.push({ name: src.name, sha256: await sha256Hex(src.bytes) });
  }
  const manifest = sourceIdentities.map((s) => `${s.name}\0${s.sha256}`).join('\n');
  const sha256 = await sha256Hex(new TextEncoder().encode(manifest));
  return { kind: 'pdf', name, sha256, sources: sourceIdentities };
}

export async function inspectInput(
  kind: InputKind,
  name: string,
  bytes: Uint8Array,
): Promise<InputIdentity> {
  if (kind === 'pdf') {
    const issue = await validatePdfFull(bytes, name);
    if (issue) {
      throw new Pdf2SkillError(issue.code, issue.message, issue.advice, 'mineru');
    }
  } else {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new Pdf2SkillError(
        'INPUT_ENCODING',
        'Markdown 输入不是有效的 UTF-8 文本',
        '请使用 UTF-8 编码的 Markdown 文件',
      );
    }
  }
  return { kind, name, sha256: await sha256Hex(bytes) };
}

export function sameInputIdentity(
  left: InputIdentity | undefined,
  right: InputIdentity | undefined,
): boolean {
  if (
    !left ||
    !right ||
    left.kind !== right.kind ||
    left.name !== right.name ||
    left.sha256 !== right.sha256
  ) {
    return false;
  }
  const ls = left.sources;
  const rs = right.sources;
  if (!ls && !rs) return true;
  if (!ls || !rs || ls.length !== rs.length) return false;
  for (let i = 0; i < ls.length; i++) {
    if (ls[i].name !== rs[i].name || ls[i].sha256 !== rs[i].sha256) return false;
  }
  return true;
}

export function assertInputIdentity(
  existing: InputIdentity | undefined,
  incoming: InputIdentity,
  opts: { restart: boolean; hasExistingWork: boolean },
): void {
  if (opts.restart) return;
  if (existing) {
    if (sameInputIdentity(existing, incoming)) return;
    throw new Pdf2SkillError(
      'JOB_INPUT_MISMATCH',
      `输入内容与任务 '${incoming.name}' 的已有 checkpoint 不匹配`,
      '请使用新的输出名称，或显式 restart 清空该任务后重跑',
    );
  }
  if (opts.hasExistingWork) {
    throw new Pdf2SkillError(
      'JOB_INPUT_UNVERIFIED',
      '已有任务缺少输入指纹，无法安全续跑',
      '请显式 restart 清空该任务后重跑',
    );
  }
}
