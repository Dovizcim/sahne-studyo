const DB_NAME = "sahne_studyo_v3_db";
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

// Ham piksel önbelleği (Magic Wand & AI için)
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

// Kırpma / Kadrajlama (Crop) durumu
let cropBox = null;      // { x, y, w, h } çalışma koordinatında
let cropDrag = null;     // { type: 'move'|'nw'|'ne'|'sw'|'se'|'n'|'s'|'w'|'e'|'new', startPt, startBox }

// Tarayıcı içi AI (Transformers.js) durumu
let aiSegmenterPromise = null;
let isAiRunning = false;
let isBatchAiRunning = false;
let cancelBatchAi = false;

const BUILTIN_PRESETS = {
  cinema_sketch: { styleMode: "sketch", edgeThreshold: 48, edgeThickness: 1, colorLevels: 5, contrastVal: 120, bgMode: "paper" },
  okey_comic: { styleMode: "comic", edgeThreshold: 52, edgeThickness: 2, colorLevels: 6, contrastVal: 115, bgMode: "transparent" },
  vintage_hatch: { styleMode: "crosshatch", edgeThreshold: 56, edgeThickness: 1, colorLevels: 5, contrastVal: 125, bgMode: "paper" },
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

/* ---------------- Kırpma & Kadraj (Sabit Oran / Serbest) ---------------- */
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
  if (el("btnResetOriginal")) el("btnResetOriginal").disabled = !(item && item.originalUrl && item.isCropped);
  if (el("cropBar")) el("cropBar").classList.toggle("active-crop", hasBox || el("toolMode").value === "crop");

  if (el("cropInfo")) {
    if (hasBox && baseImg) {
      const scaleX = baseImg.naturalWidth / workW;
      const scaleY = baseImg.naturalHeight / workH;
      const realW = Math.round(cropBox.w * scaleX);
      const realH = Math.round(cropBox.h * scaleY);
      el("cropInfo").textContent = `Seçili Kadraj: ${realW} x ${realH} px`;
    } else {
      el("cropInfo").textContent = "";
    }
  }
}

