"use strict";

const http = require("http");
const https = require("https");
const fs = require("fs");
const os = require("os");
const path = require("path");
let liveFallback = null;
try { liveFallback = require("./live-fallback"); } catch (_) {}
let magis = null;
try { magis = require("./magis"); } catch (_) {}

const ESPN_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Accept": "application/json",
  "Origin": "https://www.espn.com",
  "Referer": "https://www.espn.com/"
};

const SPORT_CATALOG = [
  { id: "soccer", label: "Fútbol", icon: "⚽", path: "soccer/all" },
  { id: "nba", label: "NBA", icon: "🏀", path: "basketball/nba" },
  { id: "nfl", label: "NFL", icon: "🏈", path: "football/nfl" },
  { id: "mlb", label: "MLB", icon: "⚾", path: "baseball/mlb" },
  { id: "nhl", label: "NHL", icon: "🏒", path: "hockey/nhl" },
  { id: "tennis", label: "Tenis", icon: "🎾", path: "tennis/atp" },
  { id: "ufc", label: "UFC", icon: "🥊", path: "mma/ufc" },
  { id: "f1", label: "F1", icon: "🏎️", path: "racing/f1" }
];

const MAGIS_SPORTS_CATS = [
  { id: "76206", group: "Deportes", core: true },
  { id: "76200", group: "Eventos PPV" },
  { id: "76184", group: "NBA Pass" },
  { id: "76186", group: "NFL Pass" },
  { id: "76195", group: "MLB Pass" },
  { id: "76197", group: "México Deportes", filterSports: true },
  { id: "76207", group: "Chile Deportes", filterSports: true }
];

const DEAD_HOST_RE = /(?:108\.175\.13\.7|status-video\/expired|joy\.nx-pc\.edge-apps\.net|yaskar661\.workers\.dev|92\.118\.39\.47|aynaott\.com)/i;

const SPORTS_CACHE_TTL_MS = 90 * 1000;
const SPORTS_SUMMARY_TTL_MS = 45 * 1000;
const SPORTS_DISK_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const SPORTS_USERDATA_DIR = process.env.XUPER_USERDATA_DIR || os.tmpdir();
const SPORTS_CACHE_FILE = path.join(SPORTS_USERDATA_DIR, "sports-cache.json");
const _eventsCache = new Map();
const _eventsPromises = new Map();
const _summaryCache = new Map();
let _sportsDiskSaveTimer = null;
let _backupChannelsCache = null;
let _verifiedDirectCache = null;
let _verifiedDirectAt = 0;
let _verifyPromise = null;
let _channelsPromise = null;
let _mergedChannelsCache = null;
let _mergedChannelsAt = 0;
let _lastMagisChannels = [];
const DIRECT_VERIFY_TTL_MS = 15 * 60 * 1000;

const MAJOR_SPORTS_RE = /espn|fox\s*sports|fox\s*deportes|tyc|tnt\s*sports|dsports|directv|deportv|tudn|win\s*sports|dazn|gol\s*tv|goltv|bein|claro\s*sports|movistar\s*deport|sky\s*sports|nba|nfl|mlb|nhl|ufc|tennis|eurosport|deport/i;
const LATAM_PRIORITY_RE = /espn\s*(?:premium|deportes|[1-7])|tyc\s*sports|tnt\s*sports|fox\s*(?:sports|deportes)\s*(?:premium|[1-3])?|dsports|directv\s*sports|tudn|win\s*sports|claro\s*sports|deportv|goltv|gol\s*tv|dazn/i;

