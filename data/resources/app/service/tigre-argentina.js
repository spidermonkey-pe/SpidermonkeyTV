"use strict";

const http = require("node:http");
const https = require("node:https");
const fs = require("node:fs");
const path = require("node:path");
const { URL } = require("node:url");

const PRIMARY_LIST_URL = "https://raw.githubusercontent.com/compunilla/Tigre/refs/heads/main/lista.txt";
const FALLBACK_M3U_URL = "https://iptv-org.github.io/iptv/countries/ar.m3u";
const CACHE_TTL_MS = 10 * 60 * 1000;

let memCache = null;
let verifyPromise = null;

function probeStreamSource(rawUrl, headers, hops) {
  const left = typeof hops === "number" ? hops : 5;
  return new Promise(resolve => {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch (_) {
      return resolve({ ok: false, reason: "bad-url" });
    }
    const mod = parsed.protocol === "https:" ? https : http;
    const req = mod.request(
      parsed,
      {
        method: "GET",
        rejectUnauthorized: false,
        headers: Object.assign(
          {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            "Accept-Encoding": "identity"
          },
          headers || {}
        )
      },
      res => {
        const st = res.statusCode || 0;
        if (st >= 300 && st < 400 && res.headers.location && left > 0) {
          res.resume();
          try {
            const next = new URL(res.headers.location, parsed).toString();
            return probeStreamSource(next, headers, left - 1).then(resolve);
          } catch (_) {
            return resolve({ ok: false, reason: "bad-redirect" });
          }
        }
        const chunks = [];
        let n = 0;
        let settled = false;
        function done() {
          if (settled) return;
          settled = true;
          if (st < 200 || st >= 300) return resolve({ ok: false, reason: "HTTP_" + st });
          const buf = Buffer.concat(chunks);
          const txt = buf.toString("utf8");
          const isHtml = /^\s*<(!doctype|html)/i.test(txt);
          const isMpd = txt.includes("<MPD");
          if (isHtml || isMpd) return resolve({ ok: false, reason: isMpd ? "DASH_MPD" : "HTML" });
          return resolve({ ok: true, reason: "OK" });
        }
        res.on("data", c => {
          n += c.length;
          chunks.push(c);
          if (n >= 1536) {
            req.destroy();
            done();
          }
        });
        res.on("end", done);
        res.on("error", () => done());
      }
    );
    req.on("error", err => resolve({ ok: false, reason: err.code || err.message || "ERR" }));
    req.setTimeout(4500, () => {
      req.destroy();
      resolve({ ok: false, reason: "TIMEOUT" });
    });
    req.end();
  });
}

function buildCategoryCounts(channels, onlyAlive) {
  const order = [
    "CANALES DE AIRE",
    "NOTICIAS",
    "DEPORTES",
    "CINE Y SERIES",
    "INFANTILES",
    "MÚSICA",
    "CANALES REGIONALES Y LOCALES",
    "OTROS CANALES"
  ];
  const grouped = {};
  channels.forEach(ch => {
    if (onlyAlive && ch.alive === false) return;
    if (!grouped[ch.category]) grouped[ch.category] = 0;
    grouped[ch.category]++;
  });
  return order
    .filter(cat => grouped[cat] > 0)
    .map(cat => ({ name: cat, count: grouped[cat] }));
}

async function verifyCacheHealth(cacheObj) {
  if (!cacheObj || cacheObj.verified) return cacheObj;
  if (verifyPromise) return verifyPromise;

  verifyPromise = (async () => {
    const tasks = [];
    cacheObj.channels.forEach(ch => {
      (ch.sources || []).forEach(src => tasks.push({ ch, src }));
    });
    let cursor = 0;
    async function worker() {
      while (cursor < tasks.length) {
        const idx = cursor++;
        const item = tasks[idx];
        const res = await probeStreamSource(item.src.url, item.src.headers, 5);
        item.src.alive = !!res.ok;
        item.src.statusReason = res.reason;
      }
    }
    await Promise.all(Array.from({ length: 24 }, worker));

    let aliveCount = 0;
    let deadCount = 0;
    cacheObj.channels.forEach(ch => {
      const okSources = (ch.sources || []).filter(s => s.alive);
      if (okSources.length > 0) {
        ch.sources = okSources;
        ch.url = okSources[0].url;
        ch.headers = okSources[0].headers || {};
        ch.alive = true;
        aliveCount++;
      } else {
        ch.alive = false;
        deadCount++;
      }
    });
    cacheObj.verified = true;
    cacheObj.aliveTotal = aliveCount;
    cacheObj.deadTotal = deadCount;
    cacheObj.categories = buildCategoryCounts(cacheObj.channels, true);
    cacheObj.allCategories = buildCategoryCounts(cacheObj.channels, false);
    return cacheObj;
  })().finally(() => {
    verifyPromise = null;
  });

  return verifyPromise;
}

