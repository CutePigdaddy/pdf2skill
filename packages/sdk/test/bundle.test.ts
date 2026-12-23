import { describe, it, expect, vi } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import JSZip from 'jszip';
import {
  Pdf2Skill,
  mergePdfBytes,
  inspectBundleInput,
  sameInputIdentity,
  combineBundleMarkdown,
  copyImagesWithCollisionHandling,
  rewriteImageRefs,
  CheckpointManager,
  Pdf2SkillError,
} from '../src';
import * as mergerModule from '../src/pdf/merger';
import type { LlmTransport } from '../src/stages/llmTransport';
import { mockOpfsRoot } from './helpers/mockOpfs';
import { ensureDir, fileExists, readBytes, readText, writeBytes } from '../src/storage/opfs';

async function makePdfBytes(pages = 1, label = 'doc'): Promise<Uint8Array<ArrayBuffer>> {
  const doc = await PDFDocument.create();
  doc.setTitle(label);
  for (let i = 0; i < pages; i++) {
    const page = doc.addPage([200, 200]);
    page.drawText(`${label}-${i + 1}`, { x: 20, y: 100 });
  }
  const saved = await doc.save();
  const out = new Uint8Array(new ArrayBuffer(saved.byteLength));
  out.set(saved);
  return out;
}

function makeLlm(): LlmTransport {
  return {
    async chat(prompt: string): Promise<string> {
      if (prompt.includes('document structure analyzer')) {
        return JSON.stringify({ chapter_splits: [3], toc_range: [], atomic_ranges: {} });
      }
      if (prompt.includes('curriculum designer')) {
        return 'Overview text.\n[METADATA_DESC: Bundle description]';
      }
      if (prompt.includes('kebab-case')) {
        return 'bundle-test-skill';
      }
      return 'bundle-tag';
    },
    parseJson(text: string): Record<string, unknown> {
      return JSON.parse(text);
    },
  };
}

describe('mergePdfBytes', () => {
  it('concatenates pages in order', async () => {
    const a = await makePdfBytes(2, 'A');
    const b = await makePdfBytes(1, 'B');
    const merged = await mergePdfBytes([
      { name: 'a.pdf', bytes: a },
      { name: 'b.pdf', bytes: b },
    ]);
    const doc = await PDFDocument.load(merged);
    expect(doc.getPageCount()).toBe(3);
  });

  it('throws PDF_MERGE_ERROR on corrupt PDF bytes', async () => {
    await expect(
      mergePdfBytes([{ name: 'bad.pdf', bytes: new TextEncoder().encode('%PDF-corrupt') }]),
    ).rejects.toMatchObject({ code: 'PDF_MERGE_ERROR' });
  });
});

describe('inspectBundleInput & order-sensitive identity', () => {
  it('treats reordered sources as different identities', async () => {
    const a = await makePdfBytes(1, 'A');
    const b = await makePdfBytes(1, 'B');
    const ab = await inspectBundleInput('bundle', [
      { name: 'a.pdf', bytes: a },
      { name: 'b.pdf', bytes: b },
    ]);
    const ba = await inspectBundleInput('bundle', [
      { name: 'b.pdf', bytes: b },
      { name: 'a.pdf', bytes: a },
    ]);
    expect(ab.sources?.length).toBe(2);
    expect(ab.sha256).not.toBe(ba.sha256);
    expect(sameInputIdentity(ab, ba)).toBe(false);
    expect(sameInputIdentity(ab, structuredClone(ab))).toBe(true);
  });
});

describe('combineBundleMarkdown & image collision handling', () => {
  it('adds H1 filename headers before every source including the first', () => {
    const combined = combineBundleMarkdown([
      { name: 'ch1.pdf', markdown: 'Alpha content.' },
      { name: 'ch2.pdf', markdown: 'Beta content.' },
    ]);
    expect(combined).toBe('# ch1\n\nAlpha content.\n\n---\n\n# ch2\n\nBeta content.');
  });

  it('prefixes colliding images with different bytes and rewrites only matching refs', async () => {
    const root = mockOpfsRoot();
    const srcA = await ensureDir(root, 'srcA');
    const srcB = await ensureDir(root, 'srcB');
    const dst = await ensureDir(root, 'images');

    await writeBytes(srcA, 'fig.png', new Uint8Array([1, 2, 3]));
    await writeBytes(srcA, 'same.png', new Uint8Array([9, 9, 9]));
    await copyImagesWithCollisionHandling(srcA, dst, '01');

    await writeBytes(srcB, 'fig.png', new Uint8Array([4, 5, 6]));
    await writeBytes(srcB, 'same.png', new Uint8Array([9, 9, 9]));
    const renames = await copyImagesWithCollisionHandling(srcB, dst, '02');

    expect(Array.from(renames.entries())).toEqual([['fig.png', '02_fig.png']]);
    expect(await fileExists(dst, 'fig.png')).toBe(true);
    expect(await fileExists(dst, '02_fig.png')).toBe(true);
    expect(Array.from(await readBytes(dst, '02_fig.png'))).toEqual([4, 5, 6]);
    expect(await fileExists(dst, '02_same.png')).toBe(false);

    const rewritten = rewriteImageRefs(
      '![a](images/fig.png) ![b](./images/same.png) ![c](images/fig.png.bak) ![d](https://example.com/images/fig.png) ![e](assets/images/fig.png) ![f](../images/fig.png) ![g](myimages/fig.png)',
      renames,
    );
    expect(rewritten).toBe(
      '![a](images/02_fig.png) ![b](./images/same.png) ![c](images/fig.png.bak) ![d](https://example.com/images/fig.png) ![e](assets/images/fig.png) ![f](../images/fig.png) ![g](myimages/fig.png)',
    );
  });

  it('rewrites overlapping image names in a single pass without chained double-rewrites', () => {
    const chained = new Map([
      ['a.png', 'b.png'],
      ['b.png', 'c.png'],
    ]);
    expect(
      rewriteImageRefs('![1](images/a.png) ![2](images/b.png)', chained),
    ).toBe('![1](images/b.png) ![2](images/c.png)');

    const prefixed = new Map([
      ['fig.png', '02_fig.png'],
      ['02_fig.png', '02_02_fig.png'],
    ]);
    expect(
      rewriteImageRefs('![1](images/fig.png) ![2](images/02_fig.png)', prefixed),
    ).toBe('![1](images/02_fig.png) ![2](images/02_02_fig.png)');
  });
});

