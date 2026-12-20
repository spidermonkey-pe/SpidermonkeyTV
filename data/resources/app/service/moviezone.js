"use strict";
var dnsx, https = require("https"), http = require("http"), url = require("url");
try { dnsx = require("./dnsx"); } catch (e) { dnsx = null; }

var BASE_API = "https://lamovie.org/wp-api/v1";
var UPLOADS_BASE = "https://lamovie.org/wp-content/uploads";
var USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

var cache = {};
var itemStore = {};
var CACHE_TTL = 600000; // 10 min

var ROOT_CATEGORY = {
  featured: "destacado",
  movies: "pelicula",
  series: "serie",
  anime: "anime",
  kids: "infantil",
  novels: "novela",
  free: "gratis"
};

function getCache(k) {
  var c = cache[k];
  return c && (Date.now() - c.at) < CACHE_TTL ? c.val : null;
}
function setCache(k, v) {
  cache[k] = { at: Date.now(), val: v };
}

function fetchText(targetUrl, extraHeaders, cb) {
  var parsed = url.parse(targetUrl);
  var isHttps = parsed.protocol === "https:";
  var mod = isHttps ? https : http;
  var done = false;
  function finish(err, status, body) {
    if (done) return;
    done = true;
    cb(err, status, body);
  }
  function send(opts) {
    var req;
    try {
      req = mod.request(opts, function (res) {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          var next = url.resolve(targetUrl, res.headers.location);
          res.resume();
          return fetchText(next, extraHeaders, finish);
        }
        var chunks = [];
        res.on("data", function (d) { chunks.push(d); });
        res.on("error", function (err) { finish(err); });
        res.on("end", function () {
          finish(null, res.statusCode, Buffer.concat(chunks).toString("utf8"));
        });
      });
    } catch (err) {
      return finish(err);
    }
    req.on("error", function (err) { finish(err); });
    req.setTimeout(12000, function () {
      try { req.abort(); } catch (_) {}
      finish(new Error("timeout en " + targetUrl));
    });
    req.end();
  }
  var headers = {
    "User-Agent": USER_AGENT,
    Accept: "text/html,application/json,*/*",
    "Accept-Language": "es-ES,es;q=0.9,en;q=0.8"
  };
  if (extraHeaders) {
    for (var k in extraHeaders) {
      if (Object.prototype.hasOwnProperty.call(extraHeaders, k)) headers[k] = extraHeaders[k];
    }
  }
  var opts = {
    protocol: parsed.protocol,
    hostname: parsed.hostname,
    port: parsed.port || (isHttps ? 443 : 80),
    path: parsed.path,
    method: "GET",
    headers: headers,
    rejectUnauthorized: false
  };
  if (dnsx && typeof dnsx.prepare === "function") {
    dnsx.prepare(opts, function (err, prepared) {
      if (err || !prepared) return send(opts);
      prepared.rejectUnauthorized = false;
      send(prepared);
    });
  } else {
    send(opts);
  }
}

function fetchJson(targetUrl, extraHeaders, cb) {
  fetchText(targetUrl, extraHeaders, function (err, status, body) {
    if (err) return cb(err);
    if (status < 200 || status >= 400) return cb(new Error("HTTP " + status + " en " + targetUrl));
    var parsed;
    try { parsed = JSON.parse(body); }
    catch (_) { return cb(new Error("JSON inválido de " + targetUrl)); }
    cb(null, parsed);
  });
}

function readJsSingleQuoted(str, startIdx) {
  if (str[startIdx] !== "'") return null;
  var out = "", i = startIdx + 1;
  while (i < str.length) {
    var ch = str[i];
    if (ch === "\\") {
      if (i + 1 >= str.length) return null;
      var nx = str[i + 1];
      if (nx === "n") out += "\n";
      else if (nx === "r") out += "\r";
      else if (nx === "t") out += "\t";
      else out += nx;
      i += 2;
    } else if (ch === "'") {
      return { value: out, end: i + 1 };
    } else {
      out += ch;
      i++;
    }
  }
  return null;
}

function encodeBaseN(c, a) {
  var prefix = c < a ? "" : encodeBaseN(parseInt(c / a, 10), a);
  var rem = c % a;
  return prefix + (rem > 35 ? String.fromCharCode(rem + 29) : rem.toString(36));
}

