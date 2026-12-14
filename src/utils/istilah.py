"""Daftar istilah sebagai rujukan ejaan untuk AI (Rapi AI dan notulen).

Dua sumber:
- Daftar global lembaga: berkas teks `istilah.txt` di folder konfigurasi
  (CONFIG_DIR; di Docker DATA_DIR/config). Satu istilah per baris, baris
  diawali `#` adalah komentar. Boleh diberi keterangan bunyi yang sering
  salah ditulis mesin, misalnya `PTT: sering terdengar "pe te te"`.
  Admin mengubah berkas ini tanpa deploy ulang; dibaca setiap job AI.
- Istilah per rekaman: diisi pengguna saat mengunggah (nama peserta,
  singkatan khusus), disimpan di folder hasil sebagai `istilah.jejak.json`
  (berkas kerja sisi server: tidak tampil di riwayat dan tidak bisa diunduh).
"""

import json
import re
from pathlib import Path

from src.utils import config as _config

NAMA_BERKAS_GLOBAL = "istilah.txt"
NAMA_BERKAS_REKAMAN = "istilah.jejak.json"

MAKS_ISTILAH_GLOBAL = 300
MAKS_KARAKTER_GLOBAL = 6000
MAKS_ISTILAH_REKAMAN = 50
MAKS_PANJANG_ISTILAH = 80
MAKS_INPUT_REKAMAN = 2000


def berkas_global() -> Path:
    return _config._CONFIG_DIR / NAMA_BERKAS_GLOBAL


def _rapikan_baris(teks: str, batas: int) -> str:
    teks = re.sub(r"[\x00-\x1f\x7f]", " ", str(teks))
    return re.sub(r"\s+", " ", teks).strip()[:batas].strip()


def baca_istilah_global(path: Path | None = None) -> list[str]:
    """Isi daftar global; kosong bila berkas belum ada atau tidak terbaca."""
    path = path or berkas_global()
    try:
        baris = path.read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeDecodeError):
        return []
    hasil, total, terlihat = [], 0, set()
    for item in baris:
        item = _rapikan_baris(item, 200)
        if not item or item.startswith("#") or item.lower() in terlihat:
            continue
        if len(hasil) >= MAKS_ISTILAH_GLOBAL or total + len(item) > MAKS_KARAKTER_GLOBAL:
            break
        terlihat.add(item.lower())
        hasil.append(item)
        total += len(item)
    return hasil


def bersihkan_istilah_rekaman(nilai) -> list[str]:
    """Isian pengguna (dipisah koma, titik koma, atau baris baru) → daftar istilah yang aman."""
    if isinstance(nilai, list):
        nilai = "\n".join(str(item) for item in nilai)
    if not isinstance(nilai, str):
        return []
    hasil, terlihat = [], set()
    for item in re.split(r"[,;\n]", nilai[:MAKS_INPUT_REKAMAN]):
        item = _rapikan_baris(item, MAKS_PANJANG_ISTILAH)
        if not item or item.lower() in terlihat:
            continue
        terlihat.add(item.lower())
        hasil.append(item)
        if len(hasil) >= MAKS_ISTILAH_REKAMAN:
            break
    return hasil


def simpan_istilah_rekaman(folder, istilah: list[str]) -> None:
    istilah = bersihkan_istilah_rekaman(istilah)
    if not istilah:
        return
    path = Path(folder) / NAMA_BERKAS_REKAMAN
    path.write_text(json.dumps({"istilah": istilah}, ensure_ascii=False), encoding="utf-8")


def baca_istilah_rekaman(folder) -> list[str]:
    try:
        data = json.loads((Path(folder) / NAMA_BERKAS_REKAMAN).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    return bersihkan_istilah_rekaman(data.get("istilah") if isinstance(data, dict) else None)


def blok_istilah(rekaman: list[str], global_: list[str]) -> str:
    """Blok rujukan ejaan untuk pesan AI; kosong bila tidak ada istilah sama sekali."""
    if not rekaman and not global_:
        return ""
    baris = ["DAFTAR ISTILAH (rujukan ejaan, bukan isi rekaman):"]
    if rekaman:
        baris.append("- Disebut pengguna untuk rekaman ini: " + "; ".join(rekaman))
    if global_:
        baris.append("- Istilah lembaga:")
        baris += [f"  - {item}" for item in global_]
    baris.append(
        "Pakai ejaan dari daftar ini hanya bila kata di transkrip jelas merujuk ke istilah tersebut "
        "(bunyinya mirip dan konteksnya cocok). Jangan mengganti kata lain menjadi istilah dari daftar, "
        "dan jangan menambahkan istilah yang tidak diucapkan di rekaman."
    )
    return "\n".join(baris)
