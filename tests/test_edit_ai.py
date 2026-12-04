import importlib
import tempfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from src.notulen import edit_ai
from src.utils.ai_notice import CATATAN_AI


NOTULEN_MD = (
    "# Notulen AI — 01_Rapat Tes\n\n"
    "- Transkrip: 1,234 karakter\n"
    "- Catatan: ringkasan otomatis AI; review manual disarankan.\n\n"
    "# Rapat Anggaran\n"
    "- Hari, tanggal: Senin, 3 November 2026\n"
    "- Pencatat/Notulis: tidak disebutkan dalam rekaman\n"
    "## Ringkasan\n"
    "Rapat membahas anggaran. Nomor surat [tidak jelas: menit 3].\n\n"
    + CATATAN_AI + "\n"
)

RAPI_MD = (
    "# Transkrip Rapi AI — 02_Wawancara\n\n"
    "- Konteks: wawancara\n"
    "- Catatan: hasil AI perlu ditinjau manual.\n\n"
    "Pembicara A: halo [tidak jelas].\n\n"
    + CATATAN_AI + "\n"
)


def _siapkan(folder: Path, md_name: str, txt_name: str, isi_md: str) -> None:
    folder.mkdir(parents=True, exist_ok=True)
    (folder / md_name).write_text(isi_md, encoding="utf-8")
    (folder / txt_name).write_text("TEKS LAMA\n", encoding="utf-8")


def test_pisah_header_memisahkan_judul_dan_isi():
    header, body = edit_ai.pisah_header(NOTULEN_MD)
    assert header.startswith("# Notulen AI — 01_Rapat Tes")
    assert "- Transkrip: 1,234 karakter" in header
    assert body.startswith("# Rapat Anggaran")
    assert "- Hari, tanggal: Senin, 3 November 2026" in body   # isian kepala AI tidak ikut terbuang


def test_pisah_header_tidak_membuang_isian_kepala_bila_ai_tanpa_judul():
    md = "# Notulen AI — x\n\n- Transkrip: 5 karakter\n- Catatan: c\n\n- Hari, tanggal: Selasa\n## Acara\n1. A\n"
    header, body = edit_ai.pisah_header(md)
    assert "Hari, tanggal" not in header
    assert body.startswith("- Hari, tanggal: Selasa")


def test_buang_catatan_ai_menghapus_catatan_di_akhir_saja():
    _, body = edit_ai.pisah_header(NOTULEN_MD)
    bersih = edit_ai.buang_catatan_ai(body)
    assert CATATAN_AI not in bersih
    assert "[tidak jelas: menit 3]" in bersih


def test_baca_edit_mengembalikan_isi_tanpa_header_dan_catatan(tmp_path):
    _siapkan(tmp_path, "notulen_ai.md", "notulen_ai.txt", NOTULEN_MD)
    data = edit_ai.baca_edit(tmp_path, "notulen")
    assert data["isi"].startswith("# Rapat Anggaran")
    assert CATATAN_AI not in data["isi"]
    assert data["sudah_diedit"] is False


def test_simpan_edit_rapi_mencadangkan_asli_dan_membuat_ulang_berkas(tmp_path):
    _siapkan(tmp_path, "transkrip_rapi_ai.md", "transkrip_rapi_ai.txt", RAPI_MD)

    dibuat = edit_ai.simpan_edit(tmp_path, "rapi", "Pembicara A: halo, nama beliau Budi.")

    assert "TranskripRapiAI_02_Wawancara.docx" in dibuat
    assert (tmp_path / "TranskripRapiAI_02_Wawancara.docx").stat().st_size > 0
    md_baru = (tmp_path / "transkrip_rapi_ai.md").read_text(encoding="utf-8")
    assert "nama beliau Budi" in md_baru
    assert md_baru.count(CATATAN_AI) == 1
    assert (tmp_path / "transkrip_rapi_ai.asli.md").read_text(encoding="utf-8") == RAPI_MD
    assert (tmp_path / "transkrip_rapi_ai.asli.txt").read_text(encoding="utf-8") == "TEKS LAMA\n"
    txt = (tmp_path / "transkrip_rapi_ai.txt").read_text(encoding="utf-8")
    assert "nama beliau Budi" in txt and "TEKS LAMA" not in txt


def test_simpan_edit_kedua_tidak_menimpa_cadangan_asli(tmp_path):
    _siapkan(tmp_path, "transkrip_rapi_ai.md", "transkrip_rapi_ai.txt", RAPI_MD)
    edit_ai.simpan_edit(tmp_path, "rapi", "Versi pertama.")
    edit_ai.simpan_edit(tmp_path, "rapi", "Versi kedua.")
    assert (tmp_path / "transkrip_rapi_ai.asli.md").read_text(encoding="utf-8") == RAPI_MD
    assert "Versi kedua." in (tmp_path / "transkrip_rapi_ai.md").read_text(encoding="utf-8")


