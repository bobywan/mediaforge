import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { normalizeTitle, titleSimilarity } from '../core/matcher.js';
import type { MediaKind } from '../core/types.js';
import { HttpError } from '../utils/http.js';
import { ProviderNotConfiguredError, type MediaMatch, type MetadataProvider, type SearchQuery } from './provider.js';

export interface AnidbOptions {
  /** Nom du client enregistré sur anidb.net ; sans lui, le fournisseur est désactivé. */
  client?: string | undefined;
  clientVersion?: string | undefined;
  /** Dossier de données (celui du cache SQLite) : le dump y est stocké, nulle part ailleurs. */
  dataDir?: string | undefined;
  url?: string;
  fetch?: typeof fetch;
  now?: () => number;
}

/** Dump officiel des titres (mis à jour une fois par jour côté AniDB). Format : `aid|type|langue|titre`. */
export const DUMP_URL = 'http://anidb.net/api/anime-titles.dat.gz';

const DAY_MS = 24 * 3600_000;
/** Délai avant une nouvelle tentative après un échec ; un 4xx (ban, accès refusé) attend un jour entier. */
const RETRY_AFTER_ERROR_MS = 6 * 3600_000;
const MIN_SCORE = 0.5;
const MAX_RESULTS = 10;
const MAX_DUMP_BYTES = 100 * 1024 * 1024;

interface AnidbTitle {
  id: string;
  /** Titre principal (type 1). */
  main: string;
  names: { raw: string; norm: string }[];
}

/** Lignes `aid|type|langue|titre` ; les commentaires (#) et les lignes cassées sont ignorés. */
export function parseTitles(text: string): AnidbTitle[] {
  const byId = new Map<string, AnidbTitle>();
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const parts = line.replace(/\r$/, '').split('|');
    const [id, type] = parts;
    const raw = parts.slice(3).join('|').trim(); // le titre peut contenir « | »
    if (!id || !/^\d+$/.test(id) || !raw || !type) continue;
    let entry = byId.get(id);
    if (!entry) byId.set(id, (entry = { id, main: raw, names: [] }));
    if (type === '1') entry.main = raw;
    entry.names.push({ raw, norm: normalizeTitle(raw) });
  }
  return [...byId.values()];
}

/** shortcut: parcours linéaire des ~30 000 séries à chaque recherche (résultats mis en cache 30 j par CachedProvider) ; indexer par bigrammes si c'est trop lent. */
export class AnidbProvider implements MetadataProvider {
  readonly id = 'anidb' as const;
  readonly label = 'AniDB';
  private titles: AnidbTitle[] | undefined;
  private titlesMtime = 0;
  private loading: Promise<AnidbTitle[]> | undefined;

  constructor(private readonly options: AnidbOptions = {}) {}

  isConfigured(): boolean {
    return Boolean(this.options.client?.trim());
  }

  supports(kind: MediaKind): boolean {
    return kind === 'anime';
  }

  async search(query: SearchQuery): Promise<MediaMatch[]> {
    if (!this.isConfigured()) throw new ProviderNotConfiguredError(this.label);
    const q = normalizeTitle(query.title);
    if (!q) return [];
    this.loading ??= this.load().finally(() => (this.loading = undefined));
    const titles = await this.loading;

    // Filtre sans perte : Dice ≤ 2 × (positions du nom dont le bigramme est dans la requête) / (bigrammes des deux).
    const grams = new Set<string>();
    for (let i = 0; i < q.length - 1; i++) grams.add(q.slice(i, i + 2));
    const maybeSimilar = (name: string): boolean => {
      let hits = 0;
      for (let i = 0; i < name.length - 1; i++) if (grams.has(name.slice(i, i + 2))) hits++;
      return !(2 * hits / (q.length + name.length - 2) < MIN_SCORE); // 0/0 (titres d'un caractère) : on laisse passer
    };

    const scored: { entry: AnidbTitle; alias: string; score: number }[] = [];
    for (const entry of titles) {
      let best = { alias: entry.main, score: 0 };
      for (const n of entry.names) {
        if (!maybeSimilar(n.norm)) continue;
        const score = titleSimilarity(q, n.norm);
        if (score > best.score) best = { alias: n.raw, score };
      }
      if (best.score >= MIN_SCORE) scored.push({ entry, ...best });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, MAX_RESULTS).map(({ entry, alias }) => {
      const match: MediaMatch = { provider: 'anidb', id: entry.id, title: entry.main, type: 'series' };
      // Le matcher compare title et originalTitle : on y met l'alias trouvé pour que « Attack on Titan » score bien.
      if (alias !== entry.main) match.originalTitle = alias;
      return match;
    });
  }