const BROADCAST_ALIASES = [
  { re: /espn\s*premium/i, terms: ["espn premium", "espn"] },
  { re: /espn\s*extra/i, terms: ["espn extra", "espn"] },
  { re: /espn\s*deportes/i, terms: ["espn deportes", "espn"] },
  { re: /espn\s*\+|espn\s*plus/i, terms: ["espn", "espn 2", "espn 3"] },
  { re: /espn\s*([2-7])/i, fn: m => ["espn " + m[1], "espn" + m[1], "espn"] },
  { re: /espn/i, terms: ["espn"] },
  { re: /fox\s*one/i, terms: ["fox one", "fox sports", "fox"] },
  { re: /fox\s*deportes/i, terms: ["fox deportes", "fox sports", "fox"] },
  { re: /fox\s*sports|fs1|fs2|\bfox\b/i, terms: ["fox sports", "fox deportes", "fox"] },
  { re: /tnt\s*sports|\btnt\b/i, terms: ["tnt sports", "tnt"] },
  { re: /win\s*sports/i, terms: ["win sports+", "win sports"] },
  { re: /tyc\s*sports|\btyc\b/i, terms: ["tyc sports", "tyc"] },
  { re: /dsports|directv/i, terms: ["dsports", "directv sports", "directv"] },
  { re: /liga\s*1\s*max/i, terms: ["liga 1 max", "liga1 max", "liga 1"] },
  { re: /liga\s*1/i, terms: ["liga 1 max", "liga 1"] },
  { re: /disney\+|star\+/i, terms: ["espn premium", "espn", "espn 2"] },
  { re: /apple\s*tv/i, terms: ["apple tv", "mls", "espn"] },
  { re: /tigo\s*sports/i, terms: ["tigo sports", "tigo"] },
  { re: /azteca\s*deportes/i, terms: ["azteca deportes", "azteca"] },
  { re: /caracol/i, terms: ["caracol", "gol caracol"] },
  { re: /\brcn\b/i, terms: ["rcn"] },
  { re: /\bvtv\b/i, terms: ["vtv+", "vtv"] },
  { re: /\bcdf\b/i, terms: ["tnt sports", "cdf"] },
  { re: /tudn|univision|unimas/i, terms: ["tudn", "univision"] },
  { re: /universo/i, terms: ["universo", "telemundo"] },
  { re: /dazn/i, terms: ["dazn 1", "dazn"] },
  { re: /bein/i, terms: ["bein sports", "bein"] },
  { re: /sky\s*sports/i, terms: ["sky sports"] },
  { re: /claro\s*sports/i, terms: ["claro sports"] },
  { re: /movistar/i, terms: ["movistar", "m+"] },
  { re: /eurosport/i, terms: ["eurosport"] },
  { re: /nba\s*(?:tv|league\s*pass|pass)?/i, terms: ["nba fhd", "nba pass", "nba"] },
  { re: /nfl\s*(?:network|net|pass)?/i, terms: ["nfl pass", "nfl network", "nfl"] },
  { re: /mlb\s*(?:network|net|tv|pass)?/i, terms: ["mlb pass", "mlb network", "mlb"] },
  { re: /nhl\s*(?:network|net)/i, terms: ["nhl network", "nhl"] },
  { re: /ufc|paramount\+/i, terms: ["ufc", "dazn", "espn"] },
  { re: /tennis\s*channel/i, terms: ["tennis channel", "tennis"] },
  { re: /gol\s*tv|goltv|\bgol\b/i, terms: ["goltv", "gol tv", "gol"] },
  { re: /usa\s*net/i, terms: ["usa network", "usa"] },
  { re: /cbs/i, terms: ["cbs sports", "cbs"] },
  { re: /nbc/i, terms: ["nbc sports", "nbc"] },
  { re: /abc/i, terms: ["abc"] }
];

function sanitizeDateKey(raw) {
  const s = String(raw || "").trim();
  return /^\d{8}$/.test(s) ? s : "";
}

function loadSportsDiskCache() {
  try {
    if (!fs.existsSync(SPORTS_CACHE_FILE)) return false;
    const raw = JSON.parse(fs.readFileSync(SPORTS_CACHE_FILE, "utf8"));
    if (!raw || (Date.now() - (Number(raw.savedAt) || 0)) > SPORTS_DISK_MAX_AGE_MS) return false;
    if (raw.events && typeof raw.events === "object") {
      for (const k of Object.keys(raw.events)) {
        const entry = raw.events[k];
        if (entry && Array.isArray(entry.events) && !_eventsCache.has(k)) {
          _eventsCache.set(k, { at: Number(entry.at) || 0, events: entry.events });
        }
      }
    }
    if (Array.isArray(raw.channels) && raw.channels.length && !_mergedChannelsCache) {
      _mergedChannelsCache = raw.channels;
      _mergedChannelsAt = Number(raw.channelsAt) || 0;
    }
    return true;
  } catch (_) {
    return false;
  }
}

function scheduleSportsDiskSave() {
  if (_sportsDiskSaveTimer) return;
  _sportsDiskSaveTimer = setTimeout(() => {
    _sportsDiskSaveTimer = null;
    try {
      const eventsObj = {};
      for (const [k, v] of _eventsCache.entries()) {
        if (v && Array.isArray(v.events)) {
          eventsObj[k] = { at: v.at || 0, events: v.events.slice(0, 180) };
        }
      }
      const payload = {
        savedAt: Date.now(),
        events: eventsObj,
        channels: Array.isArray(_mergedChannelsCache) ? _mergedChannelsCache.slice(0, 260) : [],
        channelsAt: _mergedChannelsAt || 0
      };
      const tmp = SPORTS_CACHE_FILE + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(payload), "utf8");
      fs.renameSync(tmp, SPORTS_CACHE_FILE);
    } catch (_) {}
  }, 1200);
  if (_sportsDiskSaveTimer.unref) _sportsDiskSaveTimer.unref();
}

function fetchJson(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: ESPN_HEADERS, timeout: timeoutMs || 7000 }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return fetchJson(res.headers.location, timeoutMs).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error("ESPN HTTP " + res.statusCode));
      }
      let data = "";
      res.setEncoding("utf8");
      res.on("data", c => { data += c; });
      res.on("end", () => {
        try {
          resolve(JSON.parse(data));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy(new Error("ESPN timeout"));
    });
  });
}

function mapState(rawState) {
  const s = String(rawState || "").toLowerCase();
  if (s === "in") return "live";
  if (s === "post") return "finished";
  return "upcoming";
}

