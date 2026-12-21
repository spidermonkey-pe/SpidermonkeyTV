"use strict";
const { app, BrowserWindow, dialog, shell, ipcMain, screen, powerSaveBlocker } = require("electron");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const http = require("node:http");
const APP_PKG = require("./package.json");
const APP_DISPLAY_VERSION = String((APP_PKG && (APP_PKG.pcVersion || APP_PKG.version)) || "3.1.8");
try {
  if (os.constants && os.constants.priority && typeof os.setPriority === "function") {
    os.setPriority(process.pid, os.constants.priority.PRIORITY_ABOVE_NORMAL);
  }
} catch (_) {}

const VALID_VIDEO_PROFILES = ["auto", "nvidia", "amd_intel", "opengl", "low_end"];
const gpuProfilePath = path.join(app.getPath("userData"), "gpu-profile.json");
function readVideoProfile() {
  try {
    const raw = JSON.parse(fs.readFileSync(gpuProfilePath, "utf8"));
    const p = String(raw && raw.profile || "nvidia").trim();
    if (VALID_VIDEO_PROFILES.includes(p)) return p;
  } catch (_) {}
  return "nvidia";
}
function writeVideoProfile(profile) {
  const safe = VALID_VIDEO_PROFILES.includes(profile) ? profile : "auto";
  try {
    fs.mkdirSync(path.dirname(gpuProfilePath), { recursive: true });
    fs.writeFileSync(gpuProfilePath, JSON.stringify({ profile: safe, updatedAt: Date.now() }, null, 2), "utf8");
  } catch (_) {}
  return safe;
}

