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

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const supabaseUrl = (process.env.SUPABASE_URL || '').trim();
  const supabaseAnonKey = (process.env.SUPABASE_ANON_KEY || '').trim();
  const supabaseServiceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

  const ujianId = typeof req.query?.ujian_id === 'string' ? req.query.ujian_id.trim() : '';
  if (ujianId) {
    let keyboardMode = 'none';
    if (supabaseUrl && supabaseServiceKey) {
      try {
        const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey, {
          auth: { autoRefreshToken: false, persistSession: false }
        });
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
