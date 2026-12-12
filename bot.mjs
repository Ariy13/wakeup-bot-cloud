#!/usr/bin/env node
/**
 * coniro-bot — бот-администратор Telegram-канала https://t.me/wakeupdruzheinfo.
 * Собирает материалы по RSS-источникам, проверяет по ключевым словам,
 * формирует заметки и публикует их в канал по расписанию.
 *
 * Только Node.js (18+), внешних зависимостей нет: fetch, fs, crypto встроенные.
 *
 * Режимы:
 *   node bot.mjs once        — один проход (удобно для cron на VPS)
 *   node bot.mjs loop        — постоянный процесс, работает по postTimes
 *   node bot.mjs dry-run     — ничего не отправляет, печатает, что бы постилось
 *   node bot.mjs chatid      — показывает chat id канала/группы (бот должен быть участником)
 *   node bot.mjs check       — проверяет связку: токен, канал, права администратора
 *   node bot.mjs testpost    — один тестовый пост, чтобы проверить связку
 *   node bot.mjs dry-run --fixture fixtures/sample-rss.xml — тест без сети
 *
 *   * Секреты через переменные окружения: BOT_TOKEN, CHAT_ID, LLM_API_KEY, DRY_RUN=1, PORT, PROXY.
  * Локальный режим: node bot.mjs start (двойной клик по start-bot.bat), остановка - закрыть окно.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import https from 'node:https';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import { pathToFileURL } from 'node:url';

const ROOT = import.meta.dirname;
const cfg = loadJson(path.join(ROOT, 'config.json'));
const statePath = path.join(ROOT, cfg.stateFile || 'seen.json');

// секреты можно брать из переменных окружения (удобно для хостинга)
try { process.loadEnvFile(path.join(ROOT, '.env')); } catch { /* .env не обязательно */ }
if (process.env.BOT_TOKEN) cfg.botToken = process.env.BOT_TOKEN;
if (process.env.CHAT_ID) cfg.chatId = Number(process.env.CHAT_ID) || cfg.chatId;
if (process.env.LLM_API_KEY && cfg.llm) cfg.llm.apiKey = process.env.LLM_API_KEY;
if (process.env.IMAGE_API_KEY && cfg.image) cfg.image.apiKey = process.env.IMAGE_API_KEY;
if (process.env.IMAGE_TOKEN && cfg.image) cfg.image.token = process.env.IMAGE_TOKEN;

const args = process.argv.slice(2);
const mode = args[0] || 'once';
const fixture = argFlag('--fixture');
let dryRun = mode === 'dry-run' || process.env.DRY_RUN === '1';

/* ---------------- состояние удалённого управления (команды в Telegram) ---------------- */

let ownerId = Number(process.env.OWNER_ID || cfg.ownerId || 0) || null; // id владельца; первый /start сохраняется в .env
let postingPaused = process.env.START_PAUSED === '1' || cfg.startPaused === true; // облачная копия может стартовать на паузе
let wakeRequested = false; // «/post»: опубликовать сейчас, не дожидаясь интервала
let nextRunAt = 0; // время следующего планового поста (для /status)
let lastPostAt = 0; // время последней удачной публикации (для /status)
let commandOffset = 0; // offset для getUpdates, чтобы не разбирать старые сообщения заново

/* ---------------- конфиг и состояние ---------------- */

function loadJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function saveJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

function argFlag(name) {
  const i = process.argv.indexOf(name);
  return i === -1 ? null : process.argv[i + 1];
}

function seen() {
  if (!fs.existsSync(statePath)) return {};
  return loadJson(statePath);
}

function pruneSeen(store) {
  const ttlDays = cfg.seenTtlDays || 20;
  const cutoff = Date.now() - ttlDays * 86400000;
  for (const key of Object.keys(store)) {
    if (store[key] < cutoff) delete store[key];
  }
  return store;
}

/* ---------------- разбор RSS ---------------- */

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", ndash: '\u2013',
  mdash: '\u2014', nbsp: ' ', hellip: '\u2026', rsquo: '\u2019', ldquo: '\u201C',
  rdquo: '\u201D', lsquo: '\u2018', laquo: '\u00AB', raquo: '\u00BB',
  sbquo: '\u2018', bdquo: '\u201E', middot: '\u00B7', trade: '\u2122', deg: '\u00B0',
  copy: '\u00A9', reg: '\u00AE', times: '\u00D7',
};

function decodeEntities(text) {
  // ленты иногда пишут сущности дважды (&amp;laquo;), поэтому декодируем, пока
  // они ещё встречаются в тексте
  let value = String(text);
  for (let i = 0; i < 3; i++) {
    const next = value.replace(/&([a-z]+|#\d+);/gi, (m, code) => {
      if (code.startsWith('#')) return String.fromCodePoint(parseInt(code.slice(1), 10));
      return ENTITIES[code.toLowerCase()] || m;
    });
    if (next === value) break;
    value = next;
  }
  return value;
}

function tag(block, name) {
  const m = block.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, 'i'));
  if (!m) return '';
  let value = m[1].trim();
  const cdata = value.match(/^\<!\[CDATA\[([\s\S]*?)\]\]>$/);
  if (cdata) value = cdata[1].trim();
  // в RSS некоторых лент (Google News) описание приходит HTML-разметкой:
  // убираем теги, иначе в пост попадает кусок разметки
  return decodeEntities(value.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function firstImage(block) {
  // картинка в RSS бывает в enclosure, media:thumbnail, media:image или в описании
  const m = block.match(/<(?:enclosure|media:thumbnail|media:image)[^>]*\burl="([^"]+)"/i);
  if (m) return decodeEntities(m[1]);
  // у Bing News картинка — обычный текстовый тег News:Image
  const bing = block.match(/<News:Image[^>]*>([^<]+)<\/News:Image>/i);
  if (bing) return decodeEntities(bing[1].trim());
  const img = block.match(/<img[^>]*\bsrc="([^"]+)"/i);
  return img ? decodeEntities(img[1]) : '';
}

// Источник может быть лентой (RSS/Atom) или простой страницей сайта.
// Если это страница: сначала ищем анонсированную ленту, иначе берём заголовки-ссылки из HTML.
function looksLikeFeed(text) {
  return /<rss|<feed|<rdf:RDF/i.test(String(text).slice(0, 600));
}

