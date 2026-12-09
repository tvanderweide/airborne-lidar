// core.js - pure functions of the Airborne LiDAR snow-depth viewer (no DOM).
// Loaded by index.html as a plain script (window.LidarCore) and usable from Node via require().
(function (root) {
  "use strict";

  // Pixel format written by trajectoryProcessing/web_viewer.py:
  // R high byte, G low byte of depth in mm + mmOffset; B reserved (0); A 255 valid, 0 no data.
  function decodePixel(r, g, b, a, mmOffset) {
    if (a !== 255) return null;
    return { depth: ((r * 256 + g) - mmOffset) / 1000, flags: b };
  }

  // Viridis colour map stops; below min and above max get distinct colours.
  const STOPS = [
    [68, 1, 84], [72, 40, 120], [62, 74, 137], [49, 104, 142], [38, 130, 142],
    [31, 158, 137], [53, 183, 121], [109, 205, 89], [180, 222, 44], [253, 231, 37],
  ];
  const UNDER = [112, 22, 74];   // dark red-purple: below display min
  const OVER = [253, 186, 116];  // light orange: above display max

  // High-contrast dark-theme palette for water years (latest year gets ice accent).
  const WY_PALETTE = [
    "#7dd3f0", // ice blue (newest)
    "#f59e0b", // amber
    "#34d399", // emerald
    "#f472b6", // pink
    "#a78bfa", // violet
    "#fb7185", // rose
    "#38bdf8", // sky
    "#facc15", // yellow
  ];

  function colourFor(depth, min, max) {
    if (depth < min) return UNDER;
    if (depth > max) return OVER;
    const x = max > min ? (depth - min) / (max - min) : 0;
    const p = x * (STOPS.length - 1);
    const i = Math.min(Math.floor(p), STOPS.length - 2);
    const f = p - i;
    const a = STOPS[i], b = STOPS[i + 1];
    return [
      Math.round(a[0] + (b[0] - a[0]) * f),
      Math.round(a[1] + (b[1] - a[1]) * f),
      Math.round(a[2] + (b[2] - a[2]) * f),
    ];
  }

  // Fill an RGBA output buffer (display colours) from the encoded flight bytes.
  function colourise(src, out, mmOffset, min, max) {
    for (let k = 0; k < src.length; k += 4) {
      if (src[k + 3] !== 255) { out[k + 3] = 0; continue; }
      const depth = ((src[k] * 256 + src[k + 1]) - mmOffset) / 1000;
      const c = colourFor(depth, min, max);
      out[k] = c[0]; out[k + 1] = c[1]; out[k + 2] = c[2]; out[k + 3] = 255;
    }
    return out;
  }

  // Depth range [lo, hi] (m) between pLo and pHi percentiles of valid cells (1 mm histogram).
  function percentileRange(src, mmOffset, pLo, pHi) {
    const hist = new Uint32Array(65536);
    let n = 0;
    for (let k = 0; k < src.length; k += 4) {
      if (src[k + 3] !== 255) continue;
      hist[src[k] * 256 + src[k + 1]]++;
      n++;
    }
    if (!n) return null;
    const at = (p) => {
      const target = Math.max(1, Math.ceil((p / 100) * n));
      let c = 0;
      for (let v = 0; v < 65536; v++) {
        c += hist[v];
        if (c >= target) return (v - mmOffset) / 1000;
      }
      return (65535 - mmOffset) / 1000;
    };
    return [at(pLo), at(pHi)];
  }

  // Centre of web cell (col, row) in map coordinates; t = affine [a, b, c, d, e, f].
  function pixelToMap(col, row, t) {
    const c = col + 0.5, r = row + 0.5;
    return [t[0] * c + t[1] * r + t[2], t[3] * c + t[4] * r + t[5]];
  }

  // Inverse of pixelToMap for north-up rasters (b = d = 0): returns [col, row] (floating).
  function mapToPixel(easting, northing, t) {
    if (!t || t[0] === 0 || t[4] === 0) return null;
    return [(easting - t[2]) / t[0] - 0.5, (northing - t[5]) / t[4] - 0.5];
  }

  // Convert "YYYY-MM-DD" to day of water year (0 = Oct 1, ~303 = Jul 31) using pure UTC dates.
  function waterYearDay(dateStr) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || "");
    if (!m) return NaN;
    const y = +m[1], mo = +m[2], d = +m[3];
    const wyStartYear = mo >= 10 ? y : y - 1;
    const t0 = Date.UTC(wyStartYear, 9, 1); // Oct 1
    const t = Date.UTC(y, mo - 1, d);
    return Math.round((t - t0) / 86400000);
  }

  // Sentinel check: bytes read back from the canvas must equal what web_viewer.py wrote.
  function sentinelExpected(values) {
    const n = values.length, out = [];
    for (let i = 0; i < n; i++) out.push(values[i], values[(i + 2) % n], values[(i + 4) % n], 255);
    return out;
  }

  function sentinelOk(bytes, values) {
    const want = sentinelExpected(values);
    if (bytes.length < want.length) return false;
    for (let i = 0; i < want.length; i++) if (bytes[i] !== want[i]) return false;
    return true;
  }

  const api = {
    STOPS, UNDER, OVER, WY_PALETTE,
    decodePixel, colourFor, colourise, percentileRange,
    pixelToMap, mapToPixel, waterYearDay,
    sentinelExpected, sentinelOk,
  };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.LidarCore = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
