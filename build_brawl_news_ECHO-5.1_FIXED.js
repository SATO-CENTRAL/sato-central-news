#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

// Output paths
const DEFAULT_OUT_FILE = process.env.GITHUB_ACTIONS
  ? path.join(process.cwd(), "echo_news.json")
  : "/sdcard/Download/echo_news.json";
const OUT_FILE = process.env.ECHO_OUT_FILE || DEFAULT_OUT_FILE;

// Limits & AI settings
const MAX_ITEMS = Number(process.env.ECHO_MAX_ITEMS || 50);
const MAX_AGE_DAYS = Number(process.env.ECHO_MAX_AGE_DAYS || 60);
const PROXY_URL = process.env.ECHO_AI_URL || "http://127.0.0.1:3000/api/chat";
const AI_TIMEOUT_MS = Number(process.env.ECHO_AI_TIMEOUT_MS || 300000);
const BATCH_SIZE = Number(process.env.ECHO_BATCH_SIZE || 6);
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GEMINI_MODEL = process.env.ECHO_GEMINI_MODEL || "gemini-2.5-flash";

// Flags
const KEEP_LEGACY = process.env.ECHO_KEEP_LEGACY === "1";
const FORCE_RESET = process.env.ECHO_FORCE_RESET === "1";
const LEGACY_SOURCES = new Set(["tg:brawlstarslives"]);

// HTTP defaults
const UA =
  "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";
const YT_CONSENT = "CONSENT=YES+cb.20210328-17-p0.en+FX+667";

// Sources
const RSS_MAIN_URL =
  process.env.ECHO_RSS_URL ||
  "https://www.youtube.com/feeds/videos.xml?channel_id=UCooVYzDxdwTtGYAkcPmOgOw";

const YT_SOURCES = [
  {
    handle: "@BrawlStars",
    source: "youtube:@BrawlStars",
    defaultTag: "UPDATE",
    rssUrl: RSS_MAIN_URL,
    idPrefix: "yt-main-",
  },
  {
    handle: "@BrawlStarsEsports",
    source: "youtube:@BrawlStarsEsports",
    defaultTag: "ESPORTS",
    envCid: process.env.ECHO_YT_ESPORTS_CID || "UCjvzNXGGlmC4jcCnhglf8-Q",
    idPrefix: "yt-esports-",
  },
];

const TG_SOURCES = [
  { slug: "Brawlstars", source: "tg:Brawlstars", defaultTag: "UPDATE" },
  { slug: "bsdatamines", source: "tg:bsdatamines", defaultTag: "EVENT" },
];

const SUPERCELL_URL = "https://supercell.com/en/news/announcement/brawlstars/";
const PATCH_NOTES_URL = "https://supercell.com/en/games/brawlstars/blog/";

// ---------------------------------------------------------------------------
// Helpers: hashing, URL, HTML, dates
// ---------------------------------------------------------------------------

function shaId(prefix, input) {
  const hash = crypto.createHash("sha256").update(String(input || "")).digest("hex").slice(0, 16);
  return `${prefix}${hash}`;
}

function sanitizeUrl(url) {
  if (!url || typeof url !== "string") return "";
  const trimmed = url.trim();
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "https:" && u.protocol !== "http:") return "";
    u.hash = "";
    const dropParams = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "fbclid", "gclid"];
    for (const p of dropParams) u.searchParams.delete(p);
    return u.toString();
  } catch {
    return "";
  }
}

function isSafeHttpUrl(url) {
  const clean = sanitizeUrl(url);
  return /^https?:\/\//i.test(clean);
}

function decodeXmlEntities(str) {
  if (!str) return "";
  return String(str)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => String.fromCharCode(parseInt(n, 16)));
}