function initCropBox() {
  if (!baseImg || !workW || !workH) return log("Önce bir görsel seçmelisin.");
  el("toolMode").value = "crop";
  const ratio = parseAspectRatio();

  let bw = workW * 0.82;
  let bh = workH * 0.82;

  if (ratio) {
    if (bw / bh > ratio) {
      bw = bh * ratio;
    } else {
      bh = bw / ratio;
    }
  }

  cropBox = {
    x: Math.round((workW - bw) / 2),
    y: Math.round((workH - bh) / 2),
    w: Math.max(24, Math.round(bw)),
    h: Math.max(24, Math.round(bh))
  };
  syncCropUi();
  renderStage();
  log("Kadraj kutusu açıldı. Ortadan sürükleyip kaydırabilir, köşelerden boyutlandırabilirsin. Enter veya 'Kırpmayı Uygula' ile kes.");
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

  if (nh > workH * 0.96) {
    nh = workH * 0.96;
    nw = nh * ratio;
  }
  if (nw > workW * 0.96) {
    nw = workW * 0.96;
    nh = nw / ratio;
  }

  let nx = Math.round(cx - nw / 2);
  let ny = Math.round(cy - nh / 2);
  nx = Math.max(0, Math.min(workW - nw, nx));
  ny = Math.max(0, Math.min(workH - nh, ny));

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
    const nx = Math.max(0, Math.min(workW - sb.w, Math.round(sb.x + dx)));
    const ny = Math.max(0, Math.min(workH - sb.h, Math.round(sb.y + dy)));
    cropBox = { x: nx, y: ny, w: sb.w, h: sb.h };
    syncCropUi();
    renderStage();
    return;
  }

  if (cropDrag.type === "new") {
    let x0 = Math.max(0, Math.min(workW, cropDrag.startPt.x));
    let y0 = Math.max(0, Math.min(workH, cropDrag.startPt.y));
    let x1 = Math.max(0, Math.min(workW, pt.x));
    let y1 = Math.max(0, Math.min(workH, pt.y));

    let w = Math.max(minSize, Math.abs(x1 - x0));
    let h = Math.max(minSize, Math.abs(y1 - y0));

    if (ratio) {
      h = w / ratio;
      if (y0 + h > workH) {
        h = workH - y0;
        w = h * ratio;
      }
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

  // Köşe ve kenar boyutlandırma
  let left = sb.x;
  let right = sb.x + sb.w;
  let top = sb.y;
  let bottom = sb.y + sb.h;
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
      if (left + nw > workW) {
        nw = workW - left;
        nh = nw / ratio;
      }
      right = left + nw;
      if (t === "n") top = bottom - nh;
      else bottom = top + nh;
    } else {
      nh = nw / ratio;
      if (top + nh > workH) {
        nh = workH - top;
        nw = nh * ratio;
      }
      if (t.includes("w")) left = right - nw;
      else right = left + nw;
      if (t.includes("n")) top = bottom - nh;
      else bottom = top + nh;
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

async function applyCropToActiveItem() {
  const item = queue[activeIndex];
  if (!item || !baseImg || !cropBox) return;

  // İlk kez kırpılıyorsa orijinal görseli yedekle
  if (!item.originalUrl) {
    item.originalUrl = item.url;
  }

  // Orijinal doğal çözünürlükte koordinatları hesapla
  const scaleX = baseImg.naturalWidth / workW;
  const scaleY = baseImg.naturalHeight / workH;

  const sx = Math.max(0, Math.round(cropBox.x * scaleX));
  const sy = Math.max(0, Math.round(cropBox.y * scaleY));
  const sw = Math.max(16, Math.min(baseImg.naturalWidth - sx, Math.round(cropBox.w * scaleX)));
  const sh = Math.max(16, Math.min(baseImg.naturalHeight - sy, Math.round(cropBox.h * scaleY)));

  // 1) Orijinal görseli kırp
  const fullCropC = document.createElement("canvas");
  fullCropC.width = sw;
  fullCropC.height = sh;
  fullCropC.getContext("2d").drawImage(baseImg, sx, sy, sw, sh, 0, 0, sw, sh);

  // 2) Mevcut maskeyi aynı oranda kırp ve yeni çalışma boyutuna ölçekle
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
  item.isCropped = true;
  item.savedMask = cmCtx.getImageData(0, 0, newWorkW, newWorkH);
  item.status = "Kırpıldı";

  cropBox = null;
  cropDrag = null;
  if (el("toolMode").value === "crop") el("toolMode").value = "brush";

  await selectItem(activeIndex);
  log(`Görsel ve maskesi ${sw}x${sh} px boyutunda kırpıldı.`);
}

async function resetOriginalImage() {
  const item = queue[activeIndex];
  if (!item || !item.originalUrl) return;
  item.url = item.originalUrl;
  item.isCropped = false;
  item.savedMask = null;
  item.aiMasked = false;
  item.status = "Orijinal";
  cropBox = null;
  await selectItem(activeIndex);
  log("Görsel ilk yüklenen orijinal boyutuna döndürüldü.");
}

/* ---------------- Tarayıcı İçi AI (Tekil & Toplu Kuyruk) ---------------- */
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

  const dataUrl = offCanvas.toDataURL("image/png");
  const rawImage = await tf.RawImage.fromURL(dataUrl);
  const { pixel_values } = await processor(rawImage);
  const { output } = await model({ input: pixel_values });

  const maskTensor = await tf.RawImage.fromTensor(output[0].mul(255).to("uint8")).resize(targetW, targetH);
  const alphaArr = maskTensor.data;

  const maskImg = new ImageData(targetW, targetH);
  const md = maskImg.data;
  for (let i = 0; i < alphaArr.length; i++) {
    const a = alphaArr[i];
    const o = i * 4;
    md[o] = 255;
    md[o + 1] = 255;
    md[o + 2] = 255;
    md[o + 3] = a < 28 ? 0 : a > 235 ? 255 : a;
  }
  return maskImg;
}

function loadImageElement(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Görsel okunamadı"));
    img.src = src;
  });
}

async function runAiAutoMask() {
  if (!baseImg || isAiRunning || isBatchAiRunning) return;
  const btn = el("btnAiSegment");
  isAiRunning = true;
  if (btn) {
    btn.disabled = true;
    btn.textContent = "AI Çalışıyor...";
  }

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
    log("AI otomatik seçim tamamlandı! Çokgen Kement (P/O) veya Fırça (B/E) ile rötuşlayabilirsin.");
  } catch (err) {
    aiSegmenterPromise = null;
    log(`AI modeli çalıştırılamadı (${err?.message || "bağlantı/WASM hatası"}).`);
  } finally {
    isAiRunning = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = "AI Otomatik Seç";
    }
  }
}

