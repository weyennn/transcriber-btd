"""JobManager — transkripsi background di server web.

Setiap job:
  - id unik
  - thread sendiri yang memanggil TranscribeEngine.transcribe
  - catatan event thread-safe (untuk SSE streaming ke browser)
  - cancel_event untuk pembatalan

Event queue item (dict):
    {"type": "log", "message": str}
    {"type": "progress", "percent": int, "message": str}
    {"type": "segment", "start": float, "end": float, "text": str}
    {"type": "finished", "output_dir": str, "metadata": dict}
    {"type": "error", "error": str}
    {"type": "cancelled"}
"""

import os
import queue
import threading
import time
import uuid

from src.core.engine import CancelledError, TranscribeEngine, has_checkpoint
from pathlib import Path

from src.utils.config import max_concurrent_transcribe, queue_limits
from src.utils.paths import UPLOAD_DIR
from src.utils.istilah import simpan_istilah_rekaman
from src.web import job_store

HEARTBEAT_SECONDS = 15
FINISHED_JOB_TTL_SECONDS = 3600
job_store.init()


def _store_update(job, **fields):
    """Tulis status ke SQLite tanpa pernah menggagalkan job.

    Penulisan yang gagal (disk penuh, database terkunci) tidak boleh membuat
    transkripsi berhenti atau membuat penanda akhir stream tidak terkirim.
    """
    try:
        job_store.update(job, **fields)
    except Exception as exc:  # noqa: BLE001
        job.events.put({"type": "log", "message": f"Peringatan: status job tidak tersimpan ({exc})"})


def _resumable(job):
    """Job gagal yang masih punya titik simpan dan berkas audio asli."""
    out = job.config.get("output_dir")
    try:
        return bool(out and has_checkpoint(out) and os.path.isfile(job.audio_path))
    except OSError:
        return False


def _remove_upload(path):
    """Hapus berkas unggahan setelah job berakhir; hanya di dalam folder upload."""
    try:
        target = Path(path).resolve()
        if target.is_file() and target.is_relative_to(UPLOAD_DIR.resolve()):
            target.unlink(missing_ok=True)
    except OSError:
        pass


class QueueFull(Exception):
    """Antrean transkripsi tidak menerima job baru; pesan siap ditampilkan ke pengguna."""


class JobConflict(Exception):
    """Job sejenis untuk folder hasil yang sama masih berjalan atau menunggu."""


ACTIVE_STATUSES = {"pending", "running"}
AI_KIND_LABEL = {"ai_notulen": "notulensi", "ai_cleanup": "transkrip rapi", "ai_document": "dokumen resmi"}


def _resolved(path) -> Path | None:
    try:
        return Path(path).resolve() if path else None
    except (OSError, ValueError):
        return None


def _job_folder(job) -> Path | None:
    """Folder hasil yang ditulis job: folder pesanan untuk transkripsi, audio_path untuk job AI."""
    if job.kind == "transcribe":
        return _resolved((job.config or {}).get("output_dir"))
    return _resolved(job.audio_path)


class EventLog:
    """Catatan event satu job yang dapat dibaca banyak pembaca.

    Event disimpan berurutan dan tidak dibuang saat dibaca, sehingga dua tab
    atau koneksi yang tersambung ulang masing-masing menerima seluruh event,
    bukan berebut dari satu antrean.
    """

    def __init__(self):
        self._items = []
        self._cond = threading.Condition()
        self._cursor = 0

    def put(self, item):
        with self._cond:
            self._items.append(item)
            self._cond.notify_all()

    def read(self, index, timeout=None):
        """Event pada posisi index; None bila belum ada sampai timeout."""
        with self._cond:
            if index >= len(self._items):
                self._cond.wait(timeout)
            return self._items[index] if index < len(self._items) else None

    # Antarmuka antrean untuk satu pembaca berurutan.
    def empty(self):
        with self._cond:
            return self._cursor >= len(self._items)

    def get(self, timeout=None):
        item = self.read(self._cursor, timeout)
        if item is None:
            raise queue.Empty
        self._cursor += 1
        return item


