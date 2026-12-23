const DB_NAME = "sahne_studyo_v2_db";
const STORE_HANDLES = "handles";
const MAX_HISTORY = 25;
const WORK_MAX_DIM = 1150;

const el = (id) => document.getElementById(id);
const canvas = el("mainCanvas");
const ctx = canvas.getContext("2d", { willReadFrequently: true });

let sourceDir = null;
let outputDir = null;

let queue = [];
let activeIndex = -1;
let pendingCorsIndex = -1;

let baseImg = null;
let workW = 0;
let workH = 0;

const maskCanvas = document.createElement("canvas");
const maskCtx = maskCanvas.getContext("2d", { willReadFrequently: true });

let maskHistory = [];
let historyIndex = -1;

let isPointerDown = false;
let spacePressed = false;
let lastPt = null;
let lassoPoints = [];
let cursorPt = null;

let zoomLevel = 1;
let panX = 0;
let panY = 0;
let panStart = null;

const BUILTIN_PRESETS = {
  cinema_sketch: { styleMode: "sketch", edgeThreshold: 48, edgeThickness: 1, colorLevels: 5, contrastVal: 120, bgMode: "paper" },
  okey_comic: { styleMode: "comic", edgeThreshold: 52, edgeThickness: 2, colorLevels: 6, contrastVal: 115, bgMode: "transparent" },
  clean_cut: { styleMode: "clean", edgeThreshold: 55, edgeThickness: 1, colorLevels: 8, contrastVal: 100, bgMode: "transparent" },
  flat_vector: { styleMode: "poster", edgeThreshold: 65, edgeThickness: 1, colorLevels: 5, contrastVal: 115, bgMode: "transparent" }
};

function log(msg) {
  el("logBox").textContent = msg;
}

/* ---------------- IndexedDB Klasör İzni Hafızası ---------------- */
function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE_HANDLES);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveHandle(key, handle) {
  const db = await openDB();
  const tx = db.transaction(STORE_HANDLES, "readwrite");
  tx.objectStore(STORE_HANDLES).put(handle, key);
}

async function loadHandle(key) {
  const db = await openDB();
  return new Promise((resolve) => {
    const tx = db.transaction(STORE_HANDLES, "readonly");
    const req = tx.objectStore(STORE_HANDLES).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => resolve(null);
  });
}

async function verifyPermission(handle, writable = false) {
  if (!handle) return false;
  const opts = writable ? { mode: "readwrite" } : { mode: "read" };
  if ((await handle.queryPermission(opts)) === "granted") return true;
  return (await handle.requestPermission(opts)) === "granted";
}

function updateFolderStatus() {
  const s = sourceDir ? sourceDir.name : "yok";
  const o = outputDir ? outputDir.name : "tarayıcı indirmesi";
  el("statusText").textContent = `Kaynak: ${s} | Çıktı: ${o}`;
}

async function ensureOutputSubdirs() {
  if (!outputDir) return;
  await outputDir.getDirectoryHandle("masked", { create: true });
  await outputDir.getDirectoryHandle("styled", { create: true });
  await outputDir.getDirectoryHandle("svg", { create: true });
}

/* ---------------- Maske Geçmişi (Undo / Redo) ---------------- */
function syncHistoryButtons() {
  el("btnUndoMask").disabled = historyIndex <= 0;
  el("btnRedoMask").disabled = historyIndex >= maskHistory.length - 1;
}

function resetMaskHistory(initialSnap) {
  maskHistory = initialSnap ? [initialSnap] : [];
  historyIndex = initialSnap ? 0 : -1;
  syncHistoryButtons();
}

function captureMaskSnapshot() {
  if (!workW || !workH) return;
  const snap = maskCtx.getImageData(0, 0, workW, workH);
  maskHistory = maskHistory.slice(0, historyIndex + 1);
  maskHistory.push(snap);
  if (maskHistory.length > MAX_HISTORY) maskHistory.shift();
  historyIndex = maskHistory.length - 1;
  if (queue[activeIndex]) {
    queue[activeIndex].savedMask = snap;
  }
  syncHistoryButtons();
}

function undoMask() {
  if (historyIndex <= 0) return log("Geri alınacak maske adımı yok.");
  historyIndex--;
  maskCtx.putImageData(maskHistory[historyIndex], 0, 0);
  if (queue[activeIndex]) queue[activeIndex].savedMask = maskHistory[historyIndex];
  syncHistoryButtons();
  renderStage();
  log(`Maske geri alındı (${historyIndex + 1}/${maskHistory.length})`);
}

function redoMask() {
  if (historyIndex >= maskHistory.length - 1) return log("İleri alınacak maske adımı yok.");
  historyIndex++;
  maskCtx.putImageData(maskHistory[historyIndex], 0, 0);
  if (queue[activeIndex]) queue[activeIndex].savedMask = maskHistory[historyIndex];
  syncHistoryButtons();
  renderStage();
  log(`Maske ileri alındı (${historyIndex + 1}/${maskHistory.length})`);
}

