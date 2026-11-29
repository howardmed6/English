import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js';
import {
  getAuth,
  signInWithPopup,
  GoogleAuthProvider,
  onAuthStateChanged
} from 'https://www.gstatic.com/firebasejs/11.6.1/firebase-auth.js';

const SCOPES = [
  'https://www.googleapis.com/auth/drive.readonly'
];

const FOLDER_MIME = 'application/vnd.google-apps.folder';
const SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';
const MAX_FOLDER_SCAN_DEPTH = 3;

let auth = null;
let provider = null;
let initPromise = null;
let isSigningIn = false;
// Cache the OAuth access token in memory ONLY (never localStorage/sessionStorage)
let cachedAccessToken = null;
let currentUser = null;

// Cloud source mode & picker state
let isCloudMode = false;
let pickerMode = 'folder'; // 'video' | 'srt' | 'folder'
let rootMode = 'my';       // 'my' | 'shared'
let breadcrumbs = [{ id: 'root', name: 'Mi Unidad' }];
let currentEntries = [];
let searchQuery = '';

// DOM elements
const btnCloud           = document.getElementById('btn-cloud');
const localSourceGroup   = document.getElementById('local-source-group');
const cloudSourceGroup   = document.getElementById('cloud-source-group');
const btnCloudPickVideo  = document.getElementById('btn-cloud-pick-video');
const btnCloudPickSrt    = document.getElementById('btn-cloud-pick-srt');
const btnCloudPickFolder = document.getElementById('btn-cloud-pick-folder');

const cloudModal        = document.getElementById('cloud-modal');
const cloudModalTitle   = document.getElementById('cloud-modal-title');
const btnCloudClose     = document.getElementById('btn-cloud-close');
const btnCloudLogout    = document.getElementById('btn-cloud-logout');
const cloudUserEmail    = document.getElementById('cloud-user-email');
const cloudAuthView     = document.getElementById('cloud-auth-view');
const cloudAuthError    = document.getElementById('cloud-auth-error');
const btnGoogleSignIn   = document.getElementById('btn-google-signin');
const cloudBrowserView  = document.getElementById('cloud-browser-view');
const tabDriveMy        = document.getElementById('tab-drive-my');
const tabDriveShared    = document.getElementById('tab-drive-shared');
const cloudSearchForm   = document.getElementById('cloud-search-form');
const cloudSearchInput  = document.getElementById('cloud-search-input');
const cloudBreadcrumbs  = document.getElementById('cloud-breadcrumbs');
const btnCloudUseFolder = document.getElementById('btn-cloud-use-folder');
const cloudStatus       = document.getElementById('cloud-status');
const cloudList         = document.getElementById('cloud-list');

function normalizeDriveFile(raw) {
  if (raw.mimeType === SHORTCUT_MIME && raw.shortcutDetails?.targetId) {
    return {
      ...raw,
      id: raw.shortcutDetails.targetId,
      mimeType: raw.shortcutDetails.targetMimeType || raw.mimeType
    };
  }
  return raw;
}

function setCloudMode(enabled) {
  isCloudMode = Boolean(enabled);
  localSourceGroup.style.display = isCloudMode ? 'none' : 'flex';
  cloudSourceGroup.style.display = isCloudMode ? 'flex' : 'none';
  btnCloud.classList.toggle('active-mode', isCloudMode);
  btnCloud.textContent = isCloudMode ? '☁ Nube ✓' : '☁ Nube';
}

function updateModalModeUI() {
  if (pickerMode === 'video') {
    cloudModalTitle.textContent = 'Google Drive — Elegir Video';
    cloudSearchInput.placeholder = 'Buscar video o carpeta...';
    btnCloudUseFolder.style.display = 'none';
  } else if (pickerMode === 'srt') {
    cloudModalTitle.textContent = 'Google Drive — Elegir SRT';
    cloudSearchInput.placeholder = 'Buscar archivo .srt o carpeta...';
    btnCloudUseFolder.style.display = 'none';
  } else {
    cloudModalTitle.textContent = 'Google Drive — Elegir Carpeta (Saga / Serie)';
    cloudSearchInput.placeholder = 'Buscar carpeta, video o .srt...';
    btnCloudUseFolder.style.display = 'inline-flex';
  }
}

