import fs from 'node:fs/promises';
import path from 'node:path';
import { Buffer } from 'node:buffer';
import { teamLookupName } from '../shared/team-normalize.mjs';

const FPF = 'https://resultados.fpf.pt';
const ZEROZERO = 'https://www.zerozero.pt';
const ASSOCIATION_IDS = Array.from({ length: 22 }, (_, i) => 219 + i);
const UA = process.env.FPF_USER_AGENT || 'NAF-Marques-Bom-Nomeacoes/5.1';
const memory = new Map();
const inFlight = new Map();
let directoryPromise;

const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();
function normalize(value = '') {
  return clean(teamLookupName(value)).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toUpperCase().replace(/[ºª°]/g, '').replace(/["'.,/()_-]/g, ' ')
    .replace(/\b(?:SAD|SDUQ|OAF|SDQ|B)\b/g, ' ').replace(/\s+/g, ' ').trim();
}
function scoreName(a, b) {
  const x = normalize(a), y = normalize(b);
  if (!x || !y) return -Infinity;
  if (x === y) return 10000;
  const xs = new Set(x.split(' ')), ys = new Set(y.split(' '));
  const common = [...xs].filter(v => ys.has(v)).length;
  const containment = x.includes(y) || y.includes(x) ? 2500 : 0;
  return containment + common * 500 - Math.abs(x.length - y.length);
}
function absolute(url, base) { try { return new URL(url, base).href; } catch { return null; } }
function htmlText(value = '') {
  return String(value).replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/\s+/g, ' ').trim();
}
async function fetchText(url, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { redirect: 'follow', signal: controller.signal,
      headers: { 'User-Agent': UA, 'Accept-Language': 'pt-PT,pt;q=0.9,en;q=0.8', Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' } });
    if (!response.ok) throw new Error('HTTP_' + response.status);
    return await response.text();
  } finally { clearTimeout(timer); }
}
async function findLocal(team) {
  const directory = path.join(process.cwd(), 'public', 'escudos');
  const [files, database] = await Promise.all([
    fs.readdir(directory).catch(() => []),
    fs.readFile(path.join(process.cwd(), 'public', 'clubes.json'), 'utf8')
      .then(JSON.parse).catch(() => ({ clubes: [] }))
  ]);
  const wanted = normalize(team);
  const clubs = Array.isArray(database.clubes) ? database.clubes : [];
  const aliases = clubs.filter(club =>
    [club.nome, club.alias, ...(club.aliases || [])].filter(Boolean).some(name => normalize(name) === wanted)
  );
  const preferred = aliases.flatMap(club => [club.escudoLocal, club.logoLocal].filter(Boolean))
    .map(value => path.basename(String(value).split('?')[0]));
  const candidates = [...preferred, ...files.filter(file => /\.(png|jpe?g|webp|svg)$/i.test(file))];
  const match = candidates.find(file => files.includes(file) &&
    normalize(path.parse(file).name) === wanted);
  if (!match) return null;
  const fullPath = path.join(directory, match);
  const buffer = await fs.readFile(fullPath);
  const ext = path.extname(match).toLowerCase();
  const mime = ext === '.svg' ? 'image/svg+xml' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' :
    ext === '.webp' ? 'image/webp' : 'image/png';
  return { imageDataUrl: 'data:' + mime + ';base64,' + buffer.toString('base64'),
    source: 'Biblioteca local do Núcleo', name: path.parse(match).name };
}
function extractLinks(html, base, pattern) {
  const out = [], re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi; let m;
  while ((m = re.exec(html))) {
    const href = absolute(m[1], base);
    if (href && pattern.test(href)) out.push({ url: href, name: htmlText(m[2]) });
  }
  return [...new Map(out.map(item => [item.url, item])).values()];
}
async function findFpfClub(team) {
  if (!directoryPromise) directoryPromise = Promise.all(ASSOCIATION_IDS.map(async id => {
    try {
      return extractLinks(await fetchText(`${FPF}/Club/Club?associationId=${id}`, 10000), FPF, /\/Club\/Details\?clubId=\d+/i)
        .map(x => ({ ...x, associationId: id }));
    } catch (error) { console.warn('[FPF] associação', id, error.message); return []; }
  })).then(groups => [...new Map(groups.flat().map(x => [x.url, x])).values()])
    .catch(error => { directoryPromise = null; throw error; });
  const directory = await directoryPromise;
  const best = directory.map(x => ({ ...x, score: scoreName(team, x.name) })).sort((a,b) => b.score-a.score)[0];
  return best && best.score >= 2000 ? best : null;
}
function readAttrs(tag) {
  const attrs = {};
  const re = /([:\w-]+)\s*=\s*(["'])(.*?)\2/gi;
  let m;
  while ((m = re.exec(tag))) attrs[m[1].toLowerCase()] = m[3]
    .replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;/gi, "'");
  return attrs;
}
function imageCandidates(html, pageUrl, wanted) {
  const out = [], re = /<(?:img|meta)\b[^>]*>/gi; let m;
  while ((m = re.exec(html))) {
    const attrs = readAttrs(m[0]);
    const srcset = attrs.srcset || attrs['data-srcset'] || attrs['data-lazy-srcset'] || '';
    const firstSrcset = srcset.split(',').map(part => part.trim().split(/\\s+/)[0]).find(Boolean);
    const raw = attrs.src || attrs['data-src'] || attrs['data-lazy-src'] ||
      attrs['data-original'] || attrs['data-image'] || attrs['data-original-src'] ||
      attrs.content || firstSrcset;
    const url = absolute(raw, pageUrl);
    if (!url || !/^https?:/i.test(url)) continue;
    const identity = [attrs.alt, attrs.title, attrs['aria-label'], attrs.class, attrs.id].filter(Boolean).join(' ');
    const identityScore = identity ? scoreName(wanted, identity) : 0;
    const hint = /logo|escudo|equipa|clube|badge|team/i.test(m[0] + ' ' + url) ? 1800 : 0;
    const isZeroZeroLogo = /\\/img\\/logos\\/equipas\\//i.test(url) ? 5000 : 0;
    const penalty = /facebook|instagram|google|app-store|apple-store|banner|sprite/i.test(url) ? -5000 : 0;
    out.push({ url, score: identityScore + hint + isZeroZeroLogo + penalty });
  }
  return out.sort((a,b) => b.score-a.score);
}
async function resolveFpf(team) {
  const club = await findFpfClub(team);
  if (!club) throw new Error('FPF_CLUB_NOT_FOUND');
  const html = await fetchText(club.url);
  const images = imageCandidates(html, club.url, club.name);
  const image = images.find(x => x.score >= 0);
  if (!image) throw new Error('FPF_SHIELD_IMAGE_NOT_FOUND');
  return { imageUrl: image.url, pageUrl: club.url, name: club.name, source: 'FPF', associationId: club.associationId };
}
async function resolveZeroZero(team) {
  const searchNames = [...new Set([clean(team), clean(teamLookupName(team))].filter(Boolean))];
  const candidatesByUrl = new Map();

  // O ZeroZero é a primeira fonte remota: uma pesquisa direta evita
  // percorrer as 22 associações da FPF em cada pedido.
  for (const searchName of searchNames) {
    try {
      const searchUrl = `${ZEROZERO}/pesquisa?search_txt=${encodeURIComponent(searchName)}`;
      const search = await fetchText(searchUrl, 8000);
      for (const item of extractLinks(search, ZEROZERO, /\/equipa\//i)) {
        const slug = (() => { try { return decodeURIComponent(new URL(item.url).pathname.split('/').filter(Boolean).pop() || '').replace(/-/g, ' '); } catch { return ''; } })();
        const score = Math.max(scoreName(team, item.name), scoreName(team, slug));
        const old = candidatesByUrl.get(item.url);
        if (!old || score > old.score) candidatesByUrl.set(item.url, { ...item, score });
      }
    } catch (error) {
      console.warn('[ZEROZERO] pesquisa falhou:', searchName, error.message);
    }
  }

  const candidates = [...candidatesByUrl.values()]
    .filter(item => item.score >= 1500)
    .sort((a, b) => b.score - a.score)
    .slice(0, 8);

  for (const candidate of candidates) {
    try {
      const html = await fetchText(candidate.url, 8000);
      const images = imageCandidates(html, candidate.url, candidate.name || team);
      // Preferir o logótipo oficial do diretório de equipas; não devolver
      // fotografias, banners ou imagens genéricas apenas por serem imagens.
      const logo = images.find(x => /\\/img\\/logos\\/equipas\\//i.test(x.url)) ||
        images.find(x => x.score >= 1800 && /logo|escudo|badge|team/i.test(x.url)) ||
        images.find(x => x.score >= 10000 && !/banner|sprite|facebook|instagram/i.test(x.url));
      if (logo) return {
        imageUrl: logo.url,
        pageUrl: candidate.url,
        name: candidate.name || team,
        source: 'ZeroZero'
      };
    } catch (error) {
      console.warn('[ZEROZERO]', candidate.url, error.message);
    }
  }
  throw new Error('ZEROZERO_SHIELD_NOT_FOUND');
}

async function downloadImage(url, referer) {
  const response = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': UA, Referer: referer || FPF, Accept: 'image/*,*/*;q=0.8' } });
  if (!response.ok) throw new Error('IMAGE_HTTP_' + response.status);
  const mime = (response.headers.get('content-type') || '').split(';')[0].toLowerCase();
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!mime.startsWith('image/') || !buffer.length) throw new Error('IMAGE_INVALID');
  return { mime, buffer };
}
async function resolveShieldNow(team) {
  const requested = clean(team);
  if (!requested) throw new Error('TEAM_REQUIRED');

  const local = await findLocal(requested);
  if (local) return {
    ok: true, team: requested, resolvedName: local.name,
    imageDataUrl: local.imageDataUrl, source: local.source, cached: false
  };

  let resolved, zeroZeroError;
  try {
    resolved = await resolveZeroZero(requested);
  } catch (error) {
    zeroZeroError = error;
    console.warn('[ESCUDO] ZeroZero não encontrou', requested, error.message);
  }

  // A FPF fica como alternativa. Só é consultada quando a pesquisa direta
  // no ZeroZero não devolve um escudo utilizável.
  if (!resolved) {
    try {
      resolved = await resolveFpf(requested);
    } catch (fpfError) {
      throw new Error(`SHIELD_NOT_FOUND (ZeroZero: ${zeroZeroError?.message || 'unavailable'}; FPF: ${fpfError.message})`);
    }
  }

  const image = await downloadImage(resolved.imageUrl, resolved.pageUrl);
  return {
    ok: true, team: requested, resolvedName: resolved.name,
    imageDataUrl: `data:${image.mime};base64,${image.buffer.toString('base64')}`,
    source: resolved.source, pageUrl: resolved.pageUrl, cached: false
  };
}

export async function resolveShield(team) {
  const key = normalize(team);
  if (!key) throw new Error('TEAM_REQUIRED');
  if (memory.has(key)) return memory.get(key);
  if (inFlight.has(key)) return inFlight.get(key);
  const job = resolveShieldNow(team).then(result => { memory.set(key, result); return result; })
    .finally(() => inFlight.delete(key));
  inFlight.set(key, job); return job;
}
export async function resolveShields(teams = []) {
  const unique = [...new Map(teams.map(clean).filter(Boolean).map(team => [normalize(team), team])).values()];
  const results = await Promise.all(unique.map(async team => {
    try { return await resolveShield(team); }
    catch (error) { return { ok: false, team, error: error?.message || 'SHIELD_NOT_FOUND' }; }
  }));
  return { ok: true, results, summary: { total: results.length, found: results.filter(x => x.ok).length, missing: results.filter(x => !x.ok).length } };
}
