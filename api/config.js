const { createClient } = require('@supabase/supabase-js');

function countGeminiKeys() {
  const rawList = [
    process.env.GEMINI_API_KEY || '',
    process.env.GEMINI_API_KEYS || ''
  ];
  for (let i = 1; i <= 20; i++) {
    if (process.env[`GEMINI_API_KEY_${i}`]) {
      rawList.push(process.env[`GEMINI_API_KEY_${i}`]);
    }
  }
  const seen = new Set();
  for (const raw of rawList) {
    for (const part of String(raw).split(/[,;\r\n]+/)) {
      const k = part.trim();
      if (k) seen.add(k);
    }
  }
  return seen.size;
}

function normalizeAsalSekolahKey(raw) {
  const cleaned = String(raw || '').trim().replace(/\s+/g, ' ');
  return cleaned ? cleaned.toLowerCase() : '__EMPTY__';
}

async function fetchActiveSiswaPublic(supabaseAdmin) {
  const allRows = [];
  const pageSize = 1000;
  for (let from = 0; from < 5000; from += pageSize) {
    const { data, error } = await supabaseAdmin
      .from('siswa')
      .select('id, nama_lengkap, asal_sekolah, kelas')
      .eq('is_active', true)
      .order('nama_lengkap', { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) return { rows: [], error };
    if (!data || data.length === 0) break;
    allRows.push(...data);
    if (data.length < pageSize) break;
  }
  return { rows: allRows, error: null };
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const supabaseUrl = (process.env.SUPABASE_URL || '').trim();
  const supabaseAnonKey = (process.env.SUPABASE_ANON_KEY || '').trim();
  const supabaseServiceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

  const createAdmin = () => (
    supabaseUrl && supabaseServiceKey
      ? createClient(supabaseUrl, supabaseServiceKey, {
          auth: { autoRefreshToken: false, persistSession: false }
        })
      : null
  );

  if (req.query?.daftar_sekolah === '1') {
    const supabaseAdmin = createAdmin();
    if (!supabaseAdmin) {
      return res.status(200).json({ sekolah: [] });
    }
    try {
      const { rows, error } = await fetchActiveSiswaPublic(supabaseAdmin);
      if (error) {
        return res.status(200).json({ sekolah: [], error: 'Gagal memuat daftar sekolah.' });
      }
      const groupMap = new Map();
      for (const sw of rows) {
        const key = normalizeAsalSekolahKey(sw.asal_sekolah);
        const cleanLabel = String(sw.asal_sekolah || '').trim().replace(/\s+/g, ' ');
        if (!groupMap.has(key)) {
          groupMap.set(key, {
            key,
            label: key === '__EMPTY__' ? '(Tanpa Asal Sekolah)' : cleanLabel,
            count: 0
          });
        }
        groupMap.get(key).count += 1;
      }
      const sekolah = Array.from(groupMap.values()).sort((a, b) => {
        if (a.key === '__EMPTY__') return 1;
        if (b.key === '__EMPTY__') return -1;
        return a.label.localeCompare(b.label, 'id', { sensitivity: 'base', numeric: true });
      });
      return res.status(200).json({ sekolah });
    } catch (_) {
      return res.status(200).json({ sekolah: [] });
    }
  }

  if (typeof req.query?.siswa_sekolah === 'string' && req.query.siswa_sekolah.trim() !== '') {
    const selectedKey = req.query.siswa_sekolah.trim();
    const supabaseAdmin = createAdmin();
    if (!supabaseAdmin) {
      return res.status(200).json({ siswa: [] });
    }
    try {
      const { rows, error } = await fetchActiveSiswaPublic(supabaseAdmin);
      if (error) {
        return res.status(200).json({ siswa: [] });
      }
      const siswa = rows
        .filter(sw => normalizeAsalSekolahKey(sw.asal_sekolah) === selectedKey)
        .sort((a, b) => String(a.nama_lengkap || '').localeCompare(String(b.nama_lengkap || ''), 'id', { sensitivity: 'base' }))
        .map(sw => ({
          id: sw.id,
          nama_lengkap: sw.nama_lengkap,
          kelas: sw.kelas
        }));
      return res.status(200).json({ siswa });
    } catch (_) {
      return res.status(200).json({ siswa: [] });
    }
  }

  const lookupSiswaId = typeof req.query?.lookup_siswa === 'string' ? req.query.lookup_siswa.trim() : '';
  if (lookupSiswaId) {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(lookupSiswaId);
    const supabaseAdmin = isUuid ? createAdmin() : null;
    if (!supabaseAdmin) {
      return res.status(200).json({ siswa: null });
    }
    try {
      const { data } = await supabaseAdmin
        .from('siswa')
        .select('id, asal_sekolah, kelas')
        .eq('id', lookupSiswaId)
        .eq('is_active', true)
        .maybeSingle();
      if (!data) return res.status(200).json({ siswa: null });
      return res.status(200).json({
        siswa: {
          id: data.id,
          kelas: data.kelas,
          sekolah_key: normalizeAsalSekolahKey(data.asal_sekolah)
        }
      });
    } catch (_) {
      return res.status(200).json({ siswa: null });
    }
  }

  const ujianId = typeof req.query?.ujian_id === 'string' ? req.query.ujian_id.trim() : '';
  if (ujianId) {
    let keyboardMode = 'none';
    const supabaseAdmin = createAdmin();
    if (supabaseAdmin) {
      try {
        const { data: ujianRow } = await supabaseAdmin
          .from('ujian')
          .select('mata_pelajaran(keyboard_mode, ai_instruction)')
          .eq('id', ujianId)
          .maybeSingle();
        const mp = Array.isArray(ujianRow?.mata_pelajaran)
          ? ujianRow.mata_pelajaran[0]
          : ujianRow?.mata_pelajaran;
        if (mp) {
          keyboardMode = (mp.ai_instruction || '').includes('[VK:MATEMATIKA]')
            ? 'matematika'
            : (mp.keyboard_mode || 'none');
        }
      } catch (_) {}
    }
    return res.status(200).json({ keyboardMode });
  }

  return res.status(200).json({
    supabaseUrl,
    supabaseAnonKey,
    geminiKeyCount: countGeminiKeys()
  });
};