async function ensureFirebaseInit() {
  if (auth) return auth;
  if (!initPromise) {
    initPromise = (async () => {
      let res = await fetch('/api/firebase-config');
      if (!res.ok) {
        res = await fetch('/firebase-applet-config.json');
      }
      if (!res.ok) throw new Error('No se pudo cargar la configuración de autenticación.');
      const rawConfig = await res.json();
      const firebaseConfig = {
        apiKey: rawConfig.apiKey,
        authDomain: rawConfig.authDomain,
        projectId: rawConfig.projectId,
        storageBucket: rawConfig.storageBucket,
        messagingSenderId: rawConfig.messagingSenderId,
        appId: rawConfig.appId
      };
      const app = initializeApp(firebaseConfig);
      auth = getAuth(app);
      provider = new GoogleAuthProvider();
      SCOPES.forEach(scope => provider.addScope(scope));

      onAuthStateChanged(auth, user => {
        currentUser = user;
        if (user) {
          if (cachedAccessToken) {
            updateAuthUI(true);
          } else if (!isSigningIn) {
            cachedAccessToken = null;
            updateAuthUI(false);
          }
        } else {
          cachedAccessToken = null;
          updateAuthUI(false);
        }
      });

      return auth;
    })().catch(err => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

function updateAuthUI(isAuthenticated) {
  if (isAuthenticated && cachedAccessToken) {
    cloudAuthView.style.display = 'none';
    cloudBrowserView.style.display = 'flex';
    btnCloudLogout.style.display = 'inline-flex';
    if (currentUser?.email) {
      cloudUserEmail.textContent = currentUser.email;
      cloudUserEmail.style.display = 'inline-block';
    }
  } else {
    cloudAuthView.style.display = 'flex';
    cloudBrowserView.style.display = 'none';
    btnCloudLogout.style.display = 'none';
    cloudUserEmail.style.display = 'none';
  }
}

function showAuthError(msg) {
  if (!msg) {
    cloudAuthError.style.display = 'none';
    cloudAuthError.textContent = '';
    return;
  }
  cloudAuthError.textContent = msg;
  cloudAuthError.style.display = 'block';
}

function setStatus(msg, isError = false) {
  if (!msg) {
    cloudStatus.classList.remove('visible', 'error');
    cloudStatus.textContent = '';
    return;
  }
  cloudStatus.textContent = msg;
  cloudStatus.classList.add('visible');
  cloudStatus.classList.toggle('error', isError);
}

function openCloudModal(mode = pickerMode) {
  pickerMode = mode;
  updateModalModeUI();
  cloudModal.hidden = false;
  cloudModal.classList.add('open');
  cloudModal.setAttribute('aria-hidden', 'false');
  showAuthError('');
  ensureFirebaseInit()
    .then(() => {
      if (cachedAccessToken) {
        updateAuthUI(true);
        loadCurrentView();
      } else {
        updateAuthUI(false);
      }
    })
    .catch(err => {
      updateAuthUI(false);
      showAuthError(err.message || 'Error al inicializar Google Drive.');
    });
}

function closeCloudModal() {
  cloudModal.classList.remove('open');
  cloudModal.setAttribute('aria-hidden', 'true');
  cloudModal.hidden = true;
}

function handleAuthExpired(message = 'Tu sesión de Google expiró. Vuelve a iniciar sesión para continuar.') {
  cachedAccessToken = null;
  updateAuthUI(false);
  showAuthError(message);
  openCloudModal(pickerMode);
}

async function driveFetchJson(url) {
  if (!cachedAccessToken) {
    handleAuthExpired();
    throw new Error('Debes iniciar sesión en Google Drive.');
  }
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${cachedAccessToken}` }
  });
  if (res.status === 401) {
    handleAuthExpired();
    throw new Error('Sesión de Google expirada.');
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Error de Google Drive (${res.status})${errText ? ': ' + errText.slice(0, 120) : ''}`);
  }
  return res.json();
}

async function listDriveQuery(q, orderBy = 'folder,name_natural') {
  const allFiles = [];
  let pageToken = '';
  let pages = 0;

  do {
    const params = new URLSearchParams({
      q,
      fields: 'nextPageToken,files(id,name,mimeType,size,shortcutDetails)',
      pageSize: '200',
      orderBy,
      includeItemsFromAllDrives: 'true',
      supportsAllDrives: 'true'
    });
    if (pageToken) params.set('pageToken', pageToken);

    const data = await driveFetchJson(`https://www.googleapis.com/drive/v3/files?${params.toString()}`);
    if (Array.isArray(data.files)) {
      allFiles.push(...data.files.map(normalizeDriveFile));
    }
    pageToken = data.nextPageToken || '';
    pages++;
  } while (pageToken && pages < 10);

  return allFiles;
}

function formatFileSize(bytesStr) {
  const bytes = Number(bytesStr);
  if (!isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 ** 3) return `${(bytes / (1024 ** 3)).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / (1024 ** 2)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

function isRelevantDriveItem(file) {
  if (file.mimeType === FOLDER_MIME) return true;
  const isVideo = Boolean(window.EnglishApp?.isVideoFileName(file.name, file.mimeType));
  const isSrt = Boolean(window.EnglishApp?.isSrtFileName(file.name));
  if (pickerMode === 'video') return isVideo;
  if (pickerMode === 'srt') return isSrt;
  return isVideo || isSrt;
}

function renderBreadcrumbs() {
  cloudBreadcrumbs.innerHTML = '';

  if (searchQuery) {
    const span = document.createElement('span');
    span.textContent = `Resultados para "${searchQuery}"`;
    cloudBreadcrumbs.appendChild(span);

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'cloud-crumb-btn';
    clearBtn.textContent = '(Limpiar búsqueda)';
    clearBtn.addEventListener('click', () => {
      searchQuery = '';
      cloudSearchInput.value = '';
      loadCurrentView();
    });
    cloudBreadcrumbs.appendChild(clearBtn);
    btnCloudUseFolder.disabled = true;
    return;
  }

  breadcrumbs.forEach((crumb, idx) => {
    if (idx > 0) {
      const sep = document.createElement('span');
      sep.className = 'cloud-crumb-sep';
      sep.textContent = '/';
      cloudBreadcrumbs.appendChild(sep);
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cloud-crumb-btn';
    btn.textContent = crumb.name;
    btn.addEventListener('click', () => {
      breadcrumbs = breadcrumbs.slice(0, idx + 1);
      loadCurrentView();
    });
    cloudBreadcrumbs.appendChild(btn);
  });

  const currentFolder = breadcrumbs[breadcrumbs.length - 1];
  const isSharedRoot = rootMode === 'shared' && currentFolder.id === 'shared-root';
  btnCloudUseFolder.disabled = isSharedRoot;
}

function findMatchingSrtInList(videoFile, entries) {
  if (!window.EnglishApp) return null;
  const targetBase = window.EnglishApp.splitFileName(videoFile.name).base.trim().toLowerCase();
  for (const f of entries) {
    if (f.mimeType === FOLDER_MIME) continue;
    if (!window.EnglishApp.isSrtFileName(f.name)) continue;
    const base = window.EnglishApp.splitFileName(f.name).base.trim().toLowerCase();
    if (base === targetBase) return f;
  }
  return null;
}

function renderDriveEntries(entries) {
  cloudList.innerHTML = '';
  const visible = entries.filter(isRelevantDriveItem);

  if (visible.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'cloud-empty';
    if (pickerMode === 'video') {
      empty.textContent = 'No hay carpetas ni videos aquí. Abre otra carpeta o usa el buscador.';
    } else if (pickerMode === 'srt') {
      empty.textContent = 'No hay carpetas ni archivos .srt aquí. Abre otra carpeta o usa el buscador.';
    } else {
      empty.textContent = searchQuery
        ? 'No se encontraron carpetas, videos ni archivos .srt con esa búsqueda.'
        : 'Esta carpeta no contiene subcarpetas, videos ni archivos .srt.';
    }
    cloudList.appendChild(empty);
    return;
  }

  visible.forEach(file => {
    const isFolder = file.mimeType === FOLDER_MIME;
    const isSrt = !isFolder && window.EnglishApp.isSrtFileName(file.name);
    const isVideo = !isFolder && !isSrt;

    const row = document.createElement('div');
    row.className = 'cloud-item';

    const icon = document.createElement('span');
    icon.className = 'cloud-item-icon';
    icon.textContent = isFolder ? '📁' : isVideo ? '🎬' : '💬';

    const info = document.createElement('div');
    info.className = 'cloud-item-info';

    const nameEl = document.createElement('div');
    nameEl.className = 'cloud-item-name';
    nameEl.textContent = file.name;

    const subEl = document.createElement('div');
    subEl.className = 'cloud-item-sub';
    if (isFolder) {
      subEl.textContent = 'Carpeta';
    } else if (isVideo) {
      const matchedSrt = findMatchingSrtInList(file, entries);
      const sizeTxt = formatFileSize(file.size);
      subEl.textContent = [
        'Video',
        sizeTxt,
        matchedSrt ? '✓ SRT coincidente encontrado' : ''
      ].filter(Boolean).join(' · ');
    } else {
      subEl.textContent = ['Subtítulos SRT', formatFileSize(file.size)].filter(Boolean).join(' · ');
    }

    info.appendChild(nameEl);
    info.appendChild(subEl);

    const actions = document.createElement('div');
    actions.className = 'cloud-item-actions';

    if (isFolder) {
      if (pickerMode === 'folder') {
        const btnUse = document.createElement('button');
        btnUse.type = 'button';
        btnUse.className = 'btn-cloud-row primary';
        btnUse.textContent = '▶ Usar carpeta';
        btnUse.addEventListener('click', ev => {
          ev.stopPropagation();
          loadDriveFolderAsPlaylist(file.id, file.name);
        });
        actions.appendChild(btnUse);
      }

      const btnOpen = document.createElement('button');
      btnOpen.type = 'button';
      btnOpen.className = 'btn-cloud-row';
      btnOpen.textContent = 'Abrir';
      btnOpen.addEventListener('click', ev => {
        ev.stopPropagation();
        enterFolder(file.id, file.name);
      });
      actions.appendChild(btnOpen);

      row.addEventListener('click', () => enterFolder(file.id, file.name));
    } else if (isVideo) {
      const btnPlay = document.createElement('button');
      btnPlay.type = 'button';
      btnPlay.className = 'btn-cloud-row primary';
      btnPlay.textContent = '▶ Elegir video';
      const handlePlay = () => {
        const matchedSrt = findMatchingSrtInList(file, entries);
        btnCloudPickVideo.textContent = `🎬 ${file.name}`;
        btnCloudPickVideo.title = file.name;
        if (matchedSrt) {
          btnCloudPickSrt.textContent = `💬 ${matchedSrt.name}`;
          btnCloudPickSrt.title = matchedSrt.name;
        }
        closeCloudModal();
        window.EnglishApp.loadCloudSingleVideo({
          id: file.id,
          name: file.name,
          srtId: matchedSrt ? matchedSrt.id : null,
          srtName: matchedSrt ? matchedSrt.name : null
        });
      };
      btnPlay.addEventListener('click', ev => {
        ev.stopPropagation();
        handlePlay();
      });
      actions.appendChild(btnPlay);
      row.addEventListener('click', handlePlay);
    } else {
      const btnLoadSrt = document.createElement('button');
      btnLoadSrt.type = 'button';
      btnLoadSrt.className = 'btn-cloud-row primary';
      btnLoadSrt.textContent = '✓ Elegir SRT';
      const handleSrt = async () => {
        try {
          setStatus(`Descargando ${file.name}...`);
          const text = await fetchSrtText(file.id);
          setStatus('');
          btnCloudPickSrt.textContent = `💬 ${file.name}`;
          btnCloudPickSrt.title = file.name;
          closeCloudModal();
          window.EnglishApp.loadCloudSingleSrt({ id: file.id, name: file.name, text });
        } catch (err) {
          setStatus(err.message || 'No se pudo cargar el archivo SRT.', true);
        }
      };
      btnLoadSrt.addEventListener('click', ev => {
        ev.stopPropagation();
        handleSrt();
      });
      actions.appendChild(btnLoadSrt);
      row.addEventListener('click', handleSrt);
    }

    row.appendChild(icon);
    row.appendChild(info);
    row.appendChild(actions);
    cloudList.appendChild(row);
  });
}

function enterFolder(folderId, folderName) {
  searchQuery = '';
  cloudSearchInput.value = '';
  breadcrumbs.push({ id: folderId, name: folderName });
  loadCurrentView();
}

async function loadCurrentView() {
  renderBreadcrumbs();
  setStatus('Cargando archivos de Google Drive...');
  cloudList.innerHTML = '';

  try {
    let q;
    if (searchQuery) {
      const escaped = searchQuery.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
      q = `name contains '${escaped}' and trashed = false`;
    } else {
      const current = breadcrumbs[breadcrumbs.length - 1];
      if (rootMode === 'shared' && current.id === 'shared-root') {
        q = `sharedWithMe = true and trashed = false`;
      } else {
        q = `'${current.id}' in parents and trashed = false`;
      }
    }

    const files = await listDriveQuery(q);
    currentEntries = files;
    setStatus('');
    renderDriveEntries(files);
  } catch (err) {
    setStatus(err.message || 'Error al listar Google Drive.', true);
  }
}

async function scanDriveFolderRecursive(folderId, folderPath, depth = 0) {
  const children = await listDriveQuery(`'${folderId}' in parents and trashed = false`);
  const collected = [];
  const subfolders = [];

  for (const item of children) {
    if (item.mimeType === FOLDER_MIME) {
      if (depth < MAX_FOLDER_SCAN_DEPTH) {
        subfolders.push(item);
      }
    } else if (
      window.EnglishApp.isVideoFileName(item.name, item.mimeType) ||
      window.EnglishApp.isSrtFileName(item.name)
    ) {
      collected.push({
        id: item.id,
        name: item.name,
        mimeType: item.mimeType,
        size: item.size,
        dirPath: folderPath
      });
    }
  }

  for (const sub of subfolders) {
    const subPath = folderPath ? `${folderPath}/${sub.name}` : sub.name;
    const nested = await scanDriveFolderRecursive(sub.id, subPath, depth + 1);
    collected.push(...nested);
  }

  return collected;
}

async function loadDriveFolderAsPlaylist(folderId, folderName) {
  setStatus(`Escaneando carpeta "${folderName}" y subcarpetas...`);
  btnCloudUseFolder.disabled = true;

  try {
    const collected = await scanDriveFolderRecursive(folderId, folderName, 0);
    const result = window.EnglishApp.loadCloudPlaylist({
      folderId,
      folderName,
      files: collected
    });

    if (!result.ok) {
      setStatus(`No se encontraron videos dentro de "${folderName}".`, true);
      renderBreadcrumbs();
      return;
    }

    btnCloudPickFolder.textContent = `📁 ${folderName}`;
    btnCloudPickFolder.title = folderName;
    setStatus('');
    closeCloudModal();
  } catch (err) {
    setStatus(err.message || 'Error al escanear la carpeta en Google Drive.', true);
    renderBreadcrumbs();
  }
}

async function createStreamUrl(fileId) {
  if (!cachedAccessToken) {
    handleAuthExpired();
    throw new Error('Inicia sesión en Google Drive para reproducir el video.');
  }
  const res = await fetch('/api/drive/stream-session', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cachedAccessToken}`
    },
    body: JSON.stringify({ fileId })
  });
  if (res.status === 401) {
    handleAuthExpired();
    throw new Error('Sesión de Google expirada.');
  }
  if (res.ok) {
    const data = await res.json();
    return { url: data.streamUrl, isObjectUrl: false };
  }
  // En hosting estático (sin Express) no existe /api/drive/stream-session: descargar blob con Bearer token
  if (res.status === 404 || res.status === 405) {
    const driveRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`,
      {
        headers: { Authorization: `Bearer ${cachedAccessToken}` }
      }
    );
    if (driveRes.status === 401) {
      handleAuthExpired();
      throw new Error('Sesión de Google expirada.');
    }
    if (!driveRes.ok) {
      throw new Error(`No se pudo descargar el video desde Google Drive (${driveRes.status}).`);
    }
    const blob = await driveRes.blob();
    return { url: URL.createObjectURL(blob), isObjectUrl: true };
  }
  throw new Error(`No se pudo iniciar el streaming (${res.status}).`);
}

async function fetchSrtText(fileId) {
  if (!cachedAccessToken) {
    handleAuthExpired();
    throw new Error('Inicia sesión en Google Drive para cargar los subtítulos.');
  }
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`,
    {
      headers: { Authorization: `Bearer ${cachedAccessToken}` }
    }
  );
  if (res.status === 401) {
    handleAuthExpired();
    throw new Error('Sesión de Google expirada.');
  }
  if (!res.ok) {
    throw new Error(`No se pudo descargar el archivo SRT (${res.status}).`);
  }
  return res.text();
}

