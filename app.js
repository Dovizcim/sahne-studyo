const DB_NAME = "sahne_studyo_db";
const STORE_NAME = "handles";

const el = (id) => document.getElementById(id);
const canvas = el("mainCanvas");
const ctx = canvas.getContext("2d");

let sourceDir = null;
let outputDir = null;
let queue = [];
let activeIndex = -1;

let baseImg = null;
let maskCanvas = document.createElement("canvas");
let maskCtx = maskCanvas.getContext("2d");
let isDrawing = false;
let lastPt = null;

function log(msg) {
  el("logBox").textContent = msg;
}

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE_NAME);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveHandle(key, handle) {
  const db = await openDB();
  const tx = db.transaction(STORE_NAME, "readwrite");
  tx.objectStore(STORE_NAME).put(handle, key);
}

async function loadHandle(key) {
  const db = await openDB();
  return new Promise((resolve) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).get(key);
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

function updateStatus() {
  const s = sourceDir ? sourceDir.name : "seçilmedi";
  const o = outputDir ? outputDir.name : "seçilmedi";
  el("statusText").textContent = `Kaynak: ${s} | Çıktı: ${o}`;
}

async function ensureOutputSubdirs() {
  if (!outputDir) return;
  await outputDir.getDirectoryHandle("masked", { create: true });
  await outputDir.getDirectoryHandle("styled", { create: true });
}

function renderQueue() {
  const ul = el("queueList");
  ul.innerHTML = "";
  queue.forEach((item, i) => {
    const li = document.createElement("li");
    li.className = i === activeIndex ? "active" : "";
    li.innerHTML = `<span>${item.name}</span><span>${item.status}</span>`;
    li.onclick = () => selectItem(i);
    ul.appendChild(li);
  });
}

async function selectItem(index) {
  activeIndex = index;
  const item = queue[index];
  if (!item) return;
  renderQueue();

  const img = new Image();
  img.onload = () => {
    baseImg = img;
    const maxDim = 1280;
    const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
    const w = Math.round(img.width * scale);
    const h = Math.round(img.height * scale);

    canvas.width = w;
    canvas.height = h;
    maskCanvas.width = w;
    maskCanvas.height = h;

    // Varsayılan maske: tüm alan seçili (kullanıcı fırça/silgi ile daraltır)
    maskCtx.clearRect(0, 0, w, h);
    maskCtx.fillStyle = "#fff";
    maskCtx.fillRect(0, 0, w, h);

    renderStage();
    log(`Yüklendi: ${item.name} (${w}x${h})`);
  };
  img.src = item.url;
}

function applyStyleToCanvas(targetCanvas, sourceCanvas, maskSrc) {
  const w = sourceCanvas.width;
  const h = sourceCanvas.height;
  targetCanvas.width = w;
  targetCanvas.height = h;
  const tctx = targetCanvas.getContext("2d");

  const temp = document.createElement("canvas");
  temp.width = w;
  temp.height = h;
  const sctx = temp.getContext("2d");
  sctx.drawImage(sourceCanvas, 0, 0, w, h);

  const mode = el("styleMode").value;
  const param = Number(el("styleParam").value);
  const edgeW = Number(el("edgeWidth").value);

  if (mode === "sketch") {
    const imgData = sctx.getImageData(0, 0, w, h);
    const d = imgData.data;
    for (let i = 0; i < d.length; i += 4) {
      const gray = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      const v = gray > param ? 250 : Math.max(0, gray * 0.45);
      d[i] = d[i + 1] = d[i + 2] = v;
    }
    sctx.putImageData(imgData, 0, 0);
  } else if (mode === "poster") {
    const levels = Math.max(2, Math.round(param / 30));
    const imgData = sctx.getImageData(0, 0, w, h);
    const d = imgData.data;
    const step = 255 / levels;
    for (let i = 0; i < d.length; i += 4) {
      d[i] = Math.round(Math.floor(d[i] / step) * step);
      d[i + 1] = Math.round(Math.floor(d[i + 1] / step) * step);
      d[i + 2] = Math.round(Math.floor(d[i + 2] / step) * step);
    }
    sctx.putImageData(imgData, 0, 0);
  }

  // Maske uygula
  const masked = document.createElement("canvas");
  masked.width = w;
  masked.height = h;
  const mctx = masked.getContext("2d");
  mctx.drawImage(temp, 0, 0);
  mctx.globalCompositeOperation = "destination-in";
  mctx.drawImage(maskSrc, 0, 0, w, h);

  // Hafif kontur hissi
  if (mode !== "clean" && edgeW > 1) {
    mctx.globalCompositeOperation = "source-over";
    mctx.strokeStyle = "rgba(20,24,32,0.45)";
    mctx.lineWidth = edgeW;
    mctx.strokeRect(1, 1, w - 2, h - 2);
  }

  tctx.clearRect(0, 0, w, h);
  tctx.drawImage(masked, 0, 0);
}

function renderStage() {
  if (!baseImg) return;
  const w = canvas.width;
  const h = canvas.height;

  const baseC = document.createElement("canvas");
  baseC.width = w;
  baseC.height = h;
  baseC.getContext("2d").drawImage(baseImg, 0, 0, w, h);

  const styledC = document.createElement("canvas");
  applyStyleToCanvas(styledC, baseC, maskCanvas);

  ctx.clearRect(0, 0, w, h);

  // Arka plan hayalet modu
  const ghost = Number(el("ghostOpacity").value) / 100;
  if (ghost > 0) {
    ctx.save();
    ctx.globalAlpha = ghost;
    ctx.drawImage(baseC, 0, 0);
    ctx.restore();
  }

  // Split önce/sonra
  const split = Math.round((Number(el("splitRange").value) / 100) * w);
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, split, h);
  ctx.clip();
  ctx.drawImage(styledC, 0, 0);
  ctx.restore();

  if (split < w) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(split, 0, w - split, h);
    ctx.clip();
    ctx.drawImage(baseC, 0, 0);
    ctx.restore();
  }
}

