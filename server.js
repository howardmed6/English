import express from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { Readable } from 'stream';
import { fileURLToPath } from 'url';
import { GoogleGenAI, Type, ThinkingLevel } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

app.use(express.json({ limit: '64kb' }));

// ── GOOGLE GEMINI TRANSLATION BACKEND (@google/genai) ──────────────────────
// Optimizado para minimo costo y maxima velocidad:
// - Modelo: gemini-3.1-flash-lite con ThinkingLevel.MINIMAL (sin tokens ocultos de thinking)
// - 1 sola llamada JSON unificada (en lugar de 2-4 llamadas por subtitulo)
// - Soporte de lotes (hasta 6 subtitulos en una sola peticion) para el prefetch
const MAX_WORDS = 100;
const MAX_BATCH_SIZE = 10;
const GEMINI_MODEL = 'gemini-3.1-flash-lite';

const UNIFIED_SINGLE_PROMPT = `Eres un profesor de ingles para hispanohablantes. Recibiras un subtitulo en ingles y devolveras JSON con:
- classification: "facil" (A1-B1) o "dificil" (B2-C2, o si supera 12-15 palabras o tiene varias clausulas).
- words: TODAS las palabras del subtitulo en orden. Cada palabra con 1 a 4 significados clave SIEMPRE en ESPAÑOL (nunca en ingles).
- translations: literal, alt1 (null si no hace falta), alt2 (null si no hace falta), natural.
- grammarConcept: concepto gramatical principal corto (ej: "modales", "phrasal verbs", "condicionales") o null si es facil/no aplica.
- Si classification es "dificil":
  - explanation1: explicacion concisa en espanol (max 60 palabras) de por que es compleja.
  - explanation2: 1-2 frases en espanol sobre estructura, uso o matiz.
  - relatedConcepts: explicacion general breve en espanol (max 90 palabras) sobre grammarConcept (o null si grammarConcept es null).
- Si classification es "facil": explanation1, explanation2 y relatedConcepts deben ser null.`;

const UNIFIED_BATCH_PROMPT = `Eres un profesor de ingles para hispanohablantes. Recibiras un array JSON de subtitulos en ingles. Devuelve un objeto JSON {"items": [...]} con EXACTAMENTE la misma cantidad y el mismo orden que la entrada.
Para cada subtitulo:
- classification: "facil" (A1-B1) o "dificil" (B2-C2, o si supera 12-15 palabras o tiene varias clausulas).
- words: TODAS las palabras del subtitulo en orden. Cada palabra con 1 a 4 significados clave SIEMPRE en ESPAÑOL (nunca en ingles).
- translations: literal, alt1 (null si no hace falta), alt2 (null si no hace falta), natural.
- grammarConcept: concepto gramatical principal corto o null si es facil/no aplica.
- Si classification es "dificil": explanation1 (max 60 palabras), explanation2 (1-2 frases sobre estructura/matiz), relatedConcepts (max 90 palabras sobre grammarConcept, o null).
- Si classification es "facil": explanation1, explanation2 y relatedConcepts deben ser null.`;

const TRANSLATION_ITEM_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    classification: {
      type: Type.STRING,
      enum: ['facil', 'dificil']
    },
    words: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          english: { type: Type.STRING },
          meanings: {
            type: Type.ARRAY,
            items: { type: Type.STRING }
          }
        },
        required: ['english', 'meanings']
      }
    },
    translations: {
      type: Type.OBJECT,
      properties: {
        literal: { type: Type.STRING },
        alt1: { type: Type.STRING, nullable: true },
        alt2: { type: Type.STRING, nullable: true },
        natural: { type: Type.STRING }
      },
      required: ['literal', 'natural']
    },
    grammarConcept: { type: Type.STRING, nullable: true },
    explanation1: { type: Type.STRING, nullable: true },
    explanation2: { type: Type.STRING, nullable: true },
    relatedConcepts: { type: Type.STRING, nullable: true }
  },
  required: ['classification', 'words', 'translations']
};

const TRANSLATION_BATCH_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    items: {
      type: Type.ARRAY,
      items: TRANSLATION_ITEM_SCHEMA
    }
  },
  required: ['items']
};

let geminiClient = null;
function getGeminiClient() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;
  if (!geminiClient) {
    geminiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build'
        }
      }
    });
  }
  return geminiClient;
}

function stripFences(text) {
  return String(text || '').replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
}

function normalizeTranslationResult(raw) {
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

async function generateWithRetry(ai, params, maxRetries = 2) {
  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const response = await ai.models.generateContent(params);
      const text = (response.text ?? '').trim();
      if (!text) throw new Error('Respuesta vacia de Gemini');
      return text;
    } catch (err) {
      lastError = err;
      const status = err?.status || err?.code;
      const isRetryable = status === 429 || status === 500 || status === 503 || status === 504;
      if (!isRetryable || attempt === maxRetries) break;
      await new Promise(resolve => setTimeout(resolve, 600 * (attempt + 1)));
    }
  }
  throw lastError;
}

