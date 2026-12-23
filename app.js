const DB_NAME = "sahne_studyo_v4_db";
const STORE_HANDLES = "handles";
const MAX_HISTORY = 30;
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

// Magic Wand & AI hızlı okuma önbelleği
const sourceSampleCanvas = document.createElement("canvas");
const sourceSampleCtx = sourceSampleCanvas.getContext("2d", { willReadFrequently: true });
let sourcePixels = null;

const maskCanvas = document.createElement("canvas");
const maskCtx = maskCanvas.getContext("2d", { willReadFrequently: true });

let maskHistory = [];
let historyIndex = -1;

let isPointerDown = false;
let spacePressed = false;
let lastPt = null;
let lastBrushAnchor = null;
let lassoPoints = [];
let polyPoints = [];
let rectStart = null;
let cursorPt = null;

let zoomLevel = 1;
let panX = 0;
let panY = 0;
let panStart = null;

// Kadrajlama (Crop) ve İnce Açı durumu
let cropBox = null;
let cropDrag = null;
let previewAngleDeg = 0;

// Tarayıcı içi AI (Transformers.js) durumu
let aiSegmenterPromise = null;
let isAiRunning = false;
let isBatchAiRunning = false;
let cancelBatchAi = false;

const BUILTIN_PRESETS = {
  cinema_sketch: { styleMode: "sketch", edgeThreshold: 48, edgeThickness: 1, colorLevels: 5, contrastVal: 120, outlineWidth: 0, outlineColor: "#ffffff", bgMode: "paper" },
  okey_comic: { styleMode: "comic", edgeThreshold: 52, edgeThickness: 2, colorLevels: 6, contrastVal: 115, outlineWidth: 0, outlineColor: "#ffffff", bgMode: "transparent" },
  sticker_cut: { styleMode: "comic", edgeThreshold: 55, edgeThickness: 1, colorLevels: 7, contrastVal: 112, outlineWidth: 6, outlineColor: "#ffffff", bgMode: "transparent" },
  vintage_hatch: { styleMode: "crosshatch", edgeThreshold: 56, edgeThickness: 1, colorLevels: 5, contrastVal: 125, outlineWidth: 0, outlineColor: "#ffffff", bgMode: "paper" },
  clean_cut: { styleMode: "clean", edgeThreshold: 55, edgeThickness: 1, colorLevels: 8, contrastVal: 100, outlineWidth: 0, outlineColor: "#ffffff", bgMode: "transparent" },
  flat_vector: { styleMode: "poster", edgeThreshold: 65, edgeThickness: 1, colorLevels: 5, contrastVal: 115, outlineWidth: 0, outlineColor: "#ffffff", bgMode: "transparent" }
};

function log(msg) {
  el("logBox").textContent = msg;
}

function loadImageElement(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Görsel okunamadı"));
    img.src = src;
  });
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
  if (queue[activeIndex]) queue[activeIndex].savedMask = snap;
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

/* ---------------- Döndürme (90° / İnce Açı) & Yatay/Dikey Ayna Çevirme ---------------- */
function backupOriginalIfNeeded(item) {
  if (!item.originalUrl) item.originalUrl = item.url;
}

async function applyGeometryTransform(type, angleDeg = 0) {
  const item = queue[activeIndex];
  if (!item || !baseImg) return log("Önce bir görsel seçmelisin.");
  backupOriginalIfNeeded(item);

  const srcW = baseImg.naturalWidth;
  const srcH = baseImg.naturalHeight;

  let dstW = srcW;
  let dstH = srcH;
  const rad = (angleDeg * Math.PI) / 180;

  if (type === "rot90" || type === "rot270") {
    dstW = srcH;
    dstH = srcW;
  } else if (type === "fineAngle") {
    if (Math.abs(angleDeg) < 0.1) return;
    const cos = Math.abs(Math.cos(rad));
    const sin = Math.abs(Math.sin(rad));
    dstW = Math.round(srcW * cos + srcH * sin);
    dstH = Math.round(srcW * sin + srcH * cos);
  }

  // Yardımcı: Hem ana görsele hem maskeye birebir aynı matris dönüşümünü uygular
  const transformSurface = (sourceDrawable, outW, outH) => {
    const c = document.createElement("canvas");
    c.width = outW;
    c.height = outH;
    const cctx = c.getContext("2d", { willReadFrequently: true });
    cctx.save();
    cctx.translate(outW / 2, outH / 2);

    if (type === "rot90") cctx.rotate(Math.PI / 2);
    else if (type === "rot270") cctx.rotate(-Math.PI / 2);
    else if (type === "flipH") cctx.scale(-1, 1);
    else if (type === "flipV") cctx.scale(1, -1);
    else if (type === "fineAngle") cctx.rotate(rad);

    const drawW = (type === "rot90" || type === "rot270") ? outH : (type === "fineAngle" ? outW * (srcW / dstW) : outW);
    const drawH = (type === "rot90" || type === "rot270") ? outW : (type === "fineAngle" ? outH * (srcH / dstH) : outH);

    if (type === "fineAngle") {
      // Ölçek oranına göre kaynak boyutu koruyarak çiz
      const sFactor = outW / dstW;
      cctx.drawImage(sourceDrawable, (-srcW * sFactor) / 2, (-srcH * sFactor) / 2, srcW * sFactor, srcH * sFactor);
    } else {
      cctx.drawImage(sourceDrawable, -drawW / 2, -drawH / 2, drawW, drawH);
    }
    cctx.restore();
    return c;
  };

  // 1) Tam çözünürlüklü görseli dönüştür
  const fullImgC = transformSurface(baseImg, dstW, dstH);

  // 2) Yeni çalışma boyutunu hesapla ve mevcut maskeyi aynı dönüşümle üret
  const newScale = Math.min(1, WORK_MAX_DIM / Math.max(dstW, dstH));
  const newWorkW = Math.max(1, Math.round(dstW * newScale));
  const newWorkH = Math.max(1, Math.round(dstH * newScale));

  // Önce maskeyi tam boyuta çıkarıp dönüştür, sonra yeni çalışma boyutuna indir (hizalama kaymasını önler)
  const fullMaskTemp = document.createElement("canvas");
  fullMaskTemp.width = srcW;
  fullMaskTemp.height = srcH;
  fullMaskTemp.getContext("2d").drawImage(maskCanvas, 0, 0, srcW, srcH);

  const rotatedFullMask = transformSurface(fullMaskTemp, dstW, dstH);

  const finalMaskC = document.createElement("canvas");
  finalMaskC.width = newWorkW;
  finalMaskC.height = newWorkH;
  const fmCtx = finalMaskC.getContext("2d", { willReadFrequently: true });
  fmCtx.drawImage(rotatedFullMask, 0, 0, newWorkW, newWorkH);

  const blob = await new Promise((r) => fullImgC.toBlob(r, "image/png"));
  item.url = URL.createObjectURL(blob);
  item.isModified = true;
  item.savedMask = fmCtx.getImageData(0, 0, newWorkW, newWorkH);
  item.status = "Dönüştürüldü";

  previewAngleDeg = 0;
  if (el("fineAngle")) el("fineAngle").value = "0";
  if (el("valFineAngle")) el("valFineAngle").textContent = "0°";
  if (el("btnApplyFineAngle")) el("btnApplyFineAngle").disabled = true;

  await selectItem(activeIndex);
  log("Görsel ve maskesi hizası korunarak dönüştürüldü.");
}

/* ---------------- Şeffaf Boş Kenarları Otomatik Sıfırlama (Auto-Trim) ---------------- */
function findAlphaBoundingBox(canvasToScan, alphaMin = 12) {
  const w = canvasToScan.width;
  const h = canvasToScan.height;
  const d = canvasToScan.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, w, h).data;

  let minX = w, minY = h, maxX = -1, maxY = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (d[(row + x) * 4 + 3] >= alphaMin) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) return null;
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

// Çıktı canvas'ını şeffaf boşluklardan arındırır (Dışa aktarım sırasında da kullanılır)
function trimCanvasTransparentBounds(srcCanvas, padPx = 12) {
  const box = findAlphaBoundingBox(srcCanvas, 10);
  if (!box) return srcCanvas;

  const x = Math.max(0, box.x - padPx);
  const y = Math.max(0, box.y - padPx);
  const w = Math.min(srcCanvas.width - x, box.w + padPx * 2);
  const h = Math.min(srcCanvas.height - y, box.h + padPx * 2);

  const out = document.createElement("canvas");
  out.width = Math.max(1, w);
  out.height = Math.max(1, h);
  out.getContext("2d").drawImage(srcCanvas, x, y, w, h, 0, 0, w, h);
  return out;
}

// Sahnede tek tıkla mevcut görseli ve maskeyi şeffaf boşlukları atarak kırpar
async function autoTrimActiveStage() {
  const item = queue[activeIndex];
  if (!item || !baseImg) return log("Önce bir görsel seçmelisin.");

  const box = findAlphaBoundingBox(maskCanvas, 16);
  if (!box) return log("Maske tamamen boş olduğu için kırpılacak nesne bulunamadı.");
  if (box.w >= workW - 2 && box.h >= workH - 2) {
    return log("Henüz etrafta şeffaf boşluk yok! Önce AI Seç, Sihirli Değnek veya Silgi ile arka planı temizle, sonra Boşluğu Sıfırla'ya bas.");
  }

  const padWork = Math.round((Number(el("trimPadding")?.value || 12) * workW) / baseImg.naturalWidth);
  const cx = Math.max(0, box.x - padWork);
  const cy = Math.max(0, box.y - padWork);
  const cw = Math.min(workW - cx, box.w + padWork * 2);
  const ch = Math.min(workH - cy, box.h + padWork * 2);

  cropBox = { x: cx, y: cy, w: Math.max(16, cw), h: Math.max(16, ch) };
  await applyCropToActiveItem("Boşluk Sıfırlandı");
}