function extractBroadcasts(comp) {
  const out = [];
  const seen = new Set();
  const push = name => {
    const v = String(name || "").trim();
    if (!v) return;
    const k = v.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    out.push(v);
  };
  if (Array.isArray(comp && comp.broadcasts)) {
    for (const b of comp.broadcasts) {
      if (Array.isArray(b && b.names)) b.names.forEach(push);
    }
  }
  if (Array.isArray(comp && comp.geoBroadcasts)) {
    for (const b of comp.geoBroadcasts) {
      if (b && b.media && b.media.shortName) push(b.media.shortName);
    }
  }
  return out.slice(0, 6);
}

function extractCompetitor(c) {
  if (!c) return { name: "TBD", logo: "", score: "", homeAway: "" };
  const team = c.team || null;
  const athlete = c.athlete || null;
  const name = team
    ? (team.shortDisplayName || team.displayName || team.name || "TBD")
    : athlete
      ? (athlete.shortName || athlete.displayName || athlete.fullName || "TBD")
      : (c.displayName || "TBD");
  const logo = team
    ? (team.logo || (Array.isArray(team.logos) && team.logos[0] && team.logos[0].href) || "")
    : athlete
      ? ((athlete.flag && athlete.flag.href) || (athlete.headshot && athlete.headshot.href) || "")
      : "";
  const score = c.score != null && c.score !== "" ? String(c.score) : "";
  return {
    name: String(name),
    logo: String(logo || ""),
    score,
    homeAway: String(c.homeAway || "")
  };
}

function buildNormalizedEvent(sportMeta, ev, comp, leagueFallback) {
  const statusObj = (comp && comp.status) || (ev && ev.status) || {};
  const statusType = statusObj.type || {};
  const state = mapState(statusType.state);
  const statusText = String(statusType.shortDetail || statusType.detail || statusType.description || "").trim()
    || (state === "live" ? "En vivo" : state === "finished" ? "Final" : "Próximo");

  const comps = Array.isArray(comp && comp.competitors) ? comp.competitors : [];
  let homeRaw = comps.find(c => c && c.homeAway === "home");
  let awayRaw = comps.find(c => c && c.homeAway === "away");
  if (!homeRaw && !awayRaw) {
    awayRaw = comps[0] || null;
    homeRaw = comps[1] || null;
  } else {
    if (!awayRaw) awayRaw = comps.find(c => c !== homeRaw) || null;
    if (!homeRaw) homeRaw = comps.find(c => c !== awayRaw) || null;
  }

  const league = String(
    (ev && ev.league && (ev.league.name || ev.league.abbreviation)) ||
    (comp && comp.league && (comp.league.name || comp.league.abbreviation)) ||
    leagueFallback ||
    sportMeta.label
  ).trim();

  const home = homeRaw ? extractCompetitor(homeRaw) : null;
  const away = awayRaw ? extractCompetitor(awayRaw) : null;

  return {
    id: String((comp && comp.id) || (ev && ev.id) || Math.random().toString(36).slice(2)),
    sport: sportMeta.id,
    sportLabel: sportMeta.label,
    sportIcon: sportMeta.icon,
    league,
    name: String((ev && ev.name) || (comp && comp.name) || (away && home ? away.name + " vs " + home.name : sportMeta.label)),
    shortName: String((ev && ev.shortName) || (away && home ? away.name + " vs " + home.name : (ev && ev.name) || sportMeta.label)),
    date: String((comp && comp.date) || (ev && ev.date) || ""),
    state,
    statusText,
    home: home || { name: (ev && ev.shortName) || (ev && ev.name) || sportMeta.label, logo: "", score: "", homeAway: "home" },
    away: away || { name: league, logo: "", score: "", homeAway: "away" },
    broadcasts: extractBroadcasts(comp || {}),
    matchedChannels: []
  };
}

function normalizeEspnPayload(sportMeta, json) {
  const meta = sportMeta || SPORT_CATALOG[0];
  if (!json || !Array.isArray(json.events)) return [];
  const leagueFallback = (Array.isArray(json.leagues) && json.leagues[0] && (json.leagues[0].abbreviation || json.leagues[0].name)) || meta.label;
  const out = [];

  for (const ev of json.events) {
    if (!ev) continue;
    if (Array.isArray(ev.competitions) && ev.competitions.length > 0) {
      out.push(buildNormalizedEvent(meta, ev, ev.competitions[0], leagueFallback));
    } else if (Array.isArray(ev.groupings) && ev.groupings.length > 0) {
      let pushed = 0;
      for (const grp of ev.groupings) {
        if (!grp || !Array.isArray(grp.competitions)) continue;
        for (const comp of grp.competitions) {
          if (!comp) continue;
          const subEv = Object.assign({}, ev, {
            name: (ev.name || meta.label) + (grp.grouping && grp.grouping.displayName ? " · " + grp.grouping.displayName : "")
          });
          out.push(buildNormalizedEvent(meta, subEv, comp, leagueFallback));
          pushed++;
          if (pushed >= 12) break;
        }
        if (pushed >= 12) break;
      }
      if (!pushed) {
        out.push(buildNormalizedEvent(meta, ev, null, leagueFallback));
      }
    } else {
      out.push(buildNormalizedEvent(meta, ev, null, leagueFallback));
    }
  }

  return sortEvents(out);
}