/* ---------------- Maske Yardımcı İşlemleri ---------------- */
function fillMaskAll() {
  if (!baseImg) return;
  maskCtx.globalCompositeOperation = "source-over";
  maskCtx.fillStyle = "#fff";
  maskCtx.fillRect(0, 0, workW, workH);
  captureMaskSnapshot();
  renderStage();
  log("Tüm sahne maskeye dahil edildi.");
}

function clearMaskAll() {
  if (!baseImg) return;
  maskCtx.clearRect(0, 0, workW, workH);
  captureMaskSnapshot();
  renderStage();
  log("Maske sıfırlandı. Fırça veya Kement ile sadece istediğin kişileri/eşyayı seçebilirsin.");
}

function invertMask() {
  if (!baseImg) return;
  const imgData = maskCtx.getImageData(0, 0, workW, workH);
  const d = imgData.data;
  for (let i = 0; i < d.length; i += 4) {
    const a = 255 - d[i + 3];
    d[i] = 255;
    d[i + 1] = 255;
    d[i + 2] = 255;
    d[i + 3] = a;
  }
  maskCtx.putImageData(imgData, 0, 0);
  captureMaskSnapshot();
  renderStage();
  log("Maske ters çevrildi.");
}

// Bağlantılı bileşen analizi ile ufak kopuk maske adacıklarını temizler
function cleanMaskIslands(minPixels = 180) {
  if (!baseImg) return;
  const imgData = maskCtx.getImageData(0, 0, workW, workH);
  const d = imgData.data;
  const total = workW * workH;
  const visited = new Uint8Array(total);
  const stack = new Int32Array(total);

  for (let idx = 0; idx < total; idx++) {
    if (visited[idx] || d[idx * 4 + 3] < 128) continue;
    let top = 0;
    const component = [];
    stack[top++] = idx;
    visited[idx] = 1;

    while (top > 0) {
      const cur = stack[--top];
      component.push(cur);
      const x = cur % workW;
      const y = (cur / workW) | 0;

      const neighbors = [
        x > 0 ? cur - 1 : -1,
        x < workW - 1 ? cur + 1 : -1,
        y > 0 ? cur - workW : -1,
        y < workH - 1 ? cur + workW : -1
      ];
      for (let n = 0; n < 4; n++) {
        const nb = neighbors[n];
        if (nb >= 0 && !visited[nb] && d[nb * 4 + 3] >= 128) {
          visited[nb] = 1;
          stack[top++] = nb;
        }
      }
    }

    if (component.length < minPixels) {
      for (let k = 0; k < component.length; k++) {
        d[component[k] * 4 + 3] = 0;
      }
    }
  }

  maskCtx.putImageData(imgData, 0, 0);
  captureMaskSnapshot();
  renderStage();
  log("Maske üzerindeki kopuk ufak gürültüler temizlendi.");
}

/* ---------------- Kuyruk Yönetimi ---------------- */
function renderQueue() {
  const ul = el("queueList");
  ul.innerHTML = "";
  el("queueCount").textContent = `${queue.length} görsel`;

  queue.forEach((item, i) => {
    const li = document.createElement("li");
    if (i === activeIndex) li.classList.add("active");

    const badgeClass = item.corsError ? "err" : item.done ? "ok" : "";
    const top = document.createElement("div");
    top.className = "q-top";
    top.innerHTML = `<span class="q-name" title="${item.name}">${item.name}</span><span class="q-badge ${badgeClass}">${item.status}</span>`;
    li.appendChild(top);

    if (item.corsError && item.rawUrl) {
      const help = document.createElement("div");
      help.className = "q-cors-help";
      help.innerHTML = `<span>CORS engeli:</span><a href="${item.rawUrl}" target="_blank" rel="noopener">Aç &amp; Kopyala (Ctrl+V)</a>`;
      help.querySelector("a").onclick = (ev) => {
        ev.stopPropagation();
        pendingCorsIndex = i;
        log("Görsel yeni sekmede açıldı: Sağ tık -> Resmi Kopyala -> buraya dönüp Ctrl+V yap.");
      };
      li.appendChild(help);
    }

    li.onclick = () => {
      if (item.corsError) {
        pendingCorsIndex = i;
        log("Bu URL CORS korumalı. Sağdaki bağlantıdan açıp Resmi Kopyala -> Ctrl+V ile yapıştır.");
        return;
      }
      selectItem(i);
    };
    ul.appendChild(li);
  });
}

