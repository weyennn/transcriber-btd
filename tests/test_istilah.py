import importlib
import json

import pytest

from src.utils import istilah


def test_istilah_rekaman_dipisah_dibersihkan_dan_dibatasi():
    hasil = istilah.bersihkan_istilah_rekaman("Prof. Wahyuni, LPPM;  RKAT 2027\nlppm, ,\x00Bu Sari")
    assert hasil == ["Prof. Wahyuni", "LPPM", "RKAT 2027", "Bu Sari"]   # duplikat beda huruf dibuang
    assert len(istilah.bersihkan_istilah_rekaman(",".join(f"x{i}" for i in range(200)))) == istilah.MAKS_ISTILAH_REKAMAN
    assert len(istilah.bersihkan_istilah_rekaman("a" * 500)[0]) == istilah.MAKS_PANJANG_ISTILAH
    assert istilah.bersihkan_istilah_rekaman(None) == [] and istilah.bersihkan_istilah_rekaman(42) == []


def test_istilah_global_mengabaikan_komentar_dan_dibatasi(tmp_path):
    path = tmp_path / "istilah.txt"
    path.write_text("# komentar\n\nPTT: sering terdengar \"pe te te\"\nRKAT\nrkat\n", encoding="utf-8")
    assert istilah.baca_istilah_global(path) == ['PTT: sering terdengar "pe te te"', "RKAT"]
    path.write_text("\n".join(f"istilah {i}" for i in range(1000)), encoding="utf-8")
    assert len(istilah.baca_istilah_global(path)) == istilah.MAKS_ISTILAH_GLOBAL
    assert istilah.baca_istilah_global(tmp_path / "tidak-ada.txt") == []


def test_istilah_global_dibaca_dari_config_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("CONFIG_DIR", str(tmp_path))
    import src.utils.config as config
    importlib.reload(config)
    try:
        (tmp_path / "istilah.txt").write_text("BTD\n", encoding="utf-8")
        assert istilah.baca_istilah_global() == ["BTD"]
    finally:
        monkeypatch.delenv("CONFIG_DIR")
        importlib.reload(config)


def test_simpan_dan_baca_istilah_rekaman(tmp_path):
    istilah.simpan_istilah_rekaman(tmp_path, ["Prof. Wahyuni", "LPPM"])
    assert json.loads((tmp_path / "istilah.jejak.json").read_text(encoding="utf-8"))["istilah"] == ["Prof. Wahyuni", "LPPM"]
    assert istilah.baca_istilah_rekaman(tmp_path) == ["Prof. Wahyuni", "LPPM"]
    istilah.simpan_istilah_rekaman(tmp_path / "kosong", [])          # kosong: tidak menulis apa pun
    assert istilah.baca_istilah_rekaman(tmp_path / "kosong") == []


def test_blok_istilah_hanya_bila_ada_isi():
    assert istilah.blok_istilah([], []) == ""
    blok = istilah.blok_istilah(["Prof. Wahyuni"], ["RKAT"])
    assert "Prof. Wahyuni" in blok and "  - RKAT" in blok
    assert "Jangan mengganti kata lain" in blok and "jangan menambahkan istilah yang tidak diucapkan" in blok


def test_prompt_rapi_dan_notulen_memuat_istilah(tmp_path, monkeypatch):
    from src.notulen import ai_generator
    folder = tmp_path / "01_rapat"
    folder.mkdir()
    (folder / "transkrip.txt").write_text("Bu wahyuni dari el pe pe em menyampaikan.", encoding="utf-8")
    istilah.simpan_istilah_rekaman(folder, ["Prof. Wahyuni", "LPPM"])
    monkeypatch.setattr(ai_generator, "baca_istilah_global", lambda: ["RKAT"])

    teks, meta = ai_generator.load_transcript(str(folder))
    assert meta["istilah"] == ["Prof. Wahyuni", "LPPM"] and meta["istilah_global"] == ["RKAT"]
    _, user_rapi = ai_generator.build_cleanup_prompt(teks, meta)
    _, user_notulen = ai_generator.build_prompt(teks, meta)
    for user in (user_rapi, user_notulen):
        assert "DAFTAR ISTILAH" in user and "Prof. Wahyuni; LPPM" in user and "  - RKAT" in user
        assert user.index("DAFTAR ISTILAH") < user.index("=== MULAI TRANSKRIP ===")


def test_prompt_tanpa_istilah_tidak_memuat_blok():
    from src.notulen import ai_generator
    _, user = ai_generator.build_cleanup_prompt("halo", {"source_name": "x"})
    assert "DAFTAR ISTILAH" not in user
    _, user = ai_generator.build_prompt("halo", {"source_name": "x", "audio_duration": None})
    assert "DAFTAR ISTILAH" not in user


@pytest.fixture()
def client(monkeypatch, tmp_path):
    from fastapi.testclient import TestClient
    monkeypatch.setenv("AUTH_ENABLED", "false")
    monkeypatch.setenv("AI_ENABLED", "true")
    monkeypatch.setenv("DATA_DIR", str(tmp_path / "data"))
    import src.utils.paths as paths
    importlib.reload(paths)
    import src.core.engine as engine
    monkeypatch.setattr(engine.TranscribeEngine, "apply_wdac_patch", classmethod(lambda cls: None))
    import src.web.auth as auth
    importlib.reload(auth)
    import src.web.server as server
    importlib.reload(server)
    return TestClient(server.app), server


def test_transkripsi_menyimpan_istilah_ke_folder_hasil(client, monkeypatch):
    api, server = client
    import src.web.job_manager as manager

    def palsu(cls, audio_path, config, callbacks):
        (__import__("pathlib").Path(config["output_dir"]) / "transkrip.txt").write_text("halo", encoding="utf-8")
        callbacks["on_finished"](config["output_dir"], {})

    monkeypatch.setattr(manager.TranscribeEngine, "transcribe", classmethod(palsu))
    up = api.post("/api/upload", files={"file": ("rapat.mp3", b"ID3" + b"0" * 64, "audio/mpeg")}).json()
    job = api.post("/api/transcribe", json={"audio_path": up["path"], "model": "tiny", "language": "id",
                                            "istilah": "Prof. Wahyuni, LPPM"}).json()
    assert job["config"]["istilah"] == ["Prof. Wahyuni", "LPPM"]
    server.jobs._jobs[job["id"]].thread.join(10)

    folder = server.HASIL_DIR / job["config"]["output_dir"].split("/")[-1]
    assert istilah.baca_istilah_rekaman(folder) == ["Prof. Wahyuni", "LPPM"]
    riwayat = api.get("/api/history").json()["items"][0]["files"]
    assert "istilah.jejak.json" not in riwayat                       # berkas kerja tidak tampil
    assert api.get(f"/api/history/{folder.name}/file/istilah.jejak.json").status_code == 404


def test_notulen_dari_teks_menyimpan_istilah(client, monkeypatch):
    api, server = client
    monkeypatch.setattr(server.jobs, "create_ai",
                        lambda folder, owner_id, notulis: type("J", (), {"to_dict": lambda self: {"id": "x"}})())
    res = api.post("/api/notulen/from-text", files={"file": ("rapat.txt", b"isi rapat", "text/plain")},
                   data={"istilah": "Bu Sari; RKAT"})
    assert res.status_code == 200, res.text
    folder = server.HASIL_DIR / res.json()["folder_name"]
    assert istilah.baca_istilah_rekaman(folder) == ["Bu Sari", "RKAT"]
