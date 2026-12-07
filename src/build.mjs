// Lamha build: fetch feeds -> filter -> cluster -> render static bilingual site into dist/.
// Usage: node src/build.mjs            (live fetch)
//        node src/build.mjs --offline  (build from fixtures/sample-items.json, no network)
//        node src/build.mjs --check    (report which feeds work, no build)
//        node src/build.mjs --render   (no fetching: render dist/ from data/items.json, used by Cloudflare Pages)
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fetchSource, pool } from "./feeds.mjs";
import { isSudan, teamsOf, cluster, makeRank } from "./classify.mjs";
import { aiEnabled, translate, dailyBrief } from "./ai.mjs";
import * as R from "./render.mjs";
import { PAGES, pagePath } from "./i18n.mjs";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const P = (...p) => path.join(ROOT, ...p);
const readJson = async (f, d) => { try { return JSON.parse(await fs.readFile(P(f), "utf8")); } catch { return d; } };
const writeJson = (f, v) => fs.writeFile(P(f), JSON.stringify(v, null, 1));
const args = new Set(process.argv.slice(2));
const OFFLINE = args.has("--offline"), CHECK = args.has("--check"), RENDER = args.has("--render");

const cfg = await readJson("config/site.json");
const { sources } = await readJson("config/sources.json");
const SRC = Object.fromEntries(sources.map(s => [s.id, s]));
const hasArabic = s => /[؀-ۿ]/.test(s);
const idOf = url => crypto.createHash("sha1").update(url).digest("hex").slice(0, 12);

