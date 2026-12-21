"use strict";
const { contextBridge, ipcRenderer } = require("electron");

const verArg = (Array.isArray(process.argv) ? process.argv : []).find(a => typeof a === "string" && a.startsWith("--sm-app-version="));
const APP_VERSION = (verArg && verArg.slice("--sm-app-version=".length).trim()) || "3.1.8";

contextBridge.exposeInMainWorld("xuperDesktopInfo", Object.freeze({
  platform: "windows",
  appVersion: APP_VERSION,
  baseXuperVersion: APP_VERSION,
  discoverDlnaDevices: () => ipcRenderer.invoke("xuper:dlna:discover"),
  castToDlnaDevice: payload => ipcRenderer.invoke("xuper:dlna:cast", payload),
  stopDlnaCasting: () => ipcRenderer.invoke("xuper:dlna:stop"),
  toggleFullscreen: () => ipcRenderer.invoke("xuper:window:toggle-fullscreen"),
  getFullscreenState: () => ipcRenderer.invoke("xuper:window:is-fullscreen"),
  onFullscreenChange: callback => {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, isFs) => { try { callback(!!isFs); } catch (_) {} };
    ipcRenderer.on("xuper:window:fullscreen-changed", listener);
    return () => ipcRenderer.removeListener("xuper:window:fullscreen-changed", listener);
  },
  getWindowInfo: () => ipcRenderer.invoke("xuper:window:get-info"),
  setWindowSize: payload => ipcRenderer.invoke("xuper:window:set-size", payload),
  maximizeWindow: () => ipcRenderer.invoke("xuper:window:maximize"),
  getVideoProfile: () => ipcRenderer.invoke("xuper:video-profile:get"),
  setVideoProfile: payload => ipcRenderer.invoke("xuper:video-profile:set", payload),
  relaunchApp: () => ipcRenderer.invoke("xuper:app:relaunch"),
  confirmQuit: () => ipcRenderer.invoke("xuper:app:confirm-quit-ok"),
  onConfirmQuit: callback => {
    if (typeof callback !== "function") return () => {};
    const listener = () => { try { callback(); } catch (_) {} };
    ipcRenderer.on("xuper:app:confirm-quit", listener);
    return () => ipcRenderer.removeListener("xuper:app:confirm-quit", listener);
  },
  quitApp: () => ipcRenderer.invoke("xuper:app:quit")
}));