function discoverFeed(html, baseUrl) {
  for (const block of String(html).match(/<link[^>]*>/gi) || []) {
    if (!/rel=["']?alternate["']?/i.test(block)) continue;
    if (!/application\/(rss|atom)\+xml/i.test(block)) continue;
    const href = (block.match(/href=["']([^"']+)["']/i) || [])[1];
    if (!href) continue;
    try {
      return new URL(href, baseUrl).href;
    } catch {
      return '';
    }
  }
  return '';
}

// Заголовки-ссылки со страницы сайта (для источников без ленты)
function parsePageItems(html, baseUrl) {
  const items = [];
  const used = new Set();
  for (const block of String(html).match(/<a[^>]*href=["'][^"']+["'][^>]*>[\s\S]*?<\/a>/gi) || []) {
    const href = (block.match(/href=["']([^"']+)["']/i) || [])[1];
    const title = decodeEntities(block.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')).trim();
    if (title.length < 35) continue; // короткие — меню, кнопки, навигация
    let link;
    try {
      link = new URL(href, baseUrl).href;
    } catch {
      continue;
    }
    if (!/^https?:\/\//i.test(link)) continue;
    if (/\.(jpg|jpeg|png|webp|gif|css|js|pdf)$/i.test(link)) continue;
    if (/\/(tag|category|rubric|rubrika|author|search|about|contacts|politics|sport)\//i.test(link)) continue;
    if (used.has(link)) continue;
    used.add(link);
    items.push({ title, link, description: '', published: null });
  }
  return items;
}

function parseRss(xml) {
  const items = [];
  const blocks = xml.match(/<item[\s\S]*?<\/item>/gi) || xml.match(/<entry[\s\S]*?<\/entry>/gi) || [];
  for (const block of blocks) {
    const title = tag(block, 'title');
    let link = tag(block, 'link');
    const guid = tag(block, 'guid');
    const pubDate = tag(block, 'pubDate') || tag(block, 'updated') || tag(block, 'dc:date');
    if (!title) continue;
    if (!/^https?:\/\//i.test(link) && /^https?:\/\//i.test(guid)) link = guid;
    if (!/^https?:\/\//i.test(link)) continue;
    // редиректы агрегаторов: yandex clck, Bing apiclick, Google News blob.
    // Bing и Yandex прячут адрес статьи в параметре url= — достаём его, иначе
    // в посте висит ссылка на поисковую страницу, а не на материал.
    if (/clck|news\.google\.com\/rss|apiclick/i.test(link)) {
      const decoded = decodeURIComponent(link);
      const param = decoded.match(/[?&]url=(https?:\/\/[^\s&]+)/i);
      if (param) link = param[1];
      else {
        const direct = decoded.match(/https?:\/\/(?!yandex|news\.google|bing)[\w./%\-+]+/i);
        if (direct) link = direct[0];
      }
    }
    items.push({
      title,
      link,
      image: firstImage(block),
      description: tag(block, 'description') || tag(block, 'summary') || tag(block, 'media:description'),
      // Bing RSS пишет издание тегом News:Source, картинку — News:Image
      source: tag(block, 'source') || tag(block, 'News:Source') || tag(block, 'category'),
      published: pubDate ? new Date(pubDate).getTime() : 0,
    });
  }
  return items;
}

/* ---------------- отбор по теме ---------------- */

function escapeRe(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Короткие слова («ИИ», «ДНК», «чип») ловим только как отдельное слово: иначе они
// находятся внутри обычных слов («России», «технически») и пропускают случайные новости.
function hasWord(text, word) {
  const w = String(word).toLowerCase();
  if (w.length <= 3) return new RegExp(`(^|[^a-zа-яё])${escapeRe(w)}([^a-zа-яё]|$)`, 'i').test(text);
  return text.toLowerCase().includes(w);
}

function matchesTopic(item, onlyGroups) {
  const words = cfg.keywords || [];
  const excludes = cfg.exclude || [];
  const text = `${item.title} ${item.description || ''}`.toLowerCase();
  if (excludes.some((word) => text.toLowerCase().includes(word.toLowerCase()))) return 0;

  // темы (topics) можно задавать отдельными группами: тематическая лента не требует
  // совпадения со словами, но если слова заданы — считаем score по всем группам.
  // у источника может быть "groups" — тогда считаются только эти группы
  const groups = cfg.topics || {};
  const chosen = onlyGroups
    ? Object.fromEntries(Object.entries(groups).filter(([name]) => onlyGroups.includes(name)))
    : groups;
  const all = Object.values(chosen).flat().concat(words);
  const inTitle = all.filter((word) => hasWord(item.title, word)).length;
  const inText = all.filter((word) => hasWord(text, word)).length;
  // тема должна быть в заголовке: если совпадения только в описании, это часто мусор
  // (бытовое, рецепт, подборка, реклама)
  if (cfg.requireTitleMatch !== false && !inTitle) return 0;
  const score = inTitle * 2 + inText;
  return score >= (cfg.minScore || 2) ? score : 0;
}

// ссылка ведёт на домен самого источника: если пользователь добавил сайт как источник,
// он хочет посты именно оттуда, и старый список блокировок не должен его резать
function fromOwnSource(link, src) {
  try {
    const host = new URL(link).hostname.toLowerCase();
    const own = new URL(src.url).hostname.toLowerCase();
    return host === own || host.endsWith('.' + own) || own.endsWith('.' + host);
  } catch { return false; }
}

function isBlockedDomain(link) {
  const list = cfg.blockedDomains || [];
  if (!list.length) return false;
  let host = '';
  try {
    host = new URL(link).hostname.toLowerCase();
  } catch {
    return false;
  }
  return list.some((domain) => host === domain || host.endsWith('.' + domain));
}

function excludedUrl(link) {
  const list = cfg.excludeUrl || [];
  return list.some((pattern) => new RegExp(pattern, 'i').test(String(link)));
}

function normKey(item) {
  const base = (item.title + '|' + item.link).toLowerCase().replace(/[^\w\sа-яё]/g, ' ').replace(/\s+/g, ' ');
  return crypto.createHash('sha1').update(base).digest('hex').slice(0, 12);
}

// нормализованный заголовок: без пунктуации и регистра. одна и та же новость
// у разных изданий отличается точкой/кавычками в заголовке — старый ключ такое
// не ловил, и пост дублировался
function normTitleKey(item) {
  const t = String(item.title || '').toLowerCase()
    .replace(/[^\w\sа-яё]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (t.length < 10) return ''; // короткий заголовок — ненадёжный идентификатор
  return 't:' + crypto.createHash('sha1').update(t).digest('hex').slice(0, 12);
}

// очищенная ссылка: у google/bing news ссылки-прокладки, у разных агрегаторов
// они разные; раскрываем google-ссылку, убираем параметры трекеров и ?query
function normLinkKey(item) {
  let link = String(item.link || '').trim();
  if (!link) return '';
  try { link = decodeGoogleLink(cleanLink(link)); } catch { /* остаётся как есть */ }
  link = link.replace(/[?#].*$/, '');
  if (link.length < 15) return '';
  return 'l:' + crypto.createHash('sha1').update(link).digest('hex').slice(0, 12);
}

function cleanLink(link) {
  try {
    const url = new URL(link);
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_|gclid|fbclid|igshid|mc_|pk)/i.test(key)) url.searchParams.delete(key);
    }
    return url.toString();
  } catch {
    return link;
  }
}

// Ссылки Google News — это закодированный кусок (blob), внутри которого лежит ссылка
// на оригинальную статью. Декодируем base64 и достаём её, чтобы в посте был адрес издания.
function decodeGoogleLink(link) {
  const m = String(link).match(/news\.google\.com\/rss\/articles\/([A-Za-z0-9_-]+)/);
  if (!m) return link;
  try {
    const raw = Buffer.from(m[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    const url = raw.match(/https?:\/\/[^\u0000-\u001f"\s]+/);
    if (url) return cleanLink(url[0]);
  } catch {}
  return link;
}

/* ---------------- здоровье источников ---------------- */

// url -> { fails, skipUntil }. Если источник подряд падает 2 раза (таймаут,
// 503, 403), пропускаем его на 15 минут: иначе мёртвая лента тратит по 25 секунд
// каждый цикл, и интервал постов превращается в «рандом».
const srcHealth = new Map();
const SOURCE_BACKOFF_MS = 15 * 60000;

async function collect() {
  const store = pruneSeen(seen());
  const maxAgeHours = cfg.maxAgeHours || 72;
  const out = [];
  const nowMs = Date.now();
  const active = cfg.sources.filter((src) => {
    if (src.needs_llm && !(cfg.llm && cfg.llm.enabled && cfg.llm.apiKey)) return false;
    // Google News работает только на постоянно включённом сервере (ON_VPS=1).
    // При локальном запуске эти источники пропускаем, иначе каждый запрос ждёт по 20 секунд.
    if (src.only_on_vps && process.env.ON_VPS !== '1') return false;
    // источник в «карантине» после серии ошибок — не тратим на него время цикла
    const h = srcHealth.get(src.url);
    if (h && h.skipUntil > nowMs) return false;
    return true;
  });

  // ленты качаем группами по 5: если идти по всем источникам по очереди,
  // один проход занимает несколько минут.
  // Поисковые агрегаторы (Google News, Bing News) считают лимит на общий выходной IP
  // прокси, поэтому их качаем по одному с паузой между запросами.
  const isAggregator = (src) => /news\.google\.com|bing\.com\/news/i.test(src.url);
  const rest = active.filter((src) => !isAggregator(src));
  const aggregatorSources = active.filter(isAggregator);
  const aggregatorDelayMs = cfg.googleSourceDelayMs || 3000;

  const fetched = [];
  const batches = [];
  for (let i = 0; i < rest.length; i += 5) batches.push(rest.slice(i, i + 5));
  for (const batch of batches) {
    const group = await Promise.all(batch.map(fetchSource));
    fetched.push(...group);
    await sleep(400);
  }

  for (const src of aggregatorSources) {
    const got = await fetchSource(src);
    if (got) fetched.push(got);
    await sleep(aggregatorDelayMs);
  }

  async function fetchSource(src) {
    try {
      const xml = fixture ? fs.readFileSync(path.resolve(ROOT, fixture), 'utf8') : await fetchText(src.url);
      srcHealth.delete(src.url); // источник живой — карантин сбрасываем
      return { src, xml };
    } catch (err) {
      log(`источник ${src.name}: ${err.message}`);
      if (!fixture) {
        const h = srcHealth.get(src.url) || { fails: 0, skipUntil: 0 };
        h.fails++;
        if (h.fails >= 2) {
          h.skipUntil = Date.now() + SOURCE_BACKOFF_MS;
          h.fails = 0;
          log(`источник ${src.name}: две ошибки подряд — пропускаю его на 15 мин, чтобы цикл не длился часами`);
        }
        srcHealth.set(src.url, h);
      }
      return null;
    }
  }

  for (const got of fetched) {
    if (!got) continue;
    const { src, xml } = got;
    // страница сайта вместо ленты: пробуем найти её RSS, иначе читаем заголовки из HTML
    let content = xml;
    if (!fixture && !looksLikeFeed(content)) {
      const feed = src.feed || discoverFeed(content, src.url);
      if (feed) {
        try {
          content = await fetchText(feed);
        } catch (err) {
          log(`источник ${src.name}: лента ${feed}: ${err.message}`);
        }
      }
    }
    let taken = 0;
    const quota = src.quota || cfg.maxItemsPerSource || 3;
    for (const item of looksLikeFeed(content) ? parseRss(content) : parsePageItems(content, src.url)) {
      if (taken >= quota) break;
      if (!fixture && maxAgeHours && item.published && Date.now() - item.published > maxAgeHours * 3600000) continue;
      // тематический фильтр убран: источники выбирает пользователь, бот берёт из них всё.
      // остались только его собственные ручные ручки: стоп-слова и заблокированные домены.
      // домен добавленного пользователя источника не блокируем никогда — иначе его
      // собственные ссылки молча игнорировались бы старым списком блокировок
      if (!fromOwnSource(item.link, src) && isBlockedDomain(item.link)) continue;
      if (excludedUrl(item.link)) continue;
      const stopText = `${item.title} ${item.description || ''}`.toLowerCase();
      if ((cfg.filters?.blockedKeywords || []).some((w) => w && stopText.includes(String(w).toLowerCase()))) continue;
      const score = 1;
      // дедупликация по трём ключам: старый (заголовок+ссылка), нормализованный
      // заголовок и очищенная ссылка. одну и ту же новость часто приносят
      // несколько источников сразу (прямая лента, Google News, Bing News) с
      // разными ссылками — без сверки по заголовку и чистой ссылке она
      // публиковалась повторно
      const key = normKey(item);
      const titleKey = normTitleKey(item);
      const linkKey = normLinkKey(item);
      if (store[key] || (titleKey && store[titleKey]) || (linkKey && store[linkKey])) continue;
      store[key] = Date.now();
      if (titleKey) store[titleKey] = Date.now();
      if (linkKey) store[linkKey] = Date.now();
      taken++;
      // для поисковых запросов (Google News, Bing News) поле source — это издание,
      // для обычных лент — имя источника
      const sourceLabel = item.source || src.name;
      out.push({
        ...item,
        score,
        lang: src.lang || 'ru',
        link: decodeGoogleLink(cleanLink(item.link)),
        sourceLabel,
        sourceName: src.name,
        sourceUrl: src.url,
        emoji: src.emoji || cfg.emoji,
        key,
      });
    }
  }
  // сначала материалы с прямой ссылкой на статью: их можно перепроверить и показать
  // коротким адресом; ссылки агрегаторов (Google News blob) непрозрачны и не проверяются
  const direct = (item) => (cfg.preferDirectLinks === false ? 0 : /^https?:\/\//i.test(item.link) && !/news\.google\.com/i.test(item.link) ? 1 : 0);
  out.sort((a, b) => direct(b) - direct(a) || b.score - a.score || (b.published || 0) - (a.published || 0));
  if (!dryRun) saveJson(statePath, store);
  return out;
}

const PROXY = process.env.PROXY || cfg.proxy || '';
let reachedTelegram = false; // становится true, когда ответ пришёл от Telegram API
let lastImageAt = 0; // последний запрос к генератору картинок (нужен из-за лимита частоты)

// Один сетевой слой: обычно прямой fetch; если задан PROXY (например http://127.0.0.1:1080),
// идёт через CONNECT-туннель этого прокси. Так работает и Telegram API, когда прямое
// соединение к api.telegram.org блокируется.
// единый вид ответа: и для запроса через прокси, и для прямого fetch
function normalizeResponse(status, headers, raw) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    bytes: () => raw,
    text: () => raw.toString('utf8'),
    json: () => JSON.parse(raw.toString('utf8')),
  };
}

async function httpRequest(url, options = {}) {
  const timeout = options.timeoutMs || cfg.timeoutMs || 20000;
  // options.direct — идти в обход прокси: Pollinations блокирует чужие прокси-IP (400/403),
  // а напрямую отдаёт картинки и перевод без проблем
  if (!PROXY || options.direct) {
    const res = await fetch(url, {
      method: options.method || 'GET',
      headers: options.headers,
      body: options.body,
      signal: AbortSignal.timeout(timeout),
    });
    // ответ fetch приводим к тому же виду, что даёт запрос через прокси,
    // иначе bytes()/headers[] работают по-другому и картинка «ломается»
    return normalizeResponse(res.status, Object.fromEntries(res.headers.entries()), Buffer.from(await res.arrayBuffer()));
  }
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    // Для обычных http-адресов часть прокси (ProxyFire) не принимает CONNECT,
    // а принимает прямой запрос с полным URL — это второй способ, он же запасной.
    if (target.protocol === 'http:' && /^http/i.test(proxyProtocol(PROXY))) {
      return forwardHttpRequest(target, options, timeout, resolve, reject);
    }
    const isSocks = proxyProtocol(PROXY) === 'socks5';
    // http:// адрес через SOCKS идёт без TLS (порт 80): иначе TLS на 80 порту не поднимается
    const secure = target.protocol !== 'http:';
    const req = (secure ? https : http).request(
      {
        host: target.hostname,
        port: target.port || (secure ? 443 : 80),
        path: target.pathname + target.search,
        method: options.method || 'GET',
        headers: options.headers,
        agent: !secure && isSocks ? proxyHttpAgent() : proxyAgent(),
        timeout,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () => {
          clearTimeout(watchdog);
          const raw = Buffer.concat(chunks);
          const status = res.statusCode;
          const loc = res.headers['location'];
          // редирект: повторяем запрос по новому адресу (ленты и картинки часто отдают 301)
          if ([301, 302, 303, 307, 308].includes(status) && loc && (options._redirects || 0) < 3) {
            resolve(httpRequest(new URL(loc, url).href, { ...options, _redirects: (options._redirects || 0) + 1 }));
            return;
          }
          resolve(normalizeResponse(status, res.headers, raw));
        });
      }
    );
    // watchdog: сайт может прислать заголовки и «тянуть» тело ответа сколько угодно
    const watchdog = setTimeout(() => {
      req.destroy(new Error(`таймаут ответа (${timeout} мс)`));
    }, timeout);
    req.on('error', (err) => {
      clearTimeout(watchdog);
      reject(err);
    });
    req.on('timeout', () => {
      req.destroy(new Error('таймаут соединения'));
    });
    req.end(options.body);
  });
}

function proxyAgent() {
  return new ProxyTunnelAgent(PROXY, cfg.timeoutMs || 20000);
}

// тот же SOCKS-туннель, но для обычных http:// адресов: соcket без TLS
function proxyHttpAgent() {
  return new ProxyPlainAgent(PROXY, cfg.timeoutMs || 20000);
}

class ProxyPlainAgent extends http.Agent {
  constructor(proxyUrl, timeoutMs = 20000) {
    super();
    this.proxy = new URL(proxyUrl);
    this.timeoutMs = timeoutMs;
  }

  createConnection(options, callback) {
    const host = options.hostname || options.host;
    const port = options.port || 80;
    const socket = net.connect({ host: this.proxy.hostname, port: Number(this.proxy.port) || 1080 });
    const ms = options.timeout || this.timeoutMs;
    socket.setTimeout(ms, () => {
      socket.destroy();
      callback(new Error(`таймаут прокси (${ms} мс)`));
    });
    socket.once('error', callback);
    socket.once('connect', () => {
      socksConnect(socket, this.proxy, host, port, (err) => {
        if (err) { socket.destroy(); return callback(err); }
        callback(null, socket);
      });
    });
  }
}

function proxyProtocol(proxyUrl) {
  const p = new URL(proxyUrl).protocol.replace(':', '');
  if (p && p !== 'null') return p;
  if (/^socks5?/i.test(proxyUrl)) return 'socks5';
  return 'http';
}

// Обычный (forward) прокси: запрос с полным URL и заголовком Proxy-Authorization.
function forwardHttpRequest(target, options, timeout, resolve, reject) {
  const proxyUrl = new URL(PROXY);
  const socket = net.connect({ host: proxyUrl.hostname, port: Number(proxyUrl.port) || 80 });
  socket.setTimeout(timeout);
  const auth = authHeader(proxyUrl);
  const lines = [
    `${options.method || 'GET'} ${target.href} HTTP/1.1`,
    `Host: ${target.hostname}`,
    'Connection: close',
    ...(auth ? [auth] : []),
    ...(options.body ? [`Content-Length: ${Buffer.byteLength(options.body)}`] : []),
    ...Object.entries(options.headers || {}).map(([k, v]) => `${k}: ${v}`),
    '',
    '',
  ];
  let status = 0;
  let body = [];
  let headers = {};
  let headersDone = false;
  socket.once('error', reject);
  socket.once('timeout', () => { socket.destroy(); reject(new Error('таймаут соединения')); });
  socket.on('data', (chunk) => {
    if (!headersDone) {
      const text = chunk.toString('utf8');
      const split = text.split('\r\n\r\n');
      const headLines = split[0].split('\r\n');
      status = Number((headLines[0].split(' ')[1] || '0'));
      for (const line of headLines.slice(1)) {
        const at = line.indexOf(':');
        if (at > 0) headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
      }
      headersDone = true;
      const rest = text.indexOf('\r\n\r\n');
      if (rest >= 0) body.push(Buffer.from(chunk.subarray(rest + 4)));
      return;
    }
    body.push(Buffer.from(chunk));
  });
  socket.on('end', () => {
    const raw = Buffer.concat(body);
    const ok = status >= 200 && status < 300;
    resolve({
      ok,
      status,
      headers,
      bytes: () => raw,
      text: () => raw.toString('utf8'),
      json: () => JSON.parse(raw.toString('utf8')),
    });
  });
  socket.write(Buffer.concat([Buffer.from(lines.join('\r\n')), Buffer.from(options.body || '')]));
}

class ProxyTunnelAgent extends https.Agent {
  constructor(proxyUrl, timeoutMs = 20000) {
    super();
    this.proxy = new URL(proxyUrl);
    this.timeoutMs = timeoutMs;
  }

  createConnection(options, callback) {
    const host = options.hostname || options.host;
    const port = options.port || 443;
    const isSocks = proxyProtocol(this.proxy.href) === 'socks5';
    const socket = net.connect({
      host: this.proxy.hostname,
      port: Number(this.proxy.port) || (isSocks ? 1080 : 80),
    });
    // если прокси на домене не отвечает (SOCKS CONNECT висит), соединение
    // закрываем по таймауту — иначе один источник останавливает весь проход
    const ms = options.timeout || this.timeoutMs;
    socket.setTimeout(ms, () => {
      socket.destroy();
      callback(new Error(`таймаут прокси (${ms} мс)`));
    });
    socket.once('error', callback);
    socket.once('connect', () => {
      if (isSocks) {
        socksConnect(socket, this.proxy, host, port, (err) => {
          if (err) { socket.destroy(); return callback(err); }
          secureSocket(socket, options, host, callback);
        });
        return;
      }
      const auth = authHeader(this.proxy);
      socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}\r\n${auth || ''}\r\n`);
      socket.once('data', (chunk) => {
        const first = chunk.toString('utf8').split('\n')[0].trim();
        if (!/^HTTP\/1\.[01] 200/.test(first)) {
          socket.destroy();
          return callback(new Error(`прокси не ответил на CONNECT: ${first || 'пустой ответ'}`));
        }
        secureSocket(socket, options, host, callback);
      });
    });
  }
}

function authHeader(proxy) {
  if (!proxy.username || !proxy.password) return '';
  const user = decodeURIComponent(proxy.username);
  const pass = decodeURIComponent(proxy.password);
  return `Proxy-Authorization: Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
}

function secureSocket(socket, options, host, callback) {
  const secure = tls.connect({ socket, servername: options.servername || host }, () => callback(null, secure));
  secure.once('error', callback);
}

// Минимальный SOCKS5 (RFC 1928 + пароль): приветствие, выбор метода, CONNECT.
// Tor обычно слушает 127.0.0.1:9050.
function socksConnect(socket, proxy, host, port, done) {
  const needAuth = proxy.username && proxy.password;
  const methods = needAuth ? [0x02, 0x00] : [0x00];
  socket.write(Buffer.from([5, methods.length, ...methods]));

  socket.once('data', (greeting) => {
    if (greeting[0] !== 5) return done(new Error(`SOCKS: неожиданное приветствие (${greeting[0]})`));
    const chosen = greeting[1];
    if (chosen === 0) return request();
    if (chosen === 2) {
      const user = Buffer.from(decodeURIComponent(proxy.username));
      const pass = Buffer.from(decodeURIComponent(proxy.password));
      socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]));
      socket.once('data', (reply) => {
        if (reply[0] !== 1 || reply[1] !== 0) return done(new Error('SOCKS: авторизация не прошла'));
        request();
      });
      return;
    }
    return done(new Error(`SOCKS: сервер не выбрал метод (${chosen})`));
  });

  function request() {
    const hostBuf = Buffer.from(host);
    // ProxyFire/Tor принимает адрес как имя домена (тип 3). Числовой IP оставляем
    // только если это действительно IP-адрес.
    const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
    const atyp = isIp ? 1 : 3;
    socket.write(Buffer.from([5, 1, 0, atyp, hostBuf.length, ...hostBuf, port >> 8, port & 255]));
    socket.once('data', (reply) => {
      if (reply[0] !== 5) return done(new Error(`SOCKS: неожиданный ответ (${reply[0]})`));
      if (reply[1] !== 0) return done(new Error(`SOCKS: CONNECT отклонён (код ${reply[1]})`));
      const atyp = reply[3];
      const addrLen = atyp === 1 ? 4 : atyp === 3 ? reply[4] : atyp === 4 ? 16 : 0;
      const consumed = 5 + addrLen;
      if (reply.length > consumed) socket.unshift(reply.subarray(consumed));
      done();
    });
  }
}

async function fetchWithRetries(url, attempts = 3) {
  // через Tor/Tor-прокси соединение иногда обрывается на TLS; повтор обычно помогает.
  // 429 тоже повторяем с увеличенной паузой: лимит частоты считается на общем IP прокси.
  let last = null;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetchWithRedirects(url);
      if (res.ok) return res;
      last = new Error(`HTTP ${res.status}`);
      if (res.status === 429) await sleep(4000 * (i + 1));
      else if (res.status >= 500) await sleep(1500 * (i + 1));
      else return res; // 4xx не лечится повтором, возвращаем как есть
    } catch (err) {
      last = err;
      if (i + 1 < attempts) await sleep(1500 * (i + 1));
    }
  }
  throw last;
}

async function fetchWithRedirects(url) {
  // редиректы: RSS-источники часто отдают 301, поэтому идём за Location до 5 раз
  for (let hop = 0; hop <= 5; hop++) {
    const res = await httpRequest(url, {
      headers: { 'user-agent': cfg.userAgent || 'coniro-bot/1.0 (+https://telegram.org)' },
    });
    if (res.ok) return res;
    const location = res.headers?.get ? res.headers.get('location') : res.headers?.location;
    if (res.status >= 300 && res.status < 400 && location) {
      url = new URL(location, url).href;
      continue;
    }
    throw new Error(`HTTP ${res.status}`);
  }
  throw new Error('слишком много редиректов');
}

async function fetchText(url) {
  return (await fetchWithRetries(url)).text();
}

// Картинку качаем как байты: Telegram скачивает ссылку со своего сервера, и сайты
// часто отказывают (закрытая картинка). Тогда бот качает сам — через прокси — и
// загружает картинку файлом.
async function fetchBytes(url) {
  const res = await fetchWithRetries(url);
  const raw = res.bytes();
  const type = res.headers['content-type'];
  return { bytes: raw, type: type || 'application/octet-stream' };
}

/* ---------------- текст поста ---------------- */

// Подпись под картинкой ограничена 1024 символами — обрываем по концу предложения,
// чтобы пост не заканчивался на середине фразы.
function clampCaption(text, limit = 1024) {
  const plain = String(text || '');
  if (plain.length <= limit) return plain;
  let cut = plain.slice(0, limit);
  const lastDot = Math.max(cut.lastIndexOf('.'), cut.lastIndexOf('!'), cut.lastIndexOf('?'), cut.lastIndexOf('\n'));
  if (lastDot > limit * 0.6) cut = cut.slice(0, lastDot);
  // нельзя обрывать внутри HTML-тега или сущности: иначе Telegram отклонит пост
  // (в хвосте останется битый <a ...> без закрывающей скобки)
  const openTag = cut.lastIndexOf('<');
  const closeTag = cut.lastIndexOf('>');
  if (openTag > closeTag) cut = cut.slice(0, openTag);
  const amp = cut.lastIndexOf('&');
  const semi = cut.lastIndexOf(';');
  if (amp > semi) cut = cut.slice(0, amp);
  return cut.trim();
}

function escapeHtml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Оформление поста в Telegram (HTML): жирный, курсив, весь пост цитатой.
// Теги тоже занимают место в лимите 1024, поэтому его учитываем при сокращении текста.
function formatOverhead() {
  let n = 0;
  if (cfg.formatBold) n += 7;   // <b> </b>
  if (cfg.formatItalic) n += 7; // <i> </i>
  if (cfg.formatQuote) n += 25; // <blockquote> </blockquote>
  return n;
}

function formatText(text) {
  const t = String(text || '').trim();
  if (!t) return '';
  let out = t;
  if (cfg.formatBold && cfg.formatItalic) out = `<b><i>${out}</i></b>`;
  else if (cfg.formatBold) out = `<b>${out}</b>`;
  else if (cfg.formatItalic) out = `<i>${out}</i>`;
  if (cfg.formatQuote) out = `<blockquote>${out}</blockquote>`;
  return out;
}

// Подпись поста: ссылки на каналы автора. В Telegram <a> показывает то, что написано,
// поэтому в тексте будет короткое @канал вместо длинной ссылки.
function signatureText() {
  const channels = cfg.channels || [];
  const template = cfg.signature || '📢 {channels}';
  const links = channels.map((channel) => {
    const name = String(channel).replace(/^https?:\/\/(t\.me|telegram\.me)\//i, '').replace(/^@/, '').trim();
    return name ? `<a href="https://t.me/${name}">@${name}</a>` : '';
  }).filter(Boolean);
  if (!links.length) return template.includes('{channels}') ? '' : template.trim();
  return template.replace('{channels}', links.join(cfg.signatureSeparator || ' · ')).trim();
}

// Короткий видимый текст ссылки: домен + короткий хвост вместо длинного URL.
// Google News ссылки сейчас непрозрачные «blob», поэтому показываем источник, а не их хвост.
function shortLinkText(item) {
  const link = item.link || '';
  const isGoogle = /news\.google\.com/i.test(link);
  const source = item.sourceLabel || item.sourceName || item.source || '';
  if (isGoogle) return String(source).trim() || 'читать';
  try {
    const url = new URL(link);
    const host = url.hostname.replace(/^www\./, '');
    const path = url.pathname.replace(/^\/+|\/+$/g, '').slice(0, 36);
    return (path ? `${host}/${path}` : host).slice(0, 60);
  } catch {
    return String(link).slice(0, 60);
  }
}

function linkAnchor(link, text) {
  // & кодируем первым, чтобы не задвоить кавычки; без этого Telegram отклоняет пост
  const safe = String(link).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  return `<a href="${safe}">${escapeHtml(text || shortLinkText({ link }))}</a>`;
}

// Перепроверка ссылки перед публикацией: открываем её и смотрим ответ.
// Если ссылка не открывается — возвращаем null, пост публикуется без неё
// (или с ссылкой источника из RSS, если она живая).
async function verifyLink(link) {
  if (!cfg.verifyLinks || dryRun) return link;
  // ссылку агрегатора (Google News «blob») проверить нельзя: страница закрыта капчей.
  // её оставляем, но такие материалы идут после тех, у кого есть прямой адрес статьи
  if (/news\.google\.com\/rss\/articles/i.test(link)) {
    log('ссылка агрегатора — проверить нельзя (капча), беру прямой адрес статьи когда он есть');
    return cfg.allowAggregatorLinks === false ? null : link;
  }
  try {
    const res = await httpRequest(link, {
      headers: { 'user-agent': cfg.userAgent || 'coniro-bot/1.0 (+https://telegram.org)' },
      timeoutMs: cfg.linkCheckTimeoutMs || 15000,
    });
    const status = res?.status || 0;
    if (status >= 200 && status < 400) return link;
    log(`ссылка не открылась (HTTP ${status}): ${String(link).slice(0, 70)}`);
    return null;
  } catch (err) {
    // сетевой сбой или таймаут прокси не значит, что ссылка битая — подтвердить нечем.
    // Раньше такой пост пропускался, и нестабильный прокси съедал хорошие материалы;
    // теперь публикуем, отметив в логе. Битые ссылки (HTTP 4xx/5xx) по-прежнему отсекаются выше.
    log(`ссылка не проверена (${err.message}) — публикую без проверки`);
    return link;
  }
}

// Картинка для поста. Порядок по умолчанию: сгенерированная -> из источника -> запасная
// (images/). Сгенерированная возможна только когда есть ключ сервиса генерации;
// файлы в images/ можно класть вручную (имя = заголовок поста или fallback.jpg).
function slugify(text) {
  return String(text).toLowerCase().replace(/[^a-zа-я0-9]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 60);
}

// Генерация картинки. Два варианта:
// 1) без ключа — Pollinations (бесплатный генератор, работает через прокси);
// 2) с ключом — любой OpenAI-совместимый эндпоинт /images/generations (cfg.image.apiKey).
// Возвращает { bytes, type } — картинку качаем сами, потому что Telegram не всегда
// может взять ссылку; байты надёжнее.
function hashSeed(text) {
  let h = 2166136261;
  for (const ch of String(text)) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 16777619);
  }
  // >>> 0 обязателен: иначе хэш бывает отрицательным, а Pollinations отвергает
  // seed<0 («Query parameter validation failed»), и генерация молча ломалась
  return (h >>> 0) % 2147483647;
}

// Промпт для генерации: фотореализм + ротация стилей, чтобы картинки не повторялись.
// Вариант стиля выбирается по хэшу заголовка — один пост = стабильная картинка,
// разные посты = разные кадры.
const IMAGE_BASE_PROMPT = 'photorealistic documentary photograph, natural lighting, realistic scene, shot on DSLR 50mm, true colors, detailed textures, no text, no letters, no captions, no watermark, no logo, no labels, not cartoon, not anime, not 3d render';
const IMAGE_STYLE_VARIANTS = [
  'photojournalism reportage style',
  'cinematic still frame, soft dramatic light',
  'close-up macro detail shot',
  'wide establishing landscape shot',
  'vintage archive film photograph, subtle grain',
  'museum artifact still-life photography',
  'overcast daylight, muted colors, documentary mood',
  'golden hour light, shallow depth of field',
];

// Конкретные сцены по ключевым словам поста: картинка обязана иллюстрировать
// саму новость (газ → горелка и труба, а не случайное фото). Первое совпадение —
// главный сюжет, второе — обычно флаг или деталь. Сцены на английском: генератор
// понимает их точнее.
// правила идут от самых конкретных к общим: первая совпавшая сцена = главный сюжет картинки
const IMAGE_SCENES = [
  { words: ['тоннел', 'подземн', 'подземель', 'катакомб', 'лабиринт'], scene: 'a narrow ancient stone tunnel carved through rock, torch light on old walls' },
  { words: ['пирамид', 'сфинкс', 'гиза'], scene: 'the great pyramid of giza at dusk, sand at its base' },
  { words: ['нло', 'уфо', 'тарелка', 'неопознанн', 'пришелец', 'инопланет'], scene: 'a glowing disc-shaped ufo silhouette hovering over a dark field at night' },
  { words: ['нанотех', 'микрочип', 'чип', 'процессор', 'полупроводник'], scene: 'extreme macro shot of a silicon microchip on a green circuit board' },
  { words: ['искусственн', 'нейросет', 'робот', 'алгоритм'], scene: 'a humanoid robot head on a laboratory workbench with cables' },
  { words: ['вулкан', 'землетрясен', 'сейсм', 'магнитн'], scene: 'a seismograph needle tracing lines on paper, storm sky outside a window' },
  { words: ['монет', 'клад', 'сокровищ', 'слиток'], scene: 'ancient gold coins spilling from a clay pot onto a dark table' },
  { words: ['самолет', 'летательн', 'бпк', 'дрон', 'сб'], scene: 'a drone silhouette against an overcast sky' },
  { words: ['радиоактив', 'радиаци', 'дозиметр', 'изотоп'], scene: 'a geiger counter on a table showing an elevated reading' },
  { words: ['бункер', 'шахт', 'рудник'], scene: 'a long concrete underground bunker corridor with lamps along the wall' },
  { words: ['океан', 'подводн', 'глубоководн', 'затонувш'], scene: 'deep sea submersible light beam cutting dark underwater water' },
  { words: ['собор', 'храм', 'церков', 'монастыр', 'визант', 'софи'], scene: 'old cathedral interior with a huge dome, mosaics and candles' },
  { words: ['газ', 'трубопровод', 'голубое топливо', 'газохранилище', 'тэс'], scene: 'a close-up of a blue gas flame on an industrial gas burner, steel pipes and pressure gauges behind' },
  { words: ['нефть', 'бензин', 'нефтепровод', 'скважин', 'буров'], scene: 'an oil pumpjack nodding over an oil field under a grey sky' },
  { words: ['электростанц', 'атом', 'реактор', 'турбин'], scene: 'a power plant control room with old analog panels and blinking indicators' },
  { words: ['спутник', 'радар', 'антенн'], scene: 'a large radio dish antenna against the evening sky' },
  { words: ['погоду', 'климат', 'наводнен', 'ураган', 'жара', 'мороз'], scene: 'dramatic storm clouds over a flooded city street' },
  { words: ['европа', 'евросоюз', 'европейск', 'брюссел'], scene: 'the european union flag, blue with a circle of golden stars' },
  { words: ['росси', 'кремл', 'москв'], scene: 'the russian flag visible behind an official building' },
  { words: ['сша', 'америк', 'вашингтон', 'пентагон', 'цру', 'фб'], scene: 'the united states flag on a flagpole near a government building' },
  { words: ['кита'], scene: 'the chinese flag with five stars near a modern factory' },
  { words: ['украин'], scene: 'the blue and yellow ukrainian flag' },
  { words: ['нато', 'альянс', 'военн', 'солдат', 'учени'], scene: 'military convoy trucks on a road at dawn' },
  { words: ['архив', 'документ', 'засекреч', 'расшифров', 'декласс', 'дело'], scene: 'a stack of declassified paper documents with red stamps on a desk' },
  { words: ['археолог', 'раскоп', 'артефакт', 'оопарт', 'ойарт', 'захорон', 'курган', 'древн'], scene: 'ancient pottery and stone artifacts at an archaeological excavation site' },
];

function imageScenes(item) {
  const hay = `${item.title} ${item.description || ''}`.toLowerCase();
  const found = [];
  for (const rule of IMAGE_SCENES) {
    if (rule.words.some((w) => hay.includes(w))) found.push(rule.scene);
    if (found.length >= 2) break;
  }
  return found;
}

// планировщик кадра: бесплатный ИИ читает суть новости и отвечает двумя строками —
// QUERY (2-4 слова для поиска реальной фотографии) и SCENE (что нарисовать).
// так картинка соответствует смыслу поста, а не просто первой попавшейся теме
const PHOTO_SYSTEM = 'You choose one photo for a news post. Reply EXACTLY two lines and nothing else:\n'
  + 'QUERY: 2-4 english search words naming the main physical object of this news\n'
  + 'SCENE: up to 16 english words describing ONE photo that illustrates this exact news; '
  + 'name concrete objects and places; no portraits unless the news is about a person; no text in image';

function parsePhotoPlan(raw) {
  const s = String(raw || '');
  const q = s.match(/QUERY:\s*(.+)/i)?.[1]?.trim() || '';
  const sc = s.match(/SCENE:\s*(.+)/i)?.[1]?.trim() || '';
  return { query: q.slice(0, 60), scene: sc.slice(0, 180) };
}

async function photoPlan(item) {
  const t = cfg.translate || {};
  if (t.enabled === false) return;
  const key = `photo|${String(item.title).toLowerCase()}`;
  if (trCache.has(key)) {
    const p = parsePhotoPlan(trCache.get(key));
    if (p.query) item.photoQuery = p.query;
    if (p.scene) item.photoScene = p.scene;
    return;
  }
  const body = `${item.title}${item.description ? '\n' + String(item.description).replace(/<[^>]+>/g, ' ').slice(0, 260) : ''}`;
  const out = await freeChat([
    { role: 'system', content: PHOTO_SYSTEM },
    { role: 'user', content: body.slice(0, 700) },
  ]);
  const p = parsePhotoPlan(out);
  if (p.query || p.scene) {
    if (p.query) item.photoQuery = p.query;
    if (p.scene) item.photoScene = p.scene;
    trCache.set(key, out);
    saveTrCache();
    log(`кадр: «${p.query || '?'}» → ${String(p.scene).slice(0, 80)}`);
  }
}

function buildImagePrompt(item, im) {
  const scenes = imageScenes(item);
  let subject;
  if (item.photoScene) {
    // главный вариант: ИИ описал кадр по смыслу конкретной новости
    subject = item.photoScene;
  } else if (scenes.length) {
    // если вторая сцена — флаг, вписываем его в кадр к основному сюжету
    subject = scenes.length > 1 && /flag/.test(scenes[1]) ? `${scenes[0]}, with ${scenes[1]} visible in the scene` : scenes.join(', ');
  } else {
    // нет точной сцены — сюжетом служит перевод заголовка на английский,
    // генератор понимает английский точнее и картинка ближе к теме
    subject = item.enSubject || (im.subject || '{title}').replace('{title}', item.title);
  }
  const variants = im.styleVariants && im.styleVariants.length ? im.styleVariants : IMAGE_STYLE_VARIANTS;
  const variant = variants[hashSeed(item.title || subject) % variants.length];
  const base = im.style || IMAGE_BASE_PROMPT;
  // сюжет ставим ПЕРВЫМ: генератор сильнее weight'ит начало подсказки,
  // иначе он рисует общие слова про стиль вместо темы поста
  return `${subject}, ${base}, ${variant}`.slice(0, 480);
}

async function generateImage(item) {
  const im = cfg.image || {};
  const prompt = buildImagePrompt(item, im);
  log(`генерация: сюжет «${prompt.slice(0, 90)}…»`);
  const w = im.width || 1024;
  const h = im.height || 1024;

  // Обрезаем нижнюю полосу, где Pollinations печатает свой логотип, и чистим JPEG
  const cropLogo = async (buf) => {
    try {
      const { Jimp } = await import('jimp');
      const img = await Jimp.read(buf);
      const { width, height } = img.bitmap;
      img.crop({ x: 0, y: 0, w: width, h: Math.round(height * (im.cropFraction || 0.91)) });
      return await img.getBuffer('image/jpeg', { quality: 90 });
    } catch (err) {
      log(`обрезка логотипа не удалась: ${err.message}`);
      return buf;
    }
  };

  if (!im.apiKey) {
    const seed = im.seed === 'random' ? Math.floor(Math.random() * 1e9) : hashSeed(prompt);
    const token = im.token ? `&token=${encodeURIComponent(im.token)}` : '';
    const modelParam = im.pollinationsModel ? `&model=${encodeURIComponent(im.pollinationsModel)}` : '';
    // Pollinations иногда отвечает 400 на подсказку с двоеточием — тогда пробую упрощённую
    const simplify = (text) => String(text).replace(/[:;]/g, ' ').replace(/\s+/g, ' ').trim();
    const makeUrl = (text, model) => `https://image.pollinations.ai/prompt/${encodeURIComponent(text)}`
      + `?width=${w}&height=${h}&nologo=true&seed=${seed}${model}${token}`;
    let simplified = false;
    // бесплатный лимит Pollinations: 1 картинка в ~45 секунд с одного IP;
    // ответ содержит "Retry after Ns" или заголовок Retry-After — по ним и ждём
    let wait = (im.minGapMs || 45000) + 2000;
    if (lastImageAt && Date.now() - lastImageAt < wait) await sleep(wait - (Date.now() - lastImageAt));
    for (let i = 0; i < (im.attempts || 3); i++) {
      const text = simplified ? simplify(prompt) : prompt;
      const url = makeUrl(text, simplified ? '' : modelParam);
      try {
        const res = await httpRequest(url, {
          direct: true,
          headers: { 'user-agent': cfg.userAgent || 'coniro-bot/1.0 (+https://telegram.org)' },
          timeoutMs: im.timeoutMs || 60000,
        });
        lastImageAt = Date.now();
        if (res.ok) {
          const raw = res.bytes();
          const type = res.headers['content-type'];
          if (!/^image\//i.test(type || '')) {
            log(`генерация (pollinations): ответ не картинка (${type})`);
            continue;
          }
          const bytes = im.cropWatermark === false ? raw : await cropLogo(raw);
          log(`генерация (pollinations): ${bytes.length} байт, логотип обрезан`);
          return { bytes, type: 'image/jpeg' };
        }
        const body = String(await res.text()).replace(/\s+/g, ' ');
        const m = body.match(/[Rr]etry after (\d+)s?/i) || String(res.headers?.['retry-after'] || '').match(/^(\d+)$/);
        log(`генерация (pollinations): HTTP ${res.status} ${body.slice(0, 120)}`);
        if (res.status === 400) simplified = true;
        if (m) wait = Math.min(120000, Number(m[1]) * 1000 + 2000);
        else if (res.status === 503 || res.status === 429 || res.status === 402) wait = Math.min(120000, (im.minGapMs || 45000) + 20000);
        else wait = (im.minGapMs || 45000) + 2000;
      } catch (err) {
        lastImageAt = Date.now();
        log(`генерация (pollinations): ${err.message}`);
      }
      if (i + 1 < (im.attempts || 3)) await sleep(wait);
    }
    return null;
  }

  try {
    const res = await httpRequest(`${(im.baseUrl || 'https://api.openai.com/v1').replace(/\/$/, '')}/images/generations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${im.apiKey}` },
      body: JSON.stringify({ model: im.model || 'gpt-image-1', prompt, n: 1, size: `${w}x${h}` }),
      timeoutMs: im.timeoutMs || 60000,
    });
    if (!res.ok) {
      log(`генерация картинки: HTTP ${res.status}`);
      return null;
    }
    const data = await res.json();
    const entry = data?.data?.[0];
    if (entry?.b64_json) return { bytes: Buffer.from(entry.b64_json, 'base64'), type: 'image/png' };
    if (entry?.url) {
      try {
        return await fetchWithRetries(entry.url, im.attempts || 3);
      } catch (err) {
        log(`генерация: картинку по ссылке взять не удалось (${err.message})`);
        return { bytes: null, type: '', url: entry.url };
      }
    }
    return null;
  } catch (err) {
    log(`генерация картинки: ${err.message}`);
    return null;
  }
}

// поиск реальной фотографии по смыслу поста: Wikimedia Commons — бесплатные фото, ключ не нужен.
// Работает как поиск в интернете: ИИ выделяет главный предмет новости, этим коротким
// запросом ищем в Commons и берём снимок, в названии которого есть слова темы.
async function searchCommonsImage(item) {
  const im = cfg.image || {};
  if (im.searchFirst === false) return '';
  const queries = [];
  if (item.photoQuery) queries.push(item.photoQuery);
  const en = String(item.enSubject || item.title || '');
  if (en) queries.push(en.split(/\s+/).slice(0, 6).join(' '));
  const tries = queries.filter((q, i) => q && q.length > 3 && queries.indexOf(q) === i).slice(0, 2);
  for (const query of tries) {
    const words = query.toLowerCase().replace(/[^a-zа-я0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 3);
    if (!words.length) continue;
    try {
      const u = 'https://commons.wikimedia.org/w/api.php?action=query&format=json'
        + '&generator=search&gsrsearch=' + encodeURIComponent(`filetype:bitmap ${query}`)
        + '&gsrnamespace=6&gsrlimit=20&prop=imageinfo&iiprop=url|mime|size|extmetadata|url&iiurlwidth=1280';
      const r = await httpRequest(u, { direct: true, timeoutMs: 25000 });
      if (!r.ok) continue;
      const j = await r.json();
      const pages = Object.values(j?.query?.pages || {});
      if (!pages.length) {
        log(`commons: по «${query}» ничего не нашлось`);
        continue;
      }
      // Commons уже ищет по запросу, поэтому берём лучший вариант, а не первый:
      // картины, гравюры, схемы и гербы опускаем ниже реальных фотографий.
      const phrase = query.toLowerCase().trim();
      const ART = /(painting|drawing|sketch|engraving|illustration|cartoon|poster|map|diagram|chart|coat of arms|heraldic|heraldry|statue|sculpture|bust|mural|fresco|mosaic|icon|plan |floorplan|graph)/;
      const PHOTO = /(photo|photograph|photographed|panorama|\.jpg|\.jpeg)/;
      const pool = pages
        .map((p) => {
          const ii = p.imageinfo?.[0];
          if (!ii || !/image\/(jpeg|png)/.test(ii.mime || '')) return null;
          if ((ii.width || 0) < 700) return null;
          const desc = String(ii.extmetadata?.ImageDescription?.value || '').replace(/<[^>]+>/g, ' ');
          const author = String(ii.extmetadata?.Artist?.value || '').replace(/<[^>]+>/g, ' ');
          const title = String(p.title || '').replace(/[_\s]/g, ' ').toLowerCase();
          const hay = `${title} ${desc.toLowerCase()} ${author.toLowerCase()}`;
          const hit = words.filter((w) => hay.includes(w)).length;
          if (!hit) return null; // в названии и описании нет ни одного слова темы
          const exact = hay.includes(phrase) ? 1 : 0;
          const art = ART.test(hay) ? 1 : 0;
          return { p, ii, rank: hit * 10 + exact * 15 - art * 14 + (PHOTO.test(hay) ? 3 : 0) + (ii.width >= 1000 ? 2 : 0) };
        })
        .filter(Boolean)
        .sort((a, b) => b.rank - a.rank);
      if (!pool.length) {
        log(`commons: по «${query}» нет подходящих фото (только рисунки/схемы)`);
        continue;
      }
      for (const { p, ii } of pool.slice(0, 3)) {
        // прямой адрес картинки (COMMONS_FILE_URL) чистим от utm-хвоста: он мешает
        // проверке расширения и сохранению файла
        const url = (ii.thumburl || ii.url).replace(/\?utm_[^#]*/, '');
        if (!/\.(jpe?g|png)/i.test(url)) continue;
        try {
          const check = await httpRequest(url, { method: 'HEAD', direct: true, timeoutMs: 20000 });
          if (check.ok) {
            log(`картинка: найдена по смыслу («${query}») — ${String(p.title).slice(0, 70)}`);
            return url;
          }
        } catch { /* эта ссылка не отвечает — пробуем следующий вариант */ }
      }
    } catch (err) {
      log(`commons: ошибка поиска («${query}»): ${err.message}`);
    }
  }
  return '';
}

async function pickImage(item) {
  const im = cfg.image || {};
  // порядок такой: сначала реальное фото по смыслу новости, потом картинка самого
  // источника (она точно про эту тему), потом генерация по сюжету новости
  const order = im.priority === 'source'
    ? ['source', 'search', 'generate']
    : ['search', 'source', 'generate'];
  for (const step of order) {
    if (step === 'search') {
      const got = await searchCommonsImage(item);
      if (got) return got;
    }
    if (step === 'generate' && im.enabled) {
      const got = await generateImage(item);
      if (got?.url) return got.url;
      if (got?.bytes) {
        if (im.saveGenerated) {
          try {
            const dir = path.join(ROOT, im.dir || 'images');
            if (!fs.existsSync(dir)) fs.mkdirSync(dir);
            const ext = (got.type || 'image/jpeg').split('/')[1] || 'jpg';
            fs.writeFileSync(path.join(dir, `${slugify(item.title)}.${ext}`), got.bytes);
          } catch (err) {
            log(`сохранить картинку не удалось: ${err.message}`);
          }
        }
        return got;
      }
    }
    if (step === 'source' && item.image) return item.image;
    if (step === 'file' || step === 'fallback') {
      const dir = path.join(ROOT, im.dir || 'images');
      const named = path.join(dir, `${slugify(item.title)}.jpg`);
      if (fs.existsSync(named)) return named;
      // Запаска: берём случайный файл из images/ — так картинки хотя бы чередуются,
      // вместо одного и того же fallback.jpg под каждым постом.
      try {
        const files = fs.readdirSync(dir).filter((f) => /\.(jpe?g|png|webp)$/i.test(f));
        if (files.length) {
          const pick = files[(hashSeed(`${item.title}|${Date.now()}`) % files.length)];
          return path.join(dir, pick);
        }
      } catch {
        const fallback = path.join(dir, im.fallback || 'fallback.jpg');
        if (fs.existsSync(fallback)) return fallback;
      }
    }
  }
  return '';
}

/* ---------------- перевод (бесплатный Pollinations, без ключа) ---------------- */

const trCacheFile = path.join(ROOT, 'translate-cache.json');
const trCache = new Map();
try {
  for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(trCacheFile, 'utf8')))) trCache.set(k, v);
} catch { /* кэша перевода ещё нет — не страшно */ }

function saveTrCache() {
  try { fs.writeFileSync(trCacheFile, JSON.stringify(Object.fromEntries(trCache))); } catch { /* не критично */ }
}

// текст «иностранный», если латиницы много, а кириллицы почти нет
function looksForeign(text) {
  const s = String(text || '');
  const cyr = (s.match(/[а-яё]/gi) || []).length;
  const lat = (s.match(/[a-z]/gi) || []).length;
  return lat >= 12 && cyr < lat * 0.2;
}

// бесплатный чат без ключа:Pollinations отвечает по-русски не хуже платных моделей
async function freeChat(messages, timeoutMs = 45000) {
  const t = cfg.translate || {};
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await httpRequest(t.baseUrl || 'https://text.pollinations.ai/openai', {
        direct: true,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: t.model || 'openai', messages }),
        timeoutMs: t.timeoutMs || timeoutMs,
      });
      if (res.ok) {
        const data = await res.json();
        const out = String(data?.choices?.[0]?.message?.content || '').trim();
        if (out) return out;
      } else {
        log(`перевод: HTTP ${res.status}${attempt === 0 ? ', повторяю через 25 с' : ''}`);
      }
    } catch (err) {
      log(`перевод: ${err.message}${attempt === 0 ? ', повторяю через 25 с' : ''}`);
    }
    if (attempt === 0) await sleep(25000);
  }
  return '';
}

