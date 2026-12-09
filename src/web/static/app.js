/* Dashboard Mesin Transcribe — client logic (SSE real-time + auth) */
"use strict";

const $ = (id) => document.getElementById(id);
function goToLogin() {
  const next = `${window.location.pathname}${window.location.search}`;
  window.location.assign(`api/auth/login?next=${encodeURIComponent(next)}`);
}
const apiFetch = async (resource, options = {}) => {
  const response = await fetch(resource, { ...options, credentials: "include" });
  if (response.status === 401 && resource !== "api/auth/me" && resource !== "api/auth/login") goToLogin();
  return response;
};
// Server baru memeriksa login setelah seluruh berkas diterima; cek sesi dulu
// supaya rekaman besar tidak terunggah percuma saat sesi sudah habis.
async function ensureSession() {
  if (!authEnabled) return true;
  const response = await apiFetch("api/auth/me");
  if (response.status !== 401) return true;
  goToLogin();
  return false;
}

const dropzone = $("dropzone");
const fileInput = $("file-input");
const btnRemoveFile = $("btn-remove-file");
const btnTranscribe = $("btn-transcribe");
const btnCancel = $("btn-cancel");
const btnResume = $("btn-resume");
let resumeJobId = null;
let queueStatusTimer = null;
const btnAINotulen = $("btn-ai-notulen");
const btnAICleanup = $("btn-ai-cleanup");
const btnDownloadTranscript = $("btn-download-transcript");
const btnDownloadCleaned = $("btn-download-cleaned");
const btnDownloadTxt = $("btn-download-txt");
const btnDownloadJson = $("btn-download-json");
const btnDownloadMinutes = $("btn-download-minutes");
const btnAIDocument = $("btn-ai-document");
const btnDownloadDocPdf = $("btn-download-doc-pdf");
const btnDownloadDocDocx = $("btn-download-doc-docx");
const docDialog = $("doc-dialog");
const docJenis = $("doc-jenis");
const docJudul = $("doc-judul");
const docFields = $("doc-fields");
const docFilePrefixes = { laporan_kegiatan: "LaporanKegiatan_", notulen_rapat: "NotulenRapat_" };
const btnDownloadPdf = $("btn-download-pdf");
const progressBar = $("progress-bar");
const progressLabel = $("progress-label");
const statusText = $("status-text");
const logEl = $("log");
const previewEl = $("preview");
const unclearBar = $("unclear-bar");
const unclearCount = $("unclear-count");
const btnUnclearNext = $("btn-unclear-next");
const btnEditAi = $("btn-edit-ai");
const editPanel = $("edit-panel");
const editArea = $("edit-area");
const editStatus = $("edit-status");
const UNCLEAR_PATTERN = /\[tidak jelas[^\]]*\]/gi;
let unclearIndex = -1;
let editKind = null;
let editOriginal = "";
const historyEl = $("history");
const supportedMediaExtensions = new Set([
  ".mp3", ".wav", ".m4a", ".flac", ".aac", ".ogg",
  ".wma", ".aiff", ".aif", ".amr", ".opus",
  ".webm", ".mp4", ".m4v", ".mov", ".mkv", ".avi",
]);

let authEnabled = false;
let selectedFile = null;
let uploadedPath = null;
let currentJobId = null;
let currentJobKind = null;
let eventSource = null;
let sseEventCount = 0;
let sseRetries = 0;
let jobStatusTimer = null;
let progressFloor = 0;
let uploadRequest = null;
let running = false;
let aiRunning = false;
let aiReady = false;
let actionControlsLocked = false;
// Batal ditekan saat permintaan mulai masih di jalan: job yang terlanjur dibuat server ikut dibatalkan.
let startCancelled = false;
const queueNote = $("queue-note");

function abandonedStart(job) {
  if (!startCancelled) return false;
  startCancelled = false;
  apiFetch(`api/jobs/${encodeURIComponent(job.id)}/cancel`, { method: "POST" }).catch(() => {});
  log(`Proses ${job.id} dihentikan karena dibatalkan sebelum dimulai.`);
  return true;
}

// Info antrean: transkripsi baru tetap boleh dimulai saat server penuh; ia masuk daftar tunggu.
async function refreshQueueStatus() {
  if (running) return;
  try {
    const response = await apiFetch("api/jobs/worker-status");
    if (!response.ok) return;
    const q = await response.json();
    const active = Number(q.running) || 0;
    const waiting = Number(q.waiting) || 0;
    const capacity = Number(q.capacity) || 1;
    if (active >= capacity) {
      queueNote.textContent = waiting > 0
        ? `Server sedang memproses ${active} transkripsi dan ${waiting} menunggu. Rekaman baru masuk antrean di urutan ${waiting + 1}.`
        : `Server sedang memproses ${active} transkripsi. Rekaman baru masuk antrean di urutan 1.`;
    } else {
      queueNote.textContent = active > 0
        ? `${active} dari ${capacity} slot transkripsi terpakai. Rekaman baru langsung diproses.`
        : "";
    }
    queueNote.classList.toggle("hidden", !queueNote.textContent);
  } catch (error) {
    // Info antrean hanya informasi; server tetap mengatur antrean sendiri.
  }
}

function startQueueStatusPolling() {
  if (queueStatusTimer) window.clearInterval(queueStatusTimer);
  refreshQueueStatus();
  queueStatusTimer = window.setInterval(refreshQueueStatus, 5000);
}

function stopQueueStatusPolling() {
  if (queueStatusTimer) {
    window.clearInterval(queueStatusTimer);
    queueStatusTimer = null;
  }
}

function setActionControlsLocked(locked) {
  actionControlsLocked = locked;
  renderStepper();
  historyEl.querySelectorAll(".history-open, .history-delete").forEach((button) => {
    button.disabled = locked;
    button.setAttribute("aria-disabled", locked ? "true" : "false");
  });
  if (locked) stopQueueStatusPolling();
  else startQueueStatusPolling();
  const controls = [
    btnTranscribe, btnAINotulen, btnAICleanup, btnAIDocument, btnEditAi,
    btnDownloadTranscript, btnDownloadTxt, btnDownloadJson, btnDownloadCleaned, btnDownloadMinutes,
    btnDownloadPdf, btnDownloadDocPdf, btnDownloadDocDocx,
  ];
  controls.forEach((control) => {
    if (!control) return;
    control.setAttribute("aria-disabled", locked ? "true" : "false");
    if (control.tagName === "BUTTON") {
      control.disabled = locked;
    } else {
      control.classList.toggle("action-locked", locked);
      control.style.pointerEvents = locked ? "none" : "";
      control.tabIndex = locked ? -1 : 0;
    }
  });
}

// Langkah: Audio → Pengaturan → Proses → Hasil, mengikuti keadaan halaman.
function renderStepper() {
  const startHint = $("start-hint");
  if (startHint) startHint.classList.toggle("hidden", running || !!selectedFile);
  const box = $("stepper");
  if (!box) return;
  const finished = !running && !!currentResultPath;
  const current = running ? 2 : finished ? 3 : selectedFile ? 1 : 0;
  const names = ["Audio", "Pengaturan", "Proses", "Hasil"];
  box.replaceChildren();
  names.forEach((name, index) => {
    const done = index < current || (finished && index === 3);
    const active = index === current && !finished;
    const li = document.createElement("li");
    li.className = done ? "is-done" : active ? "is-active" : "";
    if (active) li.setAttribute("aria-current", "step");
    const dot = document.createElement("span");
    dot.className = "dot";
    dot.textContent = done ? "✓" : String(index + 1);
    const label = document.createElement("span");
    label.className = "name";
    label.textContent = name;
    const bar = document.createElement("span");
    bar.className = "bar";
    bar.setAttribute("aria-hidden", "true");
    li.append(dot, label, bar);
    box.appendChild(li);
  });
}

function syncActionControls() {
  renderStepper();
  if (actionControlsLocked) return;
  btnTranscribe.disabled = running || !selectedFile || selectedFile.size > maxUploadBytes;
  btnAINotulen.disabled = running || !aiReady;
  btnAICleanup.disabled = running || !aiReady;
  btnAIDocument.disabled = running || !aiReady;
}
let maxUploadBytes = 2 * 1024 * 1024 * 1024;
let resultFiles = null;
let currentResultPath = null;
let currentResultFiles = [];
let currentDocJenis = null;
let docTypes = null;
let previewRequestId = 0;
let selectedHistoryName = null;

async function checkAuth() {
  const response = await apiFetch("api/auth/me");
  if (response.status === 401) {
    authEnabled = true;
    $("auth-status").textContent = "Belum masuk · akun Google UGM";
    $("btn-logout").classList.add("hidden");
    return false;
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.detail || "Status masuk tidak dapat dibaca");
  authEnabled = !!data.auth_enabled;
  const user = data.user || {};
  $("auth-status").textContent = authEnabled
    ? `Halo, ${user.name || user.email || "pengguna"}!`
    : "";   // tanpa login (mode lokal): tidak ada yang perlu ditampilkan
  $("btn-logout").classList.toggle("hidden", !authEnabled);
  $("login-panel").classList.add("hidden");
  $("dashboard-shell").classList.remove("hidden");
  return true;
}

// ── Environment check ────────────────────────────────────────────────
async function checkEnv() {
  try {
    const response = await apiFetch("api/env");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const env = await response.json();
    setRetentionNote(env.retention_days);
    const router = env.ai && env.ai.router;
    aiReady = !!env.ai_enabled && !!(router && router.ok);
    const statuses = [
      env.ffmpeg.ok ? "FFmpeg siap" : `FFmpeg: ${env.ffmpeg.error || "tidak tersedia"}`,
      env.model_cached ? "Model medium tersedia" : "Model medium belum tersedia",
      !env.ai_enabled ? "Catatan AI nonaktif" : aiReady ? "Catatan AI siap" : "layanan AI tidak terhubung",
    ];
    // Status lingkungan tidak ditampilkan di halaman; hanya masalahnya yang dicatat di log proses.
    if (!(env.ffmpeg.ok && env.model_cached && (!env.ai_enabled || aiReady))) {
      log(`Peringatan: ${statuses.join(" · ")}`, "err");
    }
    maxTextBytes = Number.isFinite(Number(env.max_text_bytes)) && Number(env.max_text_bytes) > 0
      ? Number(env.max_text_bytes) : maxTextBytes;
    $("text-limit").textContent = `${Math.round(maxTextBytes / 1048576)} MB`;
    maxUploadBytes = Number.isFinite(Number(env.max_upload_bytes)) && Number(env.max_upload_bytes) > 0
      ? Number(env.max_upload_bytes) : maxUploadBytes;
    const aiTitle = !env.ai_enabled
      ? "Fitur AI dimatikan di server ini"
      : aiReady ? "Layanan AI siap digunakan" : "Layanan AI belum tersedia";
    syncActionControls();
    btnAINotulen.title = aiTitle;
    btnAICleanup.title = aiTitle;
    btnAIDocument.title = aiTitle;
    if (env.settings) {
      if (env.settings.model && [...$("model").options].some(o => o.value === env.settings.model)) {
        $("model").value = env.settings.model;
      }
      if (env.settings.language && [...$("language").options].some(o => o.value === env.settings.language)) {
        $("language").value = env.settings.language;
      }
    }
  } catch (error) {
    aiReady = false;
    btnAINotulen.disabled = true;
    btnAICleanup.disabled = true;
    btnAIDocument.disabled = true;
    log("Server tidak merespons. Periksa server lalu muat ulang halaman.", "err");
  }
}