function unpackDeanEdwards(html) {
  if (!html) return null;
  var marker = /eval\(function\(p,a,c,k,e,[dr]\)/g;
  var match;
  while ((match = marker.exec(html)) !== null) {
    try {
      var argsStart = html.indexOf("}('", match.index);
      if (argsStart < 0 || argsStart - match.index > 600) continue;
      var pRes = readJsSingleQuoted(html, argsStart + 2);
      if (!pRes) continue;
      var rest = html.slice(pRes.end, pRes.end + 40);
      var numMatch = /^\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*/.exec(rest);
      if (!numMatch) continue;
      var a = parseInt(numMatch[1], 10);
      var c = parseInt(numMatch[2], 10);
      if (!Number.isFinite(a) || a < 2 || a > 62 || !Number.isFinite(c) || c < 0 || c > 20000) continue;
      var kStart = pRes.end + numMatch[0].length;
      var kRes = readJsSingleQuoted(html, kStart);
      if (!kRes) continue;
      if (!/^\.split\('\|'\)/.test(html.slice(kRes.end, kRes.end + 20))) continue;
      var dict = kRes.value.split("|");
      var p = pRes.value;
      while (c--) {
        if (dict[c]) {
          var token = encodeBaseN(c, a);
          p = p.replace(new RegExp("\\b" + token + "\\b", "g"), dict[c]);
        }
      }
      return p;
    } catch (_) {}
  }
  return null;
}

function extractSubtitles(js) {
  var subs = [];
  if (!js) return subs;
  var re = /file:\s*["'](https?:\/\/[^"']+\.vtt[^"']*)["'][^}]*label:\s*["']([^"']+)["']/g;
  var m;
  while ((m = re.exec(js)) !== null) {
    var label = m[2] || "Español";
    var lang = /span|es/i.test(label) ? "es" : "en";
    subs.push({ url: m[1], lang: lang, format: "vtt" });
  }
  return subs.slice(0, 10);
}

function resolveImageUrl(p) {
  if (!p || typeof p !== "string") return "";
  var s = p.trim();
  if (s.indexOf("http://") === 0 || s.indexOf("https://") === 0) return s;
  if (s.indexOf("/") === 0) return UPLOADS_BASE + s;
  return UPLOADS_BASE + "/" + s;
}

function toCatalogItem(post, catOverride, rowName, extraGenres) {
  if (!post || typeof post !== "object") return null;
  var pt = post.type || "";
  var isSeries = pt === "tvshows" || pt === "animes" || pt === "novels" || pt === "wwe";
  var isCollection = pt === "collections";
  var kind = (isSeries || isCollection) ? "serie" : "película";
  var type = (isSeries || isCollection) ? "teleplay" : "movie";
  var id = "mz_" + (pt || (isSeries ? "tvshows" : "movies")) + "_" + post._id;

  var year = "—";
  if (post.release_date && typeof post.release_date === "string") {
    var y = parseInt(post.release_date.slice(0, 4), 10);
    if (!isNaN(y) && y > 1900 && y < 2100) year = String(y);
  }
  if (year === "—" && post.title) {
    var ym = String(post.title).match(/\((\d{4})\)/);
    if (ym) year = ym[1];
  }

  var poster = "";
  var backdrop = "";
  if (Array.isArray(post.images) && post.images.length > 0) {
    var img0 = post.images[0];
    if (img0 && typeof img0 === "object") {
      poster = resolveImageUrl(img0.poster);
      backdrop = resolveImageUrl(img0.backdrop);
    }
  } else if (post.images && typeof post.images === "object") {
    poster = resolveImageUrl(post.images.poster);
    backdrop = resolveImageUrl(post.images.backdrop);
  }
  if (!poster && Array.isArray(post.galleries) && post.galleries.length > 0) {
    var g0 = post.galleries[0];
    if (typeof g0 === "string") {
      var line = g0.trim().split("\n")[0];
      if (line) poster = line.indexOf("http") === 0 ? line : "https://image.tmdb.org/t/p/w500" + line.trim();
    }
  }

  var score = "—";
  if (post.rating) score = String(post.rating);
  else if (post.community_rating) score = String(post.community_rating);

  var duration = "";
  if (post.runtime) {
    var mins = parseFloat(post.runtime);
    if (!isNaN(mins) && mins > 0) duration = Math.round(mins) + " min";
  }

  var genres = Array.isArray(extraGenres) ? extraGenres.slice() : [];
  if (pt === "novels" && genres.indexOf("Telenovela") === -1) genres.push("Telenovela", "Novela");
  if (pt === "animes" && genres.indexOf("Anime") === -1) genres.push("Anime", "Animación");

  var cat = catOverride || (pt === "novels" ? "novela" : pt === "animes" ? "anime" : isSeries ? "serie" : "pelicula");
  var item = {
    id: id,
    title: String(post.title || post.original_title || ""),
    name: String(post.title || post.original_title || ""),
    category: cat,
    kind: kind,
    score: score,
    year: year,
    duration: duration,
    genres: genres,
    director: "",
    actors: "",
    synopsis: String(post.overview || ""),
    poster: poster,
    landscape: backdrop || poster,
    backdrop: backdrop || poster,
    type: type,
    alias: String(post.original_title || ""),
    country: "",
    releaseDate: String(post.release_date || ""),
    tagline: String(post.tagline || ""),
    volumeCount: isSeries ? 1 : 0,
    updateCount: 0,
    moreAudio: 0,
    moreSubtitle: 0,
    row: rowName || (isSeries ? "Series" : "Películas"),
    streamUrl: "",
    source: "moviezone",
    portal: false
  };
  itemStore[id] = item;
  return item;
}