const TR_SYSTEM_RU = 'Переведи текст на русский язык как редакционный перевод новости: естественно, без кальек. Аббревиатуры давай привычные русские (ЦРУ, ФБР). Верни только перевод, без пояснений и кавычек.';
const TR_SYSTEM_EN = 'Translate the Russian headline into English: just the objects and scene it is about, a plain factual phrase for an image prompt. Return only the translation.';

// разбивает текст на куски по предложениям, не длиннее lim символов
function chunkText(text, lim = 450) {
  const parts = String(text).split(/(?<=[.!?…])\s+/);
  const out = [];
  let cur = '';
  for (const p of parts) {
    if ((cur + ' ' + p).trim().length > lim) {
      if (cur) out.push(cur.trim());
      cur = p.length > lim ? p.slice(0, lim) : p;
    } else cur = (cur + ' ' + p).trim();
  }
  if (cur) out.push(cur);
  return out;
}

// MyMemory — бесплатный переводчик без ключа, запасной, когда лимит Pollinations исчерпан
async function mymemoryTranslate(text, target = 'ru') {
  const langpair = target === 'ru' ? 'en|ru' : 'ru|en';
  const out = [];
  for (const ch of chunkText(String(text).slice(0, 700))) {
    try {
      const u = 'https://api.mymemory.translated.net/get?q=' + encodeURIComponent(ch)
        + '&langpair=' + langpair;
      const r = await httpRequest(u, { direct: true, timeoutMs: 20000 });
      if (!r.ok) return '';
      const j = await r.json();
      const t = String(j?.responseData?.translatedText || '');
      if (!t || /YOU USED ALL AVAILABLE/i.test(t)) return '';
      out.push(t);
    } catch {
      return '';
    }
  }
  return out.join(' ');
}