  private get file(): string {
    return path.join(this.options.dataDir ?? '', 'anime-titles.dat.gz');
  }

  private get failFile(): string {
    return `${this.file}.failed`;
  }

  private get now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** Titres à jour : fichier local frais, sinon un téléchargement (au plus un par 24 h), sinon l'ancien fichier. */
  private async load(): Promise<AnidbTitle[]> {
    if (!this.options.dataDir) throw new Error('AniDB : DATA_DIR requis pour stocker le dump des titres.');
    const mtime = this.mtime();
    if (mtime !== undefined && this.now - mtime < DAY_MS) {
      const fresh = this.tryParsed();
      if (fresh) return fresh;
    }

    if (this.blockedUntil() <= this.now) {
      try {
        await this.download();
        return this.parsed();
      } catch (err) {
        this.remember(err);
      }
    }
    const old = this.tryParsed(); // ancien fichier, mieux que rien
    if (old) return old;
    throw new Error(`AniDB : titres indisponibles (téléchargement du dump en échec : ${this.failReason() ?? 'cause inconnue'} ; nouvelle tentative plus tard).`);
  }

  /** État du dump pour GET /api/providers : fichier présent (et sa date), blocage anti-ban en cours (jusqu'à quand), dernière cause d'échec. */
  details(): Record<string, unknown> {
    if (!this.options.dataDir) return { dumpPresent: false, dumpMtime: null, blockedUntil: null, lastDownloadError: 'DATA_DIR non défini' };
    const mtime = this.mtime();
    const until = this.blockedUntil();
    return {
      dumpPresent: mtime !== undefined,
      dumpMtime: mtime === undefined ? null : Math.floor(mtime),
      blockedUntil: until > this.now ? until : null,
      lastDownloadError: this.failReason() ?? null,
    };
  }

  private mtime(): number | undefined {
    try {
      return statSync(this.file).mtimeMs;
    } catch {
      return undefined;
    }
  }

  private tryParsed(): AnidbTitle[] | undefined {
    try {
      return this.parsed();
    } catch {
      return undefined;
    }
  }

  private parsed(): AnidbTitle[] {
    const mtime = this.mtime() ?? 0;
    if (!this.titles || mtime !== this.titlesMtime) {
      this.titles = parseTitles(gunzipSync(readFileSync(this.file), { maxOutputLength: MAX_DUMP_BYTES }).toString('utf8'));
      this.titlesMtime = mtime;
    }
    return this.titles;
  }

  /** Un seul GET, jamais relancé ici. Le fichier n'est remplacé qu'après validation du contenu. */
  private async download(): Promise<void> {
    const { client, clientVersion = '1', fetch: doFetch = fetch, url = DUMP_URL } = this.options;
    const res = await doFetch(url, {
      headers: { 'user-agent': `${client}/${clientVersion}`, accept: 'application/gzip, */*' },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new HttpError(`HTTP ${res.status} sur ${new URL(url).host}`, res.status, url);
    const gz = Buffer.from(await res.arrayBuffer());
    if (parseTitles(gunzipSync(gz, { maxOutputLength: MAX_DUMP_BYTES }).toString('utf8')).length === 0) {
      throw new Error('dump vide ou illisible');
    }
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, gz);
    renameSync(tmp, this.file);
    rmSync(this.failFile, { force: true });
  }

  /** Mémorise l'échec sur disque (survit aux redémarrages) pour ne pas retaper AniDB en boucle : 1re ligne = fin du blocage, 2e = cause. */
  private remember(err: unknown): void {
    const wait = err instanceof HttpError && err.status < 500 ? DAY_MS : RETRY_AFTER_ERROR_MS;
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      const reason = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').slice(0, 200);
      writeFileSync(this.failFile, `${this.now + wait}\n${reason}`);
    } catch {
      // Disque non inscriptible : pas de mémoire de l'échec, mais le téléchargement échouerait de même.
    }
  }

  private blockedUntil(): number {
    try {
      const until = Number(readFileSync(this.failFile, 'utf8').split('\n')[0]); // ancien format : horodatage seul
      return Number.isFinite(until) ? until : 0;
    } catch {
      return 0;
    }
  }

  private failReason(): string | undefined {
    try {
      return readFileSync(this.failFile, 'utf8').split('\n')[1]?.trim() || undefined;
    } catch {
      return undefined;
    }
  }
}