function sortEvents(events) {
  const rank = { live: 0, upcoming: 1, finished: 2 };
  return events.slice().sort((a, b) => {
    const ra = rank[a.state] != null ? rank[a.state] : 1;
    const rb = rank[b.state] != null ? rank[b.state] : 1;
    if (ra !== rb) return ra - rb;
    const ta = Date.parse(a.date || "") || 0;
    const tb = Date.parse(b.date || "") || 0;
    if (a.state === "finished") return tb - ta;
    return ta - tb;
  });
}

function scoreChannel(ch) {
  const name = String(ch && ch.name || "");
  let score = 0;
  if (ch && ch.source === "magis") score += 200;
  else if (ch && ch.source === "argentina") score += 120;
  if (LATAM_PRIORITY_RE.test(name)) score += 60;
  else if (MAJOR_SPORTS_RE.test(name)) score += 25;
  if (/\b(?:es|sp|spa|lat|arg|mx|co|cl|pe|hd|fhd)\b/i.test(name)) score += 12;
  if (/espn/i.test(name)) score += 20;
  if (/fox\s*(?:sports|deportes)|tnt\s*sports|tyc|dsports|tudn|win\s*sports|dazn/i.test(name)) score += 16;
  if (/nba|nfl|mlb|ufc/i.test(name)) score += 10;
  if (ch && ch.logo) score += 4;
  return score;
}

function isPlayableUrl(url) {
  const u = String(url || "").trim();
  if (!u) return false;
  return !DEAD_HOST_RE.test(u);
}

function loadBackupSportsChannels() {
  if (_backupChannelsCache) return _backupChannelsCache;
  const p = path.join(__dirname, "catalog-backup", "fb_iptv_sports.json");
  try {
    const raw = JSON.parse(fs.readFileSync(p, "utf8"));
    const list = Array.isArray(raw && raw.channels) ? raw.channels : [];
    _backupChannelsCache = list
      .filter(ch => ch && isPlayableUrl(ch.streamUrl))
      .map((ch, idx) => ({
        channelCode: String(ch.channelCode || ("sp_fb_" + idx)),
        name: String(ch.name || "Canal Deportivo").trim(),
        channelNumber: String(ch.channelNumber || (idx + 1)),
        logo: String(ch.logo || ""),
        streamUrl: String(ch.streamUrl || "").trim(),
        category: "Deportes",
        source: String(ch.source || "iptv")
      }));
  } catch (_) {
    _backupChannelsCache = [];
  }
  return _backupChannelsCache;
}

function fetchMagisCategory(cat) {
  if (!magis || typeof magis.getLiveChannels !== "function") {
    return Promise.resolve([]);
  }
  return new Promise(resolve => {
    let settled = false;
    const finish = list => {
      if (settled) return;
      settled = true;
      resolve(Array.isArray(list) ? list : []);
    };
    const timer = setTimeout(() => finish([]), 8000);
    if (timer.unref) timer.unref();
    try {
      magis.getLiveChannels(cat.id, 1, 200, (err, list) => {
        clearTimeout(timer);
        if (err || !Array.isArray(list)) return finish([]);
        const mapped = list
          .filter(ch => ch && ch.channelCode && (!cat.filterSports || MAJOR_SPORTS_RE.test(String(ch.name || ""))))
          .map((ch, idx) => ({
            channelCode: String(ch.channelCode).trim(),
            name: String(ch.name || "Canal Deportivo").trim(),
            channelNumber: String(ch.channelNumber || (idx + 1)),
            logo: String(ch.logo || ""),
            streamUrl: "",
            category: cat.group,
            source: "magis"
          }));
        finish(mapped);
      });
    } catch (_) {
      clearTimeout(timer);
      finish([]);
    }
  });
}

let _extraMagisPromise = null;
function loadExtraMagisSportsInBg(coreChs) {
  if (_extraMagisPromise) return _extraMagisPromise;
  const extras = MAGIS_SPORTS_CATS.filter(c => !c.core);
  if (!extras.length) return Promise.resolve(coreChs);
  _extraMagisPromise = Promise.all(extras.map(fetchMagisCategory))
    .then(buckets => {
      const combined = (coreChs || []).slice();
      for (const b of buckets) combined.push(...b);
      if (combined.length >= (_lastMagisChannels.length || 0)) {
        _lastMagisChannels = combined;
      }
      const directBase = (_verifiedDirectCache && _verifiedDirectCache.length)
        ? _verifiedDirectCache
        : ((_mergedChannelsCache || []).filter(c => c && c.source !== "magis"));
      if (combined.length) {
        _mergedChannelsCache = mergeChannelLists(combined, directBase);
        _mergedChannelsAt = Date.now();
        scheduleSportsDiskSave();
      }
      return combined;
    })
    .catch(() => coreChs)
    .finally(() => { _extraMagisPromise = null; });
  return _extraMagisPromise;
}