function stripHtml(html) {
  if (!html) return "";
  return decodeXmlEntities(
    String(html)
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/p>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/\r/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function scrubAdNoise(text) {
  if (!text) return "";
  return String(text)
    .replace(/https?:\/\/t\.me\/[^\s]+/gi, "")
    .replace(/@[\w_]+bot\b/gi, "")
    .replace(/подписывайся[^\n]*/gi, "")
    .replace(/подпишись[^\n]*/gi, "")
    // Keep paragraph boundaries: they are useful when extracting Telegram titles.
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// High-confidence promotion filter. It deliberately avoids blocking ordinary
// in-game rewards merely because they are described as "free".
function isPromotionalContent(title, text, url = "") {
  const value = `${title || ""}\n${text || ""}\n${url || ""}`
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .toLowerCase();

  const explicitAdPatterns = [
    /реклам(?:а|ы|ный|ная|ное|ную|ного|ной|ные|ных)/i,
    /рекламн(?:ый|ая|ое|ую)\s+(?:пост|интеграц|материал|публикац)/i,
    /(?:по вопросам|заказать|купить|разместить|размещение)\s+реклам/i,
    /\b(?:sponsored|advertisement|paid partnership|promoted post)\b/i,
    /партн[её]рск(?:ий|ая|ое)\s+(?:материал|публикац|пост)/i,
  ];
  if (explicitAdPatterns.some((re) => re.test(value))) return true;

  // Off-topic commercial offers commonly disguised as community posts.
  const nonGameProducts = /\bvpn\b|впн|казино|букмекер|ставк|криптовалют|крипто|трейдинг|заработ|инвестиц|обменник|онлайн[- ]?магазин/i;
  const commercialCallToAction = /бесплатн|скидк|промокод|скач|установ|оформ|переходи|перейти|регистрируй|подпис/i;
  if (nonGameProducts.test(value) && commercialCallToAction.test(value)) return true;

  // Giveaways/contests that require subscribing are channel promotion, not game news.
  const giveaway = /розыгрыш|конкурс|разыгрываем|разыграть/i.test(value);
  const forcedJoin = /подпис|вступ|репост|отметь друз|участв/i.test(value);
  if (giveaway && forcedJoin) return true;

  return false;
}

function stripEmojiSpam(text) {
  if (!text) return "";
  return String(text).replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]{4,}/gu, " ").trim();
}

function isJunkBody(text) {
  const s = String(text || "").trim();
  if (s.length < 15) return true;
  if (/^(loading\.\.\.|загрузка\.\.\.)$/i.test(s)) return true;
  return false;
}

function parseDateSafe(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const ts = Date.parse(s);
  if (Number.isNaN(ts)) return null;
  const d = new Date(ts);
  const year = d.getUTCFullYear();
  if (year < 2017 || year > new Date().getUTCFullYear() + 1) return null;
  return d.toISOString();
}

function extractPublishedDateFromHtml(html) {
  if (!html) return null;

  // 1. Meta tags
  const metaPatterns = [
    /<meta[^>]+property=["']article:published_time["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']article:published_time["']/i,
    /<meta[^>]+name=["']pubdate["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+property=["']og:article:published_time["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+property=["']og:updated_time["'][^>]+content=["']([^"']+)["']/i,
    /<time[^>]+datetime=["']([^"']+)["']/i,
  ];
  for (const re of metaPatterns) {
    const m = html.match(re);
    if (m && m[1]) {
      const iso = parseDateSafe(m[1]);
      if (iso) return iso;
    }
  }

  // 2. JSON-LD datePublished
  const jsonLdRe = /"datePublished"\s*:\s*"([^"]+)"/i;
  const jm = html.match(jsonLdRe);
  if (jm && jm[1]) {
    const iso = parseDateSafe(jm[1]);
    if (iso) return iso;
  }

  // 3. Visible English date (e.g. "November 13, 2024")
  const textDateRe = /\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s+\d{4}\b/i;
  const tm = html.match(textDateRe);
  if (tm && tm[0]) {
    const iso = parseDateSafe(tm[0]);
    if (iso) return iso;
  }

  // 4. ISO date in HTML
  const isoRe = /\b(20[12]\d-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))\b/;
  const im = html.match(isoRe);
  if (im && im[1]) {
    const iso = parseDateSafe(im[1]);
    if (iso) return iso;
  }

  return null;
}

function isTooOld(isoDate, maxAgeDays = MAX_AGE_DAYS) {
  if (!isoDate) return true; // Do NOT accept undated articles as "today"
  const ts = Date.parse(isoDate);
  if (Number.isNaN(ts)) return true;
  const ageMs = Date.now() - ts;
  return ageMs > maxAgeDays * 86400 * 1000;
}

// ---------------------------------------------------------------------------
// Filtering: block other Supercell games, require Brawl Stars relevance
// ---------------------------------------------------------------------------

const BLOCKED_GAME_PATTERNS = [
  /\bclash\s*royale\b/i,
  /\bclash\s*of\s*clans\b/i,
  /\bclash\s*mini\b/i,
  /\bclash\s*quest\b/i,
  /\bboom\s*beach\b/i,
  /\bhay\s*day\b/i,
  /\bsquad\s*busters\b/i,
  /\bmo\.co\b/i,
  /\bproject\s*r\.i\.s\.e\b/i,
  /\bfloodrush\b/i,
  /\beverdale\b/i,
  /\bклаш\s*рояль\b/i,
  /\bклэш\s*рояль\b/i,
  /\bклаш\s*оф\s*кланс\b/i,
  /\bклэш\s*оф\s*кланс\b/i,
  /\bбум\s*бич\b/i,
  /\bхэй\s*дэй\b/i,
  /\bсквад\s*бастерс\b/i,
];

const BRAWL_POSITIVE_PATTERNS = [
  /\bbrawl\s*stars\b/i,
  /\bbrawl\s*talk\b/i,
  /\bbrawl\s*pass\b/i,
  /\bbrawler\b/i,
  /\bhypercharge\b/i,
  /\bstarr\s*drop/i,
  /\bpower\s*league\b/i,
  /\branked\b/i,
  /\bmega\s*pig\b/i,
  /\bбравл\s*старс\b/i,
  /\bбравл\s*ток\b/i,
  /\bбравл\s*пасс\b/i,
  /\bбравлер/i,
  /\bгиперзаряд/i,
  /\bстарр\s*дроп/i,
  /\bпатч[-\s]?ноут/i,
  /\bbrawl\b/i,
];

function isBlockedGame(text) {
  if (!text) return false;
  return BLOCKED_GAME_PATTERNS.some((re) => re.test(text));
}

function isBrawlRelevant(item) {
  const combined = `${item.title || ""} ${item.text || ""} ${item.url || item.sourceUrl || ""}`;
  // Promotion filtering must run BEFORE trusted-source handling. A trusted
  // Telegram channel can still publish an advertisement or giveaway.
  if (isPromotionalContent(item.title, item.text, item.url || item.sourceUrl)) return false;
  if (isBlockedGame(combined)) return false;
  if (item.source && /^youtube:@BrawlStars(?:$|[^A-Za-z])/i.test(item.source)) return true;
  if (item.source && /^tg:(?:Brawlstars|bsdatamines)$/i.test(item.source)) return true;
  return BRAWL_POSITIVE_PATTERNS.some((re) => re.test(combined));
}

const VALID_TAGS = new Set(["UPDATE", "EVENT", "ESPORTS", "PATCH", "COMMUNITY", "SKIN", "BALANCE", "LEAK"]);
const VALID_VERDICTS = new Set(["TRUE", "RUMOR", "UNVERIFIED", "CONFIRMED"]);

function guardVerdictAndTag(tag, verdict, source) {
  const rawTag = String(tag || "").toUpperCase().trim();
  const rawVerdict = String(verdict || "").toUpperCase().trim();

  const tagMap = {
    "ОБНОВЛЕНИЕ": "UPDATE",
    "СОБЫТИЕ": "EVENT",
    "КИБЕРСПОРТ": "ESPORTS",
    "ПАТЧ": "PATCH",
    "БАЛАНС": "BALANCE",
    "СКИН": "SKIN",
    "СКИНЫ": "SKIN",
    "СЛИВ": "LEAK",
    "СООБЩЕСТВО": "COMMUNITY",
  };
  const verdictMap = {
    "ПРАВДА": "TRUE",
    "ОФИЦИАЛЬНО": "TRUE",
    "ПОДТВЕРЖДЕНО": "CONFIRMED",
    "СЛУХ": "RUMOR",
    "НЕПОДТВЕРЖДЕНО": "UNVERIFIED",
    "НЕ ПОДТВЕРЖДЕНО": "UNVERIFIED",
  };

  let finalTag = tagMap[rawTag] || rawTag;
  if (!VALID_TAGS.has(finalTag)) finalTag = "UPDATE";

  let finalVerdict = verdictMap[rawVerdict] || rawVerdict;
  if (!VALID_VERDICTS.has(finalVerdict)) {
    finalVerdict = String(source || "").includes("bsdatamines") ? "RUMOR" : "TRUE";
  }

  return { tag: finalTag, verdict: finalVerdict };
}

function normalizeItem(raw) {
  if (!raw || typeof raw !== "object") return null;

  // Accept both the builder's historical names and the names consumed by the
  // ECHO-5.1 frontend so older archives remain readable.
  const url = sanitizeUrl(raw.url || raw.sourceUrl || raw.link || "");
  if (!isSafeHttpUrl(url)) return null;

  const source = String(raw.source || "official:brawlstars").trim();
  if (!KEEP_LEGACY && LEGACY_SOURCES.has(source.toLowerCase())) return null;

  const publishedAt = parseDateSafe(raw.publishedAt || raw.date || raw.datePublished);
  if (!publishedAt) return null; // Reject items without a real publication date

  const rawTitle = stripHtml(raw.title || raw.headline || "");
  const rawText = stripHtml(raw.text || raw.summary || raw.description || "");
  // Check the unmodified source text: scrubAdNoise must not hide an ad marker.
  if (isPromotionalContent(rawTitle, rawText, url)) return null;

  const title = stripEmojiSpam(scrubAdNoise(rawTitle)).slice(0, 180);
  const text = stripEmojiSpam(scrubAdNoise(rawText)).slice(0, 600);
  if (!title || isJunkBody(`${title} ${text}`)) return null;

  const { tag, verdict } = guardVerdictAndTag(raw.tag, raw.verdict, source);
  const rawImage = raw.image || raw.thumbUrl || raw.imageUrl || raw.thumbnail || "";
  const image = isSafeHttpUrl(rawImage) ? sanitizeUrl(rawImage) : "";
  const id = raw.id || shaId("echo-", `${source}|${url}|${title}`);

  return {
    id,
    source,
    tag,
    verdict,
    title,
    text,
    url,
    sourceUrl: url,
    image,
    thumbUrl: image,
    publishedAt,
  };
}

// ---------------------------------------------------------------------------
// Networking
// ---------------------------------------------------------------------------

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        "User-Agent": UA,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9,ru;q=0.8",
        ...(options.headers || {}),
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchText(url, options = {}, timeoutMs = 15000) {
  const res = await fetchWithTimeout(url, options, timeoutMs);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return await res.text();
}

// ---------------------------------------------------------------------------
// Source 1: YouTube RSS
// ---------------------------------------------------------------------------

async function fetchYouTubeSource(cfg) {
  const rssUrl =
    cfg.rssUrl ||
    `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(cfg.envCid || "")}`;
  const xml = await fetchText(rssUrl, { headers: { Cookie: YT_CONSENT } }, 15000);

  const items = [];
  const entryRe = /<entry>([\s\S]*?)<\/entry>/gi;
  let m;
  while ((m = entryRe.exec(xml)) !== null) {
    const block = m[1];
    const videoId = (block.match(/<yt:videoId>([^<]+)<\/yt:videoId>/i) || [])[1] || "";
    const title = decodeXmlEntities((block.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || "");
    const published = (block.match(/<published>([^<]+)<\/published>/i) || [])[1] || "";
    const desc = decodeXmlEntities(
      (block.match(/<media:description>([\s\S]*?)<\/media:description>/i) || [])[1] || ""
    );
    const thumb = (block.match(/<media:thumbnail[^>]+url=["']([^"']+)["']/i) || [])[1] || "";
    const link = (block.match(/<link[^>]+href=["']([^"']+)["']/i) || [])[1] || "";

    const url = sanitizeUrl(link || (videoId ? `https://www.youtube.com/watch?v=${videoId}` : ""));
    const publishedAt = parseDateSafe(published);
    if (!url || !publishedAt || isTooOld(publishedAt)) continue;

    items.push({
      id: shaId(cfg.idPrefix || "yt-", videoId || url),
      source: cfg.source,
      tag: cfg.defaultTag || "UPDATE",
      verdict: "TRUE",
      title: title.trim(),
      text: scrubAdNoise(desc).slice(0, 420) || title.trim(),
      url,
      image: sanitizeUrl(thumb || (videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : "")),
      publishedAt,
    });
  }
  return items;
}

// ---------------------------------------------------------------------------
// Source 2: Supercell Official Announcements
// ---------------------------------------------------------------------------

async function fetchSupercell() {
  const html = await fetchText(SUPERCELL_URL, {}, 15000);
  const linkRe = /href=["'](\/en\/news\/[^"']+)["']/gi;
  const seen = new Set();
  const links = [];
  let m;
  while ((m = linkRe.exec(html)) !== null) {
    const full = sanitizeUrl(`https://supercell.com${m[1]}`);
    if (!full || seen.has(full)) continue;
    if (!/brawlstars|brawl-stars|brawl/i.test(full)) continue;
    if (/202[0-4]|angels-vs-demons/i.test(full)) continue;
    seen.add(full);
    links.push(full);
    if (links.length >= 6) break;
  }

  const items = [];
  for (const url of links) {
    try {
      const page = await fetchText(url, {}, 12000);
      const publishedAt = extractPublishedDateFromHtml(page);
      if (!publishedAt || isTooOld(publishedAt)) continue;

      const title =
        decodeXmlEntities((page.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) || [])[1] || "") ||
        stripHtml((page.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1] || "");
      const desc = decodeXmlEntities(
        (page.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i) || [])[1] || ""
      );
      const img = decodeXmlEntities(
        (page.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) || [])[1] || ""
      );

      items.push({
        id: shaId("sc-", url),
        source: "supercell.com",
        tag: "UPDATE",
        verdict: "TRUE",
        title: title.replace(/\s*\|\s*Supercell.*$/i, "").trim(),
        text: desc.trim() || title.trim(),
        url,
        image: sanitizeUrl(img),
        publishedAt,
      });
    } catch {
      // Skip single broken article
    }
  }
  return items;
}