async function runBatchAiMask(forceAll = false) {
  if (!queue.length) return log("Önce kuyruğa görsel eklemelisin.");
  if (isAiRunning && !isBatchAiRunning) return log("Şu an tekil AI işlemi çalışıyor, bitmesini bekleyin.");

  const batchBtn = el("btnBatchAi");
  const singleBtn = el("btnAiSegment");

  if (isBatchAiRunning) {
    cancelBatchAi = true;
    if (batchBtn) batchBtn.textContent = "Durduruluyor...";
    log("Toplu AI maskeleme mevcut görsel bitince durdurulacak...");
    return;
  }

  const targets = queue
    .map((item, idx) => ({ item, idx }))
    .filter(({ item }) => !item.corsError && (forceAll || (!item.aiMasked && !item.done)));

  if (!targets.length) {
    return log("Uygun görsellerin tümü zaten maskelenmiş. Baştan işlemek için Shift+Tık yapın.");
  }

  isBatchAiRunning = true;
  cancelBatchAi = false;
  if (singleBtn) singleBtn.disabled = true;
  if (batchBtn) {
    batchBtn.classList.add("danger");
    batchBtn.textContent = `AI Durdur (0/${targets.length})`;
  }

  let completed = 0;

  try {
    const { device } = await getBrowserAiModel();
    for (let t = 0; t < targets.length; t++) {
      if (cancelBatchAi) break;

      const { item, idx } = targets[t];
      item.status = "AI İşliyor...";
      renderQueue();
      if (batchBtn) batchBtn.textContent = `AI Durdur (${t + 1}/${targets.length})`;
      log(`[${t + 1}/${targets.length}] AI maskesi hazırlanıyor (${device.toUpperCase()}): ${item.name}`);

      try {
        const imgEl = await loadImageElement(item.url);
        const maskImg = await generateAiMaskImageData(imgEl);

        item.savedMask = maskImg;
        item.aiMasked = true;
        item.status = "AI Hazır";
        completed++;

        if (idx === activeIndex && workW === maskImg.width && workH === maskImg.height) {
          maskCtx.putImageData(maskImg, 0, 0);
          captureMaskSnapshot();
          renderStage();
        }
      } catch {
        item.status = "AI Hata";
      }

      renderQueue();
      await new Promise((r) => setTimeout(r, 40));
    }

    if (cancelBatchAi) {
      log(`Toplu AI durduruldu. ${completed}/${targets.length} görsel hazırlandı.`);
    } else {
      log(`Toplu AI bitti! ${completed} görselin maskesi hazır.`);
      if (activeIndex === -1 && queue.length > 0) {
        const firstReady = queue.findIndex((q) => !q.corsError);
        if (firstReady !== -1) selectItem(firstReady);
      }
    }
  } catch (err) {
    aiSegmenterPromise = null;
    log(`Toplu AI başlatılamadı (${err?.message || "model yükleme hatası"}).`);
  } finally {
    isBatchAiRunning = false;
    cancelBatchAi = false;
    if (singleBtn) singleBtn.disabled = false;
    if (batchBtn) {
      batchBtn.classList.remove("danger");
      batchBtn.textContent = "Toplu AI Maskele (Kuyruk)";
    }
  }
}