function getCacheFile() {
  const dir = process.env.XUPER_USERDATA_DIR || process.cwd();
  return path.join(dir, "ar_lista.m3u");
}

function fetchText(rawUrl, maxRedirects) {
  const left = typeof maxRedirects === "number" ? maxRedirects : 5;
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch (err) {
      return reject(new Error("URL inválida: " + rawUrl));
    }
    const mod = parsed.protocol === "https:" ? https : http;
    const req = mod.request(
      parsed,
      {
        method: "GET",
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) XuperTigrePC/1.0",
          Accept: "*/*"
        },
        rejectUnauthorized: false
      },
      res => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location && left > 0) {
          res.resume();
          const nextUrl = new URL(res.headers.location, parsed).toString();
          return fetchText(nextUrl, left - 1).then(resolve, reject);
        }
        if (status < 200 || status >= 300) {
          res.resume();
          return reject(new Error("HTTP " + status + " al descargar " + parsed.hostname));
        }
        const chunks = [];
        let total = 0;
        res.on("data", chunk => {
          total += chunk.length;
          if (total <= 12 * 1024 * 1024) chunks.push(chunk);
        });
        res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      }
    );
    req.on("error", reject);
    req.setTimeout(12000, () => req.destroy(new Error("Tiempo de espera agotado")));
    req.end();
  });
}

function classifyChannel(name, group) {
  const n = String(name || "").toLowerCase();
  const g = String(group || "").toLowerCase();
  const text = n + " " + g;

  if (/(noticias|\bnews\b|\bnoticiero|informativ|\btn\b|todo noticias|c5n|a24|\bln\+|la nacion|cronica|crónica|canal 26|ip noticias)/.test(text)) {
    return "NOTICIAS";
  }
  if (/(sports?\b|showsport|deporte|deportv|\bespn|\btyc\b|futbol|fútbol|\bfifa|\bnba\b|\bufc\b|\bf1\b|automovil|motor|fox sports|tnt sports|dsports|directv sports)/.test(text)) {
    return "DEPORTES";
  }
  if (/(\bamc\b|\baxn\b|cinecanal|warner|\bxtrema|\bfx\b|\bstar channel|studio universal|\btcm\b|\bsony\b|\bspace\b|\btnt\b|tnt series|tnt novelas|europa europa|\bcine\b|cinema|peliculas|películas|hbo|universal|paramount|golden|cinemax)/.test(text)) {
    return "CINE Y SERIES";
  }
  if (/(cartoon|disney|tooncast|plim plim|pakapaka|nickelodeon|nick jr|\bnick\b|boing|\bkids\b|infantil|cartoons|discovery kids|baby ?tv|paka paka|panda|zoo moo|duck tv)/.test(text)) {
    return "INFANTILES";
  }
  if (/(\bfm\b|\bradio\b|musica|música|\bmusic|\bmix\b|cumbia|\brock\b|beats|dance|chamame|folclor|folklor|tango|\bpop\b|\bmtv\b|\bhits?\b|\bla 100\b|reggaeton|\bmas fm\b|allegro|recital|karaoke|quiero)/.test(text)) {
    return "MÚSICA";
  }
  if (/(telefe|el trece|eltrece|america tv|américa|el nueve|canal 9|tv publica|tv pública|television publica|net tv|bravo tv|encuentro|ciudad magazine|kzo|canal de la ciudad)/.test(text)) {
    return "CANALES DE AIRE";
  }
  if (/(^(canal|tv canal|itel tv canal) \d+|radio tv neuquen|^rtn$|regional|local|provincia|cordoba|córdoba|rosario|mendoza|tucuman|salta|santa fe|misiones|chaco|chubut|rio negro|san juan|san luis|catamarca|jujuy|la pampa|formosa|corrientes|entre rios|santiago del estero)/.test(text)) {
    return "CANALES REGIONALES Y LOCALES";
  }
  return "OTROS CANALES";
}