async function translate(text, target = 'ru') {
  if (!text || cfg.translate && cfg.translate.enabled === false) return '';
  const src = String(text).slice(0, 700);
  const key = `${target}|${src.toLowerCase()}`;
  if (trCache.has(key)) return trCache.get(key);
  let out = await freeChat([
    { role: 'system', content: target === 'en' ? TR_SYSTEM_EN : TR_SYSTEM_RU },
    { role: 'user', content: src },
  ]);
  if (!out) {
    out = await mymemoryTranslate(src, target);
    if (out) log('перевод: MyMemory');
  }
  if (out && out.length < 1500) {
    trCache.set(key, out);
    saveTrCache();
  }
  return out;
}

async function commentary(item) {
  const llm = cfg.llm || {};
  if (llm.enabled === false) return '';
  const messages = [
    { role: 'system', content: llm.system || 'Ты редактор telegram-канала. Ответь по-русски: первая строка — короткий заголовок, далее 1-2 предложения по сути. Без эмодзи.' },
    { role: 'user', content: `${item.title}${item.description ? '\n' + String(item.description).slice(0, 400) : ''}` },
  ];
  if (llm.apiKey) {
    try {
      const res = await httpRequest(`${llm.baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${llm.apiKey}` },
        body: JSON.stringify({ model: llm.model, messages, max_tokens: llm.maxTokens || 120 }),
        timeoutMs: llm.timeoutMs || 30000,
      });
      if (!res.ok) return '';
      const data = await res.json();
      const text = data?.choices?.[0]?.message?.content?.trim();
      if (text) return text;
    } catch (err) {
      log(`llm: ${err.message}`);
    }
  }
  // ключа нет — тот же запрос идёт на бесплатный эндпоинт (он же и переводит)
  return freeChat(messages, llm.timeoutMs || 45000);
}