/* ---------------- Maske Daralt, Genişlet & Delik Kapat ---------------- */
function morphMask(mode = "shrink") {
  if (!baseImg || !workW || !workH) return;
  const radNode = el("morphRadius");
  const radius = Math.max(1, Math.min(5, radNode ? Number(radNode.value) : 2));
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
          const nx = x + offsets[k][0];
          const ny = y + offsets[k][1];
          if (nx < 0 || nx >= workW || ny < 0 || ny >= workH) continue;
          const a = srcAlpha[ny * workW + nx];
          if (a < minA) { minA = a; if (minA === 0) break; }
        }
        outAlpha[idx] = minA;
      } else {
        if (srcAlpha[idx] === 255) { outAlpha[idx] = 255; continue; }
        let maxA = 0;
        for (let k = 0; k < offsets.length; k++) {
          const nx = x + offsets[k][0];
          const ny = y + offsets[k][1];
          if (nx < 0 || nx >= workW || ny < 0 || ny >= workH) continue;
          const a = srcAlpha[ny * workW + nx];
          if (a > maxA) { maxA = a; if (maxA === 255) break; }
        }
        outAlpha[idx] = maxA;
      }
    }
  }

  for (let i = 0; i < total; i++) {
    const o = i * 4;
    const a = outAlpha[i];
    if (a > 0) { d[o] = 255; d[o + 1] = 255; d[o + 2] = 255; }
    d[o + 3] = a;
  }

  maskCtx.putImageData(imgData, 0, 0);
  captureMaskSnapshot();
  renderStage();
  log(isShrink ? `Maske ${radius} px içeri daraltıldı.` : `Maske ${radius} px dışarı genişletildi.`);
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
    let top = 0;
    let touchesBorder = false;
    const hole = [];
    stack[top++] = idx;
    visited[idx] = 1;

    while (top > 0) {
      const cur = stack[--top];
      hole.push(cur);
      const x = cur % workW;
      const y = (cur / workW) | 0;
      if (x === 0 || x === workW - 1 || y === 0 || y === workH - 1) touchesBorder = true;

      const nbs = [
        x > 0 ? cur - 1 : -1,
        x < workW - 1 ? cur + 1 : -1,
        y > 0 ? cur - workW : -1,
        y < workH - 1 ? cur + workW : -1
      ];
      for (let n = 0; n < 4; n++) {
        const nb = nbs[n];
        if (nb >= 0 && !visited[nb] && d[nb * 4 + 3] < 128) {
          visited[nb] = 1;
          stack[top++] = nb;
        }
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
  log(`Maske içindeki kapalı delikler dolduruldu (${filledCount.toLocaleString("tr-TR")} px).`);
}

/* ---------------- Sihirli Değnek (Magic Wand) ---------------- */
function applyMagicWand(pt, addToMask = false) {
  if (!baseImg || !sourcePixels) return;
  const sx = Math.max(0, Math.min(workW - 1, Math.round(pt.x)));
  const sy = Math.max(0, Math.min(workH - 1, Math.round(pt.y)));

  const tolerance = el("wandTolerance") ? Number(el("wandTolerance").value) : 32;
  const contiguous = el("wandContiguous") ? el("wandContiguous").checked : true;
  const maxDistSq = Math.pow(tolerance * 2.15, 2) * 3;

  const seedOffset = (sy * workW + sx) * 4;
  const sr = sourcePixels[seedOffset];
  const sg = sourcePixels[seedOffset + 1];
  const sb = sourcePixels[seedOffset + 2];

  const maskImg = maskCtx.getImageData(0, 0, workW, workH);
  const md = maskImg.data;
  const total = workW * workH;
  let affected = 0;

  const matchesSeed = (pixelIdx) => {
    const o = pixelIdx * 4;
    const dr = sourcePixels[o] - sr;
    const dg = sourcePixels[o + 1] - sg;
    const db = sourcePixels[o + 2] - sb;
    return (dr * dr * 0.85 + dg * dg * 1.15 + db * db) <= maxDistSq;
  };

  const writeMaskPixel = (pixelIdx) => {
    const o = pixelIdx * 4;
    if (addToMask) {
      md[o] = 255; md[o + 1] = 255; md[o + 2] = 255; md[o + 3] = 255;
    } else {
      md[o + 3] = 0;
    }
    affected++;
  };

  if (contiguous) {
    const visited = new Uint8Array(total);
    const stack = new Int32Array(total);
    const startIdx = sy * workW + sx;
    let top = 0;
    stack[top++] = startIdx;
    visited[startIdx] = 1;

    while (top > 0) {
      const cur = stack[--top];
      writeMaskPixel(cur);
      const x = cur % workW;
      const y = (cur / workW) | 0;

      if (x > 0 && !visited[cur - 1] && matchesSeed(cur - 1)) { visited[cur - 1] = 1; stack[top++] = cur - 1; }
      if (x < workW - 1 && !visited[cur + 1] && matchesSeed(cur + 1)) { visited[cur + 1] = 1; stack[top++] = cur + 1; }
      if (y > 0 && !visited[cur - workW] && matchesSeed(cur - workW)) { visited[cur - workW] = 1; stack[top++] = cur - workW; }
      if (y < workH - 1 && !visited[cur + workW] && matchesSeed(cur + workW)) { visited[cur + workW] = 1; stack[top++] = cur + workW; }
    }
  } else {
    for (let idx = 0; idx < total; idx++) {
      if (matchesSeed(idx)) writeMaskPixel(idx);
    }
  }

  maskCtx.putImageData(maskImg, 0, 0);
  captureMaskSnapshot();
  renderStage();
  log(`Sihirli Değnek: ${affected.toLocaleString("tr-TR")} px ${addToMask ? "eklendi" : "silindi"}.`);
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
  log("Maske sıfırlandı.");
}

function invertMask() {
  if (!baseImg) return;
  const imgData = maskCtx.getImageData(0, 0, workW, workH);
  const d = imgData.data;
  for (let i = 0; i < d.length; i += 4) {
    d[i] = 255; d[i + 1] = 255; d[i + 2] = 255;
    d[i + 3] = 255 - d[i + 3];
  }
  maskCtx.putImageData(imgData, 0, 0);
  captureMaskSnapshot();
  renderStage();
  log("Maske ters çevrildi.");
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
      const x = cur % workW;
      const y = (cur / workW) | 0;
      const nbs = [
        x > 0 ? cur - 1 : -1,
        x < workW - 1 ? cur + 1 : -1,
        y > 0 ? cur - workW : -1,
        y < workH - 1 ? cur + workW : -1
      ];
      for (let n = 0; n < 4; n++) {
        const nb = nbs[n];
        if (nb >= 0 && !visited[nb] && d[nb * 4 + 3] >= 128) {
          visited[nb] = 1;
          stack[top++] = nb;
        }
      }
    }
    if (comp.length < minPixels) {
      for (let k = 0; k < comp.length; k++) d[comp[k] * 4 + 3] = 0;
    }
  }

  maskCtx.putImageData(imgData, 0, 0);
  captureMaskSnapshot();
  renderStage();
  log("Kopuk ufak gürültü adacıkları silindi.");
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
        log("CORS korumalı URL: Sağdaki bağlantıdan açıp Resmi Kopyala -> Ctrl+V ile yapıştır.");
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
      log(`Hazır: ${item.name} (${img.naturalWidth}x${img.naturalHeight})${item.aiMasked ? " — AI maskesi yüklendi" : ""}`);
      resolve();
    };
    img.onerror = () => {
      log(`Görsel okunamadı: ${item.name}`);
      resolve();
    };
    img.src = item.url;
  });
}

