# Checkpoint 7 Des 2026: audit bug, antrean multi-berkas, clean verbatim, daftar istilah

## Keadaan (dicek 7 Des 2026)

- Cabang `fitur/tandai-dan-edit-hitl`, bersih, sama dengan `origin`. HEAD `0e01537`.
- PR #1 (https://github.com/weyennn/transcriber-btd/pull/1): OPEN, 7 commit, belum di-merge. `origin/main` masih `27e4f1f`.
- Produksi `https://dts-lab.web.id/pandora/`: `healthz` OK (7 Des). Terakhir dideploy 4 Des dari `0e01537` (image `mesin-transcribe:candidate-istilah1-20261204`, asset `?v=istilah1`).
- SSH ke PC-AMD7900X (10.14.7.235) **timeout** saat dicek 7 Des; isi image live belum bisa dicek ulang hari ini.

## Commit di PR #1 sejak `3c8f075`

| Commit | Isi |
|---|---|
| `85f71a3` | Audit bug BE+FE: 409 untuk edit/hapus saat folder diproses, job AI ganda ditolak, batas `MAX_AI_PER_USER` (bawaan 2), runner AI selalu menutup aliran, PDF basi dihapus, cadangan edit dibuang saat AI dibuat ulang; FE: sesi habis ke login, batal sebelum job dibuat, editor tidak kehilangan perubahan, riwayat tidak berkedip, SSE reconnect bertahap |
| `6854f65` | Unggah beberapa rekaman sekaligus (maks. 10) dengan antrean di browser; paralel mengikuti batas per pengguna; 429 dicoba ulang tanpa unggah ulang |
| `8396c8e` | Prompt Rapi AI *clean verbatim* (13 aturan), petunjuk per jenis rekaman, minta ulang bila hasil < 60% panjang asal |
| `0e01537` | Daftar istilah sebagai rujukan ejaan Rapi AI dan notulen: kolom per rekaman (`istilah.jejak.json` di folder hasil, tersembunyi) dan daftar global `istilah.txt` di CONFIG_DIR |

## Deploy 4 Des (pola overlay)

`ctx-<nama>` (Dockerfile `FROM mesin-transcribe-transcribe:latest` + COPY berkas berubah) → build `candidate-<nama>-20261204` → pytest di kandidat → `promote-<nama>.ps1` (job_gate → tag rollback → `compose up -d --no-build`).

| Deploy | Commit | Tes kandidat | Rollback |
|---|---|---|---|
| audit1 | `85f71a3` | 167 lulus | `rollback-pre-audit1-20261204` (= `3c8f075`) |
| batch1 | `8396c8e` | 180 lulus | `rollback-pre-batch1-20261204` (= audit1) |
| istilah1 | `0e01537` | 189 lulus | `rollback-pre-istilah1-20261204` (= batch1) |

Di setiap kandidat ada 4 tes yang gagal karena lingkungan container, dan image lama juga gagal di 4 tes yang sama: `test_stale_uploads_are_purged_but_recent_and_tmp_kept`, `test_two_jobs_run_together_and_the_rest_wait_in_arrival_order`, `test_job_gagal_tidak_meninggalkan_folder_kosong`, `test_compose_meneruskan_email_admin_ke_container`.

## Daftar istilah global

- Lokasi di host: `C:\Services\mesin-transcribe\data\config\istilah.txt` (di container: `/data/config/istilah.txt`).
- **Belum ada.** Isinya menunggu dari pengguna atau tim. Format dan aturannya ada di `docs/istilah.contoh.txt`.
- Berlaku tanpa restart. Batasnya 300 baris atau 6.000 karakter.

## Sisa pekerjaan

1. Isi daftar istilah global, lalu pasang di server (perlu izin).
2. Langkah 2: `hotwords` di Whisper (faster-whisper 1.2.1 mendukungnya); uji dengan rekaman asli di GPU server.
3. Uji di produksi dengan login Google asli: antrean beberapa rekaman, kolom istilah, dan Rapi AI *clean verbatim*.
4. Mutu prompt *clean verbatim* belum dibandingkan dengan AI sungguhan.
5. Istilah belum bisa diubah setelah unggah; dokumen resmi belum memakai daftar istilah.
6. Merge PR #1 (keputusan pengguna).
7. Masih ada dari catatan lama: rotasi kredensial, purge cache Cloudflare.
