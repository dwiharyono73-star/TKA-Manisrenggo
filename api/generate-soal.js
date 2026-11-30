const { createClient } = require('@supabase/supabase-js');

let apiKeyCursor = 0;
const cachedWorkingModelByKey = new Map();
const cachedWorkingImageModelByKey = new Map();
const nativeRasterBlockedKeys = new Set();
const invalidApiKeys = new Set();

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function extractTextFromGeminiResponse(geminiData) {
  const candidate = geminiData?.candidates?.[0];
  const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
  const answerParts = parts.filter(p => !p.thought && typeof p.text === 'string').map(p => p.text);
  if (answerParts.length > 0) {
    return answerParts.join('\n').trim();
  }
  return parts
    .filter(p => typeof p.text === 'string')
    .map(p => p.text)
    .join('\n')
    .trim();
}

function salvageCompleteObjectsFromArrayText(text) {
  const startArr = text.indexOf('[');
  if (startArr === -1) return [];
  const items = [];
  let inString = false;
  let escaped = false;
  let depth = 0;
  let objStart = -1;

  for (let i = startArr + 1; i < text.length; i++) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;

    if (ch === '{') {
      if (depth === 0) objStart = i;
      depth++;
    } else if (ch === '}') {
      if (depth > 0) {
        depth--;
        if (depth === 0 && objStart !== -1) {
          const objSlice = text.slice(objStart, i + 1).replace(/,\s*([}\]])/g, '$1');
          try {
            const parsed = JSON.parse(objSlice);
            if (parsed && typeof parsed === 'object') {
              items.push(parsed);
            }
          } catch (_) {}
          objStart = -1;
        }
      }
    }
  }
  return items;
}

function parseGeminiJson(rawText, expectArray = true) {
  let cleaned = String(rawText || '')
    .replace(/^\uFEFF/, '')
    .trim();

  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenceMatch && fenceMatch[1]) {
    cleaned = fenceMatch[1].trim();
  } else {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  }

  const tryParse = (str) => {
    const normalized = String(str || '').replace(/,\s*([}\]])/g, '$1').trim();
    return JSON.parse(normalized);
  };

  let parsed = null;
  try {
    parsed = tryParse(cleaned);
  } catch (_) {
    const startChar = expectArray ? '[' : '{';
    const endChar = expectArray ? ']' : '}';
    const firstIdx = cleaned.indexOf(startChar);
    const lastIdx = cleaned.lastIndexOf(endChar);
    if (firstIdx !== -1 && lastIdx > firstIdx) {
      try {
        parsed = tryParse(cleaned.slice(firstIdx, lastIdx + 1));
      } catch (__) {}
    }

    if (!parsed && expectArray) {
      const objFirst = cleaned.indexOf('{');
      const objLast = cleaned.lastIndexOf('}');
      if (objFirst !== -1 && objLast > objFirst) {
        try {
          parsed = tryParse(cleaned.slice(objFirst, objLast + 1));
        } catch (__) {}
      }
    }
  }

  if (expectArray) {
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === 'object') {
      for (const key of ['soal', 'questions', 'items', 'data', 'list']) {
        if (Array.isArray(parsed[key])) return parsed[key];
      }
    }
    const salvaged = salvageCompleteObjectsFromArrayText(cleaned);
    if (salvaged.length > 0) return salvaged;
    throw new Error('JSON_PARSE_FAILED');
  }

  if (parsed && typeof parsed === 'object') return parsed;
  throw new Error('JSON_PARSE_FAILED');
}

function getGeminiApiKeys() {
  const rawSources = [
    process.env.GEMINI_API_KEY || '',
    process.env.GEMINI_API_KEYS || ''
  ];
  for (let i = 1; i <= 20; i++) {
    const val = process.env[`GEMINI_API_KEY_${i}`];
    if (val) rawSources.push(val);
  }

  const keys = [];
  const seen = new Set();
  for (const src of rawSources) {
    for (const piece of String(src).split(/[,;\r\n]+/)) {
      const k = piece.trim();
      if (k && !seen.has(k)) {
        seen.add(k);
        keys.push(k);
      }
    }
  }

  if (keys.length === 0) {
    throw new Error('GEMINI_API_KEY belum diatur di Vercel Environment Variables.');
  }
  return keys;
}

function getOrderedKeyEntries() {
  const keys = getGeminiApiKeys();
  const total = keys.length;
  const start = apiKeyCursor % total;
  apiKeyCursor = (apiKeyCursor + 1) % total;

  const valid = [];
  const invalid = [];
  for (let offset = 0; offset < total; offset++) {
    const idx = (start + offset) % total;
    const entry = { key: keys[idx], keyIndex: idx, totalKeys: total };
    if (invalidApiKeys.has(entry.key)) {
      invalid.push(entry);
    } else {
      valid.push(entry);
    }
  }
  return [...valid, ...invalid];
}

function getSupabaseAdmin() {
  const supabaseUrl = (process.env.SUPABASE_URL || '').trim();
  const supabaseServiceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!supabaseUrl) {
    throw new Error('SUPABASE_URL belum diatur di Vercel Environment Variables.');
  }
  if (!supabaseServiceKey) {
    throw new Error('SUPABASE_SERVICE_ROLE_KEY belum diatur di Vercel Environment Variables. Tambahkan kunci service_role lalu Redeploy.');
  }
  return createClient(supabaseUrl, supabaseServiceKey, {
    auth: { autoRefreshToken: false, persistSession: false }
  });
}