/* ---------------- Sobel Kenar & Gelişmiş Stil Motoru ---------------- */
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
  const cut = Math.max(18, 210 - threshold);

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

        let r = Math.max(0, Math.min(255, (d[i] - 128) * cfg.contrast + 128));
        let g = Math.max(0, Math.min(255, (d[i + 1] - 128) * cfg.contrast + 128));
        let b = Math.max(0, Math.min(255, (d[i + 2] - 128) * cfg.contrast + 128));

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
          const dist = Math.hypot(cx, cy);
          const maxRad = (1 - lum / 255) * (cell * 0.72);
          const dot = dist < maxRad || e > 85 ? 24 : 248;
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

  const featheredMask = buildFeatheredMask(maskSource, targetW, targetH, cfg.feather);
  sctx.globalCompositeOperation = "destination-in";
  sctx.drawImage(featheredMask, 0, 0, targetW, targetH);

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

/* ---------------- Sahne Çizimi & Kadraj Örtüsü ---------------- */
function drawCropOverlay() {
  if (!cropBox) return;
  const { x, y, w, h } = cropBox;

  ctx.save();
  // Kadraj dışını karart
  ctx.fillStyle = "rgba(8, 11, 16, 0.62)";
  ctx.fillRect(0, 0, workW, y);
  ctx.fillRect(0, y + h, workW, workH - (y + h));
  ctx.fillRect(0, y, x, h);
  ctx.fillRect(x + w, y, workW - (x + w), h);

  // Ana çerçeve
  ctx.strokeStyle = "#4c8dff";
  ctx.lineWidth = 2;
  ctx.strokeRect(x, y, w, h);

  // 1/3 kuralı (Rule of Thirds) ızgara çizgileri
  ctx.strokeStyle = "rgba(255, 255, 255, 0.32)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x + w / 3, y); ctx.lineTo(x + w / 3, y + h);
  ctx.moveTo(x + (2 * w) / 3, y); ctx.lineTo(x + (2 * w) / 3, y + h);
  ctx.moveTo(x, y + h / 3); ctx.lineTo(x + w, y + h / 3);
  ctx.moveTo(x, y + (2 * h) / 3); ctx.lineTo(x + w, y + (2 * h) / 3);
  ctx.stroke();

  // Köşe ve kenar tutamaçları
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

  // Kadraj kutusu aktifse çiz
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

  // Kırpma / Kadraj etkileşimi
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
        log("Çokgen seçim uygulandı.");
        return;
      }
    }
    polyPoints.push(pt);
    renderStage();
    return;
  }

  canvas.setPointerCapture(e.pointerId);
  isPointerDown = true;

  if (mode === "rectAdd" || mode === "rectSub") {
    rectStart = pt;
    renderStage();
    return;
  }

  if (mode === "lassoAdd" || mode === "lassoSub") {
    lassoPoints = [pt];
    renderStage();
    return;
  }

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
  if (mode === "crop" && cropBox) {
    applyCropToActiveItem();
    return;
  }
  if ((mode === "polyAdd" || mode === "polySub") && polyPoints.length >= 3) {
    const pts = [...polyPoints];
    polyPoints = [];
    commitPolygon(pts, mode === "polySub");
    log("Çokgen seçim tamamlandı.");
  }
});

