#!/usr/bin/env node
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const DEFAULT_OUT_FILE = process.env.GITHUB_ACTIONS
  ? path.join(process.cwd(), "echo_news.json")
  : "/sdcard/Download/echo_news.json";
const OUT_FILE = process.env.ECHO_OUT_FILE || DEFAULT_OUT_FILE;

const MAX_ITEMS = Number(process.env.ECHO_MAX_ITEMS || 50);
const PROXY_URL = process.env.ECHO_AI_URL || "http://127.0.0.1:3000/api/ai";
const AI_TIMEOUT_MS = Number(process.env.ECHO_AI_TIMEOUT_MS || 300000);
const BATCH_SIZE = Number(process.env.ECHO_BATCH_SIZE || 6);
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GEMINI_MODEL = process.env.ECHO_GEMINI_MODEL || "gemini-3.1-flash-lite-preview";
const RSS_MAIN_URL =
  process.env.ECHO_RSS_URL ||
  "https://www.youtube.com/feeds/videos.xml?channel_id=UCooVYzDxdwTtGYAkcPmOgOw";
const UA =
  "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const YT_CONSENT = "CONSENT=YES+cb.20210328-17-p0.en+FX+667";

const KEEP_LEGACY = process.env.ECHO_KEEP_LEGACY === "1";
const FORCE_RESET = process.env.ECHO_FORCE_RESET === "1";
const LEGACY_SOURCES = new Set(["tg:brawlstarslives"]);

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
    envCid: process.env.ECHO_YT_ESPORTS_CID || "UCjvzNXGGlnC4jcCnhglf8-Q",
    idPrefix: "yt-esports-",
  },
];

const TG_SOURCES = [
  { slug: "Brawlstars", source: "tg:Brawlstars", defaultTag: "UPDATE" },
  { slug: "bsdatamines", source: "tg:bsdatamines", defaultTag: "EVENT" },
];

const SUPERCELL_URL = "https://supercell.com/en/news/announcement/brawlstars/";
const PATCH_NOTES_URL =
  process.env.ECHO_PATCH_NOTES_URL ||
  "https://supercell.com/brawlstars/en/blog/game-updates/";

const VALID_TAGS = new Set(["UPDATE", "BALANCE", "ESPORTS", "EVENT", "MEDIA"]);
const VALID_VERDICTS = new Set(["TRUE", "FALSE", "RUMOR"]);

const TAG_MAP = {
  UPDATE: "UPDATE",
  BALANCE: "BALANCE",
  БАЛАНС: "BALANCE",
  ESPORTS: "ESPORTS",
  EVENT: "EVENT",
  СОБЫТИЕ: "EVENT",
  MEDIA: "MEDIA",
  МЕДИА: "MEDIA",
};

const VERDICT_MAP = {
  TRUE: "TRUE",
  ИСТИНА: "TRUE",
  FALSE: "FALSE",
  ЛОЖЬ: "FALSE",
  RUMOR: "RUMOR",
  СЛУХ: "RUMOR",
};

function shaId(prefix, basis) {
  const h = crypto.createHash("sha256").update(String(basis || "")).digest("hex").slice(0, 16);
  return `${prefix}${h}`;
}

function sanitizeUrl(u = "") {
  const clean = String(u || "").replace(/\s+/g, "").trim();
  try {
    const parsed = new globalThis.URL(clean);
    return parsed.protocol === "https:" ? parsed.toString() : "";
  } catch {
    return "";
  }
}

const isSafeHttpsUrl = (u = "") => Boolean(sanitizeUrl(u));

function isBlockedGame(blob = "") {
  return /(clash\s*royale|clashroyale|boom\s*beach|boombeach|hay\s*day|hayday|squad\s*busters|entertainment-and-partnerships)/i.test(
    String(blob || "")
  );
}

function isBrawlRelevant(url = "", blob = "") {
  const s = `${url} ${blob}`;
  if (isBlockedGame(s)) return false;
  return /(brawl|бравл|bswf|patch|release-notes|balance|buff|nerf|showdown|hypercharge|brawler|бравлер|мегаёлк|старт\s*дроп|ивент)/i.test(
    s
  );
}

