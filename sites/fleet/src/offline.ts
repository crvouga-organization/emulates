// esbuild inject replaces ambient network APIs (also inside dependencies).
function offline(): never {
  throw new Error("External network access disabled")
}

export {
  offline as fetch,
  offline as "globalThis.fetch",
  offline as WebSocket,
  offline as "globalThis.WebSocket",
}