// ---------------------------------------------------------------------------
// Source 3: Brawl Stars Patch Notes / Blog (STRICT date check!)
// ---------------------------------------------------------------------------

async function fetchPatchNotes() {
  const html = await fetchText(PATCH_NOTES_URL, {}, 15000);
  const linkRe = /href=["'](\/en\/games\/brawlstars\/blog\/[^"']+)["']/gi;
  const seen = new Set();
  const links = [];
  let m;
  while ((m = linkRe.exec(html)) !== null) {
    const full = sanitizeUrl(`https://supercell.com${m[1]}`);
    if (!full || seen.has(full)) continue;
    // Skip clearly archived old slugs immediately
    if (/202[0-4]|angels-vs-demons/i.test(full)) continue;
    seen.add(full);
    links.push(full);
    if (links.length >= 8) break;
  }

  const items = [];
  for (const url of links) {
    try {
      const page = await fetchText(url, {}, 12000);
      const publishedAt = extractPublishedDateFromHtml(page);
      // NEVER substitute Date.now() for old/undated patch notes!
      if (!publishedAt || isTooOld(publishedAt)) continue;

      const title =
        decodeXmlEntities((page.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) || [])[1] || "") ||
        stripHtml((page.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1] || "");
      const desc = decodeXmlEntities(
        (page.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i) || [])[1] || ""
      );
      const img = decodeXmlEntities(
        (page.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) || [])[1] || ""
      );

      items.push({
        id: shaId("patch-", url),
        source: "supercell.com/blog",
        tag: /patch|release|update/i.test(title + url) ? "PATCH" : "UPDATE",
        verdict: "TRUE",
        title: title.replace(/\s*\|\s*Brawl Stars.*$/i, "").trim(),
        text: desc.trim() || title.trim(),
        url,
        image: sanitizeUrl(img),
        publishedAt,
      });
    } catch {
      // Skip single broken page
    }
  }
  return items;
}