const JUNK = /^latest (speeches|news)\s*:|\bformer chairperson\b|\barchives?\b|page \d+ of \d+|public schedule|^[0-9a-f]{8,}\b|^(home|search|contact)$|live score|result & stats|tickets:|\bsquad\b|shirt numbers|top scorers|المباريات والنتائج والبطولات/i;
const cleanTitle = t => t.replace(/^#?(daily[_ ]brief|news|breaking|update|exclusive|watch|video)\s*[:|-]\s*/i, "").replace(/#(?=[\p{L}\p{N}])/gu, "").replace(/^(.{30,}?)\s*\|\s*[^|]{2,30}$/u, (m, head) => head.split(/\s+/).length > 4 ? head : m).replace(/\s{2,}/g, " ").trim();
const NOT_NEWS = /\/(job|jobs|training|vacanc(y|ies))\//i;
const JOB_AD = /\b(manager|officer|advis[oe]r|coordinator|consultant|specialist|assistant|internship|vacancy|team lead|focal point|associate)\b(\s*[-–(,]|\s*$)/i;
const NOT_EN = /\b(le|la|les|des|du|et|contre|ya|na|mu|kwa|ikipe|umukino|yatsinze|amakipe|abakinnyi|muri|kuri)\b/gi;
function keep(src, it) {
  it.title = cleanTitle(it.title);
  const text = `${it.title} ${it.summary || ""}`;
  if (JUNK.test(it.title) || it.title.length < 12 || NOT_NEWS.test(it.url)) return false;
  if (src.id === "reliefweb" && JOB_AD.test(it.title)) return false;
  if (src.filter === "sudan" && !isSudan(text)) return false;
  if (src.filter === "teams" && !teamsOf(it.title, { africa: src.africa }).length) return false;
  // English pages only: drop French and Kinyarwanda headlines from Rwandan and CAF sources.
  if (src.cat === "sport" && !hasArabic(it.title) && (it.title.match(NOT_EN) || []).length >= 2) return false;
  return true;
}

/* ---------- 1. collect ---------- */
let fresh = [];
let lastUpdate = Date.now();
if (OFFLINE) {
  lastUpdate = Date.parse("2026-11-09T21:08:00Z");
  fresh = (await readJson("fixtures/sample-items.json", [])).map(i => ({ ...i, ts: Date.parse(i.date) }));
} else if (RENDER) {
  lastUpdate = (await readJson("data/meta.json", {})).lastUpdate || Date.now();
} else {
  const results = await pool(sources, 8, async s => ({ s, r: await fetchSource(s, i => keep(s, i)) }));
  if (CHECK) {
    for (const { s, r } of results) {
      const kept = r.items.length;
      console.log(`${r.used ? "OK " : "-- "} ${s.id.padEnd(12)} ${String(r.items.length).padStart(3)} items, ${String(kept).padStart(3)} kept  ${r.used ? r.url : (r.errors || []).join(" | ")}`);
    }
    process.exit(0);
  }
  for (const { s, r } of results) {
    const items = r.items.map(i => {
      const ts = Date.parse(i.date); return { ...i, ts: Number.isFinite(ts) ? Math.min(ts, lastUpdate) : lastUpdate };
    }).sort((a, b) => b.ts - a.ts).slice(0, cfg.maxItemsPerSource);
    for (const i of items) fresh.push({ src: s.id, title: i.title, url: i.url, ts: i.ts, summary: i.summary, ...(i.rep ? { rep: i.rep } : {}) });
    if (!r.used) console.warn(`[warn] ${s.id}: ${(r.errors || []).join(" | ")}`);
  }
}

/* ---------- 2. normalise + merge history ---------- */
const history = OFFLINE ? [] : await readJson("data/items.json", []);
const byId = new Map(history.map(i => [i.id, i]));
for (const f of fresh) {
  const s = SRC[f.src]; if (!s) continue;
  // Language comes from the headline itself, so a bilingual source lands on the right page.
  const lang = hasArabic(f.title) ? "ar" : "en";
  const id = idOf(f.url);
  const prev = byId.get(id);
  byId.set(id, { id, src: f.src, cat: s.cat, lang, title: f.title, url: f.url, ts: prev?.ts ?? f.ts, tr: prev?.tr || f.tr, summary: f.summary, ...(f.rep || prev?.rep ? { rep: f.rep || prev.rep } : {}) });
}
const minTs = lastUpdate - cfg.keepDays * 864e5;
// Re-check stored items against the current rules, so rule changes also clean older headlines.
let all = [...byId.values()].filter(i => (i.ts >= minTs || OFFLINE) && SRC[i.src] && (OFFLINE || keep(SRC[i.src], i)));

/* ---------- 2b. publisher links instead of Google News redirects ---------- */
const gmap = await readJson("data/gnews-map.json", {});
if (!OFFLINE && !RENDER) {
  const { resolveGnews } = await import("./gdecode.mjs");
  const r = await resolveGnews(all.map(i => i.url).filter(u => u.includes("news.google.com")), gmap, { limit: 400 });
  console.log(`[gnews] resolved ${r.ok}, failed ${r.fail}`);
  const live = new Set(all.map(i => i.url));
  for (const k of Object.keys(gmap)) if (!live.has(k)) delete gmap[k];
  await writeJson("data/gnews-map.json", gmap);
}
for (const i of all) if (gmap[i.url]) { i.gurl = i.url; i.url = gmap[i.url]; }

/* ---------- 3. optional AI translations ---------- */
const useAI = aiEnabled(cfg) && !OFFLINE && !RENDER;
const trCache = await readJson("data/translations.json", {});
for (const i of all) if (!i.tr && trCache[i.id]) i.tr = trCache[i.id];
if (useAI && cfg.ai.translateOfficialAndSports) {
  const need = all.filter(i => (i.cat === "off" || i.cat === "sport") && !i.tr).map(i => ({ id: i.id, lang: i.lang, title: i.title }));
  try { const got = await translate(cfg, need); for (const i of all) if (got[i.id]) { i.tr = got[i.id]; trCache[i.id] = got[i.id]; } }
  catch (e) { console.warn("[warn] translation skipped:", e.message); }
}

/* ---------- 4. shape sections ---------- */
const showMin = lastUpdate - cfg.showHours * 3600e3;
const clusters = {};
for (const i of all) i.lang = hasArabic(i.title) ? "ar" : "en";
// Sudanese outlets lead a story when they covered it; then international, regional, UN, and state media last.
const rank = makeRank(id => SRC[id]?.type);
for (const L of ["en", "ar"]) clusters[L] = cluster(all.filter(i => (i.cat === "en" || i.cat === "ar") && i.lang === L && (i.ts >= showMin || OFFLINE)), 0.5, { rank });

const pinned = await readJson("data/official-pinned.json", []);
// Statements picked up from news reports: one statement is often reported by several outlets; keep the earliest of each group.
const offFeed = cluster(all.filter(i => i.cat === "off"), 0.5).flatMap(c => c.members); // members keep one item per issuer
const seenUrl = new Set(offFeed.map(i => i.url));
const official = [...offFeed, ...pinned.filter(p => !seenUrl.has(p.url)).map(p => ({ ...p, id: idOf(p.url), title: p.tr[p.lang], ts: Date.parse(p.date) }))]
  .sort((a, b) => b.ts - a.ts).slice(0, 40);

const sportItems = all.filter(i => i.cat === "sport" && (i.ts >= lastUpdate - 7 * 864e5 || OFFLINE));
const sports = {};
for (const L of ["en", "ar"]) sports[L] = cluster(sportItems.filter(i => i.lang === L), 0.5).map(c => {
  const teams = [...new Set(c.members.flatMap(m => teamsOf(m.title, { africa: SRC[m.src]?.africa })))];
  return { ...c, teams };
});

/* ---------- 5. optional daily brief ---------- */
let brief = await readJson("data/brief.json", null);
if (useAI && cfg.ai.dailyBrief) {
  const pack = L => clusters[L].map((c, i) => ({ i, sources: c.sources, titles: c.members.slice(0, 4).map(m => m.title) })).sort((a, b) => b.sources - a.sources).slice(0, 12);
  try { brief = { ts: lastUpdate, ...(await dailyBrief(cfg, pack("en"), pack("ar"))) }; await writeJson("data/brief.json", brief); }
  catch (e) { console.warn("[warn] brief skipped:", e.message); }
}
if (OFFLINE) {
  brief = await readJson("fixtures/sample-brief.json", null);
  for (const L of ["en", "ar"]) for (const b of brief?.[L] || []) if (b.key) b.i = clusters[L].findIndex(c => c.members.some(m => m.title.includes(b.key)));
}
// Brief items point at a headline URL; resolve to the story that currently contains it.
for (const L of ["en", "ar"]) for (const b of brief?.[L] || []) if (b.url) b.i = clusters[L].findIndex(c => c.members.some(m => m.url === b.url));
const briefTs = brief ? (typeof brief.ts === "string" ? Date.parse(brief.ts) : brief.ts) : 0;
if (brief) brief.ts = Number.isFinite(briefTs) && briefTs > 0 ? briefTs : lastUpdate;
// Daily brief archive: keep the last brief of each day as its own permanent page (data/briefs/YYYY-MM-DD.json).
const archive = {};
if (!OFFLINE) {
  await fs.mkdir(P("data/briefs"), { recursive: true });
  for (const f of await fs.readdir(P("data/briefs"))) if (/^\d{4}-\d{2}-\d{2}\.json$/.test(f)) archive[f.slice(0, 10)] = await readJson(`data/briefs/${f}`, null);
  if (brief?.en && brief?.ar) {
    const day = new Date(brief.ts).toISOString().slice(0, 10);
    const keep = { ts: new Date(brief.ts).toISOString(), en: brief.en.map(({ text, url }) => ({ text, url })), ar: brief.ar.map(({ text, url }) => ({ text, url })) };
    if (!archive[day] || Date.parse(archive[day].ts) <= brief.ts) { archive[day] = keep; await writeJson(`data/briefs/${day}.json`, keep); }
  }
}
const briefDays = Object.keys(archive).filter(d => archive[d]).sort().reverse();
// Safety net: if the written brief is missing or older than 14 hours (a scheduled run failed),
// show the most-covered stories right now, with headlines exactly as the outlets published them.
if (!OFFLINE && (!brief || lastUpdate - brief.ts > 14 * 3600e3)) {
  const pick = L => {
    const recent = clusters[L].map((c, i) => ({ c, i })).filter(({ c }) => lastUpdate - c.ts < 24 * 3600e3)
      .sort((a, b) => b.c.sources - a.c.sources || b.c.members.length - a.c.members.length || b.c.ts - a.c.ts);
    const out = [], topics = new Set();
    for (const r of recent) { if (out.length < 4 && !topics.has(r.c.topic)) { out.push(r); topics.add(r.c.topic); } }
    for (const r of recent) { if (out.length < 4 && !out.includes(r)) out.push(r); }
    return out.map(({ c, i }) => ({ text: c.lead.title, url: c.lead.url, i }));
  };
  const auto = { ts: lastUpdate, auto: true, en: pick("en"), ar: pick("ar") };
  if (auto.en.length || auto.ar.length) { console.log("[brief] written brief is stale; showing top headlines instead"); brief = auto; }
}

/* ---------- 6. counts ---------- */
// Per-language counts: each language edition counts only its own headlines.
const counts = {}; const srcCount = { en: {}, ar: {} };
const bump = (L, k) => { srcCount[L][k] = (srcCount[L][k] || 0) + 1; };
for (const L of ["en", "ar"]) {
  const ms = clusters[L].flatMap(c => c.members);
  counts[L] = { heads: ms.length, srcs: new Set(ms.map(m => m.src)).size };
  for (const m of ms) bump(L, m.src);
  for (const c of sports[L]) for (const m of c.members) bump(L, m.src);
}
for (const o of official) for (const L of ["en", "ar"]) if (o.lang === L || o.tr?.[L]) { bump(L, o.src); for (const w of o.with || []) bump(L, w); }

/* ---------- 7. render ---------- */
const hotels = await readJson("data/hotels.json", []);
const scholarships = await readJson("data/scholarships.json", { items: [] });
const DIST = P("dist");
await fs.rm(DIST, { recursive: true, force: true });
await fs.mkdir(DIST, { recursive: true });
await fs.cp(P("static"), path.join(DIST, "static"), { recursive: true });
// Asset version: changes with each update and whenever the script or styles change.
const assetHash = (await import("node:crypto")).createHash("sha1").update(await fs.readFile(P("static/app.js"))).update(await fs.readFile(P("static/style.css"))).digest("hex").slice(0, 8);
const version = `${lastUpdate.toString(36)}-${assetHash}`;
const srcLast = {}; for (const i of all) if (!srcLast[i.src] || i.ts > srcLast[i.src]) srcLast[i.src] = i.ts;
const renderers = { news: R.newsPage, official: R.officialPage, sports: R.sportsPage, hotels: R.hotelsPage, sources: R.sourcesPage, about: R.aboutPage };
for (const lang of ["ar", "en"]) {
  const ctx = { scholarships, hotelsChecked: "2026-12-01", cfg, lang, src: SRC, sourceList: sources, clusters, official, sports, hotels, brief, archive, briefDays, lastUpdate, counts, srcCount, srcLast, version };
  for (const page of PAGES) {
    const dir = path.join(DIST, pagePath(lang, page));
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "index.html"), renderers[page](ctx));
  }
  // Hotel pages, city guides and club pages.
  const sub = async (p, html) => { const d = path.join(DIST, p); await fs.mkdir(d, { recursive: true }); await fs.writeFile(path.join(d, "index.html"), html); };
  for (const h of hotels) await sub(R.hotelPath(lang, h), R.hotelPage(ctx, h));
  for (const c of ["port", "airport", "khartoum"]) await sub(R.guidePath(lang, c), R.guidePage(ctx, c));
  await sub(R.editorialPath(lang), R.editorialPage(ctx));
  await sub(R.scholarshipsPath(lang), R.scholarshipsPage(ctx));
  for (const k of R.REGION_KEYS) await sub(R.regionPath(lang, k), R.regionPage(ctx, k));
  for (const k of R.CLUB_KEYS) await sub(R.clubPath(lang, k), R.clubPage(ctx, k));
  if (briefDays.length) { await sub(R.briefPath(lang), R.briefIndexPage(ctx)); for (const d of briefDays) await sub(R.briefPath(lang, d), R.briefDayPage(ctx, d)); }
  await fs.writeFile(path.join(DIST, lang, "feed.xml"), R.rss(ctx));
}
const extraUrls = [
  ...["port", "airport", "khartoum"].map(c => ({ ar: R.guidePath("ar", c), en: R.guidePath("en", c) })),
  ...hotels.map(h => ({ ar: R.hotelPath("ar", h), en: R.hotelPath("en", h) })),
  { ar: R.editorialPath("ar"), en: R.editorialPath("en"), freq: "monthly" },
  { ar: R.scholarshipsPath("ar"), en: R.scholarshipsPath("en"), freq: "weekly" },
  ...R.REGION_KEYS.map(k => ({ ar: R.regionPath("ar", k), en: R.regionPath("en", k), freq: "daily" })),
  ...R.CLUB_KEYS.map(k => ({ ar: R.clubPath("ar", k), en: R.clubPath("en", k), freq: "daily" })),
  ...(briefDays.length ? [{ ar: R.briefPath("ar"), en: R.briefPath("en"), freq: "daily" }] : []),
  ...briefDays.map(d => ({ ar: R.briefPath("ar", d), en: R.briefPath("en", d), freq: "never" }))];