function loadMagisSportsChannels() {
  if (!magis || typeof magis.getLiveChannels !== "function") {
    return Promise.resolve([]);
  }
  const coreCats = MAGIS_SPORTS_CATS.filter(c => c.core);
  const targetCats = coreCats.length ? coreCats : MAGIS_SPORTS_CATS;
  return Promise.all(targetCats.map(fetchMagisCategory)).then(buckets => {
    const coreOut = [];
    for (const b of buckets) coreOut.push(...b);
    if (coreOut.length && coreCats.length) {
      // Enriquecer en segundo plano con PPV, NBA/NFL/MLB Pass y regionales sin bloquear la carga
      loadExtraMagisSportsInBg(coreOut);
      return coreOut;
    }
    // Si la categoría core no respondió, intentar el resto directamente
    if (!coreOut.length && coreCats.length) {
      const extras = MAGIS_SPORTS_CATS.filter(c => !c.core);
      return Promise.all(extras.map(fetchMagisCategory)).then(rest => {
        const out = [];
        for (const b of rest) out.push(...b);
        return out;
      });
    }
    return coreOut;
  });
}

function loadArgentinaSportsChannels() {
  if (!liveFallback || typeof liveFallback.getAllArgentinaChannels !== "function") {
    return Promise.resolve([]);
  }
  return new Promise(resolve => {
    let settled = false;
    const finish = list => {
      if (settled) return;
      settled = true;
      resolve(Array.isArray(list) ? list : []);
    };
    const timer = setTimeout(() => finish([]), 3500);
    if (timer.unref) timer.unref();
    try {
      liveFallback.getAllArgentinaChannels((err, list) => {
        clearTimeout(timer);
        if (err || !Array.isArray(list)) return finish([]);
        const sportsOnly = list
          .filter(ch => ch && isPlayableUrl(ch.streamUrl) && (
            /deport|sport/i.test(String(ch.category || "")) ||
            MAJOR_SPORTS_RE.test(String(ch.name || ""))
          ))
          .map((ch, idx) => ({
            channelCode: String(ch.channelCode || ("sp_ar_" + idx)),
            name: String(ch.name || "Canal Deportivo").trim(),
            channelNumber: String(ch.channelNumber || ""),
            logo: String(ch.logo || ""),
            streamUrl: String(ch.streamUrl || "").trim(),
            category: "Deportes",
            source: "argentina"
          }));
        finish(sportsOnly);
      });
    } catch (_) {
      clearTimeout(timer);
      finish([]);
    }
  });
}

function probeDirectChannel(rawUrl, timeoutMs, depth) {
  const maxMs = timeoutMs || 2200;
  const curDepth = depth || 0;
  if (curDepth > 3 || !isPlayableUrl(rawUrl)) return Promise.resolve(false);
  return new Promise(resolve => {
    let done = false;
    const finish = ok => {
      if (done) return;
      done = true;
      resolve(!!ok);
    };
    try {
      const u = new URL(rawUrl);
      const lib = u.protocol === "https:" ? https : http;
      const req = lib.get(rawUrl, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
        },
        timeout: maxMs,
        rejectUnauthorized: false
      }, res => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          const next = new URL(res.headers.location, rawUrl).toString();
          res.resume();
          if (DEAD_HOST_RE.test(next)) return finish(false);
          return probeDirectChannel(next, maxMs, curDepth + 1).then(finish);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return finish(false);
        }
        let body = "";
        let bytes = 0;
        let firstByte = null;
        res.on("data", chunk => {
          if (firstByte === null && chunk.length) firstByte = chunk[0];
          bytes += chunk.length;
          if (body.length < 300) body += chunk.toString("utf8");
          if (bytes >= 256 || body.includes("#EXTM3U") || firstByte === 0x47) {
            req.destroy();
          }
        });
        const check = () => finish(body.includes("#EXTM3U") || firstByte === 0x47);
        res.on("end", check);
        res.on("close", check);
      });
      req.on("error", () => finish(false));
      req.on("timeout", () => { req.destroy(); finish(false); });
    } catch (_) {
      finish(false);
    }
  });
}

async function verifyDirectChannels(candidates, forceRefresh) {
  const now = Date.now();
  if (!forceRefresh && _verifiedDirectCache && (now - _verifiedDirectAt) < DIRECT_VERIFY_TTL_MS) {
    return _verifiedDirectCache;
  }
  const unique = [];
  const seen = new Set();
  for (const ch of (candidates || [])) {
    if (!ch || !isPlayableUrl(ch.streamUrl) || seen.has(ch.streamUrl)) continue;
    seen.add(ch.streamUrl);
    unique.push(ch);
  }
  unique.sort((a, b) => scoreChannel(b) - scoreChannel(a) || a.name.localeCompare(b.name));
  // Probe all non-blacklisted Argentina direct channels + top 50 major IPTV sports channels
  const toProbe = unique.filter(c => c.source === "argentina")
    .concat(unique.filter(c => c.source !== "argentina").slice(0, 50));
  const alive = [];
  const concurrency = 15;
  let cursor = 0;
  async function worker() {
    while (cursor < toProbe.length) {
      const idx = cursor++;
      const ch = toProbe[idx];
      if (await probeDirectChannel(ch.streamUrl, 2200, 0)) {
        alive.push(ch);
      }
    }
  }
  const workers = [];
  for (let i = 0; i < Math.min(concurrency, toProbe.length); i++) workers.push(worker());
  await Promise.all(workers);

  _verifiedDirectCache = alive;
  _verifiedDirectAt = now;
  return alive;
}

