#!/usr/bin/env node
"use strict";
const fs = require("fs");
const path = require("path");

const crypto = require("crypto");
const DEFAULT_OUT_FILE = process.env.GITHUB_ACTIONS ? path.join(process.cwd(), "echo_news.json") : "/sdcard/Download/echo_news.json";
const OUT_FILE = process.env.ECHO_OUT_FILE || DEFAULT_OUT_FILE;

const MAX_ITEMS = Number(process.env.ECHO_MAX_ITEMS || 50);
const PROXY_URL = process.env.ECHO_AI_URL || "http://127.0.0.1:3000/api/ai";
const AI_TIMEOUT_MS = Number(process.env.ECHO_AI_TIMEOUT_MS || 300000);
const BATCH_SIZE = Number(process.env.ECHO_BATCH_SIZE || 6);
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GEMINI_MODEL = process.env.ECHO_GEMINI_MODEL || "gemini-3.1-flash-lite-preview";
const RSS_MAIN_URL = process.env.ECHO_RSS_URL || "https://www.youtube.com/feeds/videos.xml?channel_id=UCooVYzDxdwTtGYAkcPmOgOw";
const UA = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const YT_CONSENT = "CONSENT=YES+cb.20210328-17-p0.en+FX+667";

const YT_SOURCES = [
  { handle: "@BrawlStars", source: "youtube:@BrawlStars", defaultTag: "UPDATE", rssUrl: RSS_MAIN_URL, idPrefix: "yt-main-" },
  { handle: "@BrawlStarsEsports", source: "youtube:@BrawlStarsEsports", defaultTag: "ESPORTS", envCid: process.env.ECHO_YT_ESPORTS_CID || "UCjvzNXGGlnC4jcCnhglf8-Q", idPrefix: "yt-esports-" },
];
const TG_SOURCES = [
  { slug: "Brawlstars", source: "tg:Brawlstars", defaultTag: "UPDATE" },
  { slug: "bsdatamines", source: "tg:bsdatamines", defaultTag: "EVENT" },
];
const SUPERCELL_URL = "https://supercell.com/en/news/announcement/brawlstars/";
const PATCH_NOTES_URL = process.env.ECHO_PATCH_NOTES_URL || "https://supercell.com/brawlstars/en/blog/game-updates/";
const VALID_TAGS = new Set(["UPDATE", "BALANCE", "ESPORTS", "EVENT", "MEDIA"]);

/* ECHO_VERDICT_GUARD */
function guardVerdictConsistency(item) {
  const isOfficial = item.trustTier === "official";
  const blob = `${item.title || ""} ${item.text || ""} ${item.verdictReason || ""}`;
  const isClickbaitFree = /(free\s*pass|for\s*free|бесплатн\w*\s*(пропуск|brawl\s*pass|гемы))/i.test(blob);
  if (!isOfficial && isClickbaitFree && item.verdict === "TRUE") {
    item.verdict = "RUMOR";
  }
  if (item.verdict === "RUMOR") {
    item.verdictReason = isOfficial
      ? (item.verdictReason || "Официальный источник, статус уточняется")
      : "Источник сообщества (TG): требует официального подтверждения";
  } else if (item.verdict === "FALSE" && !isOfficial) {
    item.verdictReason = "Не подтверждено официальным источником (TG)";
  } else if (item.verdict === "TRUE" && !isOfficial) {
    item.verdict = "RUMOR";
    item.verdictReason = "Источник сообщества (TG): требует официального подтверждения";
  }
  return item;
}

const VALID_VERDICTS = new Set(["TRUE", "FALSE", "RUMOR"]);