function isRetryableStatus(status) {
  return status === 404 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function isKeySwitchableError(status, errMsg) {
  if (status === 429 || status === 403 || status === 401 || status === 503) return true;
  return /429|403|401|RESOURCE_EXHAUSTED|quota|rate limit|API key not valid|API_KEY_INVALID|overloaded|503/i.test(errMsg || '');
}

function preparePayloadForModel(modelName, payload) {
  if (!modelName.startsWith('gemini-4-')) return payload;
  const genCfg = { ...(payload?.generationConfig || {}) };
  delete genCfg.temperature;
  delete genCfg.topP;
  delete genCfg.topK;
  delete genCfg.candidateCount;
  if (!genCfg.thinkingConfig) {
    genCfg.thinkingConfig = { thinkingLevel: 'LOW' };
  }
  return { ...payload, generationConfig: genCfg };
}

async function callGeminiTextModelSingleKey(apiKey, payload, hasBackupKeys) {
  const baseModels = [
    'gemini-3.1-flash-lite',
    'gemini-3.5-flash',
    'gemini-3.8-flash',
    'gemini-flash-lite-latest',
    'gemini-flash-latest'
  ];
  const cached = cachedWorkingModelByKey.get(apiKey);
  const preferredModels = cached
    ? [cached, ...baseModels.filter(m => m !== cached)]
    : baseModels;

  let lastErrorText = '';
  let lastStatus = 500;
  const triedModels = new Set();

  for (const modelName of preferredModels) {
    triedModels.add(modelName);
    let resp;
    try {
      resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(25000),
          body: JSON.stringify(preparePayloadForModel(modelName, payload))
        }
      );
    } catch (netErr) {
      lastStatus = 504;
      lastErrorText = netErr.message || 'Timeout menghubungi Gemini API';
      if (cached === modelName) cachedWorkingModelByKey.delete(apiKey);
      continue;
    }

    if (resp.ok) {
      cachedWorkingModelByKey.set(apiKey, modelName);
      return { data: await resp.json(), model: modelName };
    }
    lastStatus = resp.status;
    lastErrorText = await resp.text();
    if (cached === modelName) {
      cachedWorkingModelByKey.delete(apiKey);
    }
    if (/API_KEY_INVALID|API key not valid/i.test(lastErrorText) || resp.status === 401 || resp.status === 403) {
      invalidApiKeys.add(apiKey);
      const err = new Error(`Gemini API Error (${resp.status}): ${lastErrorText}`);
      err.status = resp.status;
      throw err;
    }
    if (resp.status === 429 && hasBackupKeys) {
      const err = new Error(`Gemini API Error (429): ${lastErrorText}`);
      err.status = 429;
      throw err;
    }
    if (resp.status === 429) {
      await sleep(1500);
    }
    if (!isRetryableStatus(resp.status)) {
      const err = new Error(`Gemini API Error (${resp.status}): ${lastErrorText}`);
      err.status = resp.status;
      throw err;
    }
  }

  try {
    const listResp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}`, {
      signal: AbortSignal.timeout(10000)
    });
    if (listResp.ok) {
      const listData = await listResp.json();
      const candidates = (listData.models || [])
        .filter(m =>
          Array.isArray(m.supportedGenerationMethods) &&
          m.supportedGenerationMethods.includes('generateContent') &&
          /flash/i.test(m.name) &&
          !/omni|image|tts|audio|embedding|thinking|transcribe|live|computer-use|robotics|antigravity|deep-research/i.test(m.name)
        )
        .map(m => m.name.replace(/^models\//, ''))
        .sort()
        .reverse();

      for (const candidate of candidates) {
        if (triedModels.has(candidate)) continue;
        triedModels.add(candidate);
        let retryResp;
        try {
          retryResp = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${candidate}:generateContent?key=${apiKey}`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              signal: AbortSignal.timeout(25000),
              body: JSON.stringify(preparePayloadForModel(candidate, payload))
            }
          );
        } catch (netErr) {
          lastStatus = 504;
          lastErrorText = netErr.message || 'Timeout';
          continue;
        }
        if (retryResp.ok) {
          cachedWorkingModelByKey.set(apiKey, candidate);
          return { data: await retryResp.json(), model: candidate };
        }
        lastStatus = retryResp.status;
        lastErrorText = await retryResp.text();
        if (!isRetryableStatus(retryResp.status)) {
          const err = new Error(`Gemini API Error (${retryResp.status}): ${lastErrorText}`);
          err.status = retryResp.status;
          throw err;
        }
      }
    }
  } catch (e) {
    if (e.message && e.message.startsWith('Gemini API Error')) throw e;
  }

  if (!hasBackupKeys && (lastStatus === 503 || lastStatus === 429)) {
    await sleep(2500);
    const fallbackModel = preferredModels[0];
    const finalResp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${fallbackModel}:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(25000),
        body: JSON.stringify(preparePayloadForModel(fallbackModel, payload))
      }
    );
    if (finalResp.ok) {
      cachedWorkingModelByKey.set(apiKey, fallbackModel);
      return { data: await finalResp.json(), model: fallbackModel };
    }
    lastStatus = finalResp.status;
    lastErrorText = await finalResp.text();
  }

  const finalErr = new Error(
    lastStatus === 503
      ? 'Server Gemini AI sedang mengalami lonjakan trafik sementara (503). Tunggu beberapa detik lalu coba lagi.'
      : `Gemini API Error (${lastStatus}): ${lastErrorText}`
  );
  finalErr.status = lastStatus;
  throw finalErr;
}

async function callGeminiTextModel(payload) {
  const orderedKeys = getOrderedKeyEntries();
  const hasBackupKeys = orderedKeys.length > 1;
  let lastErr = null;

  for (const entry of orderedKeys) {
    try {
      const res = await callGeminiTextModelSingleKey(entry.key, payload, hasBackupKeys);
      return {
        data: res.data,
        model: res.model,
        keyIndex: entry.keyIndex,
        totalKeys: entry.totalKeys
      };
    } catch (err) {
      lastErr = err;
      if (hasBackupKeys && isKeySwitchableError(err.status || 500, err.message)) {
        continue;
      }
      throw err;
    }
  }

  throw lastErr || new Error('Semua API Key Gemini gagal memproses permintaan.');
}

function isFreeTierZeroQuotaError(status, errTxt) {
  if (status !== 429) return false;
  return /limit:\s*0|free_tier|Free Tier|RESOURCE_EXHAUSTED/i.test(errTxt || '');
}

async function tryGeminiNativeImage(apiKey, modelName, promptText) {
  const resp = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{
          role: 'user',
          parts: [{
            text: `Create a clean, bright, child-friendly educational textbook illustration for elementary school students in Indonesia. Do not put random unreadable text. Scene: ${promptText}`
          }]
        }],
        generationConfig: {
          responseModalities: ['IMAGE', 'TEXT']
        }
      })
    }
  );

  if (!resp.ok) {
    const errTxt = await resp.text();
    return {
      ok: false,
      status: resp.status,
      error: errTxt,
      freeTierBlocked: isFreeTierZeroQuotaError(resp.status, errTxt)
    };
  }

  const json = await resp.json();
  const candidates = json?.candidates || [];
  for (const cand of candidates) {
    const parts = cand?.content?.parts || [];
    for (const p of parts) {
      const inline = p.inlineData || p.inline_data;
      if (inline && inline.data) {
        return {
          ok: true,
          buffer: Buffer.from(inline.data, 'base64'),
          mimeType: inline.mimeType || inline.mime_type || 'image/png',
          ext: (inline.mimeType || '').includes('jpeg') ? 'jpg' : ((inline.mimeType || '').includes('webp') ? 'webp' : 'png'),
          model: modelName
        };
      }
    }
  }
  return { ok: false, status: 200, error: `Model ${modelName} tidak mengembalikan data gambar.` };
}

async function tryImagenPredict(apiKey, modelName, promptText) {
  const resp = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:predict?key=${apiKey}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        instances: [{
          prompt: `${promptText}. Clean educational elementary school textbook illustration, bright colors, clear details, child-friendly.`
        }],
        parameters: { sampleCount: 1, aspectRatio: '4:3' }
      })
    }
  );

  if (!resp.ok) {
    const errTxt = await resp.text();
    return {
      ok: false,
      status: resp.status,
      error: errTxt,
      freeTierBlocked: isFreeTierZeroQuotaError(resp.status, errTxt)
    };
  }

  const json = await resp.json();
  const pred = json?.predictions?.[0];
  if (pred?.bytesBase64Encoded) {
    const mime = pred.mimeType || 'image/png';
    return {
      ok: true,
      buffer: Buffer.from(pred.bytesBase64Encoded, 'base64'),
      mimeType: mime,
      ext: mime.includes('jpeg') ? 'jpg' : (mime.includes('webp') ? 'webp' : 'png'),
      model: modelName
    };
  }
  return { ok: false, status: 200, error: `Model ${modelName} tidak mengembalikan bytesBase64Encoded.` };
}

