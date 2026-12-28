import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { mineruError } from '../src/mineru/errors';

/**
 * Replays the fixture generated from Python's MinerUAPIError.ERROR_MAP and
 * _raise_mineru_error routing (fixtures/gen_mineru_errors_fixture.py).
 * Exact zh message AND advice are asserted so the two language maps cannot
 * drift silently.
 */

interface Case {
  code: string;
  zh: string;
  advice: string;
  family: string;
}

const fixture = JSON.parse(
  readFileSync(
    fileURLToPath(new URL('./fixtures/mineru_error_parity.json', import.meta.url)),
    'utf-8',
  ),
) as { cases: Case[] };

describe('mineruError code mapping parity', () => {
  it('fixture is populated', () => {
    expect(fixture.cases.length).toBeGreaterThanOrEqual(20);
  });

  it.each(fixture.cases)('code $code → $family with exact zh/advice', (c) => {
    const err = mineruError(c.code, 'raw api msg');
    expect(err.code).toBe(c.family);
    expect(err.message).toBe(c.zh);
    expect(err.advice).toBe(c.advice);
    expect(err.message).not.toContain('未知错误');
  });

  it('falls back to API family with raw message for unknown codes', () => {
    const err = mineruError('ZZZ_UNKNOWN', 'raw api msg');
    expect(err.code).toBe('MINERU_API');
    expect(err.message).toBe('raw api msg');
    expect(err.advice).toBe('请稍后重试或检查配置');
  });

  it('stringifies numeric error codes', () => {
    const err = mineruError(-60018, 'raw');
    expect(err.code).toBe('MINERU_QUOTA');
    expect(err.message).toBe('每日配额已用完');
  });

  it('routes -NO_TOKEN to the auth family', () => {
    const err = mineruError('-NO_TOKEN', 'missing');
    expect(err.code).toBe('MINERU_AUTH');
    expect(err.message).toBe('API Key 未设置');
  });
});