// ---------------------------------------------------------------------------
// Source 4: Telegram public web preview (t.me/s/<slug>)
// ---------------------------------------------------------------------------

async function fetchTelegramSource(cfg) {
  const url = `https://t.me/s/${encodeURIComponent(cfg.slug)}`;
  const html = await fetchText(url, {}, 15000);

  const items = [];
  const msgRe = /<div class="tgme_widget_message_wrap[\s\S]*?(?=<div class="tgme_widget_message_wrap|<\/section>|$)/gi;
  let m;
  while ((m = msgRe.exec(html)) !== null) {
    const block = m[0];
    const postLink = (block.match(/class="tgme_widget_message_date"[^>]+href=["']([^"']+)["']/i) || [])[1] || "";
    const dateRaw = (block.match(/<time[^>]+datetime=["']([^"']+)["']/i) || [])[1] || "";
    const textHtml = (block.match(/<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/i) || [])[1] || "";
    const imgMatch = block.match(/background-image:url\('([^']+)'\)/i);

    const rawMessageText = stripHtml(textHtml);
    if (isPromotionalContent(rawMessageText.split("\n")[0], rawMessageText, postLink)) continue;

    const publishedAt = parseDateSafe(dateRaw);
    if (!postLink || !publishedAt || isTooOld(publishedAt)) continue;

    const cleanText = scrubAdNoise(stripEmojiSpam(stripHtml(textHtml)));
    if (isJunkBody(cleanText)) continue;

    const firstLine = cleanText.split("\n")[0].trim().slice(0, 140);
    const body = cleanText.slice(0, 500);

    items.push({
      id: shaId(`tg-${cfg.slug}-`, postLink),
      source: cfg.source,
      tag: cfg.defaultTag || "UPDATE",
      verdict: cfg.slug.toLowerCase() === "bsdatamines" ? "RUMOR" : "TRUE",
      title: firstLine,
      text: body,
      url: sanitizeUrl(postLink),
      image: imgMatch ? sanitizeUrl(imgMatch[1]) : "",
      publishedAt,
    });
  }
  return items.slice(-15);
}

