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

describe('loadConfig : SCAN_MIN_AGE_MINUTES', () => {
  it('vaut 10 par défaut, y compris pour une variable vide ; 0 désactive', () => {
    expect(loadConfig({}).scanMinAgeMinutes).toBe(10);
    expect(loadConfig({ SCAN_MIN_AGE_MINUTES: '' }).scanMinAgeMinutes).toBe(10);
    expect(loadConfig({ SCAN_MIN_AGE_MINUTES: '0' }).scanMinAgeMinutes).toBe(0);
    expect(loadConfig({ SCAN_MIN_AGE_MINUTES: '30' }).scanMinAgeMinutes).toBe(30);
  });

  it('refuse une valeur invalide', () => {
    for (const bad of ['-1', 'abc', '1.5', '100000']) {
      expect(() => loadConfig({ SCAN_MIN_AGE_MINUTES: bad })).toThrow(/SCAN_MIN_AGE_MINUTES/);
    }
  });
});