function handleGeminiError(err, res) {
  console.error('Error en /api/translate (Gemini):', err);
  const status = err?.status || err?.code;
  if (status === 401 || status === 403 || String(err?.message || '').includes('API_KEY')) {
    return res.status(403).json({
      error: 'Error de autenticacion con Google Gemini. Verifica tu clave en Settings > Secrets.'
    });
  }
  if (status === 429 || String(err?.message || '').includes('RESOURCE_EXHAUSTED')) {
    const isDaily = /per day|RequestsPerDay/i.test(String(err?.message || ''));
    return res.status(429).json({
      error: isDaily
        ? 'Límite diario gratuito de Google Gemini alcanzado. Puedes activar facturación en Settings > Secrets para aumentar tu cuota.'
        : 'Demasiadas solicitudes por minuto a Google Gemini. Espera unos segundos y vuelve a intentar.'
    });
  }
  return res.status(502).json({
    error: 'Error temporal al traducir con Google Gemini.',
    detail: err?.message || null
  });
}

app.post('/api/translate', async (req, res) => {
  const ai = getGeminiClient();
  if (!ai) {
    return res.status(503).json({
      error: 'GEMINI_API_KEY no configurada en el servidor. Configurala en Settings > Secrets.'
    });
  }

  // Modo lote: { subtitles: ["linea 1", "linea 2", ...] }
  if (Array.isArray(req.body?.subtitles)) {
    const cleaned = req.body.subtitles
      .map(s => (typeof s === 'string' ? s.trim() : ''))
      .filter(Boolean)
      .slice(0, MAX_BATCH_SIZE);

    if (cleaned.length === 0) {
      return res.status(400).json({ error: 'Lista de subtitulos vacia' });
    }

    for (const line of cleaned) {
      const wc = line.split(/\s+/).filter(Boolean).length;
      if (wc > MAX_WORDS) {
        return res.status(400).json({
          error: `Un subtitulo del lote excede el maximo de ${MAX_WORDS} palabras.`
        });
      }
    }

    try {
      const rawText = await generateWithRetry(ai, {
        model: GEMINI_MODEL,
        contents: JSON.stringify(cleaned),
        config: {
          systemInstruction: UNIFIED_BATCH_PROMPT,
          responseMimeType: 'application/json',
          responseSchema: TRANSLATION_BATCH_SCHEMA,
          thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL }
        }
      });

      const parsed = JSON.parse(stripFences(rawText));
      const rawItems = Array.isArray(parsed?.items) ? parsed.items : [];
      const items = rawItems.map(normalizeTranslationResult);
      return res.json({ items });
    } catch (err) {
      return handleGeminiError(err, res);
    }
  }

  // Modo individual: { subtitle: "..." }
  const subtitle = typeof req.body?.subtitle === 'string' ? req.body.subtitle.trim() : '';
  if (!subtitle) {
    return res.status(400).json({ error: 'Subtitulo invalido' });
  }

  const wordCount = subtitle.split(/\s+/).filter(Boolean).length;
  if (wordCount > MAX_WORDS) {
    return res.status(400).json({
      error: `Subtitulo con ${wordCount} palabras (maximo ${MAX_WORDS}).`
    });
  }

  try {
    const rawText = await generateWithRetry(ai, {
      model: GEMINI_MODEL,
      contents: subtitle,
      config: {
        systemInstruction: UNIFIED_SINGLE_PROMPT,
        responseMimeType: 'application/json',
        responseSchema: TRANSLATION_ITEM_SCHEMA,
        thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL }
      }
    });

    const parsed = JSON.parse(stripFences(rawText));
    return res.json(normalizeTranslationResult(parsed));
  } catch (err) {
    return handleGeminiError(err, res);
  }
});

// ── GOOGLE DRIVE STREAMING PROXY ───────────────────────────────────────────
// Ephemeral in-memory map for authenticated Google Drive video streaming sessions.
// Access tokens are kept only in memory and never placed in URLs or persisted to disk.
const STREAM_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_STREAM_SESSIONS = 100;
const streamSessions = new Map();

function pruneStreamSessions() {
  const now = Date.now();
  for (const [id, session] of streamSessions.entries()) {
    if (session.expiresAt <= now) {
      streamSessions.delete(id);
    }
  }
  if (streamSessions.size > MAX_STREAM_SESSIONS) {
    const entries = Array.from(streamSessions.entries())
      .sort((a, b) => a[1].createdAt - b[1].createdAt);
    const toRemove = entries.slice(0, streamSessions.size - MAX_STREAM_SESSIONS);
    for (const [id] of toRemove) streamSessions.delete(id);
  }
}

