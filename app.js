const TRANSLATE_API_URL = '/api/translate';
const FALLBACK_WORKER_URL = 'https://english-translator.howardmed7.workers.dev';
let activeTranslateUrl = TRANSLATE_API_URL;

let subtitles = [];
let currentSubIndex = -1;
let isWaitingTranslation = false;
let isSyncMode = false;
let isContinuousMode = false;

const player = document.getElementById('player');

// ── CONTROLES SVG (rAF) ───────────────────────────────────────────────────
const ctrlPlay       = document.getElementById('ctrl-play');
const iconPlay       = document.getElementById('icon-play');
const iconPause      = document.getElementById('icon-pause');
const ctrlCurrent    = document.getElementById('ctrl-current');
const ctrlDuration   = document.getElementById('ctrl-duration');
const ctrlProgress   = document.getElementById('ctrl-progress');
const ctrlFill       = document.getElementById('ctrl-progress-fill');
const ctrlThumb      = document.getElementById('ctrl-progress-thumb');
const ctrlMute       = document.getElementById('ctrl-mute');
const iconVol        = document.getElementById('icon-vol');
const iconMuted      = document.getElementById('icon-muted');
const ctrlFs         = document.getElementById('ctrl-fullscreen');

function formatTime(s) {
  if (!isFinite(s) || s < 0) return '0:00';
  const m = Math.floor(s / 60);
  const ss = Math.floor(s % 60).toString().padStart(2, '0');
  return `${m}:${ss}`;
}

// rAF loop — 60 fps, actualiza progreso y tiempo sin eventos lentos
let rafId = null;
function rafLoop() {
  if (player.duration) {
    const pct = player.currentTime / player.duration * 100;
    ctrlCurrent.textContent = formatTime(player.currentTime);
    ctrlFill.style.width = pct + '%';
    ctrlThumb.style.left  = pct + '%';
  }
  rafId = requestAnimationFrame(rafLoop);
}

// ── HELPERS de icono ──────────────────────────────────────────────────────
function setPlayIcon(playing) {
  iconPlay.style.display  = playing ? 'none'  : 'block';
  iconPause.style.display = playing ? 'block' : 'none';
}

function setMuteIcon(muted) {
  iconVol.style.display   = muted ? 'none'  : 'block';
  iconMuted.style.display = muted ? 'block' : 'none';
}

// ── EVENTOS DEL PLAYER ────────────────────────────────────────────────────
player.addEventListener('loadedmetadata', () => {
  ctrlDuration.textContent = formatTime(player.duration);
  applyPendingResumeTime();
});

player.addEventListener('play', () => {
  setPlayIcon(true);
  if (!rafId) rafId = requestAnimationFrame(rafLoop);
});

player.addEventListener('pause', () => {
  setPlayIcon(false);
  if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
  saveCurrentProgress();
});

player.addEventListener('ended', () => {
  setPlayIcon(false);
  if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
  saveCurrentProgress(0);
});

player.addEventListener('timeupdate', () => {
  if (player.paused) return;
  const now = Date.now();
  if (now - lastProgressSaveTs >= 2000) {
    lastProgressSaveTs = now;
    saveCurrentProgress();
  }
});

player.addEventListener('seeked', () => {
  saveCurrentProgress();
});

player.addEventListener('volumechange', () => {
  setMuteIcon(player.muted);
});

window.addEventListener('beforeunload', () => {
  saveCurrentProgress();
});

// ── CLICS EN CONTROLES ───────────────────────────────────────────────────
ctrlPlay.addEventListener('click', () => {
  player.paused ? player.play() : player.pause();
});

// Click en el video → pausa/reanuda
player.addEventListener('click', () => {
  player.paused ? player.play() : player.pause();
});

ctrlMute.addEventListener('click', () => {
  player.muted = !player.muted;
});

ctrlFs.addEventListener('click', () => {
  if (!document.fullscreenElement) player.requestFullscreen();
  else document.exitFullscreen();
});

// ── BARRA DE PROGRESO: click ──────────────────────────────────────────────
ctrlProgress.addEventListener('click', e => {
  if (!player.duration) return;
  const rect = ctrlProgress.getBoundingClientRect();
  const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  player.currentTime = pct * player.duration;
  currentSubIndex = -1;
  hideSubtitle();
});

// ── BARRA DE PROGRESO: drag ──────────────────────────────────────────────
let isDragging = false;

ctrlProgress.addEventListener('mousedown', e => {
  if (!player.duration) return;
  isDragging = true;
  seekByEvent(e);
});

document.addEventListener('mousemove', e => {
  if (!isDragging || !player.duration) return;
  seekByEvent(e);
});

document.addEventListener('mouseup', () => { isDragging = false; });

// Touch support
ctrlProgress.addEventListener('touchstart', e => {
  if (!player.duration) return;
  isDragging = true;
  seekByTouch(e);
}, { passive: true });

document.addEventListener('touchmove', e => {
  if (!isDragging || !player.duration) return;
  seekByTouch(e);
}, { passive: true });

document.addEventListener('touchend', () => { isDragging = false; });

function seekByEvent(e) {
  const rect = ctrlProgress.getBoundingClientRect();
  const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  player.currentTime = pct * player.duration;
  ctrlFill.style.width = (pct * 100) + '%';
  ctrlThumb.style.left  = (pct * 100) + '%';
}

function seekByTouch(e) {
  const touch = e.touches[0];
  const rect = ctrlProgress.getBoundingClientRect();
  const pct = Math.max(0, Math.min(1, (touch.clientX - rect.left) / rect.width));
  player.currentTime = pct * player.duration;
  ctrlFill.style.width = (pct * 100) + '%';
  ctrlThumb.style.left  = (pct * 100) + '%';
}

// ── PARSEAR SRT ────────────────────────────────────────────────────────────
function parseSRT(text) {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = normalized.trim().split(/\n\n+/);
  const result = blocks.map(block => {
    const lines = block.split('\n');
    const times = lines[1] && lines[1].match(/(\d{2}:\d{2}:\d{2}[,\.]\d{3}) --> (\d{2}:\d{2}:\d{2}[,\.]\d{3})/);
    if (!times) return null;
    return {
      start: timeToSeconds(times[1]),
      end:   timeToSeconds(times[2]),
      text:  lines.slice(2).join(' ').replace(/<[^>]+>/g, '').trim()
    };
  }).filter(Boolean);
  console.log('SRT parsed:', result.length, 'subtitles. First:', result[0]);
  return result;
}

function timeToSeconds(t) {
  const [h, m, s] = t.replace(',', '.').split(':');
  return parseFloat(h) * 3600 + parseFloat(m) * 60 + parseFloat(s);
}