function mergeChannelLists(magisChs, directChs) {
  const seen = new Set();
  const merged = [];
  for (const ch of (magisChs || []).concat(directChs || [])) {
    if (!ch) continue;
    const key = ch.source === "magis"
      ? ("m:" + String(ch.channelCode || "").trim())
      : ("u:" + String(ch.streamUrl || "").trim());
    if (!key || key === "m:" || key === "u:" || seen.has(key)) continue;
    seen.add(key);
    merged.push(ch);
  }
  merged.sort((a, b) => scoreChannel(b) - scoreChannel(a) || a.name.localeCompare(b.name));
  return merged;
}

function triggerBackgroundVerify(candidates, forceRefresh) {
  if (_verifyPromise) return _verifyPromise;
  const now = Date.now();
  if (!forceRefresh && _verifiedDirectCache && (now - _verifiedDirectAt) < DIRECT_VERIFY_TTL_MS) {
    return Promise.resolve(_verifiedDirectCache);
  }
  _verifyPromise = verifyDirectChannels(candidates, forceRefresh)
    .then(alive => {
      if (alive && alive.length) {
        const magisBase = _lastMagisChannels.length
          ? _lastMagisChannels
          : ((_mergedChannelsCache || []).filter(c => c && c.source === "magis"));
        _mergedChannelsCache = mergeChannelLists(magisBase, alive);
        _mergedChannelsAt = Date.now();
        scheduleSportsDiskSave();
      }
      return alive;
    })
    .catch(() => [])
    .finally(() => { _verifyPromise = null; });
  return _verifyPromise;
}

async function getAllMergedSportsChannels(forceRefresh, skipVerify) {
  const now = Date.now();
  if (!skipVerify && !forceRefresh && _mergedChannelsCache) {
    if ((now - _mergedChannelsAt) >= 5 * 60 * 1000 && !_channelsPromise) {
      // Stale-while-revalidate: devolver caché al instante y refrescar en segundo plano
      getAllMergedSportsChannels(true, false).catch(() => {});
    }
    return _mergedChannelsCache;
  }
  if (!skipVerify && _channelsPromise) return _channelsPromise;

  const runner = (async () => {
    const arPromise = Promise.race([
      loadArgentinaSportsChannels(),
      new Promise(resolve => {
        const t = setTimeout(() => resolve([]), 1500);
        if (t.unref) t.unref();
      })
    ]);
    const [magisChs, arChs] = await Promise.all([
      loadMagisSportsChannels(),
      arPromise
    ]);
    const effectiveMagis = magisChs.length ? magisChs : _lastMagisChannels;
    if (magisChs.length && magisChs.length >= (_lastMagisChannels.length || 0)) {
      _lastMagisChannels = magisChs;
    }
    const backup = loadBackupSportsChannels();
    let directChs;
    if (skipVerify) {
      directChs = arChs.concat(backup);
    } else if (_verifiedDirectCache && _verifiedDirectCache.length && !forceRefresh) {
      directChs = _verifiedDirectCache;
    } else {
      // No bloquear la carga esperando probes IPTV: devolver Magis HD + directos LatAm al instante
      // y verificar los canales IPTV en segundo plano.
      directChs = arChs;
      triggerBackgroundVerify(arChs.concat(backup), forceRefresh);
    }
    const merged = mergeChannelLists(effectiveMagis, directChs);
    if (!skipVerify) {
      _mergedChannelsCache = merged;
      _mergedChannelsAt = magisChs.length > 0 ? Date.now() : (Date.now() - 4 * 60 * 1000);
      if (merged.length) scheduleSportsDiskSave();
    }
    return merged;
  })();

  if (!skipVerify) {
    _channelsPromise = runner.finally(() => { _channelsPromise = null; });
    return _channelsPromise;
  }
  return runner;
}

async function getSportsChannels(opts) {
  const options = opts || {};
  const q = String(options.q || "").trim().toLowerCase();
  const limit = Math.max(1, Math.min(400, parseInt(options.limit, 10) || 180));
  const all = await getAllMergedSportsChannels(!!options.forceRefresh, !!options.skipVerify);
  const filtered = q
    ? all.filter(ch =>
        String(ch.name || "").toLowerCase().includes(q) ||
        String(ch.category || "").toLowerCase().includes(q) ||
        String(ch.source || "").toLowerCase().includes(q)
      )
    : all;
  return {
    channels: filtered.slice(0, limit),
    total: filtered.length,
    updatedAt: _mergedChannelsAt || Date.now()
  };
}

