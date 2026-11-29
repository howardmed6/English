const MAX_WORDS = 100;

const CLASSIFY_PROMPT = `Clasifica esta oracion en ingles como "facil" (A1-B1) o "dificil" (B2-C2). Si tiene mas de 12-15 palabras o varias clausulas, usa "dificil" aunque sea gramaticalmente simple. Si es "dificil", agrega una explicacion en espanol (max 100 palabras) de por que es compleja. Responde solo JSON, sin backticks:
{"classification":"facil","explanation1":null}
o
{"classification":"dificil","explanation1":"explicacion aqui"}`;

const BASE_SYSTEM_PROMPT = `Eres un traductor de ingles al espanol especializado en ensenanza. Recibiras una linea de subtitulo en ingles y deberas devolver UNICAMENTE un JSON valido con esta estructura exacta, sin texto adicional, sin backticks, sin explicaciones:

{"words":[{"english":"palabra","meanings":["significado1","significado2"]}],"translations":{"literal":"traduccion literal","alt1":null,"alt2":null,"natural":"traduccion natural"},"grammarConcept":null}

Reglas:
- Incluye TODAS las palabras sin omitir ninguna
- Cada palabra puede tener entre 1 y 6 significados
- IMPORTANTE: los significados en "meanings" SIEMPRE deben estar escritos en ESPAÑOL, nunca en ingles, incluso para palabras cortas o comunes como "what's", "under", "there"
- alt1 y alt2 son null si no son necesarias
- grammarConcept es el nombre corto del concepto gramatical mas relevante presente en la oracion (ej: "modales", "condicionales", "phrasal verbs", "tiempos perfectos"), o null si no aplica
- Devuelve solo el JSON, nada mas`;

const EXPLANATION2_PROMPT = `Eres un profesor de ingles explicando a un estudiante hispanohablante. Recibiras una oracion en ingles compleja. Explica en espanol, en 2-3 frases, por que esta construida asi (gramatica, uso, matiz). Responde solo con la explicacion en texto plano, sin JSON, sin backticks, sin preambulo.`;

function conceptPrompt(concept) {
  return `Eres un profesor de ingles explicando a un estudiante hispanohablante. Da una explicacion (maximo 200 palabras) en espanol sobre el concepto gramatical: "${concept}". Explica que es y cuando se usa en general, no sobre una oracion especifica. Responde solo con la explicacion en texto plano, sin JSON, sin backticks, sin preambulo.`;
}

function stripFences(text) {
  return text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
}

function fetchWithTimeout(url, options, timeoutMs = 25000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...options, signal: controller.signal })
    .finally(() => clearTimeout(timer));
}

async function callDeepSeek(env, systemPrompt, userText, jsonMode) {
  const body = {
    model: 'deepseek-chat',
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userText }
    ]
  };
  if (jsonMode) body.response_format = { type: 'json_object' };

  const res = await fetchWithTimeout('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${env.DEEPSEEK_API_KEY}`
    },
    body: JSON.stringify(body)
  });
  const data = await res.json();
  if (!res.ok) throw new Error('DeepSeek error: ' + JSON.stringify(data));
  const text = data.choices?.[0]?.message?.content;
  if (!text) throw new Error('DeepSeek respuesta vacia: ' + JSON.stringify(data));
  return text;
}

