// viewer.js - CryoGARS Airborne LiDAR 5 m snow-depth viewer (DOM side).
// Pure math/decoding lives in core.js (window.LidarCore).
(function () {
  "use strict";
  const C = window.LidarCore;
  const $ = (id) => document.getElementById(id);
  const NS = "http://www.w3.org/2000/svg";

  let index = null;
  let activeSiteId = "";
  let activeWyFilter = "all";       // "all" or number (e.g. 2027)
  let checkedWys = new Set();       // water years toggled on in the multi-year chart
  let wyColorMap = new Map();       // wy -> CSS color
  let siteFlights = [];             // all flights for activeSiteId (sorted by date)
  let visibleFlights = [];          // flights filtered by activeWyFilter (sorted by date)
  let cur = -1;                     // index into visibleFlights
  let token = 0;
  let current = null;               // {id, flight, raw, w, h}
  const cache = new Map();          // flight.id -> Promise<{raw, w, h}>

  let dmin = 0, dmax = 2.5, autoRange = true, showSnotel = true, showWx = true;
  let selected = null;              // [col, row] in current site's grid
  const view = { scale: 1, tx: 0, ty: 0, fitted: false, userMoved: false };
  const colCanvas = document.createElement("canvas");
  let colBuf = null;
  let colBitmap = null;             // GPU-safe ImageBitmap snapshot of colBuf
  let drawRaf = 0;

  // ---------------------------------------------------------------- helpers
  function showError(msg) {
    const e = $("error");
    e.textContent = msg;
    e.hidden = false;
  }

  function clearError() {
    $("error").hidden = true;
  }

  function activeSite() {
    return index && index.sites ? index.sites[activeSiteId] : null;
  }

  function currentFlight() {
    return cur >= 0 && cur < visibleFlights.length ? visibleFlights[cur] : null;
  }

  function fmtDate(d) {
    return d || "–";
  }

  function wyListForSite(site) {
    const s = new Set((site.flights || []).map((f) => f.water_year));
    return Array.from(s).sort((a, b) => b - a); // newest first
  }

  // ---------------------------------------------------------------- image loading
  async function readBytes(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    const blob = await res.blob();
    let img;
    if (window.createImageBitmap) {
      img = await createImageBitmap(blob, { colorSpaceConversion: "none", premultiplyAlpha: "none" });
    } else {
      img = new Image();
      img.src = URL.createObjectURL(blob);
      await img.decode();
    }
    const cv = document.createElement("canvas");
    cv.width = img.width; cv.height = img.height;
    const ctx = cv.getContext("2d", { willReadFrequently: true, colorSpace: "srgb" });
    ctx.drawImage(img, 0, 0);
    return { raw: ctx.getImageData(0, 0, img.width, img.height).data, w: img.width, h: img.height };
  }

  function getFlightBytes(f) {
    const key = `${activeSiteId}:${f.id}`;
    if (!cache.has(key)) {
      const p = readBytes(`${f.url}?v=${encodeURIComponent(f.fingerprint.slice(0, 12))}`);
      p.catch(() => cache.delete(key));
      cache.set(key, p);
    }
    return cache.get(key);
  }

  function pruneCache() {
    const keep = new Set();
    for (const j of [cur - 1, cur, cur + 1]) {
      if (j >= 0 && j < visibleFlights.length) {
        keep.add(`${activeSiteId}:${visibleFlights[j].id}`);
      }
    }
    for (const k of cache.keys()) {
      if (!keep.has(k)) cache.delete(k);
    }
  }

  async function show(i) {
    if (!visibleFlights.length) {
      current = null;
      cur = -1;
      updateControls();
      draw();
      return;
    }
    const prevShown = current ? visibleFlights.findIndex((f) => f.id === current.id) : -1;
    cur = Math.max(0, Math.min(visibleFlights.length - 1, i));
    const f = visibleFlights[cur];
    const my = ++token;
    clearError();
    updateControls();
    $("loading").hidden = false;
    try {
      const d = await getFlightBytes(f);
      if (my !== token) return;
      current = { id: f.id, flight: f, ...d };
      if (autoRange) applyAutoRange(); else recolour();
      if (!view.fitted) fit();
      scheduleDraw();
      updateReadout();
      $("loading").hidden = true;
      for (const j of [cur - 1, cur + 1]) {
        if (j >= 0 && j < visibleFlights.length) getFlightBytes(visibleFlights[j]).catch(() => {});
      }
      pruneCache();
    } catch (e) {
      if (my !== token) return;
      $("loading").hidden = true;
      if (prevShown >= 0) { cur = prevShown; updateControls(); }
      showError(`Could not load flight ${f.date}: ${e.message}`);
    }
  }

  function scheduleDraw() {
    if (drawRaf) return;
    drawRaf = requestAnimationFrame(() => {
      drawRaf = 0;
      draw();
    });
  }

  // ---------------------------------------------------------------- map drawing
  function recolour() {
    if (!current) return;
    if (colCanvas.width !== current.w || colCanvas.height !== current.h) {
      colCanvas.width = current.w; colCanvas.height = current.h;
      colBuf = null;
    }
    if (!colBuf) colBuf = new ImageData(current.w, current.h);
    C.colourise(current.raw, colBuf.data, index.encoding.mm_offset, dmin, dmax);
    colCanvas.getContext("2d").putImageData(colBuf, 0, 0);
    if (colBitmap && colBitmap.close) colBitmap.close();
    colBitmap = null;
    if (window.createImageBitmap) {
      const my = token;
      createImageBitmap(colBuf).then((bmp) => {
        if (my !== token) { if (bmp.close) bmp.close(); return; }
        if (colBitmap && colBitmap.close) colBitmap.close();
        colBitmap = bmp;
        scheduleDraw();
      }).catch(() => {});
    }
  }

  function canvasSize() {
    const cv = $("map"), r = cv.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(r.width * dpr)), h = Math.max(1, Math.round(r.height * dpr));
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    return { cssW: r.width, cssH: r.height, dpr };
  }

  function dataBox() {
    const { raw, w, h } = current;
    let c0 = w, c1 = -1, r0 = h, r1 = -1;
    for (let r = 0; r < h; r++) {
      for (let c = 0; c < w; c++) {
        if (raw[(r * w + c) * 4 + 3] === 255) {
          if (c < c0) c0 = c; if (c > c1) c1 = c;
          if (r < r0) r0 = r; if (r > r1) r1 = r;
        }
      }
    }
    if (c1 < 0) return [0, 0, w, h];
    const m = 12;
    return [Math.max(0, c0 - m), Math.max(0, r0 - m), Math.min(w, c1 + 1 + m), Math.min(h, r1 + 1 + m)];
  }

  function fit() {
    if (!current) return;
    const { cssW, cssH } = canvasSize();
    if (cssW < 2 || cssH < 2) return;
    const [c0, r0, c1, r1] = dataBox();
    view.scale = Math.min(cssW / (c1 - c0), cssH / (r1 - r0));
    view.tx = (cssW - (c1 - c0) * view.scale) / 2 - c0 * view.scale;
    view.ty = (cssH - (r1 - r0) * view.scale) / 2 - r0 * view.scale;
    view.fitted = true;
    view.userMoved = false;
  }

  function drawStar(ctx, cx, cy, outerR, innerR) {
    ctx.beginPath();
    for (let i = 0; i < 10; i++) {
      const ang = -Math.PI / 2 + (i * Math.PI) / 5;
      const r = i % 2 === 0 ? outerR : innerR;
      const x = cx + Math.cos(ang) * r;
      const y = cy + Math.sin(ang) * r;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.fillStyle = "#ff5a5f";
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = "#0a111d";
    ctx.stroke();
  }

  function drawWxMarker(ctx, cx, cy, label) {
    const r = 6.5;
    ctx.beginPath();
    ctx.moveTo(cx, cy - r);
    ctx.lineTo(cx + r, cy);
    ctx.lineTo(cx, cy + r);
    ctx.lineTo(cx - r, cy);
    ctx.closePath();
    ctx.fillStyle = "#f59e0b";
    ctx.fill();
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = "#0a111d";
    ctx.stroke();
    if (label) {
      ctx.font = "600 11px Inter, system-ui, sans-serif";
      ctx.textBaseline = "middle";
      ctx.textAlign = "left";
      ctx.lineWidth = 3;
      ctx.strokeStyle = "rgba(10, 17, 29, 0.85)";
      ctx.strokeText(label, cx + r + 4, cy);
      ctx.fillStyle = "#fde68a";
      ctx.fillText(label, cx + r + 4, cy);
    }
  }

  function draw() {
    const cv = $("map"), ctx = cv.getContext("2d"), { dpr } = canvasSize();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, cv.width, cv.height);
    if (!current) return;
    ctx.imageSmoothingEnabled = false;
    ctx.setTransform(dpr * view.scale, 0, 0, dpr * view.scale, dpr * view.tx, dpr * view.ty);
    const srcImg = (colBitmap && colBitmap.width === current.w && colBitmap.height === current.h)
      ? colBitmap : colCanvas;
    ctx.drawImage(srcImg, 0, 0);

    const site = activeSite();
    if (showSnotel && site && site.snotel && site.grid) {
      const px = C.mapToPixel(site.snotel.easting, site.snotel.northing, site.grid.transform);
      if (px) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        const sx = view.tx + (px[0] + 0.5) * view.scale;
        const sy = view.ty + (px[1] + 0.5) * view.scale;
        drawStar(ctx, sx, sy, 8, 3.6);
      }
    }

    if (showWx && site && site.wx_stations && site.wx_stations.length && site.grid) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      for (const st of site.wx_stations) {
        const px = C.mapToPixel(st.easting, st.northing, site.grid.transform);
        if (!px) continue;
        const sx = view.tx + (px[0] + 0.5) * view.scale;
        const sy = view.ty + (px[1] + 0.5) * view.scale;
        drawWxMarker(ctx, sx, sy, st.short_name || st.name);
      }
    }

    if (selected) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const x = view.tx + (selected[0] + 0.5) * view.scale;
      const y = view.ty + (selected[1] + 0.5) * view.scale;
      const r = Math.max(6, view.scale * 0.6);
      ctx.lineWidth = 2;
      ctx.strokeStyle = "#000";
      ctx.strokeRect(x - r, y - r, 2 * r, 2 * r);
      ctx.strokeStyle = "#fff";
      ctx.strokeRect(x - r + 1.5, y - r + 1.5, 2 * r - 3, 2 * r - 3);
    }
  }

  function zoomAt(factor, cx, cy) {
    if (!current) return;
    const next = Math.max(0.15, Math.min(40, view.scale * factor));
    const ratio = next / view.scale;
    view.tx = cx - (cx - view.tx) * ratio;
    view.ty = cy - (cy - view.ty) * ratio;
    view.scale = next;
    view.userMoved = true;
    draw();
  }

  function drawLegend() {
    const cv = $("legendBar"), ctx = cv.getContext("2d");
    const img = ctx.createImageData(cv.width, cv.height);
    for (let x = 0; x < cv.width; x++) {
      const c = C.colourFor(dmin + (x / (cv.width - 1)) * (dmax - dmin), dmin, dmax);
      for (let y = 0; y < cv.height; y++) {
        const k = (y * cv.width + x) * 4;
        img.data[k] = c[0]; img.data[k + 1] = c[1]; img.data[k + 2] = c[2]; img.data[k + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    $("legMin").textContent = `${dmin.toFixed(2)} m`;
    $("legMid").textContent = `${((dmin + dmax) / 2).toFixed(2)} m`;
    $("legMax").textContent = `${dmax.toFixed(2)} m`;
    $("legUnder").textContent = `below ${dmin.toFixed(2)} m`;
    $("swUnder").style.background = `rgb(${C.UNDER.join(",")})`;
    $("swOver").style.background = `rgb(${C.OVER.join(",")})`;
  }

  function applyAutoRange() {
    if (!current) return;
    const pct = (index.display && index.display.auto_percentiles) || [2, 98];
    const r = C.percentileRange(current.raw, index.encoding.mm_offset, pct[0], pct[1]);
    if (r && r[1] > r[0]) {
      dmin = Math.max(0, Math.round(r[0] * 20) / 20);
      dmax = Math.max(dmin + 0.1, Math.round(r[1] * 20) / 20);
      $("dmin").value = dmin.toFixed(2);
      $("dmax").value = dmax.toFixed(2);
    }
    recolour();
    drawLegend();
  }

  // ---------------------------------------------------------------- readout & controls
  function updateReadout() {
    const el = $("readout");
    if (!selected || !current) {
      el.textContent = "Click or tap the map to read snow depth. The selected point stays locked as you change flights or water years.";
      return;
    }
    const [col, row] = selected;
    const site = activeSite();
    const [e, n] = C.pixelToMap(col, row, site.grid.transform);
    const coords = `UTM 11N: ${Math.round(e)} E, ${Math.round(n)} N`;
    if (col < 0 || col >= current.w || row < 0 || row >= current.h) {
      el.textContent = `Outside grid\n${coords}`;
      return;
    }
    const k = (row * current.w + col) * 4;
    const p = C.decodePixel(
      current.raw[k], current.raw[k + 1], current.raw[k + 2], current.raw[k + 3],
      index.encoding.mm_offset
    );
    if (!p) {
      el.textContent = `No data\n${coords}`;
      return;
    }
    const inches = p.depth * 39.3701;
    el.textContent = `${p.depth.toFixed(3)} m  (${inches.toFixed(1)} in)\n${coords}`;
  }

  function updateControls() {
    const site = activeSite();
    const f = currentFlight();
    const n = visibleFlights.length;

    $("slider").max = Math.max(0, n - 1);
    $("slider").value = Math.max(0, cur);
    $("prev").disabled = cur <= 0;
    $("next").disabled = cur < 0 || cur >= n - 1;
    if (f) {
      $("flightSelect").value = f.id;
      $("mapLabel").textContent = `${site.name} · WY ${f.water_year}`;
      $("flightTitle").textContent = fmtDate(f.date);
    } else {
      $("mapLabel").textContent = site ? site.name : "Flight";
      $("flightTitle").textContent = "No flights available";
    }

    // Flight stats
    const dl = $("stats");
    dl.innerHTML = "";
    if (f) {
      const rows = [
        ["Median depth", f.median_depth_m != null ? `${f.median_depth_m.toFixed(2)} m` : "–"],
        ["IQR (25–75%)", f.p25_depth_m != null && f.p75_depth_m != null
          ? `${f.p25_depth_m.toFixed(2)} – ${f.p75_depth_m.toFixed(2)} m` : "–"],
        ["NMAD", f.nmad_depth_m != null ? `${f.nmad_depth_m.toFixed(2)} m` : "–"],
        ["Valid coverage", f.coverage != null ? `${(f.coverage * 100).toFixed(1)}%` : "–"],
        ["Web cell size", site && site.grid ? `${site.grid.pixel_m} m` : "5 m"],
        ["Source", f.source_label || "–"],
      ];
      for (const [k, v] of rows) {
        const dt = document.createElement("dt"); dt.textContent = k;
        const dd = document.createElement("dd"); dd.textContent = v;
        dl.append(dt, dd);
      }
    }

    // Permanent dual download links (present season RCS + WY 2022-2026 NSIDC)
    const links = (index && index.download_links) || {};
    const curBtn = $("downloadCurrentBtn");
    const arcBtn = $("downloadArchiveBtn");
    if (curBtn) {
      curBtn.href = links.current_url || "https://data.boisestate.edu/rcsdata/AirborneLidar/2027_DataProducts/";
      curBtn.textContent = `${links.current_label || "WY 2027 Data (Boise State RCS)"} ↗`;
    }
    if (arcBtn) {
      arcBtn.href = links.archive_url || "https://nsidc.org/data/nival_mcs_lidar/versions/1";
      arcBtn.textContent = `${links.archive_label || "WY 2022–2026 Archive (NSIDC)"} ↗`;
    }

    drawCharts();
  }

  // ---------------------------------------------------------------- site / WY switching
  function selectSite(siteId) {
    activeSiteId = siteId;
    const site = activeSite();
    siteFlights = (site && site.flights) ? site.flights.slice() : [];
    selected = null;
    view.fitted = false;
    current = null;

    // Assign stable colors to water years (newest = ice blue)
    const wys = wyListForSite(site);
    wyColorMap = new Map();
    wys.forEach((wy, idx) => {
      wyColorMap.set(wy, C.WY_PALETTE[idx % C.WY_PALETTE.length]);
    });
    checkedWys = new Set(wys);

    // Populate WY filter dropdown
    const wySel = $("wySelect");
    wySel.innerHTML = "";
    const optAll = document.createElement("option");
    optAll.value = "all";
    optAll.textContent = `All (${wys.length} yrs)`;
    wySel.appendChild(optAll);
    for (const wy of wys) {
      const opt = document.createElement("option");
      opt.value = String(wy);
      opt.textContent = `WY ${wy}`;
      wySel.appendChild(opt);
    }
    activeWyFilter = "all";
    wySel.value = "all";

    // SNOTEL toggle & live-status link visibility
    const hasSnotel = Boolean(site && site.snotel);
    const snotelUrl = (hasSnotel && site.snotel.url) ? site.snotel.url : "";
    $("snotelToggleWrap").hidden = !hasSnotel;
    $("snotelLegend").hidden = !hasSnotel || !showSnotel;
    for (const id of ["snotelLiveLink", "chartSnotelLink"]) {
      const a = $(id);
      if (!a) continue;
      if (snotelUrl) {
        a.href = snotelUrl;
        a.hidden = false;
      } else {
        a.removeAttribute("href");
        a.hidden = true;
      }
    }

    // Weather station toggle visibility
    const hasWx = Boolean(site && site.wx_stations && site.wx_stations.length > 0);
    $("wxToggleWrap").hidden = !hasWx;
    $("wxLegend").hidden = !hasWx || !showWx;

    buildWyCheckboxes(wys);
    applyWyFilter(true);
  }

  function applyWyFilter(jumpToLatest) {
    if (activeWyFilter === "all") {
      visibleFlights = siteFlights.slice();
    } else {
      const wy = Number(activeWyFilter);
      visibleFlights = siteFlights.filter((f) => f.water_year === wy);
    }
    const fsel = $("flightSelect");
    fsel.innerHTML = "";
    visibleFlights.forEach((f) => {
      const opt = document.createElement("option");
      opt.value = f.id;
      opt.textContent = `${f.date}  (WY ${f.water_year})`;
      fsel.appendChild(opt);
    });
    if (visibleFlights.length) {
      show(jumpToLatest ? visibleFlights.length - 1 : Math.min(cur, visibleFlights.length - 1));
    } else {
      show(-1);
    }
  }

  function buildWyCheckboxes(wys) {
    const box = $("wyToggles");
    box.innerHTML = "";
    for (const wy of wys) {
      const lbl = document.createElement("label");
      lbl.className = "wy-chip";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = checkedWys.has(wy);
      cb.dataset.wy = String(wy);
      cb.addEventListener("change", () => {
        if (cb.checked) checkedWys.add(wy); else checkedWys.delete(wy);
        drawCharts();
      });
      const sw = document.createElement("i");
      sw.className = "wy-swatch";
      sw.style.background = wyColorMap.get(wy) || "#7dd3f0";
      const txt = document.createElement("span");
      txt.textContent = `WY ${wy}`;
      lbl.append(cb, sw, txt);
      box.appendChild(lbl);
    }
  }

  function syncWyCheckboxInputs() {
    for (const cb of $("wyToggles").querySelectorAll("input[type='checkbox']")) {
      cb.checked = checkedWys.has(Number(cb.dataset.wy));
    }
  }

  // ---------------------------------------------------------------- multi-year SVG chart
  const MONTH_TICKS = [
    [0, "Oct"], [31, "Nov"], [61, "Dec"], [92, "Jan"], [123, "Feb"],
    [151, "Mar"], [182, "Apr"], [212, "May"], [243, "Jun"], [273, "Jul"],
  ];

  function svgEl(tag, attrs) {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, String(v));
    return el;
  }

  function jumpToFlight(f) {
    let idx = visibleFlights.findIndex((v) => v.id === f.id);
    if (idx < 0) {
      activeWyFilter = "all";
      $("wySelect").value = "all";
      visibleFlights = siteFlights.slice();
      const fsel = $("flightSelect");
      fsel.innerHTML = "";
      visibleFlights.forEach((v) => {
        const opt = document.createElement("option");
        opt.value = v.id;
        opt.textContent = `${v.date}  (WY ${v.water_year})`;
        fsel.appendChild(opt);
      });
      idx = visibleFlights.findIndex((v) => v.id === f.id);
    }
    if (idx >= 0) show(idx);
  }

  function drawCharts() {
    const container = $("wyCharts");
    const site = activeSite();
    if (!container || !site) return;

    const seriesMap = site.snotel_series || {};
    const useSnotel = Boolean(showSnotel && site.snotel && Object.keys(seriesMap).length > 0);
    $("legSnotel").hidden = !useSnotel;
    $("chartSectionTitle").textContent = useSnotel
      ? `LiDAR median & ${site.snotel.name || "SNOTEL"} snow depth by water year (Oct – Jul)`
      : "LiDAR median snow depth by water year (Oct – Jul)";

    const wys = Array.from(checkedWys).sort((a, b) => b - a); // newest year first
    container.innerHTML = "";
    if (!wys.length) {
      const p = document.createElement("p");
      p.className = "hint";
      p.textContent = "Select one or more water years above to display.";
      container.appendChild(p);
      return;
    }

    // Shared Y-axis scale across all displayed water years (LiDAR median + SNOTEL)
    let yMax = 0.5;
    for (const wy of wys) {
      for (const f of siteFlights) {
        if (f.water_year === wy && f.median_depth_m != null && f.median_depth_m > yMax) {
          yMax = f.median_depth_m;
        }
      }
      if (useSnotel) {
        for (const pair of (seriesMap[String(wy)] || [])) {
          if (pair[1] > yMax) yMax = pair[1];
        }
      }
    }
    yMax = Math.ceil(yMax * 2) / 2;

    const fCur = currentFlight();
    const xMin = 0, xMax = 304;
    const H = 210;
    const pad = { l: 42, r: 14, t: 12, b: 26 };

    // Pass 1: mount all panels first so the CSS grid settles to final column widths
    const panels = [];
    for (const wy of wys) {
      const flightsWy = siteFlights
        .filter((f) => f.water_year === wy && f.median_depth_m != null && !Number.isNaN(C.waterYearDay(f.date)))
        .sort((a, b) => a.date.localeCompare(b.date));
      const snotelWy = useSnotel ? (seriesMap[String(wy)] || []) : [];
      const color = wyColorMap.get(wy) || "#7dd3f0";
      const isActiveWy = Boolean(fCur && fCur.water_year === wy);

      const panel = document.createElement("div");
      panel.className = isActiveWy ? "wy-panel active" : "wy-panel";

      const head = document.createElement("div");
      head.className = "wy-panel-head";
      const title = document.createElement("div");
      title.className = "wy-panel-title";
      const sw = document.createElement("i");
      sw.className = "wy-swatch";
      sw.style.background = color;
      title.append(sw, document.createTextNode(`WY ${wy}`));

      const sub = document.createElement("div");
      sub.className = "wy-panel-sub";
      const flWord = flightsWy.length === 1 ? "flight" : "flights";
      sub.textContent = `${flightsWy.length} ${flWord}` + (useSnotel && !snotelWy.length ? " · no SNOTEL yet" : "");
      head.append(title, sub);

      const wrap = document.createElement("div");
      wrap.className = "chartwrap";
      const svg = svgEl("svg", { class: "wy-svg", role: "img", "aria-label": `WY ${wy} snow depth` });
      const tip = document.createElement("div");
      tip.className = "chart-tip";
      tip.hidden = true;
      wrap.append(svg, tip);
      panel.append(head, wrap);
      container.appendChild(panel);
      panels.push({ wy, flightsWy, snotelWy, color, isActiveWy, svg, tip });
    }

    // Pass 2: measure settled SVG widths and render each panel
    for (const { flightsWy, snotelWy, color, isActiveWy, svg, tip } of panels) {
      const snotelByDate = new Map(snotelWy.map((p) => [p[0], p[1]]));
      const rect = svg.getBoundingClientRect();
      const W = Math.max(280, Math.round(rect.width || 460));
      svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
      const pw = W - pad.l - pad.r;
      const ph = H - pad.t - pad.b;

      const X = (doy) => pad.l + ((Math.max(xMin, Math.min(xMax, doy)) - xMin) / (xMax - xMin)) * pw;
      const Y = (val) => pad.t + ph - (val / yMax) * ph;

      // Y grid & labels
      const yStep = yMax <= 1.5 ? 0.5 : (yMax <= 3.5 ? 0.5 : 1.0);
      for (let v = 0; v <= yMax + 1e-6; v += yStep) {
        const y = Y(v);
        svg.appendChild(svgEl("line", { x1: pad.l, x2: W - pad.r, y1: y, y2: y, class: v === 0 ? "axis" : "gridline" }));
        const t = svgEl("text", { x: pad.l - 6, y: y + 4, "text-anchor": "end" });
        t.textContent = `${v.toFixed(1)} m`;
        svg.appendChild(t);
      }

      // Month ticks
      for (const [doy, label] of MONTH_TICKS) {
        const x = X(doy);
        svg.appendChild(svgEl("line", { x1: x, x2: x, y1: pad.t, y2: pad.t + ph, class: "gridline" }));
        const t = svgEl("text", { x: x + 2, y: H - 8, "text-anchor": "start" });
        t.textContent = label;
        svg.appendChild(t);
      }

      // 1. SNOTEL daily series (behind LiDAR points)
      if (snotelWy.length > 1) {
        const linePts = snotelWy.map((p) => `${X(C.waterYearDay(p[0])).toFixed(1)},${Y(p[1]).toFixed(1)}`);
        const firstX = X(C.waterYearDay(snotelWy[0][0])).toFixed(1);
        const lastX = X(C.waterYearDay(snotelWy[snotelWy.length - 1][0])).toFixed(1);
        const baseY = Y(0).toFixed(1);
        svg.appendChild(svgEl("polygon", {
          points: `${firstX},${baseY} ${linePts.join(" ")} ${lastX},${baseY}`,
          class: "snotel-fill",
        }));
        svg.appendChild(svgEl("polyline", {
          points: linePts.join(" "),
          class: "snotel-line",
        }));
      }

      // 2. Dashed vertical reference line for active flight
      if (isActiveWy && fCur) {
        const cx = X(C.waterYearDay(fCur.date));
        svg.appendChild(svgEl("line", { x1: cx, x2: cx, y1: pad.t, y2: pad.t + ph, class: "curline" }));
      }

      // 3. Airborne LiDAR median line & clickable points
      if (flightsWy.length > 1) {
        const pts = flightsWy.map((f) => `${X(C.waterYearDay(f.date)).toFixed(1)},${Y(f.median_depth_m).toFixed(1)}`).join(" ");
        svg.appendChild(svgEl("polyline", { points: pts, class: "lidar-line", stroke: color }));
      }
      for (const f of flightsWy) {
        const cx = X(C.waterYearDay(f.date));
        const cy = Y(f.median_depth_m);
        const dot = svgEl("circle", {
          cx, cy, r: 4.8, fill: color, stroke: "#0a111d", "stroke-width": 1.2, class: "pt",
        });
        dot.addEventListener("mouseenter", () => {
          const sn = snotelByDate.get(f.date);
          const snTxt = sn != null ? ` · SNOTEL ${sn.toFixed(2)} m` : "";
          tip.textContent = `${f.date} · LiDAR ${f.median_depth_m.toFixed(2)} m${snTxt}`;
          tip.hidden = false;
          const left = Math.max(4, Math.min(W - tip.offsetWidth - 4, cx - tip.offsetWidth / 2));
          const top = Math.max(4, cy - 30);
          tip.style.left = `${left}px`;
          tip.style.top = `${top}px`;
        });
        dot.addEventListener("mouseleave", () => { tip.hidden = true; });
        dot.addEventListener("click", () => jumpToFlight(f));
        svg.appendChild(dot);

        if (fCur && f.id === fCur.id) {
          svg.appendChild(svgEl("circle", { cx, cy, r: 8, class: "cur" }));
        }
      }
    }

    drawWxCharts();
  }

  function drawWxCharts() {
    const card = $("wxChartCard");
    const container = $("wxCharts");
    const site = activeSite();
    if (!card || !container || !site) return;

    const stations = site.wx_stations || [];
    if (!showWx || !stations.length) {
      card.hidden = true;
      return;
    }

    const wys = Array.from(checkedWys).sort((a, b) => b - a);
    const items = [];
    for (const wy of wys) {
      for (const st of stations) {
        const daily = (st.series && st.series[String(wy)]) || [];
        if (!daily.length) continue;
        const pts = siteFlights
          .filter((f) => f.water_year === wy && f.wx_depths && f.wx_depths[st.id] != null && !Number.isNaN(C.waterYearDay(f.date)))
          .map((f) => ({ flight: f, depth: f.wx_depths[st.id] }))
          .sort((a, b) => a.flight.date.localeCompare(b.flight.date));
        items.push({ wy, st, daily, pts });
      }
    }

    if (!items.length) {
      card.hidden = true;
      return;
    }
    card.hidden = false;

    let yMax = 0.5;
    for (const { daily, pts } of items) {
      for (const p of daily) { if (p[1] > yMax) yMax = p[1]; }
      for (const p of pts) { if (p.depth > yMax) yMax = p.depth; }
    }
    yMax = Math.ceil(yMax * 2) / 2;

    const fCur = currentFlight();
    const xMin = 0, xMax = 304;
    const H = 210;
    const pad = { l: 42, r: 14, t: 12, b: 26 };

    container.innerHTML = "";
    const panels = [];
    for (const { wy, st, daily, pts } of items) {
      const color = wyColorMap.get(wy) || "#7dd3f0";
      const isActiveWy = Boolean(fCur && fCur.water_year === wy);

      const panel = document.createElement("div");
      panel.className = isActiveWy ? "wy-panel active" : "wy-panel";

      const head = document.createElement("div");
      head.className = "wy-panel-head";
      const title = document.createElement("div");
      title.className = "wy-panel-title";
      const sw = document.createElement("i");
      sw.className = "wy-swatch";
      sw.style.background = color;
      title.append(sw, document.createTextNode(`${st.short_name || st.name} · WY ${wy}`));

      const sub = document.createElement("div");
      sub.className = "wy-panel-sub";
      const flWord = pts.length === 1 ? "flight" : "flights";
      sub.append(document.createTextNode(`${pts.length} ${flWord}`));
      if (st.url) {
        sub.append(document.createTextNode(" · "));
        const a = document.createElement("a");
        a.className = "inline-link";
        a.href = st.url;
        a.target = "_blank";
        a.rel = "noopener";
        a.textContent = "Live ↗";
        sub.append(a);
      }
      head.append(title, sub);

      const wrap = document.createElement("div");
      wrap.className = "chartwrap";
      const svg = svgEl("svg", { class: "wy-svg", role: "img", "aria-label": `${st.name} WY ${wy} snow depth` });
      const tip = document.createElement("div");
      tip.className = "chart-tip";
      tip.hidden = true;
      wrap.append(svg, tip);
      panel.append(head, wrap);
      container.appendChild(panel);
      panels.push({ st, daily, pts, color, isActiveWy, svg, tip });
    }

    for (const { st, daily, pts, color, isActiveWy, svg, tip } of panels) {
      const dailyByDate = new Map(daily.map((p) => [p[0], p[1]]));
      const rect = svg.getBoundingClientRect();
      const W = Math.max(280, Math.round(rect.width || 460));
      svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
      const pw = W - pad.l - pad.r;
      const ph = H - pad.t - pad.b;

      const X = (doy) => pad.l + ((Math.max(xMin, Math.min(xMax, doy)) - xMin) / (xMax - xMin)) * pw;
      const Y = (val) => pad.t + ph - (val / yMax) * ph;

      const yStep = yMax <= 1.5 ? 0.5 : (yMax <= 3.5 ? 0.5 : 1.0);
      for (let v = 0; v <= yMax + 1e-6; v += yStep) {
        const y = Y(v);
        svg.appendChild(svgEl("line", { x1: pad.l, x2: W - pad.r, y1: y, y2: y, class: v === 0 ? "axis" : "gridline" }));
        const t = svgEl("text", { x: pad.l - 6, y: y + 4, "text-anchor": "end" });
        t.textContent = `${v.toFixed(1)} m`;
        svg.appendChild(t);
      }
      for (const [doy, label] of MONTH_TICKS) {
        const x = X(doy);
        svg.appendChild(svgEl("line", { x1: x, x2: x, y1: pad.t, y2: pad.t + ph, class: "gridline" }));
        const t = svgEl("text", { x: x + 2, y: H - 8, "text-anchor": "start" });
        t.textContent = label;
        svg.appendChild(t);
      }

      if (daily.length > 1) {
        const linePts = daily.map((p) => `${X(C.waterYearDay(p[0])).toFixed(1)},${Y(p[1]).toFixed(1)}`);
        const firstX = X(C.waterYearDay(daily[0][0])).toFixed(1);
        const lastX = X(C.waterYearDay(daily[daily.length - 1][0])).toFixed(1);
        const baseY = Y(0).toFixed(1);
        svg.appendChild(svgEl("polygon", {
          points: `${firstX},${baseY} ${linePts.join(" ")} ${lastX},${baseY}`,
          class: "snotel-fill",
        }));
        svg.appendChild(svgEl("polyline", {
          points: linePts.join(" "),
          class: "snotel-line",
        }));
      }

      if (isActiveWy && fCur) {
        const cx = X(C.waterYearDay(fCur.date));
        svg.appendChild(svgEl("line", { x1: cx, x2: cx, y1: pad.t, y2: pad.t + ph, class: "curline" }));
      }

      if (pts.length > 1) {
        const lineStr = pts.map((p) => `${X(C.waterYearDay(p.flight.date)).toFixed(1)},${Y(p.depth).toFixed(1)}`).join(" ");
        svg.appendChild(svgEl("polyline", { points: lineStr, class: "lidar-line", stroke: color }));
      }
      for (const p of pts) {
        const f = p.flight;
        const cx = X(C.waterYearDay(f.date));
        const cy = Y(p.depth);
        const dot = svgEl("circle", {
          cx, cy, r: 4.8, fill: color, stroke: "#0a111d", "stroke-width": 1.2, class: "pt",
        });
        dot.addEventListener("mouseenter", () => {
          const wx = dailyByDate.get(f.date);
          const wxTxt = wx != null ? ` · ${st.short_name || "Station"} ${wx.toFixed(2)} m` : "";
          tip.textContent = `${f.date} · LiDAR 5 m ${p.depth.toFixed(2)} m${wxTxt}`;
          tip.hidden = false;
          const left = Math.max(4, Math.min(W - tip.offsetWidth - 4, cx - tip.offsetWidth / 2));
          const top = Math.max(4, cy - 30);
          tip.style.left = `${left}px`;
          tip.style.top = `${top}px`;
        });
        dot.addEventListener("mouseleave", () => { tip.hidden = true; });
        dot.addEventListener("click", () => jumpToFlight(f));
        svg.appendChild(dot);

        if (fCur && f.id === fCur.id) {
          svg.appendChild(svgEl("circle", { cx, cy, r: 8, class: "cur" }));
        }
      }
    }
  }

  // ---------------------------------------------------------------- pointer / pan / zoom
  function wireMapEvents() {
    const cv = $("map");
    let drag = null;
    const pointers = new Map();
    let pinchDist = 0;

    cv.addEventListener("pointerdown", (e) => {
      cv.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size === 1) {
        drag = { x: e.clientX, y: e.clientY, tx: view.tx, ty: view.ty, moved: false };
      } else if (pointers.size === 2) {
        const [a, b] = Array.from(pointers.values());
        pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
        drag = null;
      }
    });

    cv.addEventListener("pointermove", (e) => {
      if (!pointers.has(e.pointerId)) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size === 2 && pinchDist > 0) {
        const [a, b] = Array.from(pointers.values());
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        const r = cv.getBoundingClientRect();
        zoomAt(d / pinchDist, (a.x + b.x) / 2 - r.left, (a.y + b.y) / 2 - r.top);
        pinchDist = d;
      } else if (drag) {
        const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
        if (Math.hypot(dx, dy) > 4) drag.moved = true;
        if (drag.moved) {
          view.tx = drag.tx + dx;
          view.ty = drag.ty + dy;
          view.userMoved = true;
          draw();
        }
      }
    });

    const endPtr = (e) => {
      if (drag && !drag.moved && current) {
        const r = cv.getBoundingClientRect();
        const col = Math.floor((e.clientX - r.left - view.tx) / view.scale);
        const row = Math.floor((e.clientY - r.top - view.ty) / view.scale);
        if (col >= 0 && col < current.w && row >= 0 && row < current.h) {
          selected = [col, row];
          draw();
          updateReadout();
        }
      }
      pointers.delete(e.pointerId);
      if (pointers.size < 2) pinchDist = 0;
      if (pointers.size === 0) drag = null;
    };
    cv.addEventListener("pointerup", endPtr);
    cv.addEventListener("pointercancel", endPtr);

    cv.addEventListener("wheel", (e) => {
      e.preventDefault();
      const r = cv.getBoundingClientRect();
      zoomAt(e.deltaY < 0 ? 1.25 : 0.8, e.clientX - r.left, e.clientY - r.top);
    }, { passive: false });
  }

  // ---------------------------------------------------------------- UI wiring & init
  function wireControls() {
    $("siteSelect").addEventListener("change", (e) => selectSite(e.target.value));
    $("wySelect").addEventListener("change", (e) => {
      activeWyFilter = e.target.value;
      applyWyFilter(true);
    });
    $("prev").addEventListener("click", () => show(cur - 1));
    $("next").addEventListener("click", () => show(cur + 1));
    $("slider").addEventListener("input", (e) => show(Number(e.target.value)));
    $("flightSelect").addEventListener("change", (e) => {
      const idx = visibleFlights.findIndex((f) => f.id === e.target.value);
      if (idx >= 0) show(idx);
    });

    $("zoomIn").addEventListener("click", () => {
      const r = $("map").getBoundingClientRect();
      zoomAt(1.4, r.width / 2, r.height / 2);
    });
    $("zoomOut").addEventListener("click", () => {
      const r = $("map").getBoundingClientRect();
      zoomAt(1 / 1.4, r.width / 2, r.height / 2);
    });
    $("zoomFit").addEventListener("click", () => { fit(); draw(); });

    $("autoRange").addEventListener("change", (e) => {
      autoRange = e.target.checked;
      if (autoRange) { applyAutoRange(); draw(); }
    });
    const onRangeEdit = () => {
      const lo = parseFloat($("dmin").value), hi = parseFloat($("dmax").value);
      if (Number.isFinite(lo) && Number.isFinite(hi) && hi > lo) {
        autoRange = false;
        $("autoRange").checked = false;
        dmin = lo; dmax = hi;
        recolour(); drawLegend(); draw();
      }
    };
    $("dmin").addEventListener("change", onRangeEdit);
    $("dmax").addEventListener("change", onRangeEdit);

    $("showSnotel").addEventListener("change", (e) => {
      showSnotel = e.target.checked;
      const site = activeSite();
      $("snotelLegend").hidden = !site || !site.snotel || !showSnotel;
      draw();
      drawCharts();
    });

    $("showWx").addEventListener("change", (e) => {
      showWx = e.target.checked;
      const site = activeSite();
      const hasWx = Boolean(site && site.wx_stations && site.wx_stations.length > 0);
      $("wxLegend").hidden = !hasWx || !showWx;
      draw();
      drawWxCharts();
    });

    $("wyAll").addEventListener("click", () => {
      const site = activeSite();
      if (!site) return;
      checkedWys = new Set(wyListForSite(site));
      syncWyCheckboxInputs();
      drawCharts();
    });
    $("wyNone").addEventListener("click", () => {
      const f = currentFlight();
      checkedWys = new Set(f ? [f.water_year] : []);
      syncWyCheckboxInputs();
      drawCharts();
    });

    window.addEventListener("keydown", (e) => {
      if (e.target && /INPUT|SELECT|TEXTAREA/.test(e.target.tagName)) return;
      if (e.key === "ArrowLeft") show(cur - 1);
      else if (e.key === "ArrowRight") show(cur + 1);
    });
    window.addEventListener("resize", () => {
      if (current && !view.userMoved) fit();
      scheduleDraw();
      drawCharts();
    });
    if (window.ResizeObserver) {
      new ResizeObserver(() => {
        if (current && !view.userMoved) fit();
        scheduleDraw();
      }).observe($("mapwrap"));
    }
  }

  async function init() {
    wireMapEvents();
    wireControls();
    try {
      const res = await fetch(`index.json?nocache=${Date.now()}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`index.json: HTTP ${res.status}`);
      index = await res.json();

      // Verify browser preserves raw pixel bytes using sentinel.png
      const sent = await readBytes(`${index.sentinel.url}?v=${encodeURIComponent(index.export_utc || "")}`);
      if (!C.sentinelOk(sent.raw, index.sentinel.values)) {
        throw new Error("Browser altered pixel values during PNG decode; depths cannot be displayed safely.");
      }

      if (index.display) {
        dmin = index.display.min_m ?? 0;
        dmax = index.display.max_m ?? 2.5;
        $("dmin").value = dmin.toFixed(2);
        $("dmax").value = dmax.toFixed(2);
        if (index.display.auto_percentiles) {
          const [pLo, pHi] = index.display.auto_percentiles;
          $("autoLabel").textContent = `Auto: middle ${pHi - pLo}% (${pLo}–${pHi}%)`;
        }
      }
      drawLegend();

      if (index.export_utc) {
        $("status").textContent = `Updated ${index.export_utc.replace("T", " ").replace("Z", " UTC")}`;
      }

      const siteIds = Object.keys(index.sites || {}).filter((k) => (index.sites[k].flights || []).length > 0);
      if (!siteIds.length) {
        showError("No airborne LiDAR snow-depth flights found in index.json.");
        return;
      }
      const sSel = $("siteSelect");
      sSel.innerHTML = "";
      for (const sid of siteIds) {
        const opt = document.createElement("option");
        opt.value = sid;
        opt.textContent = index.sites[sid].name || sid;
        sSel.appendChild(opt);
      }
      selectSite(siteIds[0]);
    } catch (e) {
      showError(`Viewer failed to load: ${e.message}`);
      $("status").textContent = "Error";
    }
  }

  init();
})();