canvas.addEventListener("pointermove", (e) => {
  if (!baseImg) return;
  cursorPt = getCanvasPoint(e);

  // Kadraj tutamaçları üzerinde uygun imleç göster
  if (!isPointerDown && !spacePressed) {
    const h = cropBox ? detectCropHandle(cursorPt) : null;
    const cursorMap = {
      move: "move",
      nw: "nwse-resize",
      se: "nwse-resize",
      ne: "nesw-resize",
      sw: "nesw-resize",
      n: "ns-resize",
      s: "ns-resize",
      w: "ew-resize",
      e: "ew-resize"
    };
    canvas.style.cursor = h ? cursorMap[h] : "crosshair";
  }

  if (!isPointerDown) {
    renderStage();
    return;
  }

  if (panStart) {
    panX = e.clientX - panStart.x;
    panY = e.clientY - panStart.y;
    applyCanvasTransform();
    return;
  }

  if (cropDrag) {
    updateCropDrag(cursorPt);
    return;
  }

  const mode = el("toolMode").value;
  if (mode === "rectAdd" || mode === "rectSub") {
    renderStage();
    return;
  }

  if (mode === "lassoAdd" || mode === "lassoSub") {
    lassoPoints.push(cursorPt);
    renderStage();
    return;
  }

  if (mode === "brush" || mode === "erase") {
    strokeBrush(cursorPt);
    lastBrushAnchor = cursorPt;
    renderStage();
  }
});

function endPointer() {
  if (!isPointerDown) return;
  isPointerDown = false;

  if (panStart) {
    panStart = null;
    return;
  }

  if (cropDrag) {
    cropDrag = null;
    syncCropUi();
    renderStage();
    return;
  }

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
  for (const [hex, segs] of colorRuns.entries()) {
    paths.push(`<path fill="${hex}" d="${segs.join("")}"/>`);
  }

  return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${styledCanvas.width}" height="${styledCanvas.height}" shape-rendering="crispEdges">\n${paths.join("\n")}\n</svg>`;
}

/* ---------------- Dışa Aktarım ---------------- */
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