const decodeXml = (s = "") => String(s || "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
const stripHtml = (h = "") => decodeXml(String(h || "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
const isSafeHttpsUrl = (u = "") => { try { return new globalThis.URL(String(u || "")).protocol === "https:"; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const scrubAdNoise = (raw = "") => String(raw || "")
  .replace(/https?:\/\/\S+|t\.me\/\S+|@[a-zA-Z0-9_]{3,}/gi, " ")
  .replace(/(промокод|промо|реф\.?\s*ссылк|купить\s+гемы|магазин\s+гем|деш[её]вый\s+донат|бот\s+для|розыгрыш|giveaway|spin|кейс|bsd\+|bsdmchat|bsdbrawlbot|bsddonatebot|купить\s+bsd|реклама)/gi, " ")
  .replace(/\s+/g, " ")
  .trim();

function isJunkBeforeAi(raw = "") {
  const s = String(raw || "").trim();
  if (s.length < 25) return true;
  if (/(#meme\b|#memes\b|#humor\b|#shitpost\b|мем\b|прикол|нарезка|тир.?лист|tier.?list|оцениваю|кто сильнее|го в дуо|ищу клуб|bsd\+|bsdmchat|bsdbrawlbot|bsddonatebot|купить\s+bsd|реклама|розыгрыш|giveaway|промокод|донат)/i.test(s)) {
    return true;
  }
  const urlCount = (s.match(/https?:\/\/\S+|t\.me\/\S+|@\w+/g) || []).length;
  if (urlCount >= 2 && s.length < 180) return true;
  return false;
}

function extractJsonArray(raw = "") {
  const clean = String(raw || "").replace(/```json|```/gi, "").trim();
  const s = clean.indexOf("["), e = clean.lastIndexOf("]");
  if (s === -1 || e === -1) return null;
  try { const p = JSON.parse(clean.slice(s, e + 1)); return Array.isArray(p) ? p : null; } catch { return null; }
}

async function fetchWithRetry(url, opts = {}, retries = 3) {
  let lastErr;
  for (let a = 0; a <= retries; a++) {
    try {
      const r = await fetch(url, opts);
      if ((r.status === 429 || r.status >= 500) && a < retries) { await sleep(1500 * (a + 1)); continue; }
      return r;
    } catch (e) { lastErr = e; if (a < retries) await sleep(1500 * (a + 1)); }
  }
  throw lastErr || new Error("Request failed: " + url);
}

async function fetchText(url, extraHeaders = {}, timeoutMs = 20000) {
  const r = await fetchWithRetry(url, { headers: { "User-Agent": UA, ...extraHeaders }, redirect: "follow", signal: AbortSignal.timeout(timeoutMs) }, 2);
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
  return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map((m) => {
    const b = m[1], id = (b.match(/<yt:videoId>([^<]+)<\/yt:videoId>/) || [])[1] || "";
    if (!id) return null;
    const rawTitle = decodeXml((b.match(/<title>([^<]+)<\/title>/) || [])[1] || "");
    const pub = (b.match(/<published>([^<]+)<\/published>/) || [])[1] || new Date().toISOString();
    const thumb = (b.match(/<media:thumbnail[^>]*url="([^"]+)"/) || [])[1] || `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
    const sourceUrl = `https://www.youtube.com/watch?v=${id}`;
    return { id: cfg.idPrefix + id, source: cfg.source, trustTier: "official", sourceUrl, publishedAt: pub, thumbUrl: isSafeHttpsUrl(thumb) ? thumb : "", tag: cfg.defaultTag, verdict: "TRUE", verdictReason: `Официальный канал ${cfg.handle}`, title: rawTitle.slice(0, 140), text: rawTitle.slice(0, 320), rawDraft: rawTitle };
  }).filter(Boolean);
}

async function fetchSupercell() {
  const html = await fetchText(SUPERCELL_URL);
  const urls = [...new Set([...html.matchAll(/href="(\/en\/news\/[^"]+)"/g)].map((m) => m[1]))].filter((p) => p.includes("brawl") || p.includes("announcement")).slice(0, 6).map((p) => new globalThis.URL(p, "https://supercell.com").toString());
  const out = [];
  for (const url of urls) {
    try {
      const page = await fetchText(url);
      const ogTitle = decodeXml((page.match(/<meta[^>]*property="og:title"[^>]*content="([^"]+)"/i) || [])[1] || "").trim();
      const ogImage = (page.match(/<meta[^>]*property="og:image"[^>]*content="([^"]+)"/i) || [])[1] || "";
      const ogDesc = decodeXml((page.match(/<meta[^>]*property="og:description"[^>]*content="([^"]+)"/i) || [])[1] || "").trim();
      if (!ogTitle) continue;
      out.push({ id: "sc-" + Buffer.from(url).toString("base64url").slice(0, 12), source: "supercell:brawlstars-news", trustTier: "official", sourceUrl: url, publishedAt: new Date().toISOString(), thumbUrl: isSafeHttpsUrl(ogImage) ? ogImage : "", tag: "UPDATE", verdict: "TRUE", verdictReason: "Официальная публикация Supercell", title: ogTitle.slice(0, 140), text: (ogDesc || ogTitle).slice(0, 320), rawDraft: `${ogTitle}. ${ogDesc}` });
    } catch (e) { console.warn("[WARN] sc:", e.message); }
  }
  return out;
}

async function fetchPatchNotes() {
  const html = await fetchText(PATCH_NOTES_URL);
  const urls = [...new Set([...html.matchAll(/href="([^"]*(?:release-notes|patch|balance|game-update)[^"]*)"/gi)].map((m) => m[1]))].map((h) => { try { return new globalThis.URL(h, PATCH_NOTES_URL).toString(); } catch { return ""; } }).filter((u) => isSafeHttpsUrl(u) && !u.includes("#") && !/release-notes-(2024|october-2025|june-2025)/i.test(u)).slice(0, 2);
  const out = [];
  for (const url of urls) {
    try {
      const page = await fetchText(url);
      const ogTitle = decodeXml((page.match(/<meta[^>]*property="og:title"[^>]*content="([^"]+)"/i) || [])[1] || "").trim();
      const ogImage = (page.match(/<meta[^>]*property="og:image"[^>]*content="([^"]+)"/i) || [])[1] || "";
      const ogDesc = decodeXml((page.match(/<meta[^>]*property="og:description"[^>]*content="([^"]+)"/i) || [])[1] || "").trim();
      if (!ogTitle) continue;
      out.push({ id: "sc-patch-" + Buffer.from(url).toString("base64url").slice(0, 12), source: "supercell:patch-notes", trustTier: "official", sourceUrl: url, publishedAt: new Date().toISOString(), thumbUrl: isSafeHttpsUrl(ogImage) ? ogImage : "", tag: /balance|buff|nerf/i.test(url + ogTitle) ? "BALANCE" : "UPDATE", verdict: "TRUE", verdictReason: "Официальные релиз-ноуты Supercell", title: ogTitle.slice(0, 140), text: (ogDesc || ogTitle).slice(0, 320), rawDraft: `${ogTitle}. ${ogDesc}` });
    } catch (e) { console.warn("[WARN] patch:", e.message); }
  }
  return out;
}

async function fetchTelegram(cfg) {
  const html = await fetchText(`https://t.me/s/${cfg.slug}`);
  const blocks = [...html.matchAll(/<div class="tgme_widget_message_wrap[\s\S]*?(?=<div class="tgme_widget_message_wrap|$)/g)];
  const out = [];
  for (const m of blocks.slice(-20)) {
    const b = m[0];
    const link = (b.match(/href="(https:\/\/t\.me\/[^"]+\/\d+)"/) || [])[1] || "";
    if (!link) continue;
    const text = stripHtml((b.match(/<div class="tgme_widget_message_text[^>]*>([\s\S]*?)<\/div>/i) || [])[1] || "");
    if (!text || text.length < 12) continue;
    const bgImg = (b.match(/background-image:url\('([^']+)'\)/i) || [])[1] || "";
    const dt = (b.match(/datetime="([^"]+)"/) || [])[1] || new Date().toISOString();
    out.push({ id: `tg-${cfg.slug.toLowerCase()}-${link.split("/").pop()}`, source: cfg.source, trustTier: "community", sourceUrl: link.replace("https://t.me/", "https://t.me/s/"), publishedAt: dt, thumbUrl: isSafeHttpsUrl(bgImg) ? bgImg : "", tag: cfg.defaultTag, verdict: "RUMOR", verdictReason: `Публикация ${cfg.source}`, title: text.slice(0, 120), text: text.slice(0, 320), rawDraft: text });
  }
  return out;
}

async function callAiEditor(prompt) {
  try {
    const r = await fetchWithRetry(PROXY_URL, { method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(AI_TIMEOUT_MS), body: JSON.stringify({ prompt }) }, 2);
    if (r.ok) { const j = await r.json(); if (j && typeof j.text === "string" && j.text.trim()) return j.text; }
  } catch (e) { console.warn("[WARN] proxy:", e.message); }
  if (!GEMINI_API_KEY) throw new Error("AI proxy unavailable and GEMINI_API_KEY is not set");
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent`;
  const r = await fetchWithRetry(endpoint, { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY }, signal: AbortSignal.timeout(AI_TIMEOUT_MS), body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }) }, 3);
  if (!r.ok) throw new Error(`Gemini API HTTP ${r.status}`);
  const j = await r.json();
  return (j?.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("\n").trim();
}

async function editWithGemini(candidates) {
  const edited = [];
  for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
    const batch = candidates.slice(i, i + BATCH_SIZE);
    const payload = batch.map((p) => ({ url: p.sourceUrl, source: p.source, cleanDraft: scrubAdNoise(p.rawDraft || p.text || p.title).slice(0, 700) }));
    const prompt = [
      "Ты жёсткий новостной фильтр для ленты Brawl Stars.",
      "ПРОПУСКАЙ ТОЛЬКО реальные новости: обновления, балансные правки, анонсы, события, киберспорт, подтверждённые датамайны/сливы контента.",
      "ОТКЛОНЯЙ (isNews=false): мемы, шутки, арты без инфоповода, тир-листы, опросы, вопросы игроков, поздравления, рекламу, донат, ботов, чаты, рефки, призывы подписаться/купить.",
      "Напиши КОРОТКОЕ описание на русском (1–2 предложения, до 160 символов): только суть факта, без эмодзи, хэштегов, ссылок, @упоминаний и слов 'пост/канал/источник'.",
      "Для TG: verdict=TRUE только при официальном подтверждении, иначе RUMOR.",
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
        if (/\bhay\s*day\b/i.test(`${v.title || ""} ${v.text || ""} ${orig.title || ""}`) && !/brawl|бравл/i.test(`${v.title || ""} ${v.text || ""} ${orig.title || ""}`)) continue;

        const cleanTitle = scrubAdNoise(String(v.title || "")).replace(/[#@]\S+/g, "").replace(/\s+/g, " ").trim().slice(0, 110);
        const cleanText = scrubAdNoise(String(v.text || "")).replace(/[#@]\S+/g, "").replace(/\s+/g, " ").trim().slice(0, 180);
        if (cleanTitle.length < 8 || cleanText.length < 15) continue;

        const tag = VALID_TAGS.has(v.tag) ? v.tag : orig.tag;
        let verdict = VALID_VERDICTS.has(v.verdict) ? v.verdict : orig.verdict;
        if (orig.trustTier === "community" && verdict === "TRUE") verdict = "RUMOR";

        edited.push(guardVerdictConsistency({
          ...orig,
          tag,
          verdict,
          verdictReason: String(v.verdictReason || "Слив/новость сообщества (TG): требует проверки").trim().slice(0, 140),
          title: cleanTitle,
          text: cleanText,
        }));
      }
    } catch (e) { console.warn("[WARN] batch:", e.message); }
  }
  return edited;
}

function titleTokens(title = "") {
  const stop = new Set(["brawl", "stars", "plus", "pass", "для", "всех", "изза", "после", "новый", "новая"]);
  return new Set(String(title || "").toLowerCase().replace(/[^a-zа-яё0-9]+/gi, " ").trim().split(/\s+/).filter((w) => w.length > 3 && !stop.has(w)));
}
function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter || 1);
}

function enforceTrustAndDedup(items, maxItems = 50) {
  const rank = (i) => (i.trustTier === "official" ? 2 : 1);
  const norm = items.map((item) => {
    const c = { ...item }; delete c.rawDraft;
    if (!c.trustTier) {
      if (/^(supercell|youtube):/i.test(c.source || "")) c.trustTier = "official";
      else if (/^tg:/i.test(c.source || "")) c.trustTier = "community";
      else c.trustTier = "community";
    }
    if (!c.id) {
      const basis = c.sourceUrl || c.title || String(Date.now());
      c.id = "echo-" + Buffer.from(basis).toString("base64url").slice(0, 14);
    }
    if (c.trustTier !== "official" && c.verdict === "TRUE" && !/(официальн|анонс|релиз|старт|выш[её]л)/i.test(`${c.title || ""} ${c.text || ""}`)) {
      c.verdict = "RUMOR";
    }
    if (c.trustTier !== "official" && c.verdict === "RUMOR" && /(подтвержден|официальн|запущен)/i.test(c.verdictReason || "")) {
      c.verdictReason = "Источник сообщества (TG): требует официального подтверждения";
    }
    return c;
  }).sort((a, b) => rank(b) - rank(a) || Date.parse(b.publishedAt || 0) - Date.parse(a.publishedAt || 0));

  const kept = [];
  for (const cand of norm) {
    const t = Date.parse(cand.publishedAt || 0) || 0;
    const idx = kept.findIndex((e) => e.sourceUrl === cand.sourceUrl || (Math.abs((Date.parse(e.publishedAt || 0) || 0) - t) / 36e5 <= 72 && jaccard(titleTokens(e.title), titleTokens(cand.title)) >= (e.source === cand.source ? 0.5 : 0.65)));
    if (idx === -1) kept.push(cand);
    else if (cand.source && cand.source !== kept[idx].source) kept[idx].relatedSources = [...new Set([...(kept[idx].relatedSources || []), cand.source])];
  }
  return kept.sort((a, b) => Date.parse(b.publishedAt || 0) - Date.parse(a.publishedAt || 0)).slice(0, maxItems);
}

function writeArchiveSafe(outFile, prevItems, nextItems) {
  if (!Array.isArray(nextItems) || !nextItems.length) return false;
  if (prevItems.length >= 20 && nextItems.length < Math.floor(prevItems.length * 0.5)) return false;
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
  if (fs.existsSync(OUT_FILE)) {
    try { const d = JSON.parse(fs.readFileSync(OUT_FILE, "utf8")); if (Array.isArray(d.items)) prevItems = d.items; } catch {}
  }
  const prevByUrl = new Map(prevItems.filter((i) => i && i.sourceUrl).map((i) => [i.sourceUrl, i]));
  const fetched = [];
  for (const yt of YT_SOURCES) { try { fetched.push(...(await fetchYouTube(yt))); } catch (e) { console.warn("[WARN]", yt.source, e.message); } }
  for (const fn of [fetchSupercell, fetchPatchNotes]) { try { fetched.push(...(await fn())); } catch (e) { console.warn("[WARN] sc:", e.message); } }
  for (const tg of TG_SOURCES) { try { fetched.push(...(await fetchTelegram(tg))); } catch (e) { console.warn("[WARN]", tg.source, e.message); } }

  const newCandidates = fetched.filter((i) => !prevByUrl.has(i.sourceUrl) && !isJunkBeforeAi(i.rawDraft || i.text || i.title));
  const editedNew = newCandidates.length ? await editWithGemini(newCandidates) : [];
  const merged = new Map(prevItems.filter((i) => i && i.sourceUrl).map((i) => [i.sourceUrl, i]));
  for (const i of editedNew) if (i && i.sourceUrl) merged.set(i.sourceUrl, i);

  const finalItems = enforceTrustAndDedup([...merged.values()], MAX_ITEMS);
  const ok = writeArchiveSafe(OUT_FILE, prevItems, finalItems);
  console.log(`[OK] saved=${ok} fetched=${fetched.length} new=${newCandidates.length} total=${finalItems.length}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
