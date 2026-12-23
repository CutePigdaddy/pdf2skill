import { PDFDocument } from 'pdf-lib';
import { Pdf2SkillError } from '../errors';

export interface PdfMergeSource {
  name: string;
  bytes: Uint8Array;
}

/**
 * Merge multiple PDFs in order into a single downloadable PDF artifact.
 * Kept strictly independent from Stage 1 MinerU parsing (ADR 0001): callers
 * treat failures as non-fatal warnings so the Skill pipeline never blocks.
 */
export async function mergePdfBytes(sources: PdfMergeSource[]): Promise<Uint8Array> {
  if (sources.length === 0) {
    throw new Pdf2SkillError(
      'PDF_MERGE_ERROR',
      '没有可合并的 PDF 文件',
      '请至少选择两份 PDF 文件',
      'mineru',
    );
  }
  const merged = await PDFDocument.create();
  for (let i = 0; i < sources.length; i++) {
    const src = sources[i];
    let doc: PDFDocument;
    try {
      doc = await PDFDocument.load(src.bytes, {
        ignoreEncryption: true,
        throwOnInvalidObject: false,
      });
      if (doc.isEncrypted) {
        throw new Error('encrypted PDF');
      }
      const indices = doc.getPageIndices();
      const copied = await merged.copyPages(doc, indices);
      for (const page of copied) merged.addPage(page);
    } catch (e) {
      throw new Pdf2SkillError(
        'PDF_MERGE_ERROR',
        `合并 PDF 失败（第 ${i + 1} 份：${src.name}）`,
        '该文件可能存在特殊结构、加密或内存不足；主流程将继续生成 Skill',
        'mineru',
        e,
      );
    }
  }
  try {
    return new Uint8Array(await merged.save());
  } catch (e) {
    throw new Pdf2SkillError(
      'PDF_MERGE_ERROR',
      '保存合并后的 PDF 失败',
      '文件可能过大或浏览器内存不足；主流程将继续生成 Skill',
      'mineru',
      e,
    );
  }
}
