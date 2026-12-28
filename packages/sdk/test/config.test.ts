import { describe, expect, it } from 'vitest';
import { defaultConfig, validateConfig } from '../src/config';
import type { Pdf2SkillConfig } from '../src/types';

function baseConfig(): Pdf2SkillConfig {
  const cfg = defaultConfig();
  cfg.providers = {
    p: {
      base_url: 'https://api.example.com/v1',
      api_key_env: 'P_API_KEY',
      chunking_model: 'chunk-model',
      peeling_model: 'peel-model',
      skill_engine_model: 'skill-model',
    },
  };
  cfg.routers = { chunking: 'p', peeling: 'p', skillEngine: 'p' };
  return cfg;
}

describe('validateConfig stage models', () => {
  it('accepts a routed provider with all stage models', () => {
    expect(validateConfig(baseConfig())).toEqual([]);
  });

  it('rejects routing a stage to a provider with an empty model', () => {
    const cfg = baseConfig();
    cfg.providers.p.chunking_model = '';
    const issues = validateConfig(cfg);
    expect(issues).toContainEqual(expect.objectContaining({ code: 'MISSING_STAGE_MODEL' }));
    expect(issues.find((i) => i.code === 'MISSING_STAGE_MODEL')?.message).toContain(
      'chunking_model',
    );
  });

  it('ignores models of providers not routed to that stage', () => {
    const cfg = baseConfig();
    cfg.providers.muglike = {
      base_url: 'https://api.example.com/v1',
      api_key_env: 'MUG_API_KEY',
      chunking_model: '',
      peeling_model: 'peel-model',
      skill_engine_model: 'skill-model',
    };
    expect(validateConfig(cfg)).toEqual([]);
  });
});