// ── CACHE PERSISTENTE (localStorage) Y PREFETCH EN LOTE ────────────────────
const TRANSLATION_CACHE_STORAGE_KEY = 'english_translation_cache_v1';
const MAX_PERSISTED_TRANSLATIONS = 1500;
const PREFETCH_BATCH_SIZE = 8;
const PREFETCH_LOW_WATER = 2;

const translationCache = new Map();
// Rastrea promesas en curso por texto normalizado para no duplicar llamadas
const inFlightTranslations = new Map();
let cacheFlushTimer = null;
let prefetchCooldownUntil = 0;

function normalizeSubKey(text) {
  return String(text || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function loadPersistentTranslationCache() {
  try {
    const raw = localStorage.getItem(TRANSLATION_CACHE_STORAGE_KEY);
    if (!raw) return;
    const entries = JSON.parse(raw);
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      if (Array.isArray(entry) && typeof entry[0] === 'string' && entry[1]) {
        translationCache.set(entry[0], entry[1]);
      }
    }
  } catch {
    // Ignorar errores de parseo o almacenamiento privado
  }
}

function scheduleCacheFlush() {
  if (cacheFlushTimer) return;
  cacheFlushTimer = setTimeout(() => {
    cacheFlushTimer = null;
    try {
      while (translationCache.size > MAX_PERSISTED_TRANSLATIONS) {
        const oldestKey = translationCache.keys().next().value;
        translationCache.delete(oldestKey);
      }
      localStorage.setItem(
        TRANSLATION_CACHE_STORAGE_KEY,
        JSON.stringify(Array.from(translationCache.entries()))
      );
    } catch {
      // Si se llena el almacenamiento, recortar a la mitad y reintentar
      try {
        const entries = Array.from(translationCache.entries());
        const kept = entries.slice(Math.floor(entries.length / 2));
        translationCache.clear();
        for (const [k, v] of kept) translationCache.set(k, v);
        localStorage.setItem(TRANSLATION_CACHE_STORAGE_KEY, JSON.stringify(kept));
      } catch {
        // Ignorar si localStorage no está disponible
      }
    }
  }, 800);
}

function getCachedTranslation(text) {
  const key = normalizeSubKey(text);
  if (!translationCache.has(key)) return null;
  const val = translationCache.get(key);
  // Renovar posición LRU
  translationCache.delete(key);
  translationCache.set(key, val);
  return val;
}

function setCachedTranslation(text, data) {
  const key = normalizeSubKey(text);
  if (!key || !data) return;
  translationCache.delete(key);
  translationCache.set(key, data);
  scheduleCacheFlush();
}

loadPersistentTranslationCache();

async function postTranslate(payload) {
  const attempt = async (url) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const contentType = res.headers.get('content-type') || '';
    const isJson = contentType.includes('application/json');
    const data = isJson ? await res.json().catch(() => ({})) : {};
    return { res, data, isJson };
  };

  let { res, data, isJson } = await attempt(activeTranslateUrl);

  // En Firebase Hosting estático no existe /api/translate: cambiar automáticamente al Worker
  if (
    activeTranslateUrl === TRANSLATE_API_URL &&
    (res.status === 404 || res.status === 405 || (!res.ok && !isJson))
  ) {
    activeTranslateUrl = FALLBACK_WORKER_URL;
    ({ res, data } = await attempt(activeTranslateUrl));
  }

  if (!res.ok) {
    if (res.status === 429) {
      const retryAfterSec = parseInt(res.headers.get('retry-after') || '', 10) || Number(data?.detail?.retryAfter) || 15;
      prefetchCooldownUntil = Date.now() + Math.min(Math.max(retryAfterSec, 10), 300) * 1000;
    }
    const err = new Error(data.error || `Error del servidor (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

async function translateSubtitle(text) {
  const key = normalizeSubKey(text);
  if (inFlightTranslations.has(key)) {
    return inFlightTranslations.get(key);
  }

  const promise = (async () => {
    const data = await postTranslate({ subtitle: text });
    setCachedTranslation(text, data);
    return data;
  })().finally(() => {
    inFlightTranslations.delete(key);
  });

  inFlightTranslations.set(key, promise);
  return promise;
}

async function translateSubtitlesBatch(texts) {
  const data = await postTranslate({ subtitles: texts });
  return Array.isArray(data.items) ? data.items : [];
}

// Dispara 1 sola petición de lote con hasta PREFETCH_BATCH_SIZE subtítulos sin cachear desde startIdx
function dispatchBatchFrom(startIdx) {
  const batchTexts = [];
  const batchKeys = [];
  const seenKeys = new Set();

  for (let i = startIdx; i < subtitles.length && batchTexts.length < PREFETCH_BATCH_SIZE; i++) {
    const text = subtitles[i]?.text;
    if (!text) continue;
    const key = normalizeSubKey(text);
    if (!key || translationCache.has(key) || inFlightTranslations.has(key) || seenKeys.has(key)) {
      continue;
    }
    seenKeys.add(key);
    batchTexts.push(text);
    batchKeys.push(key);
  }

  if (batchTexts.length === 0) return;

  if (batchTexts.length === 1) {
    translateSubtitle(batchTexts[0]).catch(() => {});
    return;
  }

  const resolvers = new Map();
  for (const key of batchKeys) {
    let resolveFn, rejectFn;
    const p = new Promise((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });
    p.catch(() => {});
    inFlightTranslations.set(key, p);
    resolvers.set(key, { resolve: resolveFn, reject: rejectFn });
  }

  translateSubtitlesBatch(batchTexts)
    .then(items => {
      batchTexts.forEach((text, idx) => {
        const key = batchKeys[idx];
        const result = items[idx];
        const entry = resolvers.get(key);
        if (result) {
          setCachedTranslation(text, result);
          entry?.resolve(result);
        } else {
          entry?.reject(new Error('Subtitulo faltante en el lote'));
        }
      });
    })
    .catch(err => {
      for (const key of batchKeys) {
        resolvers.get(key)?.reject(err);
      }
    })
    .finally(() => {
      for (const key of batchKeys) {
        inFlightTranslations.delete(key);
      }
    });
}

// Prefetch en bloques reales: solo pide un nuevo lote de 8 cuando quedan <= 2 subtítulos listos adelante
function prefetchAhead(fromIdx) {
  if (Date.now() < prefetchCooldownUntil) return;

  let readyAhead = 0;
  let firstMissingIdx = -1;

  for (let i = fromIdx + 1; i < subtitles.length && i <= fromIdx + PREFETCH_BATCH_SIZE; i++) {
    const text = subtitles[i]?.text;
    if (!text) continue;
    const key = normalizeSubKey(text);
    if (!key) continue;
    if (translationCache.has(key) || inFlightTranslations.has(key)) {
      readyAhead++;
    } else {
      if (firstMissingIdx === -1) firstMissingIdx = i;
      break;
    }
  }

  if (firstMissingIdx !== -1 && readyAhead <= PREFETCH_LOW_WATER) {
    dispatchBatchFrom(firstMissingIdx);
  }
}

// ── RENDER ─────────────────────────────────────────────────────────────────
function renderWords(words) {
  document.getElementById('words-list').innerHTML = words.map(w => `
    <div class="word-row">
      <span class="word-en">${w.english}</span>
      <span class="word-sep">:</span>
      <span class="word-es">${w.meanings.slice(0, 6).join(', ')}</span>
    </div>`).join('');
}

function renderTranslations(t) {
  document.getElementById('t-literal').textContent = t.literal || '—';
  document.getElementById('t-natural').textContent = t.natural || '—';
  const a1 = document.getElementById('alt1-row');
  const a2 = document.getElementById('alt2-row');
  if (t.alt1) { document.getElementById('t-alt1').textContent = t.alt1; a1.style.display = 'flex'; }
  else a1.style.display = 'none';
  if (t.alt2) { document.getElementById('t-alt2').textContent = t.alt2; a2.style.display = 'flex'; }
  else a2.style.display = 'none';
}

function renderExplanation(data) {
  const bar = document.getElementById('explanation-bar');
  const el1 = document.getElementById('explanation-text-1');
  const el2 = document.getElementById('explanation-text-2');
  const el3 = document.getElementById('explanation-text-3');
  if (data.classification === 'dificil') {
    const concept = data.grammarConcept ? `[${data.grammarConcept}] ` : '';
    el1.textContent = (concept + (data.explanation1 || '')) || '—';
    el2.textContent = data.explanation2 || '—';
    el3.textContent = data.relatedConcepts || '—';
    bar.style.opacity = '1';
  } else {
    el1.textContent = '—';
    el2.textContent = '—';
    el3.textContent = '—';
    bar.style.opacity = '0.4';
  }
}

const SUBTITLE_COLORS = [
  '#FF6B6B','#FF8E53','#FFC300','#F9F871','#A8E063','#56CCF2','#6FCF97','#BB6BD9',
  '#FF9FF3','#54A0FF','#5F27CD','#00D2D3','#FF9F43','#EE5A24','#C8D6E5','#8395A7',
  '#F368E0','#FF6B81','#FFA502','#ECCC68','#7BED9F','#70A1FF','#5352ED','#FF4757',
  '#2ED573','#1E90FF','#FF6348','#FFA500','#FFD700','#ADFF2F','#00CED1','#DA70D6',
  '#FF69B4','#40E0D0','#EE82EE','#FA8072','#00FA9A','#87CEEB','#DDA0DD','#F0E68C',
  '#90EE90','#FFB6C1','#20B2AA','#87CEFA','#778899','#B0C4DE','#FFDEAD','#9ACD32',
  '#FF7F50','#6495ED','#DC143C','#00FFFF','#00008B','#008B8B','#B8860B','#A9A9A9',
  '#006400','#BDB76B','#8B008B','#556B2F','#FF8C00','#9932CC','#8B0000','#E9967A',
  '#8FBC8F','#483D8B','#2F4F4F','#00CED1','#9400D3','#FF1493','#00BFFF','#696969',
  '#1E90FF','#B22222','#FFFACD','#228B22','#FF00FF','#DCDCDC','#F8F8FF','#FFD700',
  '#DAA520','#808080','#008000','#ADFF2F','#F0FFF0','#FF69B4','#CD5C5C','#4B0082',
  '#FFFFF0','#F0E68C','#E6E6FA','#FFF0F5','#7CFC00','#FFFACD','#ADD8E6','#F08080',
  '#E0FFFF','#FAFAD2','#90EE90','#FFB6C1','#FFE4B5'
];

function randomSubtitleColor() {
  const r = Math.random();
  if (r < 0.005) return '#000000';
  if (r < 0.010) return '#FFFFFF';
  return SUBTITLE_COLORS[Math.floor(Math.random() * SUBTITLE_COLORS.length)];
}

function showSubtitle(text) {
  const el = document.getElementById('subtitle-overlay');
  el.textContent = text;
  el.style.color = randomSubtitleColor();
  el.classList.add('visible');
}

function hideSubtitle() {
  const el = document.getElementById('subtitle-overlay');
  el.textContent = '';
  el.classList.remove('visible');
}

function showLoading() { document.getElementById('loading-overlay').classList.add('active'); }
function hideLoading()  { document.getElementById('loading-overlay').classList.remove('active'); }

// ── DETECCIÓN DE SUBTÍTULOS ────────────────────────────────────────────────
let detectInterval = null;
const btnContinuous = document.getElementById('btn-continuous');

function setContinuousMode(enabled) {
  isContinuousMode = Boolean(enabled);
  if (btnContinuous) {
    btnContinuous.classList.toggle('active', isContinuousMode);
    btnContinuous.textContent = isContinuousMode ? '▶ Continuo ✓' : '▶ Continuo';
  }

  if (isContinuousMode) {
    isWaitingTranslation = false;
    hideLoading();
    document.getElementById('explanation-text-1').textContent =
      'Modo continuo activo: reproducción sin pausas ni traducciones (solo subtítulos).';
    document.getElementById('explanation-bar').style.opacity = '0.6';
  } else {
    document.getElementById('explanation-text-1').textContent =
      'Modo estudio activo: pausa automática y traducción por subtítulo.';
    document.getElementById('explanation-bar').style.opacity = '1';
  }
}

if (btnContinuous) {
  btnContinuous.addEventListener('click', () => {
    setContinuousMode(!isContinuousMode);
  });
}

function startDetection() {
  stopDetection();
  detectInterval = setInterval(() => {
    if (isSyncMode || player.paused) return;
    const t = player.currentTime;
    const idx = subtitles.findIndex(s => t >= s.start && t <= s.end);

    if (isContinuousMode) {
      if (idx !== currentSubIndex) {
        currentSubIndex = idx;
        if (idx !== -1) {
          showSubtitle(subtitles[idx].text);
        } else {
          hideSubtitle();
        }
      }
      return;
    }

    if (isWaitingTranslation) return;
    if (idx !== -1 && idx !== currentSubIndex) {
      currentSubIndex = idx;
      handleSubtitle(subtitles[idx], idx);
    }
  }, 120);
}

function stopDetection() {
  if (detectInterval) clearInterval(detectInterval);
  detectInterval = null;
}

async function handleSubtitle(sub, idx) {
  isWaitingTranslation = true;
  player.pause();
  showSubtitle(sub.text);

  try {
    let data = getCachedTranslation(sub.text);
    if (data) {
      // Ya está en cache → rellenar bloque adelante solo si quedan pocos listos
      prefetchAhead(idx);
    } else {
      // No está en cache → incluir este subtítulo + los siguientes 7 en UNA sola llamada
      showLoading();
      const key = normalizeSubKey(sub.text);
      if (!inFlightTranslations.has(key)) {
        dispatchBatchFrom(idx);
      }
      data = await (inFlightTranslations.get(key) || translateSubtitle(sub.text));
      hideLoading();
    }
    renderWords(data.words);
    renderTranslations(data.translations);
    renderExplanation(data);
  } catch (e) {
    hideLoading();
    const msg = e && e.message ? ` (${e.message})` : '';
    document.getElementById('explanation-text-1').textContent = `Error al traducir${msg}. Presiona play para continuar.`;
  }
  isWaitingTranslation = false;
}

player.addEventListener('play',  startDetection);
player.addEventListener('pause', stopDetection);
player.addEventListener('ended', stopDetection);

// ── SEEK ±10s ──────────────────────────────────────────────────────────────
let seekCooldown = false;

function seekVideo(delta) {
  if (seekCooldown) return;
  seekCooldown = true;
  setTimeout(() => seekCooldown = false, 300);
  const newTime = Math.max(0, player.currentTime + delta);
  player.currentTime = newTime;
  currentSubIndex = -1;
  hideSubtitle();
}

document.getElementById('btn-back10').addEventListener('click', () => seekVideo(-10));
document.getElementById('btn-fwd10').addEventListener('click',  () => seekVideo(10));

// ── SINCRONIZACIÓN ─────────────────────────────────────────────────────────
function enterSyncMode() {
  isSyncMode = true;
  stopDetection();
  player.pause();
  document.getElementById('sync-controls').style.display = 'flex';
  document.getElementById('btn-sync').style.display = 'none';
  if (currentSubIndex === -1 && subtitles.length > 0) currentSubIndex = 0;
  updateSyncDisplay();
}

function exitSyncMode() {
  isSyncMode = false;
  document.getElementById('sync-controls').style.display = 'none';
  document.getElementById('btn-sync').style.display = 'flex';
  if (subtitles[currentSubIndex]) player.currentTime = subtitles[currentSubIndex].start;
  document.getElementById('explanation-text-1').textContent = 'Sincronización lista. Presiona play para continuar.';
}

function shiftSubtitle(delta) {
  const idx = Math.max(0, Math.min(subtitles.length - 1, currentSubIndex + delta));
  currentSubIndex = idx;
  updateSyncDisplay();
}

function updateSyncDisplay() {
  const sub = subtitles[currentSubIndex];
  if (!sub) return;
  showSubtitle(sub.text);
  document.getElementById('sync-index').textContent = `Subtítulo ${currentSubIndex + 1} / ${subtitles.length}`;
  document.getElementById('sync-text').textContent = sub.text;
}

document.getElementById('btn-sync').addEventListener('click', enterSyncMode);
document.getElementById('btn-sync-done').addEventListener('click', exitSyncMode);
document.getElementById('btn-sub-prev').addEventListener('click', () => shiftSubtitle(-1));
document.getElementById('btn-sub-next').addEventListener('click', () => shiftSubtitle(1));

// ── CARGAR SRT ─────────────────────────────────────────────────────────────
document.getElementById('srt-input').addEventListener('change', e => {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = ev => {
    subtitles = parseSRT(ev.target.result);
    currentSubIndex = -1;
    hideSubtitle();
    document.getElementById('explanation-text-1').textContent = `SRT cargado: ${subtitles.length} subtítulos`;
  };
  reader.readAsText(file);
});

// ── PROGRESO GUARDADO (localStorage) ───────────────────────────────────────
const PROGRESS_STORAGE_KEY = 'english_player_progress_v1';
let currentVideoKey = null;
let currentFolderKey = null;
let pendingResumeTime = null;
let pendingResumeNote = '';
let lastProgressSaveTs = 0;

function readProgressStore() {
  try {
    const raw = localStorage.getItem(PROGRESS_STORAGE_KEY);
    if (!raw) return { folders: {}, videos: {} };
    const parsed = JSON.parse(raw);
    return {
      folders: parsed && typeof parsed.folders === 'object' && parsed.folders ? parsed.folders : {},
      videos: parsed && typeof parsed.videos === 'object' && parsed.videos ? parsed.videos : {}
    };
  } catch {
    return { folders: {}, videos: {} };
  }
}

function writeProgressStore(store) {
  try {
    const trimMap = (obj, maxEntries) => {
      const keys = Object.keys(obj);
      if (keys.length <= maxEntries) return obj;
      keys.sort((a, b) => (obj[b]?.updatedAt || 0) - (obj[a]?.updatedAt || 0));
      const trimmed = {};
      for (const k of keys.slice(0, maxEntries)) trimmed[k] = obj[k];
      return trimmed;
    };
    store.folders = trimMap(store.folders, 60);
    store.videos = trimMap(store.videos, 250);
    localStorage.setItem(PROGRESS_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // Ignorar errores de cuota o modo privado
  }
}

function getSavedVideoTime(videoKey) {
  if (!videoKey) return 0;
  const store = readProgressStore();
  const entry = store.videos[videoKey];
  return entry && typeof entry.time === 'number' && isFinite(entry.time) && entry.time > 0 ? entry.time : 0;
}

function getSavedFolderProgress(folderKey) {
  if (!folderKey) return null;
  const store = readProgressStore();
  return store.folders[folderKey] || null;
}

function saveCurrentProgress(forceTime) {
  if (!currentVideoKey) return;
  if (pendingResumeTime !== null && typeof forceTime !== 'number') return;

  const t = typeof forceTime === 'number' ? forceTime : player.currentTime;
  if (!isFinite(t) || t < 0) return;
  if (typeof forceTime !== 'number' && !player.duration) return;

  const store = readProgressStore();
  const now = Date.now();
  store.videos[currentVideoKey] = {
    time: t,
    duration: isFinite(player.duration) ? player.duration : 0,
    updatedAt: now
  };

  if (currentFolderKey && sagaIndex >= 0 && sagaItems[sagaIndex]) {
    store.folders[currentFolderKey] = {
      lastBaseKey: sagaItems[sagaIndex].baseKey,
      lastIndex: sagaIndex,
      time: t,
      updatedAt: now
    };
  }

  writeProgressStore(store);
}

function applyPendingResumeTime() {
  if (pendingResumeTime === null) return;
  const target = pendingResumeTime;
  const note = pendingResumeNote;
  pendingResumeTime = null;
  pendingResumeNote = '';

  const duration = player.duration;
  if (target > 2 && (!isFinite(duration) || duration <= 0 || target < duration - 2)) {
    player.currentTime = target;
    ctrlCurrent.textContent = formatTime(target);
    if (isFinite(duration) && duration > 0) {
      const pct = (target / duration) * 100;
      ctrlFill.style.width = pct + '%';
      ctrlThumb.style.left = pct + '%';
    }
    if (note) {
      document.getElementById('explanation-text-1').textContent = note;
    }
  }
}

// ── CARGAR VIDEO ───────────────────────────────────────────────────────────
let currentVideoObjectUrl = null;

function setPlayerVideoUrl(url, isObjectUrl = false) {
  if (currentVideoObjectUrl) {
    URL.revokeObjectURL(currentVideoObjectUrl);
    currentVideoObjectUrl = null;
  }
  if (isObjectUrl) {
    currentVideoObjectUrl = url;
  }
  player.src = url;
  ctrlCurrent.textContent = '0:00';
  ctrlDuration.textContent = '0:00';
  ctrlFill.style.width = '0%';
  ctrlThumb.style.left = '0%';
  setPlayIcon(false);
}

function setPlayerVideoFile(file) {
  setPlayerVideoUrl(URL.createObjectURL(file), true);
}

document.getElementById('video-input').addEventListener('change', e => {
  const file = e.target.files[0];
  if (!file) return;
  saveCurrentProgress();
  const { base } = splitFileName(file.name);
  const baseKey = base.trim().toLowerCase();
  const savedTime = getSavedVideoTime(baseKey);

  currentFolderKey = null;
  currentVideoKey = baseKey;
  pendingResumeTime = savedTime > 2 ? savedTime : null;
  pendingResumeNote = savedTime > 2 ? `Progreso restaurado en ${formatTime(savedTime)}` : '';

  setPlayerVideoFile(file);
  currentSubIndex = -1;
  hideSubtitle();
});

// ── MODO SAGA / SERIE (CARPETA LOCAL Y NUBE) ───────────────────────────────
const VIDEO_EXTENSIONS = new Set(['mp4', 'mkv', 'webm', 'mov', 'avi', 'm4v', 'ogv', 'mpeg', 'mpg', 'ts', 'flv', 'wmv', '3gp']);
const SEASON_REGEX = /(?:^|[\s_\-.(\[])s(\d+)(?=[\s_\-.()\[\]eE]|$)/i;

let sagaItems = [];
let sagaIndex = -1;
let sagaHasSeasons = false;
let sagaLoadToken = 0;

const sagaFolderInput = document.getElementById('saga-folder-input');
const sagaBar         = document.getElementById('saga-bar');
const sagaBadge       = document.getElementById('saga-badge');
const sagaCounter     = document.getElementById('saga-counter');
const sagaSelect      = document.getElementById('saga-select');
const sagaMeta        = document.getElementById('saga-meta');
const btnSagaRestart  = document.getElementById('btn-saga-restart');
const btnSagaPrev     = document.getElementById('btn-saga-prev');
const btnSagaNext     = document.getElementById('btn-saga-next');
const btnSagaClear    = document.getElementById('btn-saga-clear');

function splitFileName(fileName) {
  const lastDot = fileName.lastIndexOf('.');
  if (lastDot <= 0) return { base: fileName, ext: '' };
  return {
    base: fileName.slice(0, lastDot),
    ext: fileName.slice(lastDot + 1).toLowerCase()
  };
}

function getFileDirKey(file) {
  const rel = file.webkitRelativePath || file.name;
  const lastSlash = rel.lastIndexOf('/');
  return lastSlash === -1 ? '' : rel.slice(0, lastSlash).toLowerCase();
}

function isVideoFileName(fileName, mimeType = '') {
  const { ext } = splitFileName(fileName);
  if (VIDEO_EXTENSIONS.has(ext)) return true;
  return Boolean(mimeType && mimeType.startsWith('video/'));
}

function isSrtFileName(fileName) {
  const { ext } = splitFileName(fileName);
  return ext === 'srt';
}

function isVideoFile(file) {
  return isVideoFileName(file.name, file.type);
}

function isSrtFile(file) {
  return isSrtFileName(file.name);
}

function formatSeasonTag(seasonNum) {
  if (seasonNum === null || !Number.isFinite(seasonNum)) return '';
  return `S${String(seasonNum).padStart(2, '0')}`;
}

function extractSeasonFromPath(relativePath) {
  if (!relativePath || !relativePath.includes('/')) return null;
  const segments = relativePath.split('/').slice(0, -1);
  // Revisar de la subcarpeta más cercana al archivo hacia afuera
  for (let i = segments.length - 1; i >= 0; i--) {
    const m = segments[i].match(SEASON_REGEX);
    if (m) return parseInt(m[1], 10);
  }
  return null;
}

function parseSagaEntry(baseName, relativePath = '') {
  const trimmed = baseName.trim();
  const parenMatches = trimmed.match(/\(([^)]+)\)/g) || [];
  const hasVariant = parenMatches.length > 0;
  const variantLabel = parenMatches.map(m => m.slice(1, -1).trim()).filter(Boolean).join(' · ');

  // Detectar temporada con S pegada (ej: S02, S11, s01, S02E05) en el nombre o en subcarpetas
  let seasonNum = null;
  let workingName = trimmed;

  const seMatch = trimmed.match(/(?:^|[\s_\-.(\[])s(\d+)\s*e(\d+)(?=[\s_\-.()\[\]]|$)/i);
  let orderNum = Number.POSITIVE_INFINITY;

  if (seMatch) {
    seasonNum = parseInt(seMatch[1], 10);
    orderNum = parseInt(seMatch[2], 10);
  } else {
    const seasonMatch = trimmed.match(SEASON_REGEX);
    if (seasonMatch) {
      seasonNum = parseInt(seasonMatch[1], 10);
      // Quitar el token Sxx para no confundir el número de temporada con el número de episodio
      workingName = trimmed.replace(
        new RegExp(`(^|[\\s_\\-.(\\[])s${seasonMatch[1]}(?=[\\s_\\-.()\\[\\]eE]|$)`, 'i'),
        '$1'
      ).trim();
    } else {
      seasonNum = extractSeasonFromPath(relativePath);
    }

    const withoutTrailingParens = workingName.replace(/(?:\s*\([^)]*\))+\s*$/, '').trim();
    // 1) Número al final (ej: nombre_1, nombre(calidad alta)_1, Nombre Serie Temporada S02 5)
    const trailingMatch = workingName.match(/(?:^|[\s_\-.\)])(\d+)\s*$/);
    if (trailingMatch) {
      orderNum = parseInt(trailingMatch[1], 10);
    } else {
      // 2) Si los paréntesis están al final (ej: nombre_3 (calidad alta)), quitar paréntesis finales y reintentar
      const afterParenMatch = withoutTrailingParens.match(/(?:^|[\s_\-.\)])(\d+)\s*$/);
      if (afterParenMatch) {
        orderNum = parseInt(afterParenMatch[1], 10);
      } else {
        // 3) Respaldo: número pegado al final del título (ej: Shrek2) o al inicio (ej: 01 Nombre)
        const attachedMatch = withoutTrailingParens.match(/(\d+)\s*$/);
        const leadingMatch = workingName.match(/^(\d+)(?:[\s_\-.]|$)/);
        if (attachedMatch) {
          orderNum = parseInt(attachedMatch[1], 10);
        } else if (leadingMatch) {
          orderNum = parseInt(leadingMatch[1], 10);
        }
      }
    }
  }

  const normalizedTitle = trimmed
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[\s_\-.]+/g, ' ')
    .trim()
    .toLowerCase();

  return {
    seasonNum,
    orderNum,
    hasVariant,
    variantLabel,
    normalizedTitle
  };
}

function sortAndGroupEntries(entries) {
  // Orden:
  // 1. Temporada ascendente (S01, S02, ..., S11; los que no tienen temporada van juntos)
  // 2. Número de película/episodio ascendente (1, 2, 3, ..., 10, luego sin número)
  // 3. Dentro del mismo número: primero la versión base (sin paréntesis), luego las versiones con paréntesis
  // 4. Desempate alfabético natural sin distinguir mayúsculas/minúsculas
  entries.sort((a, b) => {
    const sa = a.seasonNum !== null ? a.seasonNum : Number.POSITIVE_INFINITY;
    const sb = b.seasonNum !== null ? b.seasonNum : Number.POSITIVE_INFINITY;
    if (sa !== sb) return sa - sb;
    if (a.orderNum !== b.orderNum) return a.orderNum - b.orderNum;
    if (a.hasVariant !== b.hasVariant) return a.hasVariant ? 1 : -1;
    return a.baseName.localeCompare(b.baseName, undefined, { sensitivity: 'base', numeric: true });
  });

  // Calcular cuántas opciones existen para cada (temporada, número) (ej. Opción 1/2)
  const groupCounts = new Map();
  for (const item of entries) {
    if (Number.isFinite(item.orderNum)) {
      const gKey = `${item.seasonNum ?? 'none'}::${item.orderNum}`;
      groupCounts.set(gKey, (groupCounts.get(gKey) || 0) + 1);
    }
  }
  const groupSeen = new Map();
  for (const item of entries) {
    if (Number.isFinite(item.orderNum)) {
      const gKey = `${item.seasonNum ?? 'none'}::${item.orderNum}`;
      const total = groupCounts.get(gKey) || 1;
      const pos = (groupSeen.get(gKey) || 0) + 1;
      groupSeen.set(gKey, pos);
      item.optionIndex = pos;
      item.optionTotal = total;
    } else {
      item.optionIndex = 1;
      item.optionTotal = 1;
    }
  }

  return entries;
}

function buildSagaPlaylist(fileList) {
  const files = Array.from(fileList || []);
  const srtByDirAndBase = new Map();
  const srtByBase = new Map();
  const videoFiles = [];

  for (const file of files) {
    if (isSrtFile(file)) {
      const { base } = splitFileName(file.name);
      const baseKey = base.trim().toLowerCase();
      const dirKey = getFileDirKey(file);
      srtByDirAndBase.set(`${dirKey}::${baseKey}`, file);
      if (!srtByBase.has(baseKey)) {
        srtByBase.set(baseKey, file);
      }
    } else if (isVideoFile(file)) {
      videoFiles.push(file);
    }
  }

  const entries = videoFiles.map(videoFile => {
    const { base } = splitFileName(videoFile.name);
    const baseKey = base.trim().toLowerCase();
    const dirKey = getFileDirKey(videoFile);
    const srtFile = srtByDirAndBase.get(`${dirKey}::${baseKey}`) || srtByBase.get(baseKey) || null;
    const parsed = parseSagaEntry(base, videoFile.webkitRelativePath || '');

    return {
      source: 'local',
      videoFile,
      srtFile,
      hasSrt: Boolean(srtFile),
      baseName: base,
      baseKey,
      ...parsed
    };
  });

  return sortAndGroupEntries(entries);
}

function buildCloudSagaPlaylist(driveFiles) {
  const srtByDirAndBase = new Map();
  const srtByBase = new Map();
  const videoFiles = [];

  for (const file of driveFiles || []) {
    if (isSrtFileName(file.name)) {
      const { base } = splitFileName(file.name);
      const baseKey = base.trim().toLowerCase();
      const dirKey = (file.dirPath || '').toLowerCase();
      srtByDirAndBase.set(`${dirKey}::${baseKey}`, file);
      if (!srtByBase.has(baseKey)) {
        srtByBase.set(baseKey, file);
      }
    } else if (isVideoFileName(file.name, file.mimeType)) {
      videoFiles.push(file);
    }
  }

  const entries = videoFiles.map(videoFile => {
    const { base } = splitFileName(videoFile.name);
    const baseKey = base.trim().toLowerCase();
    const dirKey = (videoFile.dirPath || '').toLowerCase();
    const matchedSrt = srtByDirAndBase.get(`${dirKey}::${baseKey}`) || srtByBase.get(baseKey) || null;
    const relPath = videoFile.dirPath ? `${videoFile.dirPath}/${videoFile.name}` : videoFile.name;
    const parsed = parseSagaEntry(base, relPath);

    return {
      source: 'drive',
      driveVideoId: videoFile.id,
      driveVideoName: videoFile.name,
      driveSrtId: matchedSrt ? matchedSrt.id : null,
      driveSrtName: matchedSrt ? matchedSrt.name : null,
      hasSrt: Boolean(matchedSrt),
      baseName: base,
      baseKey,
      ...parsed
    };
  });

  return sortAndGroupEntries(entries);
}

function resetPanelsForNewVideo() {
  stopDetection();
  player.pause();
  isWaitingTranslation = false;
  hideLoading();
  hideSubtitle();
  currentSubIndex = -1;

  if (isSyncMode) {
    isSyncMode = false;
    document.getElementById('sync-controls').style.display = 'none';
    document.getElementById('btn-sync').style.display = 'flex';
  }

  document.getElementById('words-list').innerHTML = `
    <div class="word-row placeholder">
      <span class="word-en">—</span>
      <span class="word-sep">:</span>
      <span class="word-es">esperando subtítulo...</span>
    </div>`;
  document.getElementById('t-literal').textContent = '—';
  document.getElementById('t-natural').textContent = '—';
  document.getElementById('alt1-row').style.display = 'none';
  document.getElementById('alt2-row').style.display = 'none';
  document.getElementById('explanation-text-2').textContent = '—';
  document.getElementById('explanation-text-3').textContent = '—';
  document.getElementById('explanation-bar').style.opacity = '1';
}

function renderSagaSelectOptions() {
  sagaSelect.innerHTML = '';
  sagaItems.forEach((item, idx) => {
    const opt = document.createElement('option');
    opt.value = String(idx);
    const seasonTag = item.seasonNum !== null ? `${formatSeasonTag(item.seasonNum)} · ` : '';
    const numTag = Number.isFinite(item.orderNum) ? `#${item.orderNum}` : '—';
    const optionTag = item.optionTotal > 1 ? ` [Opción ${item.optionIndex}/${item.optionTotal}]` : '';
    const srtTag = item.hasSrt ? '' : ' (sin SRT)';
    opt.textContent = `${seasonTag}${numTag} · ${item.baseName}${optionTag}${srtTag}`;
    sagaSelect.appendChild(opt);
  });
}

function updateSagaUI() {
  if (sagaItems.length === 0 || sagaIndex < 0) {
    sagaBar.classList.remove('active');
    sagaBar.hidden = true;
    return;
  }
  const item = sagaItems[sagaIndex];
  sagaBar.hidden = false;
  sagaBar.classList.add('active');
  sagaCounter.textContent = `${sagaIndex + 1} / ${sagaItems.length}`;
  sagaSelect.value = String(sagaIndex);
  btnSagaPrev.disabled = sagaIndex <= 0;
  btnSagaNext.disabled = sagaIndex >= sagaItems.length - 1;

  const metaParts = [];
  if (item.source === 'drive') {
    metaParts.push('☁ Drive');
  }
  if (item.seasonNum !== null) {
    metaParts.push(formatSeasonTag(item.seasonNum));
  }
  if (Number.isFinite(item.orderNum)) {
    metaParts.push(sagaHasSeasons ? `Ep ${item.orderNum}` : `Peli ${item.orderNum}`);
  }
  if (item.optionTotal > 1) {
    metaParts.push(`Opción ${item.optionIndex}/${item.optionTotal}`);
  }
  if (item.variantLabel) {
    metaParts.push(item.variantLabel);
  }
  if (!item.hasSrt) {
    metaParts.push('Sin SRT coincidente');
    sagaMeta.classList.add('missing-srt');
  } else {
    sagaMeta.classList.remove('missing-srt');
  }
  sagaMeta.textContent = metaParts.join(' · ');
}

function activatePlaylist(playlist, folderName, sourceLabel) {
  sagaHasSeasons = playlist.some(item => item.seasonNum !== null);
  const typeTag = sagaHasSeasons ? 'SERIE' : 'SAGA';
  sagaBadge.textContent = sourceLabel ? `${sourceLabel} ${typeTag}: ${folderName}` : `${typeTag}: ${folderName}`;

  currentFolderKey = folderName.trim().toLowerCase();
  sagaItems = playlist;
  renderSagaSelectOptions();

  // Restaurar último episodio/película y minuto guardado para esta carpeta
  const savedFolder = getSavedFolderProgress(currentFolderKey);
  let startIdx = 0;
  let resumeTime;
  if (savedFolder) {
    const byName = savedFolder.lastBaseKey
      ? playlist.findIndex(item => item.baseKey === savedFolder.lastBaseKey)
      : -1;
    if (byName !== -1) {
      startIdx = byName;
    } else if (typeof savedFolder.lastIndex === 'number' && savedFolder.lastIndex >= 0 && savedFolder.lastIndex < playlist.length) {
      startIdx = savedFolder.lastIndex;
    }
    const perVideoTime = getSavedVideoTime(playlist[startIdx].baseKey);
    resumeTime = perVideoTime > 2 ? perVideoTime : (savedFolder.time || 0);
  }

  loadSagaItem(startIdx, { resumeTime, skipSavePrevious: true });
}

async function loadSagaItem(index, options = {}) {
  if (index < 0 || index >= sagaItems.length) return;
  if (!options.skipSavePrevious) {
    saveCurrentProgress();
  }

  const token = ++sagaLoadToken;
  sagaIndex = index;
  const item = sagaItems[sagaIndex];

  const savedTime = typeof options.resumeTime === 'number'
    ? options.resumeTime
    : getSavedVideoTime(item.baseKey);
  const willResume = savedTime > 2;

  pendingResumeTime = willResume ? savedTime : null;
  pendingResumeNote = '';
  currentVideoKey = item.baseKey;

  resetPanelsForNewVideo();
  subtitles = [];
  updateSagaUI();

  // Registrar el capítulo actual en el progreso de la carpeta de inmediato
  if (currentFolderKey) {
    const store = readProgressStore();
    store.folders[currentFolderKey] = {
      lastBaseKey: item.baseKey,
      lastIndex: sagaIndex,
      time: willResume ? savedTime : 0,
      updatedAt: Date.now()
    };
    writeProgressStore(store);
  }

  const modeLabel = sagaHasSeasons ? 'Serie' : 'Saga';
  const resumeSuffix = willResume ? ` · Retomado en ${formatTime(savedTime)}` : '';

  if (item.source === 'drive') {
    document.getElementById('explanation-text-1').textContent =
      `☁ Cargando desde Google Drive: ${item.baseName}...`;

    try {
      if (!window.CloudDrive) {
        throw new Error('Módulo de Google Drive no disponible');
      }
      const streamPromise = window.CloudDrive.createStreamUrl(item.driveVideoId);
      const srtPromise = item.driveSrtId
        ? window.CloudDrive.fetchSrtText(item.driveSrtId)
        : Promise.resolve(null);

      const [streamResult, srtText] = await Promise.all([streamPromise, srtPromise]);
      if (token !== sagaLoadToken) return;

      const streamUrl = typeof streamResult === 'string' ? streamResult : streamResult.url;
      const isObjUrl = typeof streamResult === 'object' && Boolean(streamResult?.isObjectUrl);
      setPlayerVideoUrl(streamUrl, isObjUrl);

      if (srtText !== null) {
        subtitles = parseSRT(srtText);
        currentSubIndex = -1;
        document.getElementById('explanation-text-1').textContent =
          `☁ ${modeLabel} (${sagaIndex + 1}/${sagaItems.length}): ${item.baseName}${resumeSuffix} — ${subtitles.length} subtítulos cargados`;
      } else {
        document.getElementById('explanation-text-1').textContent =
          `☁ ${modeLabel} (${sagaIndex + 1}/${sagaItems.length}): ${item.baseName}${resumeSuffix} — No se encontró un archivo .srt con el mismo nombre`;
      }
    } catch (err) {
      if (token !== sagaLoadToken) return;
      console.error('Error cargando video desde Google Drive:', err);
      document.getElementById('explanation-text-1').textContent =
        `Error al cargar desde Google Drive: ${err.message || 'verifica tu conexión o vuelve a iniciar sesión en Nube.'}`;
    }
    return;
  }

  setPlayerVideoFile(item.videoFile);

  if (item.srtFile) {
    const reader = new FileReader();
    reader.onload = ev => {
      if (token !== sagaLoadToken) return;
      subtitles = parseSRT(ev.target.result);
      currentSubIndex = -1;
      document.getElementById('explanation-text-1').textContent =
        `${modeLabel} (${sagaIndex + 1}/${sagaItems.length}): ${item.baseName}${resumeSuffix} — ${subtitles.length} subtítulos cargados`;
    };
    reader.readAsText(item.srtFile);
  } else {
    document.getElementById('explanation-text-1').textContent =
      `${modeLabel} (${sagaIndex + 1}/${sagaItems.length}): ${item.baseName}${resumeSuffix} — No se encontró un archivo .srt con el mismo nombre`;
  }
}

sagaFolderInput.addEventListener('change', e => {
  const files = e.target.files;
  if (!files || files.length === 0) return;

  saveCurrentProgress();

  const playlist = buildSagaPlaylist(files);
  if (playlist.length === 0) {
    document.getElementById('explanation-text-1').textContent =
      'No se encontraron archivos de video en la carpeta seleccionada.';
    return;
  }

  const firstRel = files[0].webkitRelativePath || '';
  const folderName = firstRel.includes('/') ? firstRel.split('/')[0] : 'LISTA';
  activatePlaylist(playlist, folderName, '');
});

btnSagaRestart.addEventListener('click', () => {
  pendingResumeTime = null;
  player.currentTime = 0;
  ctrlCurrent.textContent = '0:00';
  ctrlFill.style.width = '0%';
  ctrlThumb.style.left = '0%';
  currentSubIndex = -1;
  hideSubtitle();
  saveCurrentProgress(0);
});

btnSagaPrev.addEventListener('click', () => {
  if (sagaIndex > 0) loadSagaItem(sagaIndex - 1);
});

btnSagaNext.addEventListener('click', () => {
  if (sagaIndex < sagaItems.length - 1) loadSagaItem(sagaIndex + 1);
});

sagaSelect.addEventListener('change', e => {
  const idx = parseInt(e.target.value, 10);
  if (!Number.isNaN(idx)) loadSagaItem(idx);
});

btnSagaClear.addEventListener('click', () => {
  saveCurrentProgress();
  sagaItems = [];
  sagaIndex = -1;
  sagaHasSeasons = false;
  currentFolderKey = null;
  sagaFolderInput.value = '';
  sagaSelect.innerHTML = '';
  sagaBar.classList.remove('active');
  sagaBar.hidden = true;
});

// ── PUENTE PARA MÓDULO GOOGLE DRIVE (drive.js) ─────────────────────────────
window.EnglishApp = {
  splitFileName,
  isVideoFileName,
  isSrtFileName,
  formatTime,

  loadCloudPlaylist({ folderName, files }) {
    saveCurrentProgress();
    const playlist = buildCloudSagaPlaylist(files);
    if (playlist.length === 0) {
      return { ok: false, count: 0 };
    }
    activatePlaylist(playlist, folderName || 'Drive', '☁');
    return { ok: true, count: playlist.length };
  },

  async loadCloudSingleVideo({ id, name, srtId, srtName }) {
    saveCurrentProgress();
    const token = ++sagaLoadToken;
    const { base } = splitFileName(name);
    const baseKey = base.trim().toLowerCase();
    const savedTime = getSavedVideoTime(baseKey);
    const willResume = savedTime > 2;

    currentFolderKey = null;
    currentVideoKey = baseKey;
    pendingResumeTime = willResume ? savedTime : null;
    pendingResumeNote = '';

    resetPanelsForNewVideo();
    if (srtId) subtitles = [];

    document.getElementById('explanation-text-1').textContent =
      `☁ Cargando video desde Google Drive: ${base}...`;

    try {
      const streamPromise = window.CloudDrive.createStreamUrl(id);
      const srtPromise = srtId ? window.CloudDrive.fetchSrtText(srtId) : Promise.resolve(null);
      const [streamResult, srtText] = await Promise.all([streamPromise, srtPromise]);
      if (token !== sagaLoadToken) return;

      const streamUrl = typeof streamResult === 'string' ? streamResult : streamResult.url;
      const isObjUrl = typeof streamResult === 'object' && Boolean(streamResult?.isObjectUrl);
      setPlayerVideoUrl(streamUrl, isObjUrl);
      const resumeSuffix = willResume ? ` · Retomado en ${formatTime(savedTime)}` : '';

      if (srtText !== null) {
        subtitles = parseSRT(srtText);
        currentSubIndex = -1;
        document.getElementById('explanation-text-1').textContent =
          `☁ Video Drive: ${base}${resumeSuffix} — SRT automático (${srtName}): ${subtitles.length} subtítulos`;
      } else {
        document.getElementById('explanation-text-1').textContent =
          `☁ Video Drive cargado: ${base}${resumeSuffix}${subtitles.length ? ` (${subtitles.length} subtítulos activos)` : ' — puedes elegir un .srt desde Nube o local'}`;
      }
    } catch (err) {
      if (token !== sagaLoadToken) return;
      console.error('Error cargando video individual desde Drive:', err);
      document.getElementById('explanation-text-1').textContent =
        `Error al cargar video desde Google Drive: ${err.message || 'intenta de nuevo.'}`;
    }
  },

  loadCloudSingleSrt({ name, text }) {
    subtitles = parseSRT(text);
    currentSubIndex = -1;
    hideSubtitle();
    document.getElementById('explanation-text-1').textContent =
      `☁ SRT cargado desde Drive (${name}): ${subtitles.length} subtítulos`;
  }
};

// ── TECLADO ────────────────────────────────────────────────────────────────
document.addEventListener('keydown', e => {
  const cloudModal = document.getElementById('cloud-modal');
  if (cloudModal && cloudModal.classList.contains('open')) return;
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
  if (isSyncMode) return;
  if (e.repeat) return;
  switch (e.code) {
    case 'Space':
      e.preventDefault();
      player.paused ? player.play() : player.pause();
      break;
    case 'ArrowLeft':
      e.preventDefault();
      seekVideo(-10);
      break;
    case 'ArrowRight':
      e.preventDefault();
      seekVideo(10);
      break;
  }
});