async function selectItem(index) {
  if (index < 0 || index >= queue.length) return;
  const item = queue[index];
  if (item.corsError) return;

  activeIndex = index;
  renderQueue();

  const img = new Image();
  img.onload = () => {
    baseImg = img;
    const scale = Math.min(1, WORK_MAX_DIM / Math.max(img.naturalWidth, img.naturalHeight));
    workW = Math.max(1, Math.round(img.naturalWidth * scale));
    workH = Math.max(1, Math.round(img.naturalHeight * scale));

    canvas.width = workW;
    canvas.height = workH;
    maskCanvas.width = workW;
    maskCanvas.height = workH;

    if (item.savedMask && item.savedMask.width === workW && item.savedMask.height === workH) {
      maskCtx.putImageData(item.savedMask, 0, 0);
    } else {
      maskCtx.clearRect(0, 0, workW, workH);
      maskCtx.fillStyle = "#fff";
      maskCtx.fillRect(0, 0, workW, workH);
    }

    resetMaskHistory(maskCtx.getImageData(0, 0, workW, workH));
    resetZoom();
    renderStage();
    log(`Hazır: ${item.name} (Orijinal: ${img.naturalWidth}x${img.naturalHeight}, Çalışma: ${workW}x${workH})`);
  };
  img.onerror = () => log(`Görsel okunamadı: ${item.name}`);
  img.src = item.url;
}

/* ---------------- Sobel Kenar & Stil Motoru ---------------- */
function getSettings() {
  return {
    styleMode: el("styleMode").value,
    edgeThreshold: Number(el("edgeThreshold").value),
    edgeThickness: Number(el("edgeThickness").value),
    colorLevels: Number(el("colorLevels").value),
    contrast: Number(el("contrastVal").value) / 100,
    bgMode: el("bgMode").value,
    feather: Number(el("maskFeather").value)
  };
}

function computeSobelEdges(srcData, w, h, threshold, thickness) {
  const gray = new Float32Array(w * h);
  for (let i = 0, p = 0; i < srcData.length; i += 4, p++) {
    gray[p] = 0.299 * srcData[i] + 0.587 * srcData[i + 1] + 0.114 * srcData[i + 2];
  }

  const edge = new Uint8Array(w * h);
  const limit = 210 - threshold; // düşük slider = daha az çizgi, yüksek = daha yoğun detay
  const cut = Math.max(18, limit);

  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const idx = y * w + x;
      const gx =
        -gray[idx - w - 1] + gray[idx - w + 1] +
        -2 * gray[idx - 1] + 2 * gray[idx + 1] +
        -gray[idx + w - 1] + gray[idx + w + 1];
      const gy =
        -gray[idx - w - 1] - 2 * gray[idx - w] - gray[idx - w + 1] +
        gray[idx + w - 1] + 2 * gray[idx + w] + gray[idx + w + 1];
      const mag = Math.hypot(gx, gy);
      if (mag > cut) edge[idx] = Math.min(255, ((mag - cut) * 1.6) | 0);
    }
  }

  if (thickness <= 1) return edge;

  // Dilate (çizgi kalınlaştırma)
  const out = new Uint8Array(edge);
  const rad = thickness - 1;
  for (let y = rad; y < h - rad; y++) {
    for (let x = rad; x < w - rad; x++) {
      const v = edge[y * w + x];
      if (v === 0) continue;
      for (let dy = -rad; dy <= rad; dy++) {
        for (let dx = -rad; dx <= rad; dx++) {
          const ni = (y + dy) * w + (x + dx);
          if (v > out[ni]) out[ni] = v;
        }
      }
    }
  }
  return out;
}

function buildFeatheredMask(maskSource, w, h, featherPx) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const cctx = c.getContext("2d");
  if (featherPx > 0) {
    cctx.filter = `blur(${featherPx}px)`;
  }
  cctx.drawImage(maskSource, 0, 0, w, h);
  return c;
}