// ---------------------------------------------------------------------------
// AI Translator / Editor (Gemini API -> Local Proxy fallback -> Pass-through)
// ---------------------------------------------------------------------------

function extractJsonArray(text) {
  if (!text) return null;
  const trimmed = String(text).trim().replace(/^```(?:json)?/i, "").replace(/```$/i, "").trim();
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    const start = trimmed.indexOf("[");
    const end = trimmed.lastIndexOf("]");
    if (start !== -1 && end > start) {
      try {
        const parsed = JSON.parse(trimmed.slice(start, end + 1));
        if (Array.isArray(parsed)) return parsed;
      } catch {
        return null;
      }
    }
  }
  return null;
}

async function callAIEditor(batch) {
  if (!batch.length) return batch;

  const payload = batch.map((it) => ({
    id: it.id,
    title: it.title,
    text: it.text,
    tag: it.tag,
    verdict: it.verdict,
    source: it.source,
  }));

  const prompt = [
    "Ты редактор новостной ленты Brawl Stars на русском языке.",
    "Верни СТРОГО JSON-массив объектов с полями: id, title, text, tag, verdict.",
    "Правила:",
    "1) Переведи title и text на чистый, естественный русский язык (без кликбейта и без воды).",
    "2) Оставь id без изменений.",
    "3) tag ТОЛЬКО из: UPDATE, EVENT, ESPORTS, PATCH, COMMUNITY, SKIN, BALANCE, LEAK.",
    "4) verdict ТОЛЬКО из: TRUE, RUMOR, UNVERIFIED, CONFIRMED.",
    "5) Если новость не про Brawl Stars, не выдумывай ничего — просто верни её как есть.",
    "Входные данные:",
    JSON.stringify(payload),
  ].join("\n");

  // 1) Direct Gemini API if key is present
  if (GEMINI_API_KEY) {
    try {
      const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        GEMINI_MODEL
      )}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
      const res = await fetchWithTimeout(
        apiUrl,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.2 },
          }),
        },
        Math.min(AI_TIMEOUT_MS, 60000)
      );
      if (res.ok) {
        const data = await res.json();
        const rawText =
          data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
        const edited = extractJsonArray(rawText);
        if (edited) {
          const byId = new Map(edited.map((x) => [x.id, x]));
          return batch.map((orig) => {
            const e = byId.get(orig.id);
            if (!e) return orig;
            const guarded = guardVerdictAndTag(e.tag || orig.tag, e.verdict || orig.verdict, orig.source);
            return {
              ...orig,
              title: typeof e.title === "string" && e.title.trim() ? e.title.trim() : orig.title,
              text: typeof e.text === "string" && e.text.trim() ? e.text.trim() : orig.text,
              tag: guarded.tag,
              verdict: guarded.verdict,
            };
          });
        }
      }
    } catch (err) {
      console.warn("[AI:Gemini] fallback:", err.message);
    }
  }

  // 2) Optional local proxy fallback
  if (PROXY_URL && !process.env.GITHUB_ACTIONS) {
    try {
      const res = await fetchWithTimeout(
        PROXY_URL,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt }),
        },
        Math.min(AI_TIMEOUT_MS, 30000)
      );
      if (res.ok) {
        const txt = await res.text();
        const edited = extractJsonArray(txt);
        if (edited) {
          const byId = new Map(edited.map((x) => [x.id, x]));
          return batch.map((orig) => {
            const e = byId.get(orig.id);
            if (!e) return orig;
            const guarded = guardVerdictAndTag(e.tag || orig.tag, e.verdict || orig.verdict, orig.source);
            return {
              ...orig,
              title: typeof e.title === "string" && e.title.trim() ? e.title.trim() : orig.title,
              text: typeof e.text === "string" && e.text.trim() ? e.text.trim() : orig.text,
              tag: guarded.tag,
              verdict: guarded.verdict,
            };
          });
        }
      }
    } catch {
      // Ignore proxy failure silently
    }
  }

  return batch;
}