// Exponer utilidades para app.js
window.CloudDrive = {
  createStreamUrl,
  fetchSrtText,
  openCloudModal,
  handleAuthExpired
};

// ── EVENTOS UI ─────────────────────────────────────────────────────────────
btnCloud.addEventListener('click', () => {
  setCloudMode(!isCloudMode);
  if (isCloudMode && !cachedAccessToken) {
    openCloudModal('video');
  }
});

btnCloudPickVideo.addEventListener('click', () => openCloudModal('video'));
btnCloudPickSrt.addEventListener('click', () => openCloudModal('srt'));
btnCloudPickFolder.addEventListener('click', () => openCloudModal('folder'));

btnCloudClose.addEventListener('click', closeCloudModal);

cloudModal.addEventListener('click', e => {
  if (e.target === cloudModal) closeCloudModal();
});

document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && cloudModal.classList.contains('open')) {
    closeCloudModal();
  }
});

btnGoogleSignIn.addEventListener('click', async () => {
  showAuthError('');
  btnGoogleSignIn.disabled = true;
  try {
    await ensureFirebaseInit();
    isSigningIn = true;
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('No se recibió el token de acceso de Google.');
    }
    cachedAccessToken = credential.accessToken;
    currentUser = result.user;
    updateAuthUI(true);
    loadCurrentView();
  } catch (err) {
    console.error('Google Sign-In error:', err);
    if (err?.code === 'auth/popup-closed-by-user') {
      showAuthError('Inicio de sesión cancelado.');
    } else if (err?.code === 'auth/popup-blocked') {
      showAuthError('El navegador bloqueó la ventana emergente. Permite popups e intenta de nuevo.');
    } else if (err?.code === 'auth/unauthorized-domain') {
      showAuthError(`Este dominio (${window.location.hostname}) no está autorizado en Firebase Auth. Agrégalo en Firebase Console > Authentication > Settings > Authorized domains.`);
    } else {
      showAuthError(err?.message || 'Error al iniciar sesión con Google.');
    }
  } finally {
    isSigningIn = false;
    btnGoogleSignIn.disabled = false;
  }
});