// ── Drop zone / file picker ──────────────────────────────────────────
function handleSelectedInputFile() {
  if (fileInput.files && fileInput.files.length) setFiles(fileInput.files);
}

function clearSelectedFile() {
  if (running) return;
  selectedFile = null;
  uploadedPath = null;
  batchFiles = [];
  renderBatchList();
  fileInput.value = "";
  renderStepper();
  $("file-info").classList.add("hidden");
  btnTranscribe.disabled = true;
  statusText.textContent = "Siap. Tambahkan rekaman untuk memulai.";
  log("Pilihan berkas dihapus.");
}

fileInput.addEventListener("change", handleSelectedInputFile);
btnRemoveFile.addEventListener("click", clearSelectedFile);
dropzone.addEventListener("dragover", (event) => {
  event.preventDefault();
  dropzone.classList.add("dragover");
});
dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
dropzone.addEventListener("drop", (event) => {
  event.preventDefault();
  dropzone.classList.remove("dragover");
  if (event.dataTransfer.files.length) setFiles(event.dataTransfer.files);
});

function formatBytes(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function setFile(file) {
  const ext = file.name.includes(".") ? `.${file.name.split(".").pop().toLowerCase()}` : "";
  selectedFile = null;
  uploadedPath = null;
  if (!supportedMediaExtensions.has(ext)) {
    $("file-info").classList.add("hidden");
    statusText.textContent = "Format audio tidak didukung.";
    log(`Berkas ditolak: format ${ext || "tanpa ekstensi"} tidak didukung.`, "err");
    btnTranscribe.disabled = true;
    return;
  }
  $("file-name").textContent = file.name;
  $("file-meta").textContent = `${formatBytes(file.size)} · ${file.type || "audio"}`;
  $("file-info").classList.remove("hidden");
  if (file.size > maxUploadBytes) {
    statusText.textContent = `Berkas terlalu besar. Maksimum ${formatBytes(maxUploadBytes)}.`;
    log(`Berkas ditolak sebelum pengunggahan: ukuran ${formatBytes(file.size)} melebihi batas ${formatBytes(maxUploadBytes)}.`, "err");
    btnTranscribe.disabled = true;
    return;
  }
  selectedFile = file;
  renderStepper();
  btnTranscribe.disabled = running;
  log(`Berkas dipilih: ${file.name}`);
}

const UPLOAD_TIMEOUT_MS = 10 * 60 * 1000;
// Nama dan istilah dari pengguna: rujukan ejaan untuk Rapi AI dan notulensi hasil rekaman ini.
function istilahValue() {
  const field = $("istilah");
  return field ? field.value.trim().slice(0, 2000) : "";
}

function uploadFile(file, onProgress = null) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    uploadRequest = xhr;
    xhr.open("POST", "api/upload");
    xhr.withCredentials = true;
    xhr.responseType = "json";
    xhr.upload.addEventListener("progress", (event) => {
      if (!event.lengthComputable) return;
      const ratio = event.loaded / event.total;
      if (onProgress) onProgress(ratio);
      else setProgress(Math.round(ratio * 20), `Mengunggah berkas... ${Math.round(ratio * 100)}%`);
    });
    xhr.addEventListener("load", () => {
      uploadRequest = null;
      if (xhr.status === 401) goToLogin();
      if (xhr.status >= 200 && xhr.status < 300) resolve(xhr.response);
      else reject(new Error((xhr.response && xhr.response.detail) || "Pengunggahan gagal"));
    });
    xhr.addEventListener("error", () => {
      uploadRequest = null;
      reject(new Error("Pengunggahan gagal karena koneksi terputus"));
    });
    xhr.addEventListener("abort", () => {
      uploadRequest = null;
      reject(new DOMException("Pengunggahan dibatalkan", "AbortError"));
    });
    // Tanpa batas waktu, upload yang macet membuat tombol terkunci selamanya.
    xhr.timeout = UPLOAD_TIMEOUT_MS;
    xhr.addEventListener("timeout", () => {
      uploadRequest = null;
      reject(new Error("Pengunggahan terlalu lama dan dihentikan. Periksa koneksi lalu coba lagi."));
    });
    const form = new FormData();
    form.append("file", file);
    xhr.send(form);
  });
}


// ── Antrean beberapa rekaman ─────────────────────────────────────────
// Berkas diunggah satu per satu dari browser. Paling banyak `batchParallel` transkripsi
// (batas per pengguna di server) aktif bersamaan; sisanya menunggu di browser.
const MAX_BATCH_FILES = 10;
const BATCH_POLL_MS = 3000;
const BATCH_RETRY_MS = 15000;
const BATCH_LABEL = {
  menunggu: "Menunggu", mengunggah: "Mengunggah", antre: "Antre di server",
  diproses: "Diproses", selesai: "Selesai", gagal: "Gagal", dibatalkan: "Dibatalkan",
};
const BATCH_FINAL = new Set(["selesai", "gagal", "dibatalkan"]);
let batchFiles = [];          // [{file, state, percent, path, jobId, folder, error, message}]
let batchRunning = false;
let batchStopped = false;
let batchUploading = false;
let batchTimer = null;
let batchTickBusy = false;
let batchRetryAt = 0;
let batchParallel = 2;
let batchSettings = null;

function fileRejectReason(file) {
  const ext = file.name.includes(".") ? `.${file.name.split(".").pop().toLowerCase()}` : "";
  if (!supportedMediaExtensions.has(ext)) return `format ${ext || "tanpa ekstensi"} tidak didukung`;
  if (file.size > maxUploadBytes) return `ukuran ${formatBytes(file.size)} melebihi batas ${formatBytes(maxUploadBytes)}`;
  return "";
}

function setFiles(fileList) {
  if (batchRunning) {
    log("Antrean rekaman masih berjalan. Pilih berkas baru setelah selesai.", "err");
    return;
  }
  const files = [...fileList];
  if (files.length === 1) {
    batchFiles = [];
    renderBatchList();
    setFile(files[0]);
    return;
  }
  const valid = [];
  files.forEach((file) => {
    const reason = fileRejectReason(file);
    if (reason) log(`Berkas ${file.name} dilewati: ${reason}.`, "err");
    else valid.push(file);
  });
  if (valid.length > MAX_BATCH_FILES) {
    log(`Paling banyak ${MAX_BATCH_FILES} rekaman sekali proses; ${valid.length - MAX_BATCH_FILES} berkas terakhir tidak diambil.`, "err");
    valid.length = MAX_BATCH_FILES;
  }
  batchFiles = [];
  renderBatchList();
  if (valid.length <= 1) {
    if (valid.length === 1) setFile(valid[0]);
    else clearSelectedFile();
    return;
  }
  batchFiles = valid.map((file) => ({ file, state: "menunggu", percent: 0 }));
  showBatchSelection();
  log(`${valid.length} rekaman dipilih. Rekaman akan diunggah dan diproses berurutan.`);
}

function showBatchSelection() {
  selectedFile = batchFiles.length ? batchFiles[0].file : null;
  uploadedPath = null;
  const total = batchFiles.reduce((sum, item) => sum + item.file.size, 0);
  $("file-name").textContent = `${batchFiles.length} rekaman`;
  $("file-meta").textContent = `dipilih · total ${formatBytes(total)}`;
  $("file-info").classList.remove("hidden");
  renderBatchList();
  renderStepper();
  btnTranscribe.disabled = running;
  statusText.textContent = `${batchFiles.length} rekaman siap diproses.`;
}

function renderBatchList() {
  const list = $("batch-list");
  list.replaceChildren();
  list.classList.toggle("hidden", batchFiles.length < 2);
  batchFiles.forEach((item, index) => {
    const li = document.createElement("li");
    li.className = `batch-item is-${item.state}`;
    const name = document.createElement("span");
    name.className = "bname";
    name.textContent = item.file.name;
    name.title = item.file.name;
    const state = document.createElement("span");
    state.className = "bstate";
    const withPercent = ["mengunggah", "diproses"].includes(item.state);
    state.textContent = withPercent ? `${BATCH_LABEL[item.state]} ${item.percent || 0}%` : BATCH_LABEL[item.state];
    state.title = item.error || item.message || "";
    li.append(name, state);
    if (!batchRunning && item.state === "menunggu") {
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "bdel";
      remove.textContent = "×";
      remove.setAttribute("aria-label", `Hapus ${item.file.name} dari daftar`);
      remove.addEventListener("click", () => {
        batchFiles.splice(index, 1);
        if (batchFiles.length === 1) {
          const sisa = batchFiles[0].file;
          batchFiles = [];
          renderBatchList();
          setFile(sisa);
        } else {
          showBatchSelection();
        }
      });
      li.append(remove);
    }
    list.appendChild(li);
  });
}

function updateBatchProgress() {
  const total = batchFiles.length;
  if (!total) return;
  const sum = batchFiles.reduce((acc, item) => acc + (BATCH_FINAL.has(item.state) ? 100 : item.percent || 0), 0);
  const done = batchFiles.filter((item) => BATCH_FINAL.has(item.state)).length;
  setProgress(Math.round(sum / total), `${done} dari ${total} rekaman selesai diproses`);
}