function getCanvasPoint(e) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: ((e.clientX - rect.left) / rect.width) * canvas.width,
    y: ((e.clientY - rect.top) / rect.height) * canvas.height
  };
}

function paintMask(pt) {
  const mode = el("toolMode").value;
  if (mode === "pan" || !baseImg) return;
  const size = Number(el("brushSize").value);
  maskCtx.save();
  maskCtx.lineCap = "round";
  maskCtx.lineJoin = "round";
  maskCtx.lineWidth = size;
  maskCtx.globalCompositeOperation = mode === "erase" ? "destination-out" : "source-over";
  maskCtx.strokeStyle = "#fff";
  maskCtx.beginPath();
  if (lastPt) maskCtx.moveTo(lastPt.x, lastPt.y);
  maskCtx.lineTo(pt.x, pt.y);
  maskCtx.stroke();
  maskCtx.restore();
  lastPt = pt;
  renderStage();
}

async function writeBlobToOutput(subFolder, fileName, blob) {
  if (!outputDir) {
    log("Önce Çıktı Klasörü (outputs) seçmelisin.");
    return false;
  }
  const ok = await verifyPermission(outputDir, true);
  if (!ok) {
    log("Çıktı klasörü yazma izni verilmedi.");
    return false;
  }
  await ensureOutputSubdirs();
  const sub = await outputDir.getDirectoryHandle(subFolder, { create: true });
  const fh = await sub.getFileHandle(fileName, { create: true });
  const writable = await fh.createWritable();
  await writable.write(blob);
  await writable.close();
  return true;
}

async function saveCurrent(type) {
  const item = queue[activeIndex];
  if (!item || !baseImg) return;
  const safeName = item.name.replace(/\.[^.]+$/, "");

  if (type === "masked") {
    const out = document.createElement("canvas");
    out.width = canvas.width;
    out.height = canvas.height;
    const octx = out.getContext("2d");
    octx.drawImage(baseImg, 0, 0, out.width, out.height);
    octx.globalCompositeOperation = "destination-in";
    octx.drawImage(maskCanvas, 0, 0);
    const blob = await new Promise((r) => out.toBlob(r, "image/png"));
    if (await writeBlobToOutput("masked", `${safeName}_mask.png`, blob)) {
      item.status = "Maskelendi";
      renderQueue();
      log(`Kaydedildi: outputs/masked/${safeName}_mask.png`);
    }
  } else {
    const baseC = document.createElement("canvas");
    baseC.width = canvas.width;
    baseC.height = canvas.height;
    baseC.getContext("2d").drawImage(baseImg, 0, 0, baseC.width, baseC.height);
    const out = document.createElement("canvas");
    applyStyleToCanvas(out, baseC, maskCanvas);
    const blob = await new Promise((r) => out.toBlob(r, "image/png"));
    if (await writeBlobToOutput("styled", `${safeName}_${el("styleMode").value}.png`, blob)) {
      item.status = "Bitti";
      renderQueue();
      log(`Kaydedildi: outputs/styled/${safeName}_${el("styleMode").value}.png`);
    }
  }
}