function renderStyledResult(sourceImg, maskSource, targetW, targetH, cfg) {
  const out = document.createElement("canvas");
  out.width = targetW;
  out.height = targetH;
  const octx = out.getContext("2d", { willReadFrequently: true });

  // Ham görüntü
  const srcC = document.createElement("canvas");
  srcC.width = targetW;
  srcC.height = targetH;
  const sctx = srcC.getContext("2d", { willReadFrequently: true });
  sctx.drawImage(sourceImg, 0, 0, targetW, targetH);

  if (cfg.styleMode !== "clean") {
    const imgData = sctx.getImageData(0, 0, targetW, targetH);
    const d = imgData.data;
    const step = 255 / Math.max(2, cfg.colorLevels - 1);
    const edges = computeSobelEdges(d, targetW, targetH, cfg.edgeThreshold, cfg.edgeThickness);

    for (let i = 0, p = 0; i < d.length; i += 4, p++) {
      let r = (d[i] - 128) * cfg.contrast + 128;
      let g = (d[i + 1] - 128) * cfg.contrast + 128;
      let b = (d[i + 2] - 128) * cfg.contrast + 128;
      r = Math.max(0, Math.min(255, r));
      g = Math.max(0, Math.min(255, g));
      b = Math.max(0, Math.min(255, b));

      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const e = edges[p];

      if (cfg.styleMode === "sketch") {
        const shade = lum > 175 ? 248 : lum > 120 ? 228 : 202;
        const stroke = Math.max(22, shade - e * 1.15);
        d[i] = stroke;
        d[i + 1] = stroke - 2;
        d[i + 2] = stroke - 5;
      } else if (cfg.styleMode === "mono_ink") {
        const bw = lum > 135 && e < 70 ? 250 : 22;
        d[i] = d[i + 1] = d[i + 2] = bw;
      } else if (cfg.styleMode === "poster") {
        d[i] = Math.round(Math.round(r / step) * step);
        d[i + 1] = Math.round(Math.round(g / step) * step);
        d[i + 2] = Math.round(Math.round(b / step) * step);
      } else if (cfg.styleMode === "comic") {
        const pr = Math.round(Math.round(r / step) * step);
        const pg = Math.round(Math.round(g / step) * step);
        const pb = Math.round(Math.round(b / step) * step);
        const ink = e > 55 ? Math.max(0, 1 - e / 210) : 1;
        d[i] = (pr * ink) | 0;
        d[i + 1] = (pg * ink) | 0;
        d[i + 2] = (pb * ink) | 0;
      }
    }
    sctx.putImageData(imgData, 0, 0);
  }

  // Maske kesimi
  const featheredMask = buildFeatheredMask(maskSource, targetW, targetH, cfg.feather);
  sctx.globalCompositeOperation = "destination-in";
  sctx.drawImage(featheredMask, 0, 0, targetW, targetH);

  // İsteğe bağlı kağıt veya beyaz arka plan
  if (cfg.bgMode === "paper") {
    octx.fillStyle = "#f4efe4";
    octx.fillRect(0, 0, targetW, targetH);
  } else if (cfg.bgMode === "white") {
    octx.fillStyle = "#ffffff";
    octx.fillRect(0, 0, targetW, targetH);
  }

  octx.drawImage(srcC, 0, 0);
  return out;
}

/* ---------------- Sahne Çizimi ---------------- */
function renderStage() {
  if (!baseImg) return;
  const cfg = getSettings();

  const styledC = renderStyledResult(baseImg, maskCanvas, workW, workH, cfg);
  ctx.clearRect(0, 0, workW, workH);

  // Hayalet arka plan (silinen alanları hafif görmek için)
  const ghost = Number(el("ghostOpacity").value) / 100;
  if (ghost > 0 && cfg.bgMode === "transparent") {
    ctx.save();
    ctx.globalAlpha = ghost;
    ctx.drawImage(baseImg, 0, 0, workW, workH);
    ctx.restore();
  }

  // Önce / Sonra bölme
  const splitX = Math.round((Number(el("splitRange").value) / 100) * workW);
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, splitX, workH);
  ctx.clip();
  ctx.drawImage(styledC, 0, 0);
  ctx.restore();

  if (splitX < workW) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(splitX, 0, workW - splitX, workH);
    ctx.clip();
    ctx.drawImage(baseImg, 0, 0, workW, workH);
    ctx.restore();

    ctx.strokeStyle = "#4c8dff";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(splitX, 0);
    ctx.lineTo(splitX, workH);
    ctx.stroke();
  }

  // Aktif kement önizlemesi
  if (lassoPoints.length > 1) {
    ctx.save();
    ctx.strokeStyle = el("toolMode").value === "lassoSub" ? "#ff5c70" : "#3ecf8e";
    ctx.lineWidth = 2;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(lassoPoints[0].x, lassoPoints[0].y);
    for (let i = 1; i < lassoPoints.length; i++) {
      ctx.lineTo(lassoPoints[i].x, lassoPoints[i].y);
    }
    ctx.stroke();
    ctx.restore();
  }

  // Fırça halkası önizlemesi
  const mode = el("toolMode").value;
  if (cursorPt && (mode === "brush" || mode === "erase") && !spacePressed) {
    ctx.save();
    ctx.strokeStyle = mode === "erase" ? "rgba(255,92,112,0.85)" : "rgba(76,141,255,0.85)";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(cursorPt.x, cursorPt.y, Number(el("brushSize").value) / 2, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }
}

/* ---------------- Yakınlaştırma & Kaydırma ---------------- */
function applyCanvasTransform() {
  canvas.style.transform = `translate(${panX}px, ${panY}px) scale(${zoomLevel})`;
  el("zoomText").textContent = `${Math.round(zoomLevel * 100)}%`;
}

function resetZoom() {
  zoomLevel = 1;
  panX = 0;
  panY = 0;
  applyCanvasTransform();
}

/* ---------------- Çizim ve Kement Etkileşimi ---------------- */
function getCanvasPoint(e) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: ((e.clientX - rect.left) / rect.width) * canvas.width,
    y: ((e.clientY - rect.top) / rect.height) * canvas.height
  };
}