async function startBatch() {
  if (running || batchFiles.length < 2) return;
  if (!(await closeEditForJob())) return;
  if (!(await ensureSession())) return;
  try {
    const response = await apiFetch("api/jobs/worker-status");
    if (response.ok) batchParallel = Math.max(1, Number((await response.json()).per_user) || 2);
  } catch (error) {
    batchParallel = 2;
  }
  batchSettings = { model: $("model").value, language: $("language").value, istilah: istilahValue() };
  batchFiles.forEach((item) => Object.assign(item, { state: "menunggu", percent: 0, path: null, jobId: null, folder: null, error: "" }));
  batchRunning = true;
  batchStopped = false;
  batchRetryAt = 0;
  setActionControlsLocked(true);
  running = true;
  startCancelled = false;
  currentJobId = null;
  currentJobKind = "transcribe";
  hideResume();
  btnCancel.disabled = false;
  resetResult();
  setProgress(0, `Memproses ${batchFiles.length} rekaman...`);
  const lipatan = logEl.closest("details");
  if (lipatan) lipatan.open = true;
  log(`Antrean ${batchFiles.length} rekaman dimulai (model=${batchSettings.model}, bahasa=${batchSettings.language}). `
    + `Paling banyak ${batchParallel} diproses bersamaan.`);
  renderBatchList();
  batchTimer = window.setInterval(batchTick, BATCH_POLL_MS);
  batchTick();
}

async function batchTick() {
  if (!batchRunning || batchTickBusy) return;
  batchTickBusy = true;
  try {
    await pollBatchJobs();
    if (!batchStopped) startNextBatchItem();
    updateBatchProgress();
    renderBatchList();
    const unfinished = batchFiles.some((item) => !BATCH_FINAL.has(item.state));
    if (!unfinished && !batchUploading) finishBatch();
  } finally {
    batchTickBusy = false;
  }
}

async function pollBatchJobs() {
  const active = batchFiles.filter((item) => item.jobId && ["antre", "diproses"].includes(item.state));
  await Promise.all(active.map(async (item) => {
    try {
      const response = await apiFetch(`api/jobs/${encodeURIComponent(item.jobId)}`);
      if (response.status === 404) {
        setBatchState(item, "gagal", "Proses tidak ditemukan lagi di server");
        return;
      }
      if (!response.ok) return;
      applyBatchJob(item, await response.json());
    } catch (error) {
      // Gangguan sesaat: dicek lagi pada putaran berikutnya.
    }
  }));
}

function applyBatchJob(item, job) {
  if (job.status === "pending" || job.status === "running") {
    item.percent = 20 + Math.round((Number(job.progress) || 0) * 0.8);
    item.message = job.message || "";
    setBatchState(item, job.status === "running" ? "diproses" : "antre");
  } else if (job.status === "done") {
    item.percent = 100;
    item.folder = job.output_dir ? String(job.output_dir).split(/[\\/]/).pop() : null;
    setBatchState(item, "selesai");
  } else if (job.status === "cancelled") {
    setBatchState(item, "dibatalkan");
  } else {
    setBatchState(item, "gagal", job.error || job.message || "Proses gagal");
  }
}

function setBatchState(item, state, error = "") {
  if (item.state === state) return;
  item.state = state;
  if (error) item.error = error;
  const name = item.file.name;
  if (state === "selesai") log(`Selesai: ${name}${item.folder ? ` → ${item.folder}` : ""}`);
  else if (state === "gagal") log(`Gagal: ${name}. ${item.error || ""}`.trim(), "err");
  else if (state === "dibatalkan") log(`Dibatalkan: ${name}`);
  else if (state === "diproses") log(`Diproses: ${name}`);
  if (BATCH_FINAL.has(state)) refreshHistory();
}

function startNextBatchItem() {
  if (batchUploading || Date.now() < batchRetryAt) return;
  const active = batchFiles.filter((item) => ["antre", "diproses"].includes(item.state)).length;
  if (active >= batchParallel) return;
  const item = batchFiles.find((entry) => entry.state === "menunggu");
  if (!item) return;
  batchUploading = true;
  submitBatchItem(item).finally(() => {
    batchUploading = false;
    batchTick();
  });
}

async function submitBatchItem(item) {
  try {
    if (!item.path) {
      item.state = "mengunggah";
      item.percent = 0;
      renderBatchList();
      const up = await uploadFile(item.file, (ratio) => {
        item.percent = Math.round(ratio * 20);
        updateBatchProgress();
        renderBatchList();
      });
      item.path = up.path;
      item.percent = 20;
      log(`Pengunggahan selesai: ${up.filename} (${formatBytes(up.size)})`);
    }
    if (batchStopped) {
      setBatchState(item, "dibatalkan");
      return;
    }
    const response = await apiFetch("api/transcribe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ audio_path: item.path, ...batchSettings }),
    });
    if (response.status === 429) {
      // Batas per pengguna atau antrean server penuh (mis. ada proses dari tab lain):
      // tunggu lalu coba lagi tanpa mengunggah ulang.
      const error = await response.json().catch(() => ({}));
      item.state = "menunggu";
      batchRetryAt = Date.now() + BATCH_RETRY_MS;
      log(`${item.file.name}: ${error.detail || "server sedang penuh."} Dicoba lagi otomatis.`);
      return;
    }
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.detail || "Gagal memulai transkripsi");
    }
    const job = await response.json();
    item.jobId = job.id;
    if (batchStopped) {
      apiFetch(`api/jobs/${encodeURIComponent(job.id)}/cancel`, { method: "POST" }).catch(() => {});
      setBatchState(item, "dibatalkan");
      return;
    }
    item.message = job.queue_position > 0 ? `Menunggu antrean · urutan ${job.queue_position}` : "";
    log(`Transkripsi dimulai: ${item.file.name} (${job.id})`);
    setBatchState(item, job.queue_position > 0 ? "antre" : "diproses");
  } catch (error) {
    if (error.name === "AbortError") setBatchState(item, "dibatalkan");
    else setBatchState(item, "gagal", error.message);
  }
}

function cancelBatch() {
  batchStopped = true;
  btnCancel.disabled = true;
  statusText.textContent = "Membatalkan antrean...";
  if (uploadRequest) uploadRequest.abort();
  batchFiles.forEach((item) => {
    if (item.state === "menunggu") setBatchState(item, "dibatalkan");
    else if (item.jobId && ["antre", "diproses"].includes(item.state)) {
      apiFetch(`api/jobs/${encodeURIComponent(item.jobId)}/cancel`, { method: "POST" }).catch(() => {});
    }
  });
  batchTick();
}

function finishBatch() {
  if (batchTimer) window.clearInterval(batchTimer);
  batchTimer = null;
  batchRunning = false;
  const count = (state) => batchFiles.filter((item) => item.state === state).length;
  const ok = count("selesai");
  const summary = [`${ok} berhasil`, count("gagal") && `${count("gagal")} gagal`,
    count("dibatalkan") && `${count("dibatalkan")} dibatalkan`].filter(Boolean).join(", ");
  // Daftar tetap tampil sebagai laporan; pilihan dikosongkan agar tidak terkirim ulang.
  selectedFile = null;
  fileInput.value = "";
  $("file-name").textContent = `${batchFiles.length} rekaman`;
  $("file-meta").textContent = summary;
  endJob();
  setProgress(ok ? 100 : 0, "");
  const judul = batchStopped ? "Antrean dihentikan" : "Antrean selesai";
  statusText.textContent = `${judul}: ${summary}.`;
  log(`${judul}: ${summary}.`);
  renderBatchList();
  const first = batchFiles.find((item) => item.state === "selesai" && item.folder);
  if (first) loadResult(first.folder, null, "txt");
}

// ── Upload + transcribe ──────────────────────────────────────────────
btnTranscribe.addEventListener("click", async () => {
  if (batchFiles.length >= 2) {
    await startBatch();
    return;
  }
  if (!selectedFile || running || selectedFile.size > maxUploadBytes) return;
  if (!(await closeEditForJob())) return;
  setActionControlsLocked(true);
  running = true;
  startCancelled = false;
  currentJobId = null;
  currentJobKind = null;
  hideResume();
  btnCancel.disabled = false;
  resetResult();
  setProgress(0, "");
  statusText.textContent = "Mengunggah berkas...";
  log("Mengunggah berkas ke server...");
  try {
    if (!(await ensureSession())) return;
    const up = await uploadFile(selectedFile);
    if (startCancelled) return;          // Batal ditekan tepat setelah unggahan selesai
    uploadedPath = up.path;
    setProgress(20, "Pengunggahan selesai. Menyiapkan transkripsi...");
    log(`Pengunggahan selesai: ${up.filename} (${formatBytes(up.size)})`);
    const body = { audio_path: uploadedPath, model: $("model").value, language: $("language").value, istilah: istilahValue() };
    const response = await apiFetch("api/transcribe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.detail || "Gagal memulai transkripsi");
    }
    const job = await response.json();
    if (abandonedStart(job)) return;
    currentJobId = job.id;
    currentJobKind = job.kind || "transcribe";
    log(`Transkripsi dimulai: ${job.id} (model=${body.model}, bahasa=${body.language})`);
    statusText.textContent = job.queue_position > 0
      ? `Menunggu antrean · urutan ${job.queue_position}`
      : "Transkripsi sedang diproses...";
    if (job.queue_position > 0) log(`Server sedang penuh. Rekaman Anda di urutan ${job.queue_position} dan akan diproses otomatis.`);
    connectSSE(job.id);
    startJobStatusPolling(job.id);
  } catch (error) {
    if (error.name === "AbortError") {
      statusText.textContent = "Pengunggahan dibatalkan.";
      endJob();
      return;
    }
    if (startCancelled) return;          // sudah dibatalkan pengguna; galat susulan tidak perlu ditampilkan
    // Upload gagal (timeout, koneksi putus, atau ditolak server): buka kunci tombol agar bisa dicoba lagi.
    setError(error.message);
    if (!currentJobId) endJob();
  }
});

