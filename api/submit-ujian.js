const { createClient } = require('@supabase/supabase-js');

let cachedEvalModel = null;

function getSupabaseAdmin() {
  const supabaseUrl = (process.env.SUPABASE_URL || '').trim();
  const supabaseServiceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!supabaseUrl || !supabaseServiceKey) {
    throw new Error('Konfigurasi SUPABASE_URL atau SUPABASE_SERVICE_ROLE_KEY belum lengkap di Vercel.');
  }
  return createClient(supabaseUrl, supabaseServiceKey, {
    auth: { autoRefreshToken: false, persistSession: false }
  });
}

function normalizeMathAnswer(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  const vulgarMap = {
    '½': '1/2', '⅓': '1/3', '⅔': '2/3', '¼': '1/4', '¾': '3/4',
    '⅕': '1/5', '⅖': '2/5', '⅗': '3/5', '⅘': '4/5', '⅙': '1/6', '⅚': '5/6',
    '⅛': '1/8', '⅜': '3/8', '⅝': '5/8', '⅞': '7/8'
  };
  for (const [ch, rep] of Object.entries(vulgarMap)) {
    s = s.replace(new RegExp(`(\\d)\\s*${ch}`, 'g'), `$1 ${rep}`).replace(new RegExp(ch, 'g'), rep);
  }
  const supMap = { '⁰':'0','¹':'1','²':'2','³':'3','⁴':'4','⁵':'5','⁶':'6','⁷':'7','⁸':'8','⁹':'9','⁻':'-','⁺':'+','ⁿ':'n' };
  const subMap = { '₀':'0','₁':'1','₂':'2','₃':'3','₄':'4','₅':'5','₆':'6','₇':'7','₈':'8','₉':'9','₋':'-','₊':'+' };
  s = s
    .replace(/([⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺ⁿ]+)⁄([₀₁₂₃₄₅₆₇₈₉₋₊]+)/g, (_, n, d) => {
      const nn = Array.from(n).map(c => supMap[c] || c).join('');
      const dd = Array.from(d).map(c => subMap[c] || c).join('');
      return `${nn}/${dd}`;
    })
    .replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺ⁿ]+/g, m => '^' + Array.from(m).map(c => supMap[c] || c).join(''))
    .replace(/[₀₁₂₃₄₅₆₇₈₉₋₊]+/g, m => '_' + Array.from(m).map(c => subMap[c] || c).join(''))
    .replace(/(\d)\s*\\frac\{([^{}]+)\}\{([^{}]+)\}/g, '$1 $2/$3')
    .replace(/\\frac\{([^{}]+)\}\{([^{}]+)\}/g, '$1/$2')
    .replace(/\\sqrt\[([^{}\]]+)\]\{([^{}]+)\}/g, 'root($1,$2)')
    .replace(/\\sqrt\{([^{}]+)\}/g, 'sqrt($1)')
    .replace(/√([0-9a-zA-Z]+)/g, 'sqrt($1)')
    .replace(/\^\{([^{}]+)\}/g, '^$1')
    .replace(/_\{([^{}]+)\}/g, '_$1')
    .replace(/[×·]/g, '*')
    .replace(/[÷]/g, '/')
    .replace(/\s*\/\s*/g, '/')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return s;
}