el("btnPickSource").onclick = async () => {
  sourceDir = await window.showDirectoryPicker({ mode: "read" });
  await saveHandle("sourceDir", sourceDir);
  updateStatus();
};

el("btnPickOutput").onclick = async () => {
  outputDir = await window.showDirectoryPicker({ mode: "readwrite" });
  await saveHandle("outputDir", outputDir);
  await ensureOutputSubdirs();
  updateStatus();
};

el("btnRegrant").onclick = async () => {
  sourceDir = await loadHandle("sourceDir");
  outputDir = await loadHandle("outputDir");
  if (sourceDir) await verifyPermission(sourceDir, false);
  if (outputDir) await verifyPermission(outputDir, true);
  updateStatus();
  log("İzinler kontrol edildi.");
};

el("btnScanSource").onclick = async () => {
  if (!sourceDir) return log("Önce kaynak klasörü seç.");
  if (!(await verifyPermission(sourceDir, false))) return log("Okuma izni yok.");
  queue = [];
  for await (const [name, handle] of sourceDir.entries()) {
    if (handle.kind === "file" && /\.(png|jpe?g|webp)$/i.test(name)) {
      const file = await handle.getFile();
      queue.push({ name, url: URL.createObjectURL(file), status: "Bekliyor" });
    }
  }
  renderQueue();
  if (queue.length) selectItem(0);
  log(`${queue.length} görsel kuyruğa alındı.`);
};

el("fileInput").onchange = (e) => {
  for (const file of e.target.files) {
    queue.push({ name: file.name, url: URL.createObjectURL(file), status: "Bekliyor" });
  }
  renderQueue();
  if (activeIndex === -1 && queue.length) selectItem(0);
};

el("btnFetchUrls").onclick = async () => {
  const lines = el("urlInput").value.split("\n").map((s) => s.trim()).filter(Boolean);
  for (const url of lines) {
    try {
      const res = await fetch(url);
      const blob = await res.blob();
      const name = url.split("/").pop()?.split("?")[0] || `img_${Date.now()}.png`;
      queue.push({ name, url: URL.createObjectURL(blob), status: "URL OK" });
      if (outputDir && (await verifyPermission(outputDir, true))) {
        const fh = await outputDir.getFileHandle(name, { create: true });
        const w = await fh.createWritable();
        await w.write(blob);
        await w.close();
      }
    } catch {
      queue.push({ name: url.slice(0, 32), url, status: "CORS Hata" });
    }
  }
  renderQueue();
  if (activeIndex === -1 && queue.length) selectItem(0);
};

window.addEventListener("paste", (e) => {
  const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith("image/"));
  if (!item) return;
  const file = item.getAsFile();
  queue.push({ name: `pano_${Date.now()}.png`, url: URL.createObjectURL(file), status: "Pano" });
  renderQueue();
  if (activeIndex === -1) selectItem(0);
});

canvas.onpointerdown = (e) => { isDrawing = true; lastPt = null; paintMask(getCanvasPoint(e)); };
canvas.onpointermove = (e) => { if (isDrawing) paintMask(getCanvasPoint(e)); };
window.onpointerup = () => { isDrawing = false; lastPt = null; };

["styleMode", "styleParam", "edgeWidth", "ghostOpacity", "splitRange"].forEach((id) => {
  el(id).oninput = renderStage;
});

el("btnSaveMasked").onclick = () => saveCurrent("masked");
el("btnSaveStyled").onclick = () => saveCurrent("styled");
el("btnBatchExport").onclick = async () => {
  for (let i = 0; i < queue.length; i++) {
    await selectItem(i);
    await new Promise((r) => setTimeout(r, 80));
    await saveCurrent("styled");
  }
};

window.addEventListener("keydown", (e) => {
  if (e.key.toLowerCase() === "b") el("toolMode").value = "brush";
  if (e.key.toLowerCase() === "e") el("toolMode").value = "erase";
});

(async () => {
  sourceDir = await loadHandle("sourceDir");
  outputDir = await loadHandle("outputDir");
  updateStatus();
})();