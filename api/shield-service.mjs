import fs from 'node:fs/promises';
import path from 'node:path';
import { Buffer } from 'node:buffer';
import { teamLookupName } from '../shared/team-normalize.mjs';

const FPF = 'https://resultados.fpf.pt';
const ZEROZERO = 'https://www.zerozero.pt';
const ASSOCIATION_IDS = Array.from({ length: 22 }, (_, i) => 219 + i);
const UA = process.env.FPF_USER_AGENT || 'NAF-Marques-Bom-Nomeacoes/5.0';
const memory = new Map();
const inFlight = new Map();
let directoryPromise;

const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();
function normalize(value = '') {
  return clean(teamLookupName(value)).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[ºª°]/g, '').replace(/["'.,/()_-]/g, ' ')
    .replace(/\b(?:sad|sduq|oaf|sdq)\b/g, ' ').replace(/\s+/g, ' ').trim();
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
async function loadLocalDatabase() {
  const file = path.join(process.cwd(), 'public', 'clubes.json');
  try {
    const data = JSON.parse(await fs.readFile(file, 'utf8'));
    return Array.isArray(data.clubes) ? data.clubes : [];
  } catch { return []; }
}
async function findLocal(team) {
  const [clubs, files] = await Promise.all([
    loadLocalDatabase(),
    fs.readdir(path.join(process.cwd(), 'public', 'escudos')).catch(() => [])
  ]);
  const wanted = normalize(team);
  for (const club of clubs) {
    const names = [club.nome, club.alias, ...(club.aliases || [])].filter(Boolean);
    if (names.some(name => normalize(name) === wanted) && club.escudoLocal) {
      return { imageUrl: absolute(club.escudoLocal, 'https://local.invalid'), source: 'Base de dados local', name: club.nome };
    }
  }
  const match = files.find(file => /\.(png|jpe?g|webp|svg)$/i.test(file) && normalize(path.parse(file).name) === wanted);
  if (match) return { imageUrl: '/escudos/' + encodeURIComponent(match), source: 'Biblioteca local do Núcleo', name: path.parse(match).name, local: true };
  return null;
}
function extractLinks(html, base, pattern) {
  const out = [], re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi; let m;
  while ((m = re.exec(html))) { const href = absolute(m[1], base); if (href && pattern.test(href)) out.push({ url: href, name: htmlText(m[2]) }); }
  return out;
}
async function findFpfClub(team) {
  if (!directoryPromise) directoryPromise = Promise.all(ASSOCIATION_IDS.map(async id => {
    try { return extractLinks(await fetchText(`${FPF}/Club/Club?associationId=${id}`, 10000), FPF, /\/Club\/Details\?clubId=\d+/i).map(x => ({ ...x, associationId: id })); }
    catch { return []; }
  })).then(groups => [...new Map(groups.flat().map(x => [x.url, x])).values()]).catch(e => { directoryPromise = null; throw e; });
  const directory = await directoryPromise;
  const best = directory.map(x => ({ ...x, score: scoreName(team, x.name) })).sort((a,b) => b.score-a.score)[0];
  return best && best.score >= 2000 ? best : null;
}
function imageCandidates(html, pageUrl, wanted) {
  const out = [], re = /<(?:img|meta)\b[^>]*>/gi; let m;
  while ((m = re.exec(html))) {
    const tag = m[0], attr = name => (tag.match(new RegExp(name + '=["']([^"']+)["']','i')) || [])[1] || '';
    const raw = attr('src') || attr('data-src') || attr('data-lazy-src') || attr('content');
    const url = absolute(raw, pageUrl); if (!url) continue;
    const identity = [attr('alt'), attr('title')].join(' ');
    const hint = /logo|escudo|equipa|clube|badge|team/i.test(tag + ' ' + url) ? 700 : 0;
    const penalty = /facebook|instagram|google|app-store/i.test(url) ? -5000 : 0;
    out.push({ url, score: scoreName(wanted, identity) + hint + penalty });
  }
  return out.sort((a,b) => b.score-a.score);
}
async function resolveFpf(team) {
  const club = await findFpfClub(team);
  if (!club) throw new Error('FPF_CLUB_NOT_FOUND');
  const html = await fetchText(club.url);
  const image = imageCandidates(html, club.url, club.name).find(x => x.score > -1000);
  if (!image) throw new Error('FPF_SHIELD_IMAGE_NOT_FOUND');
  return { imageUrl: image.url, pageUrl: club.url, name: club.name, source: 'FPF', associationId: club.associationId };
}
async function resolveZeroZero(team) {
  const search = await fetchText(`${ZEROZERO}/pesquisa?search_txt=${encodeURIComponent(team)}`);
  const candidates = extractLinks(search, ZEROZERO, /\/equipa\//i)
    .map(x => ({ ...x, score: scoreName(team, x.name) })).sort((a,b) => b.score-a.score).slice(0, 12);
  for (const candidate of candidates) {
    if (candidate.score < 1500) continue;
    try {
      const html = await fetchText(candidate.url);
      const images = imageCandidates(html, candidate.url, candidate.name);
      const logo = images.find(x => /\/img\/logos\/equipas\//i.test(x.url)) || images.find(x => x.score > -1000);
      if (logo) return { imageUrl: logo.url, pageUrl: candidate.url, name: candidate.name, source: 'ZeroZero' };
    } catch { /* tenta o próximo resultado */ }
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
  if (local) {
    if (local.local) return { ok: true, team: requested, resolvedName: local.name, imageUrl: local.imageUrl, source: local.source, cached: false };
    const image = await downloadImage(local.imageUrl, FPF);
    return { ok: true, team: requested, resolvedName: local.name, imageDataUrl: `data:${image.mime};base64,${image.buffer.toString('base64')}`, source: local.source, cached: false };
  }
  let resolved;
  try { resolved = await resolveFpf(requested); }
  catch (fpfError) {
    try { resolved = await resolveZeroZero(requested); }
    catch (zzError) { throw new Error(`SHIELD_NOT_FOUND (FPF: ${fpfError.message}; ZeroZero: ${zzError.message})`); }
  }
  const image = await downloadImage(resolved.imageUrl, resolved.pageUrl);
  return { ok: true, team: requested, resolvedName: resolved.name, imageDataUrl: `data:${image.mime};base64,${image.buffer.toString('base64')}`, source: resolved.source, pageUrl: resolved.pageUrl, cached: false };
}
export async function resolveShield(team) {
  const key = normalize(team);
  if (!key) throw new Error('TEAM_REQUIRED');
  if (memory.has(key)) return memory.get(key);
  if (inFlight.has(key)) return inFlight.get(key);
  const job = resolveShieldNow(team).then(result => { memory.set(key, result); return result; }).finally(() => inFlight.delete(key));
  inFlight.set(key, job); return job;
}
export async function resolveShields(teams = []) {
  const unique = [...new Map(teams.map(clean).filter(Boolean).map(team => [normalize(team), team])).values()];
  const results = await Promise.all(unique.map(async team => { try { return await resolveShield(team); } catch (error) { return { ok: false, team, error: error?.message || 'SHIELD_NOT_FOUND' }; } }));
  return { ok: true, results, summary: { total: results.length, found: results.filter(x => x.ok).length, missing: results.filter(x => !x.ok).length } };
}
