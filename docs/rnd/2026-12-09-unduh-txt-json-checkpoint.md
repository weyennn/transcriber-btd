# Checkpoint 9 Des 2026: tombol unduh TXT/JSON, deploy unduh1

- Fitur: tombol TXT (tab Asli, `transkrip.txt`) dan JSON (tab JSON, `transkrip.json`); unduhan `.json` bertipe `application/json`. Berkas: `src/web/templates/index.html`, `src/web/static/app.js`, `src/web/server.py`.
- Repo: `2dd1d4c` (fitur + timeout 10 dtk & cache 60 dtk router AI, kini sinkron dengan server) dan `cb2736c` (cache asset `?v=unduh1`). Cabang `fitur/tandai-dan-edit-hitl`, sudah di-push.
- Deploy: image `mesin-transcribe:candidate-unduh1-20261209`, overlay `C:\Services\mesin-transcribe\ctx-unduh1`, `promote-unduh1.ps1` (gate job sempat memblokir sekali, lolos saat antrean kosong). Container healthy, hash server.py/app.js = repo, healthz publik 200, halaman memuat `app.js?v=unduh1`.
- Rollback: `mesin-transcribe:rollback-pre-unduh1-20261209` (= 0e01537 + tambalan timeout manual 8 Des).
- Tes: pytest di container kandidat sama dengan image live (237 lulus, 41 gagal, 26 error karena cara menjalankan container); tidak ada regresi, fitur baru belum dicoba di browser.
- Sisa: coba tombol di browser; merge PR #1; istilah.txt global; hotwords Whisper; model cadangan router AI; rotasi kredensial.