// RSS-описание у части лент — это меню сайта («Общество Расследования Факты …»),
// а не текст материала: без знаков конца предложения такой текст в пост не берём.
function looksLikeMenu(text) {
  const plain = String(text || '');
  if (/[.!?]/.test(plain)) return false;
  return plain.split(/\s+/).length > 8;
}

function cleanSummary(text, limit = cfg.maxSummaryChars || 600) {
  const plain = decodeEntities(String(text || ''))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length <= limit) return plain;
  const cut = plain.slice(0, limit);
  // обрываем по концу предложения, чтобы пост не обрывался на середине фразы
  const lastDot = Math.max(cut.lastIndexOf('.'), cut.lastIndexOf('!'), cut.lastIndexOf('?'));
  return (lastDot > limit * 0.5 ? cut.slice(0, lastDot + 1) : cut).trim();
}

// Если ключа LLM нет, описание поста берём из RSS (или со страницы статьи):
// заголовок + то, что фактически написано в материале.
function extractParagraphs(html) {
  const article = html.match(/<article[\s\S]*?<\/article>/i)?.[0] || html;
  const paras = [...article.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)]
    .map((p) => cleanSummary(p[1], 400))
    .filter((p) => p.length >= 60 && !/^https?:\/\//i.test(p) && !/(читай|смотрите|подписк|реклам|похожие новост)/i.test(p) && !looksLikeMenu(p));
  return paras;
}