/* ---------------- Kırpma, Kadraj & Toplu Oran Uygulama ---------------- */
function parseAspectRatio() {
  const val = el("cropRatio")?.value || "free";
  if (val === "free") return null;
  const [rw, rh] = val.split(":").map(Number);
  return rw && rh ? rw / rh : null;
}

function syncCropUi() {
  const hasBox = Boolean(cropBox);
  const item = queue[activeIndex];
  if (el("btnApplyCrop")) el("btnApplyCrop").disabled = !hasBox;
  if (el("btnCancelCrop")) el("btnCancelCrop").disabled = !hasBox;
  if (el("btnResetOriginal")) el("btnResetOriginal").disabled = !(item && item.originalUrl && item.isModified);
  if (el("cropBar")) el("cropBar").classList.toggle("active-crop", hasBox || el("toolMode").value === "crop");

  if (el("cropInfo")) {
    if (hasBox && baseImg) {
      const scaleX = baseImg.naturalWidth / workW;
      const scaleY = baseImg.naturalHeight / workH;
      el("cropInfo").textContent = `${Math.round(cropBox.w * scaleX)} x ${Math.round(cropBox.h * scaleY)} px`;
    } else {
      el("cropInfo").textContent = "";
    }
  }
}

function computeCenteredRatioRect(w, h, ratio) {
  let cw = w;
  let ch = h;
  if (w / h > ratio) cw = Math.round(h * ratio);
  else ch = Math.round(w / ratio);
  return {
    x: Math.round((w - cw) / 2),
    y: Math.round((h - ch) / 2),
    w: Math.max(16, cw),
    h: Math.max(16, ch)
  };
}

function initCropBox() {
  if (!baseImg || !workW || !workH) return log("Önce bir görsel seçmelisin.");
  el("toolMode").value = "crop";
  const ratio = parseAspectRatio();

  if (ratio) {
    const r = computeCenteredRatioRect(Math.round(workW * 0.86), Math.round(workH * 0.86), ratio);
    cropBox = {
      x: Math.round((workW - r.w) / 2),
      y: Math.round((workH - r.h) / 2),
      w: r.w,
      h: r.h
    };
  } else {
    const bw = Math.round(workW * 0.82);
    const bh = Math.round(workH * 0.82);
    cropBox = { x: Math.round((workW - bw) / 2), y: Math.round((workH - bh) / 2), w: bw, h: bh };
  }
  syncCropUi();
  renderStage();
  log("Kadraj kutusu açıldı. Ortadan sürükleyip kaydır, köşelerden boyutlandır, Enter ile kırp.");
}

function cancelCropBox() {
  cropBox = null;
  cropDrag = null;
  if (el("toolMode").value === "crop") el("toolMode").value = "brush";
  syncCropUi();
  renderStage();
}

function reshapeCropBoxToRatio() {
  if (!cropBox || !baseImg) return;
  const ratio = parseAspectRatio();
  if (!ratio) {
    syncCropUi();
    renderStage();
    return;
  }

  const cx = cropBox.x + cropBox.w / 2;
  const cy = cropBox.y + cropBox.h / 2;
  let nw = cropBox.w;
  let nh = nw / ratio;

  if (nh > workH * 0.96) { nh = workH * 0.96; nw = nh * ratio; }
  if (nw > workW * 0.96) { nw = workW * 0.96; nh = nw / ratio; }

  const nx = Math.max(0, Math.min(workW - nw, Math.round(cx - nw / 2)));
  const ny = Math.max(0, Math.min(workH - nh, Math.round(cy - nh / 2)));

  cropBox = { x: nx, y: ny, w: Math.max(20, Math.round(nw)), h: Math.max(20, Math.round(nh)) };
  syncCropUi();
  renderStage();
}

function detectCropHandle(pt) {
  if (!cropBox) return null;
  const tol = 12;
  const { x, y, w, h } = cropBox;
  const nearL = Math.abs(pt.x - x) <= tol;
  const nearR = Math.abs(pt.x - (x + w)) <= tol;
  const nearT = Math.abs(pt.y - y) <= tol;
  const nearB = Math.abs(pt.y - (y + h)) <= tol;
  const inX = pt.x >= x - tol && pt.x <= x + w + tol;
  const inY = pt.y >= y - tol && pt.y <= y + h + tol;

  if (nearL && nearT) return "nw";
  if (nearR && nearT) return "ne";
  if (nearL && nearB) return "sw";
  if (nearR && nearB) return "se";
  if (nearT && inX) return "n";
  if (nearB && inX) return "s";
  if (nearL && inY) return "w";
  if (nearR && inY) return "e";
  if (pt.x >= x && pt.x <= x + w && pt.y >= y && pt.y <= y + h) return "move";
  return null;
}

function updateCropDrag(pt) {
  if (!cropDrag) return;
  const ratio = parseAspectRatio();
  const minSize = 24;
  const sb = cropDrag.startBox;
  const dx = pt.x - cropDrag.startPt.x;
  const dy = pt.y - cropDrag.startPt.y;

  if (cropDrag.type === "move") {
    cropBox = {
      x: Math.max(0, Math.min(workW - sb.w, Math.round(sb.x + dx))),
      y: Math.max(0, Math.min(workH - sb.h, Math.round(sb.y + dy))),
      w: sb.w,
      h: sb.h
    };
    syncCropUi();
    renderStage();
    return;
  }

  if (cropDrag.type === "new") {
    const x0 = Math.max(0, Math.min(workW, cropDrag.startPt.x));
    const y0 = Math.max(0, Math.min(workH, cropDrag.startPt.y));
    const x1 = Math.max(0, Math.min(workW, pt.x));
    const y1 = Math.max(0, Math.min(workH, pt.y));

    let w = Math.max(minSize, Math.abs(x1 - x0));
    let h = Math.max(minSize, Math.abs(y1 - y0));
    if (ratio) {
      h = w / ratio;
      if (y0 + h > workH) { h = workH - y0; w = h * ratio; }
    }
    const nx = x1 >= x0 ? x0 : Math.max(0, x0 - w);
    const ny = y1 >= y0 ? y0 : Math.max(0, y0 - h);
    cropBox = {
      x: Math.round(nx),
      y: Math.round(ny),
      w: Math.round(Math.min(w, workW - nx)),
      h: Math.round(Math.min(h, workH - ny))
    };
    syncCropUi();
    renderStage();
    return;
  }

  let left = sb.x, right = sb.x + sb.w, top = sb.y, bottom = sb.y + sb.h;
  const t = cropDrag.type;

  if (t.includes("w")) left = Math.max(0, Math.min(right - minSize, sb.x + dx));
  if (t.includes("e")) right = Math.min(workW, Math.max(left + minSize, sb.x + sb.w + dx));
  if (t.includes("n")) top = Math.max(0, Math.min(bottom - minSize, sb.y + dy));
  if (t.includes("s")) bottom = Math.min(workH, Math.max(top + minSize, sb.y + sb.h + dy));

  let nw = right - left;
  let nh = bottom - top;

  if (ratio) {
    if (t === "n" || t === "s") {
      nw = nh * ratio;
      if (left + nw > workW) { nw = workW - left; nh = nw / ratio; }
      right = left + nw;
      if (t === "n") top = bottom - nh; else bottom = top + nh;
    } else {
      nh = nw / ratio;
      if (top + nh > workH) { nh = workH - top; nw = nh * ratio; }
      if (t.includes("w")) left = right - nw; else right = left + nw;
      if (t.includes("n")) top = bottom - nh; else bottom = top + nh;
    }
  }

  left = Math.max(0, left);
  top = Math.max(0, top);
  nw = Math.max(minSize, Math.min(workW - left, right - left));
  nh = Math.max(minSize, Math.min(workH - top, bottom - top));

  cropBox = { x: Math.round(left), y: Math.round(top), w: Math.round(nw), h: Math.round(nh) };
  syncCropUi();
  renderStage();
}

