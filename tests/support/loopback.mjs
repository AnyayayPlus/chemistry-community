import { Server } from "node:http";

// Runs only inside a disposable child. Never contact GitHub or an external IdP.
const transport = globalThis.fetch;
globalThis.fetch = (target, options) => {
  if (new URL(target.url ?? target).hostname !== "127.0.0.1") throw new Error("Local test only");
  return transport(target, options);
};
const listen = Server.prototype.listen;
Server.prototype.listen = function (...args) {
  this.once("listening", () => process.send({ port: this.address().port }));
  return listen.apply(this, args);
};
await import("../../server/index.mjs");
