"""Edit manusia atas hasil AI (notulensi dan transkrip rapi).

Sumber kebenaran adalah berkas Markdown (`notulen_ai.md`, `transkrip_rapi_ai.md`).
Saat disimpan, versi AI asli dicadangkan sekali sebagai `*.asli.md` / `*.asli.txt`,
lalu DOCX, PDF (bila tersedia), MD, dan TXT dibuat ulang dengan jalur render yang sama
seperti pembuatan awal. Catatan AI selalu dicetak ulang di akhir isi.
"""

import re
import shutil
from datetime import datetime
from pathlib import Path

from src.notulen.ai_generator import _md_to_plain
from src.pandora_documents import notula as render_notula
from src.pandora_documents import render as render_naskah
from src.utils.ai_notice import CATATAN_AI

SEPARATOR = "=" * 60

JENIS = {
    "notulen": {"md": "notulen_ai.md", "txt": "notulen_ai.txt", "judul": "Notulen AI"},
    "rapi": {"md": "transkrip_rapi_ai.md", "txt": "transkrip_rapi_ai.txt", "judul": "Transkrip Rapi AI"},
}


HEADER_LABEL = ("- Transkrip:", "- Konteks:", "- Catatan:")  # butir yang ditulis generator, bukan isian AI


def pisah_header(md: str) -> tuple[str, str]:
    """Pisahkan judul dan butir keterangan buatan generator dari isi (isian kepala AI tetap di isi)."""
    lines = md.split("\n")
    start = 0
    if lines and lines[0].startswith("# "):
        start = 1
    while start < len(lines) and (lines[start].strip() == "" or lines[start].startswith(HEADER_LABEL)):
        start += 1
    header = "\n".join(lines[:start]).rstrip()
    body = "\n".join(lines[start:]).strip()
    return header, body


def buang_catatan_ai(body: str) -> str:
    """Catatan AI di akhir tidak ditampilkan saat edit; akan dicetak ulang saat simpan."""
    text = body.rstrip()
    if text.endswith(CATATAN_AI):
        text = text[: -len(CATATAN_AI)].rstrip()
    return text


def _judul_dari_header(header: str) -> str:
    first = header.split("\n", 1)[0]
    return first.split("— ", 1)[1].strip() if "— " in first else ""


def _nilai_header(header: str, prefix: str) -> str:
    for line in header.split("\n"):
        if line.startswith(prefix):
            return line[len(prefix):].strip()
    return ""


def _stem_berkas(judul: str, default: str) -> str:
    stem = re.sub(r"^\d{2,}_(.+)$", r"\1", judul)
    return re.sub(r"[^\w\- ]", "", stem).strip()[:50] or default


def baca_edit(folder: Path, kind: str) -> dict:
    """Isi yang ditampilkan untuk diedit (Markdown tanpa keterangan dan catatan AI)."""
    spec = JENIS[kind]
    md_path = folder / spec["md"]
    if not md_path.is_file():
        raise FileNotFoundError(spec["md"])
    _, body = pisah_header(md_path.read_text(encoding="utf-8"))
    return {
        "isi": buang_catatan_ai(body),
        "sudah_diedit": (folder / _nama_asli(spec["md"])).is_file(),
    }


def _nama_asli(name: str) -> str:
    path = Path(name)
    return f"{path.stem}.asli{path.suffix}"


def hapus_cadangan(folder: Path, kind: str) -> None:
    """Buang cadangan `*.asli.*` saat AI membuat hasil baru.

    Cadangan menyimpan versi AI sebelum diedit; begitu AI menulis versi baru,
    cadangan lama tidak lagi mewakili hasil ini dan harus dibuat ulang saat
    edit berikutnya.
    """
    spec = JENIS[kind]
    for name in (spec["md"], spec["txt"]):
        (Path(folder) / _nama_asli(name)).unlink(missing_ok=True)


def _cadangkan(folder: Path, name: str) -> None:
    src = folder / name
    dst = folder / _nama_asli(name)
    if src.is_file() and not dst.exists():
        shutil.copy2(src, dst)