async function applyCropToActiveItem(badgeLabel = "Kırpıldı") {
  const item = queue[activeIndex];
  if (!item || !baseImg || !cropBox) return;

  backupOriginalIfNeeded(item);

  const scaleX = baseImg.naturalWidth / workW;
  const scaleY = baseImg.naturalHeight / workH;

  const sx = Math.max(0, Math.round(cropBox.x * scaleX));
  const sy = Math.max(0, Math.round(cropBox.y * scaleY));
  const sw = Math.max(16, Math.min(baseImg.naturalWidth - sx, Math.round(cropBox.w * scaleX)));
  const sh = Math.max(16, Math.min(baseImg.naturalHeight - sy, Math.round(cropBox.h * scaleY)));

  const fullCropC = document.createElement("canvas");
  fullCropC.width = sw;
  fullCropC.height = sh;
  fullCropC.getContext("2d").drawImage(baseImg, sx, sy, sw, sh, 0, 0, sw, sh);

  const newScale = Math.min(1, WORK_MAX_DIM / Math.max(sw, sh));
  const newWorkW = Math.max(1, Math.round(sw * newScale));
  const newWorkH = Math.max(1, Math.round(sh * newScale));

  const croppedMaskC = document.createElement("canvas");
  croppedMaskC.width = newWorkW;
  croppedMaskC.height = newWorkH;
  const cmCtx = croppedMaskC.getContext("2d", { willReadFrequently: true });
  cmCtx.drawImage(maskCanvas, cropBox.x, cropBox.y, cropBox.w, cropBox.h, 0, 0, newWorkW, newWorkH);

  const blob = await new Promise((r) => fullCropC.toBlob(r, "image/png"));
  item.url = URL.createObjectURL(blob);
  item.isModified = true;
  item.savedMask = cmCtx.getImageData(0, 0, newWorkW, newWorkH);
  item.status = badgeLabel;

  cropBox = null;
  cropDrag = null;
  if (el("toolMode").value === "crop") el("toolMode").value = "brush";

  await selectItem(activeIndex);
  log(`${badgeLabel}: ${sw} x ${sh} px.`);
}

// Seçili en-boy oranını (1:1, 16:9 vb.) tüm kuyruğa merkezden topluca uygular
async function applyRatioCropToAllQueue() {
  if (!queue.length) return log("Önce kuyruğa görsel eklemelisin.");
  const ratio = parseAspectRatio();
  if (!ratio) {
    return log("Toplu kadraj için önce oran listesinden sabit bir oran (ör. 1:1 veya 16:9) seçmelisin.");
  }

  const ratioLabel = el("cropRatio").value;
  let count = 0;

  for (let i = 0; i < queue.length; i++) {
    const item = queue[i];
    if (item.corsError) continue;

    try {
      backupOriginalIfNeeded(item);
      const img = await loadImageElement(item.url);
      const fullRect = computeCenteredRatioRect(img.naturalWidth, img.naturalHeight, ratio);

      const fullC = document.createElement("canvas");
      fullC.width = fullRect.w;
      fullC.height = fullRect.h;
      fullC.getContext("2d").drawImage(
        img,
        fullRect.x, fullRect.y, fullRect.w, fullRect.h,
        0, 0, fullRect.w, fullRect.h
      );

      // Varsa kayıtlı maskeyi de aynı merkez oranla kes
      if (item.savedMask) {
        const oldMaskC = document.createElement("canvas");
        oldMaskC.width = item.savedMask.width;
        oldMaskC.height = item.savedMask.height;
        oldMaskC.getContext("2d").putImageData(item.savedMask, 0, 0);

        const mRect = computeCenteredRatioRect(oldMaskC.width, oldMaskC.height, ratio);
        const newScale = Math.min(1, WORK_MAX_DIM / Math.max(fullRect.w, fullRect.h));
        const nW = Math.max(1, Math.round(fullRect.w * newScale));
        const nH = Math.max(1, Math.round(fullRect.h * newScale));

        const nmC = document.createElement("canvas");
        nmC.width = nW;
        nmC.height = nH;
        const nmCtx = nmC.getContext("2d", { willReadFrequently: true });
        nmCtx.drawImage(oldMaskC, mRect.x, mRect.y, mRect.w, mRect.h, 0, 0, nW, nH);
        item.savedMask = nmCtx.getImageData(0, 0, nW, nH);
      }

      const blob = await new Promise((r) => fullC.toBlob(r, "image/png"));
      item.url = URL.createObjectURL(blob);
      item.isModified = true;
      item.status = `Kadraj ${ratioLabel}`;
      count++;
    } catch {
      // Hatalı görseli atla
    }
  }

  renderQueue();
  if (activeIndex >= 0) await selectItem(activeIndex);
  log(`Toplu kadraj tamamlandı: ${count} görsel ${ratioLabel} oranına getirildi.`);
}

async function resetOriginalImage() {
  const item = queue[activeIndex];
  if (!item || !item.originalUrl) return;
  item.url = item.originalUrl;
  item.isModified = false;
  item.savedMask = null;
  item.aiMasked = false;
  item.status = "Orijinal";
  cropBox = null;
  previewAngleDeg = 0;
  if (el("fineAngle")) el("fineAngle").value = "0";
  if (el("valFineAngle")) el("valFineAngle").textContent = "0°";
  await selectItem(activeIndex);
  log("Görsel ilk yüklenen orijinal haline döndürüldü.");
}

/* ---------------- Tarayıcı İçi AI (Tekil, Toplu & Tam Otomatik Fabrika Hattı) ---------------- */
async function getBrowserAiModel() {
  if (!aiSegmenterPromise) {
    aiSegmenterPromise = (async () => {
      log("AI motoru yükleniyor (ilk seferde indirilir, sonra tarayıcı önbelleğinden gelir)...");
      const tf = await import("https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.3.3");
      tf.env.allowLocalModels = false;

      let device = "wasm";
      if (navigator.gpu) {
        try {
          const adapter = await navigator.gpu.requestAdapter();
          if (adapter) device = "webgpu";
        } catch {
          device = "wasm";
        }
      }

      const model = await tf.AutoModel.from_pretrained("briaai/RMBG-1.4", {
        device,
        config: { model_type: "custom" }
      });
      const processor = await tf.AutoProcessor.from_pretrained("briaai/RMBG-1.4", {
        config: {
          do_normalize: true,
          do_pad: false,
          do_rescale: true,
          do_resize: true,
          image_mean: [0.5, 0.5, 0.5],
          feature_extractor_type: "ImageFeatureExtractor",
          image_std: [1, 1, 1],
          resample: 2,
          rescale_factor: 0.00392156862745098,
          size: { width: 1024, height: 1024 }
        }
      });
      return { tf, model, processor, device };
    })();
  }
  return aiSegmenterPromise;
}

async function generateAiMaskImageData(imgElement) {
  const { tf, model, processor } = await getBrowserAiModel();
  const scale = Math.min(1, WORK_MAX_DIM / Math.max(imgElement.naturalWidth, imgElement.naturalHeight));
  const targetW = Math.max(1, Math.round(imgElement.naturalWidth * scale));
  const targetH = Math.max(1, Math.round(imgElement.naturalHeight * scale));

  const offCanvas = document.createElement("canvas");
  offCanvas.width = targetW;
  offCanvas.height = targetH;
  offCanvas.getContext("2d").drawImage(imgElement, 0, 0, targetW, targetH);

  const rawImage = await tf.RawImage.fromURL(offCanvas.toDataURL("image/png"));
  const { pixel_values } = await processor(rawImage);
  const { output } = await model({ input: pixel_values });

  const maskTensor = await tf.RawImage.fromTensor(output[0].mul(255).to("uint8")).resize(targetW, targetH);
  const alphaArr = maskTensor.data;

  const maskImg = new ImageData(targetW, targetH);
  const md = maskImg.data;
  for (let i = 0; i < alphaArr.length; i++) {
    const a = alphaArr[i];
    const o = i * 4;
    md[o] = 255; md[o + 1] = 255; md[o + 2] = 255;
    md[o + 3] = a < 28 ? 0 : a > 235 ? 255 : a;
  }
  return maskImg;
}

async function runAiAutoMask() {
  if (!baseImg || isAiRunning || isBatchAiRunning) return;
  const btn = el("btnAiSegment");
  isAiRunning = true;
  if (btn) { btn.disabled = true; btn.textContent = "AI..."; }

  try {
    const { device } = await getBrowserAiModel();
    log(`AI sahneyi analiz ediyor (${device.toUpperCase()})...`);
    const maskImg = await generateAiMaskImageData(baseImg);

    maskCtx.putImageData(maskImg, 0, 0);
    if (queue[activeIndex]) {
      queue[activeIndex].aiMasked = true;
      if (!queue[activeIndex].done) queue[activeIndex].status = "AI Hazır";
    }
    captureMaskSnapshot();
    renderQueue();
    renderStage();
    log("AI seçimi tamamlandı! İstersen 'Boşluğu Sıfırla (Trim)' ile etrafı daraltabilirsin.");
  } catch (err) {
    aiSegmenterPromise = null;
    log(`AI çalıştırılamadı (${err?.message || "bağlantı/WASM hatası"}).`);
  } finally {
    isAiRunning = false;
    if (btn) { btn.disabled = false; btn.textContent = "AI Seç"; }
  }
}