function strokeBrush(pt) {
  const mode = el("toolMode").value;
  const size = Number(el("brushSize").value);
  maskCtx.save();
  maskCtx.lineCap = "round";
  maskCtx.lineJoin = "round";
  maskCtx.lineWidth = size;
  maskCtx.globalCompositeOperation = mode === "erase" ? "destination-out" : "source-over";
  maskCtx.strokeStyle = "#fff";
  maskCtx.fillStyle = "#fff";

  maskCtx.beginPath();
  if (lastPt) {
    maskCtx.moveTo(lastPt.x, lastPt.y);
    maskCtx.lineTo(pt.x, pt.y);
    maskCtx.stroke();
  } else {
    maskCtx.arc(pt.x, pt.y, size / 2, 0, Math.PI * 2);
    maskCtx.fill();
  }
  maskCtx.restore();
  lastPt = pt;
}

function commitLasso() {
  if (lassoPoints.length < 3) {
    lassoPoints = [];
    renderStage();
    return;
  }
  const mode = el("toolMode").value;
  maskCtx.save();
  maskCtx.globalCompositeOperation = mode === "lassoSub" ? "destination-out" : "source-over";
  maskCtx.fillStyle = "#fff";
  maskCtx.beginPath();
  maskCtx.moveTo(lassoPoints[0].x, lassoPoints[0].y);
  for (let i = 1; i < lassoPoints.length; i++) {
    maskCtx.lineTo(lassoPoints[i].x, lassoPoints[i].y);
  }
  maskCtx.closePath();
  maskCtx.fill();
  maskCtx.restore();
  lassoPoints = [];
  captureMaskSnapshot();
  renderStage();
}

canvas.addEventListener("pointerdown", (e) => {
  if (!baseImg) return;
  canvas.setPointerCapture(e.pointerId);
  isPointerDown = true;

  const mode = el("toolMode").value;
  if (spacePressed || mode === "pan") {
    panStart = { x: e.clientX - panX, y: e.clientY - panY };
    return;
  }

  const pt = getCanvasPoint(e);
  if (mode === "lassoAdd" || mode === "lassoSub") {
    lassoPoints = [pt];
    renderStage();
    return;
  }

  lastPt = null;
  strokeBrush(pt);
  renderStage();
});

canvas.addEventListener("pointermove", (e) => {
  if (!baseImg) return;
  cursorPt = getCanvasPoint(e);

  if (!isPointerDown) {
    renderStage();
    return;
  }

  const mode = el("toolMode").value;
  if (panStart) {
    panX = e.clientX - panStart.x;
    panY = e.clientY - panStart.y;
    applyCanvasTransform();
    return;
  }

  if (mode === "lassoAdd" || mode === "lassoSub") {
    lassoPoints.push(cursorPt);
    renderStage();
    return;
  }

  strokeBrush(cursorPt);
  renderStage();
});

function endPointer() {
  if (!isPointerDown) return;
  isPointerDown = false;

  if (panStart) {
    panStart = null;
    return;
  }

  const mode = el("toolMode").value;
  if (mode === "lassoAdd" || mode === "lassoSub") {
    commitLasso();
    return;
  }

  if (mode === "brush" || mode === "erase") {
    lastPt = null;
    captureMaskSnapshot();
  }
}

canvas.addEventListener("pointerup", endPointer);
canvas.addEventListener("pointercancel", endPointer);
canvas.addEventListener("pointerleave", () => {
  cursorPt = null;
  if (!isPointerDown) renderStage();
});

/* ---------------- Gerçek SVG Vektörleştirici (Hızlı RLE) ---------------- */
function canvasToOptimizedSvg(styledCanvas, maxSvgDim = 720) {
  const scale = Math.min(1, maxSvgDim / Math.max(styledCanvas.width, styledCanvas.height));
  const w = Math.max(1, Math.round(styledCanvas.width * scale));
  const h = Math.max(1, Math.round(styledCanvas.height * scale));

  const tmp = document.createElement("canvas");
  tmp.width = w;
  tmp.height = h;
  const tctx = tmp.getContext("2d", { willReadFrequently: true });
  tctx.drawImage(styledCanvas, 0, 0, w, h);

  const d = tctx.getImageData(0, 0, w, h).data;
  const colorRuns = new Map();
  const qStep = 24; // renkleri gruplayıp SVG boyutunu hafif tutar

  for (let y = 0; y < h; y++) {
    let x = 0;
    while (x < w) {
      const idx = (y * w + x) * 4;
      const a = d[idx + 3];
      if (a < 110) {
        x++;
        continue;
      }
      const r = Math.min(255, Math.round(d[idx] / qStep) * qStep);
      const g = Math.min(255, Math.round(d[idx + 1] / qStep) * qStep);
      const b = Math.min(255, Math.round(d[idx + 2] / qStep) * qStep);
      const hex = `#${((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1)}`;

      let runLen = 1;
      while (x + runLen < w) {
        const ni = (y * w + x + runLen) * 4;
        if (d[ni + 3] < 110) break;
        const nr = Math.min(255, Math.round(d[ni] / qStep) * qStep);
        const ng = Math.min(255, Math.round(d[ni + 1] / qStep) * qStep);
        const nb = Math.min(255, Math.round(d[ni + 2] / qStep) * qStep);
        if (nr !== r || ng !== g || nb !== b) break;
        runLen++;
      }

      if (!colorRuns.has(hex)) colorRuns.set(hex, []);
      colorRuns.get(hex).push(`M${x} ${y}h${runLen}v1h-${runLen}z`);
      x += runLen;
    }
  }

  const paths = [];
  for (const [hex, segs] of colorRuns.entries()) {
    paths.push(`<path fill="${hex}" d="${segs.join("")}"/>`);
  }

  return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${styledCanvas.width}" height="${styledCanvas.height}" shape-rendering="crispEdges">\n${paths.join("\n")}\n</svg>`;
}

