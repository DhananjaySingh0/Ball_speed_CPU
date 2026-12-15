"""
Automatic setup validation of every uploaded Input Video.

The backend, not the page, makes sure each upload is validated: /api/video/upload calls `begin()` for the file it
just saved. The page then waits for the report, shows it, and only then starts the speed analysis, which stays the
unchanged /api/video/analyze (clients that call it directly are not held up).

This module adds no validation logic. It hands the saved video to the existing SetupValidationManager (the same
engine, the same checks and thresholds as the Camera Setup Validation card and the live camera gate), keeps the
upload -> validation link, and turns the finished report into the structure the page shows.

  * One validation per upload: begin() is idempotent for a file, so a repeated call never starts a second one.
  * The result is never changed here: PASS/FAIL comes from the engine's own decision rule (evaluate_report), the
    original report stays in storage/setup_validation/<validation_id>/report.json, and a copy is kept with the
    upload's record in storage/input_validations/<id>.json.
  * The validation is separate from the speed analysis: a failed or impossible validation is reported, and it does
    not change the speed engine, its QC gates or what it produces.
  * The camera's own setup status (status.json) is left alone: a delivery clip is not a camera setup test.
"""

import copy
import json
import logging
import math
import os
import threading
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Callable, Dict, Optional

try:
    from . import setup_validation_service as svc
    from .live_session import evaluate_report, report_view
    from .storage_paths import INPUT_VALIDATIONS_DIR
except ImportError:                       # run with backend/ on sys.path
    import setup_validation_service as svc
    from live_session import evaluate_report, report_view
    from storage_paths import INPUT_VALIDATIONS_DIR

logger = logging.getLogger("ZootaDRS.InputValidation")

QUEUED = "QUEUED"          # another validation is running; this one starts as soon as it finishes
RUNNING = "RUNNING"
COMPLETED = "COMPLETED"    # a report exists: PASS or FAIL
ERROR = "ERROR"            # the validation could not be run or finished: no report, nothing is verified
PENDING = (QUEUED, RUNNING)
AWAITING_CONFIRMATION = "AWAITING_CONFIRMATION"   # low frame rate: the validation starts when the user continues

# Recommended minimum frame rate of an uploaded video. It only decides whether the user is warned: it is not a
# setup validation threshold and nothing else reads it.
MIN_RECOMMENDED_FPS = 35.0


def fps_check(metadata: Dict[str, Any]) -> Dict[str, Any]:
    """Whether the uploaded video needs a low frame rate warning, from the frame rate the file declares.

    OK      35 FPS or more: no warning.
    LOW     below 35 FPS: warn.
    UNKNOWN the file declares no usable frame rate: warn too, since the quality cannot be judged.
    Only the answer is computed; the video and its frames are never changed."""
    raw = (metadata or {}).get("fps_reported")
    try:
        fps = round(float(raw), 2) if raw is not None else None
    except (TypeError, ValueError):
        fps = None
    if fps is None or not math.isfinite(fps) or fps <= 0:
        status, fps = "UNKNOWN", None
    else:
        status = "OK" if fps >= MIN_RECOMMENDED_FPS else "LOW"
    return {"status": status, "warn": status != "OK", "detected_fps": fps, "minimum_fps": MIN_RECOMMENDED_FPS}


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _key(video_path: str) -> str:
    return os.path.normcase(os.path.abspath(video_path))


class _Entry:
    def __init__(self, entry_id: str, video_path: str, now: float):
        self.id = entry_id
        self.video_path = video_path
        self.file_name = os.path.basename(video_path)
        self.state = QUEUED
        self.validation_id: Optional[str] = None
        self.report: Optional[Dict[str, Any]] = None
        self.status: Optional[str] = None             # "PASS" / "FAIL" once there is a report
        self.failed_checks: list = []
        self.failure_reasons: list = []
        self.error: Optional[Dict[str, Any]] = None
        self.created_at = now
        self.created_iso = _now_iso()
        self.updated_iso = self.created_iso
        self.started_at: Optional[float] = None
        self.progress: Optional[Dict[str, Any]] = None