function isRetryableStatus(status) {
  return status === 404 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function getGeminiKeysForEval() {
  const rawList = [
    process.env.GEMINI_API_KEY || '',
    process.env.GEMINI_API_KEYS || ''
  ];
  for (let i = 1; i <= 20; i++) {
    if (process.env[`GEMINI_API_KEY_${i}`]) rawList.push(process.env[`GEMINI_API_KEY_${i}`]);
  }
  const seen = new Set();
  const keys = [];
  for (const raw of rawList) {
    for (const part of String(raw).split(/[,;\r\n]+/)) {
      const k = part.trim();
      if (k && !seen.has(k)) {
        seen.add(k);
        keys.push(k);
      }
    }
  }
  return keys;
}

async function callGeminiEvalModelSingleKey(apiKey, payload) {
  const baseModels = ['gemini-3.1-flash-lite', 'gemini-3.5-flash', 'gemini-3.8-flash', 'gemini-flash-lite-latest'];
  const preferredModels = cachedEvalModel
    ? [cachedEvalModel, ...baseModels.filter(m => m !== cachedEvalModel)]
    : baseModels;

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
          signal: AbortSignal.timeout(15000),
          body: JSON.stringify(payload)
        }
      );
    } catch (_) {
      continue;
    }
    if (resp.ok) {
      cachedEvalModel = modelName;
      return await resp.json();
    }
    if (cachedEvalModel === modelName) {
      cachedEvalModel = null;
    }
    if (!isRetryableStatus(resp.status)) return null;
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
        const retryResp = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${candidate}:generateContent?key=${apiKey}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(15000),
            body: JSON.stringify(payload)
          }
        );
        if (retryResp.ok) {
          cachedEvalModel = candidate;
          return await retryResp.json();
        }
      }
    }
  } catch (_) {}
  return null;
}

async function callGeminiEvalModel(keys, payload) {
  for (const key of keys) {
    const res = await callGeminiEvalModelSingleKey(key, payload);
    if (res) return res;
  }
  return null;
}