/* ---------------- Dışa Aktarım (Klasöre veya İndirmeye) ---------------- */
async function saveFileSmart(subFolder, fileName, blob) {
  if (outputDir && (await verifyPermission(outputDir, true))) {
    await ensureOutputSubdirs();
    const sub = await outputDir.getDirectoryHandle(subFolder, { create: true });
    const fh = await sub.getFileHandle(fileName, { create: true });
    const writable = await fh.createWritable();
    await writable.write(blob);
    await writable.close();
    return `outputs/${subFolder}/${fileName}`;
  }

  // Klasör seçilmediyse tarayıcıdan doğrudan indir
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  return `İndirilenler/${fileName}`;
}

async function exportCurrent(kind = "styled") {
  const item = queue[activeIndex];
  if (!item || !baseImg) return log("Önce bir görsel seçmelisin.");

  const baseName = item.name.replace(/\.[^.]+$/, "").replace(/[^\w\-ğüşöçıİĞÜŞÖÇ]/g, "_");
  const fullRes = el("chkFullRes").checked;
  const outW = fullRes ? baseImg.naturalWidth : workW;
  const outH = fullRes ? baseImg.naturalHeight : workH;
  const cfg = getSettings();

  if (kind === "masked") {
    const cleanCfg = { ...cfg, styleMode: "clean", bgMode: "transparent" };
    const c = renderStyledResult(baseImg, maskCanvas, outW, outH, cleanCfg);
    const blob = await new Promise((r) => c.toBlob(r, "image/png"));
    const target = await saveFileSmart("masked", `${baseName}_masked.png`, blob);
    item.status = "Maskelendi";
    item.done = true;
    renderQueue();
    log(`Kaydedildi: ${target}`);
    return;
  }

  if (kind === "svg") {
    const c = renderStyledResult(baseImg, maskCanvas, workW, workH, cfg);
    const svgText = canvasToOptimizedSvg(c);
    const blob = new Blob([svgText], { type: "image/svg+xml;charset=utf-8" });
    const target = await saveFileSmart("svg", `${baseName}_${cfg.styleMode}.svg`, blob);
    item.status = "SVG Bitti";
    item.done = true;
    renderQueue();
    log(`Vektör kaydedildi: ${target}`);
    return;
  }

  const c = renderStyledResult(baseImg, maskCanvas, outW, outH, cfg);
  const blob = await new Promise((r) => c.toBlob(r, "image/png"));
  const target = await saveFileSmart("styled", `${baseName}_${cfg.styleMode}.png`, blob);
  item.status = "Bitti";
  item.done = true;
  renderQueue();
  log(`Çıktı kaydedildi: ${target}`);
}

/* ---------------- Preset (Reçete) Yönetimi ---------------- */
function loadCustomPresets() {
  try {
    return JSON.parse(localStorage.getItem("sahne_studyo_presets") || "{}");
  } catch {
    return {};
  }
}

function refreshPresetDropdown() {
  const sel = el("presetSelect");
  const custom = loadCustomPresets();
  [...sel.querySelectorAll("option[data-custom]")].forEach((o) => o.remove());
  for (const key of Object.keys(custom)) {
    const opt = document.createElement("option");
    opt.value = `custom:${key}`;
    opt.dataset.custom = "1";
    opt.textContent = `Özel — ${key}`;
    sel.appendChild(opt);
  }
}

function applyPresetObject(p) {
  if (!p) return;
  el("styleMode").value = p.styleMode;
  el("edgeThreshold").value = p.edgeThreshold;
  el("edgeThickness").value = p.edgeThickness;
  el("colorLevels").value = p.colorLevels;
  el("contrastVal").value = p.contrastVal;
  el("bgMode").value = p.bgMode;
  syncSliderLabels();
  renderStage();
}