function sanitizeAndNormalizeSvg(rawText) {
  let cleaned = (rawText || '')
    .replace(/^```(?:svg|xml|html)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  const svgMatch = cleaned.match(/<svg[\s\S]*?<\/svg>/i);
  if (!svgMatch) {
    throw new Error('AI tidak menghasilkan kode ilustrasi SVG yang valid.');
  }

  let svg = svgMatch[0];
  svg = svg.replace(/<script[\s\S]*?<\/script>/gi, '');
  svg = svg.replace(/\son\w+="[^"]*"/gi, '');
  svg = svg.replace(/\son\w+='[^']*'/gi, '');
  svg = svg.replace(/<image[^>]*>/gi, '');

  svg = svg.replace(/^<svg([^>]*)>/i, (full, attrs) => {
    let newAttrs = attrs;
    if (!/xmlns=/i.test(newAttrs)) {
      newAttrs += ' xmlns="http://www.w3.org/2000/svg"';
    }
    if (!/viewBox=/i.test(newAttrs)) {
      newAttrs += ' viewBox="0 0 800 480"';
    }
    if (!/\bwidth=/i.test(newAttrs)) {
      newAttrs += ' width="800"';
    }
    if (!/\bheight=/i.test(newAttrs)) {
      newAttrs += ' height="480"';
    }
    return `<svg${newAttrs}>`;
  });

  return svg;
}

async function generateEducationalSvgIllustrationSingleKey(apiKey, promptText, soalContextText, hasBackupKeys) {
  const sysPrompt = `Anda adalah ilustrator buku pelajaran SD Kurikulum Merdeka yang ahli membuat ilustrasi vektor SVG yang bersih, edukatif, proporsional, dan menarik untuk anak SD.

ATURAN WAJIB KODE SVG:
1. Keluarkan HANYA kode XML <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 480" width="800" height="480">...</svg> tanpa markdown, tanpa teks penjelasan di luar tag <svg>.
2. Selalu buat latar belakang kartu rapi di awal: <rect x="0" y="0" width="800" height="480" rx="24" fill="#f8fafc" stroke="#cbd5e1" stroke-width="3"/>.
3. Gunakan warna-warna cerah, kontras tinggi, dan ramah anak SD (biru #2563eb, hijau #16a34a, kuning/oranye #f59e0b, merah #dc2626, ungu #7c3aed, cokelat #92400e).
4. Semua elemen gambar harus berada di dalam koordinat aman (x: 40..760, y: 40..440) agar tidak terpotong.
5. Gunakan bentuk geometris bersih (<rect>, <circle>, <ellipse>, <polygon>, <path>, <line>, <g>) dengan detail visual yang jelas sehingga objek mudah dikenali siswa SD (misal: bagian tumbuhan/hewan, alat musik tradisional seperti angklung/kendang/gamelan/sasando, pola batik/ragam hias, gerakan olahraga/lapangan, bangun datar/pecahan/jam, rambu lalu lintas, simbol Pancasila, atau beberapa panel berlabel "Gambar A", "Gambar B", "Gambar C" jika diminta).
6. Jika deskripsi meminta beberapa panel (misalnya Panel A, Panel B, Panel C untuk soal menjodohkan), bagi area kanvas secara rapi dan sejajar menjadi kotak-kotak terpisah berdampingan dengan label huruf besar yang jelas ("Gambar A", "Gambar B", "Gambar C") di bagian atas setiap kotak, dan gambar objek berbeda sesuai deskripsi tiap panel.
7. Gunakan font sans-serif yang jelas (<text font-family="Arial, sans-serif" ...>) hanya untuk label singkat yang relevan (misal angka ukuran, nama bagian, atau label Gambar A, Gambar B, Gambar C). Jangan menuliskan jawaban soal pada gambar!
8. JANGAN gunakan tag <image> eksternal atau <script>.`;

  const userPrompt = `Buatlah ilustrasi vektor SVG edukatif untuk soal ujian SD berikut:
Deskripsi Ilustrasi: ${promptText}
Konteks Soal: ${soalContextText || promptText}`;

  const textRes = await callGeminiTextModelSingleKey(apiKey, {
    systemInstruction: { parts: [{ text: sysPrompt }] },
    contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
    generationConfig: {
      temperature: 0.4
    }
  }, hasBackupKeys);

  const rawText = extractTextFromGeminiResponse(textRes.data);
  const cleanSvg = sanitizeAndNormalizeSvg(rawText);

  return {
    ok: true,
    buffer: Buffer.from(cleanSvg, 'utf-8'),
    mimeType: 'image/svg+xml',
    ext: 'svg',
    model: `${textRes.model || 'gemini-2.5-flash'}-svg`
  };
}

async function generateImageWithFallback(promptText, soalContextText = '') {
  const orderedKeys = getOrderedKeyEntries();
  const hasBackupKeys = orderedKeys.length > 1;
  const defaultNativeModels = [
    'gemini-3.1-flash-lite-image',
    'gemini-2.5-flash-image'
  ];

  let lastErr = null;

  for (const entry of orderedKeys) {
    const apiKey = entry.key;
    try {
      if (!nativeRasterBlockedKeys.has(apiKey)) {
        const cachedImgModel = cachedWorkingImageModelByKey.get(apiKey);
        const modelsToTry = cachedImgModel
          ? [cachedImgModel, ...defaultNativeModels.filter(m => m !== cachedImgModel)]
          : defaultNativeModels;

        for (const m of modelsToTry) {
          const res = m.startsWith('imagen-')
            ? await tryImagenPredict(apiKey, m, promptText)
            : await tryGeminiNativeImage(apiKey, m, promptText);

          if (res.ok) {
            cachedWorkingImageModelByKey.set(apiKey, m);
            return { ...res, keyIndex: entry.keyIndex, totalKeys: entry.totalKeys };
          }

          if (res.freeTierBlocked) {
            nativeRasterBlockedKeys.add(apiKey);
            cachedWorkingImageModelByKey.delete(apiKey);
            break;
          }
        }
      }

      const svgRes = await generateEducationalSvgIllustrationSingleKey(apiKey, promptText, soalContextText, hasBackupKeys);
      return { ...svgRes, keyIndex: entry.keyIndex, totalKeys: entry.totalKeys };
    } catch (err) {
      lastErr = err;
      if (hasBackupKeys && isKeySwitchableError(err.status || 500, err.message)) {
        continue;
      }
      throw err;
    }
  }

  throw lastErr || new Error('Semua API Key Gemini gagal membuat ilustrasi gambar.');
}

async function ensureGambarSoalBucket(supabaseAdmin) {
  try {
    const { data: buckets } = await supabaseAdmin.storage.listBuckets();
    const exists = Array.isArray(buckets) && buckets.some(b => b.name === 'gambar-soal' || b.id === 'gambar-soal');
    if (!exists) {
      await supabaseAdmin.storage.createBucket('gambar-soal', {
        public: true,
        fileSizeLimit: 5242880
      });
    } else {
      await supabaseAdmin.storage.updateBucket('gambar-soal', {
        public: true,
        allowedMimeTypes: null
      }).catch(() => {});
    }
  } catch (e) {}
}


const VISUAL_KEYWORD_REGEX = /\b(gambar|bergambar|ilustrasi|foto|poster|denah|peta|diagram|grafik|simbol|rambu|lambang|bagan|sketsa|lukisan|komik|piktogram|visual)\b/i;

function stripNegativeVisualPhrases(text) {
  return String(text || '')
    .replace(/\b(tanpa|tidak|bukan)\s+(memakai\s+|menggunakan\s+|disertai\s+)?(gambar|bergambar|ilustrasi|foto|visual)\b/gi, ' ');
}

function textMentionsVisual(text) {
  const cleaned = stripNegativeVisualPhrases(text);
  if (!VISUAL_KEYWORD_REGEX.test(cleaned)) return false;

  // 1. Stimulus secara eksplisit menyajikan media visual
  if (/(?:disajikan|disediakan|diberikan|ditampilkan|terdapat|perhatikan|amati|cermati|lihatlah?|berdasarkan)\s+(?:sebuah\s+|beberapa\s+|sejumlah\s+|suatu\s+|dua\s+|2\s+|tiga\s+|3\s+)?(?:(?:pernyataan|kalimat|teks|tabel|cerita|soal)\s+(?:dan|serta|berupa|dengan)\s+(?:sebuah\s+)?)?(?:gambar|bergambar|ilustrasi|foto|poster|denah|peta|diagram|grafik|simbol|rambu|lambang|bagan|sketsa|lukisan|komik|piktogram|visual)/i.test(cleaned)) {
    return true;
  }

  // 2. Indikator meminta menjodohkan/mengacu langsung pada gambar
  if (/\b(?:gambar\s+(?:berikut|tersebut|di\s*(?:bawah|atas|samping))|soal\s+bergambar|berbasis\s+gambar)\b/i.test(cleaned)) {
    return true;
  }
  if (/\b(?:menjodohkan|jodohkan|pasangkan|cocokkan|hubungkan|tunjukkan|pilihlah)\b[^.!?\n]{0,80}\b(?:pada|dengan|ke)\s+(?:gambar|ilustrasi|foto|simbol|rambu|lambang|poster|denah|peta|diagram|bagan)\b/i.test(cleaned)) {
    return true;
  }

  // 3. Jika stimulusnya eksplisit "Disajikan [sebuah] pernyataan..." tanpa menyebutkan gambar sebagai stimulus/jodoh,
  //    maka soal cukup berupa teks (tidak perlu ilustrasi gambar stimulus).
  if (/\bdisajikan\s+(?:sebuah\s+|beberapa\s+)?pernyata+n\b/i.test(cleaned)) {
    return false;
  }

  return true;
}

function parseQuestionNumbersFromToken(tokenText) {
  const nums = new Set();
  const clean = String(tokenText || '')
    .replace(/no\.?\s*soal/gi, '')
    .replace(/nomor\s*soal/gi, '')
    .replace(/no\.?/gi, '')
    .trim();

  if (!clean || clean.length > 40) return nums;
  if (!/^[\d\s,;\-–—sSdD\.\/]+$/.test(clean)) return nums;

  const rangeRegex = /(\d{1,3})\s*(?:-|–|—|s\.?d\.?|s\/d)\s*(\d{1,3})/gi;
  let m;
  let remainder = clean;
  while ((m = rangeRegex.exec(clean)) !== null) {
    const start = Number(m[1]);
    const end = Number(m[2]);
    if (start >= 1 && end >= start && (end - start) <= 60) {
      for (let n = start; n <= end; n++) nums.add(n);
    }
    remainder = remainder.replace(m[0], ' ');
  }

  const singleMatches = remainder.match(/\b\d{1,3}\b/g) || [];
  for (const s of singleMatches) {
    const val = Number(s);
    if (val >= 1 && val <= 100) nums.add(val);
  }
  return nums;
}

function findKisiEntriesForNomor(kisiKisiText, nomorSoal) {
  const targetNum = Number(nomorSoal);
  if (!kisiKisiText || !targetNum) return [];

  const lines = String(kisiKisiText).split(/\r?\n/);
  const matched = [];
  let currentTableNomorCol = -1;
  let inScoringTable = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      currentTableNomorCol = -1;
      inScoringTable = false;
      continue;
    }
    if (/^\|[\s\-:|]+\|$/.test(line)) continue;

    if (line.startsWith('|')) {
      const cells = line.split('|').map(c => c.trim()).filter(Boolean);
      if (cells.length < 2) continue;

      const joinedLower = cells.map(c => c.toLowerCase()).join(' | ');
      const isHeaderRow = cells.some(c => /^(no\.?|nomor|nomor\s*soal|no\.?\s*soal|bentuk\s*soal|indikator\s*soal|tujuan\s*pembelajaran)$/i.test(c));
      if (isHeaderRow) {
        inScoringTable = /jumlah\s*soal|skor\s*setiap\s*soal|total\s*skor|pedoman\s*pen/i.test(joinedLower);
        currentTableNomorCol = cells.findIndex(c => /^(nomor\s*soal|no\.?\s*soal)$/i.test(c));
        if (currentTableNomorCol === -1) {
          currentTableNomorCol = cells.findIndex(c => /^(no\.?|nomor)$/i.test(c));
        }
        continue;
      }

      if (inScoringTable || /scor\s*maksimal|skor\s*maksimal|nilai\s*akhir/i.test(joinedLower)) {
        continue;
      }

      const candidateCells = [];
      if (currentTableNomorCol >= 0 && cells[currentTableNomorCol] !== undefined) {
        candidateCells.push(cells[currentTableNomorCol]);
      } else {
        candidateCells.push(cells[0]);
        if (cells.length >= 3) candidateCells.push(cells[cells.length - 1]);
        if (cells.length >= 4) candidateCells.push(cells[cells.length - 2]);
      }

      let rowMatchesNomor = false;
      for (const c of candidateCells) {
        const parsedSet = parseQuestionNumbersFromToken(c);
        if (parsedSet.has(targetNum)) {
          rowMatchesNomor = true;
          break;
        }
      }

      if (rowMatchesNomor) {
        matched.push(cells.join(' | '));
      }
    } else {
      currentTableNomorCol = -1;
      inScoringTable = /pedoman\s*(?:penskoran|penilaian)/i.test(line);
      if (inScoringTable) continue;

      const prefixMatch = line.match(/^(?:no\.?\s*)?(\d{1,3})(?:\s*(?:-|–|s\.?d\.?)\s*(\d{1,3}))?[\s\.\):\-]+(.+)$/i);
      if (prefixMatch) {
        const start = Number(prefixMatch[1]);
        const end = prefixMatch[2] ? Number(prefixMatch[2]) : start;
        if (targetNum >= start && targetNum <= end && (end - start) <= 60) {
          matched.push(line);
        }
      }
    }
  }

  return matched;
}

function shouldAllowImageForSoal(kisiKisiText, nomorSoal, item) {
  const matchedRows = findKisiEntriesForNomor(kisiKisiText, nomorSoal);

  // Jika baris kisi-kisi untuk nomor soal ini ditemukan secara eksplisit:
  // HANYA izinkan gambar jika baris kisi-kisi tersebut benar-benar meminta stimulus/jodoh gambar!
  if (matchedRows.length > 0) {
    return matchedRows.some(rowText => textMentionsVisual(rowText));
  }

  // Fallback jika format kisi-kisi tidak memakai tabel bernomor standar:
  // Wajib pakai_gambar === true DAN kutipan_kisi_gambar memang ada di dalam kisi_kisi
  if (item?.pakai_gambar !== true) return false;
  const quote = String(item?.kutipan_kisi_gambar || '').trim();
  if (quote.length < 6 || !textMentionsVisual(quote)) return false;

  const normKisi = String(kisiKisiText || '').toLowerCase().replace(/\s+/g, ' ');
  const normQuote = quote.toLowerCase().replace(/\s+/g, ' ');
  return normKisi.includes(normQuote);
}

function buildPanelPromptFromList(prompts, fallbackTopic = '') {
  const cleanPrompts = (Array.isArray(prompts) ? prompts : [])
    .map(p => String(p || '').trim())
    .filter(Boolean);
  if (cleanPrompts.length === 0) return '';
  const letters = ['A', 'B', 'C', 'D', 'E'];
  const panelDesc = cleanPrompts
    .slice(0, 5)
    .map((desc, idx) => `Gambar ${letters[idx] || (idx + 1)}: ${desc.replace(/^(?:ilustrasi|gambar)\s*/i, '')}`)
    .join('; ');
  const prefix = fallbackTopic ? `${fallbackTopic}. ` : '';
  return `Ilustrasi edukatif berisi ${Math.min(cleanPrompts.length, 5)} panel sejajar berlabel jelas (${panelDesc}). ${prefix}`.trim().slice(0, 460);
}

function stripAccidentalImageLeadIn(text) {
  if (!text) return '';
  return String(text)
    .replace(/^\s*(?:perhatikan|amati|lihatlah?|cermati)\s+gambar\s+(?:berikut|di\s+(?:bawah|samping|atas))\s*(?:ini)?\s*[!.:\-]?\s*/i, '')
    .trim();
}

module.exports = async (req, res) => {
  res.setHeader('Content-Type', 'application/json');

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const supabaseAdmin = getSupabaseAdmin();
    const authHeader = req.headers.authorization || '';
    const token = authHeader.replace('Bearer ', '').trim();
    if (!token) {
      return res.status(401).json({ error: 'Akses ditolak: Silakan login sebagai admin guru.' });
    }
    const { data: userData, error: userErr } = await supabaseAdmin.auth.getUser(token);
    if (userErr || !userData?.user) {
      return res.status(401).json({ error: 'Sesi login tidak valid atau kedaluwarsa. Silakan muat ulang halaman dan login ulang.' });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    const { action } = body || {};

    if (action === 'generate_questions') {
      return await handleGenerateQuestions(supabaseAdmin, body, res);
    } else if (action === 'generate_image') {
      return await handleGenerateImage(supabaseAdmin, body, res);
    } else if (action === 'sync_image_needs') {
      return await handleSyncImageNeeds(supabaseAdmin, body, res);
    } else {
      return res.status(400).json({ error: 'Action tidak dikenali.' });
    }
  } catch (err) {
    console.error('Error generate-soal:', err);
    const statusCode = /503|lonjakan trafik|high demand/i.test(err.message || '') ? 503 : 500;
    return res.status(statusCode).json({ error: err.message || 'Terjadi kesalahan pada server AI.' });
  }
};

async function handleGenerateQuestions(supabaseAdmin, body, res) {

  const { ujian_id, kisi_kisi, mapel, kelas, batch_label, start_urutan, target_instruksi, variasi_paket, expected_numbers } = body;

  const subMapelList = Array.isArray(mapel?.sub_mapel) && mapel.sub_mapel.length > 0
    ? `Mata pelajaran ini terbagi menjadi sub-mapel: ${mapel.sub_mapel.join(', ')}. Wajib isi field "sub_mapel" sesuai bagiannya.`
    : `Field "sub_mapel" diisi null.`;

  const variasiNote = variasi_paket
    ? `PENTING: Buatlah VARIASI PAKET BARU dengan cerita stimulus, nama tokoh, situasi kasus, dan pilihan jawaban yang BERBEDA dari paket sebelumnya, namun tetap menguji indikator kisi-kisi yang sama persis.`
    : ``;

  const cleanAiInstruction = String(mapel?.ai_instruction || '').replace(/\[VK:MATEMATIKA\]/g, '').trim();

  const systemPrompt = `Anda adalah pakar penyusun soal Asesmen Sumatif SD Kurikulum Merdeka untuk Siswa Kelas 6 SD Manisrenggo, Kecamatan Manisrenggo, Kabupaten Klaten.
Susunlah butir soal HOTS (penalaran, analisis kasus sehari-hari anak SD) secara akurat dan ringkas-padat berdasarkan kisi-kisi yang diberikan.

ATURAN MATA PELAJARAN (${mapel?.nama_mapel || ''} - Kelas ${kelas} SD):
- ${subMapelList}
- ${cleanAiInstruction}
- ${variasiNote}

ATURAN BENTUK SOAL & FORMAT KUNCI JAWABAN (WAJIB 100% SESUAI KISI-KISI):
- Setiap nomor WAJIB mengikuti bentuk soal yang tertulis pada kisi-kisi (jangan mengubah PG menjadi Menjodohkan atau sebaliknya).
1. "pg" (Pilihan Ganda Sederhana):
   - opsi: {"items": ["Teks opsi A", "Teks opsi B", "Teks opsi C", "Teks opsi D"]}
   - kunci_jawaban: {"index": 0}
   - bobot_skor: 1
2. "mcma" (Pilihan Ganda Kompleks - Pilih lebih dari 1 jawaban benar):
   - opsi: {"items": ["Pernyataan 1", "Pernyataan 2", "Pernyataan 3", "Pernyataan 4"], "jumlah_benar": 2}
   - kunci_jawaban: {"indices": [0, 2]}
   - bobot_skor: 1
3. "kategori" (Pilihan Ganda Kompleks Kategori Benar/Salah per pernyataan):
   - opsi: {"pernyataan": ["Pernyataan 1", "Pernyataan 2", "Pernyataan 3"], "label_benar": "Benar", "label_salah": "Salah"}
   - kunci_jawaban: {"jawaban": [true, false, true]}
   - bobot_skor: 1
4. "menjodohkan" (Pasangkan premis kiri dan pasangan kanan dengan garis penghubung):
   - ATURAN WAJIB JUMLAH BARIS: Setiap soal "menjodohkan" memiliki 3 pasangan yang SEIMBANG (jumlah item "kiri" dan "kanan" SAMA, 3 baris kiri dan 3 baris kanan). Pastikan premis utama dari indikator nomor soal tersebut menjadi salah satu pasangan!
   - Urutan "kanan" WAJIB diacak (tidak lurus 0, 1, 2) dan "kunci_jawaban.pasangan" berisi array indeks pasangan kanan untuk tiap baris kiri (misal [2, 0, 1]).
   - Pilih salah satu dari 2 format berikut SESUAI KISI-KISI:
     a) Jika kisi-kisi TIDAK menggunakan gambar pada soal menjodohkan ini:
        opsi: {"kiri": ["Premis Kiri 1", "Premis Kiri 2", "Premis Kiri 3"], "kanan": ["Pasangan A", "Pasangan B", "Pasangan C"]}
     b) Jika kisi-kisi menjodohkan pernyataan dengan GAMBAR (atau gambar dengan keterangan):
        Gunakan HANYA 1 gambar stimulus gabungan berisi 3 panel berlabel Gambar A, Gambar B, Gambar C!
        - Isi "stimulus.prompt_gambar": "Ilustrasi 3 panel sejajar: Gambar A (...), Gambar B (...), Gambar C (...)"
        - Isi opsi: {"kiri": ["Pernyataan 1", "Pernyataan 2", "Pernyataan 3"], "kanan": ["Gambar A", "Gambar B", "Gambar C"]} (atau sebaliknya jika gambar di kiri).
        - JANGAN mengisi "kiri_prompt_gambar" atau "kanan_prompt_gambar" agar 1 nomor soal tetap hanya memiliki 1 ilustrasi gambar!
   - kunci_jawaban: {"pasangan": [2, 0, 1]}
   - bobot_skor: 1
5. "bs" (Benar / Salah tunggal):
   - opsi: {"pernyataan": "Pernyataan yang dinilai benar atau salah"}
   - kunci_jawaban: {"jawaban": true}
   - bobot_skor: 1
6. "isian" (Isian singkat):
   - opsi: {"petunjuk": "Tulis jawaban singkat"}
   - kunci_jawaban: {"jawaban_benar": ["jawaban utama", "alternatif jawaban"]}
   - bobot_skor: 1
7. "uraian" (Uraian HOTS / 2 sub-pertanyaan):
   - Jika kisi-kisi meminta 2 pertanyaan dalam 1 nomor (misal bagian a dan b), isi opsi: {"sub_pertanyaan": ["Pertanyaan a...", "Pertanyaan b..."]}, jika 1 pertanyaan isi opsi: {"sub_pertanyaan": []}.
   - kunci_jawaban: {"rubrik": "Kriteria penilaian skor 2, skor 1, dan skor 0 beserta contoh jawaban ideal."}
   - bobot_skor: 2

ATURAN STIMULUS KELOMPOK (GRUP) & ILUSTRASI GAMBAR (KETAT SESUAI KISI-KISI):
- Jika beberapa nomor berada dalam 1 kelompok yang sama (misal "Grup 1" untuk nomor 1-3), berikan stimulus bacaan/tabel/komik LENGKAP pada nomor pertama grup tersebut, dan pada nomor berikutnya di grup yang sama cukup tulis "Lihat stimulus pada grup ini".
- ATURAN GAMBAR SANGAT KETAT (WAJIB 100% PATUH KISI-KISI & MAKSIMAL 1 GAMBAR PER NOMOR SOAL):
  1. DEFAULT untuk setiap soal adalah \`"pakai_gambar": false\`, \`"kutipan_kisi_gambar": ""\`, dan \`"prompt_gambar": ""\`. Satu nomor soal hanya boleh memiliki MAKSIMAL 1 ilustrasi gambar (pada \`stimulus.prompt_gambar\`).
  2. Set \`"pakai_gambar": true\` HANYA JIKA pada baris nomor soal tersebut di dalam Kisi-Kisi secara eksplisit meminta stimulus gambar atau menjodohkan dengan gambar (misal: \`Disajikan gambar...\`, \`Disajikan pernyataan dan gambar...\`, \`menjodohkan pada gambar...\`).
  3. Jika baris kisi-kisi menulis \`"Disajikan sebuah pernyataan..."\` TANPA menyajikan gambar (termasuk untuk soal pilihan ganda/isian/uraian biasa), WAJIB \`"pakai_gambar": false\` dan \`"prompt_gambar": ""\`.
  4. Jika \`"pakai_gambar": true\`:
     - Wajib salin penggalan kalimat dari kisi-kisi yang meminta gambar ke field \`"kutipan_kisi_gambar"\` (misal: \`"Disajikan gambar gerakan berjalan"\`).
     - Isi \`stimulus.prompt_gambar\` dengan deskripsi 1 ilustrasi edukatif yang jelas (untuk soal menjodohkan bergambar, buat deskripsi 1 gambar berisi panel Gambar A, Gambar B, Gambar C).
  5. Jika \`"pakai_gambar": false\`, DILARANG menulis kalimat \`"Perhatikan gambar berikut"\` atau \`"Amati gambar di samping"\` pada teks stimulus maupun pertanyaan!
- Jika indikator Bahasa Jawa Kelas 3 meminta "tulisan tegak bersambung", set stimulus.gaya_teks = "tegak_bersambung", selain itu "normal".

Keluarkan hasil HANYA berupa JSON valid berbentuk array of objects:
[
  {
    "nomor_soal": 1,
    "sub_mapel": null,
    "grup_kode": "Grup 1",
    "bentuk_soal": "pg",
    "pakai_gambar": false,
    "kutipan_kisi_gambar": "",
    "stimulus": {
      "teks": "Bacaan stimulus...",
      "gaya_teks": "normal",
      "tabel": null,
      "komik": null,
      "prompt_gambar": ""
    },
    "pertanyaan": "Pertanyaan soal...",
    "opsi": {},
    "bobot_skor": 1,
    "kunci_jawaban": {},
    "pembahasan": "Penjelasan singkat."
  }
]`;

  const userPrompt = `KISI-KISI LENGKAP MAPEL ${mapel?.nama_mapel || ''} KELAS ${kelas}:
${kisi_kisi}

TUGAS SAAT INI (${batch_label}):
${target_instruksi}
Pastikan hanya nomor pada rentang bagian ini saja yang dibuat, lengkap, HOTS, dan valid JSON.`;

  let soalList = [];
  let lastParseErr = null;
  for (let parseAttempt = 1; parseAttempt <= 2; parseAttempt++) {
    const geminiRes = await callGeminiTextModel({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      generationConfig: {
        temperature: parseAttempt === 1 ? 0.6 : 0.25,
        maxOutputTokens: 16384,
        responseMimeType: 'application/json'
      }
    });

    const rawText = extractTextFromGeminiResponse(geminiRes.data);
    try {
      const parsed = parseGeminiJson(rawText, true);
      if (Array.isArray(parsed) && parsed.length > 0) {
        soalList = parsed;
        break;
      }
      lastParseErr = new Error('Gemini tidak mengembalikan daftar soal.');
    } catch (e) {
      const finishReason = geminiRes.data?.candidates?.[0]?.finishReason || 'UNKNOWN';
      console.error(`Parse JSON Gemini gagal (attempt ${parseAttempt}, model=${geminiRes.model}, finishReason=${finishReason}):`, rawText.slice(0, 400));
      lastParseErr = e;
    }
  }

  if (!Array.isArray(soalList) || soalList.length === 0) {
    if (lastParseErr && lastParseErr.message !== 'JSON_PARSE_FAILED') {
      throw lastParseErr;
    }
    throw new Error('Gagal mem-parsing respons JSON dari Gemini. Silakan klik Generate ulang.');
  }

  // Jika expected_numbers dikirim dari frontend, filter & deduplikasi agar jumlah soal persis sesuai kisi-kisi
  const expectedSet = Array.isArray(expected_numbers) && expected_numbers.length > 0
    ? new Set(expected_numbers.map(n => Number(n)).filter(Boolean))
    : null;
  const seenNumbers = new Set();
  const filteredSoalList = [];
  for (const item of soalList) {
    const n = Number(item?.nomor_soal);
    if (expectedSet && n && !expectedSet.has(n)) continue;
    if (n && seenNumbers.has(n)) continue;
    if (n) seenNumbers.add(n);
    filteredSoalList.push(item);
  }
  const finalSoalList = filteredSoalList.length > 0 ? filteredSoalList : soalList;

  let currentUrutan = Number(start_urutan) || 1;
  const soalPayloads = [];
  const metaByUrutan = {};

  for (const item of finalSoalList) {
    const resolvedNomor = item.nomor_soal || currentUrutan;
    const allowImage = shouldAllowImageForSoal(kisi_kisi, resolvedNomor, item);

    const stim = item.stimulus || {};
    let cleanStimTeks = stim.teks || '';
    let cleanPertanyaan = item.pertanyaan || '';
    let cleanPromptGambar = allowImage ? String(stim.prompt_gambar || '').trim() : '';

    if (!allowImage) {
      cleanStimTeks = stripAccidentalImageLeadIn(cleanStimTeks);
      cleanPertanyaan = stripAccidentalImageLeadIn(cleanPertanyaan);
    }

    const stimulusPayload = {
      teks: cleanStimTeks,
      gaya_teks: stim.gaya_teks || 'normal',
      urls_gambar: [],
      tabel: stim.tabel || null,
      komik: stim.komik || null,
      prompt_gambar: cleanPromptGambar
    };

    const cleanOpsi = item.opsi || {};
    if ((item.bentuk_soal || 'pg') === 'menjodohkan') {
      const kiriArr = Array.isArray(cleanOpsi.kiri) ? [...cleanOpsi.kiri] : [];
      const kananArr = Array.isArray(cleanOpsi.kanan) ? [...cleanOpsi.kanan] : [];
      const kiriLen = kiriArr.length;
      const kananLen = kananArr.length;

      let rawKiriPrompts = Array.isArray(cleanOpsi.kiri_prompt_gambar) ? [...cleanOpsi.kiri_prompt_gambar] : [];
      let rawKananPrompts = Array.isArray(cleanOpsi.kanan_prompt_gambar) ? [...cleanOpsi.kanan_prompt_gambar] : [];

      if (!rawKiriPrompts.some(p => String(p || '').trim().length > 5) && kiriLen > 0) {
        if (kiriArr.every(txt => /^\s*(ilustrasi|gambar)\s+/i.test(String(txt || '')) && String(txt || '').trim().length > 18)) {
          rawKiriPrompts = kiriArr.map(txt => String(txt).trim());
        }
      }
      if (!rawKananPrompts.some(p => String(p || '').trim().length > 5) && kananLen > 0) {
        if (kananArr.every(txt => /^\s*(ilustrasi|gambar)\s+/i.test(String(txt || '')) && String(txt || '').trim().length > 18)) {
          rawKananPrompts = kananArr.map(txt => String(txt).trim());
        }
      }

      const hasKiriPrompts = allowImage && rawKiriPrompts.some(p => String(p || '').trim().length > 5);
      const hasKananPrompts = allowImage && rawKananPrompts.some(p => String(p || '').trim().length > 5);

      // Konsolidasikan menjadi MAKSIMAL 1 gambar stimulus berlabel (Gambar A, B, C) per nomor soal
      if (allowImage && !stimulusPayload.prompt_gambar) {
        if (hasKananPrompts && kananLen > 0) {
          stimulusPayload.prompt_gambar = buildPanelPromptFromList(rawKananPrompts, cleanPertanyaan);
          cleanOpsi.kanan = Array.from({ length: kananLen }, (_, idx) => `Gambar ${String.fromCharCode(65 + idx)}`);
        } else if (hasKiriPrompts && kiriLen > 0) {
          stimulusPayload.prompt_gambar = buildPanelPromptFromList(rawKiriPrompts, cleanPertanyaan);
          cleanOpsi.kiri = Array.from({ length: kiriLen }, (_, idx) => `Gambar ${String.fromCharCode(65 + idx)}`);
        }
      }

      delete cleanOpsi.kiri_prompt_gambar;
      delete cleanOpsi.kiri_gambar;
      delete cleanOpsi.kanan_prompt_gambar;
      delete cleanOpsi.kanan_gambar;
    }

    if (allowImage && !stimulusPayload.prompt_gambar) {
      const kisiRows = findKisiEntriesForNomor(kisi_kisi, resolvedNomor);
      const basis = (item.kutipan_kisi_gambar || kisiRows[0] || cleanPertanyaan).replace(/\|/g, ' ').trim();
      if ((item.bentuk_soal || 'pg') === 'menjodohkan') {
        const rightLabels = Array.isArray(cleanOpsi.kanan) && cleanOpsi.kanan.length > 0
          ? cleanOpsi.kanan
          : ['Gambar A', 'Gambar B', 'Gambar C'];
        const leftLabels = Array.isArray(cleanOpsi.kiri) ? cleanOpsi.kiri : [];
        const pasanganIdx = Array.isArray(item.kunci_jawaban?.pasangan) ? item.kunci_jawaban.pasangan : [];
        const panelPrompts = rightLabels.map((lbl, rIdx) => {
          const matchedLeftIdx = pasanganIdx.indexOf(rIdx);
          const desc = matchedLeftIdx >= 0 && leftLabels[matchedLeftIdx] ? leftLabels[matchedLeftIdx] : lbl;
          return desc;
        });
        stimulusPayload.prompt_gambar = buildPanelPromptFromList(panelPrompts, basis);
        if (!Array.isArray(cleanOpsi.kanan) || cleanOpsi.kanan.length === 0) {
          cleanOpsi.kanan = ['Gambar A', 'Gambar B', 'Gambar C'];
        }
      } else {
        stimulusPayload.prompt_gambar = `Ilustrasi edukatif untuk siswa SD Kelas ${kelas}: ${basis}`.slice(0, 260);
      }
    }

    soalPayloads.push({
      ujian_id,
      nomor_soal: item.nomor_soal || currentUrutan,
      sub_mapel: item.sub_mapel || null,
      grup_kode: item.grup_kode || 'Tunggal',
      bentuk_soal: item.bentuk_soal || 'pg',
      stimulus: stimulusPayload,
      pertanyaan: cleanPertanyaan,
      opsi: cleanOpsi,
      bobot_skor: item.bobot_skor || (item.bentuk_soal === 'uraian' ? 2 : 1),
      urutan: currentUrutan
    });

    metaByUrutan[currentUrutan] = {
      kunci_jawaban: item.kunci_jawaban || {},
      pembahasan: item.pembahasan || ''
    };

    currentUrutan++;
  }

  const { data: insertedSoalList, error: insertErr } = await supabaseAdmin
    .from('soal')
    .insert(soalPayloads)
    .select('id, nomor_soal, urutan, stimulus');

  if (insertErr || !insertedSoalList) {
    throw new Error(`Gagal menyimpan soal ke database: ${insertErr?.message || 'Unknown error'}`);
  }

  const kunciPayloads = insertedSoalList.map(row => ({
    soal_id: row.id,
    kunci_jawaban: metaByUrutan[row.urutan]?.kunci_jawaban || {},
    pembahasan: metaByUrutan[row.urutan]?.pembahasan || ''
  }));

  const { error: kunciErr } = await supabaseAdmin.from('kunci_soal').insert(kunciPayloads);
  if (kunciErr) {
    throw new Error(`Gagal menyimpan kunci jawaban: ${kunciErr.message}`);
  }

  const insertedIds = insertedSoalList.map(row => ({
    id: row.id,
    nomor_soal: row.nomor_soal,
    needs_image: Boolean(row.stimulus?.prompt_gambar && row.stimulus.prompt_gambar.trim().length > 5)
  }));

  return res.status(200).json({
    sukses: true,
    jumlah_dibuat: insertedIds.length,
    next_urutan: currentUrutan,
    soal_list: insertedIds
  });
}