def test_simpan_edit_notulen_memakai_nama_pencatat_dan_membuat_docx(tmp_path):
    _siapkan(tmp_path, "notulen_ai.md", "notulen_ai.txt", NOTULEN_MD)
    dibuat = edit_ai.simpan_edit(tmp_path, "notulen", "# Rapat Anggaran\n## Ringkasan\nSudah diperiksa manual.", pencatat="Tester")
    assert "notulen_ai.md" in dibuat and "notulen_ai.txt" in dibuat
    assert any(name.startswith("NotulenAI_") and name.endswith(".docx") for name in dibuat)
    assert "Sudah diperiksa manual." in (tmp_path / "notulen_ai.md").read_text(encoding="utf-8")


def test_simpan_edit_gagal_bila_berkas_md_belum_ada(tmp_path):
    with pytest.raises(FileNotFoundError):
        edit_ai.simpan_edit(tmp_path, "rapi", "apa saja")


@pytest.fixture()
def client(monkeypatch):
    monkeypatch.setenv("AUTH_ENABLED", "false")
    monkeypatch.setenv("DATA_DIR", tempfile.mkdtemp(prefix="transcribe-edit-test-"))
    import src.utils.paths as paths
    importlib.reload(paths)
    import src.core.engine as engine
    monkeypatch.setattr(engine.TranscribeEngine, "apply_wdac_patch", classmethod(lambda cls: None))
    import src.web.auth as auth
    importlib.reload(auth)
    import src.web.server as server
    importlib.reload(server)
    return TestClient(server.app), server


def test_endpoint_get_dan_put_rapi(client):
    api, server = client
    folder = server.HASIL_DIR / "01_Wawancara"
    _siapkan(folder, "transkrip_rapi_ai.md", "transkrip_rapi_ai.txt", RAPI_MD)

    got = api.get("/api/history/01_Wawancara/edit/rapi")
    assert got.status_code == 200
    assert got.headers.get("cache-control") == "no-store"
    assert "Pembicara A: halo [tidak jelas]." in got.json()["isi"]

    put = api.put("/api/history/01_Wawancara/edit/rapi", json={"isi": "Pembicara A: halo, Budi."})
    assert put.status_code == 200, put.text
    assert put.json()["ok"] is True
    assert "Budi" in (folder / "transkrip_rapi_ai.md").read_text(encoding="utf-8")


def test_endpoint_tolak_isi_kosong_dan_jenis_tidak_dikenal(client):
    api, server = client
    folder = server.HASIL_DIR / "01_Wawancara"
    _siapkan(folder, "transkrip_rapi_ai.md", "transkrip_rapi_ai.txt", RAPI_MD)

    assert api.put("/api/history/01_Wawancara/edit/rapi", json={"isi": "   "}).status_code == 400
    assert api.get("/api/history/01_Wawancara/edit/lainnya").status_code == 404
    assert api.put("/api/history/01_Wawancara/edit/lainnya", json={"isi": "x"}).status_code == 404


def test_endpoint_tolak_nama_folder_tidak_valid(client):
    api, _ = client
    assert api.get("/api/history/..%2Fetc/edit/rapi").status_code in {400, 404}
    assert api.get("/api/history/not-valid/edit/rapi").status_code == 400


def _daftarkan_job(server, job_id, kind, folder, status="running"):
    """Job sungguhan di registry: job AI menyimpan folder di audio_path, transkripsi di config."""
    from src.web.job_manager import TranscribeJob
    if kind == "transcribe":
        job = TranscribeJob(job_id, "/data/uploads/a.mp3", {"output_dir": str(folder)}, owner_id="legacy")
    else:
        job = TranscribeJob(job_id, str(folder.resolve()), {}, kind=kind, owner_id="legacy")
    job.status = status
    server.jobs._register(job)
    return job


@pytest.mark.parametrize("kind", ["ai_notulen", "ai_cleanup", "transcribe"])
def test_endpoint_tolak_simpan_saat_job_masih_berjalan(client, kind):
    api, server = client
    folder = server.HASIL_DIR / "01_Wawancara"
    _siapkan(folder, "transkrip_rapi_ai.md", "transkrip_rapi_ai.txt", RAPI_MD)
    job = _daftarkan_job(server, f"busy-{kind}", kind, folder, status="pending")

    response = api.put("/api/history/01_Wawancara/edit/rapi", json={"isi": "Tidak boleh tersimpan."})
    assert response.status_code == 409
    assert "Tidak boleh" not in (folder / "transkrip_rapi_ai.md").read_text(encoding="utf-8")

    job.status = "done"   # job selesai: simpan diterima
    assert api.put("/api/history/01_Wawancara/edit/rapi", json={"isi": "Boleh."}).status_code == 200


