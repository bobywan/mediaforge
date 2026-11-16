import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/env.js';

describe('loadConfig : OMDB_DAILY_LIMIT', () => {
  it('vaut 1000 par défaut, y compris pour une variable vide', () => {
    expect(loadConfig({}).omdbDailyLimit).toBe(1000);
    expect(loadConfig({ OMDB_DAILY_LIMIT: '' }).omdbDailyLimit).toBe(1000);
  });

  it('est réglable', () => {
    expect(loadConfig({ OMDB_DAILY_LIMIT: '250' }).omdbDailyLimit).toBe(250);
  });

  it('refuse une valeur invalide', () => {
    for (const bad of ['0', '-5', 'abc', '1.5']) {
      expect(() => loadConfig({ OMDB_DAILY_LIMIT: bad })).toThrow(/OMDB_DAILY_LIMIT/);
    }
  });
});