async function handleGenerateImage(supabaseAdmin, body, res) {

  const { soal_id, prompt_gambar, replace_existing = false, target_type = 'stimulus', row_index = 0 } = body;
  if (!soal_id || !prompt_gambar) {
    return res.status(400).json({ error: 'soal_id dan prompt_gambar wajib diisi.' });
  }

  const { data: existingSoal, error: fetchErr } = await supabaseAdmin
    .from('soal')
    .select('stimulus, pertanyaan, opsi')
    .eq('id', soal_id)
    .single();

  if (fetchErr) {
    throw new Error(`Gagal membaca data soal untuk menempelkan gambar: ${fetchErr.message}`);
  }

  const stim = existingSoal?.stimulus || {};
  const opsi = existingSoal?.opsi || {};
  const soalContextText = `${stim.teks || ''} ${existingSoal?.pertanyaan || ''}`.trim();

  const imgResult = await generateImageWithFallback(prompt_gambar, soalContextText);
  const { buffer, mimeType, ext, model: usedModel, keyIndex, totalKeys } = imgResult;

  await ensureGambarSoalBucket(supabaseAdmin);

  const suffix = target_type === 'menjodohkan_kiri'
    ? `kiri${Number(row_index)}_`
    : (target_type === 'menjodohkan_kanan' ? `kanan${Number(row_index)}_` : '');
  const fileName = `ai_${soal_id}_${suffix}${Date.now()}.${ext}`;

  const { error: upErr } = await supabaseAdmin.storage
    .from('gambar-soal')
    .upload(fileName, buffer, { contentType: mimeType, upsert: true });

  if (upErr) {
    throw new Error(`Gagal upload gambar ke Storage Supabase (bucket gambar-soal): ${upErr.message}`);
  }

  const { data: pubUrlData } = supabaseAdmin.storage.from('gambar-soal').getPublicUrl(fileName);
  const publicUrl = pubUrlData?.publicUrl;
  if (!publicUrl) {
    throw new Error('Gagal mendapatkan URL publik gambar dari Supabase Storage.');
  }

  if (target_type === 'menjodohkan_kiri' || target_type === 'menjodohkan_kanan') {
    const isRight = target_type === 'menjodohkan_kanan';
    const itemsKey = isRight ? 'kanan' : 'kiri';
    const imgKey = isRight ? 'kanan_gambar' : 'kiri_gambar';
    const prmKey = isRight ? 'kanan_prompt_gambar' : 'kiri_prompt_gambar';

    const rIdx = Number(row_index) || 0;
    const sideLen = Array.isArray(opsi[itemsKey]) ? opsi[itemsKey].length : rIdx + 1;
    const imgArr = Array.isArray(opsi[imgKey]) ? [...opsi[imgKey]] : new Array(sideLen).fill('');
    const prmArr = Array.isArray(opsi[prmKey]) ? [...opsi[prmKey]] : new Array(sideLen).fill('');
    while (imgArr.length < sideLen) imgArr.push('');
    while (prmArr.length < sideLen) prmArr.push('');
    imgArr[rIdx] = publicUrl;
    prmArr[rIdx] = prompt_gambar;
    opsi[imgKey] = imgArr;
    opsi[prmKey] = prmArr;

    const { error: updateErr } = await supabaseAdmin
      .from('soal')
      .update({ opsi })
      .eq('id', soal_id);

    if (updateErr) {
      throw new Error(`Gagal menempelkan URL gambar ke baris menjodohkan: ${updateErr.message}`);
    }
  } else {
    const existingUrls = Array.isArray(stim.urls_gambar) ? stim.urls_gambar : [];
    stim.urls_gambar = replace_existing ? [publicUrl] : [...existingUrls, publicUrl];
    stim.prompt_gambar = prompt_gambar;

    const { error: updateErr } = await supabaseAdmin
      .from('soal')
      .update({ stimulus: stim })
      .eq('id', soal_id);

    if (updateErr) {
      throw new Error(`Gagal menempelkan URL gambar ke tabel soal: ${updateErr.message}`);
    }
  }

  return res.status(200).json({
    sukses: true,
    url: publicUrl,
    model: usedModel,
    used_key_slot: (keyIndex ?? 0) + 1,
    total_keys: totalKeys || 1
  });
}