describe('Pdf2Skill pdf-bundle pipeline', () => {
  it('parses each PDF, merges markdown & images, writes merged.pdf, and excludes merged.pdf from zips', async () => {
    const root = mockOpfsRoot();
    const pdfA = await makePdfBytes(1, 'Alpha');
    const pdfB = await makePdfBytes(2, 'Beta');
    const calls: string[] = [];

    const sdk = new Pdf2Skill({
      storageRoot: root,
      createLlm: makeLlm,
      createMineru: () => ({
        async process(_bytes, filename, dir) {
          calls.push(filename);
          const imgDir = await ensureDir(dir, 'images');
          // Deliberately emit the same image name with different bytes from both PDFs.
          await writeBytes(
            imgDir,
            'diagram.png',
            new Uint8Array(calls.length === 1 ? [1, 1] : [2, 2]),
          );
          return `## Section ${calls.length}\n\n![d](images/diagram.png)`;
        },
      }),
    });

    const result = await sdk.run(
      {
        kind: 'pdf-bundle',
        name: 'report.pdf',
        files: [
          { name: 'report.pdf', file: new File([pdfA], 'report.pdf', { type: 'application/pdf' }) },
          // Same filename, different content — must stay isolated in separate source dirs.
          { name: 'report.pdf', file: new File([pdfB], 'report.pdf', { type: 'application/pdf' }) },
        ],
      },
      { outputName: 'my-bundle' },
    );

    expect(calls).toEqual(['report.pdf', 'report.pdf']);
    expect(result.jobId).toBe('my-bundle');
    expect(result.hasMergedPdf).toBe(true);

    const jobRoot = await ensureDir(await ensureDir(root, 'jobs'), 'my-bundle');
    const fullMd = await readText(jobRoot, 'full.md');
    expect(fullMd).toContain('# report\n\n## Section 1');
    expect(fullMd).toContain('---\n\n# report\n\n## Section 2');
    expect(fullMd).toContain('images/diagram.png');
    expect(fullMd).toContain('images/02_diagram.png');

    // listJobs reports hasMergedPdf
    const [summary] = await sdk.listJobs();
    expect(summary.hasMergedPdf).toBe(true);
    expect(summary.resumable).toBe(true);

    // exportMergedPdf returns the 3-page PDF
    const merged = await sdk.exportMergedPdf('my-bundle');
    expect(merged.filename).toBe('my-bundle-merged.pdf');
    const mergedDoc = await PDFDocument.load(await merged.blob.arrayBuffer());
    expect(mergedDoc.getPageCount()).toBe(3);

    // Output tree shows merged.pdf, but both zips omit it.
    const tree = await sdk.listOutputTree('my-bundle');
    expect((tree.children ?? []).map((c) => c.name)).toContain('merged.pdf');

    const fullZip = await JSZip.loadAsync(await sdk.exportZip('my-bundle'));
    expect(Object.keys(fullZip.files)).not.toContain('merged.pdf');

    const skillZip = await JSZip.loadAsync((await sdk.exportSkillZip('my-bundle')).blob);
    expect(Object.keys(skillZip.files)).not.toContain('merged.pdf');
  });

  it('resumes Stage 1 from the failed Source PDF without re-parsing completed ones', async () => {
    const root = mockOpfsRoot();
    const pdfA = await makePdfBytes(1, 'A');
    const pdfB = await makePdfBytes(1, 'B');
    const inputBundle = {
      kind: 'pdf-bundle' as const,
      name: 'a.pdf',
      files: [
        { name: 'a.pdf', file: new File([pdfA], 'a.pdf', { type: 'application/pdf' }) },
        { name: 'b.pdf', file: new File([pdfB], 'b.pdf', { type: 'application/pdf' }) },
      ],
    };

    const firstAttempt: string[] = [];
    const sdk1 = new Pdf2Skill({
      storageRoot: root,
      createLlm: makeLlm,
      createMineru: () => ({
        async process(_bytes, filename) {
          firstAttempt.push(filename);
          if (filename === 'b.pdf') {
            throw new Pdf2SkillError('MINERU_API', 'Simulated failure', 'retry', 'mineru');
          }
          return 'Content A';
        },
      }),
    });

    await expect(sdk1.run(inputBundle, { outputName: 'resume-bundle' })).rejects.toMatchObject({
      code: 'MINERU_API',
    });
    expect(firstAttempt).toEqual(['a.pdf', 'b.pdf']);

    // Verify partial Stage 1 progress was persisted without marking pdf_conversion done.
    const jobRoot = await ensureDir(await ensureDir(root, 'jobs'), 'resume-bundle');
    const cp = new CheckpointManager(jobRoot);
    await cp.load();
    expect(cp.isStageCompleted('pdf_conversion')).toBe(false);
    expect(
      (cp.getStageData('pdf_conversion') as { completed_sources: unknown[] }).completed_sources
        .length,
    ).toBe(1);

    // Second run must skip a.pdf and only parse b.pdf.
    const secondAttempt: string[] = [];
    const sdk2 = new Pdf2Skill({
      storageRoot: root,
      createLlm: makeLlm,
      createMineru: () => ({
        async process(_bytes, filename) {
          secondAttempt.push(filename);
          return 'Content B';
        },
      }),
    });
    const res = await sdk2.run(inputBundle, { outputName: 'resume-bundle' });
    expect(secondAttempt).toEqual(['b.pdf']);
    expect(res.referenceCount).toBeGreaterThan(0);

    // Reordering with the same outputName must fail with JOB_INPUT_MISMATCH.
    await expect(
      sdk2.run(
        {
          kind: 'pdf-bundle',
          name: 'b.pdf',
          files: [
            { name: 'b.pdf', file: new File([pdfB], 'b.pdf', { type: 'application/pdf' }) },
            { name: 'a.pdf', file: new File([pdfA], 'a.pdf', { type: 'application/pdf' }) },
          ],
        },
        { outputName: 'resume-bundle' },
      ),
    ).rejects.toMatchObject({ code: 'JOB_INPUT_MISMATCH' });
  });

  it('continues generating the Skill even when merged.pdf creation fails', async () => {
    const spy = vi
      .spyOn(mergerModule, 'mergePdfBytes')
      .mockRejectedValueOnce(new Pdf2SkillError('PDF_MERGE_ERROR', 'OOM', 'retry', 'mineru'));
    try {
      const root = mockOpfsRoot();
      const pdfA = await makePdfBytes(1, 'A');
      const pdfB = await makePdfBytes(1, 'B');
      const sdk = new Pdf2Skill({
        storageRoot: root,
        createLlm: makeLlm,
        createMineru: () => ({
          async process(_bytes, filename) {
            return `Body for ${filename}`;
          },
        }),
      });
      const result = await sdk.run(
        {
          kind: 'pdf-bundle',
          name: 'a.pdf',
          files: [
            { name: 'a.pdf', file: new File([pdfA], 'a.pdf', { type: 'application/pdf' }) },
            { name: 'b.pdf', file: new File([pdfB], 'b.pdf', { type: 'application/pdf' }) },
          ],
        },
        { outputName: 'no-merge-bundle' },
      );
      expect(result.hasMergedPdf).toBe(false);
      expect(result.mergedPdfError).toContain('OOM');
      const [summary] = await sdk.listJobs();
      expect(summary.mergedPdfError).toContain('OOM');
      await expect(sdk.exportMergedPdf('no-merge-bundle')).rejects.toMatchObject({
        code: 'MERGED_PDF_NOT_FOUND',
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('uses outputName as bookTitle when provided', async () => {
    const root = mockOpfsRoot();
    const pdfA = await makePdfBytes(1, 'A');
    const pdfB = await makePdfBytes(1, 'B');
    const summaryPrompts: string[] = [];

    const sdk = new Pdf2Skill({
      storageRoot: root,
      createLlm: () => {
        const base = makeLlm();
        return {
          async chat(prompt: string): Promise<string> {
            if (prompt.includes('curriculum designer')) {
              summaryPrompts.push(prompt);
            }
            return base.chat(prompt);
          },
          parseJson: (text: string) => base.parseJson(text),
        };
      },
      createMineru: () => ({
        async process(_bytes, filename) {
          return `Body for ${filename}`;
        },
      }),
    });

    await sdk.run(
      {
        kind: 'pdf-bundle',
        name: 'report.pdf',
        files: [
          { name: 'report.pdf', file: new File([pdfA], 'report.pdf', { type: 'application/pdf' }) },
          { name: 'appendix.pdf', file: new File([pdfB], 'appendix.pdf', { type: 'application/pdf' }) },
        ],
      },
      { outputName: 'custom-book-title' },
    );

    expect(summaryPrompts.length).toBeGreaterThan(0);
    expect(summaryPrompts[0]).toContain('custom-book-title');
  });
});