const activeVideoProfile = readVideoProfile();
if (activeVideoProfile === "nvidia") {
  app.commandLine.appendSwitch("use-angle", "d3d11");
  app.commandLine.appendSwitch("enable-gpu-compositing");
  app.commandLine.appendSwitch("disable-accelerated-video-decode");
} else if (activeVideoProfile === "amd_intel") {
  app.commandLine.appendSwitch("use-angle", "d3d11");
  app.commandLine.appendSwitch("enable-gpu-compositing");
  app.commandLine.appendSwitch("enable-accelerated-video-decode");
  app.commandLine.appendSwitch("enable-features", "D3D11VideoDecoder");
} else if (activeVideoProfile === "opengl") {
  app.commandLine.appendSwitch("use-angle", "gl");
  app.commandLine.appendSwitch("enable-gpu-compositing");
  app.commandLine.appendSwitch("enable-accelerated-video-decode");
} else if (activeVideoProfile === "low_end") {
  app.commandLine.appendSwitch("disable-accelerated-video-decode");
  app.commandLine.appendSwitch("disable-gpu-vsync");
  app.commandLine.appendSwitch("use-angle", "swiftshader");
} else {
  app.commandLine.appendSwitch("use-angle", "d3d11");
  app.commandLine.appendSwitch("enable-gpu-compositing");
  app.commandLine.appendSwitch("enable-accelerated-video-decode");
  app.commandLine.appendSwitch("enable-features", "D3D11VideoDecoder,MediaFoundationVideoDecoder");
}
app.commandLine.appendSwitch("disk-cache-size", "268435456");
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();
else {
  let mainWindow = null;
  let desktopService = null;
  let quitting = false;
  let exitConfirmed = false;
  let rendererReady = false;
  let dlnaController = null;
  let powerSaveBlockerId = null;
  const userDataDir = app.getPath("userData");
  fs.mkdirSync(userDataDir, { recursive: true });
  const logPath = path.join(userDataDir, "desktop.log");
  const windowConfigPath = path.join(userDataDir, "window-settings.json");
  let windowSaveTimer = null;

  function readWindowConfig() {
    try {
      const value = JSON.parse(fs.readFileSync(windowConfigPath, "utf8"));
      return {
        width: Number(value.width) || 1600,
        height: Number(value.height) || 900,
        maximized: value.maximized !== false
      };
    } catch (_) {
      return { width: 1600, height: 900, maximized: true };
    }
  }
  let windowConfig = readWindowConfig();
  function saveWindowConfig(patch) {
    windowConfig = Object.assign({}, windowConfig, patch || {});
    try { fs.writeFileSync(windowConfigPath, JSON.stringify(windowConfig, null, 2), "utf8"); }
    catch (e) { log("No se pudo guardar ventana:", e.message); }
  }
  function saveCurrentWindowBounds() {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMaximized() || mainWindow.isFullScreen()) return;
    const bounds = mainWindow.getBounds();
    saveWindowConfig({ width: bounds.width, height: bounds.height, maximized: false });
  }
  function log() {
    const line = "[SpiderMonkeyTV-PC] " + Array.from(arguments).map(x => String(x && x.stack || x)).join(" ") + "\n";
    try { fs.appendFile(logPath, line, "utf8", () => {}); } catch (_) {}
    try { console.log(line.trim()); } catch (_) {}
  }

  process.env.XUPER_USERDATA_DIR = userDataDir;
  process.env.XUPER_SERVICE_PORT = process.env.XUPER_SERVICE_PORT || "8915";
  process.env.XUPER_RELAY_PORT = process.env.XUPER_RELAY_PORT || "8795";
  if (!process.env.XUPER_FFMPEG_PATH) {
    try {
      const ffmpegPath = require("ffmpeg-static");
      if (ffmpegPath && fs.existsSync(ffmpegPath)) process.env.XUPER_FFMPEG_PATH = ffmpegPath;
    } catch (_) {}
  }
  process.on("uncaughtException", err => log("uncaughtException", err));
  process.on("unhandledRejection", err => log("unhandledRejection", err));

  function waitForService(timeoutMs) {
    const started = Date.now();
    return new Promise((resolve, reject) => {
      function check() {
        const req = http.get("http://127.0.0.1:" + process.env.XUPER_SERVICE_PORT + "/ping?q=%7B%7D", res => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", chunk => (body += chunk));
          res.on("end", () => {
            try {
              const value = JSON.parse(body);
              if (value && value.returnValue) return resolve(value);
            } catch (_) {}
            retry();
          });
        });
        req.on("error", retry);
        req.setTimeout(900, () => req.destroy());
      }
      function retry() {
        if (Date.now() - started > timeoutMs) {
          return reject(new Error("El servicio local 3.1.96 no inició en el puerto " + process.env.XUPER_SERVICE_PORT));
        }
        setTimeout(check, 250);
      }
      check();
    });
  }

  async function createWindow() {
    const savedWidth = Math.max(960, Math.min(7680, Number(windowConfig.width) || 1600));
    const savedHeight = Math.max(540, Math.min(4320, Number(windowConfig.height) || 900));
    mainWindow = new BrowserWindow({
      width: savedWidth,
      height: savedHeight,
      minWidth: 960,
      minHeight: 540,
      resizable: true,
      maximizable: true,
      show: false,
      backgroundColor: "#000000",
      title: "SpiderMonkey TV",
      autoHideMenuBar: true,
      icon: path.join(__dirname, "build", "icon.ico"),
      webPreferences: {
        preload: path.join(__dirname, "preload.js"),
        additionalArguments: ["--sm-app-version=" + APP_DISPLAY_VERSION],
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true
      }
    });
    mainWindow.webContents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown") return;
      const ctrlEnter = !!input.control && input.key === "Enter";
      if (input.key === "F11" || ctrlEnter) {
        event.preventDefault();
        mainWindow.setFullScreen(!mainWindow.isFullScreen());
      }
    });
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:/i.test(url)) shell.openExternal(url).catch(err => log("openExternal", err));
      return { action: "deny" };
    });
    mainWindow.webContents.on("will-navigate", (event, url) => {
      if (!url.startsWith("file://")) event.preventDefault();
    });
    let shown = false;
    function revealWindow(reason) {
      if (shown || !mainWindow || mainWindow.isDestroyed()) return;
      shown = true;
      log("mostrando ventana (" + reason + ")");
      if (windowConfig.maximized !== false) mainWindow.maximize();
      else mainWindow.center();
      mainWindow.show();
      mainWindow.focus();
    }
    mainWindow.once("ready-to-show", () => revealWindow("ready-to-show"));
    mainWindow.webContents.once("dom-ready", () => {
      rendererReady = true;
      log("dom-ready");
      revealWindow("dom-ready");
    });
    mainWindow.webContents.on("did-finish-load", () => {
      rendererReady = true;
      log("did-finish-load");
      revealWindow("did-finish-load");
    });
    mainWindow.webContents.on("did-fail-load", (_e, code, desc, url) => {
      log("did-fail-load", code, desc, url);
      revealWindow("did-fail-load");
    });
    mainWindow.webContents.on("render-process-gone", (_e, details) => { rendererReady = false; log("render-process-gone", details && details.reason); });
    mainWindow.webContents.on("console-message", (_e, level, message, line, sourceId) => {
      if (level >= 2 && !/passive event listener/i.test(String(message || ""))) {
        log("renderer[" + level + "]", message, sourceId + ":" + line);
      }
    });
    mainWindow.on("resize", () => {
      if (windowSaveTimer) clearTimeout(windowSaveTimer);
      windowSaveTimer = setTimeout(saveCurrentWindowBounds, 350);
    });
    mainWindow.on("maximize", () => saveWindowConfig({ maximized: true }));
    mainWindow.on("unmaximize", () => saveWindowConfig({ maximized: false }));
    mainWindow.on("enter-full-screen", () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("xuper:window:fullscreen-changed", true);
      }
    });
    mainWindow.on("leave-full-screen", () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("xuper:window:fullscreen-changed", false);
      }
    });
    mainWindow.on("close", (event) => {
      saveCurrentWindowBounds();
      if (exitConfirmed) return;
      event.preventDefault();
      if (rendererReady && mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
        mainWindow.webContents.send("xuper:app:confirm-quit");
        return;
      }
      dialog.showMessageBox(mainWindow, {
        type: "question",
        title: "Salir de SpiderMonkey TV",
        message: "¿Seguro que quieres salir de SpiderMonkey TV?",
        detail: "La aplicación se cerrará y se detendrán los servicios (DLNA y servicio local).",
        buttons: ["Salir", "Cancelar"],
        defaultId: 1,
        cancelId: 1
      }).then((result) => {
        if (result.response === 0) {
          exitConfirmed = true;
          mainWindow.close();
        }
      }).catch(() => {});
    });
    mainWindow.on("closed", () => { rendererReady = false; mainWindow = null; });
    const fallbackReveal = setTimeout(() => revealWindow("timeout-fallback"), 2500);
    mainWindow.once("show", () => clearTimeout(fallbackReveal));
    mainWindow.loadFile(path.join(__dirname, "ui", "index.html")).catch(err => {
      log("loadFile error", err);
      revealWindow("loadFile-error");
    });
  }

  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    try {
      const ffmpegPath = process.env.XUPER_FFMPEG_PATH || "";
      dlnaController = new (require("./desktop-dlna"))({ log, ffmpegPath });
      ipcMain.handle("xuper:dlna:discover", async event => {
        if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("No autorizado");
        return dlnaController.discover();
      });
      ipcMain.handle("xuper:dlna:cast", async (event, payload) => {
        if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("No autorizado");
        return dlnaController.castWithDevice(payload || {});
      });
      ipcMain.handle("xuper:dlna:stop", async event => {
        if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("No autorizado");
        return dlnaController.stop(true);
      });
      ipcMain.handle("xuper:window:toggle-fullscreen", event => {
        if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("No autorizado");
        const next = !mainWindow.isFullScreen();
        mainWindow.setFullScreen(next);
        return next;
      });
      ipcMain.handle("xuper:window:is-fullscreen", event => {
        if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("No autorizado");
        return !!mainWindow.isFullScreen();
      });
      ipcMain.handle("xuper:window:get-info", event => {
        if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("No autorizado");
        const bounds = mainWindow.getBounds();
        const work = screen.getDisplayMatching(bounds).workAreaSize;
        return {
          width: bounds.width, height: bounds.height,
          maximized: mainWindow.isMaximized(), fullscreen: mainWindow.isFullScreen(),
          workAreaWidth: work.width, workAreaHeight: work.height,
          maxWidth: Math.max(960, work.width - 24), maxHeight: Math.max(540, work.height - 32)
        };
      });
      ipcMain.handle("xuper:window:set-size", (event, payload) => {
        if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("No autorizado");
        const width = Math.round(Number(payload && payload.width));
        const height = Math.round(Number(payload && payload.height));
        if (!Number.isFinite(width) || !Number.isFinite(height) || width < 960 || height < 540) return { ok: false };
        if (mainWindow.isFullScreen()) mainWindow.setFullScreen(false);
        if (mainWindow.isMaximized()) mainWindow.unmaximize();
        mainWindow.setSize(width, height);
        mainWindow.center();
        saveWindowConfig({ width, height, maximized: false });
        return { ok: true, width, height };
      });
      ipcMain.handle("xuper:window:maximize", event => {
        if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("No autorizado");
        if (mainWindow.isFullScreen()) mainWindow.setFullScreen(false);
        mainWindow.maximize();
        saveWindowConfig({ maximized: true });
        return { ok: true };
      });
      ipcMain.handle("xuper:video-profile:get", event => {
        if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("No autorizado");
        return { active: activeVideoProfile, saved: readVideoProfile() };
      });
      ipcMain.handle("xuper:video-profile:set", (event, payload) => {
        if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("No autorizado");
        const saved = writeVideoProfile(payload && payload.profile);
        return { ok: true, active: activeVideoProfile, saved, needsRestart: saved !== activeVideoProfile };
      });
      ipcMain.handle("xuper:app:relaunch", event => {
        if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("No autorizado");
        quitting = true;
        try { if (powerSaveBlockerId !== null && powerSaveBlocker.isStarted(powerSaveBlockerId)) powerSaveBlocker.stop(powerSaveBlockerId); } catch (_) {}
        try { dlnaController && dlnaController.shutdown && dlnaController.shutdown(); } catch (_) {}
        try { desktopService && desktopService.shutdown && desktopService.shutdown(); } catch (_) {}
        app.relaunch();
        app.exit(0);
        return { ok: true };
      });
      ipcMain.handle("xuper:app:confirm-quit-ok", event => {
        if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("No autorizado");
        exitConfirmed = true;
        mainWindow.close();
        return { ok: true };
      });
      ipcMain.handle("xuper:app:quit", event => {
        if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("No autorizado");
        mainWindow.close();
        return { ok: true };
      });

      try {
        if (powerSaveBlocker && typeof powerSaveBlocker.start === "function") {
          powerSaveBlockerId = powerSaveBlocker.start("prevent-display-sleep");
        }
      } catch (_) {}
      desktopService = require("./service/index.js");
      await waitForService(12000);
      log("servicio local 3.1.96 listo en puerto " + process.env.XUPER_SERVICE_PORT);
      await createWindow();
    } catch (err) {
      log("startup", err);
      await dialog.showMessageBox({
        type: "error",
        title: "SpiderMonkey TV no pudo iniciar",
        message: err.message || String(err),
        detail: "Comprueba que el puerto 8915 no esté ocupado. Log: " + logPath,
        buttons: ["Cerrar"]
      });
      app.quit();
    }
  });

  app.on("before-quit", () => {
    if (quitting) return;
    quitting = true;
    try { if (powerSaveBlockerId !== null && powerSaveBlocker.isStarted(powerSaveBlockerId)) powerSaveBlocker.stop(powerSaveBlockerId); } catch (_) {}
    try { dlnaController && dlnaController.shutdown && dlnaController.shutdown(); } catch (_) {}
    try { desktopService && desktopService.shutdown && desktopService.shutdown(); } catch (_) {}
  });
  app.on("window-all-closed", () => app.quit());
}