async function runBatchAiMask(forceAll = false, autoExportAfter = false) {
  if (!queue.length) return log("Önce kuyruğa görsel eklemelisin.");
  if (isAiRunning && !isBatchAiRunning) return log("Tekil AI işlemi bitmeden başlatılamaz.");

  const batchBtn = el("btnBatchAi");
  const pipeBtn = el("btnAutoPipeline");
  const singleBtn = el("btnAiSegment");

  if (isBatchAiRunning) {
    cancelBatchAi = true;
    if (batchBtn) batchBtn.textContent = "Durduruluyor...";
    return;
  }

  const targets = queue
    .map((item, idx) => ({ item, idx }))
    .filter(({ item }) => !item.corsError && (forceAll || autoExportAfter || (!item.aiMasked && !item.done)));

  if (!targets.length) {
    return log("Uygun görseller zaten maskelenmiş. Yeniden işlemek için Shift+Tık yapın.");
  }

  isBatchAiRunning = true;
  cancelBatchAi = false;
  if (singleBtn) singleBtn.disabled = true;
  if (pipeBtn && !autoExportAfter) pipeBtn.disabled = true;
  if (batchBtn) {
    batchBtn.classList.add("danger");
    batchBtn.textContent = `Durdur (0/${targets.length})`;
  }

  let completed = 0;

  try {
    const { device } = await getBrowserAiModel();
    for (let t = 0; t < targets.length; t++) {
      if (cancelBatchAi) break;
      const { item, idx } = targets[t];
      item.status = "AI İşliyor...";
      renderQueue();
      if (batchBtn) batchBtn.textContent = `Durdur (${t + 1}/${targets.length})`;
      log(`[${t + 1}/${targets.length}] AI işliyor (${device.toUpperCase()}): ${item.name}`);

      try {
        if (!item.aiMasked || forceAll) {
          const imgEl = await loadImageElement(item.url);
          const maskImg = await generateAiMaskImageData(imgEl);
          item.savedMask = maskImg;
          item.aiMasked = true;
          item.status = "AI Hazır";
        }

        if (autoExportAfter) {
          await selectItem(idx);
          await new Promise((r) => setTimeout(r, 50));
          await exportCurrent("styled");
        } else if (idx === activeIndex && item.savedMask && workW === item.savedMask.width) {
          maskCtx.putImageData(item.savedMask, 0, 0);
          captureMaskSnapshot();
          renderStage();
        }
        completed++;
      } catch {
        item.status = "AI Hata";
      }

      renderQueue();
      await new Promise((r) => setTimeout(r, 35));
    }

    log(cancelBatchAi
      ? `İşlem durduruldu (${completed}/${targets.length}).`
      : autoExportAfter
        ? `Tam otomatik işlem bitti! ${completed} görsel maskelenip kaydedildi.`
        : `Toplu AI bitti! ${completed} görselin maskesi hazır.`);
  } catch (err) {
    aiSegmenterPromise = null;
    log(`Toplu AI hatası: ${err?.message || "model yüklenemedi"}.`);
  } finally {
    isBatchAiRunning = false;
    cancelBatchAi = false;
    if (singleBtn) singleBtn.disabled = false;
    if (pipeBtn) pipeBtn.disabled = false;
    if (batchBtn) {
      batchBtn.classList.remove("danger");
      batchBtn.textContent = "Toplu AI Maskele (Kuyruk)";
    }
  }
}

/* ---------------- Maske Morfoloji & Temizlik ---------------- */
function morphMask(mode = "shrink") {
  if (!baseImg || !workW || !workH) return;
  const radius = Math.max(1, Math.min(5, Number(el("morphRadius")?.value || 2)));
  const rSq = radius * radius;

  const offsets = [];
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      if (dx * dx + dy * dy <= rSq) offsets.push([dx, dy]);
    }
  }

  const imgData = maskCtx.getImageData(0, 0, workW, workH);
  const d = imgData.data;
  const total = workW * workH;
  const srcAlpha = new Uint8Array(total);
  for (let i = 0; i < total; i++) srcAlpha[i] = d[i * 4 + 3];

  const outAlpha = new Uint8Array(total);
  const isShrink = mode === "shrink";

  for (let y = 0; y < workH; y++) {
    const rowOffset = y * workW;
    for (let x = 0; x < workW; x++) {
      const idx = rowOffset + x;
      if (isShrink) {
        if (srcAlpha[idx] === 0) { outAlpha[idx] = 0; continue; }
        let minA = 255;
        for (let k = 0; k < offsets.length; k++) {
          const nx = x + offsets[k][0], ny = y + offsets[k][1];
          if (nx < 0 || nx >= workW || ny < 0 || ny >= workH) continue;
          const a = srcAlpha[ny * workW + nx];
          if (a < minA) { minA = a; if (minA === 0) break; }
        }
        outAlpha[idx] = minA;
      } else {
        if (srcAlpha[idx] === 255) { outAlpha[idx] = 255; continue; }
        let maxA = 0;
        for (let k = 0; k < offsets.length; k++) {
          const nx = x + offsets[k][0], ny = y + offsets[k][1];
          if (nx < 0 || nx >= workW || ny < 0 || ny >= workH) continue;
          const a = srcAlpha[ny * workW + nx];
          if (a > maxA) { maxA = a; if (maxA === 255) break; }
        }
        outAlpha[idx] = maxA;
      }
    }
  }

  for (let i = 0; i < total; i++) {
    const o = i * 4, a = outAlpha[i];
    if (a > 0) { d[o] = 255; d[o + 1] = 255; d[o + 2] = 255; }
    d[o + 3] = a;
  }

  maskCtx.putImageData(imgData, 0, 0);
  captureMaskSnapshot();
  renderStage();
  log(isShrink ? `Maske ${radius} px daraltıldı.` : `Maske ${radius} px genişletildi.`);
}

function fillMaskHoles(maxHolePixels = 4500) {
  if (!baseImg) return;
  const imgData = maskCtx.getImageData(0, 0, workW, workH);
  const d = imgData.data;
  const total = workW * workH;
  const visited = new Uint8Array(total);
  const stack = new Int32Array(total);
  let filledCount = 0;

  for (let idx = 0; idx < total; idx++) {
    if (visited[idx] || d[idx * 4 + 3] >= 128) continue;
    let top = 0, touchesBorder = false;
    const hole = [];
    stack[top++] = idx;
    visited[idx] = 1;

    while (top > 0) {
      const cur = stack[--top];
      hole.push(cur);
      const x = cur % workW, y = (cur / workW) | 0;
      if (x === 0 || x === workW - 1 || y === 0 || y === workH - 1) touchesBorder = true;

      const nbs = [x > 0 ? cur - 1 : -1, x < workW - 1 ? cur + 1 : -1, y > 0 ? cur - workW : -1, y < workH - 1 ? cur + workW : -1];
      for (let n = 0; n < 4; n++) {
        const nb = nbs[n];
        if (nb >= 0 && !visited[nb] && d[nb * 4 + 3] < 128) { visited[nb] = 1; stack[top++] = nb; }
      }
    }
    if (!touchesBorder && hole.length <= maxHolePixels) {
      for (let k = 0; k < hole.length; k++) {
        const o = hole[k] * 4;
        d[o] = 255; d[o + 1] = 255; d[o + 2] = 255; d[o + 3] = 255;
      }
      filledCount += hole.length;
    }
  }

  maskCtx.putImageData(imgData, 0, 0);
  captureMaskSnapshot();
  renderStage();
  log(`Kapalı iç delikler dolduruldu (${filledCount.toLocaleString("tr-TR")} px).`);
}

function applyMagicWand(pt, addToMask = false) {
  if (!baseImg || !sourcePixels) return;
  const sx = Math.max(0, Math.min(workW - 1, Math.round(pt.x)));
  const sy = Math.max(0, Math.min(workH - 1, Math.round(pt.y)));

  const tolerance = Number(el("wandTolerance")?.value || 32);
  const contiguous = el("wandContiguous") ? el("wandContiguous").checked : true;
  const maxDistSq = Math.pow(tolerance * 2.15, 2) * 3;

  const seedOffset = (sy * workW + sx) * 4;
  const sr = sourcePixels[seedOffset], sg = sourcePixels[seedOffset + 1], sb = sourcePixels[seedOffset + 2];

  const maskImg = maskCtx.getImageData(0, 0, workW, workH);
  const md = maskImg.data;
  const total = workW * workH;
  let affected = 0;

  const matchesSeed = (pixelIdx) => {
    const o = pixelIdx * 4;
    const dr = sourcePixels[o] - sr, dg = sourcePixels[o + 1] - sg, db = sourcePixels[o + 2] - sb;
    return (dr * dr * 0.85 + dg * dg * 1.15 + db * db) <= maxDistSq;
  };

  const writeMaskPixel = (pixelIdx) => {
    const o = pixelIdx * 4;
    if (addToMask) { md[o] = 255; md[o + 1] = 255; md[o + 2] = 255; md[o + 3] = 255; }
    else { md[o + 3] = 0; }
    affected++;
  };

  if (contiguous) {
    const visited = new Uint8Array(total);
    const stack = new Int32Array(total);
    let top = 0;
    const startIdx = sy * workW + sx;
    stack[top++] = startIdx;
    visited[startIdx] = 1;

    while (top > 0) {
      const cur = stack[--top];
      writeMaskPixel(cur);
      const x = cur % workW, y = (cur / workW) | 0;
      if (x > 0 && !visited[cur - 1] && matchesSeed(cur - 1)) { visited[cur - 1] = 1; stack[top++] = cur - 1; }
      if (x < workW - 1 && !visited[cur + 1] && matchesSeed(cur + 1)) { visited[cur + 1] = 1; stack[top++] = cur + 1; }
      if (y > 0 && !visited[cur - workW] && matchesSeed(cur - workW)) { visited[cur - workW] = 1; stack[top++] = cur - workW; }
      if (y < workH - 1 && !visited[cur + workW] && matchesSeed(cur + workW)) { visited[cur + workW] = 1; stack[top++] = cur + workW; }
    }
  } else {
    for (let idx = 0; idx < total; idx++) if (matchesSeed(idx)) writeMaskPixel(idx);
  }

  maskCtx.putImageData(maskImg, 0, 0);
  captureMaskSnapshot();
  renderStage();
  log(`Sihirli Değnek: ${affected.toLocaleString("tr-TR")} px ${addToMask ? "eklendi" : "silindi"}.`);
}