btnCloudLogout.addEventListener('click', async () => {
  try {
    if (auth) await auth.signOut();
  } finally {
    cachedAccessToken = null;
    currentUser = null;
    currentEntries = [];
    searchQuery = '';
    cloudSearchInput.value = '';
    breadcrumbs = [{ id: 'root', name: 'Mi Unidad' }];
    rootMode = 'my';
    btnCloudPickVideo.textContent = '☁ Elegir video';
    btnCloudPickSrt.textContent = '☁ Elegir SRT';
    btnCloudPickFolder.textContent = '☁ Elegir carpeta';
    updateAuthUI(false);
  }
});

tabDriveMy.addEventListener('click', () => {
  rootMode = 'my';
  searchQuery = '';
  cloudSearchInput.value = '';
  breadcrumbs = [{ id: 'root', name: 'Mi Unidad' }];
  tabDriveMy.classList.add('active');
  tabDriveShared.classList.remove('active');
  loadCurrentView();
});

tabDriveShared.addEventListener('click', () => {
  rootMode = 'shared';
  searchQuery = '';
  cloudSearchInput.value = '';
  breadcrumbs = [{ id: 'shared-root', name: 'Compartidos' }];
  tabDriveShared.classList.add('active');
  tabDriveMy.classList.remove('active');
  loadCurrentView();
});

cloudSearchForm.addEventListener('submit', e => {
  e.preventDefault();
  searchQuery = cloudSearchInput.value.trim();
  loadCurrentView();
});

btnCloudUseFolder.addEventListener('click', () => {
  const current = breadcrumbs[breadcrumbs.length - 1];
  if (!current || (rootMode === 'shared' && current.id === 'shared-root')) return;
  loadDriveFolderAsPlaylist(current.id, current.name);
});
