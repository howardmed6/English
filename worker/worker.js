const MAX_WORDS = 100;
const MAX_BATCH_SIZE = 6;
const GEMINI_MODEL = 'gemini-3.1-flash-lite';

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

function fetchWithTimeout(url, options, timeoutMs = 25000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...options, signal: controller.signal })
    .finally(() => clearTimeout(timer));
}

async function callGemini(env, systemPrompt, userText) {
  if (!env.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY no configurada');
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

  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': env.GEMINI_API_KEY
    },
    body: JSON.stringify(body)
  }, 25000);

  const data = await res.json();
  if (!res.ok) throw new Error('Gemini error: ' + JSON.stringify(data));
  const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) throw new Error('Gemini respuesta vacia: ' + JSON.stringify(data));
  return text.trim();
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
        return jsonError('Fallo al consultar Google Gemini', 502, { error: e.message });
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
      return jsonError('Fallo al consultar Google Gemini', 502, { error: e.message });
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
  return new Response(JSON.stringify({ error: message, detail: detail || null }), {
    status,
    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
  });
}