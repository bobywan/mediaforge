import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiCache } from '../src/api/cache.js';
import { loadConfig } from '../src/config/env.js';
import { buildApp } from '../src/server/app.js';

describe('annulation du dernier renommage', () => {
  it('le journal survit au redémarrage ; annuler remet le nom et vide le journal', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'mf-undo-'));
    const dbFile = path.join(mkdtempSync(path.join(tmpdir(), 'mf-undo-db-')), 'mediaforge.db');
    mkdirSync(path.join(root, 'Films'));
    writeFileSync(path.join(root, 'Films/a.mkv'), 'x');
    const config = loadConfig({ LOG_LEVEL: 'silent', MEDIA_ROOT: root, SCAN_MIN_AGE_MINUTES: '0' });
    const start = () => buildApp({ config, cache: new ApiCache(dbFile) });

    let app = await start();
    expect((await app.inject({ url: '/api/rename/undo' })).json()).toEqual({ operations: [] });
    const ops = [{ from: 'Films/a.mkv', to: 'Films/A (2020).mkv' }];
    expect((await app.inject({ method: 'POST', url: '/api/rename/apply', payload: { operations: ops } })).json().results[0].status).toBe('renamed');
    await app.close();

    app = await start(); // redémarrage : le journal vient de la base
    const undo = (await app.inject({ url: '/api/rename/undo' })).json().operations;
    expect(undo).toEqual([{ from: 'Films/A (2020).mkv', to: 'Films/a.mkv' }]);
    // Un renommage sans succès ne remplace pas le journal.
    await app.inject({ method: 'POST', url: '/api/rename/apply', payload: { operations: [{ from: 'Films/absent.mkv', to: 'Films/b.mkv' }] } });
    expect((await app.inject({ url: '/api/rename/undo' })).json().operations).toEqual(undo);

    expect((await app.inject({ method: 'POST', url: '/api/rename/apply', payload: { operations: undo, undo: true } })).json().results[0].status).toBe('renamed');
    expect(existsSync(path.join(root, 'Films/a.mkv'))).toBe(true);
    expect((await app.inject({ url: '/api/rename/undo' })).json()).toEqual({ operations: [] });
    await app.close();
  });
});