/* ---------------- Arayüz Bağlantıları ---------------- */
function syncSliderLabels() {
  el("valBrush").textContent = el("brushSize").value;
  el("valFeather").textContent = el("maskFeather").value;
  el("valGhost").textContent = `${el("ghostOpacity").value}%`;
  el("valSplit").textContent = `${el("splitRange").value}%`;
  el("valEdge").textContent = el("edgeThreshold").value;
  el("valThick").textContent = el("edgeThickness").value;
  el("valLevels").textContent = el("colorLevels").value;
  el("valContrast").textContent = `${el("contrastVal").value}%`;
}

function addFilesToQueue(files) {
  let added = 0;
  for (const file of files) {
    if (!file.type.startsWith("image/")) continue;
    queue.push({ name: file.name, url: URL.createObjectURL(file), status: "Bekliyor" });
    added++;
  }
  renderQueue();
  if (activeIndex === -1 && queue.length > 0) selectItem(0);
  if (added) log(`${added} görsel kuyruğa eklendi.`);
}

el("btnPickSource").onclick = async () => {
  if (!window.showDirectoryPicker) return log("Bu tarayıcı klasör erişimini desteklemiyor (Chrome/Edge kullanın).");
  sourceDir = await window.showDirectoryPicker({ mode: "read" });
  await saveHandle("sourceDir", sourceDir);
  updateFolderStatus();
};

el("btnPickOutput").onclick = async () => {
  if (!window.showDirectoryPicker) return log("Bu tarayıcı klasör yazmayı desteklemiyor (Chrome/Edge kullanın).");
  outputDir = await window.showDirectoryPicker({ mode: "readwrite" });
  await saveHandle("outputDir", outputDir);
  await ensureOutputSubdirs();
  updateFolderStatus();
};

el("btnRegrant").onclick = async () => {
  sourceDir = await loadHandle("sourceDir");
  outputDir = await loadHandle("outputDir");
  if (sourceDir) await verifyPermission(sourceDir, false);
  if (outputDir) await verifyPermission(outputDir, true);
  updateFolderStatus();
  log("Klasör izinleri yenilendi.");
};

el("btnScanSource").onclick = async () => {
  if (!sourceDir) return log("Önce üstten Kaynak Klasör (downloaded) seç.");
  if (!(await verifyPermission(sourceDir, false))) return log("Kaynak klasör izni verilmedi.");
  let count = 0;
  for await (const [name, handle] of sourceDir.entries()) {
    if (handle.kind === "file" && /\.(png|jpe?g|webp|bmp)$/i.test(name)) {
      const file = await handle.getFile();
      queue.push({ name, url: URL.createObjectURL(file), status: "Klasörden" });
      count++;
    }
  }
  renderQueue();
  if (activeIndex === -1 && queue.length) selectItem(0);
  log(`${count} görsel kaynak klasörden eklendi.`);
};

el("fileInput").onchange = (e) => addFilesToQueue(e.target.files);

const dz = el("dropZone");
dz.ondragover = (e) => { e.preventDefault(); dz.classList.add("dragover"); };
dz.ondragleave = () => dz.classList.remove("dragover");
dz.ondrop = (e) => {
  e.preventDefault();
  dz.classList.remove("dragover");
  if (e.dataTransfer?.files?.length) addFilesToQueue(e.dataTransfer.files);
};

el("btnFetchUrls").onclick = async () => {
  const urls = el("urlInput").value.split("\n").map((u) => u.trim()).filter(Boolean);
  if (!urls.length) return;
  for (const rawUrl of urls) {
    const cleanName = rawUrl.split("/").pop()?.split("?")[0] || `url_${Date.now()}.png`;
    try {
      const res = await fetch(rawUrl, { mode: "cors" });
      if (!res.ok) throw new Error("HTTP");
      const blob = await res.blob();
      queue.push({ name: cleanName, url: URL.createObjectURL(blob), status: "URL Hazır" });

      // Kaynak klasöre yazma izni varsa indirilen kopyayı sakla
      if (sourceDir && (await verifyPermission(sourceDir, true))) {
        const fh = await sourceDir.getFileHandle(cleanName, { create: true });
        const w = await fh.createWritable();
        await w.write(blob);
        await w.close();
      }
    } catch {
      queue.push({ name: cleanName, rawUrl, corsError: true, status: "CORS Engeli" });
    }
  }
  el("urlInput").value = "";
  renderQueue();
  const firstValid = queue.findIndex((q) => !q.corsError);
  if (activeIndex === -1 && firstValid !== -1) selectItem(firstValid);
};

window.addEventListener("paste", (e) => {
  const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith("image/"));
  if (!item) return;
  const file = item.getAsFile();
  const blobUrl = URL.createObjectURL(file);

  if (pendingCorsIndex >= 0 && queue[pendingCorsIndex]) {
    queue[pendingCorsIndex].url = blobUrl;
    queue[pendingCorsIndex].corsError = false;
    queue[pendingCorsIndex].status = "Pano OK";
    const idx = pendingCorsIndex;
    pendingCorsIndex = -1;
    renderQueue();
    selectItem(idx);
    return;
  }

  queue.push({ name: `pano_${Date.now()}.png`, url: blobUrl, status: "Panodan" });
  renderQueue();
  selectItem(queue.length - 1);
});