async function articleSummary(item) {
  if (cfg.readArticle === false) return '';
  try {
    const html = await fetchText(item.link);
    const paras = extractParagraphs(html);
    return paras.slice(0, cfg.maxParagraphs || 3).join('\n\n');
  } catch (err) {
    log(`статья: ${err.message}`);
    return '';
  }
}

async function summarize(item) {
  const desc = cleanSummary(item.description, cfg.maxSummaryChars || 450);
  if (desc.length >= (cfg.minDescriptionChars || 220) && !looksLikeMenu(desc)) return desc;
  const fromPage = await articleSummary(item);
  return fromPage || (looksLikeMenu(desc) ? '' : desc);
}

function fill(template, item, { withSignature = true, decorate = true } = {}) {
  const date = item.published ? new Date(item.published).toLocaleString('ru-RU', { timeZone: cfg.timeZone }) : '';
  // ссылка вшивается в заголовок, если так настроено; в тексте остаётся короткий якорь
  const titleText = escapeHtml(item.title);
  const title = cfg.linkInTitle && item.link ? linkAnchor(item.link, titleText) : titleText;
  const linkText = !item.link ? '' : (cfg.linkInTitle && cfg.hideBodyLink ? '' : linkAnchor(item.link, shortLinkText(item)));
  // имя источника тоже кликабельно: ведёт на ленту/страницу источника
  const srcLabel = item.sourceLabel || item.sourceName || item.source || '';
  const sourceHtml = srcLabel && item.sourceUrl ? linkAnchor(item.sourceUrl, srcLabel) : escapeHtml(srcLabel);
  const lines = template.split('\n').map((line) => line
    .replace('{emoji}', item.emoji || cfg.emoji || '🔎')
    .replace('{title}', title)
    .replace('{source}', sourceHtml)
    .replace('{date}', escapeHtml(date))
    .replace('{comment}', escapeHtml(item.comment || ''))
    .replace('{link}', linkText));
  // строка, ставшая пустой (например, {comment} без текста), убирается
  const tmplLines = template.split('\n');
  const srcIdx = tmplLines.findIndex((l) => l.includes('{source}'));
  const keepLine = (line, i) => line.trim() || !/\{\w+\}/.test(tmplLines[i]);
  // «голова» (всё до строки источника) режется по лимиту, а строка источника,
  // призыв и подпись каналов добавляются всегда — обрезка не должна их съесть
  let head = lines.slice(0, Math.max(0, srcIdx)).filter((line, i) => keepLine(line, i)).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  const tailText = (srcIdx >= 0 ? lines.slice(srcIdx) : []).filter((line, i) => keepLine(line, srcIdx + i)).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  // если даты нет, в строке источника не должно висеть хвостовое «·»
  if (!date) {
    head = head.replace(/\s*·\s*$/gm, '');
  }
  const tailClean = tailText.replace(/\s*·\s*$/gm, '');
  // призыв в конце поста: кликабельная «Ссылка на полную новость» + подсказка про заголовок
  const cta = item.link
    ? `🔗 ${linkAnchor(item.link, 'Ссылка на полную новость')} — щёлкните по заголовку поста, чтобы открыть источник`
    : '';
  const max = (cfg.maxCaptionChars || 1024) - (decorate ? formatOverhead() : 0);
  const sig = withSignature ? signatureText() : '';
  // настраиваемый «хвост поста» из панели: последний блок поста (можно ссылку <a>)
  const footer = String(cfg.postFooter || '').trim();
  const reserve = sig.length + cta.length + tailClean.length + footer.length + 6;
  let bodyText = clampCaption(head, Math.max(200, max - reserve));
  if (tailClean) bodyText += `\n\n${tailClean}`;
  if (cta) bodyText += `\n\n${cta}`;
  if (sig) bodyText += `\n\n${sig}`;
  if (footer) bodyText += `\n\n${footer}`;
  return decorate ? formatText(bodyText) : bodyText;
}

async function buildPosts(items) {
  const per = cfg.maxItemsPerRun || 5;
  const picked = items.slice(0, per);
  for (const item of picked) {
    // иностранный источник — сначала переводим заголовок, дальше всё по-русски
    if (looksForeign(item.title) || looksForeign(item.description)) {
      const t = await translate(item.title);
      if (t) item.title = t;
      if (looksForeign(item.title)) {
        item.untranslated = true;
        log(`пропускаю пост: перевод не получился — ${item.title}`);
      }
    }
    const llmText = await commentary(item);
    let text = llmText || (await summarize(item));
    if (!text) {
      log(`пропускаю пост: нет текста (перевод/ИИ не ответили) — ${item.title}`);
      continue;
    }
    if (looksForeign(text)) text = (await translate(text)) || text;
    item.comment = text;
  }
  // перепроверка ссылок перед публикацией: пост не должен вести на битую страницу
  const translatable = picked.filter((i) => !i.untranslated);
  let usable = translatable;
  if (cfg.verifyLinks && !dryRun) {
    usable = [];
    for (const item of translatable) {
      if (!item.link) continue;
      const checked = await verifyLink(item.link);
      if (checked) {
        usable.push({ ...item, link: checked });
        continue;
      }
      if (cfg.skipBrokenLinks) {
        log(`пропускаю пост: ссылка не открылась — ${item.title}`);
        continue;
      }
      usable.push(item);
    }
  }

  const built = [];
  for (const item of usable) {
    if (cfg.withImages !== false) {
      // английский сюжет нужен и для поиска фото, и для генерации — переводим всегда
      const en = await translate(item.title, 'en');
      if (en) item.enSubject = en;
      // планировщик кадра: по смыслу новости подбираем и запрос для фото, и сюжет генерации
      await photoPlan(item);
      item.image = await pickImage(item);
    }
  }
  if (cfg.postMode === 'digest') {
    const sig = signatureText();
    const max = (cfg.maxCaptionChars || 1024) - formatOverhead();
    const lines = usable.map((item, i) => `${i + 1}. ${fill(cfg.digestItemTemplate, item, { withSignature: false, decorate: false })}`);
    const body = ((cfg.digestHeader || '').replace('{count}', String(usable.length)) + '\n' + lines.join('\n')).trim();
    built.push({
      text: formatText(sig ? `${clampCaption(body, Math.max(200, max - sig.length - 2))}\n\n${sig}` : clampCaption(body, max)),
      image: usable[0]?.image || '',
    });
  } else {
    for (const item of usable) built.push({ text: fill(cfg.postTemplate, item), image: item.image || '' });
  }
  return built.filter((p) => p.text.trim()).map((p) => ({ text: p.text, image: p.image }));
}

/* ---------------- отправка ---------------- */

async function apiPost(method, payload, contentType = 'application/json') {
  if (!cfg.botToken || cfg.botToken.startsWith('PUT_TOKEN')) {
    log('botToken не заполнен');
    return null;
  }
  const raw = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload));
  let res;
  try {
    res = await httpRequest(`https://api.telegram.org/bot${cfg.botToken}/${method}`, {
      method: 'POST',
      headers: { 'content-type': contentType },
      body: raw,
      timeoutMs: 40000,
    });
  } catch (err) {
    log(`${method}: ${err.message}${PROXY ? '' : ' (прокси не задан — попробуйте PROXY в .env)'}`);
    return null;
  }
  let data;
  try {
    data = await res.json();
  } catch {
    log(`${method}: ответ не JSON (HTTP ${res.status})`);
    return null;
  }
  reachedTelegram = true;
  if (!data.ok) {
    const retryAfter = data?.parameters?.retry_after;
    if (data.error_code === 429) {
      log(`rate limit: ждём ${retryAfter} с`);
      await sleep((retryAfter || 5) * 1000);
      return apiPost(method, payload, contentType);
    }
    log(`${method}: ${data.description}`);
    return null;
  }
  return data.result;
}

function multipartPhoto(bytes, fields, filename, contentType = 'image/jpeg') {
  const boundary = 'coniro' + Date.now().toString(16);
  const parts = [];
  for (const [key, value] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`));
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="${filename || 'photo.jpg'}"\r\nContent-Type: ${contentType}\r\n\r\n`
    )
  );
  parts.push(Buffer.from(bytes));
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

async function uploadPhoto(bytes, caption, filename, contentType = 'image/jpeg') {
  const form = multipartPhoto(bytes, { chat_id: cfg.chatId, caption, parse_mode: 'HTML' }, filename, contentType);
  return apiPost('sendPhoto', form.body, form.contentType);
}