// ── Lanjutkan transkripsi yang gagal ─────────────────────────────────
function showResume(jobId) {
  resumeJobId = jobId;
  btnResume.classList.remove("hidden");
  log("Bagian yang sudah selesai tersimpan. Klik \"Lanjutkan dari titik terakhir\" untuk meneruskan.");
}
function hideResume() {
  resumeJobId = null;
  btnResume.classList.add("hidden");
}
btnResume.addEventListener("click", async () => {
  if (!resumeJobId || running) return;
  const failedJobId = resumeJobId;
  btnResume.disabled = true;
  try {
    const response = await apiFetch(`api/jobs/${failedJobId}/resume`, { method: "POST" });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      if (response.status === 410) hideResume();
      throw new Error(error.detail || "Gagal melanjutkan transkripsi");
    }
    const job = await response.json();
    hideResume();
    setActionControlsLocked(true);
    running = true;
    currentJobId = job.id;
    currentJobKind = job.kind || "transcribe";
    btnCancel.disabled = false;
    setProgress(20, "Melanjutkan transkripsi...");
    log(`Transkripsi dilanjutkan: ${job.id}`);
    statusText.textContent = job.queue_position > 0
      ? `Menunggu antrean · urutan ${job.queue_position}`
      : "Transkripsi sedang diproses...";
    if (job.queue_position > 0) log(`Server sedang penuh. Rekaman Anda di urutan ${job.queue_position} dan akan diproses otomatis.`);
    connectSSE(job.id);
    startJobStatusPolling(job.id);
  } catch (error) {
    setError(error.message);
  } finally {
    btnResume.disabled = false;
  }
});

// ── Durable job status fallback ──────────────────────────────────────
function stopJobStatusPolling() {
  if (jobStatusTimer) {
    window.clearInterval(jobStatusTimer);
    jobStatusTimer = null;
  }
}

function applyJobStatus(job) {
  if (!job || job.id !== currentJobId) return;
  // Job yang masih di memori server tidak membawa progress/message (SSE sudah mengirimnya);
  // jangan timpa pesan seperti "Menunggu antrean · urutan 2" dengan teks bawaan.
  if (job.progress === undefined && !job.message) return;
  advanceProgress(displayPercent(Number(job.progress) || 0), job.message || "");
}


async function pollJobStatus(jobId) {
  if (!running || jobId !== currentJobId) return;
  try {
    const response = await apiFetch(`api/jobs/${encodeURIComponent(jobId)}`);
    if (!response.ok) return;
    const job = await response.json();
    applyJobStatus(job);
    if (!["pending", "running"].includes(job.status)) stopJobStatusPolling();
  } catch (error) {
    // SSE remains the primary channel; a transient polling failure is harmless.
  }
}

function startJobStatusPolling(jobId) {
  stopJobStatusPolling();
  pollJobStatus(jobId);
  jobStatusTimer = window.setInterval(() => pollJobStatus(jobId), 5000);
}

// ── SSE stream ───────────────────────────────────────────────────────
function connectSSE(jobId, resume = false) {
  if (eventSource) eventSource.close();
  // Sambungan ulang melanjutkan dari event terakhir yang diterima; job baru mulai dari awal.
  if (!resume) {
    sseEventCount = 0;
    // Log proses terbuka sendiri saat proses dimulai, supaya langkah AI yang lama terlihat berjalan.
    const lipatan = logEl.closest("details");
    if (lipatan) lipatan.open = true;
  }
  eventSource = new EventSource(`api/jobs/${jobId}/stream?after=${sseEventCount}`);
  if (!resume) sseRetries = 0;
  const on = (type, handler) => eventSource.addEventListener(type, (event) => {
    if (event.lastEventId) sseEventCount = Number(event.lastEventId) || sseEventCount;
    sseRetries = 0;
    handler(event);
  });
  on("log", (event) => log(JSON.parse(event.data).message));
  on("progress", (event) => {
    const data = JSON.parse(event.data);
    advanceProgress(displayPercent(data.percent), data.message);
  });
  on("segment", (event) => {
    const data = JSON.parse(event.data);
    logSegment(data.start, data.text);
  });
  on("finished", async (event) => {
    const data = JSON.parse(event.data);
    if (currentJobKind === "ai_cleanup") {
      setProgress(100, "Transkrip rapi AI selesai.");
      if (data.metadata && data.metadata.docx_path) resultFileLink(data.metadata.docx_path, btnDownloadCleaned);
      await loadResult(data.output_dir, data.metadata, "cleaned");
      return;
    }
    if (currentJobKind === "ai_notulen") {
      setProgress(100, "Notulensi rapat AI selesai.");
      if (data.metadata && data.metadata.docx_path) resultFileLink(data.metadata.docx_path, btnDownloadMinutes);
      if (data.metadata && data.metadata.pdf_path) setPdfLink(data.metadata.pdf_path);
      await loadResult(data.output_dir, data.metadata, "ai");
      return;
    }
    if (currentJobKind === "ai_document") {
      setProgress(100, "Dokumen resmi selesai.");
      const meta = data.metadata || {};
      currentDocJenis = meta.jenis || currentDocJenis;
      // Tautan dokumen resmi diisi sendiri; tombol DOCX/PDF umum tetap milik notulensi.
      await loadResult(data.output_dir, null, "doc");
      if (meta.pdf_path) resultFileLink(meta.pdf_path, btnDownloadDocPdf);
      if (meta.docx_path) resultFileLink(meta.docx_path, btnDownloadDocDocx);
      return;
    }
    await loadResult(data.output_dir, data.metadata, "txt");
    setProgress(100, "Selesai.");
  });
  on("error", (event) => {
    if (!event.data) return;
    try {
      const data = JSON.parse(event.data);
      const failedJobId = currentJobId;
      setError(data.error || "Proses gagal.");
      if (data.resumable && failedJobId) showResume(failedJobId);
    } catch (error) {
      setError("Proses gagal.");
    }
  });
  on("cancelled", () => {
    statusText.textContent = "Dibatalkan.";
    const cancelledLabels = { ai_notulen: "Pembuatan catatan AI", ai_document: "Penyusunan dokumen resmi", ai_cleanup: "Perapian transkrip" };
    log(`${cancelledLabels[currentJobKind] || "Transkripsi"} dibatalkan.`);
    setProgress(0, "Dibatalkan.");
    endJob();
  });
  on("job_end", () => endJob());
  eventSource.onerror = () => {
    if (!running || jobId !== currentJobId) {
      if (eventSource) eventSource.close();
      return;
    }
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    statusText.textContent = "Koneksi progress tersambung ulang...";
    // EventSource tidak bisa membaca status 401; cek lewat apiFetch, yang mengalihkan ke halaman masuk.
    sseRetries += 1;
    const delay = Math.min(2000 * sseRetries, 30000);
    window.setTimeout(async () => {
      if (!running || jobId !== currentJobId) return;
      try {
        const response = await apiFetch(`api/jobs/${encodeURIComponent(jobId)}`);
        if (response.status === 401) return;
        if (response.status === 404) {
          setError("Proses ini tidak ditemukan lagi di server. Lihat hasilnya di riwayat.");
          return;
        }
      } catch (error) {
        // Server belum terjangkau: coba sambung lagi setelah jeda berikutnya.
      }
      if (running && jobId === currentJobId) connectSSE(jobId, true);
    }, delay);
  };
}

function endJob() {
  stopJobStatusPolling();
  if (eventSource) { eventSource.close(); eventSource = null; }
  running = false;
  aiRunning = false;
  currentJobKind = null;
  // Job berikutnya mulai dari nol; angka di layar dibiarkan sampai job itu melapor.
  progressFloor = 0;
  setActionControlsLocked(false);
  syncActionControls();
  syncTextButton();
  btnCancel.disabled = true;
  refreshHistory();
}

// ── Cancel ───────────────────────────────────────────────────────────
btnCancel.addEventListener("click", async () => {
  if (batchRunning) {
    const yakin = await confirmDialog({
      title: "Batalkan antrean ini?",
      message: "Rekaman yang sedang diproses dihentikan dan yang belum diunggah tidak akan diproses. Rekaman yang sudah selesai tetap ada di riwayat.",
      confirmLabel: "Ya, batalkan semua",
      cancelLabel: "Lanjutkan proses",
      tone: "peringatan",
    });
    if (yakin && batchRunning) cancelBatch();
    return;
  }
  if (uploadRequest) {
    statusText.textContent = "Membatalkan pengunggahan...";
    uploadRequest.abort();
    return;
  }
  if (running && !currentJobId) {
    // Belum ada job di server (misal sedang menyiapkan transkripsi): batalkan dari sisi browser.
    // Bila server ternyata sempat membuat job, abandonedStart() membatalkannya begitu balasan tiba.
    startCancelled = true;
    running = false;
    statusText.textContent = "Proses dibatalkan.";
    setError("Proses dibatalkan sebelum transkripsi dimulai.");
    endJob();
    return;
  }
  if (!currentJobId) return;
  const yakinBatal = await confirmDialog({
    title: "Batalkan proses ini?",
    message: ["ai_cleanup", "ai_notulen", "ai_document"].includes(currentJobKind)
      ? "Penyusunan oleh AI akan dihentikan dan hasilnya tidak dibuat. Anda bisa memulainya lagi nanti."
      : "Proses akan dihentikan. Anda bisa memulainya lagi nanti, tetapi bagian yang belum selesai harus diulang.",
    confirmLabel: "Ya, batalkan",
    cancelLabel: "Lanjutkan proses",
    tone: "peringatan",
  });
  if (!yakinBatal) return;
  if (!running || !currentJobId) return;       // proses sudah selesai selagi dialog terbuka
  statusText.textContent = "Membatalkan proses...";
  btnCancel.disabled = true;
  try {
    const response = await apiFetch(`api/jobs/${currentJobId}/cancel`, { method: "POST" });
  } catch (error) {
    if (startCancelled) startCancelled = false;   // dibatalkan pengguna; galat susulan tidak ditampilkan
    else setError(error.message);
  }
});