await fs.writeFile(path.join(DIST, "index.html"), R.rootPage(cfg));
await fs.writeFile(path.join(DIST, "404.html"), R.notFound());
await fs.writeFile(path.join(DIST, "sitemap.xml"), R.sitemap(cfg, lastUpdate, extraUrls));
await fs.writeFile(path.join(DIST, "robots.txt"), R.robots(cfg));
// llms.txt: a plain summary of the site for AI answer engines.
{
  const U = cfg.siteUrl, li = (t, p, d) => `- [${t}](${U}${p})${d ? `: ${d}` : ""}`;
  const txt = [
    "# Lamha – لمحة", "",
    "> Lamha is a neutral, bilingual (Arabic and English) Sudan news aggregator. It collects headlines about Sudan from Sudanese, regional and international outlets, UN agencies and official bodies, groups coverage of the same event, and links every headline to its original publisher. Each language edition is a separate page.", "",
    "Lamha does not write news reports. Headlines are shown as published, with the source named. See the editorial standards for how sources are chosen and how corrections work.", "",
    "## News (English)",
    li("Sudan news today", "/en/", "latest headlines from every source"),
    li("Official statements", "/en/official/", "statements by the Sudanese government, RSF, UN agencies and foreign governments, attributed to the issuer"),
    li("Daily brief archive", "/en/brief/", "short daily summaries of the most-covered stories"),
    ...R.REGION_KEYS.map(k => li(`${R.REGIONS[k].en.name} news`, R.regionPath("en", k))),
    li("Sudanese football", "/en/sports/", "Al-Hilal, Al-Merrikh and the national team"), "",
    "## الأخبار (العربية)",
    li("أخبار السودان اليوم", "/ar/", "أحدث العناوين من كل المصادر"),
    li("بيانات رسمية", "/ar/official/"),
    li("أرشيف الموجز اليومي", "/ar/brief/"),
    ...R.REGION_KEYS.map(k => li(`أخبار ${R.REGIONS[k].ar.name}`, R.regionPath("ar", k))),
    li("الرياضة السودانية", "/ar/sports/"), "",
    "## Guides",
    li("Scholarships for Sudanese students", "/en/scholarships/", "verified scholarships open to Sudanese applicants, with dates and official links"),
    li("منح دراسية للسودانيين", "/ar/scholarships/"),
    li("Hotels in Port Sudan and Khartoum", "/en/hotels/"),
    li("الفنادق في بورتسودان والخرطوم", "/ar/hotels/"), "",
    "## About",
    li("Sources", "/en/sources/", "every outlet Lamha follows, with the date of its latest story"),
    li("Editorial standards & corrections", "/en/about/editorial/"),
    li("About Lamha", "/en/about/"), ""
  ].join("\n");
  await fs.writeFile(path.join(DIST, "llms.txt"), txt);
}
// IndexNow key file (lets Bing and other engines accept our update pings).
if (cfg.indexNowKey) await fs.writeFile(path.join(DIST, `${cfg.indexNowKey}.txt`), cfg.indexNowKey);
// The hotels page used to be at /stays/. Keep a permanent redirect so old links and
// Google land on /hotels/ instead of a 404 (a 404 there triggers Search Console emails).
await fs.writeFile(path.join(DIST, "_redirects"), ["en", "ar"].flatMap(l => [`/${l}/stays/ /${l}/hotels/ 301`, `/${l}/stays /${l}/hotels/ 301`]).join("\n") + "\n");
await fs.writeFile(path.join(DIST, "_headers"), "/static/*\n  Cache-Control: public, max-age=86400\n/*\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: strict-origin-when-cross-origin\n");

/* ---------- 8. persist ---------- */
if (!OFFLINE && !RENDER) {
  await writeJson("data/meta.json", { lastUpdate });
  await writeJson("data/items.json", all);
  await writeJson("data/translations.json", trCache);
}
console.log(`Built ${new Date(lastUpdate).toISOString()} · EN ${counts.en.heads} headlines / ${clusters.en.length} stories · AR ${counts.ar.heads} / ${clusters.ar.length} · official ${official.length} · sports EN ${sports.en.length} / AR ${sports.ar.length}`);
