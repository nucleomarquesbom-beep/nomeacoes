import { chromium } from 'playwright-core';
import { Buffer } from 'node:buffer';
import { teamLookupName } from '../shared/team-normalize.mjs';

const ZEROZERO = 'https://www.zerozero.pt';
const ALLOWED_IMAGE_HOSTS = new Set(['www.zerozero.pt', 'zerozero.pt', 'cdn-img.staticzz.com']);

function clean(value) {
  return String(value ?? '').replace(/\\s+/g, ' ').trim();
}
function normalize(value = '') {
  return clean(teamLookupName(value)).normalize('NFD').replace(/[\\u0300-\\u036f]/g, '')
    .toUpperCase().replace(/[ºª°]/g, '').replace(/["'.,/()_-]/g, ' ')
    .replace(/\\b(?:SAD|SDUQ|OAF|SDQ|B)\\b/g, ' ').replace(/\\s+/g, ' ').trim();
}
function nameScore(a, b) {
  const x = normalize(a), y = normalize(b);
  if (!x || !y) return -1;
  if (x === y) return 10000;
  const xs = new Set(x.split(' ')), ys = new Set(y.split(' '));
  const common = [...xs].filter(token => ys.has(token)).length;
  return (x.includes(y) || y.includes(x) ? 2500 : 0) + common * 500 - Math.abs(x.length-y.length);
}
function safeImageUrl(raw, pageUrl) {
  try {
    const url = new URL(raw, pageUrl);
    if (url.protocol !== 'https:' || !ALLOWED_IMAGE_HOSTS.has(url.hostname.toLowerCase())) return null;
    if (!/\\/img\\/logos\\/equipas\\//i.test(url.pathname)) return null;
    return url.href;
  } catch { return null; }
}
function blockedStatus(status) {
  if (status === 403 || status === 429) {
    throw new Error('ZEROZERO_ACCESS_REFUSED_HTTP_' + status);
  }
}
async function navigate(page, url) {
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });
  if (!response) throw new Error('ZEROZERO_NO_NAVIGATION_RESPONSE');
  blockedStatus(response.status());
  if (!response.ok()) throw new Error('ZEROZERO_HTTP_' + response.status());
  const title = await page.title().catch(() => '');
  if (/captcha|access denied|robot check|verify you are human/i.test(title)) {
    throw new Error('ZEROZERO_AUTOMATION_CHALLENGE');
  }
  return response;
}

/**
 * Usa um Chromium remoto normal, sem user-agent falsificado, stealth, proxies
 * ou técnicas para ultrapassar controlos de acesso. Requer autorização do site
 * e ZEROZERO_BROWSER_WS_ENDPOINT configurado no servidor.
 */
export async function resolveZeroZeroWithBrowser(team) {
  const endpoint = process.env.ZEROZERO_BROWSER_WS_ENDPOINT;
  if (!endpoint) throw new Error('ZEROZERO_BROWSER_NOT_CONFIGURED');

  let browser;
  try {
    browser = await chromium.connectOverCDP(endpoint, { timeout: 15000 });
    const context = browser.contexts()[0] || await browser.newContext();
    const page = await context.newPage();
    page.setDefaultNavigationTimeout(25000);

    const query = clean(teamLookupName(team));
    if (!query) throw new Error('ZEROZERO_EMPTY_TEAM_NAME');
    const searchUrl = ZEROZERO + '/pesquisa?search_txt=' + encodeURIComponent(query);
    await navigate(page, searchUrl);

    const anchors = await page.locator('a[href]').evaluateAll(nodes => nodes.map(node => ({
      href: node.href,
      text: (node.innerText || node.getAttribute('aria-label') || '').trim()
    })));
    const candidates = anchors
      .filter(item => {
        try {
          const url = new URL(item.href);
          return url.origin === ZEROZERO && /^\\/(equipa|team|team_club)\\//i.test(url.pathname);
        } catch { return false; }
      })
      .map(item => ({ ...item, score: Math.max(nameScore(query, item.text), nameScore(query,
        (() => { try { return decodeURIComponent(new URL(item.href).pathname.split('/').filter(Boolean).at(-1) || '').replace(/-\\d+$/, '').replace(/-/g, ' '); } catch { return ''; } })()
      )) }))
      .filter(item => item.score >= 2000)
      .sort((a,b) => b.score-a.score);

    if (!candidates.length) throw new Error('ZEROZERO_TEAM_PAGE_NOT_FOUND');

    let selected = null;
    let selectedName = query;
    for (const candidate of candidates.slice(0, 3)) {
      await navigate(page, candidate.href);
      const og = await page.locator('meta[property="og:image"], meta[name="twitter:image"]')
        .first().getAttribute('content').catch(() => null);
      const imageUrl = og && safeImageUrl(og, page.url());
      if (imageUrl) {
        selected = imageUrl;
        selectedName = candidate.text || query;
        break;
      }
    }
    if (!selected) throw new Error('ZEROZERO_OG_IMAGE_NOT_FOUND');

    // Abre o URL da imagem num separador do próprio navegador e lê os bytes
    // devolvidos pelo servidor. Só aceita hosts oficiais conhecidos.
    const imagePage = await context.newPage();
    const imageResponse = await navigate(imagePage, selected);
    const mime = (imageResponse.headers()['content-type'] || '').split(';')[0].toLowerCase();
    if (!mime.startsWith('image/')) throw new Error('ZEROZERO_LOGO_RESPONSE_NOT_IMAGE');
    const imageBuffer = Buffer.from(await imageResponse.body());
    if (!imageBuffer.length) throw new Error('ZEROZERO_EMPTY_IMAGE');
    await imagePage.close();

    return {
      imageBuffer,
      imageMime: mime,
      imageUrl: selected,
      pageUrl: page.url(),
      name: selectedName,
      source: 'ZeroZero (Chromium autorizado)'
    };
  } catch (error) {
    // HTTP 403/429 e desafios são erros terminais; nunca há tentativa de os contornar.
    throw error;
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}