async function send(text, image = '') {
  if (!cfg.botToken || cfg.botToken.startsWith('PUT_TOKEN')) return log('botToken не заполнен');
  if (!cfg.chatId) return log('chatId не заполнен (для канала это -100...)');

  if (image && cfg.withImages !== false) {
    const caption = clampCaption(text, cfg.maxCaptionChars || 1024);

    // картинка уже готова как байты (например, сгенерированная) — сразу грузим файлом
    if (typeof image === 'object' && image.bytes) {
      const limit = cfg.maxImageBytes || 3000000;
      if (image.bytes.length && image.bytes.length <= limit) {
        const sent = await uploadPhoto(image.bytes, caption, 'photo.jpg', image.type || 'image/jpeg');
        if (sent) {
          log(`опубликовано: ${sent.message_id} (картинка файлом)`);
          return sent;
        }
      }
      log('без картинки — публикуем текстом');
      return apiPost('sendMessage', { chat_id: cfg.chatId, text, parse_mode: 'HTML', link_preview: cfg.linkPreview !== false });
    }

    let sent = await apiPost('sendPhoto', { chat_id: cfg.chatId, photo: image, caption, parse_mode: 'HTML' });
    if (sent) {
      log(`опубликовано: ${sent.message_id} (картинка по ссылке)`);
      return sent;
    }
    // Telegram не смог взять картинку по ссылке — берём её сами и публикуем файлом
    let picture = null;
    try {
      if (/^https?:\/\//i.test(image)) {
        const got = await fetchBytes(image);
        if (!/^image\//i.test(got.type)) throw new Error(`не картинка (${got.type})`);
        picture = got.bytes;
      } else {
        const file = path.isAbsolute(image) ? image : path.join(ROOT, image);
        if (!fs.existsSync(file)) throw new Error('файл не найден');
        picture = fs.readFileSync(file);
      }
    } catch (err) {
      log(`картинку взять не удалось: ${err.message}`);
    }
    const limit = cfg.maxImageBytes || 3000000;
    if (picture && picture.length && picture.length <= limit) {
      sent = await uploadPhoto(picture, caption);
      if (sent) {
        log(`опубликовано: ${sent.message_id} (картинка файлом)`);
        return sent;
      }
    }
    log('без картинки — публикуем текстом');
  }

  const sent = await apiPost('sendMessage', {
    chat_id: cfg.chatId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: !cfg.linkPreview,
  });
  if (sent) log(`опубликовано: ${sent.message_id}`);
  return sent;
}

/* ---------------- расписание ---------------- */

function parseTime(value) {
  const [h, m] = String(value || '0:0').split(':').map(Number);
  return { hour: h, minute: m };
}

// Локальный режим: постить каждые postIntervalMinutes.
// Окно activeHours (если включено галочкой) лишь задерживает посты до начала окна,
// внутри окна — строго каждый интервал. Окно может переходить через полночь.
// Панель пишет начало/конец в start/end, старые конфиги — в from/to; учитываем оба.
function windowDelayMs(local, c = cfg) {
  const interval = Math.max(1, c.postIntervalMinutes || 60) * 60000;
  const ah = c.activeHours;
  // окно применяется только когда галочка «Публиковать только в окно» включена
  if (!ah || ah.enabled === false) return interval;
  const from = parseTime(ah.start || ah.from || '09:00');
  const to = parseTime(ah.end || ah.to || '22:00');
  const minutesNow = local.getHours() * 60 + local.getMinutes();
  const fromMin = from.hour * 60 + from.minute;
  const toMin = to.hour * 60 + to.minute;
  // окно через полночь: внутри него и вечер, и первая половина ночи
  const inside = toMin <= fromMin
    ? minutesNow >= fromMin || minutesNow < toMin
    : minutesNow >= fromMin && minutesNow < toMin;
  if (inside) return interval;
  const start = new Date(local);
  if (minutesNow < fromMin) {
    start.setHours(from.hour, from.minute, 0, 0);
  } else {
    start.setDate(start.getDate() + 1);
    start.setHours(from.hour, from.minute, 0, 0);
  }
  return start.getTime() - local.getTime();
}

function nextDelayMs() {
  // Часовой пояс из конфига нужен для серверов в UTC. Локально машинное время
  // уже московское, и старый код прибавлял 180 минут поверх — окно 10:00–02:00
  // считалось неверно, и вместо интервала выходило «через 304/468 мин».
  // Сдвигаем только на разницу между желаемым и машинным смещением.
  const machineOffset = -new Date().getTimezoneOffset(); // минут от UTC
  const wantOffset = Number(cfg.timezoneOffsetMinutes || 0);
  const local = new Date(Date.now() + (wantOffset - machineOffset) * 60000);
  // в режиме start (его запускает панель) интервал задан — постим строго каждые
  // N минут, фиксированные postTimes игнорируем. В режиме loop (cron на сервере)
  // наоборот, работаем по postTimes.
  if (mode === 'start' && Number(cfg.postIntervalMinutes) >= 1) return windowDelayMs(local);
  if (!cfg.postTimes?.length) return (Number(cfg.postIntervalMinutes) || 60) * 60000;
  const times = (cfg.postTimes || []).map((t) => {
    const [h, m] = t.split(':').map(Number);
    const today = new Date(local);
    today.setHours(h, m, 0, 0);
    if (today.getTime() <= local.getTime()) today.setDate(today.getDate() + 1);
    return today.getTime() - local.getTime();
  });
  return Math.min(...times);
}

// бот пишет время следующего поста в schedule.json — панель показывает его точно
function writeSchedule(waitMs) {
  nextRunAt = Date.now() + waitMs;
  try {
    fs.writeFileSync(path.join(ROOT, 'schedule.json'), JSON.stringify({
      nextAt: Date.now() + waitMs,
      intervalMin: Number(cfg.postIntervalMinutes) || 0,
      updatedAt: Date.now(),
    }), 'utf8');
  } catch { /* не критично */ }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function log(message) {
  const line = `${new Date().toISOString()} ${message}`;
  console.log(line);
  if (cfg.logFile) fs.appendFileSync(path.join(ROOT, cfg.logFile), line + '\n', 'utf8');
}

/* ---------------- вспомогательные команды ---------------- */

async function api(method, params = {}, timeoutMs = 30000) {
  if (!cfg.botToken || cfg.botToken.startsWith('PUT_TOKEN')) {
    log('botToken не заполнен');
    return null;
  }
  const q = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  let res;
  try {
    res = await httpRequest(`https://api.telegram.org/bot${cfg.botToken}/${method}${q ? '?' + q : ''}`, {
      timeoutMs,
    });
  } catch (err) {
    log(`${method}: ${err.message}`);
    return null;
  }
  let data;
  try {
    data = await res.json();
  } catch {
    log(`${method}: ответ не JSON (HTTP ${res.status})`);
    return null;
  }
  reachedTelegram = true;
  if (!data.ok) {
    log(`${method}: ${data.description}`);
    return null;
  }
  return data.result;
}

async function check() {
  const me = await api('getMe');
  if (!me) return;
  console.log(`бот: @${me.username} (${me.id})`);
  if (!cfg.chatId) return log('chatId не заполнен (для канала это -100...)');

  const chat = await api('getChat', { chat_id: cfg.chatId });
  if (!chat) return log('бот не видит канал: добавьте его администратором');
  console.log(`канал: ${chat.type} · ${chat.id} · ${chat.title || chat.username || ''}`);

  const member = await api('getChatMember', { chat_id: cfg.chatId, user_id: me.id });
  if (member) {
    console.log(`права: ${member.status}${member.status === 'member' ? ' — нужно elevate до administrator, иначе посты не пройдут' : ''}`);
  }
}

async function chatId() {
  // 1. если chatId уже известен — проверяем, что бот видит канал
  if (cfg.chatId) {
    const chat = await api('getChat', { chat_id: cfg.chatId });
    if (chat) console.log(`${chat.type}\t${chat.id}\t${chat.title || chat.username || ''}`);
  }

  // 2. иначе ищем id по последним сообщениям (для канала privacy mode должен быть выключен,
  //    либо бот должен быть администратором — тогда channel_post виден)
  const updates = await api('getUpdates');
  if (!updates) return;
  const chats = new Set();
  for (const up of updates) {
    const msg = up.message || up.channel_post;
    if (msg?.chat) chats.add(`${msg.chat.type}\t${msg.chat.id}\t${msg.chat.title || msg.chat.username || ''}`);
  }
  if (!chats.size) return log('пока нет обновлений: напишите что-нибудь в канал или проверьте privacy mode');
  for (const chat of chats) console.log(chat);
}

/* ---------------- очередь постов (папка posts/) ---------------- */

// Пост из очереди может начинаться строкой IMAGE: <ссылка или файл> — тогда он публикуется с картинкой.
function splitQueueImage(text) {
  const lines = text.split('\n');
  let image = '';
  if (/^IMAGE:/i.test(lines[0])) {
    image = lines[0].slice(5).trim();
    lines.shift();
  }
  return { text: lines.join('\n').trim(), image };
}

async function drainQueue() {
  const dir = path.join(ROOT, cfg.queueDir || 'posts');
  if (!fs.existsSync(dir)) return 0;
  const sentDir = path.join(ROOT, 'sent');
  const files = fs.readdirSync(dir).filter((f) => /\.(txt|md)$/.test(f));
  let sent = 0;
  for (const file of files) {
    const raw = fs.readFileSync(path.join(dir, file), 'utf8').trim();
    if (!raw) continue;
    const { text, image } = splitQueueImage(raw);
    if (!text) continue;
    if (dryRun) {
      console.log('\n--- пост из очереди ---\n' + text + (image ? `\nкартинка: ${image}` : ''));
    } else {
      await send(text, image);
    }
    if (!dryRun) {
      if (!fs.existsSync(sentDir)) fs.mkdirSync(sentDir);
      fs.renameSync(path.join(dir, file), path.join(sentDir, file));
    }
    sent++;
    await sleep(cfg.minDelayMs || 1500);
  }
  return sent;
}

/* ---------------- main ---------------- */

/* ---------------- блокировка: бот не должен работать в двух окнах ---------------- */

// жив ли процесс с таким номером (сигнал 0 ничего не делает, только проверяет)
function parentAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code !== 'ESRCH';
  }
}

function acquireLock() {
  const lockPath = path.join(ROOT, 'bot.lock');
  if (fs.existsSync(lockPath)) {
    const pid = Number(fs.readFileSync(lockPath, 'utf8').trim());
    if (pid && pid !== process.pid) {
      try {
        process.kill(pid, 0); // процесс жив — значит бот уже запущен
        return null;
      } catch (err) {
        if (err.code === 'EPERM') return null; // процесс существует
        // файл остался после аварийного завершения — перезаписываем
      }
    }
  }
  fs.writeFileSync(lockPath, String(process.pid), 'utf8');
  return lockPath;
}

/* ---------------- защита от дублей между копиями бота ---------------- */
// если в тот же канал постит вторая копия (например, облачная при выключенном ПК),
// перед публикацией сверяемся с публичной страницей канала t.me/s/<username>:
// что там уже есть — пропускаем. Так даже при случайном пересечении по времени
// в канал не попадут один и тот же новость дважды.

let channelTextCache = { at: 0, text: '' };

function channelUsername() {
  for (const c of cfg.channels || []) {
    const m = String(c).match(/t\.me\/(@?[A-Za-z0-9_]{3,})/);
    if (m) return m[1].replace(/^@/, '');
  }
  return cfg.channelUsername || '';
}

async function channelRecentText() {
  const username = channelUsername();
  if (!username) return '';
  // кэш на 5 минут: страница канала нужна редко, тянуть её каждый пост незачем
  if (channelTextCache.text && Date.now() - channelTextCache.at < 5 * 60000) return channelTextCache.text;
  try {
    const html = await fetchText(`https://t.me/s/${username}`);
    channelTextCache = {
      at: Date.now(),
      text: html
        .toLowerCase()
        .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>'),
    };
  } catch (err) {
    log(`проверка канала на дубли: ${err.message}`);
  }
  return channelTextCache.text;
}

async function filterAlreadyPosted(items) {
  if (cfg.dedupeInChannel === false || !items.length) return items;
  const page = await channelRecentText();
  if (!page) return items; // канал недоступен — лучше опубликовать, чем молчать
  const fresh = [];
  for (const item of items) {
    const link = (item.link || '').toLowerCase();
    const title = (item.title || '').toLowerCase().trim();
    const dup = (link.length > 20 && page.includes(link)) || (title.length >= 30 && page.includes(title));
    if (dup) log(`дубликат — уже есть в канале, пропускаю: ${String(item.title).slice(0, 60)}`);
    else fresh.push(item);
  }
  return fresh;
}

/* ---------------- удалённое управление командами в Telegram ---------------- */
// в режиме start бот слушает команды в личке и отвечает только владельцу.
// Владелец: OWNER_ID в .env, либо первый, кто напишет боту /start (его id
// сохраняется в .env автоматически). Чужим сообщениям бот молчит.

const HELP_TEXT = [
  'Команды бота Wake Up Duzhe:',
  '/run — запустить публикации',
  '/stop — поставить публикации на паузу',
  '/post — опубликовать один пост прямо сейчас',
  '/status — состояние бота',
].join('\n');

function setEnvVar(name, value) {
  try {
    const envFile = path.join(ROOT, '.env');
    const lines = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8').split(/\r?\n/) : [];
    const re = new RegExp(`^${name}=`);
    const idx = lines.findIndex((l) => re.test(l));
    const line = `${name}=${value}`;
    if (idx === -1) lines.push(line);
    else lines[idx] = line;
    fs.writeFileSync(envFile, lines.join('\n') + '\n', 'utf8');
  } catch (err) {
    log(`не удалось записать ${name} в .env: ${err.message}`);
  }
}

async function reply(chatId, text) {
  await api('sendMessage', { chat_id: chatId, text });
}

async function handleCommand(u) {
  const msg = u.message;
  if (!msg || msg.chat.type !== 'private' || !msg.text) return;
  const fromId = msg.from && msg.from.id;
  if (!fromId) return;

  if (!ownerId) {
    // владелец ещё не задан: первым пишет тот, кто запускает бота — так и фиксируем
    ownerId = fromId;
    setEnvVar('OWNER_ID', String(fromId));
    log(`владелец бота зарегистрирован: ${fromId}`);
    await reply(msg.chat.id, `Готово, ты — владелец бота (id ${fromId}).\n\n${HELP_TEXT}`);
    return;
  }
  if (fromId !== ownerId) {
    log(`сообщение не от владельца (${fromId}) — игнор`);
    return;
  }

  const cmd = String(msg.text).trim().toLowerCase().split(/\s+/)[0].replace(/@.*$/, '');
  if (cmd === '/start' || cmd === '/help' || cmd === '/помощь') {
    await reply(msg.chat.id, HELP_TEXT);
  } else if (cmd === '/run' || cmd === '/запуск' || cmd === '/старт' || cmd === '/продолжить') {
    postingPaused = false;
    await reply(msg.chat.id, `▶ Бот запущен: публикую каждые ${Number(cfg.postIntervalMinutes) || 5} мин.`);
  } else if (cmd === '/stop' || cmd === '/стоп' || cmd === '/остановить' || cmd === '/пауза') {
    postingPaused = true;
    await reply(msg.chat.id, '⏸ Публикации на паузе: бот не постит, но команды слушает. Вернуть публикации: /run');
  } else if (cmd === '/post' || cmd === '/пост' || cmd === '/опубликуй') {
    wakeRequested = true;
    await reply(msg.chat.id, '🚀 Публикую один пост прямо сейчас…');
  } else if (cmd === '/status' || cmd === '/статус') {
    const fmt = (t) => (t ? new Date(t).toLocaleString('ru-RU') : '—');
    const status = [
      postingPaused ? '⏸ на паузе' : '▶ работает',
      `канал: ${cfg.chatId}`,
      `интервал: ${Number(cfg.postIntervalMinutes) || 5} мин`,
      `следующий пост: ${fmt(nextRunAt)}`,
      `последняя публикация: ${fmt(lastPostAt)}`,
    ].join('\n');
    await reply(msg.chat.id, status);
  }
  // неизвестную команду молча игнорируем, чтобы не спамить
}