// ---------------------------------------------------------------------------
// Load / Deduplicate / Save
// ---------------------------------------------------------------------------

function loadExistingItems() {
  if (FORCE_RESET) {
    console.log("[RESET] ECHO_FORCE_RESET=1 — ignoring previous archive.");
    return [];
  }
  try {
    if (!fs.existsSync(OUT_FILE)) return [];
    const raw = JSON.parse(fs.readFileSync(OUT_FILE, "utf8"));
    const arr = Array.isArray(raw) ? raw : Array.isArray(raw.items) ? raw.items : [];
    return arr
      .map(normalizeItem)
      .filter(Boolean)
      .filter((it) => isBrawlRelevant(it))
      .filter((it) => !isTooOld(it.publishedAt));
  } catch (err) {
    console.warn("[LOAD] Existing file unreadable, starting fresh:", err.message);
    return [];
  }
}

function dedupeItems(items) {
  const map = new Map();
  for (const it of items) {
    if (!it) continue;
    const key = sanitizeUrl(it.url) || it.id;
    const prev = map.get(key);
    if (!prev || Date.parse(it.publishedAt) > Date.parse(prev.publishedAt)) {
      map.set(key, it);
    }
  }
  return Array.from(map.values()).sort(
    (a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt)
  );
}

async function main() {
  console.log(`[ECHO] Starting build_brawl_news.js -> ${OUT_FILE}`);
  console.log(`[ECHO] Flags: FORCE_RESET=${FORCE_RESET}, KEEP_LEGACY=${KEEP_LEGACY}, MAX_AGE_DAYS=${MAX_AGE_DAYS}`);

  const gathered = [];

  for (const yt of YT_SOURCES) {
    try {
      const list = await fetchYouTubeSource(yt);
      console.log(`[SRC] ${yt.source}: ${list.length} fresh items`);
      gathered.push(...list);
    } catch (err) {
      console.warn(`[SRC:ERR] ${yt.source}:`, err.message);
    }
    await sleep(300);
  }

  for (const tg of TG_SOURCES) {
    try {
      const list = await fetchTelegramSource(tg);
      console.log(`[SRC] ${tg.source}: ${list.length} fresh items`);
      gathered.push(...list);
    } catch (err) {
      console.warn(`[SRC:ERR] ${tg.source}:`, err.message);
    }
    await sleep(300);
  }

  try {
    const sc = await fetchSupercell();
    console.log(`[SRC] supercell.com: ${sc.length} fresh items`);
    gathered.push(...sc);
  } catch (err) {
    console.warn("[SRC:ERR] supercell.com:", err.message);
  }

  try {
    const patch = await fetchPatchNotes();
    console.log(`[SRC] supercell.com/blog: ${patch.length} fresh items`);
    gathered.push(...patch);
  } catch (err) {
    console.warn("[SRC:ERR] supercell.com/blog:", err.message);
  }

  const normalizedFresh = gathered
    .map(normalizeItem)
    .filter(Boolean)
    .filter((it) => isBrawlRelevant(it))
    .filter((it) => !isTooOld(it.publishedAt));

  // AI edit only fresh items in batches
  console.log(`[FILTER] gathered=${gathered.length}, accepted=${normalizedFresh.length}`);

  const editedFresh = [];
  for (let i = 0; i < normalizedFresh.length; i += BATCH_SIZE) {
    const slice = normalizedFresh.slice(i, i + BATCH_SIZE);
    const out = await callAIEditor(slice);
    editedFresh.push(...out);
  }

  // Re-check edited output as a final guard before it reaches the feed.
  const cleanEditedFresh = editedFresh
    .filter((it) => !isPromotionalContent(it.title, it.text, it.url || it.sourceUrl))
    .filter((it) => isBrawlRelevant(it));

  const existing = loadExistingItems();
  const merged = dedupeItems([...cleanEditedFresh, ...existing]).slice(0, MAX_ITEMS);

  const output = {
    source: "Brawl Stars",
    updatedAt: new Date().toISOString(),
    count: merged.length,
    items: merged,
  };

  // Keep the last usable feed if every upstream source failed. This avoids
  // replacing a working news archive with an empty JSON file during outages.
  if (gathered.length === 0 && existing.length > 0) {
    console.warn(`[ECHO] No source returned items; keeping previous archive (${existing.length} items).`);
    return;
  }

  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  const tempFile = `${OUT_FILE}.tmp`;
  fs.writeFileSync(tempFile, JSON.stringify(output, null, 2), "utf8");
  fs.renameSync(tempFile, OUT_FILE);
  console.log(`[ECHO] Saved ${merged.length} valid items (${cleanEditedFresh.length} fresh, ${existing.length} archived) to ${OUT_FILE}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error("[ECHO:FATAL]", err);
    process.exit(1);
  });
}

module.exports = {
  isPromotionalContent,
  isBrawlRelevant,
  normalizeItem,
  scrubAdNoise,
  dedupeItems,
  parseDateSafe,
};