function fetchListingBatch(specs, cb) {
  var results = new Array(specs.length);
  var remaining = specs.length;
  if (!remaining) return cb(null, []);
  specs.forEach(function (spec, idx) {
    var endpoint = spec.endpoint || (
      BASE_API + "/listing/movies?page=" + (spec.page || 1) +
      "&orderBy=" + (spec.orderBy || "ID") +
      "&order=" + (spec.order || "desc") +
      "&postType=" + (spec.postType || "movies") +
      "&postsPerPage=" + (spec.perPage || 30)
    );
    fetchJson(endpoint, {}, function (err, data) {
      var posts = (!err && data && data.data && Array.isArray(data.data.posts)) ? data.data.posts : [];
      results[idx] = { spec: spec, posts: posts };
      remaining--;
      if (remaining === 0) {
        var merged = [];
        var seen = {};
        for (var i = 0; i < results.length; i++) {
          var batch = results[i];
          if (!batch) continue;
          for (var j = 0; j < batch.posts.length; j++) {
            var p = batch.posts[j];
            if (!p || !p._id) continue;
            var key = (p.type || batch.spec.postType || "m") + "_" + p._id;
            if (seen[key]) continue;
            seen[key] = true;
            var item = toCatalogItem(p, batch.spec.category, batch.spec.row, batch.spec.genres);
            if (item && item.id) merged.push(item);
          }
        }
        cb(null, merged);
      }
    });
  });
}

