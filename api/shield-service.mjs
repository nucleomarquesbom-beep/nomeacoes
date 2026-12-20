import fs from 'node:fs/promises';
import path from 'node:path';
import { Buffer } from 'node:buffer';
import { teamLookupName } from '../shared/team-normalize.mjs';

const FPF = 'https://resultados.fpf.pt';
const ZEROZERO = 'https://www.zerozero.pt';
const ASSOCIATION_IDS = Array.from({ length: 22 }, (_, i) => 219 + i);
const UA = process.env.FPF_USER_AGENT || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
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
      headers: { 'User-Agent': UA, 'Accept-Language': 'pt-PT,pt;q=0.9,en-US;q=0.8,en;q=0.7', Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8', Referer: new URL(url).origin + '/', 'Upgrade-Insecure-Requests': '1', 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'same-origin' } });
    if (!response.ok) throw new Error('HTTP_' + response.status);
    return await response.text();
  } finally { clearTimeout(timer); }
}
async function findLocal(team) {
  const database = await fs.readFile(path.join(process.cwd(), 'public', 'clubes.json'), 'utf8')
    .then(JSON.parse).catch(() => ({ clubes: [] }));
  const wanted = normalize(team);
  const clubs = Array.isArray(database.clubes) ? database.clubes : [];
  const club = clubs.find(item =>
    [item.nome, item.alias, ...(item.aliases || [])].filter(Boolean)
      .some(name => normalize(name) === wanted)
  );

  // URLs de escudos verificadas na base local evitam scraping em tempo real.
  if (club?.zerozeroLogo) {
    const pageUrl = club.zerozero || ZEROZERO;
    const image = await downloadImage(club.zerozeroLogo, pageUrl);
    return {
      imageDataUrl: 'data:' + image.mime + ';base64,' + image.buffer.toString('base64'),
      source: 'Biblioteca local (CDN ZeroZero)',
      name: club.nome || team
    };
  }

  const directory = path.join(process.cwd(), 'public', 'escudos');
  const files = await fs.readdir(directory).catch(() => []);
  const preferred = club ? [club.escudoLocal, club.logoLocal].filter(Boolean)
    .map(value => path.basename(String(value).split('?')[0])) : [];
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
function openGraphImage(html, pageUrl) {
  // O ZeroZero publica o emblema no metadado Open Graph.
  // Lemos os atributos independentemente da sua ordem no HTML.
  const tags = String(html || '').match(/<meta\b[^>]*>/gi) || [];
  for (const tag of tags) {
    const attrs = readAttrs(tag);
    const property = String(attrs.property || attrs.name || '').toLowerCase();
    if (property !== 'og:image' && property !== 'twitter:image') continue;
    const url = absolute(attrs.content || attrs.href || '', pageUrl);
    if (url && /^https?:\/\//i.test(url)) return url;
  }
  return null;
}

function imageCandidates(html, pageUrl, wanted) {
  const out = [], re = /<(?:img|meta)\b[^>]*>/gi; let m;
  while ((m = re.exec(html))) {
    const attrs = readAttrs(m[0]);
    const srcset = attrs.srcset || attrs['data-srcset'] || attrs['data-lazy-srcset'] || '';
    const firstSrcset = srcset.split(',').map(part => part.trim().split(/\s+/)[0]).find(Boolean);
    const raw = attrs.src || attrs['data-src'] || attrs['data-lazy-src'] ||
      attrs['data-original'] || attrs['data-image'] || attrs['data-original-src'] ||
      attrs.content || firstSrcset;
    const url = absolute(raw, pageUrl);
    if (!url || !/^https?:/i.test(url)) continue;
    const identity = [attrs.alt, attrs.title, attrs['aria-label'], attrs.class, attrs.id].filter(Boolean).join(' ');
    const identityScore = identity ? scoreName(wanted, identity) : 0;
    const hint = /logo|escudo|equipa|clube|badge|team/i.test(m[0] + ' ' + url) ? 1800 : 0;
    const isZeroZeroLogo = /\/img\/logos\/equipas\//i.test(url) ? 5000 : 0;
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
function zeroZeroLogoUrls(html, pageUrl, teamPageUrl = '') {
  // O ZeroZero publica os emblemas em cdn-img.staticzz.com. Em várias páginas
  // a URL está em JSON/scripts ou atributos lazy, não num <img src> tradicional.
  const source = String(html || '')
    .replace(/\\u002f/gi, '/')
    .replace(/\\\//g, '/')
    .replace(/&amp;/gi, '&');
  const matches = source.match(/(?:https?:)?\/\/[^"'<>\\\s]+\/img\/logos\/equipas\/[^"'<>\\\s]+?\.(?:png|jpe?g|webp|svg)(?:\?[^"'<>\\\s]*)?/gi) || [];
  let pageId = '';
  try {
    const parts = new URL(teamPageUrl).pathname.split('/').filter(Boolean);
    pageId = /^\d+$/.test(parts[parts.length - 1] || '') ? parts[parts.length - 1] : '';
  } catch {}
  const unique = [...new Set(matches.map(raw => absolute(raw.replace(/\\u0026/gi, '&'), pageUrl)).filter(Boolean))];
  return unique.map(url => {
    let score = 5000;
    try {
      const file = new URL(url).pathname.split('/').pop() || '';
      if (pageId && new RegExp('^' + pageId + '_imgbank_', 'i').test(file)) score += 10000;
      if (!/staticzz\.com$/i.test(new URL(url).hostname)) score -= 1000;
    } catch {}
    return { url, score };
  }).sort((a, b) => b.score - a.score);
}

async function resolveZeroZero(team) {
  // O ZeroZero bloqueia pedidos automatizados provenientes do servidor.
  // Não tentamos ultrapassar essa recusa; usamos apenas URLs já verificadas
  // no catálogo local e, para novas equipas, a fonte institucional FPF.
  throw new Error('ZEROZERO_AUTOMATED_ACCESS_UNAVAILABLE');

  // Procurar pelo nome limpo: o ZeroZero não usa SAD, SDUQ, OAF ou B.
  const lookupName = clean(teamLookupName(team));
  if (!lookupName) throw new Error('ZEROZERO_EMPTY_TEAM_NAME');

  const searchUrl = ZEROZERO + '/pesquisa?search_txt=' + encodeURIComponent(lookupName);
  const html = await fetchText(searchUrl, 10000);
  const links = extractLinks(html, ZEROZERO, /\/(?:equipa|team|team_club)\//i);

  const candidates = links.map(item => {
    const slug = (() => {
      try {
        const parts = new URL(item.url).pathname.split('/').filter(Boolean);
        return decodeURIComponent(parts[parts.length - 1] || '').replace(/-\d+$/, '').replace(/-/g, ' ');
      } catch { return ''; }
    })();
    return { ...item, score: Math.max(scoreName(lookupName, item.name), scoreName(lookupName, slug)) };
  }).filter(item => item.score >= 2000).sort((x, y) => y.score - x.score);

  for (const candidate of candidates.slice(0, 5)) {
    const page = await fetchText(candidate.url, 15000);
    // Prioridade ao og:image: é o endereço direto do escudo publicado na página.
    const ogImage = openGraphImage(page, candidate.url);
    const images = imageCandidates(page, candidate.url, lookupName);
    const directLogos = zeroZeroLogoUrls(page, candidate.url, candidate.url);
    const logo = (ogImage ? { url: ogImage, score: 20000 } : null) ||
      directLogos[0] ||
      images.find(x => /\/img\/logos\/equipas\//i.test(x.url)) ||
      images.find(x => x.score >= 1800 && /logo|escudo|badge|team/i.test(x.url));
    if (logo) return {
      imageUrl: logo.url, pageUrl: candidate.url,
      name: candidate.name || lookupName, source: 'ZeroZero'
    };
  }
  throw new Error('ZEROZERO_TEAM_PAGE_OR_SHIELD_NOT_FOUND');
}


async function resolveWikidata(team) {
  const lookupName = clean(teamLookupName(team));
  if (!lookupName) throw new Error('WIKIDATA_EMPTY_TEAM_NAME');
  const endpoint = 'https://www.wikidata.org/w/api.php';
  const searchUrl = endpoint + '?action=wbsearchentities&search=' + encodeURIComponent(lookupName) +
    '&language=pt&uselang=pt&format=json&limit=8&origin=*';
  const searchResponse = await fetch(searchUrl, { headers: { 'User-Agent': 'NomeacoesNucleo/1.0 (club badge lookup; contact: public project)' }, signal: AbortSignal.timeout(10000) });
  if (!searchResponse.ok) throw new Error('WIKIDATA_SEARCH_HTTP_' + searchResponse.status);
  const searchData = await searchResponse.json();
  const entities = (searchData.search || []).map(item => ({
    id: item.id, label: item.label || '', description: item.description || '',
    score: Math.max(scoreName(lookupName, item.label), scoreName(lookupName, item.description) - 1000)
  })).filter(item => item.score >= 2000).sort((a,b) => b.score-a.score);
  for (const entity of entities.slice(0, 5)) {
    const detailsUrl = endpoint + '?action=wbgetentities&ids=' + encodeURIComponent(entity.id) +
      '&props=claims&format=json&origin=*';
    const detailsResponse = await fetch(detailsUrl, { headers: { 'User-Agent': 'NomeacoesNucleo/1.0 (club badge lookup)' }, signal: AbortSignal.timeout(10000) });
    if (!detailsResponse.ok) continue;
    const details = await detailsResponse.json();
    const claims = details.entities?.[entity.id]?.claims || {};
    const fileName = claims.P154?.[0]?.mainsnak?.datavalue?.value ||
      claims.P94?.[0]?.mainsnak?.datavalue?.value || '';
    if (!fileName || typeof fileName !== 'string') continue;
    const imageUrl = 'https://commons.wikimedia.org/wiki/Special:FilePath/' + encodeURIComponent(fileName.replace(/ /g, '_')) + '?width=512';
    try {
      const image = await downloadImage(imageUrl, 'https://www.wikidata.org/');
      if (image.buffer.length < 500) continue;
      return { imageUrl, imageBuffer: image.buffer, imageMime: image.mime,
        pageUrl: 'https://www.wikidata.org/wiki/' + entity.id,
        name: entity.label || lookupName, source: 'Wikidata/Wikimedia Commons' };
    } catch (error) {
      console.warn('[WIKIDATA] emblema rejeitado:', entity.id, error.message);
    }
  }
  throw new Error('WIKIDATA_CLUB_LOGO_NOT_FOUND');
}

async function resolveGoogleImage(team) {
  const lookupName = clean(teamLookupName(team));
  const query = lookupName + ' futebol clube escudo logo';
  const searchUrl = 'https://www.google.com/search?tbm=isch&q=' + encodeURIComponent(query);
  const html = await fetchText(searchUrl, 10000);
  const images = imageCandidates(html, searchUrl, lookupName);
  const candidates = images.filter(item => {
    try {
      const host = new URL(item.url).hostname;
      return /(^|\.)gstatic\.com$/i.test(host) || /googleusercontent\.com$/i.test(host);
    } catch { return false; }
  }).sort((x, y) => y.score - x.score);

  for (const candidate of candidates.slice(0, 8)) {
    try {
      const image = await downloadImage(candidate.url, searchUrl);
      if (image.buffer.length < 1000) continue;
      return { imageUrl: candidate.url, pageUrl: searchUrl, name: lookupName, source: 'Google Images' };
    } catch (error) {
      console.warn('[GOOGLE IMAGES] imagem rejeitada:', error.message);
    }
  }
  throw new Error('GOOGLE_IMAGE_NOT_FOUND');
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

  const attempts = [
    ['ZeroZero', () => resolveZeroZero(requested)],
    ['Wikidata/Wikimedia', () => resolveWikidata(requested)],
    ['FPF', () => resolveFpf(requested)]
  ];
  const failures = [];
  for (const [provider, resolver] of attempts) {
    try {
      const resolved = await resolver();
      const image = resolved.imageBuffer
        ? { mime: resolved.imageMime, buffer: resolved.imageBuffer }
        : await downloadImage(resolved.imageUrl, resolved.pageUrl);
      if (!image.mime.startsWith('image/') || image.buffer.length < 500) {
        throw new Error('IMAGE_VALIDATION_FAILED');
      }
      return {
        ok: true, team: requested, resolvedName: resolved.name,
        imageDataUrl: `data:${image.mime};base64,${image.buffer.toString('base64')}`,
        source: resolved.source || provider, pageUrl: resolved.pageUrl, cached: false
      };
    } catch (error) {
      failures.push(provider + ': ' + (error?.message || 'falha'));
      console.warn('[ESCUDO] fonte indisponível', provider, error?.message || error);
    }
  }
  throw new Error('SHIELD_NOT_FOUND (' + failures.join(' | ') + ')');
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
