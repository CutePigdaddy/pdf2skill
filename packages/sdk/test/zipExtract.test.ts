import { describe, expect, it } from 'vitest';
import { extractMineruZip, parseJsonErrorBody } from '../src/mineru/zipExtract';
import { Pdf2SkillError } from '../src/errors';

const encode = (body: string | object): Uint8Array =>
  new TextEncoder().encode(typeof body === 'string' ? body : JSON.stringify(body));

describe('parseJsonErrorBody', () => {
  it('returns the error from a FastAPI detail-wrapped envelope', () => {
    const bytes = encode({
      detail: { ok: false, error: { code: 'MINERU_DOWNLOAD', message: '下载失败', advice: '请重试' } },
    });
    expect(parseJsonErrorBody(bytes)).toEqual({
      code: 'MINERU_DOWNLOAD',
      message: '下载失败',
      advice: '请重试',
    });
  });

  it('returns the error from a bare envelope', () => {
    const bytes = encode({ ok: false, error: { code: 'MINERU_CONNECT', message: '连不上' } });
    expect(parseJsonErrorBody(bytes)).toEqual({ code: 'MINERU_CONNECT', message: '连不上' });
  });

  it('ignores JSON bodies that are not errors', () => {
    expect(parseJsonErrorBody(encode({ ok: true }))).toBeNull();
    expect(parseJsonErrorBody(encode({ detail: 'invalid batch_id' }))).toBeNull();
  });

  it('returns null for real ZIP bytes', () => {
    expect(parseJsonErrorBody(new Uint8Array([0x50, 0x4b, 0x03, 0x04]))).toBeNull();
  });

  it('finds errors in envelopes larger than the sniff window', () => {
    const message = 'x'.repeat(600);
    const bytes = encode({ ok: false, error: { code: 'BIG', message } });
    expect(parseJsonErrorBody(bytes)).toEqual({ code: 'BIG', message });
  });

  it('finds the error when the sniff window ends inside the JSON body', () => {
    // Envelope > 512 bytes whose 512-byte prefix happens to end with '}'.
    // The prefix alone is not valid JSON; the full body is.
    const prefix = '{"ok":false,"error":{"code":"EDGE","message":"';
    const message = 'a'.repeat(512 - prefix.length - 1) + '}' + 'z'.repeat(16);
    const bytes = encode(prefix + message + '"},"pad":"' + 'b'.repeat(32) + '"}');
    expect(bytes.length).toBeGreaterThan(512);
    expect(parseJsonErrorBody(bytes)?.code).toBe('EDGE');
  });
});

describe('extractMineruZip', () => {
  it('wraps invalid ZIP bytes in a readable MINERU_RESULT_INVALID error', async () => {
    const notAZip = new TextEncoder().encode('this is not a zip file');
    const err = await extractMineruZip(notAZip, {} as FileSystemDirectoryHandle).catch((e) => e);
    expect(err).toBeInstanceOf(Pdf2SkillError);
    expect((err as Pdf2SkillError).code).toBe('MINERU_RESULT_INVALID');
  });
});
