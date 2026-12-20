"use strict";
/* Minimal adapter for the webos-service registration API.
   Xuper's request handlers are served over the local loopback HTTP bridge below. */
function Service(id) {
  this.id = String(id || "");
  this.handlers = Object.create(null);
  this.activityManager = null;
}
Service.prototype.register = function (name, handler) {
  if (typeof handler !== "function") throw new TypeError("handler must be a function");
  this.handlers[String(name)] = handler;
  return handler;
};
module.exports = Service;