function guardVerdictConsistency(item) {
  const isOfficial = item.trustTier === "official";
  const blob = `${item.title || ""} ${item.text || ""} ${item.verdictReason || ""}`;
  const isClickbaitFree =
    /(free\s*pass|for\s*free|бесплатн\w*\s*(пропуск|brawl\s*pass|гемы))/i.test(blob);
  if (!isOfficial && isClickbaitFree && item.verdict === "TRUE") {
    item.verdict = "RUMOR";
  }
  if (item.verdict === "RUMOR") {
    item.verdictReason = isOfficial
      ? item.verdictReason || "Официальный источник, статус уточняется"
      : "Источник сообщества (TG): требует официального подтверждения";
  } else if (item.verdict === "FALSE" && !isOfficial) {
    item.verdictReason = "Не подтверждено официальным источником (TG)";
  } else if (item.verdict === "TRUE" && !isOfficial) {
    item.verdict = "RUMOR";
    item.verdictReason = "Источник сообщества (TG): требует официального подтверждения";
  }
  return item;
}

const decodeXml = (s = "") =>
  String(s || "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));

const stripHtml = (h = "") =>
  decodeXml(String(h || "").replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const scrubAdNoise = (raw = "") =>
  String(raw || "")
    .replace(/https?:\/\/\S+|t\.me\/\S+|@[a-zA-Z0-9_]{3,}/gi, " ")
    .replace(
      /(промокод|промо|реф\.?\s*ссылк|купить\s+гемы|магазин\s+гем|деш[её]вый\s+донат|бот\s+для|розыгрыш|giveaway|spin|кейс|bsd\+|bsdmchat|bsdbrawlbot|bsddonatebot|купить\s+bsd|реклама)/gi,
      " "
    )
    .replace(/\s+/g, " ")
    .trim();

function stripEmojiAndTags(s = "") {
  return String(s || "")
    .replace(/[#@]\S+/g, " ")
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isJunkBeforeAi(raw = "") {
  const s = String(raw || "").trim();
  if (s.length < 25) return true;
  if (isBlockedGame(s)) return true;
  if (
    /(#meme\b|#memes\b|#humor\b|#shitpost\b|мем\b|прикол|нарезка|shorts\b|knew who it was|тир.?лист|tier.?list|оцениваю|кто сильнее|го в дуо|ищу клуб|bsd\+|bsdmchat|bsdbrawlbot|bsddonatebot|купить\s+bsd|реклама|розыгрыш|giveaway|промокод|донат)/i.test(
      s
    )
  ) {
    return true;
  }
  const urlCount = (s.match(/https?:\/\/\S+|t\.me\/\S+|@\w+/g) || []).length;
  if (urlCount >= 2 && s.length < 180) return true;
  return false;
}

function extractJsonArray(raw = "") {
  const clean = String(raw || "").replace(/```json|```/gi, "").trim();
  const s = clean.indexOf("[");
  const e = clean.lastIndexOf("]");
  if (s === -1 || e === -1) return null;
  try {
    const p = JSON.parse(clean.slice(s, e + 1));
    return Array.isArray(p) ? p : null;
  } catch {
    return null;
  }
}

function normalizeStoredItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  const source = String(raw.source || raw["источник"] || "").trim();
  const sourceUrl = sanitizeUrl(raw.sourceUrl || "");
  if (!sourceUrl) return null;
  if (!KEEP_LEGACY && LEGACY_SOURCES.has(source.toLowerCase())) return null;

  const rawTag = String(raw.tag || raw["тег"] || "UPDATE").toUpperCase();
  const tag = TAG_MAP[rawTag] || (VALID_TAGS.has(rawTag) ? rawTag : "UPDATE");

  const rawVerdict = String(raw.verdict || raw["вердикт"] || "RUMOR").toUpperCase();
  const verdict =
    VERDICT_MAP[rawVerdict] || (VALID_VERDICTS.has(rawVerdict) ? rawVerdict : "RUMOR");

  const trustTier =
    raw.trustTier ||
    (/^(supercell|youtube):/i.test(source) ? "official" : "community");

  const title = stripEmojiAndTags(scrubAdNoise(String(raw.title || ""))).slice(0, 120);
  const text = stripEmojiAndTags(scrubAdNoise(String(raw.text || raw["текст"] || ""))).slice(0, 220);
  if (!title || !text) return null;
  if (isBlockedGame(`${sourceUrl} ${title} ${text}`)) return null;

  const id =
    typeof raw.id === "string" && raw.id.length >= 10 && !raw.id.endsWith("...")
      ? raw.id
      : shaId("echo-", `${source}|${sourceUrl}`);

  const item = {
    id,
    source,
    trustTier,
    sourceUrl,
    publishedAt: raw.publishedAt || new Date().toISOString(),
    thumbUrl: sanitizeUrl(raw.thumbUrl || ""),
    tag,
    verdict,
    verdictReason: String(raw.verdictReason || "").trim().slice(0, 180),
    title,
    text,
  };
  if (Array.isArray(raw.relatedSources) && raw.relatedSources.length) {
    item.relatedSources = [...new Set(raw.relatedSources.map(String))];
  }
  return guardVerdictConsistency(item);
}

async function fetchWithRetry(url, opts = {}, retries = 3) {
  let lastErr;
  for (let a = 0; a <= retries; a++) {
    try {
      const r = await fetch(url, opts);
      if ((r.status === 429 || r.status >= 500) && a < retries) {
        await sleep(1500 * (a + 1));
        continue;
      }
      return r;
    } catch (e) {
      lastErr = e;
      if (a < retries) await sleep(1500 * (a + 1));
    }
  }
  throw lastErr || new Error("Request failed: " + url);
}

async function fetchText(url, extraHeaders = {}, timeoutMs = 20000) {
  const r = await fetchWithRetry(
    url,
    {
      headers: { "User-Agent": UA, ...extraHeaders },
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    },
    2
  );
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return r.text();
}

async function fetchYouTube(cfg) {
  let rssUrl = cfg.rssUrl;
  if (!rssUrl) {
    const html = await fetchText(`https://www.youtube.com/${cfg.handle}`, { Cookie: YT_CONSENT });
    const m = html.match(/"channelId":"(UC[^"]+)"/) || html.match(/channel_id=(UC[a-zA-Z0-9_-]+)/);
    if (!m) return [];
    rssUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(m[1])}`;
  }
  const xml = await fetchText(rssUrl);
  return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)]
    .map((m) => {
      const b = m[1];
      const id = (b.match(/<yt:videoId>([^<]+)<\/yt:videoId>/) || [])[1] || "";
      if (!id) return null;
      const rawTitle = decodeXml((b.match(/<title>([^<]+)<\/title>/) || [])[1] || "");
      if (/shorts\b|#shorts\b|knew who it was/i.test(rawTitle)) return null;
      const pub = (b.match(/<published>([^<]+)<\/published>/) || [])[1] || new Date().toISOString();
      const thumb =
        (b.match(/<media:thumbnail[^>]*url="([^"]+)"/) || [])[1] ||
        `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
      const sourceUrl = `https://www.youtube.com/watch?v=${id}`;
      return {
        id: cfg.idPrefix + id,
        source: cfg.source,
        trustTier: "official",
        sourceUrl,
        publishedAt: pub,
        thumbUrl: sanitizeUrl(thumb),
        tag: cfg.defaultTag,
        verdict: "TRUE",
        verdictReason: `Официальный канал ${cfg.handle}`,
        title: rawTitle.slice(0, 140),
        text: rawTitle.slice(0, 320),
        rawDraft: rawTitle,
      };
    })
    .filter(Boolean);
}

async function fetchSupercell() {
  const html = await fetchText(SUPERCELL_URL);
  const urls = [...new Set([...html.matchAll(/href="(\/en\/news\/[^"]+)"/g)].map((m) => m[1]))]
    .filter((p) => !isBlockedGame(p))
    .filter((p) => /brawl|announcement/i.test(p))
    .slice(0, 6)
    .map((p) => new globalThis.URL(p, "https://supercell.com").toString());

  const out = [];
  for (const url of urls) {
    try {
      const page = await fetchText(url);
      const ogTitle = decodeXml(
        (page.match(/<meta[^>]*property="og:title"[^>]*content="([^"]+)"/i) || [])[1] || ""
      ).trim();
      const ogImage = (page.match(/<meta[^>]*property="og:image"[^>]*content="([^"]+)"/i) || [])[1] || "";
      const ogDesc = decodeXml(
        (page.match(/<meta[^>]*property="og:description"[^>]*content="([^"]+)"/i) || [])[1] || ""
      ).trim();
      if (!ogTitle || !isBrawlRelevant(url, `${ogTitle} ${ogDesc}`)) continue;
      out.push({
        id: shaId("sc-", url),
        source: "supercell:brawlstars-news",
        trustTier: "official",
        sourceUrl: url,
        publishedAt: new Date().toISOString(),
        thumbUrl: sanitizeUrl(ogImage),
        tag: "UPDATE",
        verdict: "TRUE",
        verdictReason: "Официальная публикация Supercell",
        title: ogTitle.slice(0, 140),
        text: (ogDesc || ogTitle).slice(0, 320),
        rawDraft: `${ogTitle}. ${ogDesc}`,
      });
    } catch (e) {
      console.warn("[WARN] sc:", e.message);
    }
  }
  return out;
}

async function fetchPatchNotes() {
  const html = await fetchText(PATCH_NOTES_URL);
  const urls = [
    ...new Set([...html.matchAll(/href="([^"]*(?:release-notes|patch|balance|game-update)[^"]*)"/gi)].map((m) => m[1])),
  ]
    .map((h) => {
      try {
        return new globalThis.URL(h, PATCH_NOTES_URL).toString();
      } catch {
        return "";
      }
    })
    .filter((u) => {
      const safe = sanitizeUrl(u);
      if (!safe || safe.includes("#")) return false;
      if (/\/blog\/game-updates\/?$/i.test(safe)) return false;
      if (/release-notes-(2024|october-2025|june-2025)/i.test(safe)) return false;
      return !isBlockedGame(safe);
    })
    .slice(0, 3);

  const out = [];
  for (const url of urls) {
    try {
      const page = await fetchText(url);
      const ogTitle = decodeXml(
        (page.match(/<meta[^>]*property="og:title"[^>]*content="([^"]+)"/i) || [])[1] || ""
      ).trim();
      const ogImage = (page.match(/<meta[^>]*property="og:image"[^>]*content="([^"]+)"/i) || [])[1] || "";
      const ogDesc = decodeXml(
        (page.match(/<meta[^>]*property="og:description"[^>]*content="([^"]+)"/i) || [])[1] || ""
      ).trim();
      if (!ogTitle || !isBrawlRelevant(url, `${ogTitle} ${ogDesc}`)) continue;
      out.push({
        id: shaId("sc-patch-", url),
        source: "supercell:patch-notes",
        trustTier: "official",
        sourceUrl: url,
        publishedAt: new Date().toISOString(),
        thumbUrl: sanitizeUrl(ogImage),
        tag: /balance|buff|nerf/i.test(url + ogTitle) ? "BALANCE" : "UPDATE",
        verdict: "TRUE",
        verdictReason: "Официальные релиз-ноуты Supercell",
        title: ogTitle.slice(0, 140),
        text: (ogDesc || ogTitle).slice(0, 320),
        rawDraft: `${ogTitle}. ${ogDesc}`,
      });
    } catch (e) {
      console.warn("[WARN] patch:", e.message);
    }
  }
  return out;
}

async function fetchTelegram(cfg) {
  const html = await fetchText(`https://t.me/s/${cfg.slug}`);
  const blocks = [
    ...html.matchAll(/<div class="tgme_widget_message_wrap[\s\S]*?(?=<div class="tgme_widget_message_wrap|$)/g),
  ];
  const out = [];
  for (const m of blocks.slice(-20)) {
    const b = m[0];
    const link = (b.match(/href="(https:\/\/t\.me\/[^"]+\/\d+)"/) || [])[1] || "";
    if (!link) continue;
    const text = stripHtml((b.match(/<div class="tgme_widget_message_text[^>]*>([\s\S]*?)<\/div>/i) || [])[1] || "");
    if (!text || text.length < 12) continue;
    if (isJunkBeforeAi(text)) continue;
    const bgImg = (b.match(/background-image:url\('([^']+)'\)/i) || [])[1] || "";
    const dt = (b.match(/datetime="([^"]+)"/) || [])[1] || new Date().toISOString();
    const sourceUrl = sanitizeUrl(link.replace("https://t.me/", "https://t.me/s/"));
    if (!sourceUrl) continue;
    out.push({
      id: `tg-${cfg.slug.toLowerCase()}-${link.split("/").pop()}`,
      source: cfg.source,
      trustTier: "community",
      sourceUrl,
      publishedAt: dt,
      thumbUrl: sanitizeUrl(bgImg),
      tag: cfg.defaultTag,
      verdict: "RUMOR",
      verdictReason: `Публикация ${cfg.source}`,
      title: stripEmojiAndTags(scrubAdNoise(text)).slice(0, 120),
      text: stripEmojiAndTags(scrubAdNoise(text)).slice(0, 220),
      rawDraft: text,
    });
  }
  return out;
}

async function callAiEditor(prompt) {
  if (!process.env.GITHUB_ACTIONS) {
    try {
      const r = await fetchWithRetry(
        PROXY_URL,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: AbortSignal.timeout(AI_TIMEOUT_MS),
          body: JSON.stringify({ prompt }),
        },
        2
      );
      if (r.ok) {
        const j = await r.json();
        if (j && typeof j.text === "string" && j.text.trim()) return j.text;
      }
    } catch (e) {
      console.warn("[WARN] proxy:", e.message);
    }
  }
  if (!GEMINI_API_KEY) throw new Error("AI proxy unavailable and GEMINI_API_KEY is not set");
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent`;
  const r = await fetchWithRetry(
    endpoint,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY },
      signal: AbortSignal.timeout(AI_TIMEOUT_MS),
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
    },
    3
  );
  if (!r.ok) throw new Error(`Gemini API HTTP ${r.status}`);
  const j = await r.json();
  return (j?.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("\n").trim();
}

async function editWithGemini(candidates) {
  const edited = [];
  for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
    const batch = candidates.slice(i, i + BATCH_SIZE);
    const payload = batch.map((p) => ({
      url: p.sourceUrl,
      source: p.source,
      cleanDraft: scrubAdNoise(p.rawDraft || p.text || p.title).slice(0, 700),
    }));
    const prompt = [
      "Ты строгий новостной фильтр для ленты Brawl Stars.",
      "ПРОПУСКАЙ: обновления, патч-ноуты, баланс, анонсы, события, киберспорт, датамайны/сливы, годовщины и юбилеи бойцов.",
      "ОТКЛОНЯЙ (isNews=false): мемы, шутки, Shorts/нарезки, угадайки/викторины, арты без повода, тир-листы, опросы, рекламу, донат, ботов, чаты, рефки, другие игры Supercell.",
      "Напиши КОРОТКОЕ описание на русском (1–2 предложения, до 160 символов): только суть факта, без эмодзи, хэштегов, ссылок и @упоминаний.",
      'Верни СТРОГО JSON-массив: [{"url":"...","isNews":true,"tag":"UPDATE|BALANCE|ESPORTS|EVENT|MEDIA","verdict":"TRUE|FALSE|RUMOR","verdictReason":"...","title":"...","text":"..."}]',
      "Данные: " + JSON.stringify(payload),
    ].join("\n");
    try {
      const arr = extractJsonArray(await callAiEditor(prompt));
      if (!arr) continue;
      const map = new Map(arr.map((x) => [x.url, x]));
      for (const orig of batch) {
        if (isJunkBeforeAi(orig.rawDraft || orig.text || orig.title)) continue;
        const v = map.get(orig.sourceUrl);
        if (!v || v.isNews !== true) continue;
        if (isBlockedGame(`${v.title || ""} ${v.text || ""} ${orig.title || ""}`)) continue;

        const cleanTitle = stripEmojiAndTags(scrubAdNoise(String(v.title || ""))).slice(0, 110);
        const cleanText = stripEmojiAndTags(scrubAdNoise(String(v.text || ""))).slice(0, 180);
        if (cleanTitle.length < 8 || cleanText.length < 15) continue;

        const rawTag = String(v.tag || orig.tag || "UPDATE").toUpperCase();
        const tag = TAG_MAP[rawTag] || (VALID_TAGS.has(rawTag) ? rawTag : orig.tag);
        const rawVerdict = String(v.verdict || orig.verdict || "RUMOR").toUpperCase();
        let verdict =
          VERDICT_MAP[rawVerdict] || (VALID_VERDICTS.has(rawVerdict) ? rawVerdict : orig.verdict);
        if (orig.trustTier === "community" && verdict === "TRUE") verdict = "RUMOR";

        edited.push(
          guardVerdictConsistency({
            ...orig,
            tag,
            verdict,
            verdictReason: String(
              v.verdictReason || "Слив/новость сообщества (TG): требует проверки"
            )
              .trim()
              .slice(0, 140),
            title: cleanTitle,
            text: cleanText,
          })
        );
      }
    } catch (e) {
      console.warn("[WARN] batch:", e.message);
    }
  }
  return edited;
}

function titleTokens(title = "") {
  const stop = new Set(["brawl", "stars", "plus", "pass", "для", "всех", "изза", "после", "новый", "новая"]);
  return new Set(
    String(title || "")
      .toLowerCase()
      .replace(/[^a-zа-яё0-9]+/gi, " ")
      .trim()
      .split(/\s+/)
      .filter((w) => w.length > 3 && !stop.has(w))
  );
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter || 1);
}

function enforceTrustAndDedup(items, maxItems = 50) {
  const rank = (i) => (i.trustTier === "official" ? 2 : 1);
  const norm = items
    .map((item) => normalizeStoredItem(item))
    .filter(Boolean)
    .map((c) => {
      const copy = { ...c };
      delete copy.rawDraft;
      return copy;
    })
    .sort(
      (a, b) =>
        rank(b) - rank(a) || Date.parse(b.publishedAt || 0) - Date.parse(a.publishedAt || 0)
    );

  const kept = [];
  for (const cand of norm) {
    const t = Date.parse(cand.publishedAt || 0) || 0;
    const idx = kept.findIndex(
      (e) =>
        e.sourceUrl === cand.sourceUrl ||
        (Math.abs((Date.parse(e.publishedAt || 0) || 0) - t) / 36e5 <= 72 &&
          jaccard(titleTokens(e.title), titleTokens(cand.title)) >=
            (e.source === cand.source ? 0.5 : 0.65))
    );
    if (idx === -1) kept.push(cand);
    else if (cand.source && cand.source !== kept[idx].source) {
      kept[idx].relatedSources = [...new Set([...(kept[idx].relatedSources || []), cand.source])];
    }
  }
  return kept
    .sort((a, b) => Date.parse(b.publishedAt || 0) - Date.parse(a.publishedAt || 0))
    .slice(0, maxItems);
}

function writeArchiveSafe(outFile, prevItems, nextItems) {
  if (!Array.isArray(nextItems) || !nextItems.length) return false;
  if (!FORCE_RESET && prevItems.length >= 20 && nextItems.length < Math.floor(prevItems.length * 0.5)) {
    return false;
  }
  const tmp = outFile + ".tmp";
  const doc = { updatedAt: new Date().toISOString(), items: nextItems };
  const ser = JSON.stringify(doc, null, 2) + "\n";
  JSON.parse(ser);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(tmp, ser, "utf8");
  fs.renameSync(tmp, outFile);
  return true;
}

async function main() {
  let prevItems = [];
  if (!FORCE_RESET && fs.existsSync(OUT_FILE)) {
    try {
      const d = JSON.parse(fs.readFileSync(OUT_FILE, "utf8"));
      if (Array.isArray(d.items)) {
        prevItems = d.items.map(normalizeStoredItem).filter(Boolean);
      }
    } catch {}
  }

  const prevByUrl = new Map(prevItems.map((i) => [i.sourceUrl, i]));
  const fetched = [];

  for (const yt of YT_SOURCES) {
    try {
      fetched.push(...(await fetchYouTube(yt)));
    } catch (e) {
      console.warn("[WARN]", yt.source, e.message);
    }
  }
  for (const fn of [fetchSupercell, fetchPatchNotes]) {
    try {
      fetched.push(...(await fn()));
    } catch (e) {
      console.warn("[WARN] sc:", e.message);
    }
  }
  for (const tg of TG_SOURCES) {
    try {
      fetched.push(...(await fetchTelegram(tg)));
    } catch (e) {
      console.warn("[WARN]", tg.source, e.message);
    }
  }

  const newCandidates = fetched.filter(
    (i) => !prevByUrl.has(i.sourceUrl) && !isJunkBeforeAi(i.rawDraft || i.text || i.title)
  );
  const editedNew = newCandidates.length ? await editWithGemini(newCandidates) : [];

  const merged = new Map(prevItems.map((i) => [i.sourceUrl, i]));
  for (const i of editedNew) {
    const norm = normalizeStoredItem(i);
    if (norm) merged.set(norm.sourceUrl, norm);
  }

  const finalItems = enforceTrustAndDedup([...merged.values()], MAX_ITEMS);
  const ok = writeArchiveSafe(OUT_FILE, prevItems, finalItems);
  console.log(
    `[OK] saved=${ok} fetched=${fetched.length} new=${newCandidates.length} total=${finalItems.length}`
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