module.exports = async (req, res) => {
  res.setHeader('Content-Type', 'application/json');

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const supabaseAdmin = getSupabaseAdmin();
    const geminiApiKeys = getGeminiKeysForEval();

    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    const { action = 'submit', ujian_id, siswa_id, pin, jawaban_siswa = {}, jumlah_pindah_tab = 0 } = body || {};

    if (action === 'manage_mapel') {
      const authHeader = req.headers.authorization || '';
      const token = authHeader.replace('Bearer ', '').trim();
      if (!token) {
        return res.status(401).json({ error: 'Akses ditolak: Silakan login sebagai admin guru.' });
      }
      const { data: userData, error: userErr } = await supabaseAdmin.auth.getUser(token);
      if (userErr || !userData?.user) {
        return res.status(401).json({ error: 'Sesi admin tidak valid atau kedaluwarsa.' });
      }

      const { op = 'list', id, payload = {} } = body || {};
      if (op === 'list') {
        const { data: rows, error: listErr } = await supabaseAdmin
          .from('mata_pelajaran')
          .select('*')
          .order('nama_mapel');
        if (listErr) {
          return res.status(500).json({ error: listErr.message });
        }
        return res.status(200).json({ sukses: true, data: rows || [] });
      }

      if (op === 'toggle') {
        if (!id) return res.status(400).json({ error: 'ID mata pelajaran wajib diisi.' });
        const { error: togErr } = await supabaseAdmin
          .from('mata_pelajaran')
          .update({ is_active: Boolean(payload?.is_active) })
          .eq('id', id);
        if (togErr) return res.status(500).json({ error: togErr.message });
        return res.status(200).json({ sukses: true });
      }

      if (op === 'delete') {
        if (!id) return res.status(400).json({ error: 'ID mata pelajaran wajib diisi.' });
        const { error: delErr } = await supabaseAdmin
          .from('mata_pelajaran')
          .delete()
          .eq('id', id);
        if (delErr) return res.status(400).json({ error: delErr.message });
        return res.status(200).json({ sukses: true });
      }

      if (op === 'save') {
        const nama = String(payload?.nama_mapel || '').trim();
        if (!nama) return res.status(400).json({ error: 'Nama mata pelajaran wajib diisi.' });
        const allowedKb = new Set(['none', 'hijaiyah', 'aksara_jawa', 'matematika']);
        const keyboard = allowedKb.has(payload?.keyboard_mode) ? payload.keyboard_mode : 'none';
        const subArr = Array.isArray(payload?.sub_mapel)
          ? payload.sub_mapel.map(s => String(s || '').trim()).filter(Boolean)
          : [];
        const tts = String(payload?.tts_lang || 'id-ID').trim() || 'id-ID';
        const cleanInstruksi = String(payload?.ai_instruction || '').replace(/\[VK:MATEMATIKA\]/g, '').trim();

        const runSave = async (targetId) => {
          const baseRow = {
            nama_mapel: nama,
            sub_mapel: subArr,
            keyboard_mode: keyboard,
            tts_lang: tts,
            ai_instruction: cleanInstruksi
          };
          if (targetId) baseRow.is_active = true;

          let resSave = targetId
            ? await supabaseAdmin.from('mata_pelajaran').update(baseRow).eq('id', targetId)
            : await supabaseAdmin.from('mata_pelajaran').insert(baseRow);

          const errTxt = `${resSave.error?.message || ''} ${resSave.error?.details || ''}`;
          if (
            resSave.error &&
            keyboard === 'matematika' &&
            resSave.error.code !== '23505' &&
            (resSave.error.code === '23514' || resSave.error.code === '22P02' || /check constraint|keyboard_mode|invalid input value for enum/i.test(errTxt))
          ) {
            const tagged = cleanInstruksi ? `${cleanInstruksi}\n[VK:MATEMATIKA]` : '[VK:MATEMATIKA]';
            const fbRow = { ...baseRow, keyboard_mode: 'none', ai_instruction: tagged };
            resSave = targetId
              ? await supabaseAdmin.from('mata_pelajaran').update(fbRow).eq('id', targetId)
              : await supabaseAdmin.from('mata_pelajaran').insert(fbRow);
          }
          return resSave.error || null;
        };

        let targetId = id ? String(id).trim() : '';
        let saveErr = await runSave(targetId);

        if (saveErr && !targetId && (saveErr.code === '23505' || /duplicate key|unique constraint|already exists/i.test(`${saveErr.message || ''} ${saveErr.details || ''}`))) {
          const { data: existingRow } = await supabaseAdmin
            .from('mata_pelajaran')
            .select('id')
            .ilike('nama_mapel', nama)
            .maybeSingle();
          if (existingRow?.id) {
            saveErr = await runSave(existingRow.id);
          }
        }

        if (saveErr) return res.status(400).json({ error: saveErr.message });
        return res.status(200).json({ sukses: true });
      }

      return res.status(400).json({ error: 'Operasi manage_mapel tidak dikenal.' });
    }

    if (action === 'admin_db') {
      const authHeader = req.headers.authorization || '';
      const token = authHeader.replace('Bearer ', '').trim();
      if (!token) {
        return res.status(401).json({ error: 'Akses ditolak: Silakan login sebagai admin guru.' });
      }
      const { data: userData, error: userErr } = await supabaseAdmin.auth.getUser(token);
      if (userErr || !userData?.user) {
        return res.status(401).json({ error: 'Sesi admin tidak valid atau kedaluwarsa.' });
      }

      const ALLOWED_TABLES = new Set([
        'mata_pelajaran', 'ujian', 'soal', 'kunci_soal', 'siswa', 'hasil_ujian', 'live_proctor'
      ]);
      const table = String(body?.table || '').trim();
      if (!ALLOWED_TABLES.has(table)) {
        return res.status(400).json({ error: 'Tabel tidak diizinkan.' });
      }

      const op = String(body?.op || 'select').trim();
      const selectCols = body?.selectCols ? String(body.selectCols) : null;
      const filters = Array.isArray(body?.filters) ? body.filters : [];
      const orders = Array.isArray(body?.orders) ? body.orders : [];
      const singleMode = body?.singleMode || null;

      let q = supabaseAdmin.from(table);
      if (op === 'select') {
        q = q.select(selectCols || '*');
      } else if (op === 'insert') {
        q = q.insert(body?.payload);
        if (selectCols !== null) q = q.select(selectCols || '*');
      } else if (op === 'update') {
        q = q.update(body?.payload);
        if (selectCols !== null) q = q.select(selectCols || '*');
      } else if (op === 'upsert') {
        q = q.upsert(body?.payload, body?.upsertOpts || undefined);
        if (selectCols !== null) q = q.select(selectCols || '*');
      } else if (op === 'delete') {
        q = q.delete();
        if (selectCols !== null) q = q.select(selectCols || '*');
      } else {
        return res.status(400).json({ error: 'Operasi database tidak valid.' });
      }

      for (const f of filters) {
        const col = String(f?.col || '').trim();
        if (!/^[a-zA-Z0-9_]+$/.test(col)) continue;
        if (f.type === 'eq') q = q.eq(col, f.val);
        else if (f.type === 'in' && Array.isArray(f.val)) q = q.in(col, f.val);
        else if (f.type === 'ilike') q = q.ilike(col, f.val);
      }

      for (const o of orders) {
        const col = String(o?.col || '').trim();
        if (!/^[a-zA-Z0-9_]+$/.test(col)) continue;
        q = q.order(col, { ascending: o?.ascending !== false });
      }

      if (singleMode === 'single') q = q.single();
      else if (singleMode === 'maybeSingle') q = q.maybeSingle();

      const { data: qData, error: qErr } = await q;
      if (qErr) {
        return res.status(200).json({
          data: null,
          error: { message: qErr.message, code: qErr.code, details: qErr.details, hint: qErr.hint }
        });
      }
      return res.status(200).json({ data: qData, error: null });
    }

    if (action === 'update_manual_score') {
      const authHeader = req.headers.authorization || '';
      const token = authHeader.replace('Bearer ', '').trim();
      if (!token) {
        return res.status(401).json({ error: 'Akses ditolak: Silakan login sebagai admin guru.' });
      }
      const { data: userData, error: userErr } = await supabaseAdmin.auth.getUser(token);
      if (userErr || !userData?.user) {
        return res.status(401).json({ error: 'Sesi admin tidak valid atau kedaluwarsa.' });
      }

      const { hasil_id, updates = {} } = body || {};
      if (!hasil_id || typeof updates !== 'object') {
        return res.status(400).json({ error: 'Data hasil_id dan updates wajib diisi.' });
      }

      const { data: existingHasil, error: hasilErr } = await supabaseAdmin
        .from('hasil_ujian')
        .select('*')
        .eq('id', hasil_id)
        .single();

      if (hasilErr || !existingHasil) {
        return res.status(404).json({ error: 'Data hasil ujian siswa tidak ditemukan.' });
      }

      const { data: soalList, error: soalErr } = await supabaseAdmin
        .from('soal')
        .select('id, bobot_skor, sub_mapel')
        .eq('ujian_id', existingHasil.ujian_id)
        .order('urutan', { ascending: true });

      if (soalErr || !soalList) {
        return res.status(500).json({ error: 'Gagal memuat daftar soal untuk penghitungan ulang.' });
      }

      const oldPerSoal = existingHasil.detail_skor?.per_soal || {};
      const newPerSoal = {};
      const subMapelStats = {};
      let skorPerolehan = 0;
      let skorMaksimal = 0;

      for (const s of soalList) {
        const bobot = Number(s.bobot_skor) || 1;
        skorMaksimal += bobot;
        if (s.sub_mapel && !subMapelStats[s.sub_mapel]) {
          subMapelStats[s.sub_mapel] = { perolehan: 0, maksimal: 0 };
        }
        if (s.sub_mapel) {
          subMapelStats[s.sub_mapel].maksimal += bobot;
        }

        const prev = oldPerSoal[s.id] || { skor: 0, maksimal: bobot, catatan_ai: '' };
        const upd = updates[s.id];
        let skor = Number(prev.skor) || 0;
        let catatan = String(prev.catatan_ai || '');

        if (upd && typeof upd === 'object') {
          if (upd.skor !== undefined && upd.skor !== null && upd.skor !== '') {
            skor = Math.max(0, Math.min(bobot, Number(upd.skor)));
            if (!Number.isFinite(skor)) skor = 0;
          }
          if (upd.catatan_ai !== undefined) {
            catatan = String(upd.catatan_ai || '').trim();
          }
        }

        newPerSoal[s.id] = { skor, maksimal: bobot, catatan_ai: catatan };
        skorPerolehan += skor;
        if (s.sub_mapel && subMapelStats[s.sub_mapel]) {
          subMapelStats[s.sub_mapel].perolehan += skor;
        }
      }

      const nilaiAkhir = skorMaksimal > 0 ? Number(((skorPerolehan / skorMaksimal) * 100).toFixed(2)) : 0;
      const nilaiSubMapel = {};
      for (const [subName, st] of Object.entries(subMapelStats)) {
        nilaiSubMapel[subName] = {
          perolehan: st.perolehan,
          maksimal: st.maksimal,
          nilai: st.maksimal > 0 ? Number(((st.perolehan / st.maksimal) * 100).toFixed(2)) : 0
        };
      }

      const updatedDetailSkor = {
        skor_perolehan: skorPerolehan,
        skor_maksimal: skorMaksimal,
        per_soal: newPerSoal,
        sub_mapel: nilaiSubMapel
      };

      const { data: savedHasil, error: updErr } = await supabaseAdmin
        .from('hasil_ujian')
        .update({
          skor_akhir: nilaiAkhir,
          detail_skor: updatedDetailSkor,
          status_koreksi: 'selesai'
        })
        .eq('id', hasil_id)
        .select('*')
        .single();

      if (updErr) {
        return res.status(500).json({ error: 'Gagal memperbarui nilai siswa: ' + updErr.message });
      }

      return res.status(200).json({ sukses: true, hasil: savedHasil });
    }

    const { data: siswa, error: siswaErr } = await supabaseAdmin
      .from('siswa')
      .select('id, nama_lengkap, kelas, pin_akses')
      .eq('id', siswa_id)
      .single();

    if (siswaErr || !siswa || siswa.pin_akses !== String(pin || '').trim()) {
      return res.status(401).json({ error: 'PIN siswa tidak valid.' });
    }

    if (action === 'get_soal_siswa') {
      const { data: soalRows, error: soalErr } = await supabaseAdmin
        .from('soal')
        .select('*')
        .eq('ujian_id', ujian_id)
        .order('urutan', { ascending: true });
      if (soalErr) {
        return res.status(500).json({ error: 'Gagal memuat soal ujian: ' + soalErr.message });
      }
      return res.status(200).json({ sukses: true, soal: soalRows || [] });
    }

    if (action === 'proctor_heartbeat') {
      const { status_aktivitas = 'mengerjakan', nomor_terakhir = 1 } = body || {};
      await supabaseAdmin
        .from('live_proctor')
        .upsert({
          ujian_id,
          siswa_id,
          status_aktivitas: String(status_aktivitas || 'mengerjakan'),
          nomor_terakhir: Number(nomor_terakhir) || 1,
          jumlah_pindah_tab: Number(jumlah_pindah_tab) || 0,
          terakhir_aktif: new Date().toISOString()
        });
      return res.status(200).json({ sukses: true });
    }

    if (action === 'get_review') {
      const { data: existingHasil } = await supabaseAdmin
        .from('hasil_ujian')
        .select('*')
        .eq('ujian_id', ujian_id)
        .eq('siswa_id', siswa_id)
        .single();

      if (!existingHasil) {
        return res.status(404).json({ error: 'Hasil ujian belum ditemukan.' });
      }

      const { data: soalList } = await supabaseAdmin
        .from('soal')
        .select('*')
        .eq('ujian_id', ujian_id)
        .order('urutan', { ascending: true });

      const soalIds = (soalList || []).map(s => s.id);
      const { data: kunciList } = await supabaseAdmin
        .from('kunci_soal')
        .select('*')
        .in('soal_id', soalIds);

      return res.status(200).json({
        sukses: true,
        hasil: existingHasil,
        soal: soalList || [],
        kunci: kunciList || []
      });
    }

    const { data: duplicateCheck } = await supabaseAdmin
      .from('hasil_ujian')
      .select('id')
      .eq('ujian_id', ujian_id)
      .eq('siswa_id', siswa_id)
      .maybeSingle();

    if (duplicateCheck) {
      return res.status(409).json({ error: 'Jawaban ujianmu sudah tercatat sebelumnya.' });
    }

    const { data: soalList, error: soalErr } = await supabaseAdmin
      .from('soal')
      .select('*')
      .eq('ujian_id', ujian_id)
      .order('urutan', { ascending: true });

    if (soalErr || !soalList) {
      throw new Error('Gagal memuat daftar soal untuk penilaian.');
    }

    const soalIds = soalList.map(s => s.id);
    const { data: kunciList } = await supabaseAdmin
      .from('kunci_soal')
      .select('*')
      .in('soal_id', soalIds);

    const kunciMap = {};
    (kunciList || []).forEach(k => {
      kunciMap[k.soal_id] = k;
    });

    let skorPerolehan = 0;
    let skorMaksimal = 0;
    const skorPerSoal = {};
    const subMapelStats = {};
    const uraianBatch = [];

    for (const s of soalList) {
      const bobot = Number(s.bobot_skor) || 1;
      skorMaksimal += bobot;
      if (s.sub_mapel) {
        if (!subMapelStats[s.sub_mapel]) subMapelStats[s.sub_mapel] = { perolehan: 0, maksimal: 0 };
        subMapelStats[s.sub_mapel].maksimal += bobot;
      }

      const kObj = kunciMap[s.id]?.kunci_jawaban || {};
      const ans = jawaban_siswa[s.id];
      let earned = 0;

      if (s.bentuk_soal === 'pg') {
        if (ans !== undefined && ans !== null && Number(ans) === Number(kObj.index)) {
          earned = bobot;
        }
      } else if (s.bentuk_soal === 'mcma') {
        const expected = Array.isArray(kObj.indices) ? [...kObj.indices].map(Number).sort() : [];
        const actual = Array.isArray(ans) ? [...ans].map(Number).sort() : [];
        if (expected.length > 0 && expected.length === actual.length && expected.every((v, i) => v === actual[i])) {
          earned = bobot;
        }
      } else if (s.bentuk_soal === 'kategori') {
        const expected = Array.isArray(kObj.jawaban) ? kObj.jawaban : [];
        const actual = Array.isArray(ans) ? ans : [];
        if (expected.length > 0 && expected.every((v, i) => Boolean(v) === Boolean(actual[i]))) {
          earned = bobot;
        }
      } else if (s.bentuk_soal === 'menjodohkan') {
        const expected = Array.isArray(kObj.pasangan) ? kObj.pasangan.map(Number) : [];
        const actual = Array.isArray(ans) ? ans : [];
        if (
          expected.length > 0 &&
          expected.every((v, i) => actual[i] !== '' && actual[i] !== null && actual[i] !== undefined && Number(actual[i]) === v)
        ) {
          earned = bobot;
        }
      } else if (s.bentuk_soal === 'bs') {
        if (ans !== undefined && ans !== null && Boolean(ans) === Boolean(kObj.jawaban)) {
          earned = bobot;
        }
      } else if (s.bentuk_soal === 'isian') {
        const cleanAns = String(ans || '').trim().toLowerCase().replace(/\s+/g, ' ');
        const mathAns = normalizeMathAnswer(ans);
        const validList = Array.isArray(kObj.jawaban_benar)
          ? kObj.jawaban_benar.map(x => String(x).trim().toLowerCase().replace(/\s+/g, ' '))
          : [];
        const validMathList = Array.isArray(kObj.jawaban_benar)
          ? kObj.jawaban_benar.map(x => normalizeMathAnswer(x))
          : [];
        if ((cleanAns && validList.includes(cleanAns)) || (mathAns && validMathList.includes(mathAns))) {
          earned = bobot;
        }
      } else if (s.bentuk_soal === 'uraian') {
        const textAns = typeof ans === 'object' && ans !== null
          ? `Bagian a: ${ans.a || '-'} | Bagian b: ${ans.b || '-'}`
          : String(ans || '').trim();

        if (textAns && textAns !== '-' && textAns !== 'Bagian a: - | Bagian b: -') {
          uraianBatch.push({
            soal_id: s.id,
            nomor_soal: s.nomor_soal,
            pertanyaan: s.pertanyaan,
            sub_pertanyaan: s.opsi?.sub_pertanyaan || [],
            rubrik: kObj.rubrik || '',
            jawaban_siswa: textAns,
            bobot_maks: bobot
          });
        }
      }

      skorPerSoal[s.id] = { skor: earned, maksimal: bobot, catatan_ai: '' };
      skorPerolehan += earned;
      if (s.sub_mapel) {
        subMapelStats[s.sub_mapel].perolehan += earned;
      }
    }

    let statusKoreksi = 'selesai';
    if (uraianBatch.length > 0 && geminiApiKeys.length > 0) {
      try {
        const evalPrompt = `Anda adalah guru SD yang mengoreksi jawaban uraian siswa kelas ${siswa.kelas} SD secara objektif, adil, dan ramah anak.
Berikan skor integer (0 sampai bobot_maks) untuk setiap soal berikut berdasarkan rubriknya, serta catatan singkat 1 kalimat dalam bahasa Indonesia.
Keluarkan HANYA JSON array: [{"soal_id": "...", "skor": 2, "catatan": "..."}]

DATA JAWABAN URAIAN SISWA:
${JSON.stringify(uraianBatch)}`;

        const aiJson = await callGeminiEvalModel(geminiApiKeys, {
          contents: [{ role: 'user', parts: [{ text: evalPrompt }] }],
          generationConfig: {
            temperature: 0.2,
            responseMimeType: 'application/json'
          }
        });

        if (aiJson) {
          const parts = aiJson?.candidates?.[0]?.content?.parts || [];
          const rawEval = parts.filter(p => !p.thought && typeof p.text === 'string').map(p => p.text).join('\n') || '[]';
          const gradedList = JSON.parse(rawEval);
          for (const g of gradedList) {
            const targetSoal = soalList.find(item => item.id === g.soal_id);
            if (targetSoal && skorPerSoal[g.soal_id]) {
              const validScore = Math.max(0, Math.min(Number(targetSoal.bobot_skor) || 2, Math.round(Number(g.skor) || 0)));
              skorPerSoal[g.soal_id].skor = validScore;
              skorPerSoal[g.soal_id].catatan_ai = g.catatan || '';
              skorPerolehan += validScore;
              if (targetSoal.sub_mapel && subMapelStats[targetSoal.sub_mapel]) {
                subMapelStats[targetSoal.sub_mapel].perolehan += validScore;
              }
            }
          }
        } else {
          statusKoreksi = 'perlu_review_uraian';
        }
      } catch (e) {
        statusKoreksi = 'perlu_review_uraian';
      }
    }

    const nilaiAkhir = skorMaksimal > 0 ? Number(((skorPerolehan / skorMaksimal) * 100).toFixed(2)) : 0;

    const nilaiSubMapel = {};
    for (const [subName, st] of Object.entries(subMapelStats)) {
      nilaiSubMapel[subName] = {
        perolehan: st.perolehan,
        maksimal: st.maksimal,
        nilai: st.maksimal > 0 ? Number(((st.perolehan / st.maksimal) * 100).toFixed(2)) : 0
      };
    }

    const detailSkor = {
      skor_perolehan: skorPerolehan,
      skor_maksimal: skorMaksimal,
      per_soal: skorPerSoal,
      sub_mapel: nilaiSubMapel
    };

    const { data: savedHasil, error: saveErr } = await supabaseAdmin
      .from('hasil_ujian')
      .insert({
        ujian_id,
        siswa_id,
        skor_akhir: nilaiAkhir,
        detail_skor: detailSkor,
        jawaban_siswa,
        jumlah_pindah_tab: Number(jumlah_pindah_tab) || 0,
        status_koreksi: statusKoreksi
      })
      .select('*')
      .single();

    if (saveErr) {
      throw new Error(`Gagal menyimpan hasil ujian: ${saveErr.message}`);
    }

    await supabaseAdmin
      .from('live_proctor')
      .upsert({
        ujian_id,
        siswa_id,
        status_aktivitas: 'selesai',
        nomor_terakhir: soalList.length,
        jumlah_pindah_tab: Number(jumlah_pindah_tab) || 0,
        terakhir_aktif: new Date().toISOString()
      });

    return res.status(200).json({
      sukses: true,
      hasil: savedHasil,
      soal: soalList,
      kunci: kunciList || []
    });
  } catch (err) {
    console.error('Error submit-ujian:', err);
    return res.status(500).json({ error: err.message || 'Gagal memproses pengiriman ujian.' });
  }
};
