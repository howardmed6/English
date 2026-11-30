const MAX_WORDS = 100;
const MAX_BATCH_SIZE = 10;
const GEMINI_MODEL = 'gemini-3.1-flash-lite';

// Rutas Vertex AI en orden de preferencia (si alguna devuelve 404 en el proyecto, pasa a la siguiente)
const VERTEX_CANDIDATES = [
  { location: 'global', model: 'gemini-3.1-flash-lite', useThinkingLevel: true },
  { location: 'us-central1', model: 'gemini-3.1-flash-lite', useThinkingLevel: true },
  { location: 'us-central1', model: 'gemini-2.5-flash-lite', useThinkingLevel: false }
];

let cachedVertexToken = null;
let cachedVertexTokenExp = 0;
let workingVertexIndex = 0;

const UNIFIED_SINGLE_PROMPT = `Eres un profesor de ingles para hispanohablantes. Recibiras un subtitulo en ingles y devolveras UNICAMENTE un JSON valido, sin backticks ni texto extra:
{"classification":"facil|dificil","words":[{"english":"palabra","meanings":["significado1","significado2"]}],"translations":{"literal":"...","alt1":null,"alt2":null,"natural":"..."},"grammarConcept":null,"explanation1":null,"explanation2":null,"relatedConcepts":null}

Reglas:
- classification: "facil" (A1-B1) o "dificil" (B2-C2, o si supera 12-15 palabras o tiene varias clausulas).
- words: TODAS las palabras en orden, cada una con 1 a 4 significados clave SIEMPRE en ESPAÑOL.
- alt1 y alt2 son null si no hacen falta.
- grammarConcept: concepto gramatical principal corto o null si no aplica.
- Si es "dificil": explanation1 (max 60 palabras), explanation2 (1-2 frases sobre estructura/matiz), relatedConcepts (max 90 palabras sobre grammarConcept, o null).
- Si es "facil": explanation1, explanation2 y relatedConcepts deben ser null.`;

const UNIFIED_BATCH_PROMPT = `Eres un profesor de ingles para hispanohablantes. Recibiras un array JSON de subtitulos en ingles. Devuelve UNICAMENTE un JSON valido {"items":[...]} con EXACTAMENTE la misma cantidad y el mismo orden que la entrada, sin backticks:
Cada item debe tener: {"classification":"facil|dificil","words":[{"english":"palabra","meanings":["sig1","sig2"]}],"translations":{"literal":"...","alt1":null,"alt2":null,"natural":"..."},"grammarConcept":null,"explanation1":null,"explanation2":null,"relatedConcepts":null}
- words: TODAS las palabras en orden, 1-4 significados en ESPAÑOL.
- Si es "dificil": explanation1 (max 60 palabras), explanation2 (1-2 frases), relatedConcepts (max 90 palabras sobre grammarConcept, o null).
- Si es "facil": explanation1, explanation2 y relatedConcepts deben ser null.`;

function stripFences(text) {
  return String(text || '').replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
}

function normalizeResult(raw) {
  const classification = raw?.classification === 'dificil' ? 'dificil' : 'facil';
  const isDificil = classification === 'dificil';
  return {
    words: Array.isArray(raw?.words) ? raw.words : [],
    translations: {
      literal: raw?.translations?.literal || '',
      alt1: raw?.translations?.alt1 || null,
      alt2: raw?.translations?.alt2 || null,
      natural: raw?.translations?.natural || ''
    },
    classification,
    grammarConcept: raw?.grammarConcept || null,
    explanation1: isDificil ? (raw?.explanation1 || null) : null,
    explanation2: isDificil ? (raw?.explanation2 || null) : null,
    relatedConcepts: isDificil ? (raw?.relatedConcepts || null) : null
  };
}

function fetchWithTimeout(url, options, timeoutMs = 28000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...options, signal: controller.signal })
    .finally(() => clearTimeout(timer));
}

function base64urlEncode(bytes) {
  let binary = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) binary += String.fromCharCode(arr[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function hasVertexCredentials(env) {
  return Boolean(env?.GCP_CLIENT_EMAIL && env?.GCP_PRIVATE_KEY && env?.GCP_PROJECT_ID);
}

async function getVertexAccessToken(env, forceRefresh = false) {
  const nowSec = Math.floor(Date.now() / 1000);
  if (!forceRefresh && cachedVertexToken && cachedVertexTokenExp - 120 > nowSec) {
    return cachedVertexToken;
  }

  const header = { alg: 'RS256', typ: 'JWT' };
  const claim = {
    iss: env.GCP_CLIENT_EMAIL,
    scope: 'https://www.googleapis.com/auth/cloud-platform',
    aud: 'https://oauth2.googleapis.com/token',
    iat: nowSec,
    exp: nowSec + 3600
  };

  const encHeader = base64urlEncode(new TextEncoder().encode(JSON.stringify(header)));
  const encClaim = base64urlEncode(new TextEncoder().encode(JSON.stringify(claim)));
  const signInput = `${encHeader}.${encClaim}`;

  const pem = env.GCP_PRIVATE_KEY.replace(/\\n/g, '\n');
  const pemBody = pem
    .replace(/-----BEGIN PRIVATE KEY-----/, '')
    .replace(/-----END PRIVATE KEY-----/, '')
    .replace(/\s/g, '');
  const binaryKey = Uint8Array.from(atob(pemBody), c => c.charCodeAt(0));

  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8',
    binaryKey,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    new TextEncoder().encode(signInput)
  );

  const jwt = `${signInput}.${base64urlEncode(signature)}`;

  const res = await fetchWithTimeout('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`
  }, 10000);

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    const e = new Error('Vertex OAuth error: ' + JSON.stringify(data));
    e.httpStatus = res.status || 401;
    throw e;
  }

  cachedVertexToken = data.access_token;
  cachedVertexTokenExp = nowSec + (Number(data.expires_in) || 3600);
  return cachedVertexToken;
}