function broadcastSearchTerms(broadcastName) {
  const raw = String(broadcastName || "").trim();
  if (!raw) return [];
  for (const entry of BROADCAST_ALIASES) {
    const m = raw.match(entry.re);
    if (m) return entry.fn ? entry.fn(m) : entry.terms;
  }
  const clean = raw.toLowerCase().replace(/[^a-z0-9\s+]/g, " ").trim();
  return clean.length >= 3 ? [clean] : [];
}

function matchChannelsForEvent(event, channels) {
  if (!event || !Array.isArray(channels) || !channels.length) return [];
  const broadcasts = Array.isArray(event.broadcasts) ? event.broadcasts : [];
  if (!broadcasts.length) return [];

  const matched = [];
  const seen = new Set();
  for (const b of broadcasts) {
    const terms = broadcastSearchTerms(b);
    for (const term of terms) {
      const tLower = term.toLowerCase();
      for (const ch of channels) {
        if (!ch || (!ch.channelCode && !ch.streamUrl)) continue;
        const chKey = ch.channelCode || ch.streamUrl;
        if (seen.has(chKey)) continue;
        const chName = String(ch.name || "").toLowerCase();
        if (chName.includes(tLower)) {
          seen.add(chKey);
          matched.push({
            channelCode: ch.channelCode || "",
            name: ch.name,
            logo: ch.logo || "",
            streamUrl: ch.streamUrl || "",
            category: ch.category || "Deportes",
            source: ch.source || "iptv"
          });
          if (matched.length >= 4) return matched;
        }
      }
    }
  }
  return matched;
}

function refreshSportEventsBg(sportMeta, dateKey) {
  const cleanDate = sanitizeDateKey(dateKey);
  const cacheKey = sportMeta.id + ":" + (cleanDate || "today");
  if (_eventsPromises.has(cacheKey)) return _eventsPromises.get(cacheKey);
  const url = "https://site.web.api.espn.com/apis/site/v2/sports/" + sportMeta.path + "/scoreboard?limit=1000" + (cleanDate ? ("&dates=" + cleanDate) : "");
  const p = fetchJson(url, 7000)
    .then(json => {
      const events = normalizeEspnPayload(sportMeta, json);
      _eventsCache.set(cacheKey, { at: Date.now(), events });
      scheduleSportsDiskSave();
      return events;
    })
    .catch(() => {
      const prev = _eventsCache.get(cacheKey);
      return prev ? prev.events : [];
    })
    .finally(() => { _eventsPromises.delete(cacheKey); });
  _eventsPromises.set(cacheKey, p);
  return p;
}

async function fetchSportEvents(sportMeta, forceRefresh, dateKey) {
  const cleanDate = sanitizeDateKey(dateKey);
  const cacheKey = sportMeta.id + ":" + (cleanDate || "today");
  const now = Date.now();
  const cached = _eventsCache.get(cacheKey);
  if (!forceRefresh && cached) {
    if ((now - cached.at) >= SPORTS_CACHE_TTL_MS) {
      // Stale-while-revalidate: responder al instante con lo último en caché
      refreshSportEventsBg(sportMeta, cleanDate);
    }
    return cached.events;
  }
  return refreshSportEventsBg(sportMeta, cleanDate);
}