def simpan_edit(folder: Path, kind: str, isi: str, pencatat: str = "", unit: str = "") -> list[str]:
    """Simpan isi hasil edit dan buat ulang berkas turunannya. Mengembalikan nama berkas yang dibuat."""
    spec = JENIS[kind]
    md_path = folder / spec["md"]
    if not md_path.is_file():
        raise FileNotFoundError(spec["md"])
    _cadangkan(folder, spec["md"])
    _cadangkan(folder, spec["txt"])

    header, _ = pisah_header(md_path.read_text(encoding="utf-8"))
    body = buang_catatan_ai(isi.strip())
    judul = _judul_dari_header(header)
    now = datetime.now().strftime("%d %B %Y %H:%M")
    dibuat: list[str] = []

    if kind == "notulen":
        dibuat += _buat_notulen(folder, header, body, judul, pencatat, unit, now)
    else:
        dibuat += _buat_rapi(folder, header, body, judul, now)
    return dibuat


def _buat_notulen(folder: Path, header: str, body: str, judul: str, pencatat: str, unit: str, now: str) -> list[str]:
    isi_docx = body + "\n"  # DOCX/PDF: catatan AI dicetak sebagai catatan kaki
    stem = _stem_berkas(judul, "notulen")
    notula = render_notula.uraikan(isi_docx, catatan=CATATAN_AI, unit=unit)
    if not notula.rapat:
        notula.rapat = stem
    # Nama akun login hanya mengisi kolom yang kosong; nama yang diketik pengedit tidak ditimpa.
    if pencatat and (not notula.notulis.strip() or "tidak disebut" in notula.notulis.lower()):
        notula.notulis = pencatat

    dibuat = []
    docx_name = f"NotulenAI_{stem}.docx"
    render_notula.bentuk_docx(notula, folder / docx_name)
    dibuat.append(docx_name)
    pdf_path = folder / f"NotulenAI_{stem}.pdf"
    try:
        render_notula.bentuk_pdf(notula, pdf_path)
        dibuat.append(pdf_path.name)
    except Exception:  # termasuk PerkakasTidakTersedia; DOCX/MD/TXT tetap dibuat
        # PDF lama berisi teks sebelum diedit; jangan dibiarkan terunduh.
        pdf_path.unlink(missing_ok=True)

    md_text = header.rstrip() + "\n\n" + body + "\n\n" + CATATAN_AI + "\n"
    (folder / "notulen_ai.md").write_text(md_text, encoding="utf-8")
    dibuat.append("notulen_ai.md")

    plain = _md_to_plain(body + "\n\n" + CATATAN_AI + "\n")
    txt_head = (
        f"NOTULEN AI — {judul}\n"
        f"Diedit manual: {now}\n"
        "Catatan: ringkasan otomatis AI — review manual disarankan.\n" + SEPARATOR + "\n\n"
    )
    (folder / "notulen_ai.txt").write_text(txt_head + plain + "\n", encoding="utf-8")
    dibuat.append("notulen_ai.txt")
    return dibuat


def _buat_rapi(folder: Path, header: str, body: str, judul: str, now: str) -> list[str]:
    context = _nilai_header(header, "- Konteks:")
    safe_stem = re.sub(r"[^\w\- ]", "", judul).strip()[:50] or "transkrip"
    naskah = render_naskah.naskah_dari_markdown(
        body + "\n", nama_jenis="Transkrip Rapi", penanda_tangan=None,
        judul=judul, kepala=[("Sumber", judul), ("Konteks", context)], catatan=CATATAN_AI)
    naskah.catatan_di_footer = True
    docx_name = f"TranskripRapiAI_{safe_stem}.docx"
    render_naskah.bentuk_docx(naskah, folder / docx_name)

    md_text = header.rstrip() + "\n\n" + body + "\n\n" + CATATAN_AI + "\n"
    (folder / "transkrip_rapi_ai.md").write_text(md_text, encoding="utf-8")

    txt_head = (
        f"TRANSKRIP RAPI AI — {judul}\n"
        f"Konteks: {context}\n"
        "Catatan: hasil AI perlu ditinjau manual; sudah diedit manual.\n" + SEPARATOR + "\n\n"
    )
    (folder / "transkrip_rapi_ai.txt").write_text(txt_head + body + "\n\n" + CATATAN_AI + "\n", encoding="utf-8")
    return [docx_name, "transkrip_rapi_ai.md", "transkrip_rapi_ai.txt"]