def test_job_di_folder_lain_tidak_menghalangi_simpan(client):
    api, server = client
    folder = server.HASIL_DIR / "01_Wawancara"
    _siapkan(folder, "transkrip_rapi_ai.md", "transkrip_rapi_ai.txt", RAPI_MD)
    (server.HASIL_DIR / "02_Lain").mkdir()
    _daftarkan_job(server, "other", "ai_notulen", server.HASIL_DIR / "02_Lain")

    assert api.put("/api/history/01_Wawancara/edit/rapi", json={"isi": "Boleh."}).status_code == 200


def test_hapus_folder_ditolak_saat_masih_diproses(client):
    api, server = client
    folder = server.HASIL_DIR / "01_Wawancara"
    _siapkan(folder, "transkrip_rapi_ai.md", "transkrip_rapi_ai.txt", RAPI_MD)
    job = _daftarkan_job(server, "del-busy", "transcribe", folder)

    assert api.delete("/api/history/01_Wawancara").status_code == 409
    assert folder.is_dir()
    job.status = "cancelled"
    assert api.delete("/api/history/01_Wawancara").status_code == 200
    assert not folder.exists()


def test_cadangan_asli_dibuang_saat_ai_membuat_hasil_baru(tmp_path):
    folder = tmp_path / "01_Wawancara"
    _siapkan(folder, "transkrip_rapi_ai.md", "transkrip_rapi_ai.txt", RAPI_MD)
    edit_ai.simpan_edit(folder, "rapi", "Sudah diedit.")
    assert edit_ai.baca_edit(folder, "rapi")["sudah_diedit"] is True

    edit_ai.hapus_cadangan(folder, "rapi")

    assert not list(folder.glob("*.asli.*"))
    assert edit_ai.baca_edit(folder, "rapi")["sudah_diedit"] is False


def test_riwayat_menyembunyikan_cadangan_asli_dan_unduhan_no_store(client):
    api, server = client
    folder = server.HASIL_DIR / "01_Wawancara"
    _siapkan(folder, "transkrip_rapi_ai.md", "transkrip_rapi_ai.txt", RAPI_MD)
    edit_ai.simpan_edit(folder, "rapi", "Sudah diedit.")

    items = api.get("/api/history").json()["items"]
    files = items[0]["files"]
    assert "transkrip_rapi_ai.txt" in files
    assert not any(".asli." in name for name in files)

    unduh = api.get("/api/history/01_Wawancara/file/TranskripRapiAI_02_Wawancara.docx?download=true")
    assert unduh.status_code == 200
    assert unduh.headers["cache-control"] == "private, no-store"
    pratinjau = api.get("/api/history/01_Wawancara/file/transkrip_rapi_ai.txt")
    assert pratinjau.headers["cache-control"] == "private, no-store"
    assert "Sudah diedit." in pratinjau.json()["content"]


def test_pencatat_akun_hanya_mengisi_kolom_kosong_dan_tidak_menimpa_ketikan(tmp_path, monkeypatch):
    diterima = []
    asli = edit_ai.render_notula.bentuk_docx

    def rekam(notula, path):
        diterima.append(notula.notulis)
        return asli(notula, path)

    monkeypatch.setattr(edit_ai.render_notula, "bentuk_docx", rekam)
    monkeypatch.setattr(edit_ai.render_notula, "bentuk_pdf", lambda n, p: (_ for _ in ()).throw(RuntimeError("tanpa pdf")))

    _siapkan(tmp_path, "notulen_ai.md", "notulen_ai.txt", NOTULEN_MD)
    edit_ai.simpan_edit(tmp_path, "notulen", "# Rapat Anggaran\n- Pencatat/Notulis: tidak disebutkan dalam rekaman\n## Ringkasan\nIsi.", pencatat="Akun Login")
    edit_ai.simpan_edit(tmp_path, "notulen", "# Rapat Anggaran\n- Pencatat/Notulis: Budi Santoso\n## Ringkasan\nIsi.", pencatat="Akun Login")

    assert diterima[0] == "Akun Login"
    assert diterima[1] == "Budi Santoso"


def test_pdf_lama_dihapus_bila_pdf_baru_gagal_dibuat(tmp_path, monkeypatch):
    _siapkan(tmp_path, "notulen_ai.md", "notulen_ai.txt", NOTULEN_MD)
    pdf_lama = tmp_path / "NotulenAI_Rapat Tes.pdf"
    pdf_lama.write_bytes(b"%PDF-lama")
    monkeypatch.setattr(edit_ai.render_notula, "bentuk_pdf", lambda n, p: (_ for _ in ()).throw(RuntimeError("typst hilang")))

    dibuat = edit_ai.simpan_edit(tmp_path, "notulen", "# Rapat Anggaran\n## Ringkasan\nBaru.")

    assert not pdf_lama.exists()
    assert not any(name.endswith(".pdf") for name in dibuat)
    assert any(name.endswith(".docx") for name in dibuat)