function parsePipeHeaders(rawUrl) {
  const idx = rawUrl.indexOf("|");
  if (idx === -1) return { url: rawUrl.trim(), headers: {} };
  const cleanUrl = rawUrl.slice(0, idx).trim();
  const tail = rawUrl.slice(idx + 1).trim();
  const headers = {};
  tail.split("&").forEach(part => {
    const eq = part.indexOf("=");
    if (eq <= 0) return;
    const key = decodeURIComponent(part.slice(0, eq).trim());
    const val = decodeURIComponent(part.slice(eq + 1).trim());
    if (/^user-agent$/i.test(key)) headers["User-Agent"] = val;
    else if (/^referr?er$/i.test(key)) headers["Referer"] = val;
    else if (key && val) headers[key] = val;
  });
  return { url: cleanUrl, headers };
}

function canonicalChannelName(rawName) {
  let s = String(rawName || "").trim();
  s = s.replace(/\s*\([^)]*\)\s*/g, " ");
  s = s.replace(/\s*\[[^\]]*\]\s*/g, " ");
  s = s.replace(/\b(latin america|latinoamerica|latinoamérica|south atlantic|panregional|south|argentina|buenos aires|fhd|uhd|4k|hd|sd|hevc|h265|backup|opt\s*\d+|opci[oó]n\s*\d+)\b/gi, " ");
  s = s.replace(/\s+/g, " ").trim();
  return s || String(rawName || "").trim();
}

function parseM3u(text) {
  const lines = String(text || "").split(/\r?\n/);
  const rawEntries = [];
  let pending = null;
  let pendingHeaders = {};

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line.startsWith("#EXTINF")) {
      let inQuote = "";
      let comma = -1;
      for (let ci = 7; ci < line.length; ci++) {
        const ch = line[ci];
        if (inQuote) {
          if (ch === inQuote) inQuote = "";
        } else if (ch === '"' || ch === "'") {
          inQuote = ch;
        } else if (ch === ",") {
          comma = ci;
          break;
        }
      }
      if (comma < 0) comma = line.lastIndexOf(",");
      const name = comma >= 0 ? line.slice(comma + 1).trim() : "Canal";
      const meta = comma >= 0 ? line.slice(0, comma) : line;
      const logoMatch = /tvg-logo="([^"]*)"/i.exec(meta);
      const groupMatch = /group-title="([^"]*)"/i.exec(meta);
      pending = {
        name: name || "Canal",
        logo: logoMatch ? logoMatch[1].trim() : "",
        rawGroup: groupMatch ? groupMatch[1].trim() : ""
      };
      pendingHeaders = {};
      continue;
    }
    if (line.startsWith("#EXTVLCOPT:")) {
      const opt = line.slice("#EXTVLCOPT:".length).trim();
      const ua = /^http-user-agent=(.+)$/i.exec(opt);
      const ref = /^http-referr?er=(.+)$/i.exec(opt);
      if (ua) pendingHeaders["User-Agent"] = ua[1].trim();
      if (ref) pendingHeaders["Referer"] = ref[1].trim();
      continue;
    }
    if (line.startsWith("#")) continue;
    if (/^https?:\/\//i.test(line)) {
      const split = parsePipeHeaders(line);
      const headers = Object.assign({}, pendingHeaders, split.headers);
      const info = pending || { name: "Canal " + (rawEntries.length + 1), logo: "", rawGroup: "" };
      rawEntries.push({
        rawName: info.name,
        logo: info.logo,
        rawGroup: info.rawGroup,
        url: split.url,
        headers: headers
      });
      pending = null;
      pendingHeaders = {};
    }
  }

  // Group multi-source variants (same channel across Latin America / South Atlantic / HD / SD / Buenos Aires)
  const channels = [];
  const byKey = new Map();
  for (let i = 0; i < rawEntries.length; i++) {
    const entry = rawEntries[i];
    const cleanName = canonicalChannelName(entry.rawName);
    const key = cleanName.toLowerCase();
    const category = classifyChannel(entry.rawName, entry.rawGroup);
    const sourceObj = {
      label: entry.rawName,
      url: entry.url,
      headers: entry.headers
    };
    if (byKey.has(key)) {
      const existing = byKey.get(key);
      if (!existing.sources.some(s => s.url === entry.url)) {
        existing.sources.push(sourceObj);
      }
      if (!existing.logo && entry.logo) existing.logo = entry.logo;
    } else {
      const ch = {
        id: "tigre_ar_" + (channels.length + 1),
        name: cleanName,
        logo: entry.logo,
        group: entry.rawGroup || category,
        category: category,
        url: entry.url,
        headers: entry.headers,
        sources: [sourceObj]
      };
      byKey.set(key, ch);
      channels.push(ch);
    }
  }

  const order = [
    "CANALES DE AIRE",
    "NOTICIAS",
    "DEPORTES",
    "CINE Y SERIES",
    "INFANTILES",
    "MÚSICA",
    "CANALES REGIONALES Y LOCALES",
    "OTROS CANALES"
  ];
  const grouped = {};
  channels.forEach(ch => {
    if (!grouped[ch.category]) grouped[ch.category] = [];
    grouped[ch.category].push(ch);
  });
  const categories = order
    .filter(cat => grouped[cat] && grouped[cat].length > 0)
    .map(cat => ({ name: cat, count: grouped[cat].length }));

  return { channels, categories, total: channels.length };
}

