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
function lookupVariants(team) {
  const base = clean(teamLookupName(team));
  const key = normalize(base);
  const variants = [base];
  if (key === 'UD LEIRIA' || key === 'UNIAO DE LEIRIA' || key === 'UNIAO LEIRIA' ||
      key === 'UNIAO DESPORTIVA DE LEIRIA' || key === 'UDL') {
    variants.push('UD Leiria', 'União de Leiria', 'União Desportiva de Leiria',
      'União Desportiva de Leiria Futebol SAD', 'UDL');
  }
  return [...new Set(variants.filter(Boolean))];
}
function bestNameScore(a, b) {
  return Math.max(...lookupVariants(a).map(variant => scoreName(variant, b)));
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
    try {
      const image = await downloadImage(club.zerozeroLogo, pageUrl);
      return {
        imageDataUrl: 'data:' + image.mime + ';base64,' + image.buffer.toString('base64'),
        source: 'Biblioteca local (CDN ZeroZero)',
        name: club.nome || team
      };
    } catch (error) {
      // Um URL conhecido não deve impedir as alternativas locais e externas.
      console.warn('[ESCUDO] URL ZeroZero do catálogo indisponível:', error.message);
    }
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
  const best = directory.map(x => ({ ...x, score: bestNameScore(team, x.name) })).sort((a,b) => b.score-a.score)[0];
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

function zeroZeroTeamId(pageUrl) {
  try {
    const parts = new URL(pageUrl).pathname.split('/').filter(Boolean);
    const id = parts.at(-1) || '';
    return /^\d+$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

async function findZeroZeroTeamAndLogo(team) {
  const lookupName = clean(teamLookupName(team));
  if (!lookupName) throw new Error('ZEROZERO_EMPTY_TEAM_NAME');

  const searchUrl = ZEROZERO + '/pesquisa?search_txt=' + encodeURIComponent(lookupName);
  const searchHtml = await fetchText(searchUrl, 12000);
  const links = extractLinks(searchHtml, ZEROZERO, /\\/equipa\\/[^/?#]+\\/\\d+\\/?(?:[?#].*)?$/i);
  const candidates = links.map(item => {
    const id = zeroZeroTeamId(item.url);
    const slug = (() => {
      try {
        const parts = new URL(item.url).pathname.split('/').filter(Boolean);
        return decodeURIComponent(parts.at(-2) || '').replace(/-/g, ' ');
      } catch { return ''; }
    })();
    return { ...item, id, score: Math.max(scoreName(lookupName, item.name), scoreName(lookupName, slug)) };
  }).filter(item => item.id).sort((a, b) => b.score - a.score);

  if (!candidates.length) throw new Error('ZEROZERO_TEAM_PAGE_NOT_FOUND');
  const best = candidates[0];
  if (best.score < 1500) throw new Error('ZEROZERO_TEAM_NAME_NOT_MATCHED');

  const teamHtml = await fetchText(best.url, 12000);
  const logo = zeroZeroLogoUrls(teamHtml, best.url, best.url).find(item => {
    try {
      const parsed = new URL(item.url);
      const filename = parsed.pathname.split('/').pop() || '';
      return parsed.hostname === 'cdn-img.staticzz.com' &&
        new RegExp('^' + best.id + '_imgbank(?:_\\\\d+)?\\\\.(?:png|jpe?g|webp|svg)$', 'i').test(filename);
    } catch { return false; }
  });

  // Se a página não publicar um sufixo temporal, tenta o formato base derivado do ID.
  const imageUrl = logo?.url ||
    ('https://cdn-img.staticzz.com/img/logos/equipas/' + best.id + '_imgbank.png');
  return { team: lookupName, resolvedName: best.name || lookupName, url: imageUrl, pageUrl: best.url, source: 'ZeroZero CDN', zeroZeroId: best.id };
}

export async function findZeroZeroShieldLink(team) {
  return findZeroZeroTeamAndLogo(team);
}

async function resolveZeroZero(team) {
  // Pesquisa a equipa no ZeroZero através da página pública de pesquisa.
  const lookupName = clean(teamLookupName(team));
  if (!lookupName) throw new Error('ZEROZERO_EMPTY_TEAM_NAME');

  const searchUrl = ZEROZERO + '/pesquisa?search_txt=' + encodeURIComponent(lookupName);
  const searchHtml = await fetchText(searchUrl, 12000);
  const links = extractLinks(searchHtml, ZEROZERO, /\/equipa\/[^/?#]+\/\d+\/?(?:[?#].*)?$/i);

  const candidates = links.map(item => {
    const id = zeroZeroTeamId(item.url);
    const slug = (() => {
      try {
        const parts = new URL(item.url).pathname.split('/').filter(Boolean);
        return decodeURIComponent(parts.at(-2) || '').replace(/-/g, ' ');
      } catch { return ''; }
    })();
    return {
      ...item,
      id,
      score: Math.max(scoreName(lookupName, item.name), scoreName(lookupName, slug))
    };
  }).filter(item => item.id && item.score >= 1500)
    .sort((a, b) => b.score - a.score);

  if (!candidates.length) throw new Error('ZEROZERO_TEAM_NOT_FOUND');

  const failures = [];
  for (const candidate of candidates.slice(0, 5)) {
    try {
      // Abre a página da equipa e recolhe o URL integral publicado pelo ZeroZero.
      // Assim preserva sufixos como _imgbank_1682589747.png.
      const teamHtml = await fetchText(candidate.url, 12000);
      const logoCandidates = zeroZeroLogoUrls(teamHtml, candidate.url, candidate.url)
        .filter(item => {
          try {
            const parsed = new URL(item.url);
            const filename = parsed.pathname.split('/').pop() || '';
            return parsed.hostname === 'cdn-img.staticzz.com' &&
              new RegExp('^' + candidate.id + '_imgbank(?:_\\d+)?\\.(?:png|jpe?g|webp|svg)$', 'i').test(filename);
          } catch { return false; }
        });

      const logo = logoCandidates[0];
      if (!logo) throw new Error('ZEROZERO_SHIELD_URL_NOT_PRESENT_ON_TEAM_PAGE');

      // Download automático do URL público exato, sem construir nomes de ficheiro.
      const image = await downloadImage(logo.url, candidate.url);
      if (image.buffer.length < 500) throw new Error('IMAGE_TOO_SMALL');

      return {
        imageUrl: logo.url,
        imageBuffer: image.buffer,
        imageMime: image.mime,
        pageUrl: candidate.url,
        name: candidate.name || lookupName,
        source: 'ZeroZero CDN'
      };
    } catch (error) {
      failures.push(candidate.id + ': ' + (error?.message || 'falha'));
    }
  }

  throw new Error('ZEROZERO_CDN_IMAGE_NOT_FOUND (' + failures.join('; ') + ')');
}

async function resolveWikidata(team) {
  const lookupName = lookupVariants(team)[lookupVariants(team).length - 1];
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

async function resolveCommonsImage(team) {
  const lookupName = lookupVariants(team)[lookupVariants(team).length - 1];
  if (!lookupName) throw new Error('COMMONS_EMPTY_TEAM_NAME');
  const endpoint = new URL('https://commons.wikimedia.org/w/api.php');
  endpoint.searchParams.set('action', 'query');
  endpoint.searchParams.set('generator', 'search');
  endpoint.searchParams.set('gsrsearch', lookupName + ' football club logo OR coat of arms OR crest');
  endpoint.searchParams.set('gsrnamespace', '6');
  endpoint.searchParams.set('gsrlimit', '30');
  endpoint.searchParams.set('prop', 'imageinfo');
  endpoint.searchParams.set('iiprop', 'url|extmetadata');
  endpoint.searchParams.set('iiurlwidth', '640');
  endpoint.searchParams.set('format', 'json');
  endpoint.searchParams.set('origin', '*');
  const response = await fetch(endpoint, {
    headers: { 'User-Agent': 'NomeacoesNucleo/1.0 (club badge lookup; Wikimedia Commons API)' },
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error('COMMONS_SEARCH_HTTP_' + response.status);
  const payload = await response.json();
  const pages = Object.values(payload.query?.pages || {});
  const candidates = pages.map(page => {
    const info = page.imageinfo?.[0];
    const title = String(page.title || '').replace(/^File:/i, '');
    const description = info?.extmetadata?.ImageDescription?.value || '';
    const license = info?.extmetadata?.LicenseShortName?.value || '';
    const titleScore = scoreName(lookupName, title);
    const descriptionScore = scoreName(lookupName, htmlText(description));
    const score = titleScore + (descriptionScore > 0 ? Math.min(1500, descriptionScore / 4) : 0) +
      (/logo|crest|coat of arms|badge|emblem|escudo|emblema/i.test(title + ' ' + description) ? 1800 : 0) -
      (/flag|kit|shirt|stadium|player|photo|match/i.test(title) ? 2500 : 0);
    return { title, url: info?.thumburl || info?.url, pageUrl: info?.descriptionurl, score, license };
  }).filter(item => item.url && /^https:\/\//i.test(item.url)).sort((a, b) => b.score - a.score);
  const best = candidates.find(item => item.score >= 1800);
  if (!best) throw new Error('COMMONS_CLUB_BADGE_NOT_FOUND');
  const image = await downloadImage(best.url, 'https://commons.wikimedia.org/');
  return { imageUrl: best.url, imageBuffer: image.buffer, imageMime: image.mime,
    pageUrl: best.pageUrl || 'https://commons.wikimedia.org/', name: lookupName,
    source: 'Wikimedia Commons (pesquisa pública)', license: best.license || null };
}
async function persistShieldToGitHub(team, image) {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPO;
  const branch = process.env.GITHUB_BRANCH || 'main';
  if (!token || !repo || !image?.buffer?.length) return { saved: false, reason: 'GITHUB_STORAGE_NOT_CONFIGURED' };

  const extension = image.mime === 'image/jpeg' ? 'jpg' :
    image.mime === 'image/webp' ? 'webp' : image.mime === 'image/svg+xml' ? 'svg' : 'png';
  const baseName = clean(teamLookupName(team)).normalize('NFD')
    .replace(/[\\u0300-\\u036f]/g, '')
    .replace(/[^a-zA-Z0-9 _.-]/g, '')
    .replace(/\\s+/g, ' ').trim().slice(0, 90);
  if (!baseName) return { saved: false, reason: 'INVALID_TEAM_FILENAME' };

  const filePath = 'public/escudos/' + baseName + '.' + extension;
  const apiUrl = 'https://api.github.com/repos/' + repo + '/contents/' +
    filePath.split('/').map(encodeURIComponent).join('/');
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: 'Bearer ' + token,
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json'
  };

  try {
    let sha;
    const current = await fetch(apiUrl + '?ref=' + encodeURIComponent(branch), {
      headers, signal: AbortSignal.timeout(10000)
    });
    if (current.ok) sha = (await current.json()).sha;
    else if (current.status !== 404) throw new Error('GITHUB_READ_HTTP_' + current.status);

    const put = await fetch(apiUrl, {
      method: 'PUT', headers, signal: AbortSignal.timeout(15000),
      body: JSON.stringify({
        message: 'Guardar escudo automaticamente: ' + baseName,
        content: image.buffer.toString('base64'),
        branch,
        ...(sha ? { sha } : {})
      })
    });
    if (!put.ok) {
      const detail = await put.text().catch(() => '');
      throw new Error('GITHUB_WRITE_HTTP_' + put.status + ': ' + detail.slice(0, 160));
    }
    const result = await put.json();
    return { saved: true, path: filePath, commit: result?.commit?.sha || null };
  } catch (error) {
    console.warn('[ESCUDO] não foi possível persistir na biblioteca GitHub:', error.message);
    return { saved: false, reason: error.message };
  }
}

async function downloadImage(url, referer) {
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('IMAGE_URL_PROTOCOL_INVALID');
  const response = await fetch(parsed.href, {
    redirect: 'follow', signal: AbortSignal.timeout(12000),
    headers: { 'User-Agent': UA, Referer: referer || FPF, Accept: 'image/*,*/*;q=0.8' }
  });
  if (!response.ok) throw new Error('IMAGE_HTTP_' + response.status);
  const mime = (response.headers.get('content-type') || '').split(';')[0].toLowerCase();
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!mime.startsWith('image/') || !buffer.length || buffer.length > 5 * 1024 * 1024) throw new Error('IMAGE_INVALID_OR_TOO_LARGE');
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
    ['ZeroZero CDN', () => resolveZeroZero(requested)],
    ['Wikidata/Wikimedia', () => resolveWikidata(requested)],
    ['Wikimedia Commons Search', () => resolveCommonsImage(requested)],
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
      const source = resolved.source || provider;
      const persistence = await persistShieldToGitHub(requested, image);
      return {
        ok: true, team: requested, resolvedName: resolved.name,
        imageDataUrl: `data:${image.mime};base64,${image.buffer.toString('base64')}`,
        source, pageUrl: resolved.pageUrl, cached: false,
        librarySaved: persistence.saved,
        libraryPath: persistence.path || null,
        comparisonDistance: resolved.comparisonDistance ?? null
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
, 'i').test(filename);
      } catch { return false; }
    });

  // Não inventar um nome de ficheiro: se a página não revelar o escudo,
  // devolvemos erro explícito em vez de construir um URL potencialmente errado.
  const logo = logoCandidates[0];
  if (!logo) throw new Error('ZEROZERO_SHIELD_URL_NOT_PRESENT_ON_TEAM_PAGE');

  // 5. Devolve o URL integral; a descarga continua a ser manual pelo utilizador.
  return {
    team: lookupName,
    resolvedName: best.name || lookupName,
    url: logo.url,
    pageUrl: best.url,
    source: 'ZeroZero CDN',
    zeroZeroId: best.id
  };
}

async function resolveZeroZero(team) {
  // Pesquisa normal no ZeroZero. Não tenta contornar respostas 403/429:
  // se o site recusar o pedido, o fluxo passa às fontes alternativas.
  const lookupName = clean(teamLookupName(team));
  if (!lookupName) throw new Error('ZEROZERO_EMPTY_TEAM_NAME');

  const searchUrl = ZEROZERO + '/pesquisa?search_txt=' + encodeURIComponent(lookupName);
  const html = await fetchText(searchUrl, 12000);
  const links = extractLinks(html, ZEROZERO, /\\/(?:equipa|team|team_club)\\//i);

  const candidates = links.map(item => {
    const id = zeroZeroTeamId(item.url);
    const slug = (() => {
      try {
        const parts = new URL(item.url).pathname.split('/').filter(Boolean);
        return decodeURIComponent(parts.at(-2) || '').replace(/-/g, ' ');
      } catch {
        return '';
      }
    })();
    return {
      ...item,
      id,
      score: Math.max(scoreName(lookupName, item.name), scoreName(lookupName, slug))
    };
  }).filter(item => item.id && item.score >= 2000)
    .sort((a, b) => b.score - a.score);

  if (!candidates.length) throw new Error('ZEROZERO_TEAM_NOT_FOUND');

  const failures = [];
  for (const candidate of candidates.slice(0, 5)) {
    // Regra validada: o ID no final do URL da equipa é também o ID do
    // ficheiro de emblema no CDN público do ZeroZero.
    const imageUrl = 'https://cdn-img.staticzz.com/img/logos/equipas/' +
      candidate.id + '_imgbank.png';
    try {
      const image = await downloadImage(imageUrl, candidate.url);
      if (image.buffer.length < 500) throw new Error('IMAGE_TOO_SMALL');
      return {
        imageUrl,
        imageBuffer: image.buffer,
        imageMime: image.mime,
        pageUrl: candidate.url,
        name: candidate.name || lookupName,
        source: 'ZeroZero CDN'
      };
    } catch (error) {
      failures.push(candidate.id + ': ' + (error?.message || 'falha'));
    }
  }

  throw new Error('ZEROZERO_CDN_IMAGE_NOT_FOUND (' + failures.join('; ') + ')');
}

async function resolveWikidata(team) {
  const lookupName = lookupVariants(team)[lookupVariants(team).length - 1];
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

async function resolveCommonsImage(team) {
  const lookupName = lookupVariants(team)[lookupVariants(team).length - 1];
  if (!lookupName) throw new Error('COMMONS_EMPTY_TEAM_NAME');
  const endpoint = new URL('https://commons.wikimedia.org/w/api.php');
  endpoint.searchParams.set('action', 'query');
  endpoint.searchParams.set('generator', 'search');
  endpoint.searchParams.set('gsrsearch', lookupName + ' football club logo OR coat of arms OR crest');
  endpoint.searchParams.set('gsrnamespace', '6');
  endpoint.searchParams.set('gsrlimit', '30');
  endpoint.searchParams.set('prop', 'imageinfo');
  endpoint.searchParams.set('iiprop', 'url|extmetadata');
  endpoint.searchParams.set('iiurlwidth', '640');
  endpoint.searchParams.set('format', 'json');
  endpoint.searchParams.set('origin', '*');
  const response = await fetch(endpoint, {
    headers: { 'User-Agent': 'NomeacoesNucleo/1.0 (club badge lookup; Wikimedia Commons API)' },
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error('COMMONS_SEARCH_HTTP_' + response.status);
  const payload = await response.json();
  const pages = Object.values(payload.query?.pages || {});
  const candidates = pages.map(page => {
    const info = page.imageinfo?.[0];
    const title = String(page.title || '').replace(/^File:/i, '');
    const description = info?.extmetadata?.ImageDescription?.value || '';
    const license = info?.extmetadata?.LicenseShortName?.value || '';
    const titleScore = scoreName(lookupName, title);
    const descriptionScore = scoreName(lookupName, htmlText(description));
    const score = titleScore + (descriptionScore > 0 ? Math.min(1500, descriptionScore / 4) : 0) +
      (/logo|crest|coat of arms|badge|emblem|escudo|emblema/i.test(title + ' ' + description) ? 1800 : 0) -
      (/flag|kit|shirt|stadium|player|photo|match/i.test(title) ? 2500 : 0);
    return { title, url: info?.thumburl || info?.url, pageUrl: info?.descriptionurl, score, license };
  }).filter(item => item.url && /^https:\/\//i.test(item.url)).sort((a, b) => b.score - a.score);
  const best = candidates.find(item => item.score >= 1800);
  if (!best) throw new Error('COMMONS_CLUB_BADGE_NOT_FOUND');
  const image = await downloadImage(best.url, 'https://commons.wikimedia.org/');
  return { imageUrl: best.url, imageBuffer: image.buffer, imageMime: image.mime,
    pageUrl: best.pageUrl || 'https://commons.wikimedia.org/', name: lookupName,
    source: 'Wikimedia Commons (pesquisa pública)', license: best.license || null };
}
async function persistShieldToGitHub(team, image) {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPO;
  const branch = process.env.GITHUB_BRANCH || 'main';
  if (!token || !repo || !image?.buffer?.length) return { saved: false, reason: 'GITHUB_STORAGE_NOT_CONFIGURED' };

  const extension = image.mime === 'image/jpeg' ? 'jpg' :
    image.mime === 'image/webp' ? 'webp' : image.mime === 'image/svg+xml' ? 'svg' : 'png';
  const baseName = clean(teamLookupName(team)).normalize('NFD')
    .replace(/[\\u0300-\\u036f]/g, '')
    .replace(/[^a-zA-Z0-9 _.-]/g, '')
    .replace(/\\s+/g, ' ').trim().slice(0, 90);
  if (!baseName) return { saved: false, reason: 'INVALID_TEAM_FILENAME' };

  const filePath = 'public/escudos/' + baseName + '.' + extension;
  const apiUrl = 'https://api.github.com/repos/' + repo + '/contents/' +
    filePath.split('/').map(encodeURIComponent).join('/');
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: 'Bearer ' + token,
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json'
  };

  try {
    let sha;
    const current = await fetch(apiUrl + '?ref=' + encodeURIComponent(branch), {
      headers, signal: AbortSignal.timeout(10000)
    });
    if (current.ok) sha = (await current.json()).sha;
    else if (current.status !== 404) throw new Error('GITHUB_READ_HTTP_' + current.status);

    const put = await fetch(apiUrl, {
      method: 'PUT', headers, signal: AbortSignal.timeout(15000),
      body: JSON.stringify({
        message: 'Guardar escudo automaticamente: ' + baseName,
        content: image.buffer.toString('base64'),
        branch,
        ...(sha ? { sha } : {})
      })
    });
    if (!put.ok) {
      const detail = await put.text().catch(() => '');
      throw new Error('GITHUB_WRITE_HTTP_' + put.status + ': ' + detail.slice(0, 160));
    }
    const result = await put.json();
    return { saved: true, path: filePath, commit: result?.commit?.sha || null };
  } catch (error) {
    console.warn('[ESCUDO] não foi possível persistir na biblioteca GitHub:', error.message);
    return { saved: false, reason: error.message };
  }
}

async function downloadImage(url, referer) {
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('IMAGE_URL_PROTOCOL_INVALID');
  const response = await fetch(parsed.href, {
    redirect: 'follow', signal: AbortSignal.timeout(12000),
    headers: { 'User-Agent': UA, Referer: referer || FPF, Accept: 'image/*,*/*;q=0.8' }
  });
  if (!response.ok) throw new Error('IMAGE_HTTP_' + response.status);
  const mime = (response.headers.get('content-type') || '').split(';')[0].toLowerCase();
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!mime.startsWith('image/') || !buffer.length || buffer.length > 5 * 1024 * 1024) throw new Error('IMAGE_INVALID_OR_TOO_LARGE');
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
    ['ZeroZero CDN', () => resolveZeroZero(requested)],
    ['Wikidata/Wikimedia', () => resolveWikidata(requested)],
    ['Wikimedia Commons Search', () => resolveCommonsImage(requested)],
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
      const source = resolved.source || provider;
      const persistence = await persistShieldToGitHub(requested, image);
      return {
        ok: true, team: requested, resolvedName: resolved.name,
        imageDataUrl: `data:${image.mime};base64,${image.buffer.toString('base64')}`,
        source, pageUrl: resolved.pageUrl, cached: false,
        librarySaved: persistence.saved,
        libraryPath: persistence.path || null,
        comparisonDistance: resolved.comparisonDistance ?? null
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
