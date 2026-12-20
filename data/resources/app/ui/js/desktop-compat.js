(function () {
  "use strict";
  window.__XUPER_DESKTOP__ = true;
  var info = {
    modelName: "Windows PC",
    manufacturer: "PC",
    platformVersionMajor: 10,
    screenWidth: (window.screen && window.screen.width) || window.innerWidth || 1920,
    screenHeight: (window.screen && window.screen.height) || window.innerHeight || 1080,
    uhd: ((window.screen && window.screen.width) || 0) >= 3800
  };
  window.PalmSystem = {
    identifier: "XuperTV-PC",
    deviceInfo: JSON.stringify(info),
    platformBack: function () {
      if (window.xuperDesktopInfo && typeof window.xuperDesktopInfo.quitApp === "function") {
        window.xuperDesktopInfo.quitApp().catch(function () { window.close(); });
      } else {
        window.close();
      }
    }
  };
  window.webOSTV = { platformBack: window.PalmSystem.platformBack };
  window.webOS = {
    systemInfo: { version: "Windows 10/11", modelName: "Windows PC" },
    deviceInfo: function (callback) {
      if (typeof callback === "function") callback({
        version: "10.0", versionMajor: 10, sdkVersion: "10.0",
        modelName: "Windows PC", manufacturer: "PC", uhd: info.uhd
      });
    },
    platformBack: window.PalmSystem.platformBack
  };
})();
