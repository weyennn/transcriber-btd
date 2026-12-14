# Checkpoint 8 Des 2026: tombol Rapi AI mati, router AI lambat

## Keadaan (dicek 8 Des 2026, dari output terminal server yang ditempel pengguna)

- Gejala: tombol "Rapikan transkrip" tidak bisa diklik; tooltip "Layanan AI belum tersedia".
- Penyebab tombol: `check_ai_router` (GET `/models`, bawa key) hanya menunggu 2 detik, padahal `/models` butuh 1,3 sampai 3,8 detik (5 kali ukur). Log: "Pemeriksaan layanan AI gagal ... The read operation timed out".
- Chat completion sendiri sehat (200). `.env` server memakai `TRANSCRIBE_AI_BASE_URL=https://dts-lab.web.id/ngobrol_ai_router/v1`.

## Perubahan di server (dikerjakan pengguna lewat terminal server)

1. `TRANSCRIBE_AI_MODEL` di `C:\Services\mesin-transcribe\.env`: `BTD_worker` -> `BTD_Apps` -> kembali ke `BTD_worker` (kedua alias dijawab model `gpt-6-luna`).
2. Batas waktu `check_ai_router` 2.0 -> 10.0 detik, diedit langsung di `/app/src/notulen/ai_generator.py` di container (sed sebagai root), restart, lalu `docker commit` ke `mesin-transcribe-transcribe:latest`. Tombol AI sudah bisa diklik.
3. Tag rollback: `mesin-transcribe-transcribe:rollback-pre-timeout-20261208`.

## Temuan lanjutan

- Panggilan AI sesekali gagal HTTP 503 dari router: `all_providers_failed` dan `capacity_timeout` untuk `gpt-6-luna` ("reset after 4s/29s"). Tes chat "balas: ok" memakan 28 detik. Sumbernya di router/provider, bukan Pandora. Pandora mengulang panggilan 1 kali.
- Notulensi AI untuk dua rekaman DemoDay berhasil (POST 200); Rapi AI Part 2 belum ada hasil.

## Repo lokal (belum di-commit)

- `src/notulen/ai_generator.py` dan `src/web/server.py`: timeout 10 detik + cache sukses 60 detik untuk `/api/env`. Hanya `py_compile` yang dicek; tes belum jalan (tidak ada pytest di Mac). Server hanya punya bagian timeout, tanpa cache.
- Berkas checkpoint ini dan `2026-12-07-...md` belum masuk git.

## Sisa pekerjaan

1. Minta pengelola router memberi model cadangan untuk alias BTD_worker/BTD_Apps; atau pilih model lain yang lebih cepat dari `/models`.
2. Putuskan: commit perubahan timeout+cache agar repo sinkron dengan server, atau sesuaikan repo dengan server.
3. Opsional: retry 503 dengan jeda mengikuti "reset after Ns".
4. Sisa dari checkpoint 7 Des tetap berlaku (istilah global, uji produksi, hotwords, merge PR #1, rotasi kredensial).