async function pollCommands() {
  // регистрируем меню команд в самом Telegram (если не получится — не критично)
  try {
    await api('setMyCommands', {
      commands: JSON.stringify([
        { command: 'run', description: 'запустить публикации' },
        { command: 'stop', description: 'пауза публикаций' },
        { command: 'post', description: 'опубликовать сейчас' },
        { command: 'status', description: 'состояние бота' },
        { command: 'help', description: 'список команд' },
      ]),
    });
  } catch { /* не критично */ }

  while (true) {
    let updates = null;
    try {
      const params = { timeout: 25, allowed_updates: JSON.stringify(['message']) };
      if (commandOffset) params.offset = commandOffset;
      // через прокси long-polling может занимать больше 30 с — даём запас
      updates = await api('getUpdates', params, 45000);
    } catch { /* сеть/прокси — попробуем ещё раз */ }
    if (!updates) {
      await sleep(5000);
      continue;
    }
    for (const u of updates) {
      commandOffset = u.update_id + 1;
      try {
        await handleCommand(u);
      } catch (err) {
        log(`обработка команды: ${err.message}`);
      }
    }
  }
}

/* ---------------- облачный режим: HTTP-сервер ----------------
 * На бесплатном хостинге (Render) сервис «засыпает», пока в него не приходят
 * запросы, поэтому бот дополнительно слушает PORT: отвечает на ping-запросы
 * (сервис не засыпает) и позволяет приложению-управлению работать с ботом
 * через интернет, а не только через домашнюю панель. */

function startControlServer() {
  const port = Number(process.env.PORT) || 8080;
  const user = process.env.CONTROL_USER || '';
  const pass = process.env.CONTROL_PASS || '';
  const authOk = (req) => {
    if (!user || !pass) return true;
    const h = req.headers.authorization || '';
    if (!h.startsWith('Basic ')) return false;
    const [u, p] = Buffer.from(h.slice(6), 'base64').toString().split(':');
    return u === user && p === pass;
  };
  const send = (res, code, type, body) => {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(body);
  };
  http.createServer((req, res) => {
    const url = (req.url || '/').split('?')[0];
    if (!authOk(req)) return send(res, 401, 'text/plain; charset=utf-8', 'нужны логин и пароль');
    if (url === '/api/state') {
      return send(res, 200, 'application/json; charset=utf-8', JSON.stringify({
        ok: true, paused: postingPaused, nextRunAt, lastPostAt,
        intervalMinutes: cfg.postIntervalMinutes, channel: cfg.chatId,
      }));
    }
    if (url === '/api/run' || url === '/api/stop' || url === '/api/post') {
      if (req.method !== 'POST') return send(res, 405, 'text/plain; charset=utf-8', 'нужен POST');
      if (url === '/api/run') { postingPaused = false; log('облако: команды запуска — публикации идут'); }
      if (url === '/api/stop') { postingPaused = true; log('облако: пауза публикаций'); }
      if (url === '/api/post') { wakeRequested = true; log('облако: запрос «опубликовать сейчас»'); }
      return send(res, 200, 'application/json; charset=utf-8', '{"ok":true}');
    }
    send(res, 200, 'text/html; charset=utf-8', controlPage());
  }).listen(port, '0.0.0.0', () => console.log(`облачный сервер управления: порт ${port}`));
}

// простая страница управления для приложения- WebView (кнопки + состояние)
function controlPage() {
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>WakeUp Druzhe — облако</title>
<style>
body{background:#0a140a;color:#7dffa0;font-family:monospace;margin:0;padding:20px}
h1{font-size:17px;margin:0 0 10px}
button{display:block;width:100%;margin:8px 0;padding:14px;background:#123512;color:#7dffa0;border:1px solid #2a6a2a;font:inherit;font-size:16px;border-radius:8px}
#st{opacity:.85;font-size:13px;white-space:pre-wrap;margin-bottom:12px}
</style></head>
<body><h1>☁ WakeUp Druzhe — облачная копия</h1><div id="st">состояние…</div>
<button onclick="act('/api/run')">▶ Запустить публикации</button>
<button onclick="act('/api/stop')">⏸ Поставить на паузу</button>
<button onclick="act('/api/post')">📨 Опубликовать сейчас</button>
<script>
async function act(u){try{const r=await fetch(u,{method:'POST'});if(!r.ok)throw new Error('HTTP '+r.status);}catch(e){document.getElementById('st').textContent='ошибка: '+e.message;return;}refresh();}
async function refresh(){try{const r=await fetch('/api/state');const s=await r.json();document.getElementById('st').textContent='публикации: '+(s.paused?'на паузе':'идут')+'\\nследующий пост: '+(s.nextRunAt?new Date(s.nextRunAt).toLocaleString('ru-RU'):'—')+'\\nпоследний пост: '+(s.lastPostAt?new Date(s.lastPostAt).toLocaleString('ru-RU'):'—');}catch(e){document.getElementById('st').textContent='нет связи: '+e.message;}}
refresh();setInterval(refresh,30000);
</script></body></html>`;
}

// сон, который можно прервать командой /post (и быстро реагировать на /run, /stop)
async function wakeableSleep(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (wakeRequested) return;
    await sleep(Math.min(3000, end - Date.now()));
  }
}

/* ---------------- main ---------------- */

async function runOnce() {
  const fromQueue = await drainQueue();
  let items = await collect();
  // если в канал параллельно постит вторая копия (например, облачная),
  // пропускаем то, что там уже опубликовано
  items = await filterAlreadyPosted(items);
  if (!items.length) {
    if (!fromQueue) log('ничего нового по теме');
    return;
  }
  const posts = await buildPosts(items);
  for (const post of posts) {
    if (dryRun) {
      const plain = post.text.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
      const shown = post.image && typeof post.image === 'object' ? `${post.image.type || 'image'}: ${post.image.bytes?.length || 0} байт` : post.image;
      console.log('\n--- пост ---\n' + plain + (post.image ? `\nкартинка: ${shown}` : ''));
    } else {
      const sent = await send(post.text, post.image);
      if (sent) lastPostAt = Date.now();
      await sleep(cfg.minDelayMs || 1500);
    }
  }
}

async function main() {
  if (mode === 'chatid') {
    await chatId();
  } else if (mode === 'check') {
    await check();
  } else if (mode === 'proxytest') {
    console.log(`прокси: ${PROXY || 'не задан (прямое соединение)'}`);
    const me = await api('getMe');
    if (me) {
      console.log(`Telegram доступен: @${me.username} (${me.id})`);
    } else if (reachedTelegram) {
      console.log('Через прокси до Telegram добрались, но API ответил ошибкой — проверьте BOT_TOKEN.');
    } else {
      console.log('Telegram недоступен: проверьте ProxyFire/Tor и PROXY в .env, затем повторите');
    }
  } else if (mode === 'testpost') {
    await send(cfg.testPostText || 'Проверка связи: бот публикует в канал.');
  } else if (mode === 'start') {
    const lock = acquireLock();
    if (!lock) {
      console.log('Бот уже работает в другом окне. Закройте то окно (или удалите bot.lock).');
      return;
    }
    const stop = () => {
      console.log('\nбот остановлен');
      try { fs.unlinkSync(lock); } catch { /* уже удалён */ }
      process.exit(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);

    // таймер отключения: «отключить бота через N минут» (0 = не отключать)
    const autoStop = Number(cfg.autoStopAfterMinutes || 0);
    if (autoStop > 0) {
      const timer = setTimeout(() => {
        log(`таймер отключения: прошло ${autoStop} мин — останавливаюсь`);
        stop();
      }, autoStop * 60000);
      timer.unref();
      console.log(`автоотключение через ${autoStop} мин`);
    }

    // панель запускает бота отдельным процессом. Если окно панели закрыли,
    // бот должен остановиться сам: проверяем, жив ли процесс-родитель
    if (process.env.PARENT_PID) {
      const parent = Number(process.env.PARENT_PID);
      setInterval(() => {
        if (!parentAlive(parent)) {
          log('панель закрыта — останавливаюсь');
          stop();
        }
      }, 10000).unref();
    }

    console.log(`Бот работает. Закройте это окно или нажмите Ctrl+C — он остановится.`);
    const ahWin = cfg.activeHours;
    const winText = ahWin && ahWin.enabled !== false
      ? `${ahWin.start || ahWin.from || '—'}–${ahWin.end || ahWin.to || '—'}`
      : 'выключено (пост весь день)';
    console.log(`канал ${cfg.chatId}, пост каждые ${cfg.postIntervalMinutes} мин, окно публикаций: ${winText}`);
    console.log(`прокси: ${PROXY || 'нет (прямое соединение)'}`);
    console.log(`подпись каналов: ${signatureText() || 'пусто'}`);

    // удалённое управление: команды в личке слушаем параллельно с публикациями
    pollCommands().catch((err) => log(`приём команд остановлен: ${err.message}`));
    // облако: HTTP-сервер управления и keep-alive (включается только с PORT)
    if (process.env.PORT) startControlServer();
    if (ownerId) console.log(`удалённое управление: включено (владелец ${ownerId})`);
    else console.log('удалённое управление: отправьте боту /start в личке — первый, кто напишет, станет владельцем');
    if (postingPaused) {
      console.log('пауза: публикации выключены (например, START_PAUSED=1 для облачной копии). Запуск — командой /run');
      writeSchedule(0);
    }

    const maxTicks = Number(process.env.MAX_TICKS || 0);
    let ticks = 0;
    let pauseLogged = postingPaused;
    while (true) {
      const t0 = Date.now();
      if (wakeRequested) {
        // команда /post: публикуем немедленно и не ждём интервала
        wakeRequested = false;
        log('команда /post — публикация сейчас');
        await runOnce();
        ticks++;
        if (maxTicks && ticks >= maxTicks) break;
        continue;
      }
      if (postingPaused) {
        if (!pauseLogged) {
          pauseLogged = true;
          writeSchedule(0);
          log('публикации на паузе — жду команду /run');
        }
        await wakeableSleep(15000);
        continue;
      }
      if (pauseLogged) {
        pauseLogged = false;
        log('публикации возобновлены');
      }
      await runOnce();
      ticks++;
      if (maxTicks && ticks >= maxTicks) break;
      let wait = nextDelayMs();
      // строгий интервал: отсчёт идёт от начала цикла. Если проверка заняла
      // дольше интервала — следующий пост сразу, а не «интервал после проверки»
      if (Number(cfg.postIntervalMinutes) >= 1) wait = Math.max(0, wait - (Date.now() - t0));
      writeSchedule(wait);
      log(`следующий пост через ${Math.round(wait / 60000)} мин`);
      await wakeableSleep(wait);
    }
    try { fs.unlinkSync(lock); } catch { /* уже удалён */ }
  } else if (mode === 'loop') {
    log(`запуск цикла, посты в ${cfg.postTimes.join(', ')} (UTC+${(cfg.timezoneOffsetMinutes || 0) / 60})`);
    while (true) {
      await runOnce();
      const wait = nextDelayMs();
      log(`следующий запуск через ${Math.round(wait / 60000)} мин`);
      await sleep(wait);
    }
  } else {
    await runOnce();
  }
}

const isDirectRun = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isDirectRun) await main();

export { cfg, ROOT, runOnce, send, collect, parseRss, parsePageItems, discoverFeed, looksLikeFeed, matchesTopic, hasWord, excludedUrl, cleanLink, decodeGoogleLink, buildPosts, fill, fetchText, fetchBytes, fetchWithRetries, generateImage, pickImage, slugify, cleanSummary, clampCaption, formatText, formatOverhead, summarize, isBlockedDomain, apiPost, uploadPhoto, nextDelayMs, windowDelayMs, parseTime, sleep, log, chatId, check, api, PROXY, httpRequest, socksConnect, authHeader, signatureText, shortLinkText, linkAnchor, verifyLink, normKey, normTitleKey, normLinkKey };
