"use strict";

/*
 * DLNA / UPnP MediaRenderer support for the Windows desktop port.
 * The media source is intentionally restricted to the app's own loopback
 * proxy/relay. A short-lived LAN bridge then exposes it to one discovered TV.
 */
const dgram = require("node:dgram");
const http = require("node:http");
const https = require("node:https");
const os = require("node:os");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { URL } = require("node:url");

const SSDP_GROUP = "239.255.255.250";
const SSDP_PORT = 1900;
const AVTRANSPORT = "urn:schemas-upnp-org:service:AVTransport:1";

function headerValue(raw, name) {
  const line = String(raw || "").split(/\r?\n/).find(x => x.slice(0, name.length + 1).toLowerCase() === (name + ":").toLowerCase());
  return line ? line.slice(name.length + 1).trim() : "";
}
function xmlText(xml, tag) {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp("<" + escaped + "(?:\\s[^>]*)?>([\\s\\S]*?)<\\/" + escaped + ">", "i").exec(String(xml || ""));
  return match ? match[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").trim() : "";
}
function ipToInt(ip) {
  const p = String(ip || "").split(".").map(Number);
  if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return 0;
  return (((p[0] << 24) >>> 0) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
}
function getLanAddress(targetIp) {
  const target = ipToInt(targetIp);
  const candidates = [];
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const item of entries || []) {
      if (!item || item.internal || (item.family !== "IPv4" && item.family !== 4)) continue;
      const address = item.address;
      const netmask = item.netmask || "255.255.255.0";
      const mask = ipToInt(netmask);
      const local = ipToInt(address);
      if (!local || !mask) continue;
      const privateIp = /^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\./.test(address);
      candidates.push({ address, sameSubnet: !!target && (local & mask) === (target & mask), privateIp });
    }
  }
  candidates.sort((a, b) => Number(b.sameSubnet) - Number(a.sameSubnet) || Number(b.privateIp) - Number(a.privateIp));
  return candidates.length ? candidates[0].address : "";
}
function escapeXml(value) {
  return String(value == null ? "" : value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\"/g, "&quot;").replace(/'/g, "&apos;");
}
function httpRequest(urlValue, options, body) {
  const url = new URL(urlValue);
  const transport = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = transport.request(url, options || {}, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => resolve({ statusCode: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.setTimeout(7000, () => req.destroy(new Error("Tiempo de espera agotado al contactar el televisor")));
    if (body) req.write(body);
    req.end();
  });
}

class DesktopDlna {
  constructor(options) {
    options = options || {};
    this.log = typeof options.log === "function" ? options.log : function () {};
    this.ffmpegPath = options.ffmpegPath || "";
    this.devices = new Map();
    this.streams = new Map();
    this.server = null;
    this.port = 0;
    this.activeStreamId = "";
  }

  async discover() {
    const found = new Map();
    const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
    const targets = [AVTRANSPORT, "urn:schemas-upnp-org:device:MediaRenderer:1", "ssdp:all"];
    const messageFor = st => Buffer.from(
      "M-SEARCH * HTTP/1.1\r\n" +
      "HOST: " + SSDP_GROUP + ":" + SSDP_PORT + "\r\n" +
      'MAN: "ssdp:discover"\r\n' +
      "MX: 2\r\n" +
      "ST: " + st + "\r\n\r\n",
      "ascii"
    );

    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = err => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { socket.close(); } catch (_) {}
        err ? reject(err) : resolve();
      };
      const timer = setTimeout(() => finish(), 3200);
      socket.on("error", finish);
      socket.on("message", (buffer, remote) => {
        const raw = buffer.toString("utf8");
        const location = headerValue(raw, "LOCATION");
        if (!/^https?:\/\//i.test(location)) return;
        const key = location.toLowerCase();
        if (!found.has(key)) found.set(key, { location, address: remote.address, usn: headerValue(raw, "USN"), st: headerValue(raw, "ST") });
      });
      socket.bind(0, "0.0.0.0", () => {
        try {
          socket.setMulticastTTL(2);
          for (const st of targets) socket.send(messageFor(st), SSDP_PORT, SSDP_GROUP, err => { if (err) this.log("SSDP send", err.message); });
        } catch (err) {
          finish(err);
        }
      });
    });

    const results = await Promise.all(Array.from(found.values()).slice(0, 30).map(item => this.readRenderer(item)));
    this.devices.clear();
    for (const device of results.filter(Boolean)) this.devices.set(device.id, device);
    return Array.from(this.devices.values()).map(device => ({
      id: device.id,
      name: device.name,
      manufacturer: device.manufacturer,
      model: device.model,
      address: device.address,
      service: "DLNA / UPnP AVTransport"
    }));
  }

  async readRenderer(item) {
    try {
      const descriptionUrl = new URL(item.location);
      const discoveredHost = String(item.address || "").toLowerCase();
      const locationHost = descriptionUrl.hostname.toLowerCase();
      if (locationHost !== discoveredHost && !locationHost.endsWith(".local")) return null;
      const response = await httpRequest(item.location, { method: "GET", headers: { Accept: "text/xml, application/xml" } });
      if (response.statusCode < 200 || response.statusCode >= 300) return null;
      const xml = response.body;
      const allowedHosts = [descriptionUrl.hostname, discoveredHost];
      const base = xmlText(xml, "URLBase") || item.location;
      const baseUrl = new URL(base, descriptionUrl);
      const isDeviceHost = host => allowedHosts.indexOf(String(host || "").toLowerCase()) >= 0 || String(host || "").toLowerCase().endsWith(".local");
      if (!/^https?:$/.test(baseUrl.protocol) || !isDeviceHost(baseUrl.hostname)) return null;
      const serviceBlocks = xml.match(/<service\b[\s\S]*?<\/service>/gi) || [];
      let avService = null;
      for (const block of serviceBlocks) {
        const serviceType = xmlText(block, "serviceType");
        if (/AVTransport:\d+/i.test(serviceType)) {
          avService = { serviceType, controlURL: xmlText(block, "controlURL") };
          break;
        }
      }
      if (!avService || !avService.controlURL) return null;
      const control = new URL(avService.controlURL, baseUrl);
      if (!/^https?:$/.test(control.protocol) || !isDeviceHost(control.hostname)) return null;
      const controlUrl = control.toString();
      const udn = xmlText(xml, "UDN") || item.usn || item.location;
      const id = crypto.createHash("sha256").update(udn + "|" + item.location).digest("hex").slice(0, 24);
      return {
        id,
        name: xmlText(xml, "friendlyName") || "Televisor DLNA",
        manufacturer: xmlText(xml, "manufacturer"),
        model: xmlText(xml, "modelName"),
        address: item.address,
        location: item.location,
        udn,
        serviceType: avService.serviceType,
        controlURL: controlUrl
      };
    } catch (err) {
      this.log("DLNA description", item.location, err.message || err);
      return null;
    }
  }

  validateSource(sourceUrl) {
    let parsed;
    try { parsed = new URL(String(sourceUrl || "")); }
    catch (_) { throw new Error("No se recibió una dirección de reproducción válida."); }
    const allowedHost = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]" || parsed.hostname === "::1";
    const allowedPath = /^\/(?:media\/|hls\/|s\/|t\/)/.test(parsed.pathname);
    if (parsed.protocol !== "http:" || !allowedHost || !allowedPath) {
      throw new Error("La transmisión solo puede compartir streams abiertos por el motor local de Xuper.");
    }
    return parsed.toString();
  }

  async ensureBridge() {
    if (this.server && this.port) return;
    const server = http.createServer((req, res) => this.handleBridgeRequest(req, res));
    server.on("clientError", (_err, socket) => { try { socket.end("HTTP/1.1 400 Bad Request\r\n\r\n"); } catch (_) {} });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "0.0.0.0", () => {
        server.removeListener("error", reject);
        this.server = server;
        this.port = server.address().port;
        resolve();
      });
    });
  }

  async cast(args) {
    args = args || {};
    const device = this.devices.get(String(args.deviceId || ""));
    if (!device) throw new Error("El televisor ya no aparece en la lista. Busca dispositivos nuevamente.");
    const playback = args.playback || {};
    const sourceUrl = this.validateSource(playback.url);
    if (!this.ffmpegPath) throw new Error("No se encontró FFmpeg. Reinstala Xuper TV PC para habilitar la transmisión DLNA.");
    await this.stop(false);
    await this.ensureBridge();

    const streamId = crypto.randomBytes(16).toString("hex");
    const lanAddress = getLanAddress(device.address);
    if (!lanAddress) throw new Error("No pude identificar la dirección de red local para alcanzar el televisor.");
    this.streams.set(streamId, {
      id: streamId,
      sourceUrl,
      title: String(playback.title || "Xuper TV").slice(0, 160),
      isLive: !!playback.isLive,
      allowedClientIp: device.address || "",
      process: null,
      response: null,
      startedAt: Date.now()
    });
    this.activeStreamId = streamId;
    const mediaUrl = "http://" + lanAddress + ":" + this.port + "/stream/" + streamId + "/live.ts";

    try {
      await this.soap(device, "SetAVTransportURI",
        "<InstanceID>0</InstanceID>" +
        "<CurrentURI>" + escapeXml(mediaUrl) + "</CurrentURI>" +
        "<CurrentURIMetaData>" + escapeXml(this.didlMetadata(mediaUrl, playback.title || "Xuper TV")) + "</CurrentURIMetaData>"
      );
      await this.soap(device, "Play", "<InstanceID>0</InstanceID><Speed>1</Speed>");
      this.log("DLNA cast", device.name, mediaUrl);
      return { ok: true, device: device.name, url: mediaUrl, format: "MPEG-TS bridge (video copy + audio AAC)" };
    } catch (err) {
      this.cleanupStream(streamId);
      this.activeStreamId = "";
      throw new Error("El televisor rechazó la reproducción DLNA: " + (err.message || err));
    }
  }

  didlMetadata(mediaUrl, title) {
    const didl =
      '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" ' +
      'xmlns:dc="http://purl.org/dc/elements/1.1/" ' +
      'xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">' +
      '<item id="0" parentID="0" restricted="1">' +
      '<dc:title>' + escapeXml(title || "Xuper TV") + '</dc:title>' +
      '<upnp:class>object.item.videoItem</upnp:class>' +
      '<res protocolInfo="http-get:*:video/mpeg:*">' + escapeXml(mediaUrl) + '</res>' +
      '</item></DIDL-Lite>';
    return didl;
  }

  soap(device, action, innerXml) {
    const serviceType = device.serviceType || AVTRANSPORT;
    const body =
      '<?xml version="1.0" encoding="utf-8"?>' +
      '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
      '<s:Body><u:' + action + ' xmlns:u="' + escapeXml(serviceType) + '">' +
      innerXml +
      '</u:' + action + '></s:Body></s:Envelope>';
    return httpRequest(device.controlURL, {
      method: "POST",
      headers: {
        "Content-Type": 'text/xml; charset="utf-8"',
        SOAPAction: '"' + serviceType + "#" + action + '"',
        "Content-Length": Buffer.byteLength(body),
        Connection: "close"
      }
    }, body).then(result => {
      if (result.statusCode < 200 || result.statusCode >= 300 || /<s:Fault\b|<Fault\b/i.test(result.body)) {
        const code = xmlText(result.body, "errorCode");
        const description = xmlText(result.body, "errorDescription");
        throw new Error(description || code || ("HTTP " + result.statusCode));
      }
      return result;
    });
  }

  async stop(sendStop) {
    const id = this.activeStreamId;
    if (!id) return { ok: true };
    const stream = this.streams.get(id);
    const device = this._lastDevice;
    if (sendStop && device) {
      try { await this.soap(device, "Stop", "<InstanceID>0</InstanceID>"); } catch (err) { this.log("DLNA Stop", err.message || err); }
    }
    this.cleanupStream(id);
    this.activeStreamId = "";
    this._lastDevice = null;
    if (stream) this.log("DLNA stream stopped", stream.title);
    return { ok: true };
  }

  cleanupStream(id) {
    const stream = this.streams.get(id);
    if (!stream) return;
    if (stream.process) {
      try { stream.process.stdout && stream.process.stdout.unpipe(); } catch (_) {}
      try { stream.process.kill(); } catch (_) {}
    }
    if (stream.response && !stream.response.writableEnded) {
      try { stream.response.end(); } catch (_) {}
    }
    this.streams.delete(id);
  }

  handleBridgeRequest(req, res) {
    const match = /^\/stream\/([a-f0-9]{32})\/live\.ts$/.exec(new URL(req.url, "http://127.0.0.1").pathname);
    if (!match || (req.method !== "GET" && req.method !== "HEAD")) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", Connection: "close" });
      return res.end("Not found");
    }
    const stream = this.streams.get(match[1]);
    if (!stream) {
      res.writeHead(410, { "Content-Type": "text/plain; charset=utf-8", Connection: "close" });
      return res.end("Stream expired");
    }
    const remoteIp = String((req.socket && req.socket.remoteAddress) || "").replace(/^::ffff:/, "");
    const allowedIp = String(stream.allowedClientIp || "").replace(/^::ffff:/, "");
    if (allowedIp && remoteIp && remoteIp !== allowedIp && remoteIp !== "127.0.0.1" && remoteIp !== "::1") {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", Connection: "close" });
      return res.end("This stream is reserved for the discovered DLNA renderer");
    }
    const headers = {
      "Content-Type": "video/mpeg",
      "Cache-Control": "no-store, no-cache, must-revalidate",
      Pragma: "no-cache",
      Connection: "close",
      "transferMode.dlna.org": "Streaming",
      "contentFeatures.dlna.org": "DLNA.ORG_OP=00;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000"
    };
    if (req.method === "HEAD") {
      res.writeHead(200, headers);
      return res.end();
    }
    if (stream.process) {
      res.writeHead(409, { "Content-Type": "text/plain; charset=utf-8", Connection: "close" });
      return res.end("This stream is already being delivered");
    }
    let ffmpeg;
    try {
      ffmpeg = spawn(this.ffmpegPath, [
        "-hide_banner", "-loglevel", "warning", "-nostdin",
        "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "4",
        "-i", stream.sourceUrl,
        "-map", "0:v:0", "-map", "0:a:0?", "-sn", "-dn",
        "-c:v", "copy", "-c:a", "aac", "-b:a", "160k", "-ac", "2",
        "-f", "mpegts", "-mpegts_flags", "+resend_headers+initial_discontinuity", "pipe:1"
      ], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("No se pudo iniciar FFmpeg: " + (err.message || err));
    }
    stream.process = ffmpeg;
    stream.response = res;
    let sentData = false;
    ffmpeg.stderr.on("data", data => {
      const message = data.toString("utf8").trim();
      if (message) this.log("DLNA FFmpeg", message.slice(0, 600));
    });
    ffmpeg.stdout.on("data", data => {
      if (!sentData) {
        sentData = true;
        if (!res.headersSent) res.writeHead(200, headers);
      }
      if (!res.destroyed && !res.write(data)) ffmpeg.stdout.pause();
    });
    res.on("drain", () => {
      if (stream.process === ffmpeg && ffmpeg.stdout && !ffmpeg.stdout.destroyed) ffmpeg.stdout.resume();
    });
    ffmpeg.on("error", err => {
      this.log("DLNA FFmpeg spawn", err.message || err);
      if (!res.headersSent) res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
      if (!res.destroyed) res.end("No se pudo iniciar la conversión de audio/vídeo.");
      if (stream.process === ffmpeg) stream.process = null;
      if (stream.response === res) stream.response = null;
    });
    ffmpeg.on("close", code => {
      if (stream.process === ffmpeg) stream.process = null;
      if (stream.response === res) stream.response = null;
      if (!res.destroyed && !res.writableEnded) {
        if (!sentData && !res.headersSent) res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(code && !sentData ? "FFmpeg terminó con error (código " + code + ")." : undefined);
      }
    });
    res.on("close", () => {
      if (stream.process === ffmpeg) {
        try { ffmpeg.kill(); } catch (_) {}
        stream.process = null;
      }
      if (stream.response === res) stream.response = null;
    });
  }

  async castWithDevice(args) {
    const result = await this.cast(args);
    this._lastDevice = this.devices.get(String(args.deviceId || "")) || null;
    return result;
  }

  async shutdown() {
    try { await this.stop(true); } catch (_) {}
    for (const id of Array.from(this.streams.keys())) this.cleanupStream(id);
    if (this.server) {
      const server = this.server;
      this.server = null;
      this.port = 0;
      await new Promise(resolve => { try { server.close(resolve); } catch (_) { resolve(); } });
    }
  }
}

module.exports = DesktopDlna;