function fillMaskAll() {
  if (!baseImg) return;
  maskCtx.globalCompositeOperation = "source-over";
  maskCtx.fillStyle = "#fff";
  maskCtx.fillRect(0, 0, workW, workH);
  captureMaskSnapshot();
  renderStage();
}

function clearMaskAll() {
  if (!baseImg) return;
  maskCtx.clearRect(0, 0, workW, workH);
  captureMaskSnapshot();
  renderStage();
}

function invertMask() {
  if (!baseImg) return;
  const imgData = maskCtx.getImageData(0, 0, workW, workH);
  const d = imgData.data;
  for (let i = 0; i < d.length; i += 4) {
    d[i] = 255; d[i + 1] = 255; d[i + 2] = 255; d[i + 3] = 255 - d[i + 3];
  }
  maskCtx.putImageData(imgData, 0, 0);
  captureMaskSnapshot();
  renderStage();
}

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
    const comp = [];
    stack[top++] = idx;
    visited[idx] = 1;

    while (top > 0) {
      const cur = stack[--top];
      comp.push(cur);
      const x = cur % workW, y = (cur / workW) | 0;
      const nbs = [x > 0 ? cur - 1 : -1, x < workW - 1 ? cur + 1 : -1, y > 0 ? cur - workW : -1, y < workH - 1 ? cur + workW : -1];
      for (let n = 0; n < 4; n++) {
        const nb = nbs[n];
        if (nb >= 0 && !visited[nb] && d[nb * 4 + 3] >= 128) { visited[nb] = 1; stack[top++] = nb; }
      }
    }
    if (comp.length < minPixels) {
      for (let k = 0; k < comp.length; k++) d[comp[k] * 4 + 3] = 0;
    }
  }
  maskCtx.putImageData(imgData, 0, 0);
  captureMaskSnapshot();
  renderStage();
  log("Ufak gürültü adacıkları silindi.");
}

/* ---------------- Kuyruk Yönetimi ---------------- */
function renderQueue() {
  const ul = el("queueList");
  ul.innerHTML = "";
  el("queueCount").textContent = `${queue.length} görsel`;

  queue.forEach((item, i) => {
    const li = document.createElement("li");
    if (i === activeIndex) li.classList.add("active");

    const badgeClass = item.corsError || item.status === "AI Hata"
      ? "err"
      : (item.done || item.aiMasked) ? "ok" : "";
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
        log("Yeni sekmede açıldı: Sağ tık -> Resmi Kopyala -> buraya dönüp Ctrl+V yap.");
      };
      li.appendChild(help);
    }

    li.onclick = () => {
      if (item.corsError) {
        pendingCorsIndex = i;
        log("CORS korumalı URL: Sağdaki bağlantıdan açıp Resmi Kopyala -> Ctrl+V yap.");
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
  polyPoints = [];
  lassoPoints = [];
  rectStart = null;
  lastBrushAnchor = null;
  cropBox = null;
  cropDrag = null;
  previewAngleDeg = 0;
  if (el("fineAngle")) el("fineAngle").value = "0";
  if (el("valFineAngle")) el("valFineAngle").textContent = "0°";
  if (el("btnApplyFineAngle")) el("btnApplyFineAngle").disabled = true;
  renderQueue();

  return new Promise((resolve) => {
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

      sourceSampleCanvas.width = workW;
      sourceSampleCanvas.height = workH;
      sourceSampleCtx.clearRect(0, 0, workW, workH);
      sourceSampleCtx.drawImage(img, 0, 0, workW, workH);
      sourcePixels = sourceSampleCtx.getImageData(0, 0, workW, workH).data;

      if (item.savedMask && item.savedMask.width === workW && item.savedMask.height === workH) {
        maskCtx.putImageData(item.savedMask, 0, 0);
      } else {
        maskCtx.clearRect(0, 0, workW, workH);
        maskCtx.fillStyle = "#fff";
        maskCtx.fillRect(0, 0, workW, workH);
      }

      resetMaskHistory(maskCtx.getImageData(0, 0, workW, workH));
      resetZoom();
      syncCropUi();
      renderStage();
      log(`Hazır: ${item.name} (${img.naturalWidth}x${img.naturalHeight})`);
      resolve();
    };
    img.onerror = () => { log(`Görsel okunamadı: ${item.name}`); resolve(); };
    img.src = item.url;
  });
}

/* ---------------- Sobel Kenar, Sticker Kontur & Stil Motoru ---------------- */
function getSettings() {
  return {
    styleMode: el("styleMode").value,
    edgeThreshold: Number(el("edgeThreshold").value),
    edgeThickness: Number(el("edgeThickness").value),
    colorLevels: Number(el("colorLevels").value),
    contrast: Number(el("contrastVal").value) / 100,
    outlineWidth: Number(el("outlineWidth")?.value || 0),
    outlineColor: el("outlineColor")?.value || "#ffffff",
    bgMode: el("bgMode").value,
    bgCustomColor: el("bgCustomColor")?.value || "#1e293b",
    feather: Number(el("maskFeather").value)
  };
}

function computeSobelEdges(srcData, w, h, threshold, thickness) {
  const gray = new Float32Array(w * h);
  for (let i = 0, p = 0; i < srcData.length; i += 4, p++) {
    gray[p] = 0.299 * srcData[i] + 0.587 * srcData[i + 1] + 0.114 * srcData[i + 2];
  }

  const edge = new Uint8Array(w * h);
  const cut = Math.max(18, 210 - threshold);

  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const idx = y * w + x;
      const gx = -gray[idx - w - 1] + gray[idx - w + 1] - 2 * gray[idx - 1] + 2 * gray[idx + 1] - gray[idx + w - 1] + gray[idx + w + 1];
      const gy = -gray[idx - w - 1] - 2 * gray[idx - w] - gray[idx - w + 1] + gray[idx + w - 1] + 2 * gray[idx + w] + gray[idx + w + 1];
      const mag = Math.hypot(gx, gy);
      if (mag > cut) edge[idx] = Math.min(255, ((mag - cut) * 1.6) | 0);
    }
  }

  if (thickness <= 1) return edge;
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
  if (featherPx > 0) cctx.filter = `blur(${featherPx}px)`;
  cctx.drawImage(maskSource, 0, 0, w, h);
  return c;
}

// Dekupe edilen nesnenin etrafına pürüzsüz Sticker / Dış Kontur çizer
function drawStickerOutline(targetCtx, cutCanvas, widthPx, colorHex) {
  if (widthPx <= 0) return;
  const w = cutCanvas.width;
  const h = cutCanvas.height;

  const silhouette = document.createElement("canvas");
  silhouette.width = w;
  silhouette.height = h;
  const sctx = silhouette.getContext("2d");
  sctx.drawImage(cutCanvas, 0, 0);
  sctx.globalCompositeOperation = "source-in";
  sctx.fillStyle = colorHex;
  sctx.fillRect(0, 0, w, h);

  const steps = Math.max(12, Math.min(32, widthPx * 3));
  for (let i = 0; i < steps; i++) {
    const ang = (i / steps) * Math.PI * 2;
    targetCtx.drawImage(silhouette, Math.cos(ang) * widthPx, Math.sin(ang) * widthPx);
  }
}

function renderStyledResult(sourceImg, maskSource, targetW, targetH, cfg) {
  const out = document.createElement("canvas");
  out.width = targetW;
  out.height = targetH;
  const octx = out.getContext("2d", { willReadFrequently: true });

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

    for (let y = 0; y < targetH; y++) {
      for (let x = 0; x < targetW; x++) {
        const p = y * targetW + x;
        const i = p * 4;

        const r = Math.max(0, Math.min(255, (d[i] - 128) * cfg.contrast + 128));
        const g = Math.max(0, Math.min(255, (d[i + 1] - 128) * cfg.contrast + 128));
        const b = Math.max(0, Math.min(255, (d[i + 2] - 128) * cfg.contrast + 128));

        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const e = edges[p];

        if (cfg.styleMode === "sketch") {
          const shade = lum > 175 ? 248 : lum > 120 ? 228 : 202;
          const stroke = Math.max(22, shade - e * 1.15);
          d[i] = stroke; d[i + 1] = stroke - 2; d[i + 2] = stroke - 5;
        } else if (cfg.styleMode === "crosshatch") {
          let paper = 246;
          if (lum < 175 && ((x + y) % 6 === 0)) paper -= 65;
          if (lum < 125 && ((x - y + 1000) % 6 === 0)) paper -= 75;
          if (lum < 75 && (y % 5 === 0)) paper -= 70;
          const val = Math.max(18, paper - e * 1.1);
          d[i] = val; d[i + 1] = val - 3; d[i + 2] = val - 7;
        } else if (cfg.styleMode === "halftone") {
          const cell = 5;
          const cx = (x % cell) - cell / 2;
          const cy = (y % cell) - cell / 2;
          const maxRad = (1 - lum / 255) * (cell * 0.72);
          const dot = Math.hypot(cx, cy) < maxRad || e > 85 ? 24 : 248;
          d[i] = dot; d[i + 1] = dot; d[i + 2] = dot;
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
          d[i] = (pr * ink) | 0; d[i + 1] = (pg * ink) | 0; d[i + 2] = (pb * ink) | 0;
        }
      }
    }
    sctx.putImageData(imgData, 0, 0);
  }

  const scaleFactor = targetW / Math.max(1, workW);
  const featheredMask = buildFeatheredMask(maskSource, targetW, targetH, cfg.feather * scaleFactor);
  sctx.globalCompositeOperation = "destination-in";
  sctx.drawImage(featheredMask, 0, 0, targetW, targetH);

  if (cfg.bgMode === "paper") {
    octx.fillStyle = "#f4efe4";
    octx.fillRect(0, 0, targetW, targetH);
  } else if (cfg.bgMode === "white") {
    octx.fillStyle = "#ffffff";
    octx.fillRect(0, 0, targetW, targetH);
  } else if (cfg.bgMode === "custom") {
    octx.fillStyle = cfg.bgCustomColor;
    octx.fillRect(0, 0, targetW, targetH);
  }

  if (cfg.outlineWidth > 0) {
    drawStickerOutline(octx, srcC, Math.round(cfg.outlineWidth * scaleFactor), cfg.outlineColor);
  }

  octx.drawImage(srcC, 0, 0);
  return out;
}