el("btnClearQueue").onclick = () => {
  queue = [];
  activeIndex = -1;
  baseImg = null;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  renderQueue();
  log("Kuyruk temizlendi.");
};

el("btnUndoMask").onclick = undoMask;
el("btnRedoMask").onclick = redoMask;
el("btnFillMask").onclick = fillMaskAll;
el("btnClearMask").onclick = clearMaskAll;
el("btnInvertMask").onclick = invertMask;
el("btnCleanNoise").onclick = () => cleanMaskIslands(180);

el("btnZoomIn").onclick = () => { zoomLevel = Math.min(4, zoomLevel + 0.25); applyCanvasTransform(); };
el("btnZoomOut").onclick = () => { zoomLevel = Math.max(0.25, zoomLevel - 0.25); applyCanvasTransform(); };
el("btnZoomFit").onclick = resetZoom;

[
  "brushSize", "maskFeather", "ghostOpacity", "splitRange",
  "styleMode", "edgeThreshold", "edgeThickness", "colorLevels", "contrastVal", "bgMode"
].forEach((id) => {
  el(id).addEventListener("input", () => {
    syncSliderLabels();
    renderStage();
  });
});

el("presetSelect").onchange = (e) => {
  const v = e.target.value;
  if (!v) return;
  if (v.startsWith("custom:")) {
    const custom = loadCustomPresets();
    applyPresetObject(custom[v.slice(7)]);
  } else {
    applyPresetObject(BUILTIN_PRESETS[v]);
  }
};

el("btnSavePreset").onclick = () => {
  const name = prompt("Reçete adı (ör: Sinema Koyu Çizgi):");
  if (!name) return;
  const custom = loadCustomPresets();
  custom[name] = {
    styleMode: el("styleMode").value,
    edgeThreshold: Number(el("edgeThreshold").value),
    edgeThickness: Number(el("edgeThickness").value),
    colorLevels: Number(el("colorLevels").value),
    contrastVal: Number(el("contrastVal").value),
    bgMode: el("bgMode").value
  };
  localStorage.setItem("sahne_studyo_presets", JSON.stringify(custom));
  refreshPresetDropdown();
  el("presetSelect").value = `custom:${name}`;
  log(`Reçete kaydedildi: ${name}`);
};

el("btnSaveMasked").onclick = () => exportCurrent("masked");
el("btnSaveStyled").onclick = () => exportCurrent("styled");
el("btnSaveSvg").onclick = () => exportCurrent("svg");

el("btnBatchExport").onclick = async () => {
  if (!queue.length) return;
  log("Toplu kayıt başladı...");
  for (let i = 0; i < queue.length; i++) {
    if (queue[i].corsError) continue;
    await selectItem(i);
    await new Promise((r) => setTimeout(r, 90));
    await exportCurrent("styled");
  }
  log("Kuyruktaki tüm uygun görseller kaydedildi.");
};

/* ---------------- Klavye Kısayolları ---------------- */
window.addEventListener("keydown", (e) => {
  const tag = document.activeElement?.tagName;
  if (tag === "TEXTAREA" || tag === "INPUT") return;

  if (e.code === "Space") {
    spacePressed = true;
    canvas.style.cursor = "grab";
    e.preventDefault();
    return;
  }

  const key = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && key === "z") {
    e.preventDefault();
    if (e.shiftKey) redoMask();
    else undoMask();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && key === "y") {
    e.preventDefault();
    redoMask();
    return;
  }

  if (key === "b") el("toolMode").value = "brush";
  else if (key === "e") el("toolMode").value = "erase";
  else if (key === "l") el("toolMode").value = "lassoAdd";
  else if (key === "k") el("toolMode").value = "lassoSub";
  else if (e.key === "[") {
    el("brushSize").value = Math.max(3, Number(el("brushSize").value) - 6);
    syncSliderLabels();
    renderStage();
  } else if (e.key === "]") {
    el("brushSize").value = Math.min(160, Number(el("brushSize").value) + 6);
    syncSliderLabels();
    renderStage();
  } else if (e.key === "Enter") {
    e.preventDefault();
    exportCurrent("styled").then(() => {
      if (activeIndex + 1 < queue.length) selectItem(activeIndex + 1);
    });
  }
});

window.addEventListener("keyup", (e) => {
  if (e.code === "Space") {
    spacePressed = false;
    canvas.style.cursor = "crosshair";
  }
});

/* ---------------- Başlangıç ---------------- */
(async () => {
  syncSliderLabels();
  refreshPresetDropdown();
  try {
    sourceDir = await loadHandle("sourceDir");
    outputDir = await loadHandle("outputDir");
    updateFolderStatus();
  } catch {
    updateFolderStatus();
  }
})();