function specsForRoot(root, page) {
  var p = Math.max(1, parseInt(page, 10) || 1);
  var basePage = (p - 1) * 3 + 1;

  if (root === "series") {
    return [
      { postType: "tvshows", orderBy: "ID", page: basePage, perPage: 35, category: "serie", row: "Estrenos de Series" },
      { postType: "tvshows", orderBy: "views", page: basePage, perPage: 35, category: "serie", row: "Series más populares" },
      { postType: "tvshows", orderBy: "rating", page: basePage, perPage: 35, category: "serie", row: "Series mejor valoradas" },
      { postType: "tvshows", orderBy: "ID", page: basePage + 1, perPage: 35, category: "serie", row: "Recién agregadas" },
      { postType: "tvshows", orderBy: "views", page: basePage + 1, perPage: 35, category: "serie", row: "Tendencias en Series" },
      { postType: "tvshows", orderBy: "ID", page: basePage + 2, perPage: 35, category: "serie", row: "Clásicos y Maratones" },
      { postType: "novels", orderBy: "ID", page: 1, perPage: 50, category: "novela", row: "Telenovelas y Dramas", genres: ["Telenovela", "Novela", "Drama"] }
    ];
  }
  if (root === "anime") {
    return [
      { postType: "animes", orderBy: "ID", page: basePage, perPage: 35, category: "anime", row: "Anime reciente", genres: ["Anime"] },
      { postType: "animes", orderBy: "views", page: basePage, perPage: 35, category: "anime", row: "Anime más popular", genres: ["Anime"] },
      { postType: "animes", orderBy: "rating", page: basePage, perPage: 35, category: "anime", row: "Anime mejor valorado", genres: ["Anime"] },
      { postType: "animes", orderBy: "ID", page: basePage + 1, perPage: 35, category: "anime", row: "Estrenos de Temporada", genres: ["Anime"] },
      { postType: "animes", orderBy: "views", page: basePage + 1, perPage: 35, category: "anime", row: "Favoritos del Público", genres: ["Anime"] },
      { postType: "animes", orderBy: "ID", page: basePage + 2, perPage: 35, category: "anime", row: "Clásicos del Anime", genres: ["Anime"] },
      { postType: "animes", orderBy: "ID", page: basePage + 3, perPage: 35, category: "anime", row: "Más Anime", genres: ["Anime"] }
    ];
  }
  if (root === "novels" || root === "novela" || root === "novelas") {
    return [
      { postType: "novels", orderBy: "ID", page: 1, perPage: 50, category: "novela", row: "Telenovelas populares", genres: ["Telenovela", "Novela"] },
      { postType: "tvshows", orderBy: "views", page: 2, perPage: 30, category: "novela", row: "Dramas y Series", genres: ["Drama", "Telenovela"] },
      { postType: "tvshows", orderBy: "views", page: 3, perPage: 30, category: "novela", row: "Más Novelas y Dramas", genres: ["Drama", "Telenovela"] }
    ];
  }
  if (root === "kids") {
    return [
      { endpoint: BASE_API + "/search?q=animacion&postType=movies", postType: "movies", category: "infantil", row: "Animación y Familia", genres: ["Animación", "Infantil", "Familia"] },
      { endpoint: BASE_API + "/search?q=disney&postType=movies", postType: "movies", category: "infantil", row: "Clásicos Disney", genres: ["Animación", "Infantil", "Familia"] },
      { endpoint: BASE_API + "/search?q=pixar&postType=movies", postType: "movies", category: "infantil", row: "Mundo Pixar", genres: ["Animación", "Infantil", "Familia"] },
      { endpoint: BASE_API + "/search?q=lego&postType=movies", postType: "movies", category: "infantil", row: "LEGO y Aventuras", genres: ["Aventura", "Infantil", "Familia"] },
      { endpoint: BASE_API + "/search?q=pokemon&postType=movies", postType: "movies", category: "infantil", row: "Pokémon y Acción Kids", genres: ["Animación", "Infantil"] },
      { endpoint: BASE_API + "/search?q=mario&postType=movies", postType: "movies", category: "infantil", row: "Videojuegos y Fantasía", genres: ["Aventura", "Infantil"] },
      { endpoint: BASE_API + "/search?q=aventura&postType=movies", postType: "movies", category: "infantil", row: "Aventuras para Todos", genres: ["Aventura", "Infantil", "Familia"] },
      { postType: "animes", orderBy: "views", page: 2, perPage: 35, category: "infantil", row: "Series Animadas", genres: ["Animación", "Infantil"] }
    ];
  }
  if (root === "featured") {
    return [
      { postType: "movies", orderBy: "views", page: 1, perPage: 35, category: "destacado", row: "Películas en Tendencia" },
      { postType: "tvshows", orderBy: "views", page: 1, perPage: 35, category: "destacado", row: "Series en Tendencia" },
      { postType: "animes", orderBy: "views", page: 1, perPage: 35, category: "destacado", row: "Anime Destacado", genres: ["Anime"] },
      { postType: "movies", orderBy: "ID", page: 1, perPage: 35, category: "destacado", row: "Estrenos 2026" },
      { postType: "movies", orderBy: "views", page: 2, perPage: 35, category: "destacado", row: "Éxitos Recomendados" },
      { postType: "tvshows", orderBy: "ID", page: 1, perPage: 35, category: "destacado", row: "Nuevas Series" },
      { postType: "novels", orderBy: "ID", page: 1, perPage: 35, category: "novela", row: "Telenovelas Destacadas", genres: ["Telenovela", "Novela"] }
    ];
  }
  if (root === "free") {
    return [
      { postType: "movies", orderBy: "rating", page: 2, perPage: 35, category: "pelicula", row: "Recomendadas Gratis" },
      { postType: "tvshows", orderBy: "rating", page: 2, perPage: 35, category: "serie", row: "Series Recomendadas" }
    ];
  }
  // Default: movies (8 rich rows = ~230+ movies)
  return [
    { postType: "movies", orderBy: "ID", page: basePage, perPage: 35, category: "pelicula", row: "Estrenos 2026" },
    { postType: "movies", orderBy: "views", page: basePage, perPage: 35, category: "pelicula", row: "Películas más populares" },
    { postType: "movies", orderBy: "rating", page: basePage, perPage: 35, category: "pelicula", row: "Mejor valoradas" },
    { postType: "movies", orderBy: "ID", page: basePage + 1, perPage: 35, category: "pelicula", row: "Recién agregadas" },
    { postType: "movies", orderBy: "views", page: basePage + 1, perPage: 35, category: "pelicula", row: "Éxitos de Taquilla" },
    { postType: "movies", orderBy: "ID", page: basePage + 2, perPage: 35, category: "pelicula", row: "Cine Recomendado" },
    { postType: "movies", orderBy: "views", page: basePage + 2, perPage: 35, category: "pelicula", row: "Imperdibles" },
    { postType: "movies", orderBy: "ID", page: basePage + 3, perPage: 35, category: "pelicula", row: "Clásicos y Más" }
  ];
}