class TranscribeJob:
    """Satu pekerjaan: transcribe, ai_cleanup, ai_notulen, atau ai_document."""

    def __init__(self, job_id, audio_path, config, kind="transcribe", owner_id="legacy"):
        self.id = job_id
        self.kind = kind
        self.owner_id = owner_id
        self.audio_path = audio_path  # untuk kind=ai_*: folder hasil (output_dir)
        self.config = config
        self.status = "pending"  # pending|running|done|error|cancelled
        self.events = EventLog()
        self.finished_at = None
        self.cancel_event = threading.Event()
        self.output_dir = None
        self.metadata = None
        self.error = None
        self.created_at = time.time()
        self.thread = None
        self.queue_position = 0  # 0 = tidak sedang menunggu
        # Progres terakhir, untuk polling status (antrean multi-berkas di browser).
        self.progress = 0
        self.message = "Menunggu worker..."

    def to_dict(self):
        return {
            "id": self.id,
            "kind": self.kind,
            "status": self.status,
            "config": self.config,
            "output_dir": Path(self.output_dir).name if self.output_dir else None,
            "metadata": self.metadata,
            "error": self.error,
            "created_at": self.created_at,
            "queue_position": self.queue_position,
            "progress": self.progress,
            "message": self.message,
        }


class JobManager:
    """Registry + lifecycle semua job."""

    def __init__(self):
        self._jobs = {}
        self._lock = threading.Lock()
        # Transkripsi: paling banyak `_capacity` berjalan bersamaan; sisanya
        # menunggu dalam daftar urut kedatangan (FIFO) sampai ada slot kosong.
        self._sched = threading.Condition()
        self._waiting = []
        self._running_jobs = []
        self._capacity = max_concurrent_transcribe()
        self._limits = queue_limits()
        # Job AI hanya memanggil LLM via HTTP; antre di slot sendiri agar tidak
        # memblokir transkripsi.
        self._ai_slot = threading.Semaphore(1)

    def queue_status(self) -> dict:
        with self._sched:
            return {
                "running": len(self._running_jobs),
                "waiting": len(self._waiting),
                "capacity": self._capacity,
                "max_waiting": self._limits["max_waiting"],
                "per_user": self._limits["per_user"],
            }

    def create(self, audio_path, config, owner_id="legacy") -> TranscribeJob:
        """Daftarkan transkripsi: langsung jalan bila ada slot, kalau tidak masuk antrean.

        Raises QueueFull bila antrean penuh atau pengguna sudah memegang batas jobnya.
        """
        job_id = uuid.uuid4().hex[:12]
        job = TranscribeJob(job_id, audio_path, config, owner_id=owner_id)
        with self._sched:
            milik = sum(1 for j in self._waiting + self._running_jobs if j.owner_id == owner_id)
            if milik >= self._limits["per_user"]:
                raise QueueFull(
                    f"Anda sudah punya {milik} transkripsi yang berjalan atau menunggu "
                    f"(batas {self._limits['per_user']}). Tunggu salah satunya selesai.")
            if len(self._waiting) >= self._limits["max_waiting"] \
                    and len(self._running_jobs) >= self._capacity:
                raise QueueFull(
                    f"Antrean penuh ({self._limits['max_waiting']} menunggu). Coba lagi nanti.")
            self._waiting.append(job)
            job.queue_position = len(self._waiting)

        try:
            self._register(job)
            job_store.create(job)
            job.thread = threading.Thread(
                target=self._run_transcribe_with_slot, args=(job,), daemon=True,
                name=f"transcribe-{job_id}"
            )
            job.thread.start()
        except BaseException:
            # Thread belum jalan, jadi tidak ada yang akan mengeluarkan job dari daftar.
            with self._sched:
                if job in self._waiting:
                    self._waiting.remove(job)
                self._sched.notify_all()
            raise
        return job

    def _wait_for_slot(self, job) -> bool:
        """Tunggu giliran (FIFO). False bila job dibatalkan selagi menunggu."""
        last = None
        with self._sched:
            if job not in self._waiting:   # dipanggil langsung tanpa create()
                self._waiting.append(job)
        while True:
            with self._sched:
                if job.cancel_event.is_set():
                    if job in self._waiting:
                        self._waiting.remove(job)
                    job.queue_position = 0
                    self._sched.notify_all()
                    return False
                if self._waiting and self._waiting[0] is job \
                        and len(self._running_jobs) < self._capacity:
                    self._waiting.pop(0)
                    self._running_jobs.append(job)
                    job.queue_position = 0
                    self._sched.notify_all()
                    return True
                position = self._waiting.index(job) + 1 if job in self._waiting else 0
            if position != last:
                last = position
                job.queue_position = position
                message = f"Menunggu antrean · urutan {position}"
                job.message = message
                _store_update(job, message=message)
                job.events.put({"type": "log", "message": message})
                job.events.put({"type": "progress", "percent": 0, "message": message})
            with self._sched:
                self._sched.wait(timeout=1.0)

    def _release_slot(self, job):
        with self._sched:
            if job in self._running_jobs:
                self._running_jobs.remove(job)
            self._sched.notify_all()

    def _run_transcribe_with_slot(self, job):
        try:
            if not self._wait_for_slot(job):
                self._abort_waiting(job)
                return
            try:
                self._run_transcribe(job)
            finally:
                self._release_slot(job)
        except BaseException:
            # Job tidak boleh tertinggal di daftar tunggu bila thread-nya mati.
            with self._sched:
                if job in self._waiting:
                    self._waiting.remove(job)
                self._sched.notify_all()
            raise

    def _abort_waiting(self, job):
        """Job dibatalkan sebelum sempat jalan: bersihkan folder kosong dan unggahan."""
        job.status = "cancelled"
        _store_update(job, status=job.status, message="Dibatalkan")
        job.events.put({"type": "cancelled"})
        reserved = job.config.get("output_dir")
        try:
            if reserved and os.path.isdir(reserved) and not os.listdir(reserved):
                os.rmdir(reserved)
        except OSError:
            pass
        _remove_upload(job.audio_path)
        self._finish(job)

    def create_cleanup(self, output_dir, owner_id="legacy") -> TranscribeJob:
        """Job rapikan AI: bersihkan transkrip di output_dir → TXT."""
        job = TranscribeJob(uuid.uuid4().hex[:12], output_dir, {}, kind="ai_cleanup", owner_id=owner_id)
        return self._start_ai(job, self._run_cleanup, "cleanup")

    def create_ai(self, output_dir, owner_id="legacy", notulis="") -> TranscribeJob:
        """Job notulen AI: rangkum transkrip di output_dir → DOCX.

        notulis: nama pencatat dari akun Google yang login; dicetak di kolom
        Pencatat/Notulis. Kosong = biarkan isian dari AI.
        """
        job = TranscribeJob(uuid.uuid4().hex[:12], output_dir, {"notulis": notulis},
                            kind="ai_notulen", owner_id=owner_id)
        return self._start_ai(job, self._run_ai, "ai")

    def create_document(self, output_dir, jenis="laporan_kegiatan", judul="",
                        kepala=None, owner_id="legacy") -> TranscribeJob:
        """Job dokumen resmi: susun naskah dinas dari transkrip di output_dir → MD, DOCX, PDF."""
        config = {"jenis": jenis, "judul": judul, "kepala": kepala or {}}
        job = TranscribeJob(uuid.uuid4().hex[:12], output_dir, config, kind="ai_document", owner_id=owner_id)
        return self._start_ai(job, self._run_document, "document")

    def _start_ai(self, job, target, prefix) -> TranscribeJob:
        """Daftarkan job AI bila lolos batas, lalu jalankan threadnya.

        Raises QueueFull bila pengguna sudah memegang batas job AI-nya, dan
        JobConflict bila job sejenis untuk folder yang sama belum selesai.
        """
        self._register(job, admit=self._admit_ai)
        try:
            job_store.create(job)
            job.thread = threading.Thread(target=target, args=(job,), daemon=True, name=f"{prefix}-{job.id}")
            job.thread.start()
        except BaseException:
            # Thread belum jalan: job jangan tertinggal sebagai "pending" dan memakan jatah pengguna.
            with self._lock:
                self._jobs.pop(job.id, None)
            raise
        return job

    def _admit_ai(self, job):
        """Dipanggil di bawah self._lock sebelum job AI didaftarkan."""
        mine = [j for j in self._jobs.values()
                if j.owner_id == job.owner_id and j.kind != "transcribe" and j.status in ACTIVE_STATUSES]
        folder = _job_folder(job)
        if folder is not None and any(j.kind == job.kind and _job_folder(j) == folder for j in mine):
            label = AI_KIND_LABEL.get(job.kind, "AI")
            raise JobConflict(f"Pembuatan {label} untuk hasil ini masih berjalan. Tunggu sampai selesai.")
        batas = self._limits.get("ai_per_user", 2)
        if len(mine) >= batas:
            raise QueueFull(f"Anda sudah punya {len(mine)} proses AI yang berjalan atau menunggu "
                            f"(batas {batas}). Tunggu salah satunya selesai.")

    def folder_busy(self, folder, owner_id) -> bool:
        """True bila ada job milik pengguna ini yang masih menulis ke folder hasil tersebut."""
        target = _resolved(folder)
        if target is None:
            return False
        with self._lock:
            return any(j.owner_id == owner_id and j.status in ACTIVE_STATUSES and _job_folder(j) == target
                       for j in self._jobs.values())

    def _register(self, job, admit=None):
        """Daftarkan job baru dan buang job selesai yang sudah lama dari RAM.

        Status job lama tetap tersedia dari SQLite; yang dibuang hanya objek
        beserta catatan event-nya. `admit` (opsional) memeriksa batas di bawah
        kunci yang sama, sehingga dua permintaan bersamaan tidak lolos berdua.
        """
        batas = time.time() - FINISHED_JOB_TTL_SECONDS
        with self._lock:
            for job_id in [k for k, j in self._jobs.items()
                           if j.finished_at is not None and j.finished_at < batas]:
                del self._jobs[job_id]
            if admit is not None:
                admit(job)
            self._jobs[job.id] = job

    def _finish(self, job):
        """Penanda akhir stream (SSE generator berhenti setelah ini)."""
        job.finished_at = time.time()
        job.events.put({"type": "job_end", "status": job.status})

    def get(self, job_id, owner_id=None):
        with self._lock:
            job = self._jobs.get(job_id)
            if job and (owner_id is None or job.owner_id == owner_id):
                return job
        row = job_store.get(job_id, owner_id)
        return job_store.as_dict(row) if row else None

    def active(self, owner_id):
        """Job aktif dari registry RAM, dengan fallback metadata SQLite."""
        with self._lock:
            live = [job.to_dict() for job in self._jobs.values()
                    if job.owner_id == owner_id and job.status in {"pending", "running"}]
        if live:
            return live
        return [job_store.as_dict(row) for row in job_store.active(owner_id)]

    def cancel(self, job_id, owner_id) -> bool:
        job = self.get(job_id, owner_id)
        if not job or not hasattr(job, "cancel_event"):
            return False
        job.cancel_event.set()
        return True

    def _run_transcribe(self, job):
        job.status = "running"
        _store_update(job, status=job.status, message="Transkripsi berjalan")
        job.events.put({"type": "log", "message": f"Job {job.id} dimulai."})
        last_saved = {"percent": -1}

        def on_log(msg):
            job.events.put({"type": "log", "message": msg})

        def on_progress(pct, msg):
            job.progress, job.message = pct, msg
            # SQLite hanya ditulis saat persen berubah; ribuan segmen tidak
            # perlu ribuan commit. Event ke browser tetap dikirim tiap kali.
            if pct != last_saved["percent"]:
                last_saved["percent"] = pct
                _store_update(job, progress=pct, message=msg)
            job.events.put({"type": "progress", "percent": pct, "message": msg})

        def on_segment(start, end, text):
            job.events.put({"type": "segment", "start": start, "end": end, "text": text})
            if job.cancel_event.is_set():
                raise CancelledError()

        def on_finished(out_dir, metadata):
            job.output_dir = out_dir
            job.metadata = metadata
            if job.config.get("istilah"):
                # Rujukan ejaan untuk Rapi AI dan notulen yang dibuat nanti dari hasil ini.
                try:
                    simpan_istilah_rekaman(out_dir, job.config["istilah"])
                except OSError as exc:
                    job.events.put({"type": "log", "message": f"Peringatan: daftar istilah tidak tersimpan ({exc})"})
            job.events.put({"type": "finished", "output_dir": Path(out_dir).name,
                            "metadata": metadata})

        def on_error(err):
            # Event galat dikirim sekali oleh blok except di bawah.
            job.error = err

        callbacks = {
            "on_log": on_log,
            "on_progress": on_progress,
            "on_segment": on_segment,
            "on_finished": on_finished,
            "on_error": on_error,
            "is_cancelled": job.cancel_event.is_set,
        }

        try:
            try:
                TranscribeEngine.transcribe(job.audio_path, job.config, callbacks)
                if job.status != "cancelled":
                    job.status = "done"
            except CancelledError:
                job.status = "cancelled"
                _store_update(job, status=job.status, message="Dibatalkan")
                job.events.put({"type": "cancelled"})
            except Exception as e:  # noqa: BLE001
                job.status = "error"
                job.error = str(e)
                _store_update(job, status=job.status, error=job.error, message="Gagal")
                job.events.put({"type": "error", "error": f"{type(e).__name__}: {e}",
                                "resumable": _resumable(job)})

            if job.status != "done":
                # Folder hasil dipesan saat job dibuat; job yang gagal tidak meninggalkan folder kosong.
                reserved = job.config.get("output_dir")
                try:
                    if reserved and os.path.isdir(reserved) and not os.listdir(reserved):
                        os.rmdir(reserved)
                except OSError:
                    pass

            terminal_fields = {"status": job.status, "output_dir": job.output_dir,
                               "metadata_json": job.metadata, "error": job.error}
            if job.status == "done":
                terminal_fields["progress"] = job.progress = 100
            _store_update(job, **terminal_fields)
        finally:
            # Unggahan sudah diproses (atau job berakhir); jangan menumpuk di disk.
            # Kecuali job gagal yang bisa dilanjutkan: audio dibutuhkan untuk melanjutkan.
            if not (job.status == "error" and _resumable(job)):
                _remove_upload(job.audio_path)
            # Penanda akhir stream wajib terkirim apa pun yang terjadi.
            self._finish(job)

    # ── Runner job AI (rapikan, dokumen resmi, notulen) ────────────────
    def _run_ai_work(self, job, start_message, log_label, work, error_with_type=True):
        """Kerangka bersama job AI.

        Penulisan status lewat `_store_update` (gagal tulis tidak menggagalkan job)
        dan penanda akhir stream dikirim di `finally`, sehingga browser tidak
        menunggu selamanya bila ada galat tak terduga.
        """
        try:
            job.status = "running"
            _store_update(job, status=job.status, message=start_message)
            job.events.put({"type": "log", "message": f"{log_label} {job.id} dimulai."})

            def on_log(msg):
                job.events.put({"type": "log", "message": msg})

            def on_progress(pct, msg):
                job.progress, job.message = pct, msg
                _store_update(job, progress=pct, message=msg)
                job.events.put({"type": "progress", "percent": pct, "message": msg})

            def on_finished(result):
                job.output_dir = job.audio_path
                job.metadata = result
                job.events.put({"type": "finished", "output_dir": Path(job.output_dir).name,
                                "metadata": result})

            def on_error(err):
                # Event galat dikirim sekali oleh blok except di bawah.
                job.error = err

            callbacks = {
                "on_log": on_log, "on_progress": on_progress,
                "on_finished": on_finished, "on_error": on_error,
                "cancel_event": job.cancel_event,
            }
            try:
                work(callbacks)
                if job.status != "cancelled":
                    job.status = "done"
            except CancelledError:
                job.status = "cancelled"
                _store_update(job, status=job.status, message="Dibatalkan")
                job.events.put({"type": "cancelled"})
            except Exception as e:  # noqa: BLE001
                job.status = "error"
                job.error = str(e)
                job.events.put({"type": "error",
                                "error": f"{type(e).__name__}: {e}" if error_with_type else job.error})

            if job.status == "done":
                job.progress = 100
            terminal_fields = {"status": job.status, "output_dir": job.output_dir,
                               "metadata_json": job.metadata, "error": job.error,
                               "progress": 100 if job.status == "done" else 0}
            _store_update(job, **terminal_fields)
        except BaseException as exc:
            # Galat di luar pekerjaan AI (mis. thread dihentikan): status tetap berakhir.
            if job.status in ACTIVE_STATUSES:
                job.status = "error"
                job.error = job.error or f"{type(exc).__name__}: {exc}"
                job.events.put({"type": "error", "error": job.error})
            raise
        finally:
            self._finish(job)

    def _run_cleanup(self, job):
        def work(callbacks):
            from src.notulen.ai_generator import generate_cleanup
            generate_cleanup(job.audio_path, callbacks)

        with self._ai_slot:
            self._run_ai_work(job, "AI sedang merapikan transkrip", "Job rapikan AI", work)

    def _run_document(self, job):
        def work(callbacks):
            from src.pandora_documents.layanan import susun_dokumen
            susun_dokumen(job.audio_path, job.config.get("jenis", "laporan_kegiatan"),
                          job.config.get("judul", ""), job.config.get("kepala"), callbacks)

        with self._ai_slot:
            self._run_ai_work(job, "AI sedang menyusun dokumen resmi", "Job dokumen resmi", work,
                              error_with_type=False)

    def _run_ai(self, job):
        with self._ai_slot:
            self._run_ai_job(job)

    def _run_ai_job(self, job):
        def work(callbacks):
            from src.notulen.ai_generator import generate_notulen_docx
            generate_notulen_docx(job.audio_path, {**callbacks,
                                                   "notulis": (job.config or {}).get("notulis", "")})

        self._run_ai_work(job, "AI sedang menyusun notulen", "Job AI", work)

    # ── SSE generator ───────────────────────────────────────────────────
    def event_stream(self, job_id, owner_id=None, after=0):
        """Generator SSE for an owner-verified live job.

        `after` adalah jumlah event yang sudah diterima pembaca; stream
        melanjutkan dari sana. Pembaca baru (after=0) menerima seluruh event.
        """
        job = self.get(job_id, owner_id)
        if not job or not hasattr(job, "events"):
            yield "event: error\ndata: {\"error\": \"job tidak ditemukan\"}\n\n"
            return

        index = max(0, int(after or 0))
        while True:
            item = job.events.read(index, timeout=HEARTBEAT_SECONDS)
            if item is None:
                # heartbeat — jaga koneksi tetap hidup
                yield ": heartbeat\n\n"
                continue
            index += 1

            yield f"id: {index}\nevent: {item['type']}\ndata: {_json(item)}\n\n"
            if item["type"] == "job_end":
                break


def _json(obj):
    import json
    return json.dumps(obj, ensure_ascii=False, default=str)