// ── Results ───────────────────────────────────────────────────────────
function resetResult() {
  previewRequestId += 1;
  if (!editPanel.classList.contains("hidden")) tutupEdit();
  setCopyable("", "txt");
  renderStepper();
  previewEl.textContent = "Belum ada hasil transkripsi.";
  $("result-actions").hidden = true;
  btnDownloadTranscript.classList.add("hidden");
  btnDownloadCleaned.classList.add("hidden");
  btnDownloadTxt.classList.add("hidden");
  btnDownloadJson.classList.add("hidden");
  btnDownloadMinutes.classList.add("hidden");
  btnDownloadPdf.classList.add("hidden");
  [btnDownloadDocPdf, btnDownloadDocDocx].forEach((button) => button.classList.add("hidden"));
  document.querySelectorAll(".tab").forEach((tab) => {
    const active = tab.dataset.tab === "txt";
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-selected", active ? "true" : "false");
    tab.setAttribute("tabindex", active ? "0" : "-1");
  });
  previewEl.removeAttribute("aria-labelledby");
  $("result-actions").dataset.activeTab = "txt";
}
function resultFileLink(path, button) {
  const folderName = resultFiles || path.split(/[\\/]/).slice(-2, -1)[0];
  const fileName = path.split(/[\\/]/).pop();
  button.href = `api/history/${encodeURIComponent(folderName)}/file/${encodeURIComponent(fileName)}?download=1`;
  button.classList.remove("hidden");
}
function setTranscriptLink(folderName) {
  const stem = folderName.replace(/[^\w.\- ]/g, "").trim().slice(0, 50) || "transkrip";
  resultFileLink(`${folderName}/Transkrip_${stem}.docx`, btnDownloadTranscript);
}
function setPdfLink(path) { resultFileLink(path, btnDownloadPdf); }
function officialDocJenis(names) {
  const available = Object.keys(docFilePrefixes).filter((jenis) => names.includes(`dokumen_${jenis}.md`));
  if (available.includes(currentDocJenis)) return currentDocJenis;
  return available[0] || null;
}
function syncOfficialDocLinks(names, folderName) {
  const jenis = officialDocJenis(names);
  // Berkas lama diberi akhiran nomor urut, jadi berkas terbaru adalah nama terpendek.
  const latest = (extension) => names
    .filter((file) => jenis && file.startsWith(docFilePrefixes[jenis]) && file.toLowerCase().endsWith(extension))
    .sort((a, b) => a.length - b.length)[0];
  [[latest(".pdf"), btnDownloadDocPdf], [latest(".docx"), btnDownloadDocDocx]].forEach(([file, button]) => {
    if (file) resultFileLink(`${folderName}/${file}`, button);
    else button.classList.add("hidden");
  });
}
function syncDownloadLinks(files, folderName) {
  const names = files || [];
  syncOfficialDocLinks(names, folderName);
  // Setiap tombol unduh terikat pada satu berkas menurut awalan namanya.
  const link = (file, button) => {
    if (file) resultFileLink(`${folderName}/${file}`, button);
    else button.classList.add("hidden");
  };
  const find = (prefix, extension) => names.find((file) => file.startsWith(prefix) && file.toLowerCase().endsWith(extension));
  link(names.includes("transkrip.txt") ? "transkrip.txt" : null, btnDownloadTxt);
  link(names.includes("transkrip.json") ? "transkrip.json" : null, btnDownloadJson);
  link(find("TranskripRapiAI_", ".docx"), btnDownloadCleaned);
  link(find("NotulenAI_", ".docx"), btnDownloadMinutes);
  link(find("NotulenAI_", ".pdf"), btnDownloadPdf);
}

async function loadResult(outputDir, metadata, initialTab = "txt") {
  if (!outputDir) return;
  const folderName = outputDir.split(/[\\/]/).pop();
  resultFiles = folderName;
  selectedHistoryName = folderName;
  currentResultPath = folderName;
  renderStepper();
  scrollToResults();
  $("result-actions").hidden = false;
  setTranscriptLink(folderName);
  $("result-path").textContent = `Hasil: ${folderName}`;
  log(`Selesai. Hasil: ${folderName}`);
  if (metadata) {
    log(`   Segmen: ${metadata.segment_count || "-"} · durasi proses: ${metadata.duration_s || "-"} detik · durasi audio: ${metadata.audio_duration_s || "-"} detik`);
  }
  await showTab(initialTab);
  await syncResultFiles();
}
// Daftar berkas hasil yang aktif diambil ulang dari server, lalu tombol unduh disesuaikan.
async function syncResultFiles() {
  const folder = resultFiles;
  if (!folder) return;
  await refreshHistory();
  if (resultFiles !== folder) return;
  const item = historyItems.find((entry) => entry.name === folder);
  if (!item) return;                 // riwayat gagal dimuat: biarkan tombol apa adanya
  currentResultFiles = item.files || [];
  syncDownloadLinks(currentResultFiles, folder);
}

document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", async () => {
    if (await confirmLeaveEdit()) showTab(tab.dataset.tab);
  });
});
document.querySelector(".tabs").addEventListener("keydown", async (event) => {
  if (!event.target.matches('[role="tab"]')) return;
  const tabs = [...document.querySelectorAll('[role="tab"]')];
  const current = tabs.indexOf(event.target);
  const next = event.key === "ArrowRight" ? (current + 1) % tabs.length
    : event.key === "ArrowLeft" ? (current - 1 + tabs.length) % tabs.length
      : event.key === "Home" ? 0
        : event.key === "End" ? tabs.length - 1 : current;
  if (next !== current) {
    event.preventDefault();
    if (!(await confirmLeaveEdit())) return;
    tabs[next].focus();
    showTab(tabs[next].dataset.tab);
  }
});
// Teks utuh tab Asli/JSON untuk tombol Salin (pratinjau bisa dipotong pada berkas sangat besar).
let copyableText = "";
const btnCopy = $("btn-copy");
function setCopyable(text, tab) {
  copyableText = text || "";
  btnCopy.disabled = !copyableText;
  btnCopy.textContent = "Salin";
  btnCopy.classList.remove("btn-copy-ok");
  btnCopy.setAttribute("aria-label", tab === "json" ? "Salin JSON" : "Salin transkrip asli");
}
async function copyToClipboard(text) {
  // navigator.clipboard hanya ada di konteks aman (HTTPS/localhost); server di jaringan lokal memakai HTTP.
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch (error) {
      // Izin papan klip ditolak atau halaman tak terfokus: coba cara lama di bawah.
    }
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.cssText = "position:fixed;top:0;left:0;opacity:0;";
  document.body.appendChild(area);
  area.select();
  try {
    if (!document.execCommand("copy")) throw new Error("Penyalinan ditolak browser");
  } finally {
    area.remove();
  }
}
let copyTimer = null;
btnCopy.addEventListener("click", async () => {
  if (!copyableText) return;
  window.clearTimeout(copyTimer);
  try {
    await copyToClipboard(copyableText);
    btnCopy.textContent = "Tersalin ✓";
    btnCopy.classList.add("btn-copy-ok");
  } catch (error) {
    btnCopy.textContent = "Gagal menyalin";
    log(`Gagal menyalin ke papan klip: ${error.message}`, "err");
  }
  copyTimer = window.setTimeout(() => {
    btnCopy.textContent = "Salin";
    btnCopy.classList.remove("btn-copy-ok");
  }, 1800);
});

// Sorot setiap "[tidak jelas…]" di pratinjau dan hitung jumlahnya; teks lain tetap apa adanya.
function setPreviewMarked(text) {
  previewEl.replaceChildren();
  let last = 0;
  let count = 0;
  for (const match of text.matchAll(UNCLEAR_PATTERN)) {
    previewEl.append(text.slice(last, match.index));
    const mark = document.createElement("mark");
    mark.className = "perlu-cek";
    mark.textContent = match[0];
    previewEl.append(mark);
    last = match.index + match[0].length;
    count += 1;
  }
  previewEl.append(text.slice(last));
  unclearIndex = -1;
  unclearCount.textContent = count === 0
    ? "Tidak ada bagian yang ditandai AI"
    : count === 1 ? "1 bagian perlu dicek" : `${count} bagian perlu dicek`;
  btnUnclearNext.disabled = count === 0;
  unclearBar.classList.remove("hidden");
  return count;
}
function lompatBagianTidakJelas() {
  const marks = previewEl.querySelectorAll("mark.perlu-cek");
  if (!marks.length) return;
  unclearIndex = (unclearIndex + 1) % marks.length;
  marks[unclearIndex].scrollIntoView({ block: "center", behavior: "smooth" });
}
btnUnclearNext.addEventListener("click", lompatBagianTidakJelas);