class InputVideoValidations:
    def __init__(self, validation_manager: Callable[[], Any], storage_dir: str = INPUT_VALIDATIONS_DIR,
                 config_loader: Callable[[], Dict[str, Any]] = svc.load_config, clock: Callable[[], float] = time.time,
                 queue_wait_s: float = 900.0, poll_s: float = 0.5, running_ttl_s: float = 1800.0, keep: int = 200):
        self._validation_manager = validation_manager
        self._storage_dir = storage_dir
        self._config_loader = config_loader
        self._clock = clock
        self._queue_wait_s = queue_wait_s
        self._poll_s = poll_s
        self._running_ttl_s = running_ttl_s
        self._keep = keep
        self._lock = threading.RLock()
        self._by_id: Dict[str, _Entry] = {}
        self._by_video: Dict[str, str] = {}
        self._held: set = set()          # uploads waiting for the user's decision on the frame rate warning

    # -- public ----------------------------------------------------------------
    def begin(self, video_path: str) -> Dict[str, Any]:
        """Starts the validation of a saved upload, once. A second call for the same file returns the same one."""
        with self._lock:
            existing = self._by_id.get(self._by_video.get(_key(video_path), ""))
            if existing is not None:
                return self._view(existing)
            entry = _Entry(uuid.uuid4().hex, video_path, self._clock())
            self._by_id[entry.id] = entry
            self._by_video[_key(video_path)] = entry.id
            self._prune()
            self._persist(entry)
        if self._attempt(entry) == "busy":
            threading.Thread(target=self._wait_and_start, args=(entry,), daemon=True,
                             name="input-validation-queue").start()
        return self.get(entry.id)

    def hold(self, video_path: str) -> Dict[str, Any]:
        """Records an upload whose validation waits for the user (low frame rate). Nothing is started."""
        with self._lock:
            self._held.add(_key(video_path))
        return {"id": None, "state": AWAITING_CONFIRMATION, "complete": False, "passed": None,
                "video": {"file_name": os.path.basename(video_path), "file_path": video_path},
                "validation": None, "error": None}

    def start_held(self, video_path: str) -> Dict[str, Any]:
        """The user chose to continue: starts the validation of a held upload (once). KeyError if it was not held."""
        with self._lock:
            key = _key(video_path)
            if key not in self._held and key not in self._by_video:
                raise KeyError(video_path)
            self._held.discard(key)
        return self.begin(video_path)

    def get(self, entry_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            entry = self._by_id.get(entry_id)
            if entry is None:
                return None
            self._resolve(entry)
            return self._view(entry)

    # -- starting ----------------------------------------------------------------
    def _attempt(self, entry: _Entry) -> str:
        """One try at handing the video to the validation engine: "started", "failed" or "busy"."""
        try:
            manager = self._validation_manager()
            size = os.path.getsize(entry.video_path)
            with open(entry.video_path, "rb") as fh:
                validation_id = manager.start(entry.file_name, fh, max(size, 1), update_status=False)
        except svc.ValidationBusy:
            return "busy"
        except Exception as exc:                          # unreadable file, disk full, engine unavailable ...
            logger.exception("Setup validation of %s could not be started", entry.file_name)
            self._fail(entry, f"The setup validation could not be started: {exc}")
            return "failed"
        with self._lock:
            entry.validation_id = validation_id
            entry.state = RUNNING
            entry.started_at = self._clock()
            self._touch(entry)
            self._persist(entry)
        return "started"

    def _wait_and_start(self, entry: _Entry) -> None:
        deadline = self._clock() + self._queue_wait_s
        while self._clock() < deadline:
            time.sleep(self._poll_s)
            if self._attempt(entry) != "busy":
                return
        self._fail(entry, "The setup validation could not start: another validation kept the engine busy.")

    # -- results -----------------------------------------------------------------
    def _resolve(self, entry: _Entry) -> None:
        if entry.state != RUNNING or entry.validation_id is None:
            return
        try:
            report = self._validation_manager().report(entry.validation_id)
        except Exception:
            logger.exception("Setup validation report could not be read")
            report = None
        if report is not None and report.get("job_status") == "COMPLETED":
            passed, failed, reasons = evaluate_report(report)
            entry.report = copy.deepcopy(report)
            entry.status = "PASS" if passed else "FAIL"
            entry.failed_checks, entry.failure_reasons = failed, reasons
            entry.state = COMPLETED
            self._touch(entry)
            self._persist(entry)
        elif report is None:
            self._fail(entry, "The setup validation report could not be found.")
        elif entry.started_at is not None and self._clock() - entry.started_at > self._running_ttl_s:
            self._fail(entry, "The setup validation did not finish in time.")
        else:
            entry.progress = {"progress_pct": float(report.get("progress_pct") or 0.0),
                              "stage": report.get("stage") or "Validating"}

    def _fail(self, entry: _Entry, message: str) -> None:
        with self._lock:
            entry.state = ERROR
            entry.error = {"message": message}
            self._touch(entry)
            self._persist(entry)

    # -- view and storage --------------------------------------------------------
    def _config(self) -> Optional[Dict[str, Any]]:
        try:
            return self._config_loader()
        except Exception:
            logger.exception("Setup validation thresholds could not be read")
            return None

    def _view(self, entry: _Entry) -> Dict[str, Any]:
        validation = None
        if entry.validation_id is not None:
            validation = report_view(entry.validation_id, entry.report,
                                     self._config() if entry.report is not None else None,
                                     progress=entry.progress, status=entry.status,
                                     failure_reasons=entry.failure_reasons)
        return {"id": entry.id, "state": entry.state, "complete": entry.state in (COMPLETED, ERROR),
                "passed": None if entry.state != COMPLETED else entry.status == "PASS",
                "video": {"file_name": entry.file_name, "file_path": entry.video_path},
                "validation": validation, "error": copy.deepcopy(entry.error),
                "created_at": entry.created_iso, "updated_at": entry.updated_iso}

    @staticmethod
    def _touch(entry: _Entry) -> None:
        entry.updated_iso = _now_iso()

    def _persist(self, entry: _Entry) -> None:
        """Audit record of the upload's validation, with the original report. A failure to write must not lose it."""
        record = {"id": entry.id, "video": {"file_name": entry.file_name, "file_path": entry.video_path},
                  "state": entry.state, "validation_id": entry.validation_id, "status": entry.status,
                  "failed_checks": entry.failed_checks, "failure_reasons": entry.failure_reasons,
                  "error": entry.error, "created_at": entry.created_iso, "updated_at": entry.updated_iso,
                  "report": entry.report}
        try:
            os.makedirs(self._storage_dir, exist_ok=True)
            path = os.path.join(self._storage_dir, f"{entry.id}.json")
            tmp = path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(record, fh, indent=2, default=str)
            os.replace(tmp, path)
        except OSError:
            logger.exception("The input video validation record could not be written")

    def _prune(self) -> None:
        """Forget the oldest finished entries in memory; the records on disk stay."""
        finished = [e for e in self._by_id.values() if e.state not in PENDING]
        for entry in sorted(finished, key=lambda e: e.created_at)[:max(0, len(self._by_id) - self._keep)]:
            self._by_id.pop(entry.id, None)
            if self._by_video.get(_key(entry.video_path)) == entry.id:
                self._by_video.pop(_key(entry.video_path), None)
