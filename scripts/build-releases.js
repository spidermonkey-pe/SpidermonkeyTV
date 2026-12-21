"use strict";

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const DATA_DIR = path.join(ROOT, "data");
const APP_DIR = path.join(DATA_DIR, "resources", "app");
const RELEASE_DIR = process.env.SM_RELEASE_DIR ? path.resolve(process.env.SM_RELEASE_DIR) : path.join(ROOT, "release");
const ICON_PATH = path.join(APP_DIR, "build", "icon.ico");
const SRC_EXE = path.join(DATA_DIR, "XuperTV 3.1.96.exe");
const BRANDED_EXE = path.join(DATA_DIR, "SpiderMonkey TV.exe");

const BUILDER_TOOLS_DIR = process.env.BUILDER_TOOLS_DIR ||
  "C:\\Users\\User\\.gemini\\antigravity\\brain\\16f7179f-addf-4ac0-a070-7326a1b0653e\\scratch\\builder-tools";
const ELECTRON_STAGE_DIR = path.join(path.dirname(BUILDER_TOOLS_DIR), "electron-dist-stage");

const toolsRequire = require("module").createRequire(path.join(BUILDER_TOOLS_DIR, "package.json"));
const builder = toolsRequire("electron-builder");
const rceditMod = toolsRequire("rcedit");
const rcedit = typeof rceditMod === "function" ? rceditMod : (rceditMod.rcedit || rceditMod.default);

const pkg = JSON.parse(fs.readFileSync(path.join(APP_DIR, "package.json"), "utf8"));
const DISPLAY_VERSION = pkg.pcVersion || "3.1.0";

function copyDirRecursive(src, dst, filterFn) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (filterFn && !filterFn(srcPath, entry)) continue;
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath, filterFn);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

async function patchExeIconAndMeta(exePath) {
  console.log("[build] Patching icon & PE metadata:", exePath);
  await rcedit(exePath, {
    icon: ICON_PATH,
    "file-version": DISPLAY_VERSION,
    "product-version": DISPLAY_VERSION,
    "version-string": {
      ProductName: "SpiderMonkey TV",
      FileDescription: "SpiderMonkey TV",
      InternalName: "SpiderMonkey TV",
      OriginalFilename: "SpiderMonkey TV.exe",
      CompanyName: "SpiderMonkey TV"
    }
  });
}

function stageElectronDist() {
  console.log("[build] Staging local Electron 45.3.2 runtime ->", ELECTRON_STAGE_DIR);
  fs.rmSync(ELECTRON_STAGE_DIR, { recursive: true, force: true });
  fs.mkdirSync(ELECTRON_STAGE_DIR, { recursive: true });

  for (const entry of fs.readdirSync(DATA_DIR, { withFileTypes: true })) {
    if (entry.name === "resources") continue;
    if (entry.name === "SpiderMonkey TV.exe") continue;
    const srcPath = path.join(DATA_DIR, entry.name);
    let dstName = entry.name;
    if (entry.name === "XuperTV 3.1.96.exe") dstName = "electron.exe";
    else if (entry.name === "XuperTV 3.1.96_wer.dll") dstName = "electron_wer.dll";
    const dstPath = path.join(ELECTRON_STAGE_DIR, dstName);
    if (entry.isDirectory()) copyDirRecursive(srcPath, dstPath);
    else if (entry.isFile()) fs.copyFileSync(srcPath, dstPath);
  }
  const stagedRes = path.join(ELECTRON_STAGE_DIR, "resources");
  fs.mkdirSync(stagedRes, { recursive: true });
}

async function main() {
  if (!fs.existsSync(ICON_PATH)) throw new Error("Icon missing: " + ICON_PATH);
  if (!fs.existsSync(SRC_EXE)) throw new Error("Base Electron executable missing: " + SRC_EXE);

  // 1. Create branded data\SpiderMonkey TV.exe with embedded SpiderMonkey TV icon
  fs.copyFileSync(SRC_EXE, BRANDED_EXE);
  await patchExeIconAndMeta(BRANDED_EXE);
  // Also patch the legacy executable so old shortcuts show the new icon too
  await patchExeIconAndMeta(SRC_EXE);

  // 2. Stage clean electronDist from local Electron 45.3.2 binaries
  stageElectronDist();

  // 3. Build NSIS Installer + Portable single-file EXE + Portable ZIP
  fs.rmSync(RELEASE_DIR, { recursive: true, force: true });
  fs.mkdirSync(RELEASE_DIR, { recursive: true });

  console.log("[build] Running electron-builder (nsis, portable, zip)...");
  const config = {
    appId: "com.spidermonkey.tv",
    productName: "SpiderMonkey TV",
    copyright: "Copyright © 2026 SpiderMonkey TV",
    electronVersion: "45.3.2",
    electronDist: ELECTRON_STAGE_DIR,
    asar: false,
    compression: "normal",
    directories: {
      app: APP_DIR,
      output: RELEASE_DIR
    },
    files: [
      "**/*",
      "!build/icon.ico",
      "build/icon.ico"
    ],
    extraMetadata: {
      productName: "SpiderMonkey TV",
      version: DISPLAY_VERSION
    },
    win: {
      icon: ICON_PATH,
      signAndEditExecutable: true,
      target: [
        { target: "nsis", arch: ["x64"] },
        { target: "portable", arch: ["x64"] },
        { target: "zip", arch: ["x64"] }
      ]
    },
    nsis: {
      oneClick: false,
      perMachine: false,
      allowToChangeInstallationDirectory: true,
      createDesktopShortcut: true,
      createStartMenuShortcut: true,
      shortcutName: "SpiderMonkey TV",
      installerIcon: ICON_PATH,
      uninstallerIcon: ICON_PATH,
      installerHeaderIcon: ICON_PATH,
      artifactName: `SpiderMonkeyTV-Setup-${DISPLAY_VERSION}.exe`
    },
    portable: {
      artifactName: `SpiderMonkeyTV-Portable-${DISPLAY_VERSION}.exe`
    },
    artifactName: `SpiderMonkeyTV-Portable-${DISPLAY_VERSION}-win-\${arch}.\${ext}`
  };

  const results = await builder.build({
    targets: builder.Platform.WINDOWS.createTarget(["nsis", "portable", "zip"], builder.Arch.x64),
    config
  });

  console.log("[build] Artifacts built:", results);

  // 4. Clean up temporary Electron staging directory
  fs.rmSync(ELECTRON_STAGE_DIR, { recursive: true, force: true });
  console.log("[build] Done! Outputs in:", RELEASE_DIR);
}

main().catch(err => {
  console.error("[build] ERROR:", err);
  try { fs.rmSync(ELECTRON_STAGE_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(1);
});