var ADULT_KIDS_RE = /\b(?:xxx|porno?|er[oó]tic[oa]?|hentai|ecchi|18\+|solo\s+adultos|sin\s+censura|gore|slasher|stripper|prostitu\w*|incest\w*|bdsm|fetish)\b/i;
var ADULT_RATING_RE = /^(?:NC-?17|TV-?MA|R|X|18\+?)$/i;
function isSafeForKids(item) {
  if (!item) return false;
  var rating = String(item.rating || item.certification || item.ageRating || "").trim();
  if (rating && ADULT_RATING_RE.test(rating)) return false;
  var genres = Array.isArray(item.genres) ? item.genres.join(" ") : String(item.genres || "");
  var text = [item.title, item.name, item.overview, item.description, item.synopsis, genres, item.row].filter(Boolean).join(" ");
  if (ADULT_KIDS_RE.test(text)) return false;
  return true;
}

function home(rootName, pageNum, cb) {
  var root = String(rootName || "movies").toLowerCase();
  var page = Math.max(1, parseInt(pageNum, 10) || 1);
  var key = "home:" + root + ":" + page;
  var cached = getCache(key);
  if (cached) return cb(null, { root: root, pageNum: page, items: cached, cached: true });

  var specs = specsForRoot(root, page);
  fetchListingBatch(specs, function (err, items) {
    if (err) return cb(err);
    var safeItems = root === "kids" ? (items || []).filter(isSafeForKids) : (items || []);
    if (!safeItems.length) return cb(new Error("MovieZone devolvió catálogo vacío para " + root));
    setCache(key, safeItems);
    cb(null, { root: root, pageNum: page, items: safeItems, cached: false });
  });
}

function search(query, pageNum, cb) {
  var q = String(query || "").trim();
  if (!q) return cb(null, { items: [] });
  var page = Math.max(1, parseInt(pageNum, 10) || 1);
  var key = "search:" + q.toLowerCase() + ":" + page;
  var cached = getCache(key);
  if (cached) return cb(null, { items: cached, total: cached.length, cached: true });

  var specs = [
    { endpoint: BASE_API + "/search?q=" + encodeURIComponent(q) + "&postType=movies", postType: "movies", category: "pelicula", row: "Resultados · Películas" },
    { endpoint: BASE_API + "/search?q=" + encodeURIComponent(q) + "&postType=tvshows", postType: "tvshows", category: "serie", row: "Resultados · Series" },
    { endpoint: BASE_API + "/search?q=" + encodeURIComponent(q) + "&postType=animes", postType: "animes", category: "anime", row: "Resultados · Anime", genres: ["Anime"] },
    { endpoint: BASE_API + "/search?q=" + encodeURIComponent(q) + "&postType=novels", postType: "novels", category: "novela", row: "Resultados · Novelas", genres: ["Telenovela"] }
  ];
  fetchListingBatch(specs, function (err, items) {
    if (err) return cb(err);
    setCache(key, items);
    cb(null, { items: items, total: items.length, cached: false });
  });
}

