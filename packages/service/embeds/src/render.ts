import type { EmbedDefinition } from "./types.js"

const escapeXml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")

const parseHexRgb = (hex: string): [number, number, number] => {
  const clean = hex.startsWith("#") ? hex.slice(1) : hex
  const r = Number.parseInt(clean.slice(0, 2), 16)
  const g = Number.parseInt(clean.slice(2, 4), 16)
  const b = Number.parseInt(clean.slice(4, 6), 16)
  return [Number.isFinite(r) ? r : 248, Number.isFinite(g) ? g : 250, Number.isFinite(b) ? b : 252]
}

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[n] = c >>> 0
  }
  return table
})()

const crc32 = (bytes: Uint8Array): number => {
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i++) {
    c = (CRC_TABLE[(c ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

const adler32 = (bytes: Uint8Array): number => {
  let s1 = 1
  let s2 = 0
  for (let i = 0; i < bytes.length; i++) {
    s1 = (s1 + (bytes[i] ?? 0)) % 65521
    s2 = (s2 + s1) % 65521
  }
  return ((s2 << 16) | s1) >>> 0
}

const writeUint32BE = (target: Uint8Array, offset: number, value: number): void => {
  target[offset] = (value >>> 24) & 0xff
  target[offset + 1] = (value >>> 16) & 0xff
  target[offset + 2] = (value >>> 8) & 0xff
  target[offset + 3] = value & 0xff
}

const makePngChunk = (type: string, data: Uint8Array): Uint8Array => {
  const chunk = new Uint8Array(4 + 4 + data.length + 4)
  writeUint32BE(chunk, 0, data.length)
  for (let i = 0; i < 4; i++) {
    chunk[4 + i] = type.charCodeAt(i)
  }
  chunk.set(data, 8)
  const crc = crc32(chunk.subarray(4, 8 + data.length))
  writeUint32BE(chunk, 8 + data.length, crc)
  return chunk
}

/**
 * Wrap raw bytes in a valid zlib stream using uncompressed (stored) DEFLATE blocks.
 * Pure TypeScript so it runs identically in Node, Bun, browsers, and Workers.
 */
const zlibStore = (raw: Uint8Array): Uint8Array => {
  const maxBlock = 65535
  const blockCount = Math.max(1, Math.ceil(raw.length / maxBlock))
  const out = new Uint8Array(2 + raw.length + blockCount * 5 + 4)
  // zlib header: CMF=0x78 (deflate, 32K window), FLG=0x01 (no dict, FCHECK valid)
  out[0] = 0x78
  out[1] = 0x01
  let outOffset = 2
  let inOffset = 0
  for (let block = 0; block < blockCount; block++) {
    const remaining = raw.length - inOffset
    const len = Math.min(maxBlock, remaining)
    const isFinal = block === blockCount - 1
    out[outOffset++] = isFinal ? 0x01 : 0x00
    out[outOffset++] = len & 0xff
    out[outOffset++] = (len >>> 8) & 0xff
    const nlen = ~len & 0xffff
    out[outOffset++] = nlen & 0xff
    out[outOffset++] = (nlen >>> 8) & 0xff
    out.set(raw.subarray(inOffset, inOffset + len), outOffset)
    outOffset += len
    inOffset += len
  }
  writeUint32BE(out, outOffset, adler32(raw))
  return out
}

/** Render a visible SVG badge of exact configured dimensions. */
export const renderSvg = (embed: EmbedDefinition): string => {
  const { width, height, text, backgroundColor, borderColor, textColor } = embed
  const escapedText = escapeXml(text)
  const fontSize = Math.max(10, Math.min(18, Math.floor(Math.min(width / 10, height / 2.6))))
  const subSize = Math.max(8, Math.floor(fontSize * 0.72))
  const showSubtitle = height >= 36 && width >= 64
  const mainY = showSubtitle ? Math.round(height * 0.44) : Math.round(height * 0.56)
  const subY = Math.round(height * 0.76)
  const strokeWidth = Math.min(2, Math.max(1, Math.floor(Math.min(width, height) / 24)))
  const inset = strokeWidth / 2
  const radius = Math.min(8, Math.floor(Math.min(width, height) / 6))

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapedText}">`,
    `  <rect x="${inset}" y="${inset}" width="${Math.max(1, width - strokeWidth)}" height="${Math.max(1, height - strokeWidth)}" rx="${radius}" fill="${backgroundColor}" stroke="${borderColor}" stroke-width="${strokeWidth}" />`,
    `  <text x="50%" y="${mainY}" text-anchor="middle" dominant-baseline="middle" fill="${textColor}" font-family="system-ui, -apple-system, sans-serif" font-size="${fontSize}" font-weight="600">${escapedText}</text>`,
    ...(showSubtitle
      ? [
          `  <text x="50%" y="${subY}" text-anchor="middle" dominant-baseline="middle" fill="${borderColor}" font-family="system-ui, -apple-system, sans-serif" font-size="${subSize}">${width}x${height}</text>`,
        ]
      : []),
    "</svg>",
  ].join("\n")
}

/** Render a valid, visible RGB PNG of exact configured dimensions. */
export const renderPng = (embed: EmbedDefinition): Uint8Array => {
  const { width, height, backgroundColor, borderColor, textColor } = embed
  const [bgR, bgG, bgB] = parseHexRgb(backgroundColor)
  const [bdR, bdG, bdB] = parseHexRgb(borderColor)
  const [fgR, fgG, fgB] = parseHexRgb(textColor)

  const border = width >= 8 && height >= 8 ? 2 : width >= 4 && height >= 4 ? 1 : 0
  const stripeTop = Math.floor(height * 0.42)
  const stripeBottom = Math.max(stripeTop + 1, Math.floor(height * 0.58))
  const stripeLeft = Math.floor(width * 0.2)
  const stripeRight = Math.ceil(width * 0.8)

  const stride = 1 + width * 3
  const scanlines = new Uint8Array(stride * height)
  for (let y = 0; y < height; y++) {
    const rowOffset = y * stride
    scanlines[rowOffset] = 0 // Filter type 0 (None)
    for (let x = 0; x < width; x++) {
      const px = rowOffset + 1 + x * 3
      const isBorder =
        border > 0 && (x < border || y < border || x >= width - border || y >= height - border)
      const isStripe =
        !isBorder &&
        width >= 16 &&
        height >= 16 &&
        y >= stripeTop &&
        y < stripeBottom &&
        x >= stripeLeft &&
        x < stripeRight
      if (isBorder) {
        scanlines[px] = bdR
        scanlines[px + 1] = bdG
        scanlines[px + 2] = bdB
      } else if (isStripe) {
        scanlines[px] = fgR
        scanlines[px + 1] = fgG
        scanlines[px + 2] = fgB
      } else {
        scanlines[px] = bgR
        scanlines[px + 1] = bgG
        scanlines[px + 2] = bgB
      }
    }
  }

  const ihdr = new Uint8Array(13)
  writeUint32BE(ihdr, 0, width)
  writeUint32BE(ihdr, 4, height)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // color type: Truecolor (RGB)
  ihdr[10] = 0 // compression method
  ihdr[11] = 0 // filter method
  ihdr[12] = 0 // interlace method

  const ihdrChunk = makePngChunk("IHDR", ihdr)
  const idatChunk = makePngChunk("IDAT", zlibStore(scanlines))
  const iendChunk = makePngChunk("IEND", new Uint8Array(0))

  const png = new Uint8Array(
    PNG_SIGNATURE.length + ihdrChunk.length + idatChunk.length + iendChunk.length,
  )
  let offset = 0
  png.set(PNG_SIGNATURE, offset)
  offset += PNG_SIGNATURE.length
  png.set(ihdrChunk, offset)
  offset += ihdrChunk.length
  png.set(idatChunk, offset)
  offset += idatChunk.length
  png.set(iendChunk, offset)
  return png
}

/** Escape JSON safely for embedding inside an HTML `<script>` element. */
const safeInlineJson = (value: unknown): string =>
  JSON.stringify(value).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e")

/** Render a lightweight iframe HTML document that posts its configured message to parent. */
export const renderIframeHtml = (embed: EmbedDefinition): string => {
  const { width, height, text, backgroundColor, borderColor, textColor, message, targetOrigin } =
    embed
  const escapedText = escapeXml(text)
  const postMessageScript =
    message === null
      ? ""
      : `<script>(function(){var payload=${safeInlineJson(message)};var origin=${safeInlineJson(targetOrigin)};function notify(){if(window.parent&&typeof window.parent.postMessage==="function"){window.parent.postMessage(payload,origin);}}if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",notify,{once:true});}else{notify();}window.addEventListener("load",notify,{once:true});window.addEventListener("message",function(event){if((!event.source||event.source===window.parent)&&event.data&&event.data.emulatesEmbed==="report"){notify();}});})();</script>`

  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '  <meta charset="utf-8">',
    `  <title>${escapedText}</title>`,
    `  <style>html,body{margin:0;padding:0;width:100%;height:${height}px;background:${backgroundColor};color:${textColor};font-family:system-ui,-apple-system,sans-serif;box-sizing:border-box;}.emulates-embed{display:flex;flex-direction:column;align-items:center;justify-content:center;width:100%;height:${height}px;border:1px solid ${borderColor};box-sizing:border-box;padding:12px;text-align:center;}.emulates-embed-size{margin-top:4px;font-size:12px;opacity:0.7;}</style>`,
    "</head>",
    "<body>",
    `  <div class="emulates-embed" data-emulates-embed="iframe" data-width="${width}" data-height="${height}">`,
    `    <div class="emulates-embed-label">${escapedText}</div>`,
    `    <div class="emulates-embed-size">${width}x${height}</div>`,
    "  </div>",
    ...(postMessageScript ? [`  ${postMessageScript}`] : []),
    "</body>",
    "</html>",
  ].join("\n")
}

/**
 * Render a loader script that injects an iframe, or takes the page's own (`resizeSelector`),
 * and resizes it on matching postMessage events.
 */
export const renderLoaderScript = (embed: EmbedDefinition): string => {
  const config = {
    iframeSrc: embed.iframeSrc ?? "/embed/widget.html",
    targetSelector: embed.targetSelector,
    resizeSelector: embed.resizeSelector,
    width: embed.width,
    height: embed.height,
    title: embed.text,
    messageType: embed.messageType,
    messageTypeKey: embed.messageTypeKey,
    heightKey: embed.heightKey,
  }
  return `(function(){
  var cfg = ${JSON.stringify(config)};
  function resizeOn(frameFor) {
    window.addEventListener("message", function(event) {
      var data = event && event.data;
      if (!data || typeof data !== "object") return;
      if (cfg.messageType && data[cfg.messageTypeKey] !== cfg.messageType) return;
      var iframe = frameFor(event.source);
      if (!iframe) return;
      var nextHeight = Number(data[cfg.heightKey]);
      if (!Number.isFinite(nextHeight) || nextHeight <= 0) return;
      iframe.height = String(nextHeight);
      iframe.style.height = nextHeight + "px";
    });
  }
  if (cfg.resizeSelector) {
    // Look when a message arrives, as the page may add its frame after this script.
    var frames = function() { return Array.from(document.querySelectorAll(cfg.resizeSelector)); };
    resizeOn(function(source) {
      // jsdom does not say who sent a message. One frame leaves no doubt.
      if (!source) return frames().length === 1 ? frames()[0] : null;
      return frames().find(function(frame) { return frame.contentWindow && frame.contentWindow === source; });
    });
    // A frame that loaded first has already reported, so ask it to report again.
    frames().forEach(function(frame) {
      if (frame.contentWindow) frame.contentWindow.postMessage({ emulatesEmbed: "report" }, "*");
    });
    return;
  }
  var current = document.currentScript;
  var src = cfg.iframeSrc;
  if (src && !/^https?:\\/\\//i.test(src)) {
    var base = (current && current.src) ? current.src : (typeof window !== "undefined" && window.location ? window.location.href : "http://localhost/");
    try {
      src = new URL(src, base).toString();
    } catch (_err) {}
  }
  var iframe = document.createElement("iframe");
  iframe.src = src;
  iframe.title = cfg.title;
  iframe.width = String(cfg.width);
  iframe.height = String(cfg.height);
  iframe.style.width = cfg.width + "px";
  iframe.style.height = cfg.height + "px";
  iframe.style.border = "0";
  iframe.setAttribute("data-emulates-embed", "iframe");
  var target = cfg.targetSelector ? document.querySelector(cfg.targetSelector) : null;
  if (target) {
    target.appendChild(iframe);
  } else if (current && current.parentNode) {
    current.parentNode.insertBefore(iframe, current.nextSibling);
  } else if (document.body) {
    document.body.appendChild(iframe);
  }
  resizeOn(function(source) {
    return iframe.contentWindow && source && source !== iframe.contentWindow ? null : iframe;
  });
})();
`
}

export const renderEmbed = (
  embed: EmbedDefinition,
): { body: string | Uint8Array; contentType: string } => {
  switch (embed.kind) {
    case "image":
      if (embed.format === "png") {
        return { body: renderPng(embed), contentType: "image/png" }
      }
      return { body: renderSvg(embed), contentType: "image/svg+xml; charset=utf-8" }
    case "iframe":
      return { body: renderIframeHtml(embed), contentType: "text/html; charset=utf-8" }
    case "script":
      return {
        body: renderLoaderScript(embed),
        contentType: "application/javascript; charset=utf-8",
      }
  }
}