function base64urlEncode(bytes) {
  let binary = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) binary += String.fromCharCode(arr[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function getVertexAccessToken(env) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const claim = {
    iss: env.GCP_CLIENT_EMAIL,
    scope: 'https://www.googleapis.com/auth/cloud-platform',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600
  };

  const encHeader = base64urlEncode(new TextEncoder().encode(JSON.stringify(header)));
  const encClaim = base64urlEncode(new TextEncoder().encode(JSON.stringify(claim)));
  const signInput = `${encHeader}.${encClaim}`;

  const pem = env.GCP_PRIVATE_KEY.replace(/\\n/g, '\n');
  const pemBody = pem.replace(/-----BEGIN PRIVATE KEY-----/, '').replace(/-----END PRIVATE KEY-----/, '').replace(/\s/g, '');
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
  const data = await res.json();
  if (!res.ok) throw new Error('Vertex OAuth error: ' + JSON.stringify(data));
  return data.access_token;
}

async function callGemini(env, systemPrompt, userText, jsonMode) {
  const accessToken = await getVertexAccessToken(env);
  const location = 'us-central1';
  const url = `https://${location}-aiplatform.googleapis.com/v1/projects/${env.GCP_PROJECT_ID}/locations/${location}/publishers/google/models/gemini-2.5-flash-lite:generateContent`;

  const body = {
    systemInstruction: { parts: [{ text: systemPrompt }] },
    contents: [{ role: 'user', parts: [{ text: userText }] }]
  };
  if (jsonMode) body.generationConfig = { responseMimeType: 'application/json' };

  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${accessToken}`
    },
    body: JSON.stringify(body)
  }, 20000);
  const data = await res.json();
  if (!res.ok) throw new Error('Gemini (Vertex) error: ' + JSON.stringify(data));
  const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) throw new Error('Gemini (Vertex) respuesta vacia: ' + JSON.stringify(data));
  return text.trim();
}

async function callHaiku(env, systemPrompt, userText) {
  const res = await fetchWithTimeout('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'prompt-caching-2024-07-31'
    },
    body: JSON.stringify({
      model: 'claude-haiku-5-5',
      max_tokens: 400,
      system: [
        { type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } }
      ],
      messages: [{ role: 'user', content: userText }]
    })
  });
  const data = await res.json();
  if (!res.ok || !data.content) throw new Error('Haiku error: ' + JSON.stringify(data));
  const block = data.content.find(b => b.type === 'text');
  if (!block) throw new Error('Haiku sin bloque text: ' + JSON.stringify(data.content));
  return block.text.trim();
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST',
          'Access-Control-Allow-Headers': 'Content-Type',
        }
      });
    }

    if (request.method !== 'POST') {
      return new Response('Method not allowed', { status: 405 });
    }

    let subtitle;
    try {
      const body = await request.json();
      subtitle = body.subtitle;
    } catch {
      return jsonError('Body invalido', 400);
    }

    if (!subtitle || typeof subtitle !== 'string') {
      return jsonError('Subtitulo invalido', 400);
    }

    const wordCount = subtitle.trim().split(/\s+/).filter(Boolean).length;
    if (wordCount > MAX_WORDS) {
      return jsonError(`Subtitulo con ${wordCount} palabras (maximo ${MAX_WORDS}). Bloqueado antes de llamar a las APIs.`, 400);
    }

    // ── PASO 1: Haiku clasifica facil/dificil (+ explicacion 1 si dificil) ──
    // Si Haiku falla (thinking block sin texto), Gemini clasifica como respaldo
    let classification, explanation1;
    try {
      let raw;
      try {
        raw = await callHaiku(env, CLASSIFY_PROMPT, subtitle);
      } catch (haikuErr) {
        console.warn('Haiku fallo en clasificacion, usando Gemini como respaldo:', haikuErr.message);
        raw = await callGemini(env, CLASSIFY_PROMPT, subtitle, true);
      }
      const parsed = JSON.parse(stripFences(raw));
      classification = parsed.classification;
      explanation1 = parsed.explanation1 || null;
    } catch (e) {
      console.error('Clasificacion fallo:', e.message);
      return jsonError('Fallo en la clasificacion', 502, { error: e.message });
    }

    const isDificil = classification === 'dificil';

    // ── PASO 2 (+ explicacion 2 en paralelo si es dificil) ──
    let basePromise;
    basePromise = callGemini(env, BASE_SYSTEM_PROMPT, subtitle, true)
      .catch(e => {
        console.warn('Gemini fallo en paso base, usando DeepSeek como respaldo:', e.message);
        return callDeepSeek(env, BASE_SYSTEM_PROMPT, subtitle, true);
      });

    const explanation2Promise = isDificil
      ? callGemini(env, EXPLANATION2_PROMPT, subtitle)
          .catch(e => {
            console.warn('Gemini fallo en exp2, usando DeepSeek como respaldo:', e.message);
            return callDeepSeek(env, EXPLANATION2_PROMPT, subtitle, false).catch(e2 => {
              console.error('exp2 fallo tambien en DeepSeek:', e2.message);
              return null;
            });
          })
      : Promise.resolve(null);

    let baseRaw, explanation2;
    try {
      [baseRaw, explanation2] = await Promise.all([basePromise, explanation2Promise]);
    } catch (e) {
      console.error('Paso base fallo:', e.message);
      return jsonError('Fallo en la traduccion base', 502, { error: e.message });
    }

    let base;
    try {
      base = JSON.parse(stripFences(baseRaw));
    } catch (e) {
      console.error('JSON invalido del paso base:', baseRaw);
      return jsonError('El modelo base devolvio un JSON invalido', 502, { raw: baseRaw });
    }

    // ── PASO 3: conceptos relacionados, solo si es dificil ──
    let relatedConcepts = null;
    if (isDificil && base.grammarConcept) {
      try {
        relatedConcepts = await callGemini(env, conceptPrompt(base.grammarConcept), base.grammarConcept);
      } catch (e) {
        console.error('concepts fallo:', e.message);
        relatedConcepts = null;
      }
    }

    const result = {
      words: base.words,
      translations: base.translations,
      classification,
      grammarConcept: base.grammarConcept,
      explanation1: isDificil ? explanation1 : null,
      explanation2: isDificil ? explanation2 : null,
      relatedConcepts: isDificil ? relatedConcepts : null
    };

    return new Response(JSON.stringify(result), {
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*'
      }
    });
  }
};

function jsonError(message, status, detail) {
  return new Response(JSON.stringify({ error: message, detail: detail || null }), {
    status,
    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
  });
}