// Edit hasil AI (notulensi dan transkrip rapi) sebelum diunduh.
function editKindForTab(tab) {
  return tab === "ai" ? "notulen" : tab === "cleaned" ? "rapi" : null;
}
function tutupEdit() {
  editPanel.classList.add("hidden");
  previewEl.classList.remove("hidden");
  editKind = null;
  editOriginal = "";
}
function editDirty() {
  return !!editKind && !editPanel.classList.contains("hidden") && editArea.value !== editOriginal;
}
// Dipanggil sebelum tindakan yang menutup editor; false = pengguna memilih tetap mengedit.
async function confirmLeaveEdit() {
  if (!editDirty()) return true;
  const buang = await confirmDialog({
    title: "Buang perubahan yang belum disimpan?",
    message: "Isi yang Anda ubah di editor belum disimpan dan akan hilang.",
    confirmLabel: "Buang perubahan",
    cancelLabel: "Kembali mengedit",
    tone: "peringatan",
  });
  if (buang) tutupEdit();
  return buang;
}
// Seperti confirmLeaveEdit, tetapi editor selalu ditutup bila boleh lanjut (dipakai sebelum memulai job).
async function closeEditForJob() {
  if (!(await confirmLeaveEdit())) return false;
  if (!editPanel.classList.contains("hidden")) tutupEdit();
  return true;
}
async function bukaEdit() {
  const tab = $("result-actions").dataset.activeTab;
  const kind = editKindForTab(tab);
  if (!kind || !resultFiles) return;
  editStatus.textContent = "Memuat isi untuk diedit...";
  previewEl.classList.add("hidden");
  editPanel.classList.remove("hidden");
  try {
    const folder = resultFiles;
    const response = await apiFetch(`api/history/${encodeURIComponent(folder)}/edit/${kind}`);
    const data = await response.json().catch(() => ({}));
    // Pengguna sudah pindah tab atau hasil selagi isi dimuat: jangan buka editor untuk hasil lain.
    if ($("result-actions").dataset.activeTab !== tab || resultFiles !== folder
        || editPanel.classList.contains("hidden")) return;
    if (!response.ok) throw new Error(data.detail || "tidak dapat dimuat");
    editKind = kind;
    editArea.value = data.isi;
    editOriginal = editArea.value;
    editStatus.textContent = data.sudah_diedit
      ? "Sudah pernah diedit. Versi AI asli tetap tersimpan."
      : "Versi AI asli akan dicadangkan sebelum perubahan pertama disimpan.";
    editArea.focus();
  } catch (error) {
    tutupEdit();
    previewEl.textContent = `Gagal membuka editor: ${error.message}`;
    unclearBar.classList.add("hidden");
  }
}
const btnEditSave = $("btn-edit-save");
async function simpanEdit() {
  if (!editKind || !resultFiles || btnEditSave.disabled) return;
  const tab = $("result-actions").dataset.activeTab;
  editStatus.textContent = "Menyimpan dan membuat ulang DOCX/PDF...";
  btnEditSave.disabled = true;      // klik ganda tidak mengirim dua simpanan
  try {
    const response = await apiFetch(`api/history/${encodeURIComponent(resultFiles)}/edit/${editKind}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isi: editArea.value }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.detail || "gagal menyimpan");
    const kind = editKind;
    tutupEdit();
    await showTab(tab);
    await syncResultFiles();        // PDF bisa hilang bila gagal dibuat ulang; tombol unduh mengikuti
    const pdfAda = (data.berkas || []).some((name) => name.endsWith(".pdf"));
    statusText.textContent = kind === "notulen" && !pdfAda
      ? "Perubahan disimpan. DOCX dibuat ulang; PDF belum bisa dibuat, gunakan DOCX."
      : "Perubahan disimpan. Berkas unduhan sudah dibuat ulang.";
  } catch (error) {
    editStatus.textContent = `Belum tersimpan: ${error.message}`;
  } finally {
    btnEditSave.disabled = false;
  }
}
function cariBagianDiEditor() {
  const teks = editArea.value;
  const pola = /\[tidak jelas[^\]]*\]/gi;
  pola.lastIndex = editArea.selectionEnd;
  let match = pola.exec(teks);
  if (!match) {
    pola.lastIndex = 0;
    match = pola.exec(teks);
  }
  if (!match) {
    editStatus.textContent = "Tidak ada bagian yang ditandai AI.";
    return;
  }
  editArea.focus();
  editArea.setSelectionRange(match.index, match.index + match[0].length);
}
btnEditAi.addEventListener("click", bukaEdit);
btnEditSave.addEventListener("click", simpanEdit);
$("btn-edit-cancel").addEventListener("click", async () => {
  if (await confirmLeaveEdit()) tutupEdit();
});
$("btn-edit-find").addEventListener("click", cariBagianDiEditor);

async function showTab(tab) {
  setCopyable("", tab);
  if (!editPanel.classList.contains("hidden")) tutupEdit();
  btnEditAi.classList.toggle("hidden", !editKindForTab(tab));
  document.querySelectorAll(".tab").forEach((item) => {
    const active = item.dataset.tab === tab;
    item.classList.toggle("active", active);
    item.setAttribute("aria-selected", active ? "true" : "false");
    item.setAttribute("tabindex", active ? "0" : "-1");
  });
  previewEl.setAttribute("aria-labelledby", `tab-${tab}`);
  $("result-actions").dataset.activeTab = tab;
  if (!resultFiles) return;
  const requestId = ++previewRequestId;
  const setPreview = (text) => {
    if (requestId === previewRequestId) {
      previewEl.textContent = text;
      unclearBar.classList.add("hidden");
    }
  };
  // Hasil AI: bagian "[tidak jelas]" disorot dan bisa dilompati satu per satu.
  const setMarked = (text) => {
    if (requestId === previewRequestId) setPreviewMarked(text);
  };
  setPreview("Memuat hasil...");
  if (tab === "ai") {
    try {
      const response = await apiFetch(`api/history/${encodeURIComponent(resultFiles)}/file/notulen_ai.txt`);
      if (!response.ok) {
        setPreview("Belum ada notulensi untuk hasil ini. Pilih \"Buat notulensi rapat\" untuk membuatnya.");
        return;
      }
      const data = await response.json();
      setMarked(data.content.length > 200000 ? data.content.slice(0, 200000) + "\n...(dipotong)" : data.content);
    } catch (error) { setPreview(`Gagal memuat hasil: ${error.message}`); }
    return;
  }
  if (tab === "doc") {
    const empty = "Belum ada dokumen resmi untuk hasil ini. Pilih \"Susun dokumen resmi\" untuk membuatnya.";
    try {
      const candidates = [currentDocJenis, ...Object.keys(docFilePrefixes)].filter(Boolean);
      for (const jenis of [...new Set(candidates)]) {
        const response = await apiFetch(`api/history/${encodeURIComponent(resultFiles)}/file/dokumen_${jenis}.md`);
        if (!response.ok) continue;
        const data = await response.json();
        setMarked(data.content);
        return;
      }
      setPreview(empty);
    } catch (error) { setPreview(`Gagal memuat hasil: ${error.message}`); }
    return;
  }
  if (tab === "cleaned") {
    try {
      const response = await apiFetch(`api/history/${encodeURIComponent(resultFiles)}/file/transkrip_rapi_ai.txt`);
      if (!response.ok) {
        setPreview("Belum ada transkrip rapi AI. Pilih \"Rapikan transkrip\" untuk membuatnya.");
        return;
      }
      const data = await response.json();
      setMarked(data.content.length > 200000 ? data.content.slice(0, 200000) + "\n...(dipotong)" : data.content);
    } catch (error) { setPreview(`Gagal memuat hasil: ${error.message}`); }
    return;
  }
  const fileName = tab === "txt" ? "transkrip.txt" : "transkrip.json";
  try {
    const response = await apiFetch(`api/history/${encodeURIComponent(resultFiles)}/file/${fileName}`);
    if (!response.ok) { setPreview(`Berkas ${fileName} tidak tersedia.`); return; }
    const data = await response.json();
    setPreview(data.content.length > 200000 ? data.content.slice(0, 200000) + "\n...(dipotong)" : data.content);
    if (requestId === previewRequestId) setCopyable(["txt", "json"].includes(tab) ? data.content : "", tab);
  } catch (error) { setPreview(`Gagal memuat hasil: ${error.message}`); }
}
// ── AI actions ───────────────────────────────────────────────────────
// Hasil AI yang sudah ada akan diganti bila dibuat ulang; tanyakan dulu.
function hasResultFile(name) {
  const dariRiwayat = (historyItems.find((item) => item.name === resultFiles) || {}).files || [];
  return currentResultFiles.includes(name) || dariRiwayat.includes(name);
}
async function confirmRegenerate(kind) {
  return confirmDialog({
    title: `Buat ulang ${kind}?`,
    message: `${kind[0].toUpperCase()}${kind.slice(1)} yang sudah ada akan diganti dengan hasil baru. Proses AI memakan waktu beberapa menit.`,
    confirmLabel: "Buat ulang",
    cancelLabel: "Batal",
    tone: "peringatan",
  });
}

btnAICleanup.addEventListener("click", async () => {
  if (!currentResultPath || !aiReady || running) return;
  if (!(await closeEditForJob())) return;
  if (hasResultFile("transkrip_rapi_ai.md") && !(await confirmRegenerate("transkrip rapi"))) return;
  setActionControlsLocked(true);
  running = true;
  currentJobKind = "ai_cleanup";
  startCancelled = false;
  progressFloor = 0;
  setProgress(0, "");
  btnCancel.disabled = false;
  statusText.textContent = "AI sedang merapikan transkrip...";
  log("Mengirim transkrip ke layanan AI untuk dirapikan...");
  try {
    const response = await apiFetch("api/transcript/cleanup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ folder_name: resultFiles }),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.detail || "Gagal memulai perapian transkrip AI");
    }
    const job = await response.json();
    if (abandonedStart(job)) return;
    currentJobId = job.id;
    currentJobKind = job.kind || "ai_cleanup";
    log(`Perapian transkrip AI dimulai: ${job.id}`);
    connectSSE(job.id);
  } catch (error) {
    if (startCancelled) startCancelled = false;   // dibatalkan pengguna; galat susulan tidak ditampilkan
    else setError(error.message);
  }
});

btnAINotulen.addEventListener("click", async () => {
  if (!currentResultPath || !aiReady || running) return;
  if (!(await closeEditForJob())) return;
  if (hasResultFile("notulen_ai.md") && !(await confirmRegenerate("notulensi rapat"))) return;
  aiRunning = true;
  setActionControlsLocked(true);
  running = true;
  currentJobKind = "ai_notulen";
  startCancelled = false;
  progressFloor = 0;
  setProgress(0, "");
  btnCancel.disabled = false;
  statusText.textContent = "AI sedang menyusun notulensi rapat...";
  log("Mengirim transkrip ke layanan AI untuk disusun menjadi notulensi...");
  try {
    const response = await apiFetch("api/notulen/ai", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ folder_name: resultFiles }),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.detail || "Gagal memulai notulensi rapat AI");
    }
    const job = await response.json();
    if (abandonedStart(job)) return;
    currentJobId = job.id;
    currentJobKind = job.kind || "ai_notulen";
    log(`Notulensi rapat AI dimulai: ${job.id}`);
    connectSSE(job.id);
  } catch (error) {
    if (startCancelled) startCancelled = false;   // dibatalkan pengguna; galat susulan tidak ditampilkan
    else setError(error.message);
  }
});
// ── Notulensi dari berkas teks (.txt / .md) ──────────────────────────
const textInput = $("text-input");
const btnTextNotulen = $("btn-text-notulen");
const textName = $("text-name");
let maxTextBytes = 5 * 1024 * 1024;
function syncTextButton() {
  const file = textInput.files && textInput.files[0];
  btnTextNotulen.disabled = !(file && aiReady && !running);
  btnTextNotulen.title = aiReady ? "" : "Fitur AI belum siap; layanan AI belum tersedia";
}
textInput.addEventListener("change", () => {
  const file = textInput.files && textInput.files[0];
  textName.textContent = "";
  if (file) {
    if (!/\.(txt|md)$/i.test(file.name)) {
      textInput.value = "";
      log("Berkas teks harus berekstensi .txt atau .md", "err");
    } else if (file.size > maxTextBytes) {
      textInput.value = "";
      log(`Berkas teks melebihi ${Math.round(maxTextBytes / 1048576)} MB`, "err");
    } else {
      textName.textContent = `${file.name} · ${(file.size / 1024).toFixed(file.size < 10240 ? 1 : 0)} KB`;
    }
  }
  syncTextButton();
});
setInterval(syncTextButton, 1500);

btnTextNotulen.addEventListener("click", async () => {
  const file = textInput.files && textInput.files[0];
  if (!file || !aiReady || running) return;
  if (!(await closeEditForJob())) return;
  aiRunning = true;
  setActionControlsLocked(true);
  running = true;
  currentJobKind = "ai_notulen";
  startCancelled = false;
  progressFloor = 0;
  setProgress(0, "");
  btnCancel.disabled = false;
  btnTextNotulen.disabled = true;
  statusText.textContent = "Mengunggah teks dan menyusun notulensi rapat...";
  log(`Mengunggah berkas teks ${file.name}...`);
  try {
    const form = new FormData();
    form.append("file", file);
    form.append("istilah", istilahValue());
    const response = await apiFetch("api/notulen/from-text", { method: "POST", body: form });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.detail || "Gagal memulai notulensi dari berkas teks");
    }
    const job = await response.json();
    if (abandonedStart(job)) return;
    currentJobId = job.id;
    currentJobKind = job.kind || "ai_notulen";
    textInput.value = "";
    textName.textContent = "";
    log(`Notulensi rapat AI dimulai: ${job.id}`);
    connectSSE(job.id);
  } catch (error) {
    if (startCancelled) startCancelled = false;   // dibatalkan pengguna; galat susulan tidak ditampilkan
    else setError(error.message);
  }
});

// ── Dokumen resmi ────────────────────────────────────────────────────
function renderDocFields() {
  const type = (docTypes || []).find((item) => item.jenis === docJenis.value);
  docFields.replaceChildren();
  ((type && type.kepala) || []).forEach((field) => {
    const wrapper = document.createElement("div");
    wrapper.className = "doc-field";
    const label = document.createElement("label");
    label.htmlFor = `doc-field-${field.kunci}`;
    label.textContent = field.label;
    const input = document.createElement("input");
    input.type = "text";
    input.id = `doc-field-${field.kunci}`;
    input.dataset.kunci = field.kunci;
    input.maxLength = 200;
    input.autocomplete = "off";
    wrapper.append(label, input);
    docFields.append(wrapper);
  });
}
docJenis.addEventListener("change", renderDocFields);
$("doc-cancel").addEventListener("click", () => docDialog.close());

btnAIDocument.addEventListener("click", async () => {
  if (!currentResultPath || !aiReady || running) return;
  if (!(await closeEditForJob())) return;
  try {
    if (!docTypes) {
      const response = await apiFetch("api/documents/types");
      if (!response.ok) throw new Error("Daftar jenis dokumen tidak dapat dimuat");
      docTypes = (await response.json()).items || [];
      docJenis.replaceChildren(...docTypes.map((item) => new Option(item.nama, item.jenis)));
      renderDocFields();
    }
    if (!docJudul.value || docJudul.dataset.folder !== resultFiles) {
      docJudul.value = resultFiles.replace(/^\d{2,}_/, "").replace(/[_.]+/g, " ").trim();
      docJudul.dataset.folder = resultFiles;
    }
    docDialog.showModal();
  } catch (error) {
    if (startCancelled) startCancelled = false;   // dibatalkan pengguna; galat susulan tidak ditampilkan
    else setError(error.message);
  }
});

$("doc-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  docDialog.close();
  if (!currentResultPath || !aiReady || running) return;
  const kepala = {};
  docFields.querySelectorAll("input").forEach((input) => { kepala[input.dataset.kunci] = input.value.trim(); });
  setActionControlsLocked(true);
  running = true;
  currentJobKind = "ai_document";
  startCancelled = false;
  progressFloor = 0;
  setProgress(0, "");
  btnCancel.disabled = false;
  statusText.textContent = "AI sedang menyusun dokumen resmi...";
  log("Menyusun dokumen resmi dari transkrip...");
  try {
    const response = await apiFetch("api/documents/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ folder_name: resultFiles, jenis: docJenis.value, judul: docJudul.value.trim(), kepala }),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.detail || "Gagal memulai penyusunan dokumen resmi");
    }
    const job = await response.json();
    if (abandonedStart(job)) return;
    currentJobId = job.id;
    currentJobKind = job.kind || "ai_document";
    log(`Penyusunan dokumen resmi dimulai: ${job.id}`);
    connectSSE(job.id);
  } catch (error) {
    if (startCancelled) startCancelled = false;   // dibatalkan pengguna; galat susulan tidak ditampilkan
    else setError(error.message);
  }
});

function scrollToResults() {
  const target = $("results");
  if (!target) return;
  const calm = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  window.setTimeout(() => target.scrollIntoView({ behavior: calm ? "auto" : "smooth", block: "start" }), 60);
}

// Dialog konfirmasi sendiri (pengganti window.confirm): bergaya sama dengan aplikasi,
// fokus awal pada "Batal" supaya Enter tidak menghapus tanpa sengaja.
function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
const ICON_HAPUS = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M6 6l1 14h10l1-14"/><path d="M10 11v5"/><path d="M14 11v5"/></svg>';
const ICON_PERINGATAN = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.3 3.9L2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>';
// nada "bahaya" (merah, ikon tong sampah) untuk penghapusan; "peringatan" (biru, ikon segitiga) untuk tindakan yang bisa diulang.
function confirmDialog({ title, message, confirmLabel = "Ya", cancelLabel = "Batal", tone = "bahaya" }) {
  const dialog = $("confirm-dialog");
  if (!dialog || typeof dialog.showModal !== "function") {
    return Promise.resolve(window.confirm(String(message).replace(/<[^>]+>/g, "")));
  }
  const bahaya = tone === "bahaya";
  $("confirm-icon").innerHTML = bahaya ? ICON_HAPUS : ICON_PERINGATAN;
  $("confirm-icon").classList.toggle("netral", !bahaya);
  $("confirm-ok").className = bahaya ? "btn btn-danger" : "btn btn-primary";
  $("confirm-title").textContent = title;
  $("confirm-message").innerHTML = message;     // pemanggil wajib me-escape teks dari pengguna
  $("confirm-ok").textContent = confirmLabel;
  $("confirm-cancel").textContent = cancelLabel;
  return new Promise((resolve) => {
    let hasil = false;
    const selesai = () => { dialog.removeEventListener("close", selesai); resolve(hasil); };
    dialog.addEventListener("close", selesai);
    $("confirm-form").onsubmit = () => { hasil = true; };
    $("confirm-cancel").onclick = () => dialog.close();
    dialog.onclick = (event) => { if (event.target === dialog) dialog.close(); };   // klik di luar kotak = batal
    dialog.showModal();
    $("confirm-cancel").focus();
  });
}

let historyItems = [];
let historyQuery = "";
let historyFilter = "semua";
const historyFilters = [["semua", "Semua"], ["notulensi", "Notulensi"], ["dokumen", "Dokumen"]];
const ICON_DOC = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#F0C766" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>';

function historyTags(item) {
  const files = item.files || [];
  const tags = ["Transkrip"];
  if (files.includes("transkrip_rapi_ai.md")) tags.push("Rapi AI");
  if (files.includes("notulen_ai.md")) tags.push("Notulensi");
  if (files.some((name) => name.startsWith("dokumen_") && name.endsWith(".md"))) tags.push("Dokumen");
  return tags;
}

function historyTitle(item) {
  // Awalan nomor ("01_") hanya urutan internal; pengguna cukup melihat nama rekamannya.
  return item.name.replace(/^\d+_/, "").replace(/_/g, " ").trim() || item.name;
}

function historyDate(item) {
  if (!item.modified) return "";
  return new Date(item.modified * 1000).toLocaleDateString("id-ID", { day: "numeric", month: "short", year: "numeric" });
}

function renderHistoryFilters() {
  const box = $("history-filters");
  box.replaceChildren();
  // Chip hanya muncul bila ada hasil yang cocok; satu-satunya "Semua" tidak perlu ditampilkan.
  const available = historyFilters.filter(([key]) =>
    key === "semua" || historyItems.some((item) => historyTags(item).some((tag) => tag.toLowerCase() === key)));
  if (!available.some(([key]) => key === historyFilter)) historyFilter = "semua";
  box.classList.toggle("hidden", available.length < 2);
  available.forEach(([key, label]) => {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "chip";
    chip.textContent = label;
    chip.setAttribute("aria-pressed", historyFilter === key ? "true" : "false");
    chip.addEventListener("click", () => { historyFilter = key; renderHistoryFilters(); renderHistoryList(); });
    box.appendChild(chip);
  });
}

function renderHistoryList() {
  renderHistoryFilters();
  const query = historyQuery.trim().toLowerCase();
  const items = historyItems.filter((item) => {
    if (query && !item.name.toLowerCase().includes(query) && !historyTitle(item).toLowerCase().includes(query)) return false;
    return historyFilter === "semua" || historyTags(item).some((tag) => tag.toLowerCase() === historyFilter);
  });
  historyEl.replaceChildren();
  if (!historyItems.length) {
    setHistoryState("Belum ada hasil. Mulai dengan menambahkan rekaman.", "empty");
    return;
  }
  if (!items.length) {
    setHistoryState("Tidak ada hasil yang cocok.", "empty");
    return;
  }
  items.forEach((item) => {
    const li = document.createElement("li");
    li.className = `history-item${selectedHistoryName === item.name ? " active" : ""}`;
    const open = document.createElement("button");
    open.className = "history-open";
    open.type = "button";
    open.title = `Buka hasil ${item.name}`;
    open.setAttribute("aria-label", `Buka hasil ${item.name}`);
    open.disabled = running;
    open.setAttribute("aria-disabled", running ? "true" : "false");
    const icon = document.createElement("span");
    icon.className = "hic";
    icon.setAttribute("aria-hidden", "true");
    icon.innerHTML = ICON_DOC;
    const text = document.createElement("span");
    text.className = "htext";
    const name = document.createElement("span");
    name.className = "hn";
    name.textContent = historyTitle(item);
    name.title = item.name;
    const meta = document.createElement("span");
    meta.className = "hm";
    // Semua hasil punya transkrip, jadi hanya tambahan (Notulensi, Dokumen, ...) yang perlu disebut.
    const extra = historyTags(item).filter((tag) => tag !== "Transkrip");
    meta.textContent = [historyDate(item), extra.length ? extra.join(" · ") : "Transkrip"].filter(Boolean).join(" · ");
    text.append(name, meta);
    open.append(icon, text);
    const remove = document.createElement("button");
    remove.className = "history-delete";
    remove.type = "button";
    remove.disabled = running;
    remove.setAttribute("aria-disabled", running ? "true" : "false");
    remove.title = `Hapus ${item.name}`;
    remove.setAttribute("aria-label", `Hapus riwayat ${item.name}`);
    remove.textContent = "×";
    remove.addEventListener("click", async () => {
      const yakin = await confirmDialog({
        title: "Hapus hasil ini?",
        message: `<b>${escapeHtml(historyTitle(item))}</b> beserta semua berkas di dalamnya akan dihapus dan tidak dapat dikembalikan.`,
        confirmLabel: "Hapus",
      });
      if (!yakin) return;
      remove.disabled = true;
      try {
        const result = await apiFetch(`api/history/${encodeURIComponent(item.name)}`, { method: "DELETE" });
        const error = await result.json().catch(() => ({}));
        if (!result.ok) throw new Error(error.detail || "Gagal menghapus riwayat");
        if (resultFiles === item.name) {
          selectedHistoryName = null;
          resultFiles = null;
          currentResultPath = null;
          currentResultFiles = [];
          resetResult();
        }
        log(`Riwayat dihapus: ${item.name}`);
        refreshHistory();
      } catch (error) {
        remove.disabled = false;
        showHistoryError(error.message);
      }
    });
    open.addEventListener("click", () => selectHistoryItem(item, li));
    li.append(open, remove);
    historyEl.appendChild(li);
  });
}

let historyLoaded = false;
let historyRenderKey = "";
async function refreshHistory() {
  historyEl.setAttribute("aria-busy", "true");
  // Status "memuat" hanya saat pertama; pembaruan berkala tidak mengosongkan daftar,
  // supaya posisi gulir dan fokus keyboard tidak hilang.
  if (!historyLoaded) setHistoryState("Memuat riwayat...");
  try {
    const response = await apiFetch("api/history");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    historyItems = (await response.json()).items || [];
    historyLoaded = true;
    const key = JSON.stringify([historyItems, running, selectedHistoryName]);
    if (key !== historyRenderKey) {
      historyRenderKey = key;
      renderHistoryList();
    }
  } catch (error) {
    if (!historyLoaded) showHistoryError("Riwayat gagal dimuat. Coba lagi.");
  } finally {
    historyEl.setAttribute("aria-busy", "false");
  }
}
$("history-search").addEventListener("input", (event) => { historyQuery = event.target.value; renderHistoryList(); });

async function selectHistoryItem(item, li) {
  if (!(await confirmLeaveEdit())) return;
  window.setTimeout(renderStepper, 0);
  scrollToResults();
  document.querySelectorAll(".history li").forEach((entry) => entry.classList.remove("active"));
  li.classList.add("active");
  selectedHistoryName = item.name;
  resultFiles = item.name;
  currentResultPath = item.name;
  currentResultFiles = item.files || [];
  $("result-actions").hidden = false;
  setTranscriptLink(item.name);
  $("result-path").textContent = `Hasil: ${item.name}`;
  syncDownloadLinks(currentResultFiles, item.name);
  showTab("txt");
}
// Keterangan retensi di riwayat mengikuti RESULT_RETENTION_DAYS dari server.
function setRetentionNote(days) {
  const el = $("history-retention");
  if (!el) return;
  const n = Number(days);
  if (!Number.isFinite(n) || n <= 0) { el.hidden = true; return; }
  el.hidden = false;
  el.textContent = `Hasil disimpan otomatis dan akan dihapus setelah ${n} hari.`;
}

function setHistoryState(message, stateClass = "") {
  historyEl.replaceChildren();
  const state = document.createElement("li");
  state.className = `history-state${stateClass ? ` ${stateClass}` : ""}`;
  state.textContent = message;
  historyEl.appendChild(state);
}

function showHistoryError(message) {
  historyRenderKey = "";            // pembaruan berikutnya menggambar ulang daftar
  setHistoryState(message, "error");
  const retry = document.createElement("button");
  retry.className = "btn btn-text history-retry";
  retry.type = "button";
  retry.textContent = "Muat ulang riwayat";
  retry.addEventListener("click", refreshHistory);
  historyEl.querySelector(".history-state").appendChild(retry);
}

// ── Helpers ──────────────────────────────────────────────────────────
// Persentase job dari server → persentase yang ditampilkan. Pada transkripsi,
// 20% pertama adalah pengunggahan, jadi progres server mengisi sisa 20-100.
function displayPercent(percent) {
  const value = Math.max(0, Math.min(100, Number(percent) || 0));
  return currentJobKind === "transcribe" ? Math.round(20 + value * 0.8) : value;
}
// Progres job yang sedang berjalan tidak pernah mundur: event SSE, polling status,
// dan perkiraan AI bisa tiba tidak berurutan, jadi nilai yang lebih kecil diabaikan.
function advanceProgress(percent, message) {
  setProgress(Math.max(progressFloor, Number(percent) || 0), message);
}
function setProgress(percent, message) {
  const value = Math.max(0, Math.min(100, Number(percent) || 0));
  progressFloor = value;
  progressBar.style.width = `${value}%`;
  progressLabel.textContent = `${value}%`;
  document.querySelector(".progress-wrap").setAttribute("aria-valuenow", String(value));
  if (message) statusText.textContent = message;
}
function setError(message) {
  statusText.textContent = "Terjadi kesalahan.";
  log(message, "err");
  setProgress(0, "Proses gagal.");
  endJob();
}
function log(message, cls = "") {
  const line = document.createElement("div");
  const time = new Date().toLocaleTimeString("id-ID", { hour12: false });
  if (cls) line.className = cls;
  line.textContent = `[${time}] ${message}`;
  logEl.appendChild(line);
  logEl.scrollTop = logEl.scrollHeight;
}
function logSegment(start, text) {
  const line = document.createElement("div");
  line.className = "seg";
  const preview = text.length > 150 ? text.slice(0, 147) + "..." : text;
  line.textContent = `[${Math.floor(start)}s] ${preview}`;
  logEl.appendChild(line);
  logEl.scrollTop = logEl.scrollHeight;
}

$("btn-logout").addEventListener("click", async () => {
  try { await apiFetch("api/auth/logout", { method: "POST" }); }
  finally { window.location.assign(window.location.pathname); }
});

const portalIntro = $("portal-intro");
const portalEnter = $("portal-enter");
const appShell = $("app-shell");
const workspaceHeading = $("workspace-heading");
let portalBusy = false;
if (portalIntro && portalEnter && appShell) {
  const setPortalStatus = (message) => {
    let status = $("portal-status");
    if (!status) {
      status = document.createElement("p");
      status.id = "portal-status";
      status.className = "portal-login-note portal-status";
      status.setAttribute("role", "status");
      portalEnter.parentElement.after(status);
    }
    status.textContent = message;
  };
  portalEnter.addEventListener("click", async () => {
    if (portalBusy) return;
    portalBusy = true;
    portalEnter.disabled = true;
    portalEnter.textContent = "Memeriksa akses...";
    try {
      const response = await apiFetch("api/auth/me");
      if (response.status === 401) {
        const next = `${window.location.pathname}${window.location.search}`;
        window.location.assign(`api/auth/login?next=${encodeURIComponent(next)}`);
        return;
      }
      if (!response.ok) throw new Error("Status login tidak dapat diperiksa.");
      const data = await response.json();
      if (data.auth_enabled && !data.user) throw new Error("Sesi login tidak ditemukan.");
      portalIntro.classList.add("portal-opening");
      window.setTimeout(() => {
        portalIntro.classList.add("hidden");
        appShell.removeAttribute("aria-hidden");
        appShell.removeAttribute("inert");
        startDashboard();
        workspaceHeading?.setAttribute("tabindex", "-1");
        workspaceHeading?.focus();
      }, 350);
    } catch (error) {
      portalEnter.disabled = false;
      portalEnter.textContent = "Buka Pandora";
      setPortalStatus("Belum dapat memeriksa akses. Coba lagi sebentar ya.");
    } finally {
      portalBusy = false;
    }
  });
}
document.addEventListener("keydown", (event) => {
  if (!portalIntro || portalIntro.classList.contains("hidden")) return;
  if (event.key === "Escape") portalEnter?.focus();
});
portalEnter?.focus();


async function startDashboard() {
  try {
    if (!(await checkAuth())) return;
    await Promise.all([checkEnv(), refreshHistory(), recoverActiveJob()]);
    startQueueStatusPolling();
  } catch (error) {
    $("auth-status").textContent = "Gagal memeriksa login.";
    $("login-panel").classList.remove("hidden");
    $("dashboard-shell").classList.add("hidden");
  }
}

async function recoverActiveJob() {
  try {
    const response = await apiFetch("api/jobs/active");
    if (!response.ok) return;
    const data = await response.json();
    const activeItems = (data.items || []).filter((item) => ["pending", "running"].includes(item.status));
    const job = activeItems[0];
    if (!job) return;
    if (activeItems.length > 1) {
      log(`Ada ${activeItems.length - 1} proses lain yang masih berjalan. Hasilnya muncul di riwayat setelah selesai.`);
    }
    currentJobId = job.id;
    currentJobKind = job.kind || "transcribe";
    running = true;
    aiRunning = currentJobKind === "ai_notulen";
    setActionControlsLocked(true);
    btnCancel.disabled = false;
    btnTranscribe.disabled = true;
    btnAINotulen.disabled = true;
    setProgress(displayPercent(job.progress || 0), job.message || "Memulihkan proses...");
    log(`Memulihkan proses ${job.id} setelah halaman dimuat ulang...`);
    connectSSE(job.id);
  } catch (error) { log("Proses sebelumnya tidak dapat dipulihkan.", "err"); }
}

checkAuth().then((authenticated) => {
  const params = new URLSearchParams(window.location.search);
  // Sudah login (termasuk baru kembali dari Google OAuth) → langsung masuk aplikasi,
  // lewati halaman depan portal.
  if (authenticated && authEnabled && portalIntro && appShell) {
    if (params.get("auth") === "success") {
      params.delete("auth");
      const query = params.toString();
      window.history.replaceState({}, "", `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`);
    }
    document.documentElement.classList.remove("auth-pending");
    portalIntro.classList.add("hidden");
    appShell.removeAttribute("aria-hidden");
    appShell.removeAttribute("inert");
    startDashboard();
    return;
  }
  // Belum masuk → tampilkan halaman depan portal.
  document.documentElement.classList.remove("auth-pending");
}).catch(() => {
  authEnabled = true;
  document.documentElement.classList.remove("auth-pending");
  $("auth-status").textContent = "Belum masuk · akun Google UGM";
});
setInterval(() => {
  if (!$("dashboard-shell").classList.contains("hidden")) refreshHistory();
}, 15000);
window.addEventListener("beforeunload", (event) => {
  // Berkas yang belum terkirim hanya ada di browser; muat ulang menghapusnya dari antrean.
  const batchBelumTerkirim = batchRunning && batchFiles.some((item) => ["menunggu", "mengunggah"].includes(item.state));
  if (editDirty() || batchBelumTerkirim) {
    // Browser menampilkan peringatan bawaannya sendiri; teksnya tidak bisa diatur.
    event.preventDefault();
    event.returnValue = "";
    return;
  }
  if (eventSource) eventSource.close();
});
