# Web App Asesmen Sumatif Digital - Siswa Kelas 6 SD Manisrenggo (v12)

Aplikasi ujian berbasis web untuk Siswa Kelas 6 SD Manisrenggo menggunakan **Vercel**, **Supabase**, dan **Gemini AI** dengan dukungan **Multi-API Key Pool**, seleksi gambar ketat berbasis **Kisi-Kisi**, dan pembuatan ilustrasi gambar satu per satu.

## Environment Variables di Vercel
Pastikan variabel berikut sudah diisi di **Vercel -> Settings -> Environment Variables**:
- `SUPABASE_URL`
- `SUPABASE_ANON_KEY`
- `SUPABASE_SERVICE_ROLE_KEY`
- `GEMINI_API_KEY` (atau `GEMINI_API_KEY_1`, `GEMINI_API_KEY_2`, `GEMINI_API_KEY_3`, dst. untuk rotasi otomatis antar beberapa akun Google)
