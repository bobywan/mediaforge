#!/usr/bin/env node
// Smoke test post-déploiement, LECTURE SEULE (GET uniquement) : node scripts/smoke.mjs [baseUrl] [--wait=5]
// FAIL (code de sortie 1) : service injoignable, réponse invalide, aucun fournisseur configuré, index indisponible.
// WARN : lastError récent, fournisseur configuré jamais OK, scan ancien, analyse sans progrès pendant l'attente.
// OLD : champ absent parce que le serveur tourne une ancienne version (signalé, jamais un échec).
const args = process.argv.slice(2);
const wait = Number(args.find((a) => a.startsWith('--wait='))?.slice(7) ?? 5);
const base = (args.find((a) => !a.startsWith('--')) ?? 'http://localhost:3010').replace(/\/+$/, '');
const HOUR = 3_600_000;

let failed = 0;
const say = (tag, msg) => {
  if (tag === 'FAIL') failed++;
  console.log(`[${tag.padEnd(4)}] ${msg}`);
};

async function get(path) {
  try {
    const res = await fetch(base + path, { signal: AbortSignal.timeout(10_000) });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      /* corps non JSON : json reste undefined */
    }
    return { status: res.status, json };
  } catch (err) {
    return { status: 0, json: undefined, error: err instanceof Error ? err.message : String(err) };
  }
}

const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));
const age = (ms) => (ms === null || ms === undefined ? 'jamais' : `il y a ${Math.round((Date.now() - ms) / 60_000)} min`);

console.log(`Smoke test ${base} (lecture seule)`);

// 1. health
const health = await get('/api/health');
if (health.status === 200 && health.json?.status === 'ok') say('OK', `health : version ${health.json.version ?? '?'}`);
else say('FAIL', `health : ${health.error ?? `HTTP ${health.status}`}`);

// 2. fournisseurs
const prov = await get('/api/providers');
if (prov.status !== 200 || !Array.isArray(prov.json)) say('FAIL', `providers : ${prov.error ?? `HTTP ${prov.status}`}`);
else {
  const configured = prov.json.filter((p) => p.configured);
  if (configured.length === 0) say('FAIL', 'providers : aucun fournisseur configuré');
  else say('OK', `providers : ${configured.map((p) => p.id).join(', ')} configuré(s) sur ${prov.json.length}`);
  for (const p of configured) {
    if (!('lastOkAt' in p)) say('OLD', `${p.id} : pas de diagnostic (ancienne version)`);
    else if (p.lastErrorAt && Date.now() - p.lastErrorAt < HOUR) say('WARN', `${p.id} : erreur ${age(p.lastErrorAt)} : ${p.lastError}`);
    else if (p.lastOkAt === null) say('WARN', `${p.id} : configuré mais jamais OK depuis le démarrage`);
    else say('OK', `${p.id} : dernier succès ${age(p.lastOkAt)}`);
  }
}

// 3. index (deux échantillons espacés si un run est en cours)
const st1 = await get('/api/index/status');
if (st1.status !== 200 || !st1.json?.counts) say('FAIL', `index/status : ${st1.error ?? `HTTP ${st1.status}`}${st1.status === 503 ? ' (index désactivé : pas de cache)' : ''}`);
else {
  const s = st1.json;
  const c = s.counts;
  say('OK', `index : ${Object.entries(c).map(([k, n]) => `${k} ${n}`).join(', ')}`);
  if (!('duplicate' in c)) say('OLD', "index : pas d'état duplicate (ancienne version)");
  if (!('lastError' in s)) say('OLD', 'index : pas de lastError (ancienne version)');
  else if (s.lastError) say('WARN', `index : dernière erreur : ${s.lastError}`);
  if (s.running) {
    await sleep(wait);
    const s2 = (await get('/api/index/status')).json;
    const p1 = s.counts.pending;
    const p2 = s2?.counts?.pending;
    if (s2 && (p2 < p1 || s2.done > s.done || !s2.running)) say('OK', `index : run en cours, pending ${p1} -> ${p2}${s2.running ? '' : ' (terminé)'}`);
    else say('WARN', `index : run en cours mais pending ${p1} -> ${p2} en ${wait} s (lot lent ou bloqué)`);
  } else if (s.lastRunAt === null) say('INFO', 'index : aucun scan depuis le démarrage');
  else {
    const old = Date.now() - s.lastRunAt > 24 * HOUR;
    say(old ? 'WARN' : 'OK', `index : dernier scan ${age(s.lastRunAt)}${old ? ' (> 24 h)' : ''}`);
    if (s.counts.pending > 0) say('WARN', `index : ${s.counts.pending} fichier(s) en attente hors run (fournisseur en panne ou SCAN_DRAIN=false ?)`);
  }
}

// 4. analyse : un seul appel, `after` très grand pour ne pas ramener les items
const an = await get('/api/analysis?after=999999999');
if (an.status !== 200 || typeof an.json?.running !== 'boolean') say('FAIL', `analysis : ${an.error ?? `HTTP ${an.status}`}`);
else say('OK', `analysis : running=${an.json.running}, ${an.json.done}/${an.json.total}${an.json.error ? `, erreur : ${an.json.error}` : ''}`);

console.log(failed ? `\nECHEC : ${failed} contrôle(s) critique(s)` : '\nOK : aucun contrôle critique en échec');
process.exit(failed ? 1 : 0);