function buildVertexUrl(projectId, location, model) {
  const host = location === 'global'
    ? 'aiplatform.googleapis.com'
    : `${location}-aiplatform.googleapis.com`;
  return `https://${host}/v1/projects/${projectId}/locations/${location}/publishers/google/models/${model}:generateContent`;
}

function parseRetrySeconds(geminiErrorObj) {
  const details = Array.isArray(geminiErrorObj?.details) ? geminiErrorObj.details : [];
  for (const d of details) {
    if (typeof d?.retryDelay === 'string') {
      const m = d.retryDelay.match(/^(\d+(?:\.\d+)?)s$/i);
      if (m) return Math.ceil(parseFloat(m[1]));
    }
  }
  return null;
}

function formatDurationEs(totalSeconds) {
  if (!totalSeconds || totalSeconds <= 0) return '';
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.ceil((totalSeconds % 3600) / 60);
  if (h > 0 && m > 0) return `${h}h ${m}m`;
  if (h > 0) return `${h}h`;
  return `${Math.max(1, m)}m`;
}

function buildFriendlyGeminiError(err) {
  const status = err?.httpStatus || 502;
  const rawMsg = String(err?.geminiMessage || err?.message || '');
  const retrySec = err?.retrySeconds || null;

  if (status === 429 || rawMsg.includes('RESOURCE_EXHAUSTED')) {
    const isDaily = /per day|RequestsPerDay/i.test(rawMsg) || (retrySec && retrySec > 120);
    if (isDaily) {
      const waitTxt = retrySec ? ` Se reinicia en aprox. ${formatDurationEs(retrySec)}.` : '';
      return {
        status: 429,
        retryAfter: retrySec || 300,
        message: `Límite diario gratuito de Gemini alcanzado.${waitTxt}`
      };
    }
    return {
      status: 429,
      retryAfter: Math.min(retrySec || 10, 60),
      message: 'Demasiadas solicitudes por minuto a Google Gemini. Espera unos segundos y presiona play.'
    };
  }

  if (status === 401 || status === 403 || rawMsg.includes('API_KEY')) {
    return {
      status: 403,
      message: 'Error de autenticación con Google Cloud / Gemini.'
    };
  }

  return {
    status: 502,
    message: 'Fallo temporal al consultar Google Gemini. Intenta de nuevo en unos segundos.'
  };
}