function parseId(rawId) {
  var s = String(rawId || "");
  if (s.indexOf("mz_") === 0) s = s.slice(3);
  var parts = s.split("_");
  var type = "movies";
  var id = s;
  if (parts.length >= 2) {
    type = parts[0];
    id = parts.slice(1).join("_");
  }
  return { type: type, id: id };
}

function detail(contentId, cb) {
  var parsed = parseId(contentId);
  var id = parsed.id;
  var type = parsed.type;
  var saved = itemStore[contentId] || null;

  if (type === "tvshows" || type === "animes" || type === "novels" || type === "ep") {
    var epUrl = BASE_API + "/single/episodes/list?_id=" + encodeURIComponent(id) + "&season=1&page=1&postsPerPage=100";
    fetchJson(epUrl, {}, function (err, data) {
      var episodes = [];
      var seasons = [];
      var box = data && data.data;
      var posts = (box && Array.isArray(box.posts)) ? box.posts : [];
      var rawSeasons = (box && Array.isArray(box.seasons)) ? box.seasons : [1];
      for (var i = 0; i < rawSeasons.length; i++) {
        var sn = parseInt(rawSeasons[i], 10);
        if (!isNaN(sn)) seasons.push(sn);
      }
      if (!seasons.length) seasons.push(1);
      for (var j = 0; j < posts.length; j++) {
        var ep = posts[j];
        if (!ep || !ep._id) continue;
        var num = ep.episode_number || (j + 1);
        var pic = (ep.images && ep.images.still) ? resolveImageUrl(ep.images.still) : "";
        episodes.push({
          id: "mz_ep_" + ep._id,
          title: ep.title || ("Episodio " + num),
          name: ep.title || ("Episodio " + num),
          number: num,
          season: 1,
          duration: ep.runtime ? (String(ep.runtime) + " min") : "",
          quality: "HD",
          picture: pic,
          seriesId: contentId
        });
      }
      var item = Object.assign({
        id: contentId,
        title: (saved && saved.title) || (posts[0] && posts[0].title) || "Serie MovieZone",
        name: (saved && saved.name) || (posts[0] && posts[0].title) || "Serie MovieZone",
        kind: "serie",
        type: "teleplay",
        category: ROOT_CATEGORY[type] || "serie",
        episodes: episodes,
        seasons: seasons,
        source: "moviezone",
        portal: false
      }, saved || {}, { episodes: episodes, seasons: seasons });
      cb(null, { item: item, episodes: episodes, seasons: seasons });
    });
  } else {
    var movieItem = Object.assign({
      id: contentId,
      title: "Película MovieZone",
      name: "Película MovieZone",
      kind: "película",
      type: "movie",
      category: "pelicula",
      episodes: [],
      seasons: [],
      source: "moviezone",
      portal: false
    }, saved || {});
    cb(null, { item: movieItem, episodes: [], seasons: [] });
  }
}

