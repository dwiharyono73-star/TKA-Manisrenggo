-- ============================================================================
-- SCHEMA DATABASE SUPABASE - TKA MANIS / ASESMEN CBT
-- Jalankan script ini di Supabase Dashboard -> SQL Editor -> New Query -> Run
-- ============================================================================

create extension if not exists pgcrypto;

-- 1. Tabel Master Mata Pelajaran
create table if not exists public.mata_pelajaran (
  id uuid primary key default gen_random_uuid(),
  nama_mapel text not null unique,
  sub_mapel text[] not null default '{}',
  keyboard_mode text not null default 'none'
    check (keyboard_mode in ('none', 'hijaiyah', 'aksara_jawa', 'matematika')),
  tts_lang text not null default 'id-ID',
  ai_instruction text default '',
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

-- Jika tabel sudah ada sebelumnya dengan constraint lama, perbarui constraint-nya:
do $$
begin
  if exists (
    select 1 from pg_constraint
    where conname = 'mata_pelajaran_keyboard_mode_check'
  ) then
    alter table public.mata_pelajaran drop constraint mata_pelajaran_keyboard_mode_check;
  end if;
  alter table public.mata_pelajaran
    add constraint mata_pelajaran_keyboard_mode_check
    check (keyboard_mode in ('none', 'hijaiyah', 'aksara_jawa', 'matematika'));
exception when others then
  null;
end $$;

-- 2. Tabel Paket Ujian
create table if not exists public.ujian (
  id uuid primary key default gen_random_uuid(),
  judul_ujian text not null,
  mapel_id uuid not null references public.mata_pelajaran(id) on delete restrict,
  kelas integer not null check (kelas between 1 and 6),
  kategori text not null default 'Utama',
  template_fase text not null default 'fase_bc',
  durasi_menit integer not null default 75,
  token text not null,
  kisi_kisi_text text default '',
  status text not null default 'draft' check (status in ('draft', 'aktif', 'selesai')),
  created_at timestamptz not null default now()
);

-- 3. Tabel Soal
create table if not exists public.soal (
  id uuid primary key default gen_random_uuid(),
  ujian_id uuid not null references public.ujian(id) on delete cascade,
  nomor_soal integer not null,
  sub_mapel text,
  grup_kode text default 'Tunggal',
  bentuk_soal text not null default 'pg',
  stimulus jsonb not null default '{}'::jsonb,
  pertanyaan text not null default '',
  opsi jsonb not null default '{}'::jsonb,
  bobot_skor numeric not null default 1,
  urutan integer not null default 1,
  created_at timestamptz not null default now()
);

-- 4. Tabel Kunci Jawaban & Pembahasan
create table if not exists public.kunci_soal (
  soal_id uuid primary key references public.soal(id) on delete cascade,
  kunci_jawaban jsonb not null default '{}'::jsonb,
  pembahasan text default ''
);

-- 5. Tabel Siswa
create table if not exists public.siswa (
  id uuid primary key default gen_random_uuid(),
  nisn text unique,
  nama_lengkap text not null,
  asal_sekolah text default '',
  kelas integer not null check (kelas between 1 and 6),
  jenis_kelamin text default 'L',
  pin_akses text not null,
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

alter table public.siswa add column if not exists asal_sekolah text default '';

-- 6. Tabel Hasil Ujian
create table if not exists public.hasil_ujian (
  id uuid primary key default gen_random_uuid(),
  ujian_id uuid not null references public.ujian(id) on delete cascade,
  siswa_id uuid not null references public.siswa(id) on delete cascade,
  skor_akhir numeric not null default 0,
  detail_skor jsonb not null default '{}'::jsonb,
  jawaban_siswa jsonb not null default '{}'::jsonb,
  jumlah_pindah_tab integer not null default 0,
  status_koreksi text not null default 'selesai',
  created_at timestamptz not null default now(),
  unique (ujian_id, siswa_id)
);

-- 7. Tabel Live Proctor
create table if not exists public.live_proctor (
  ujian_id uuid not null references public.ujian(id) on delete cascade,
  siswa_id uuid not null references public.siswa(id) on delete cascade,
  status_aktivitas text not null default 'mengerjakan',
  nomor_terakhir integer not null default 1,
  jumlah_pindah_tab integer not null default 0,
  terakhir_aktif timestamptz not null default now(),
  primary key (ujian_id, siswa_id)
);

-- ============================================================================
-- ROW LEVEL SECURITY (RLS)
-- ============================================================================
alter table public.mata_pelajaran enable row level security;
alter table public.ujian enable row level security;
alter table public.soal enable row level security;
alter table public.kunci_soal enable row level security;
alter table public.siswa enable row level security;
alter table public.hasil_ujian enable row level security;
alter table public.live_proctor enable row level security;

-- Kebijakan akses penuh untuk guru admin yang sudah login (authenticated)
drop policy if exists "admin_all_mata_pelajaran" on public.mata_pelajaran;
create policy "admin_all_mata_pelajaran" on public.mata_pelajaran
  for all to authenticated using (true) with check (true);

drop policy if exists "admin_all_ujian" on public.ujian;
create policy "admin_all_ujian" on public.ujian
  for all to authenticated using (true) with check (true);

drop policy if exists "admin_all_soal" on public.soal;
create policy "admin_all_soal" on public.soal
  for all to authenticated using (true) with check (true);

drop policy if exists "admin_all_kunci_soal" on public.kunci_soal;
create policy "admin_all_kunci_soal" on public.kunci_soal
  for all to authenticated using (true) with check (true);

drop policy if exists "admin_all_siswa" on public.siswa;
create policy "admin_all_siswa" on public.siswa
  for all to authenticated using (true) with check (true);

drop policy if exists "admin_all_hasil_ujian" on public.hasil_ujian;
create policy "admin_all_hasil_ujian" on public.hasil_ujian
  for all to authenticated using (true) with check (true);

drop policy if exists "admin_all_live_proctor" on public.live_proctor;
create policy "admin_all_live_proctor" on public.live_proctor
  for all to authenticated using (true) with check (true);

-- Kebijakan siswa (anon) untuk membaca soal ujian aktif & mengirim heartbeat proctor
drop policy if exists "siswa_read_soal_aktif" on public.soal;
create policy "siswa_read_soal_aktif" on public.soal
  for select to anon using (
    exists (
      select 1 from public.ujian u
      where u.id = soal.ujian_id and u.status = 'aktif'
    )
  );

drop policy if exists "siswa_upsert_live_proctor" on public.live_proctor;
create policy "siswa_upsert_live_proctor" on public.live_proctor
  for all to anon using (true) with check (true);

-- Izin akses tabel & sequence untuk role Supabase (service_role, authenticated & anon)
grant usage on schema public to anon, authenticated, service_role;
grant all on all tables in schema public to service_role;
grant select, insert, update, delete on all tables in schema public to authenticated;
grant usage, select on all sequences in schema public to authenticated, service_role;
grant select on public.soal to anon;
grant select, insert, update on public.live_proctor to anon;
alter default privileges in schema public grant all on tables to service_role;
alter default privileges in schema public grant select, insert, update, delete on tables to authenticated;
alter default privileges in schema public grant usage, select on sequences to authenticated, service_role;

-- ============================================================================
-- STORAGE BUCKET GAMBAR SOAL
-- ============================================================================
insert into storage.buckets (id, name, public)
values ('gambar-soal', 'gambar-soal', true)
on conflict (id) do update set public = true;

drop policy if exists "public_read_gambar_soal" on storage.objects;
create policy "public_read_gambar_soal" on storage.objects
  for select to public using (bucket_id = 'gambar-soal');

drop policy if exists "auth_write_gambar_soal" on storage.objects;
create policy "auth_write_gambar_soal" on storage.objects
  for all to authenticated using (bucket_id = 'gambar-soal') with check (bucket_id = 'gambar-soal');

-- ============================================================================
-- FUNGSI RPC LOGIN & DAFTAR SISWA
-- ============================================================================
create or replace function public.get_daftar_siswa_kelas(p_kelas integer)
returns table (id uuid, nama_lengkap text)
language sql
security definer
set search_path = public
as $$
  select s.id, s.nama_lengkap
  from public.siswa s
  where s.kelas = p_kelas and s.is_active = true
  order by s.nama_lengkap asc;
$$;

grant execute on function public.get_daftar_siswa_kelas(integer) to anon, authenticated;

create or replace function public.verifikasi_login_siswa(
  p_siswa_id uuid,
  p_pin text,
  p_token text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_siswa public.siswa%rowtype;
  v_ujian public.ujian%rowtype;
  v_mapel public.mata_pelajaran%rowtype;
  v_sudah boolean := false;
begin
  select * into v_siswa
  from public.siswa
  where id = p_siswa_id and is_active = true;

  if not found then
    return jsonb_build_object('sukses', false, 'pesan', 'Data siswa tidak ditemukan atau nonaktif.');
  end if;

  if trim(coalesce(v_siswa.pin_akses, '')) <> trim(coalesce(p_pin, '')) then
    return jsonb_build_object('sukses', false, 'pesan', 'PIN akses tidak sesuai.');
  end if;

  select * into v_ujian
  from public.ujian
  where upper(trim(token)) = upper(trim(coalesce(p_token, '')))
  order by created_at desc
  limit 1;

  if not found then
    return jsonb_build_object('sukses', false, 'pesan', 'Token ujian tidak ditemukan.');
  end if;

  if v_ujian.status <> 'aktif' then
    return jsonb_build_object('sukses', false, 'pesan', 'Ujian ini belum aktif atau sudah ditutup.');
  end if;

  if v_ujian.kelas <> v_siswa.kelas then
    return jsonb_build_object('sukses', false, 'pesan', 'Token ujian ini khusus untuk Kelas ' || v_ujian.kelas || '.');
  end if;

  select * into v_mapel
  from public.mata_pelajaran
  where id = v_ujian.mapel_id;

  select exists (
    select 1 from public.hasil_ujian
    where ujian_id = v_ujian.id and siswa_id = v_siswa.id
  ) into v_sudah;

  return jsonb_build_object(
    'sukses', true,
    'sudah_ujian', v_sudah,
    'siswa', jsonb_build_object(
      'id', v_siswa.id,
      'nama', v_siswa.nama_lengkap,
      'asal_sekolah', coalesce(v_siswa.asal_sekolah, ''),
      'kelas', v_siswa.kelas
    ),
    'ujian', jsonb_build_object(
      'id', v_ujian.id,
      'judul', v_ujian.judul_ujian,
      'mapel', coalesce(v_mapel.nama_mapel, ''),
      'durasi_menit', v_ujian.durasi_menit,
      'keyboard_mode', case
        when coalesce(v_mapel.ai_instruction, '') like '%[VK:MATEMATIKA]%' then 'matematika'
        else coalesce(v_mapel.keyboard_mode, 'none')
      end,
      'tts_lang', coalesce(v_mapel.tts_lang, 'id-ID')
    )
  );
end;
$$;

grant execute on function public.verifikasi_login_siswa(uuid, text, text) to anon, authenticated;

-- ============================================================================
-- DATA AWAL MATA PELAJARAN (OPSIONAL, AMAN DIJALANKAN ULANG)
-- ============================================================================
insert into public.mata_pelajaran (nama_mapel, keyboard_mode, tts_lang, ai_instruction)
values
  ('Matematika', 'matematika', 'id-ID', 'Gunakan soal cerita kontekstual & jelaskan langkah hitungan di pembahasan.'),
  ('Bahasa Indonesia', 'none', 'id-ID', ''),
  ('IPAS', 'none', 'id-ID', ''),
  ('Pendidikan Pancasila', 'none', 'id-ID', ''),
  ('Pendidikan Agama Islam', 'hijaiyah', 'id-ID', ''),
  ('Bahasa Jawa', 'aksara_jawa', 'id-ID', ''),
  ('PJOK', 'none', 'id-ID', ''),
  ('Bahasa Inggris', 'none', 'en-US', '')
on conflict (nama_mapel) do nothing;

-- Refresh schema cache PostgREST
notify pgrst, 'reload schema';