function saveLocalCache(m3uText) {
  try {
    fs.writeFileSync(getCacheFile(), m3uText, "utf8");
  } catch (_) {}
}

function readLocalCache() {
  try {
    const userCached = fs.readFileSync(getCacheFile(), "utf8");
    if (userCached && userCached.includes("#EXTINF")) return userCached;
  } catch (_) {}
  try {
    return fs.readFileSync(path.join(__dirname, "catalog-backup", "tigre-argentina.m3u"), "utf8");
  } catch (_) {
    return "";
  }
}

async function resolveM3uContent() {
  // 1. Try primary Xuper Tigre lista.txt
  try {
    const primaryRaw = await fetchText(PRIMARY_LIST_URL + "?t=" + Date.now());
    const trimmed = String(primaryRaw || "").trim();
    if (trimmed.startsWith("#EXTM3U") || trimmed.includes("#EXTINF")) {
      saveLocalCache(trimmed);
      return { text: trimmed, source: "Xuper Tigre (lista principal)" };
    }
    // Check if lista.txt contains one or more URLs pointing to an M3U playlist
    const urls = trimmed
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(l => /^https?:\/\//i.test(l));
    for (let i = 0; i < urls.length; i++) {
      try {
        const m3uText = await fetchText(urls[i]);
        if (m3uText && (m3uText.includes("#EXTINF") || m3uText.includes("http"))) {
          saveLocalCache(m3uText);
          return { text: m3uText, source: "Xuper Tigre (lista principal)" };
        }
      } catch (_) {}
    }
  } catch (_) {}

  // 2. Fallback to iptv-org Argentina list
  try {
    const fallbackText = await fetchText(FALLBACK_M3U_URL);
    if (fallbackText && fallbackText.includes("#EXTINF")) {
      saveLocalCache(fallbackText);
      return { text: fallbackText, source: "Respaldo Argentina (iptv-org)" };
    }
  } catch (_) {}

  // 3. Offline local cache fallback
  const cached = readLocalCache();
  if (cached && cached.includes("#EXTINF")) {
    return { text: cached, source: "Copia local guardada" };
  }

  throw new Error("No se pudo cargar la lista de canales de Argentina.");
}

async function getArgentinaChannels(forceRefresh, waitForVerify) {
  if (!forceRefresh && memCache && Date.now() - memCache.updatedAt < CACHE_TTL_MS) {
    if (waitForVerify && !memCache.verified) {
      await verifyCacheHealth(memCache);
    }
    return memCache;
  }
  const resolved = await resolveM3uContent();
  const parsed = parseM3u(resolved.text);
  memCache = {
    source: resolved.source,
    updatedAt: Date.now(),
    categories: parsed.categories,
    allCategories: parsed.categories,
    channels: parsed.channels,
    total: parsed.total,
    aliveTotal: parsed.total,
    deadTotal: 0,
    verified: false
  };
  // Kick off StreamChecker immediately in background (or await if caller asked)
  const vp = verifyCacheHealth(memCache);
  if (waitForVerify) await vp;
  return memCache;
}

module.exports = {
  getArgentinaChannels,
  PRIMARY_LIST_URL,
  FALLBACK_M3U_URL
};