function resolve(contentId, seriesId, opt, cb) {
  var target = contentId;
  if (seriesId && (!contentId || contentId === seriesId)) target = seriesId;
  var parsed = parseId(target);
  var id = parsed.id;
  var isSeries = parsed.type === "tvshows" || parsed.type === "animes" || parsed.type === "novels";

  function resolvePostId(postId) {
    var playerUrl = BASE_API + "/player?postId=" + encodeURIComponent(postId) + "&demo=0";
    fetchJson(playerUrl, {}, function (err, data) {
      if (err) return cb(err);
      var embeds = (data && data.data && Array.isArray(data.data.embeds)) ? data.data.embeds : [];
      if (!embeds.length) return cb(new Error("No disponible temporalmente (sin señal de video activa)"));
      var usable = embeds.filter(function (em) {
        return em && em.url && em.url.indexOf("embed.html?v=1") === -1;
      });
      if (!usable.length) return cb(new Error("No disponible temporalmente (sin señal de video activa)"));
      usable.sort(function (a, b) {
        var pa = /vimeos\.net|videoapp\.zip/i.test(a.url || "");
        var pb = /vimeos\.net|videoapp\.zip/i.test(b.url || "");
        return pa && !pb ? -1 : !pa && pb ? 1 : 0;
      });

      function tryIndex(idx) {
        if (idx >= usable.length) return cb(new Error("No disponible temporalmente (sin señal de video activa)"));
        var u = usable[idx].url || "";
        function extractFromVimeos(vimeosUrl) {
          fetchText(vimeosUrl, { Referer: "https://lamovie.org/" }, function (e2, st, html) {
            if (e2 || !html) return tryIndex(idx + 1);
            var unpacked = unpackDeanEdwards(html);
            var sourceText = unpacked || html;
            var m = sourceText.match(/file:\s*["'](https?:\/\/[^"']+\.m3u8[^"']*)["']/) ||
                    sourceText.match(/["'](https?:\/\/[^"'\s]+\.m3u8(?:\?[^"'\s]*)?)["']/i);
            var refOrigin = "https://vimeos.net/";
            try { var pu = urlmod.parse(vimeosUrl); if (pu && pu.protocol && pu.host) refOrigin = pu.protocol + "//" + pu.host + "/"; } catch (_) {}
            if (m && m[1]) {
              return cb(null, {
                url: m[1].replace(/\\\//g, "/"),
                mime: "application/vnd.apple.mpegurl",
                headers: { Referer: refOrigin, "User-Agent": USER_AGENT },
                subtitles: extractSubtitles(sourceText),
                duration: 0,
                isHls: true,
                source: "moviezone"
              });
            }
            var mp4m = sourceText.match(/file:\s*["'](https?:\/\/[^"']+\.mp4[^"']*)["']/i);
            if (mp4m && mp4m[1]) {
              return cb(null, {
                url: mp4m[1].replace(/\\\//g, "/"),
                mime: "video/mp4",
                headers: { Referer: refOrigin, "User-Agent": USER_AGENT },
                subtitles: extractSubtitles(sourceText),
                duration: 0,
                isHls: false,
                source: "moviezone"
              });
            }
            tryIndex(idx + 1);
          });
        }
        if (u.indexOf("videoapp.zip") !== -1) {
          fetchText(u, { Referer: "https://lamovie.org/" }, function (e1, st, html) {
            if (e1 || !html) return tryIndex(idx + 1);
            var im = html.match(/<iframe[^>]+src=["'](https?:\/\/[^"']+)["']/i);
            if (im && im[1]) return extractFromVimeos(im[1]);
            tryIndex(idx + 1);
          });
        } else if (/^https?:\/\//i.test(u)) {
          extractFromVimeos(u);
        } else {
          tryIndex(idx + 1);
        }
      }
      tryIndex(0);
    });
  }

  if (isSeries) {
    var epUrl = BASE_API + "/single/episodes/list?_id=" + encodeURIComponent(id) + "&season=1&page=1&postsPerPage=1";
    fetchJson(epUrl, {}, function (err, data) {
      if (!err && data && data.data && Array.isArray(data.data.posts) && data.data.posts[0] && data.data.posts[0]._id) {
        return resolvePostId(data.data.posts[0]._id);
      }
      resolvePostId(id);
    });
  } else {
    resolvePostId(id);
  }
}

function browse(opts, cb) {
  opts = opts || {};
  var q = String(opts.query || "").trim();
  if (q) {
    return search(q, opts.page || 1, function (err, res) {
      if (err) return cb(err);
      var list = (res && res.items) || [];
      cb(null, { items: list, page: 1, lastPage: 1, total: list.length, postType: opts.postType || "all" });
    });
  }
  var pt = String(opts.postType || "movies").toLowerCase();
  if (pt === "kids") {
    var kPage = Math.max(1, parseInt(opts.page, 10) || 1);
    var kKey = "browse:kids:" + kPage;
    var kCached = getCache(kKey);
    if (kCached) return cb(null, kCached);
    var kidTerms = ["animacion", "disney", "pixar", "lego", "pokemon", "mario", "aventura", "familia", "infantil", "dreamworks", "minions", "sonic", "bob esponja", "toy story", "shrek", "spider"];
    var startIdx = ((kPage - 1) * 4) % kidTerms.length;
    var sliceTerms = kidTerms.slice(startIdx, startIdx + 4);
    var specs = sliceTerms.map(function (term) {
      return {
        endpoint: BASE_API + "/search?q=" + encodeURIComponent(term) + "&postType=movies",
        postType: "movies",
        category: "infantil",
        row: "Kids · " + term,
        genres: ["Animación", "Infantil", "Familia"]
      };
    });
    specs.push({
      postType: "animes",
      orderBy: "views",
      page: kPage,
      perPage: 24,
      category: "infantil",
      row: "Kids · Series Animadas",
      genres: ["Animación", "Infantil"]
    });
    return fetchListingBatch(specs, function (err, items) {
      if (err) return cb(err);
      var safeItems = (items || []).filter(isSafeForKids);
      var out = { items: safeItems, page: kPage, lastPage: 4, total: Math.max(safeItems.length * 4, 160), postType: "kids", orderBy: "ID" };
      setCache(kKey, out);
      cb(null, out);
    });
  }
  if (["movies", "tvshows", "animes", "novels"].indexOf(pt) === -1) pt = "movies";
  var orderBy = String(opts.orderBy || "ID");
  if (["ID", "views", "rating"].indexOf(orderBy) === -1) orderBy = "ID";
  var page = Math.max(1, parseInt(opts.page, 10) || 1);
  var perPage = Math.max(12, Math.min(60, parseInt(opts.perPage, 10) || 36));
  var key = "browse:" + pt + ":" + orderBy + ":" + page + ":" + perPage;
  var cached = getCache(key);
  if (cached) return cb(null, cached);

  var ep = BASE_API + "/listing/movies?page=" + page + "&orderBy=" + orderBy + "&order=desc&postType=" + pt + "&postsPerPage=" + perPage;
  fetchJson(ep, {}, function (err, data) {
    if (err) return cb(err);
    var posts = (data && data.data && Array.isArray(data.data.posts)) ? data.data.posts : [];
    var pag = (data && data.data && data.data.pagination) || {};
    var cat = pt === "tvshows" ? "serie" : pt === "animes" ? "anime" : pt === "novels" ? "novela" : "pelicula";
    var items = [];
    for (var i = 0; i < posts.length; i++) {
      var it = toCatalogItem(posts[i], cat, "Catálogo completo");
      if (it && it.id) items.push(it);
    }
    var out = {
      items: items,
      page: Number(pag.current_page || page),
      lastPage: Number(pag.last_page || page),
      total: Number(pag.total || items.length),
      postType: pt,
      orderBy: orderBy
    };
    setCache(key, out);
    cb(null, out);
  });
}

function episodes(contentId, seasonNum, cb) {
  var parsed = parseId(contentId);
  var id = parsed.id;
  var season = Math.max(1, parseInt(seasonNum, 10) || 1);
  var key = "eps:" + id + ":s" + season;
  var cached = getCache(key);
  if (cached) return cb(null, cached);
  var epUrl = BASE_API + "/single/episodes/list?_id=" + encodeURIComponent(id) + "&season=" + season + "&page=1&postsPerPage=100";
  fetchJson(epUrl, {}, function (err, data) {
    if (err) return cb(err);
    var box = data && data.data;
    var posts = (box && Array.isArray(box.posts)) ? box.posts : [];
    var rawSeasons = (box && Array.isArray(box.seasons)) ? box.seasons : [1];
    var seasons = [];
    for (var i = 0; i < rawSeasons.length; i++) {
      var sn = parseInt(rawSeasons[i], 10);
      if (!isNaN(sn) && seasons.indexOf(sn) === -1) seasons.push(sn);
    }
    if (!seasons.length) seasons.push(1);
    seasons.sort(function (a, b) { return a - b; });
    var eps = [];
    for (var j = 0; j < posts.length; j++) {
      var ep = posts[j];
      if (!ep || !ep._id) continue;
      var num = ep.episode_number || (j + 1);
      var pic = (ep.images && ep.images.still) ? resolveImageUrl(ep.images.still) : "";
      eps.push({
        id: "mz_ep_" + ep._id,
        title: ep.title || ("Episodio " + num),
        number: num,
        season: season,
        duration: ep.runtime ? (String(ep.runtime) + " min") : "",
        picture: pic
      });
    }
    var out = { seasons: seasons, episodes: eps, season: season };
    setCache(key, out);
    cb(null, out);
  });
}

module.exports = {
  home: home,
  search: search,
  browse: browse,
  episodes: episodes,
  detail: detail,
  resolve: resolve,
  isSafeForKids: isSafeForKids,
  isMovieZoneId: function (id) { return typeof id === "string" && id.indexOf("mz_") === 0; }
};
