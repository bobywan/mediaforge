import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/env.js';

describe('loadConfig : anciennes variables', () => {
  it('ignore celles des fournisseurs retirés (une vieille .env ne bloque pas le démarrage)', () => {
    const env = { OMDB_API_KEY: 'k', OMDB_DAILY_LIMIT: 'abc', ANIDB_CLIENT: 'c', ANIDB_CLIENT_VERSION: '1' };
    expect(() => loadConfig(env)).not.toThrow();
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
