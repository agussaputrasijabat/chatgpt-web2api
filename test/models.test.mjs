import { describe, expect, test } from 'bun:test';
import { resolveModel } from '../src/config.mjs';
import { buildModelIds } from '../src/routes/models.mjs';
import { mapReasoningEffort } from '../src/openai/service.mjs';

const ctx = { config: { modelCatalog: ['auto', 'gpt-6-2', 'gpt-6-2-thinking'] } };

describe('model resolution', () => {
  test('maps dotted versions to upstream slugs', () => {
    expect(resolveModel('gpt-6.2')).toBe('gpt-6-2');
    expect(resolveModel('gpt-6.2-instant')).toBe('gpt-6-2-instant');
    expect(resolveModel('gpt-6.2-thinking')).toBe('gpt-6-2-thinking');
    expect(resolveModel('gpt-5.6')).toBe('gpt-5-6');
    expect(resolveModel('gpt-5.6-thinking')).toBe('gpt-5-6-thinking');
  });

  test('passes through known slugs', () => {
    expect(resolveModel('gpt-6-2')).toBe('gpt-6-2');
    expect(resolveModel('gpt-6-2-thinking')).toBe('gpt-6-2-thinking');
    expect(resolveModel('gpt-5-6')).toBe('gpt-5-6');
  });

  test('falls back to auto for unknown models', () => {
    expect(resolveModel('totally-unknown')).toBe('auto');
  });
});

describe('model catalog', () => {
  test('uses enabled versions from the upstream catalog', () => {
    const ids = buildModelIds(ctx, {
      default_model_slug: 'gpt-6-2',
      versions: [
        { enabled: true, slugs: ['gpt-6-2', 'gpt-6-2-instant', 'gpt-6-2-thinking'] },
        { enabled: true, slugs: ['gpt-6-instant', 'gpt-6-thinking'] },
        { enabled: false, slugs: ['gpt-old-disabled'] },
      ],
      models: [
        { slug: 'gpt-6', tags: [] },
        { slug: 'gpt-6-mini', tags: [] },
        { slug: 'hidden-one', tags: ['hidden'] },
      ],
    });

    expect(ids[0]).toBe('auto');
    expect(ids).toContain('gpt-6-2');
    expect(ids).toContain('gpt-6-2-thinking');
    expect(ids).toContain('gpt-6-thinking');
    expect(ids).toContain('gpt-6');
    expect(ids).not.toContain('gpt-old-disabled');
    expect(ids).not.toContain('hidden-one');
    expect(new Set(ids).size).toBe(ids.length);
  });

  test('falls back to the static catalog', () => {
    expect(buildModelIds(ctx, null)).toEqual(['auto', 'gpt-6-2', 'gpt-6-2-thinking']);
  });

  test('filters hidden slugs when only a flat model list is available', () => {
    const ids = buildModelIds(ctx, {
      models: [
        { slug: 'gpt-6-2', tags: [] },
        { slug: 'chatgpt_alpha_model_external_access_reserved_gate_13', tags: ['hidden'] },
        { slug: 'gpt-6', tags: ['history_off_approved'] },
      ],
    });
    expect(ids).toContain('gpt-6-2');
    expect(ids).toContain('gpt-6');
    expect(ids).not.toContain('chatgpt_alpha_model_external_access_reserved_gate_13');
  });
});

describe('reasoning effort', () => {
  test('maps openai effort to upstream thinking_effort', () => {
    expect(mapReasoningEffort('high')).toBe('extended');
    expect(mapReasoningEffort('medium')).toBe('standard');
    expect(mapReasoningEffort('standard')).toBe('standard');
    expect(mapReasoningEffort('low')).toBe('standard');
    expect(mapReasoningEffort('extended')).toBe('extended');
    expect(mapReasoningEffort(undefined)).toBeNull();
    expect(mapReasoningEffort('nonsense')).toBeNull();
  });
});