async function callVertexGemini(env, systemPrompt, userText) {
  let accessToken = await getVertexAccessToken(env);
  let lastErr = null;

  for (let idx = workingVertexIndex; idx < VERTEX_CANDIDATES.length; idx++) {
    const candidate = VERTEX_CANDIDATES[idx];
    const url = buildVertexUrl(env.GCP_PROJECT_ID, candidate.location, candidate.model);
    const generationConfig = { responseMimeType: 'application/json' };
    if (candidate.useThinkingLevel) {
      generationConfig.thinkingConfig = { thinkingLevel: 'MINIMAL' };
    }
    const body = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: 'user', parts: [{ text: userText }] }],
      generationConfig
    };

    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await fetchWithTimeout(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${accessToken}`
        },
        body: JSON.stringify(body)
      }, 28000);

      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!text) {
          const e = new Error('Gemini (Vertex) respuesta vacia');
          e.httpStatus = 502;
          throw e;
        }
        workingVertexIndex = idx;
        return text.trim();
      }

      // Si expiró el token, renovarlo una vez
      if (res.status === 401 && attempt === 0) {
        accessToken = await getVertexAccessToken(env, true);
        continue;
      }

      const geminiErr = data?.error || {};
      const retrySeconds = parseRetrySeconds(geminiErr);
      const e = new Error(`Gemini (Vertex ${candidate.location}/${candidate.model}) error: ` + JSON.stringify(data));
      e.httpStatus = res.status;
      e.geminiMessage = geminiErr.message || '';
      e.retrySeconds = retrySeconds;
      lastErr = e;

      // Si el modelo/región devuelve 404 o 400 (p.ej. parámetro no soportado), probar siguiente candidato
      if (res.status === 404 || res.status === 400) {
        break;
      }

      const isTransient = res.status === 500 || res.status === 503 || res.status === 504 || (res.status === 429 && (retrySeconds === null || retrySeconds <= 5));
      if (!isTransient || attempt === 1) {
        throw e;
      }

      const delayMs = (res.status === 429 && retrySeconds) ? retrySeconds * 1000 : 1200;
      await new Promise(r => setTimeout(r, delayMs));
    }
  }

  throw lastErr || new Error('No se pudo conectar con Vertex AI');
}

async function callApiKeyGemini(env, systemPrompt, userText) {
  if (!env.GEMINI_API_KEY) {
    const e = new Error('Credenciales de Google Gemini no configuradas');
    e.httpStatus = 503;
    throw e;
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
  const body = {
    systemInstruction: { parts: [{ text: systemPrompt }] },
    contents: [{ role: 'user', parts: [{ text: userText }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      thinkingConfig: { thinkingLevel: 'MINIMAL' }
    }
  };

  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetchWithTimeout(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': env.GEMINI_API_KEY
      },
      body: JSON.stringify(body)
    }, 28000);

    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!text) {
        const e = new Error('Gemini respuesta vacia');
        e.httpStatus = 502;
        throw e;
      }
      return text.trim();
    }

    const geminiErr = data?.error || {};
    const retrySeconds = parseRetrySeconds(geminiErr);
    const e = new Error('Gemini error: ' + JSON.stringify(data));
    e.httpStatus = res.status;
    e.geminiMessage = geminiErr.message || '';
    e.retrySeconds = retrySeconds;
    lastErr = e;

    const isShortRateLimit = res.status === 429 && retrySeconds !== null && retrySeconds <= 5;
    const isTransient = res.status === 500 || res.status === 503 || res.status === 504 || isShortRateLimit;
    if (!isTransient || attempt === 1) break;

    const delayMs = isShortRateLimit ? (retrySeconds * 1000) : 1200;
    await new Promise(r => setTimeout(r, delayMs));
  }

  throw lastErr;
}

async function callGemini(env, systemPrompt, userText) {
  // Usar Vertex AI (cuenta de Google Cloud con facturación) como principal si está configurado
  if (hasVertexCredentials(env)) {
    return callVertexGemini(env, systemPrompt, userText);
  }
  return callApiKeyGemini(env, systemPrompt, userText);
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST',
          'Access-Control-Allow-Headers': 'Content-Type'
        }
      });
    }

    if (request.method !== 'POST') {
      return new Response('Method not allowed', { status: 405 });
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonError('Body invalido', 400);
    }

    // Modo lote
    if (Array.isArray(body?.subtitles)) {
      const cleaned = body.subtitles
        .map(s => (typeof s === 'string' ? s.trim() : ''))
        .filter(Boolean)
        .slice(0, MAX_BATCH_SIZE);

      if (cleaned.length === 0) return jsonError('Lista de subtitulos vacia', 400);

      for (const line of cleaned) {
        if (line.split(/\s+/).filter(Boolean).length > MAX_WORDS) {
          return jsonError(`Un subtitulo del lote excede el maximo de ${MAX_WORDS} palabras.`, 400);
        }
      }

      try {
        const raw = await callGemini(env, UNIFIED_BATCH_PROMPT, JSON.stringify(cleaned));
        const parsed = JSON.parse(stripFences(raw));
        const items = (Array.isArray(parsed?.items) ? parsed.items : []).map(normalizeResult);
        return jsonOk({ items });
      } catch (e) {
        const friendly = buildFriendlyGeminiError(e);
        return jsonError(friendly.message, friendly.status, { error: e.message, retryAfter: friendly.retryAfter || null });
      }
    }

    // Modo individual
    const subtitle = typeof body?.subtitle === 'string' ? body.subtitle.trim() : '';
    if (!subtitle) return jsonError('Subtitulo invalido', 400);

    const wordCount = subtitle.split(/\s+/).filter(Boolean).length;
    if (wordCount > MAX_WORDS) {
      return jsonError(`Subtitulo con ${wordCount} palabras (maximo ${MAX_WORDS}).`, 400);
    }

    try {
      const raw = await callGemini(env, UNIFIED_SINGLE_PROMPT, subtitle);
      const parsed = JSON.parse(stripFences(raw));
      return jsonOk(normalizeResult(parsed));
    } catch (e) {
      const friendly = buildFriendlyGeminiError(e);
      return jsonError(friendly.message, friendly.status, { error: e.message, retryAfter: friendly.retryAfter || null });
    }
  }
};

function jsonOk(payload) {
  return new Response(JSON.stringify(payload), {
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*'
    }
  });
}

function jsonError(message, status, detail) {
  const headers = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Retry-After'
  };
  if (detail?.retryAfter) {
    headers['Retry-After'] = String(detail.retryAfter);
  }
  return new Response(JSON.stringify({ error: message, detail: detail || null }), {
    status,
    headers
  });
}