async function getEventSummary(eventId, sportId) {
  const evId = String(eventId || "").trim();
  if (!evId) throw new Error("Falta eventId");
  const reqSport = String(sportId || "soccer").trim().toLowerCase();
  const sportMeta = SPORT_CATALOG.find(s => s.id === reqSport) || SPORT_CATALOG[0];
  const cacheKey = sportMeta.id + ":" + evId;
  const cached = _summaryCache.get(cacheKey);
  if (cached && (Date.now() - cached.at) < SPORTS_SUMMARY_TTL_MS) {
    return cached.data;
  }
  const url = "https://site.web.api.espn.com/apis/site/v2/sports/" + sportMeta.path + "/summary?event=" + encodeURIComponent(evId);
  const json = await fetchJson(url, 7000);
  const headerComp = json && json.header && Array.isArray(json.header.competitions) ? json.header.competitions[0] : null;
  const venueObj = (json && json.gameInfo && json.gameInfo.venue) || (headerComp && headerComp.venue) || null;
  const venue = venueObj ? [venueObj.fullName, venueObj.address && venueObj.address.city].filter(Boolean).join(" · ") : "";
  const attendance = json && json.gameInfo && json.gameInfo.attendance ? Number(json.gameInfo.attendance) : 0;
  const statusType = headerComp && headerComp.status && headerComp.status.type || {};
  const status = String(statusType.shortDetail || statusType.detail || statusType.description || "").trim();

  const teamStatsList = (json && json.boxscore && Array.isArray(json.boxscore.teams)) ? json.boxscore.teams : [];
  const teams = teamStatsList.map(t => {
    const team = t && t.team || {};
    const stats = Array.isArray(t && t.statistics) ? t.statistics.slice(0, 10).map(st => ({
      name: String(st && st.name || ""),
      label: String(st && (st.label || st.abbreviation || st.name) || ""),
      value: String(st && st.displayValue != null ? st.displayValue : "")
    })) : [];
    return {
      name: String(team.displayName || team.shortDisplayName || team.name || ""),
      abbreviation: String(team.abbreviation || ""),
      logo: String(team.logo || (Array.isArray(team.logos) && team.logos[0] && team.logos[0].href) || ""),
      homeAway: String(t && t.homeAway || ""),
      statistics: stats
    };
  });

  const rawEvents = Array.isArray(json && json.keyEvents) ? json.keyEvents : [];
  const keyEvents = rawEvents.slice(0, 20).map(ke => ({
    clock: String(ke && ke.clock && ke.clock.displayValue || ""),
    type: String(ke && ke.type && (ke.type.text || ke.type.type) || ""),
    text: String(ke && (ke.shortText || ke.text) || ""),
    team: String(ke && ke.team && (ke.team.abbreviation || ke.team.displayName) || "")
  })).filter(ke => ke.text || ke.type);

  const rosters = Array.isArray(json && json.rosters) ? json.rosters : [];
  const formations = rosters.map(r => ({
    team: String(r && r.team && (r.team.displayName || r.team.abbreviation) || ""),
    homeAway: String(r && r.homeAway || ""),
    formation: String(r && r.formation || "")
  })).filter(f => f.formation);

  const broadcasts = [];
  const seenB = new Set();
  const pushB = v => {
    const s = String(v || "").trim();
    if (!s || seenB.has(s.toLowerCase())) return;
    seenB.add(s.toLowerCase());
    broadcasts.push(s);
  };
  if (Array.isArray(json && json.broadcasts)) {
    for (const b of json.broadcasts) {
      if (b && b.media && b.media.shortName) pushB(b.media.shortName);
      if (Array.isArray(b && b.names)) b.names.forEach(pushB);
    }
  }
  if (headerComp) extractBroadcasts(headerComp).forEach(pushB);

  const data = {
    eventId: evId,
    sport: sportMeta.id,
    venue,
    attendance,
    status,
    teams,
    keyEvents,
    formations,
    broadcasts: broadcasts.slice(0, 8)
  };
  _summaryCache.set(cacheKey, { at: Date.now(), data });
  if (_summaryCache.size > 60) {
    const oldest = _summaryCache.keys().next().value;
    if (oldest) _summaryCache.delete(oldest);
  }
  return data;
}

function warmCache() {
  try {
    getAllMergedSportsChannels(false, false).catch(() => {});
    getSportsEvents({ sport: "all" }).catch(() => {});
  } catch (_) {}
}

async function getSportsEvents(opts) {
  const options = opts || {};
  const reqSport = String(options.sport || "all").trim().toLowerCase();
  const dateKey = sanitizeDateKey(options.date || options.dates);
  const forceRefresh = !!options.forceRefresh;
  const targets = reqSport && reqSport !== "all"
    ? SPORT_CATALOG.filter(s => s.id === reqSport)
    : SPORT_CATALOG;
  const activeTargets = targets.length ? targets : SPORT_CATALOG;

  const [eventBuckets, channels] = await Promise.all([
    Promise.all(activeTargets.map(s => fetchSportEvents(s, forceRefresh, dateKey))),
    getAllMergedSportsChannels(forceRefresh)
  ]);

  let events = [];
  for (const bucket of eventBuckets) events = events.concat(bucket);
  events = sortEvents(events);

  const q = String(options.q || "").trim().toLowerCase();
  if (q) {
    events = events.filter(ev => {
      const hay = [
        ev.sportLabel, ev.league, ev.name, ev.shortName,
        ev.home && ev.home.name, ev.away && ev.away.name,
        (ev.broadcasts || []).join(" ")
      ].join(" ").toLowerCase();
      return hay.includes(q);
    });
  }

  let live = 0, upcoming = 0, finished = 0;
  for (const ev of events) {
    if (ev.state === "live") live++;
    else if (ev.state === "finished") finished++;
    else upcoming++;
    ev.matchedChannels = matchChannelsForEvent(ev, channels);
  }

  return {
    events,
    counts: { all: events.length, live, upcoming, finished },
    sports: SPORT_CATALOG,
    channelsCount: channels.length,
    date: dateKey || "",
    updatedAt: Date.now()
  };
}

loadSportsDiskCache();

module.exports = {
  SPORT_CATALOG,
  MAGIS_SPORTS_CATS,
  DEAD_HOST_RE,
  BROADCAST_ALIASES,
  normalizeEspnPayload,
  loadBackupSportsChannels,
  loadSportsDiskCache,
  probeDirectChannel,
  verifyDirectChannels,
  matchChannelsForEvent,
  getSportsChannels,
  getSportsEvents,
  getEventSummary,
  warmCache
};
