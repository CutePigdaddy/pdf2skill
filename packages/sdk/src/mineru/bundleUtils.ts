import { fileExists, readBytes, writeBytes } from '../storage/opfs';

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Rewrite Markdown/HTML references to `images/<oldName>` into `images/<newName>`
 * without touching unrelated text or already-unique filenames.
 */
export function rewriteImageRefs(
  markdown: string,
  renames: Map<string, string>,
): string {
  if (renames.size === 0) return markdown;
  const keys = Array.from(renames.keys())
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp);
  // Single-pass alternation prevents chained double-rewrites when a rename
  // target matches another rename key.
  const pattern = new RegExp(
    `(^|["'(\\s<])((?:\\.\\/)?images\\/)(${keys.join('|')})(?=[)"'\\s>#?]|$)`,
    'g',
  );
  return markdown.replace(pattern, (_match, lead: string, prefix: string, name: string) => {
    const target = renames.get(name);
    return target !== undefined ? `${lead}${prefix}${target}` : `${lead}${prefix}${name}`;
  });
}

/**
 * Copy extracted images from one source PDF directory into the shared
 * `jobRoot/images/` directory. If a filename already exists with different
 * content, prefix it with `<prefix>_` (and increment if needed) and return
 * the rename map so the caller can rewrite that PDF's Markdown links.
 */
export async function copyImagesWithCollisionHandling(
  srcImgDir: FileSystemDirectoryHandle,
  dstImgDir: FileSystemDirectoryHandle,
  prefix: string,
): Promise<Map<string, string>> {
  const renames = new Map<string, string>();
  for await (const [name, handle] of srcImgDir) {
    if (handle.kind !== 'file') continue;
    const srcFile = await (handle as FileSystemFileHandle).getFile();
    const srcBytes = new Uint8Array(await srcFile.arrayBuffer());

    let targetName = name;
    if (await fileExists(dstImgDir, targetName)) {
      const existingBytes = await readBytes(dstImgDir, targetName);
      if (bytesEqual(existingBytes, srcBytes)) {
        // Identical content already present — keep original reference untouched.
        continue;
      }
      targetName = `${prefix}_${name}`;
      let counter = 2;
      while (await fileExists(dstImgDir, targetName)) {
        const candidateBytes = await readBytes(dstImgDir, targetName);
        if (bytesEqual(candidateBytes, srcBytes)) {
          renames.set(name, targetName);
          targetName = '';
          break;
        }
        targetName = `${prefix}_${counter}_${name}`;
        counter++;
      }
      if (!targetName) continue;
      renames.set(name, targetName);
    }
    await writeBytes(dstImgDir, targetName, srcBytes);
  }
  return renames;
}

/**
 * Concatenate per-PDF Markdown documents with explicit H1 filename boundaries
 * (ADR 0001 / Q8). Single-PDF runs must NOT call this helper.
 */
export function combineBundleMarkdown(
  sources: Array<{ name: string; markdown: string }>,
): string {
  return sources
    .map((src, idx) => {
      const title = src.name.replace(/\.[^.]*$/, '') || src.name;
      const body = src.markdown.trim();
      const header = `# ${title}\n\n`;
      return (idx > 0 ? '\n\n---\n\n' : '') + header + body;
    })
    .join('');
}