// Public Firebase client config for Google Sign-In
app.get('/api/firebase-config', (req, res) => {
  try {
    const configPath = path.join(__dirname, 'firebase-applet-config.json');
    const raw = fs.readFileSync(configPath, 'utf8');
    const cfg = JSON.parse(raw);
    return res.json({
      apiKey: cfg.apiKey,
      authDomain: cfg.authDomain,
      projectId: cfg.projectId,
      storageBucket: cfg.storageBucket,
      messagingSenderId: cfg.messagingSenderId,
      appId: cfg.appId
    });
  } catch (err) {
    console.error('Failed to read firebase-applet-config.json:', err.message);
    return res.status(500).json({ error: 'Firebase configuration unavailable' });
  }
});

// Create an opaque short-lived streaming URL for a Google Drive video file
app.post('/api/drive/stream-session', (req, res) => {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing Bearer token' });
  }
  const accessToken = authHeader.slice(7).trim();
  if (!accessToken || accessToken.length > 4096) {
    return res.status(401).json({ error: 'Invalid Bearer token' });
  }

  const fileId = typeof req.body?.fileId === 'string' ? req.body.fileId.trim() : '';
  if (!/^[a-zA-Z0-9_-]{5,128}$/.test(fileId)) {
    return res.status(400).json({ error: 'Invalid Google Drive fileId' });
  }

  pruneStreamSessions();
  const streamId = crypto.randomBytes(24).toString('hex');
  const now = Date.now();
  streamSessions.set(streamId, {
    accessToken,
    fileId,
    createdAt: now,
    expiresAt: now + STREAM_TTL_MS
  });

  return res.json({ streamUrl: `/api/drive/stream/${streamId}` });
});

// Proxy byte-range video streaming from Google Drive using the session's Bearer token
app.get('/api/drive/stream/:streamId', async (req, res) => {
  const { streamId } = req.params;
  if (!/^[a-f0-9]{48}$/.test(streamId)) {
    return res.status(400).send('Invalid stream id');
  }

  const session = streamSessions.get(streamId);
  if (!session || session.expiresAt <= Date.now()) {
    streamSessions.delete(streamId);
    return res.status(401).send('Stream session expired');
  }

  const abortController = new AbortController();
  req.on('close', () => {
    abortController.abort();
  });

  const headers = {
    Authorization: `Bearer ${session.accessToken}`
  };
  if (typeof req.headers.range === 'string' && /^bytes=\d*-\d*(,\s*\d*-\d*)*$/i.test(req.headers.range.trim())) {
    headers.Range = req.headers.range.trim();
  }

  const driveUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(session.fileId)}?alt=media&supportsAllDrives=true`;

  try {
    const upstream = await fetch(driveUrl, {
      method: 'GET',
      headers,
      signal: abortController.signal
    });

    if (!upstream.ok && upstream.status !== 206) {
      if (upstream.status === 401) {
        streamSessions.delete(streamId);
      }
      return res.status(upstream.status).send('Failed to stream from Google Drive');
    }

    res.status(upstream.status);
    const passthroughHeaders = ['content-type', 'content-length', 'content-range', 'accept-ranges'];
    for (const h of passthroughHeaders) {
      const val = upstream.headers.get(h);
      if (val) res.setHeader(h, val);
    }
    if (!upstream.headers.get('accept-ranges')) {
      res.setHeader('Accept-Ranges', 'bytes');
    }
    res.setHeader('Cache-Control', 'private, no-store');

    if (!upstream.body) {
      return res.end();
    }

    const nodeStream = Readable.fromWeb(upstream.body);
    nodeStream.on('error', () => {
      if (!res.headersSent) {
        res.status(502).end();
      } else {
        res.end();
      }
    });
    nodeStream.pipe(res);
  } catch (err) {
    if (err.name === 'AbortError') return;
    console.error('Drive stream proxy error:', err.message);
    if (!res.headersSent) {
      res.status(502).send('Error streaming from Google Drive');
    } else {
      res.end();
    }
  }
});

// Block direct access to server/config/worker files
app.use((req, res, next) => {
  const normalized = req.path.toLowerCase();
  if (
    normalized.startsWith('/worker') ||
    normalized.startsWith('/node_modules') ||
    normalized.startsWith('/.') ||
    normalized === '/server.js' ||
    normalized === '/package.json' ||
    normalized === '/package-lock.json' ||
    normalized === '/firebase.json' ||
    normalized === '/firebase-applet-config.json' ||
    normalized === '/metadata.json'
  ) {
    return res.status(404).send('Not found');
  }
  next();
});

app.use(express.static(__dirname, { dotfiles: 'ignore' }));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, HOST, () => {
  console.log(`Server listening on http://${HOST}:${PORT}`);
});