/* ---------------- Sahne Çizimi ---------------- */
function drawCropOverlay() {
  if (!cropBox) return;
  const { x, y, w, h } = cropBox;

  ctx.save();
  ctx.fillStyle = "rgba(8, 11, 16, 0.62)";
  ctx.fillRect(0, 0, workW, y);
  ctx.fillRect(0, y + h, workW, workH - (y + h));
  ctx.fillRect(0, y, x, h);
  ctx.fillRect(x + w, y, workW - (x + w), h);

  ctx.strokeStyle = "#4c8dff";
  ctx.lineWidth = 2;
  ctx.strokeRect(x, y, w, h);

  ctx.strokeStyle = "rgba(255, 255, 255, 0.32)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x + w / 3, y); ctx.lineTo(x + w / 3, y + h);
  ctx.moveTo(x + (2 * w) / 3, y); ctx.lineTo(x + (2 * w) / 3, y + h);
  ctx.moveTo(x, y + h / 3); ctx.lineTo(x + w, y + h / 3);
  ctx.moveTo(x, y + (2 * h) / 3); ctx.lineTo(x + w, y + (2 * h) / 3);
  ctx.stroke();

  const handles = [
    [x, y], [x + w / 2, y], [x + w, y],
    [x, y + h / 2], [x + w, y + h / 2],
    [x, y + h], [x + w / 2, y + h], [x + w, y + h]
  ];
  ctx.fillStyle = "#ffffff";
  ctx.strokeStyle = "#161b24";
  ctx.lineWidth = 1.5;
  for (const [hx, hy] of handles) {
    ctx.beginPath();
    ctx.rect(hx - 4.5, hy - 4.5, 9, 9);
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();
}

function renderStage() {
  if (!baseImg) return;
  const cfg = getSettings();

  const styledC = renderStyledResult(baseImg, maskCanvas, workW, workH, cfg);
  ctx.clearRect(0, 0, workW, workH);

  ctx.save();
  if (Math.abs(previewAngleDeg) >= 0.1) {
    ctx.translate(workW / 2, workH / 2);
    ctx.rotate((previewAngleDeg * Math.PI) / 180);
    ctx.translate(-workW / 2, -workH / 2);
  }

  const ghost = Number(el("ghostOpacity").value) / 100;
  if (ghost > 0 && cfg.bgMode === "transparent") {
    ctx.save();
    ctx.globalAlpha = ghost;
    ctx.drawImage(baseImg, 0, 0, workW, workH);
    ctx.restore();
  }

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

  if (el("chkMaskOverlay")?.checked) {
    const tint = document.createElement("canvas");
    tint.width = workW;
    tint.height = workH;
    const tctx = tint.getContext("2d");
    tctx.drawImage(maskCanvas, 0, 0);
    tctx.globalCompositeOperation = "source-in";
    tctx.fillStyle = "rgba(255, 55, 95, 0.38)";
    tctx.fillRect(0, 0, workW, workH);
    ctx.drawImage(tint, 0, 0);
  }
  ctx.restore();

  drawCropOverlay();

  const mode = el("toolMode").value;
  if (lassoPoints.length > 1) {
    ctx.save();
    ctx.strokeStyle = mode === "lassoSub" ? "#ff5c70" : "#3ecf8e";
    ctx.lineWidth = 2;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(lassoPoints[0].x, lassoPoints[0].y);
    for (let i = 1; i < lassoPoints.length; i++) ctx.lineTo(lassoPoints[i].x, lassoPoints[i].y);
    ctx.stroke();
    ctx.restore();
  }

  if (polyPoints.length > 0) {
    ctx.save();
    ctx.strokeStyle = mode === "polySub" ? "#ff5c70" : "#38bdf8";
    ctx.fillStyle = "#fff";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(polyPoints[0].x, polyPoints[0].y);
    for (let i = 1; i < polyPoints.length; i++) ctx.lineTo(polyPoints[i].x, polyPoints[i].y);
    if (cursorPt) ctx.lineTo(cursorPt.x, cursorPt.y);
    ctx.stroke();
    for (const p of polyPoints) {
      ctx.beginPath();
      ctx.arc(p.x, p.y, 3.5, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  if (rectStart && cursorPt && (mode === "rectAdd" || mode === "rectSub")) {
    ctx.save();
    ctx.strokeStyle = mode === "rectSub" ? "#ff5c70" : "#3ecf8e";
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);
    ctx.strokeRect(rectStart.x, rectStart.y, cursorPt.x - rectStart.x, cursorPt.y - rectStart.y);
    ctx.restore();
  }

  if (cursorPt && (mode === "brush" || mode === "erase") && !spacePressed) {
    ctx.save();
    ctx.strokeStyle = mode === "erase" ? "rgba(255,92,112,0.88)" : "rgba(76,141,255,0.88)";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(cursorPt.x, cursorPt.y, Number(el("brushSize").value) / 2, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  } else if (cursorPt && mode === "wand" && !spacePressed) {
    ctx.save();
    ctx.strokeStyle = "#ffd166";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(cursorPt.x - 8, cursorPt.y); ctx.lineTo(cursorPt.x + 8, cursorPt.y);
    ctx.moveTo(cursorPt.x, cursorPt.y - 8); ctx.lineTo(cursorPt.x, cursorPt.y + 8);
    ctx.stroke();
    ctx.restore();
  }
}

/* ---------------- Yakınlaştırma & Sahne Kaydırma ---------------- */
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

el("canvasViewport").addEventListener("wheel", (e) => {
  if (!baseImg) return;
  e.preventDefault();
  const delta = e.deltaY < 0 ? 0.15 : -0.15;
  zoomLevel = Math.max(0.25, Math.min(5, zoomLevel + delta));
  applyCanvasTransform();
}, { passive: false });

/* ---------------- Çizim ve Kadraj Etkileşimleri ---------------- */
function getCanvasPoint(e) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: ((e.clientX - rect.left) / rect.width) * canvas.width,
    y: ((e.clientY - rect.top) / rect.height) * canvas.height
  };
}

function strokeBrush(pt, fromAnchor = null) {
  const mode = el("toolMode").value;
  const size = Number(el("brushSize").value);
  maskCtx.save();
  maskCtx.lineCap = "round";
  maskCtx.lineJoin = "round";
  maskCtx.lineWidth = size;
  maskCtx.globalCompositeOperation = mode === "erase" ? "destination-out" : "source-over";
  maskCtx.strokeStyle = "#fff";
  maskCtx.fillStyle = "#fff";

  const origin = fromAnchor || lastPt;
  maskCtx.beginPath();
  if (origin) {
    maskCtx.moveTo(origin.x, origin.y);
    maskCtx.lineTo(pt.x, pt.y);
    maskCtx.stroke();
  } else {
    maskCtx.arc(pt.x, pt.y, size / 2, 0, Math.PI * 2);
    maskCtx.fill();
  }
  maskCtx.restore();
  lastPt = pt;
}

function commitPolygon(points, isSubtract) {
  if (points.length < 3) return;
  maskCtx.save();
  maskCtx.globalCompositeOperation = isSubtract ? "destination-out" : "source-over";
  maskCtx.fillStyle = "#fff";
  maskCtx.beginPath();
  maskCtx.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i++) maskCtx.lineTo(points[i].x, points[i].y);
  maskCtx.closePath();
  maskCtx.fill();
  maskCtx.restore();
  captureMaskSnapshot();
  renderStage();
}

canvas.addEventListener("pointerdown", (e) => {
  if (!baseImg) return;
  const mode = el("toolMode").value;

  if (spacePressed || mode === "pan") {
    canvas.setPointerCapture(e.pointerId);
    isPointerDown = true;
    panStart = { x: e.clientX - panX, y: e.clientY - panY };
    return;
  }

  const pt = getCanvasPoint(e);

  if (mode === "crop" || (cropBox && detectCropHandle(pt))) {
    el("toolMode").value = "crop";
    canvas.setPointerCapture(e.pointerId);
    isPointerDown = true;
    const handle = detectCropHandle(pt);
    if (handle && cropBox) {
      cropDrag = { type: handle, startPt: pt, startBox: { ...cropBox } };
    } else {
      cropBox = { x: Math.round(pt.x), y: Math.round(pt.y), w: 24, h: 24 };
      cropDrag = { type: "new", startPt: pt, startBox: { ...cropBox } };
    }
    syncCropUi();
    renderStage();
    return;
  }

  if (mode === "wand") {
    applyMagicWand(pt, e.shiftKey);
    return;
  }

  if (mode === "polyAdd" || mode === "polySub") {
    if (polyPoints.length >= 3) {
      const first = polyPoints[0];
      if (Math.hypot(pt.x - first.x, pt.y - first.y) < 12) {
        const pts = [...polyPoints];
        polyPoints = [];
        commitPolygon(pts, mode === "polySub");
        return;
      }
    }
    polyPoints.push(pt);
    renderStage();
    return;
  }

  canvas.setPointerCapture(e.pointerId);
  isPointerDown = true;

  if (mode === "rectAdd" || mode === "rectSub") { rectStart = pt; renderStage(); return; }
  if (mode === "lassoAdd" || mode === "lassoSub") { lassoPoints = [pt]; renderStage(); return; }

  if (e.shiftKey && lastBrushAnchor && (mode === "brush" || mode === "erase")) {
    strokeBrush(pt, lastBrushAnchor);
    lastBrushAnchor = pt;
    renderStage();
    return;
  }

  lastPt = null;
  strokeBrush(pt);
  lastBrushAnchor = pt;
  renderStage();
});

canvas.addEventListener("dblclick", () => {
  const mode = el("toolMode").value;
  if (mode === "crop" && cropBox) { applyCropToActiveItem(); return; }
  if ((mode === "polyAdd" || mode === "polySub") && polyPoints.length >= 3) {
    const pts = [...polyPoints];
    polyPoints = [];
    commitPolygon(pts, mode === "polySub");
  }
});

canvas.addEventListener("pointermove", (e) => {
  if (!baseImg) return;
  cursorPt = getCanvasPoint(e);

  if (!isPointerDown && !spacePressed) {
    const h = cropBox ? detectCropHandle(cursorPt) : null;
    const cursorMap = { move: "move", nw: "nwse-resize", se: "nwse-resize", ne: "nesw-resize", sw: "nesw-resize", n: "ns-resize", s: "ns-resize", w: "ew-resize", e: "ew-resize" };
    canvas.style.cursor = h ? cursorMap[h] : "crosshair";
  }

  if (!isPointerDown) { renderStage(); return; }

  if (panStart) {
    panX = e.clientX - panStart.x;
    panY = e.clientY - panStart.y;
    applyCanvasTransform();
    return;
  }

  if (cropDrag) { updateCropDrag(cursorPt); return; }

  const mode = el("toolMode").value;
  if (mode === "rectAdd" || mode === "rectSub") { renderStage(); return; }
  if (mode === "lassoAdd" || mode === "lassoSub") { lassoPoints.push(cursorPt); renderStage(); return; }
  if (mode === "brush" || mode === "erase") {
    strokeBrush(cursorPt);
    lastBrushAnchor = cursorPt;
    renderStage();
  }
});

function endPointer() {
  if (!isPointerDown) return;
  isPointerDown = false;

  if (panStart) { panStart = null; return; }
  if (cropDrag) { cropDrag = null; syncCropUi(); renderStage(); return; }

  const mode = el("toolMode").value;
  if ((mode === "rectAdd" || mode === "rectSub") && rectStart && cursorPt) {
    const x = Math.min(rectStart.x, cursorPt.x);
    const y = Math.min(rectStart.y, cursorPt.y);
    const w = Math.abs(cursorPt.x - rectStart.x);
    const h = Math.abs(cursorPt.y - rectStart.y);
    rectStart = null;
    if (w > 2 && h > 2) {
      maskCtx.save();
      maskCtx.globalCompositeOperation = mode === "rectSub" ? "destination-out" : "source-over";
      maskCtx.fillStyle = "#fff";
      maskCtx.fillRect(x, y, w, h);
      maskCtx.restore();
      captureMaskSnapshot();
    }
    renderStage();
    return;
  }

  if (mode === "lassoAdd" || mode === "lassoSub") {
    const pts = [...lassoPoints];
    lassoPoints = [];
    commitPolygon(pts, mode === "lassoSub");
    return;
  }

  if (mode === "brush" || mode === "erase") {
    lastPt = null;
    captureMaskSnapshot();
  }
}

canvas.addEventListener("pointerup", endPointer);
canvas.addEventListener("pointercancel", endPointer);
canvas.addEventListener("pointerleave", () => { cursorPt = null; if (!isPointerDown) renderStage(); });

/* ---------------- Gerçek SVG Vektörleştirici (RLE) ---------------- */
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
  const qStep = 24;

  for (let y = 0; y < h; y++) {
    let x = 0;
    while (x < w) {
      const idx = (y * w + x) * 4;
      if (d[idx + 3] < 110) { x++; continue; }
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
  for (const [hex, segs] of colorRuns.entries()) paths.push(`<path fill="${hex}" d="${segs.join("")}"/>`);

  return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${styledCanvas.width}" height="${styledCanvas.height}" shape-rendering="crispEdges">\n${paths.join("\n")}\n</svg>`;
}

/* ---------------- Dışa Aktarım & Panoya Kopyalama ---------------- */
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

  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  return `İndirilenler/${fileName}`;
}

async function buildFinalOutputCanvas(kind = "styled") {
  if (cropBox) await applyCropToActiveItem();
  if (Math.abs(previewAngleDeg) >= 0.1) await applyGeometryTransform("fineAngle", previewAngleDeg);

  const fullRes = el("chkFullRes").checked;
  const outW = fullRes ? baseImg.naturalWidth : workW;
  const outH = fullRes ? baseImg.naturalHeight : workH;
  const cfg = getSettings();

  const effectiveCfg = kind === "masked"
    ? { ...cfg, styleMode: "clean", bgMode: "transparent", outlineWidth: 0 }
    : cfg;

  let c = renderStyledResult(baseImg, maskCanvas, outW, outH, effectiveCfg);

  if (el("chkAutoTrimExport")?.checked) {
    const pad = Number(el("trimPadding")?.value || 12);
    c = trimCanvasTransparentBounds(c, pad);
  }
  return { canvasOut: c, cfg: effectiveCfg };
}

async function exportCurrent(kind = "styled") {
  const item = queue[activeIndex];
  if (!item || !baseImg) return log("Önce bir görsel seçmelisin.");

  const baseName = item.name.replace(/\.[^.]+$/, "").replace(/[^\w\-ğüşöçıİĞÜŞÖÇ]/g, "_");
  const { canvasOut, cfg } = await buildFinalOutputCanvas(kind);

  if (kind === "svg") {
    const svgText = canvasToOptimizedSvg(canvasOut);
    const blob = new Blob([svgText], { type: "image/svg+xml;charset=utf-8" });
    const target = await saveFileSmart("svg", `${baseName}_${cfg.styleMode}.svg`, blob);
    item.status = "SVG Bitti";
    item.done = true;
    renderQueue();
    log(`Vektör kaydedildi: ${target}`);
    return;
  }

  const fmt = kind === "masked" ? "png" : (el("exportFormat")?.value || "png");
  let mime = "image/png";
  let ext = "png";
  let finalCanvas = canvasOut;

  if (fmt === "webp") {
    mime = "image/webp";
    ext = "webp";
  } else if (fmt === "jpeg") {
    mime = "image/jpeg";
    ext = "jpg";
    // JPG şeffaflık desteklemediği için şeffafsa beyaz zemin bas
    const jpgC = document.createElement("canvas");
    jpgC.width = canvasOut.width;
    jpgC.height = canvasOut.height;
    const jctx = jpgC.getContext("2d");
    jctx.fillStyle = "#ffffff";
    jctx.fillRect(0, 0, jpgC.width, jpgC.height);
    jctx.drawImage(canvasOut, 0, 0);
    finalCanvas = jpgC;
  }

  const blob = await new Promise((r) => finalCanvas.toBlob(r, mime, 0.92));
  const folder = kind === "masked" ? "masked" : "styled";
  const suffix = kind === "masked" ? "masked" : cfg.styleMode;
  const target = await saveFileSmart(folder, `${baseName}_${suffix}.${ext}`, blob);

  item.status = kind === "masked" ? "Maskelendi" : "Bitti";
  item.done = true;
  renderQueue();
  log(`Kaydedildi (${finalCanvas.width}x${finalCanvas.height}): ${target}`);
}

async function copyOutputToClipboard() {
  if (!baseImg) return log("Önce bir görsel seçmelisin.");
  try {
    const { canvasOut } = await buildFinalOutputCanvas("styled");
    const blob = await new Promise((r) => canvasOut.toBlob(r, "image/png"));
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    log("İşlenmiş görsel panoya kopyalandı! İstediğin uygulamaya Ctrl+V ile yapıştırabilirsin.");
  } catch {
    log("Pano kopyalama izni alınamadı (HTTPS veya tarayıcı izni gerekir).");
  }
}

/* ---------------- Preset Yönetimi ---------------- */
function loadCustomPresets() {
  try { return JSON.parse(localStorage.getItem("sahne_studyo_presets_v4") || "{}"); }
  catch { return {}; }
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
  if (el("outlineWidth") && p.outlineWidth !== undefined) el("outlineWidth").value = p.outlineWidth;
  if (el("outlineColor") && p.outlineColor) el("outlineColor").value = p.outlineColor;
  el("bgMode").value = p.bgMode;
  syncSliderLabels();
  renderStage();
}

/* ---------------- Arayüz Bağlantıları ---------------- */
function syncSliderLabels() {
  el("valBrush").textContent = el("brushSize").value;
  if (el("valWandTol")) el("valWandTol").textContent = el("wandTolerance").value;
  if (el("valMorphPx")) el("valMorphPx").textContent = `${el("morphRadius").value}px`;
  el("valFeather").textContent = el("maskFeather").value;
  el("valGhost").textContent = `${el("ghostOpacity").value}%`;
  el("valSplit").textContent = `${el("splitRange").value}%`;
  el("valEdge").textContent = el("edgeThreshold").value;
  el("valThick").textContent = el("edgeThickness").value;
  el("valLevels").textContent = el("colorLevels").value;
  el("valContrast").textContent = `${el("contrastVal").value}%`;
  if (el("valOutline")) el("valOutline").textContent = `${el("outlineWidth").value}px`;
  if (el("valTrimPad")) el("valTrimPad").textContent = `${el("trimPadding").value}px`;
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

function bindEvents() {
  el("btnPickSource").onclick = async () => {
    if (!window.showDirectoryPicker) return log("Klasör erişimi için Chrome / Edge / Brave kullanın.");
    sourceDir = await window.showDirectoryPicker({ mode: "read" });
    await saveHandle("sourceDir", sourceDir);
    updateFolderStatus();
  };

  el("btnPickOutput").onclick = async () => {
    if (!window.showDirectoryPicker) return log("Klasör yazma için Chrome / Edge / Brave kullanın.");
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
    if (!sourceDir) return log("Önce üstten Kaynak Klasör seç.");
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

  el("btnClearQueue").onclick = () => {
    if (isBatchAiRunning) { cancelBatchAi = true; return; }
    queue = [];
    activeIndex = -1;
    baseImg = null;
    sourcePixels = null;
    cropBox = null;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    renderQueue();
    syncCropUi();
    log("Kuyruk temizlendi.");
  };

  el("toolMode").onchange = () => {
    if (el("toolMode").value === "crop" && !cropBox && baseImg) initCropBox();
    else { syncCropUi(); renderStage(); }
  };

  // Kadraj, Toplu Oran, Auto-Trim ve Döndürme/Ayna bağlantıları
  el("cropRatio").onchange = () => {
    if (!cropBox && baseImg) initCropBox();
    else reshapeCropBoxToRatio();
  };
  el("btnStartCrop").onclick = initCropBox;
  el("btnApplyCrop").onclick = () => applyCropToActiveItem("Kırpıldı");
  el("btnCancelCrop").onclick = cancelCropBox;
  el("btnBatchRatioCrop").onclick = applyRatioCropToAllQueue;
  el("btnAutoTrimNow").onclick = autoTrimActiveStage;
  el("btnResetOriginal").onclick = resetOriginalImage;

  el("btnRotLeft").onclick = () => applyGeometryTransform("rot270");
  el("btnRotRight").onclick = () => applyGeometryTransform("rot90");
  el("btnFlipH").onclick = () => applyGeometryTransform("flipH");
  el("btnFlipV").onclick = () => applyGeometryTransform("flipV");

  el("fineAngle").oninput = () => {
    previewAngleDeg = Number(el("fineAngle").value);
    el("valFineAngle").textContent = `${previewAngleDeg}°`;
    el("btnApplyFineAngle").disabled = Math.abs(previewAngleDeg) < 0.1;
    renderStage();
  };
  el("btnApplyFineAngle").onclick = () => applyGeometryTransform("fineAngle", previewAngleDeg);

  // AI ve Maske butonları
  el("btnAiSegment").onclick = runAiAutoMask;
  el("btnBatchAi").onclick = (e) => runBatchAiMask(Boolean(e.shiftKey), false);
  el("btnAutoPipeline").onclick = () => runBatchAiMask(false, true);

  el("btnUndoMask").onclick = undoMask;
  el("btnRedoMask").onclick = redoMask;
  el("btnFillMask").onclick = fillMaskAll;
  el("btnClearMask").onclick = clearMaskAll;
  el("btnInvertMask").onclick = invertMask;
  el("btnFillHoles").onclick = () => fillMaskHoles(4500);
  el("btnCleanNoise").onclick = () => cleanMaskIslands(180);
  el("btnShrinkMask").onclick = () => morphMask("shrink");
  el("btnExpandMask").onclick = () => morphMask("expand");
  el("chkMaskOverlay").onchange = renderStage;

  el("btnZoomIn").onclick = () => { zoomLevel = Math.min(5, zoomLevel + 0.25); applyCanvasTransform(); };
  el("btnZoomOut").onclick = () => { zoomLevel = Math.max(0.25, zoomLevel - 0.25); applyCanvasTransform(); };
  el("btnZoomFit").onclick = resetZoom;

  [
    "brushSize", "wandTolerance", "morphRadius", "maskFeather", "ghostOpacity", "splitRange",
    "styleMode", "edgeThreshold", "edgeThickness", "colorLevels", "contrastVal",
    "outlineWidth", "outlineColor", "bgMode", "bgCustomColor", "trimPadding"
  ].forEach((id) => {
    const node = el(id);
    if (!node) return;
    node.addEventListener("input", () => {
      if (id === "bgCustomColor") el("bgMode").value = "custom";
      syncSliderLabels();
      renderStage();
    });
  });

  el("presetSelect").onchange = (e) => {
    const v = e.target.value;
    if (!v) return;
    if (v.startsWith("custom:")) applyPresetObject(loadCustomPresets()[v.slice(7)]);
    else applyPresetObject(BUILTIN_PRESETS[v]);
  };

  el("btnSavePreset").onclick = () => {
    const name = prompt("Reçete adı:");
    if (!name) return;
    const custom = loadCustomPresets();
    custom[name] = {
      styleMode: el("styleMode").value,
      edgeThreshold: Number(el("edgeThreshold").value),
      edgeThickness: Number(el("edgeThickness").value),
      colorLevels: Number(el("colorLevels").value),
      contrastVal: Number(el("contrastVal").value),
      outlineWidth: Number(el("outlineWidth").value),
      outlineColor: el("outlineColor").value,
      bgMode: el("bgMode").value
    };
    localStorage.setItem("sahne_studyo_presets_v4", JSON.stringify(custom));
    refreshPresetDropdown();
    el("presetSelect").value = `custom:${name}`;
    log(`Reçete kaydedildi: ${name}`);
  };

  el("btnSaveMasked").onclick = () => exportCurrent("masked");
  el("btnSaveStyled").onclick = () => exportCurrent("styled");
  el("btnSaveSvg").onclick = () => exportCurrent("svg");
  el("btnCopyClipboard").onclick = copyOutputToClipboard;

  el("btnBatchExport").onclick = async () => {
    if (!queue.length || isBatchAiRunning) return;
    log("Toplu kayıt başladı...");
    for (let i = 0; i < queue.length; i++) {
      if (queue[i].corsError) continue;
      await selectItem(i);
      await new Promise((r) => setTimeout(r, 70));
      await exportCurrent("styled");
    }
    log("Kuyruktaki tüm görseller kaydedildi.");
  };
}

window.addEventListener("paste", (e) => {
  const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith("image/"));
  if (!item) return;
  const blobUrl = URL.createObjectURL(item.getAsFile());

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

/* ---------------- Klavye Kısayolları ---------------- */
window.addEventListener("keydown", (e) => {
  const tag = document.activeElement?.tagName;
  if (tag === "TEXTAREA" || tag === "INPUT") return;

  if (e.key === "Escape") {
    if (cropBox) { cancelCropBox(); return; }
    polyPoints = []; lassoPoints = []; rectStart = null;
    renderStage();
    return;
  }

  if (e.code === "Space") {
    spacePressed = true;
    canvas.style.cursor = "grab";
    e.preventDefault();
    return;
  }

  const key = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && key === "z") {
    e.preventDefault();
    if (e.shiftKey) redoMask(); else undoMask();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && key === "y") {
    e.preventDefault();
    redoMask();
    return;
  }

  if (key === "c") { initCropBox(); return; }
  if (key === "x") { autoTrimActiveStage(); return; }

  const map = { b: "brush", e: "erase", w: "wand", p: "polyAdd", o: "polySub", l: "lassoAdd", k: "lassoSub", r: "rectAdd", t: "rectSub" };
  if (map[key]) {
    el("toolMode").value = map[key];
    polyPoints = [];
    syncCropUi();
    renderStage();
  } else if (key === "m") {
    el("chkMaskOverlay").checked = !el("chkMaskOverlay").checked;
    renderStage();
  } else if (e.key === ",") {
    morphMask("shrink");
  } else if (e.key === ".") {
    morphMask("expand");
  } else if (e.key === "[") {
    el("brushSize").value = Math.max(3, Number(el("brushSize").value) - 6);
    syncSliderLabels();
    renderStage();
  } else if (e.key === "]") {
    el("brushSize").value = Math.min(160, Number(el("brushSize").value) + 6);
    syncSliderLabels();
    renderStage();
  } else if (e.key === "Enter") {
    e.preventDefault();
    if (cropBox) { applyCropToActiveItem("Kırpıldı"); return; }
    if (polyPoints.length >= 3) {
      const mode = el("toolMode").value;
      const pts = [...polyPoints];
      polyPoints = [];
      commitPolygon(pts, mode === "polySub");
      return;
    }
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
  bindEvents();
  syncSliderLabels();
  refreshPresetDropdown();
  syncCropUi();
  try {
    sourceDir = await loadHandle("sourceDir");
    outputDir = await loadHandle("outputDir");
    updateFolderStatus();
  } catch {
    updateFolderStatus();
  }
})();