async function exportCurrent(kind = "styled") {
  const item = queue[activeIndex];
  if (!item || !baseImg) return log("Önce bir görsel seçmelisin.");

  // Açık bekleyen kadraj kutusu varsa kullanıcıyı şaşırtmamak için önce uygula
  if (cropBox) {
    await applyCropToActiveItem();
  }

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

/* ---------------- Preset Yönetimi ---------------- */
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
  if (el("valWandTol") && el("wandTolerance")) el("valWandTol").textContent = el("wandTolerance").value;
  if (el("valMorphPx") && el("morphRadius")) el("valMorphPx").textContent = `${el("morphRadius").value}px`;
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
    if (isBatchAiRunning) {
      cancelBatchAi = true;
      return log("Önce çalışan toplu AI işlemi durduruluyor...");
    }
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
    if (el("toolMode").value === "crop" && !cropBox && baseImg) {
      initCropBox();
    } else {
      syncCropUi();
      renderStage();
    }
  };

  // Kırpma / Kadraj çubuğu butonları
  if (el("cropRatio")) {
    el("cropRatio").onchange = () => {
      if (!cropBox && baseImg) initCropBox();
      else reshapeCropBoxToRatio();
    };
  }
  if (el("btnStartCrop")) el("btnStartCrop").onclick = initCropBox;
  if (el("btnApplyCrop")) el("btnApplyCrop").onclick = applyCropToActiveItem;
  if (el("btnCancelCrop")) el("btnCancelCrop").onclick = cancelCropBox;
  if (el("btnResetOriginal")) el("btnResetOriginal").onclick = resetOriginalImage;

  if (el("btnAiSegment")) el("btnAiSegment").onclick = runAiAutoMask;
  if (el("btnBatchAi")) el("btnBatchAi").onclick = (e) => runBatchAiMask(Boolean(e.shiftKey));

  el("btnUndoMask").onclick = undoMask;
  el("btnRedoMask").onclick = redoMask;
  el("btnFillMask").onclick = fillMaskAll;
  el("btnClearMask").onclick = clearMaskAll;
  el("btnInvertMask").onclick = invertMask;
  if (el("btnFillHoles")) el("btnFillHoles").onclick = () => fillMaskHoles(4500);
  el("btnCleanNoise").onclick = () => cleanMaskIslands(180);
  if (el("btnShrinkMask")) el("btnShrinkMask").onclick = () => morphMask("shrink");
  if (el("btnExpandMask")) el("btnExpandMask").onclick = () => morphMask("expand");
  if (el("chkMaskOverlay")) el("chkMaskOverlay").onchange = renderStage;

  el("btnZoomIn").onclick = () => { zoomLevel = Math.min(5, zoomLevel + 0.25); applyCanvasTransform(); };
  el("btnZoomOut").onclick = () => { zoomLevel = Math.max(0.25, zoomLevel - 0.25); applyCanvasTransform(); };
  el("btnZoomFit").onclick = resetZoom;

  [
    "brushSize", "wandTolerance", "morphRadius", "maskFeather", "ghostOpacity", "splitRange",
    "styleMode", "edgeThreshold", "edgeThickness", "colorLevels", "contrastVal", "bgMode"
  ].forEach((id) => {
    const node = el(id);
    if (!node) return;
    node.addEventListener("input", () => {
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
    const name = prompt("Reçete adı:");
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
    if (isBatchAiRunning) return log("Toplu AI maskeleme bitmeden toplu dışa aktarım başlatılamaz.");
    log("Toplu kayıt başladı...");
    for (let i = 0; i < queue.length; i++) {
      if (queue[i].corsError) continue;
      await selectItem(i);
      await new Promise((r) => setTimeout(r, 90));
      await exportCurrent("styled");
    }
    log("Kuyruktaki tüm görseller kaydedildi.");
  };
}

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

/* ---------------- Klavye Kısayolları ---------------- */
window.addEventListener("keydown", (e) => {
  const tag = document.activeElement?.tagName;
  if (tag === "TEXTAREA" || tag === "INPUT") return;

  if (e.key === "Escape") {
    if (cropBox) {
      cancelCropBox();
      log("Kadraj kutusu kapatıldı.");
      return;
    }
    polyPoints = [];
    lassoPoints = [];
    rectStart = null;
    renderStage();
    log("Aktif seçim iptal edildi.");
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
    if (e.shiftKey) redoMask();
    else undoMask();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && key === "y") {
    e.preventDefault();
    redoMask();
    return;
  }

  if (key === "c") {
    initCropBox();
    return;
  }

  const map = {
    b: "brush",
    e: "erase",
    w: "wand",
    p: "polyAdd",
    o: "polySub",
    l: "lassoAdd",
    k: "lassoSub",
    r: "rectAdd",
    t: "rectSub"
  };

  if (map[key]) {
    el("toolMode").value = map[key];
    polyPoints = [];
    syncCropUi();
    renderStage();
  } else if (key === "m" && el("chkMaskOverlay")) {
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
    if (cropBox) {
      applyCropToActiveItem();
      return;
    }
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