async function handleSyncImageNeeds(supabaseAdmin, body, res) {
  const { ujian_id } = body || {};
  if (!ujian_id) {
    return res.status(400).json({ error: 'ujian_id wajib diisi.' });
  }

  const { data: ujianRow, error: ujErr } = await supabaseAdmin
    .from('ujian')
    .select('id, kelas, kisi_kisi_text, mata_pelajaran(nama_mapel)')
    .eq('id', ujian_id)
    .single();

  if (ujErr || !ujianRow) {
    throw new Error('Paket ujian tidak ditemukan.');
  }

  const kisiText = String(ujianRow.kisi_kisi_text || '').trim();
  if (!kisiText) {
    throw new Error('Teks kisi-kisi pada paket ujian ini kosong.');
  }

  const { data: soalRows, error: soalErr } = await supabaseAdmin
    .from('soal')
    .select('*')
    .eq('ujian_id', ujian_id)
    .order('urutan');

  if (soalErr) {
    throw new Error(`Gagal memuat soal: ${soalErr.message}`);
  }

  // Audit cepat via Gemini AI untuk membaca kisi-kisi secara menyeluruh
  let aiAllowedSet = null;
  try {
    const auditRes = await callGeminiTextModel({
      systemInstruction: {
        parts: [{
          text: `Anda adalah auditor kisi-kisi ujian SD. Tugas Anda membaca teks kisi-kisi lalu menentukan NOMOR SOAL mana saja yang secara eksplisit membutuhkan/menyajikan gambar, ilustrasi, foto, poster, denah, diagram, simbol, atau rambu. Jangan memasukkan soal yang hanya berupa teks bacaan, pernyataan, atau cerita tanpa gambar. Keluarkan HANYA JSON valid: {"nomor_bergambar": [1, 5]}`
        }]
      },
      contents: [{
        role: 'user',
        parts: [{
          text: `KISI-KISI MAPEL ${ujianRow.mata_pelajaran?.nama_mapel || ''} KELAS ${ujianRow.kelas}:
${kisiText}`
        }]
      }],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json'
      }
    });
    const rawAudit = extractTextFromGeminiResponse(auditRes.data) || '{}';
    const parsedAudit = parseGeminiJson(rawAudit, false);
    if (Array.isArray(parsedAudit.nomor_bergambar)) {
      aiAllowedSet = new Set(parsedAudit.nomor_bergambar.map(n => Number(n)).filter(Boolean));
    }
  } catch (e) {
    aiAllowedSet = null;
  }

  let dibersihkan = 0;
  let tetapBergambar = 0;

  for (const s of (soalRows || [])) {
    const num = Number(s.nomor_soal);
    const matchedRows = findKisiEntriesForNomor(kisiText, num);
    let butuhGambar = false;

    if (matchedRows.length > 0) {
      butuhGambar = matchedRows.some(r => textMentionsVisual(r));
    } else if (aiAllowedSet) {
      butuhGambar = aiAllowedSet.has(num);
    } else {
      butuhGambar = Boolean((s.stimulus?.prompt_gambar || '').trim().length > 5);
    }

    const stim = { ...(s.stimulus || {}) };
    const opsi = { ...(s.opsi || {}) };
    const hasUploadedUrls = Array.isArray(stim.urls_gambar) && stim.urls_gambar.length > 0;
    const hasUploadedJodoh = (Array.isArray(opsi.kiri_gambar) && opsi.kiri_gambar.some(Boolean))
      || (Array.isArray(opsi.kanan_gambar) && opsi.kanan_gambar.some(Boolean));

    let changed = false;

    if (!butuhGambar && !hasUploadedUrls && !hasUploadedJodoh) {
      if ((stim.prompt_gambar || '').trim()) {
        stim.prompt_gambar = '';
        changed = true;
      }
      if (Array.isArray(opsi.kiri_prompt_gambar)) {
        delete opsi.kiri_prompt_gambar;
        delete opsi.kiri_gambar;
        changed = true;
      }
      if (Array.isArray(opsi.kanan_prompt_gambar)) {
        delete opsi.kanan_prompt_gambar;
        delete opsi.kanan_gambar;
        changed = true;
      }
      const cleanedTeks = stripAccidentalImageLeadIn(stim.teks || '');
      const cleanedPert = stripAccidentalImageLeadIn(s.pertanyaan || '');
      if (cleanedTeks !== (stim.teks || '')) {
        stim.teks = cleanedTeks;
        changed = true;
      }
      if (changed || cleanedPert !== (s.pertanyaan || '')) {
        dibersihkan++;
        await supabaseAdmin
          .from('soal')
          .update({
            stimulus: stim,
            opsi,
            pertanyaan: cleanedPert
          })
          .eq('id', s.id);
      }
      continue;
    }

    // Konsolidasikan multi-gambar pada soal menjodohkan menjadi 1 gambar panel (jika belum ada gambar yang diupload manual)
    if (butuhGambar && s.bentuk_soal === 'menjodohkan' && !hasUploadedJodoh) {
      const kananPrompts = Array.isArray(opsi.kanan_prompt_gambar) ? opsi.kanan_prompt_gambar.filter(p => String(p || '').trim().length > 5) : [];
      const kiriPrompts = Array.isArray(opsi.kiri_prompt_gambar) ? opsi.kiri_prompt_gambar.filter(p => String(p || '').trim().length > 5) : [];

      if (kananPrompts.length > 0) {
        if (!(stim.prompt_gambar || '').trim()) {
          stim.prompt_gambar = buildPanelPromptFromList(opsi.kanan_prompt_gambar, s.pertanyaan || '');
        }
        const len = Array.isArray(opsi.kanan) ? opsi.kanan.length : kananPrompts.length;
        opsi.kanan = Array.from({ length: len }, (_, idx) => `Gambar ${String.fromCharCode(65 + idx)}`);
        delete opsi.kanan_prompt_gambar;
        delete opsi.kanan_gambar;
        changed = true;
      }
      if (kiriPrompts.length > 0) {
        if (!(stim.prompt_gambar || '').trim()) {
          stim.prompt_gambar = buildPanelPromptFromList(opsi.kiri_prompt_gambar, s.pertanyaan || '');
        }
        const len = Array.isArray(opsi.kiri) ? opsi.kiri.length : kiriPrompts.length;
        opsi.kiri = Array.from({ length: len }, (_, idx) => `Gambar ${String.fromCharCode(65 + idx)}`);
        delete opsi.kiri_prompt_gambar;
        delete opsi.kiri_gambar;
        changed = true;
      }
    }

    if (changed) {
      dibersihkan++;
      await supabaseAdmin
        .from('soal')
        .update({ stimulus: stim, opsi })
        .eq('id', s.id);
    }
    tetapBergambar++;
  }

  return res.status(200).json({
    sukses: true,
    total_soal: (soalRows || []).length,
    butuh_gambar: tetapBergambar,
    dibersihkan
  });
}
