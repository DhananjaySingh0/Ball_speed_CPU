"""
Live Camera session control: the backend side of "validate the camera setup, then go live".

A live session walks through a fixed sequence, and the server refuses to leave a step before it happened:

    AWAITING_CLIP -> VALIDATING -> AUTHORIZED -> ACTIVE -> ENDED
                                \\-> VALIDATION_FAILED --(explicit, confirmed bypass)--> AUTHORIZED
    any step before ACTIVE -> CANCELLED / ERROR

* The setup clip is analysed by the EXISTING setup validation (setup_validation_service). This module never
  judges a check itself: it reads the finished report and asks the existing `decide()` for the failures.
* AUTHORIZED is reached only by a report in which every check passed, or by an explicit, recorded bypass of a
  failed report. A session whose validation could not run (upload or server error) is never authorised.
* /ws/live, /api/live/process_frame and /api/camera/connect require an ACTIVE session (see app.py), so the
  rule does not depend on the browser behaving.
* A bypass only records that a person chose to go live anyway. It never edits the validation report, the
  thresholds, the calibration or the speed quality gates, and the original report is kept for auditing.
* Only one session can be open at a time (there is one live camera service), so repeated start requests can
  never create a second camera session.
"""

from __future__ import annotations

import copy
import json
import logging
import math
import os
import re
import threading
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional, Tuple

try:
    from . import setup_validation_service as svc
    from .storage_paths import LIVE_SESSIONS_DIR
except ImportError:
    import setup_validation_service as svc
    from storage_paths import LIVE_SESSIONS_DIR

logger = logging.getLogger("ZootaDRS.LiveSession")

# States
AWAITING_CLIP = "AWAITING_CLIP"
VALIDATING = "VALIDATING"
VALIDATION_FAILED = "VALIDATION_FAILED"    # a report with failed checks exists; waiting for the user's decision
AUTHORIZED = "AUTHORIZED"                  # validation passed, or the failed checks were bypassed
ACTIVE = "ACTIVE"
CANCELLED = "CANCELLED"
ENDED = "ENDED"
ERROR = "ERROR"
TERMINAL = frozenset({CANCELLED, ENDED, ERROR})

# How the session was authorised
PASSED = "VALIDATION_PASSED"
BYPASSED = "BYPASSED"

_ID_RE = re.compile(r"^[a-f0-9]{32}$")
_KEPT_FINISHED_SESSIONS = 20
_DEFAULT_CLIP_SECONDS = 8.0


class SessionError(Exception):
    status_code = 400

    def __init__(self, message: str, **extra: Any):
        super().__init__(message)
        self.message = message
        self.extra = extra


class UnknownSession(SessionError):
    status_code = 404


class SessionBusy(SessionError):
    status_code = 409


class InvalidTransition(SessionError):
    status_code = 409


class NotAuthorized(SessionError):
    status_code = 403


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


# ----------------------------------------------------------------------------
# Presentation of a check: measured value next to the expected threshold
# ----------------------------------------------------------------------------
def _row(name: str, measured: Any, expected: Optional[str] = None) -> Dict[str, Any]:
    return {"name": name, "measured": str(measured), "expected": expected}


def _pct(value: float, digits: int = 0) -> str:
    return f"{100.0 * float(value):.{digits}f}%"


def describe_check(key: str, details: Dict[str, Any], cfg: Dict[str, Any]) -> List[Dict[str, Any]]:
    """
    Measured values from a check's `details`, next to the threshold they are held to (read from the same
    configuration the validation uses, so the thresholds have a single source). Purely informational: PASS or
    FAIL always comes from the validation engine. A value the check did not record is simply not listed.
    """
    d, rows = details or {}, []
    try:
        w, c, a, s, q = cfg["wickets"], cfg["creases"], cfg["alignment"], cfg["stability"], cfg["quality"]
        m, v = cfg["camera_mounting"], cfg["verification"]
        popping = float(svc.v5.POPPING_CREASE_Z_M)

        if key in ("near_wicket", "far_wicket"):
            if "detection_fraction" in d:
                rows.append(_row("Detected in sampled frames", _pct(d["detection_fraction"]),
                                 f">= {_pct(w['min_detection_fraction'])}"))
            if "height_px" in d:
                rows.append(_row("Wicket height", f"{d['height_px']} px",
                                 f">= {w['min_height_px_bails']} px (>= {w['min_height_px_stumps']} px to count stumps)"))
            if "stumps" in d:
                rows.append(_row("Stumps verified", f"{d['stumps']} of 3", "3 of 3"))
            if "bails" in d:
                rows.append(_row("Bails verified", f"{d['bails']} of 2", "2 of 2"))
        elif key == "near_crease":
            if "coverage" in d:
                rows.append(_row("Painted-line coverage", d["coverage"], f">= {c['min_coverage']}"))
            if "distance_from_near_wicket_m" in d:
                rows.append(_row("Distance from near wicket", f"{d['distance_from_near_wicket_m']} m",
                                 f"{popping:.2f} m +/- {c['near_position_tolerance_m']} m"))
        elif key == "far_crease":
            if "coverage" in d:
                rows.append(_row("Painted-line coverage", d["coverage"], f">= {c['min_coverage']}"))
            if "distance_from_far_wicket_m" in d:
                rows.append(_row("Distance in front of far bowling crease", f"{d['distance_from_far_wicket_m']} m",
                                 f"about {popping:.2f} m"))
        elif key == "middle_stump_alignment":
            if "axis_tilt_deg" in d:
                rows.append(_row("Middle-stump axis tilt", f"{d['axis_tilt_deg']} deg",
                                 f"<= {a['max_axis_tilt_deg']} deg"))
            for end in ("near", "far"):
                if f"{end}_offset_frac" in d:
                    rows.append(_row(f"{end.capitalize()} middle stump off centre", _pct(d[f"{end}_offset_frac"], 1),
                                     f"<= {_pct(a['max_centre_offset_frac'])}"))
        elif key == "camera_alignment":
            if "height_m" in d:
                rows.append(_row("Camera height", f"{d['height_m']} m",
                                 f"{m['camera_height_min_m']} - {m['camera_height_max_m']} m"))
            if "behind_near_wicket_m" in d:
                rows.append(_row("Camera distance behind near wicket", f"{d['behind_near_wicket_m']} m",
                                 f"{m['camera_distance_behind_min_m']} - {m['camera_distance_behind_max_m']} m"))
            if "lateral_offset_m" in d:
                rows.append(_row("Camera sideways offset", f"{abs(d['lateral_offset_m']):.2f} m",
                                 f"<= {a['max_camera_lateral_offset_m']} m"))
        elif key == "camera_stability":
            if "max_frame_to_frame_px" in d:
                rows.append(_row("Largest frame-to-frame movement", f"{d['max_frame_to_frame_px']} px",
                                 f"<= {d.get('limit_frame_to_frame_px')} px"))
            if "max_drift_px" in d:
                rows.append(_row("Largest drift from the first frame", f"{d['max_drift_px']} px",
                                 f"<= {d.get('limit_drift_px')} px"))
            if "max_rotation_deg" in d:
                rows.append(_row("Largest rotation", f"{d['max_rotation_deg']} deg", f"<= {s['max_rotation_deg']} deg"))
            if "unmeasured_fraction" in d:
                rows.append(_row("Movement not measurable", _pct(d["unmeasured_fraction"]), "<= 10%"))
        elif key == "video_quality":
            if "resolution" in d:
                rows.append(_row("Resolution", d["resolution"],
                                 f"long side >= {q['min_long_side_px']} px, short side >= {q['min_short_side_px']} px"))
            if "actual_fps" in d:
                rows.append(_row("Measured frame rate", f"{d['actual_fps']} FPS",
                                 f">= {float(cfg['video']['min_fps']) - float(q['fps_tolerance']):.1f} FPS"))
            if "irregular_frame_fraction" in d:
                rows.append(_row("Late or dropped frames", _pct(d["irregular_frame_fraction"], 1),
                                 f"<= {_pct(q['max_irregular_frame_fraction'], 1)}"))
            if "blur_metric" in d:
                rows.append(_row("Blur (0 sharp - 1 blurred)", d["blur_metric"], f"<= {q['max_blur_metric']}"))
            if "blurry_frame_fraction" in d:
                rows.append(_row("Blurred frames", _pct(d["blurry_frame_fraction"]),
                                 f"<= {_pct(q['max_blurry_frame_fraction'])}"))
            if "mean_brightness" in d:
                rows.append(_row("Mean brightness", d["mean_brightness"], f"{q['min_mean_luma']} - {q['max_mean_luma']}"))
            if "clipped_white_fraction" in d:
                rows.append(_row("Pure-white pixels", _pct(d["clipped_white_fraction"]),
                                 f"<= {_pct(q['max_clipped_high_fraction'])}"))
            if "clipped_black_fraction" in d:
                rows.append(_row("Pure-black pixels", _pct(d["clipped_black_fraction"]),
                                 f"<= {_pct(q['max_clipped_low_fraction'])}"))
        elif key == "metric_calibration":
            if "reprojection_rms_px" in d and d["reprojection_rms_px"] is not None:
                rows.append(_row("Reprojection error", f"{d['reprojection_rms_px']} px",
                                 f"<= {d.get('reprojection_limit_px')} px"))
            if "status" in d:
                rows.append(_row("Calibration status", d["status"], "valid"))
            if "drs_line_valid" in d:
                rows.append(_row("DRS line between the wickets", "valid" if d["drs_line_valid"] else "invalid", "valid"))
        elif key == "continuous_verification":
            if "longest_run_seconds" in d:
                rows.append(_row("Longest run with every condition met", f"{d['longest_run_seconds']} s",
                                 f">= {d.get('required_seconds', v['required_seconds'])} s"))
    except Exception:       # presentation must never break the report
        logger.exception("Could not describe check %s", key)
    return rows


# ----------------------------------------------------------------------------
# Session
# ----------------------------------------------------------------------------
class _Session:
    def __init__(self, session_id: str, now: float):
        self.session_id = session_id
        self.state = AWAITING_CLIP
        self.created_at = _now_iso()
        self.updated_at = self.created_at
        self.touched = now                         # liveness clock for expiry
        self.validation_id: Optional[str] = None
        self.report: Optional[Dict[str, Any]] = None   # copy of the finished report; never modified afterwards
        self.validation_status: Optional[str] = None   # "PASS" / "FAIL": stays what the validation said
        self.failed_checks: List[str] = []
        self.failure_reasons: List[str] = []
        self.progress: Dict[str, Any] = {"progress_pct": 0.0, "stage": "Waiting for the setup clip"}
        self.authorization: Optional[str] = None
        self.bypass: Optional[Dict[str, Any]] = None
        self.ws_attached = False
        self.error: Optional[Dict[str, Any]] = None
        self.events: List[Dict[str, Any]] = []


def evaluate_report(report: Dict[str, Any]) -> Tuple[bool, List[str], List[str]]:
    """(passed, failed check keys, failure reasons) of a finished report, by the existing decision rule.

    A report passes only if the engine's own rule finds nothing wrong, every check is present and PASS, and the
    report itself says PASS and ready. Anything else is a failure: this never turns a result into a pass."""
    checks = report.get("checks") or {}
    reasons = svc.decide(checks)                        # the existing rule: every mandatory check present and PASS
    failed = [key for key in svc.CHECK_LABELS if (checks.get(key) or {}).get("status") != "PASS"]
    passed = (not reasons and not failed and report.get("validation_status") == "PASS"
              and report.get("setup_ready") is True)
    return passed, failed, reasons or ([] if passed else ["The validation did not report PASS."])


def report_view(validation_id: str, report: Optional[Dict[str, Any]], cfg: Optional[Dict[str, Any]], *,
                progress: Optional[Dict[str, Any]] = None, status: Optional[str] = None,
                failure_reasons: Optional[List[str]] = None) -> Dict[str, Any]:
    """What a screen needs to show a validation: every check with PASS/FAIL, its measured values against the
    expected thresholds and its reason. `report` is None while the validation is still running."""
    progress = progress or {"progress_pct": 0.0, "stage": "Validating"}
    view: Dict[str, Any] = {"validation_id": validation_id, "report_url": f"/api/setup-validation/{validation_id}",
                            "progress_pct": progress["progress_pct"], "stage": progress["stage"],
                            "job_status": "PROCESSING", "status": None, "timestamp": None,
                            "total_checks": 0, "passed_checks": 0, "failed_checks": 0,
                            "failure_reasons": [], "checks": [], "preview_image": None, "error": None}
    if report is None:
        return view
    checks = []
    for key, label in svc.CHECK_LABELS.items():
        entry = (report.get("checks") or {}).get(key) or {}
        checks.append({
            "key": key, "label": entry.get("label") or label,
            "status": "PASS" if entry.get("status") == "PASS" else "FAIL",
            "reason": entry.get("reason") or "could not be verified",
            "measurements": describe_check(key, entry.get("details") or {}, cfg) if cfg else [],
        })
    passed = sum(1 for c in checks if c["status"] == "PASS")
    view.update(job_status="COMPLETED", status=status, timestamp=report.get("validation_timestamp"),
                progress_pct=100.0, stage=report.get("stage") or "Validation finished",
                total_checks=len(checks), passed_checks=passed, failed_checks=len(checks) - passed,
                failure_reasons=list(failure_reasons or []), checks=checks, error=report.get("error"),
                test_video=report.get("test_video") or {},
                preview_image=(report.get("diagnostics") or {}).get("preview_image"))
    return view


class LiveSessionManager:
    """Thread-safe owner of the (single) live session and of the rules for starting it."""

    def __init__(self, validation_manager: Callable[[], Any], storage_dir: str = LIVE_SESSIONS_DIR,
                 config_loader: Callable[[], Dict[str, Any]] = svc.load_config,
                 clock: Callable[[], float] = time.time,
                 idle_ttl_s: float = 900.0, validating_ttl_s: float = 1800.0, active_grace_s: float = 60.0):
        self._validation_manager = validation_manager
        self.storage_dir = storage_dir
        self._config_loader = config_loader
        self._clock = clock
        self._idle_ttl = idle_ttl_s
        self._validating_ttl = validating_ttl_s
        self._active_grace = active_grace_s
        self._lock = threading.RLock()
        self._sessions: Dict[str, _Session] = {}
        # Wired by app.py: reset the live service when a session starts, release a server-side camera when it ends.
        self.on_activate: Optional[Callable[[], None]] = None
        self.on_end: Optional[Callable[[], None]] = None

    # -- helpers ---------------------------------------------------------------
    def _config(self) -> Optional[Dict[str, Any]]:
        try:
            return self._config_loader()
        except Exception:
            logger.exception("Setup validation configuration could not be loaded")
            return None

    def _get(self, session_id: Optional[str]) -> _Session:
        self._expire_stale()
        if not session_id or not _ID_RE.match(session_id) or session_id not in self._sessions:
            raise UnknownSession("Unknown live session.")
        return self._sessions[session_id]

    def _touch(self, s: _Session) -> None:
        s.touched = self._clock()
        s.updated_at = _now_iso()

    def _event(self, s: _Session, name: str, **detail: Any) -> None:
        s.events.append({"at": _now_iso(), "event": name, **detail})

    def _finish(self, s: _Session, state: str, reason: Optional[str] = None,
                error: Optional[Dict[str, Any]] = None) -> None:
        """Moves a session to a terminal state (the caller holds the lock) and releases what it held."""
        was_active = s.state == ACTIVE
        s.state = state
        s.ws_attached = False
        if error:
            s.error = error
        self._touch(s)
        self._event(s, state.lower(), reason=reason, **({"error": error} if error else {}))
        self._persist(s)
        if was_active and self.on_end is not None:
            try:
                self.on_end()
            except Exception:
                logger.exception("Releasing the live camera failed")

    def _expire_stale(self) -> None:
        now = self._clock()
        for s in list(self._sessions.values()):
            idle = now - s.touched
            if s.state == ACTIVE and not s.ws_attached and idle > self._active_grace:
                self._finish(s, ENDED, "the live connection was lost")
            elif s.state == VALIDATING and idle > self._validating_ttl:
                self._finish(s, ERROR, "setup validation did not finish",
                             {"stage": "validation", "message": "Setup validation did not finish in time."})
            elif s.state in (AWAITING_CLIP, VALIDATION_FAILED, AUTHORIZED) and idle > self._idle_ttl:
                self._finish(s, CANCELLED, "the session expired")

    def _prune(self) -> None:
        finished = sorted((s for s in self._sessions.values() if s.state in TERMINAL), key=lambda s: s.touched)
        for s in finished[:-_KEPT_FINISHED_SESSIONS]:
            del self._sessions[s.session_id]

    # -- audit record ----------------------------------------------------------
    def _record(self, s: _Session) -> Dict[str, Any]:
        validation = None
        if s.validation_id:
            validation = {"validation_id": s.validation_id, "status": s.validation_status,
                          "timestamp": (s.report or {}).get("validation_timestamp"),
                          "failed_checks": s.failed_checks, "failure_reasons": s.failure_reasons,
                          "report": s.report}      # the original, unmodified report
        return {"session_id": s.session_id, "state": s.state, "authorization": s.authorization,
                "created_at": s.created_at, "updated_at": s.updated_at, "validation": validation,
                "bypass": s.bypass, "error": s.error, "events": s.events}

    def _persist(self, s: _Session, strict: bool = False) -> None:
        path = os.path.join(self.storage_dir, f"{s.session_id}.json")
        try:
            os.makedirs(self.storage_dir, exist_ok=True)
            tmp = path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(self._record(s), fh, indent=2, default=str)
            for attempt in range(5):
                try:
                    os.replace(tmp, path)
                    return
                except PermissionError:
                    if attempt == 4:
                        raise
                    time.sleep(0.02)
        except OSError:
            logger.exception("Live session record %s could not be written", s.session_id)
            if strict:
                raise

    # -- views -----------------------------------------------------------------
    def _clip_seconds(self) -> Dict[str, float]:
        cfg = self._config()
        if cfg is None:
            return {"record_seconds": _DEFAULT_CLIP_SECONDS, "required_seconds": 5.0}
        ver = cfg["verification"]
        required = float(ver["required_seconds"])
        # The validation needs `required` seconds of unbroken good conditions; the extra seconds let the
        # camera settle its exposure and focus first. Only max_analysed_seconds of the clip are analysed.
        return {"record_seconds": float(min(ver["max_analysed_seconds"], math.ceil(required) + 3.0)),
                "required_seconds": required}

    def _validation_view(self, s: _Session) -> Optional[Dict[str, Any]]:
        if s.validation_id is None:
            return None
        return report_view(s.validation_id, s.report, self._config() if s.report is not None else None,
                           progress=s.progress, status=s.validation_status, failure_reasons=s.failure_reasons)

    def _view(self, s: _Session) -> Dict[str, Any]:
        return {"session_id": s.session_id, "state": s.state, "authorization": s.authorization,
                "can_start_live": s.state == AUTHORIZED, "requires_decision": s.state == VALIDATION_FAILED,
                "created_at": s.created_at, "updated_at": s.updated_at,
                "setup_clip": self._clip_seconds(),
                "validation": self._validation_view(s), "bypass": copy.deepcopy(s.bypass),
                "error": copy.deepcopy(s.error)}

    # -- validation result -----------------------------------------------------
    def _resolve(self, s: _Session) -> None:
        """Turns a finished validation into AUTHORIZED (all checks passed) or VALIDATION_FAILED."""
        if s.state != VALIDATING or s.validation_id is None:
            return
        manager = self._validation_manager()
        report = manager.report(s.validation_id)
        if report is None or report.get("job_status") != "COMPLETED":
            try:
                manager.status()           # also closes a validation that a server restart interrupted
            except Exception:
                logger.exception("Setup validation status could not be read")
            report = manager.report(s.validation_id)
        if report is None:
            self._finish(s, ERROR, "the validation report is missing",
                         {"stage": "validation", "message": "The setup validation report could not be found."})
            return
        if report.get("job_status") != "COMPLETED":
            s.progress = {"progress_pct": float(report.get("progress_pct") or 0.0),
                          "stage": report.get("stage") or "Validating"}
            return

        passed, failed, reasons = evaluate_report(report)
        s.report = copy.deepcopy(report)
        s.failed_checks = failed
        s.failure_reasons = reasons
        s.validation_status = "PASS" if passed else "FAIL"
        s.progress = {"progress_pct": 100.0, "stage": report.get("stage") or "Validation finished"}
        if passed:
            s.state, s.authorization = AUTHORIZED, PASSED
        else:
            s.state = VALIDATION_FAILED
        self._touch(s)
        self._event(s, "validation_completed", validation_id=s.validation_id, status=s.validation_status,
                    failed_checks=failed)
        self._persist(s)

    # -- lifecycle -------------------------------------------------------------
    def create(self) -> Dict[str, Any]:
        with self._lock:
            self._expire_stale()
            for open_session in self._sessions.values():
                if open_session.state not in TERMINAL:
                    raise SessionBusy("A live camera session is already starting or running.",
                                      session_id=open_session.session_id, state=open_session.state)
            s = _Session(uuid.uuid4().hex, self._clock())
            self._sessions[s.session_id] = s
            self._event(s, "created")
            self._persist(s)
            self._prune()
            return self._view(s)

    def begin_upload(self, session_id: str) -> None:
        """AWAITING_CLIP -> VALIDATING. Setup validation runs once per session."""
        with self._lock:
            s = self._get(session_id)
            if s.state != AWAITING_CLIP:
                raise InvalidTransition(f"Setup validation was already started for this session ({s.state}).",
                                        state=s.state)
            s.state = VALIDATING
            s.progress = {"progress_pct": 0.0, "stage": "Uploading the setup clip"}
            self._touch(s)
            self._event(s, "clip_upload_started")

    def attach_validation(self, session_id: str, validation_id: str) -> None:
        with self._lock:
            s = self._get(session_id)
            s.validation_id = validation_id
            self._touch(s)
            self._event(s, "validation_started", validation_id=validation_id)
            self._persist(s)

    def abort_upload(self, session_id: str) -> None:
        """The clip could not be handed to the validation: the session may try again."""
        with self._lock:
            s = self._sessions.get(session_id)
            if s is not None and s.state == VALIDATING and s.validation_id is None:
                s.state = AWAITING_CLIP
                s.progress = {"progress_pct": 0.0, "stage": "Waiting for the setup clip"}
                self._touch(s)
                self._event(s, "clip_upload_failed")

    def get(self, session_id: str) -> Dict[str, Any]:
        with self._lock:
            s = self._get(session_id)
            self._resolve(s)
            if s.state not in TERMINAL:
                self._touch(s)
            return self._view(s)

    def bypass(self, session_id: str, validation_id: Optional[str], confirmed: bool) -> Dict[str, Any]:
        """VALIDATION_FAILED -> AUTHORIZED, only on an explicit confirmation of this very report."""
        with self._lock:
            s = self._get(session_id)
            self._resolve(s)
            if confirmed is not True:
                raise SessionError("The bypass must be explicitly confirmed.")
            if s.state != VALIDATION_FAILED:
                raise InvalidTransition(f"There are no failed setup checks to bypass (session is {s.state}).",
                                        state=s.state)
            if validation_id != s.validation_id:
                raise InvalidTransition("The confirmation refers to a different validation report.")
            before = (s.state, s.authorization, s.bypass, len(s.events))
            s.bypass = {"confirmed_at": _now_iso(), "validation_id": s.validation_id,
                        "failed_checks": list(s.failed_checks), "failure_reasons": list(s.failure_reasons)}
            s.authorization, s.state = BYPASSED, AUTHORIZED
            self._touch(s)
            self._event(s, "bypass_confirmed", validation_id=s.validation_id, failed_checks=list(s.failed_checks))
            try:
                self._persist(s, strict=True)         # a bypass that cannot be recorded does not happen
            except OSError:
                s.state, s.authorization, s.bypass = before[:3]
                del s.events[before[3]:]
                raise SessionError("The bypass could not be recorded, so it was not applied.") from None
            return self._view(s)

    def activate(self, session_id: str) -> Dict[str, Any]:
        """AUTHORIZED -> ACTIVE. Happens once per session."""
        with self._lock:
            s = self._get(session_id)
            self._resolve(s)
            if s.state != AUTHORIZED:
                raise InvalidTransition(self._why_not_active(s), state=s.state)
            # belt and braces: re-check what authorised the session
            if not ((s.authorization == PASSED and s.validation_status == "PASS")
                    or (s.authorization == BYPASSED and s.bypass and s.validation_status == "FAIL")):
                raise NotAuthorized("The session has no valid authorisation.")
            s.state = ACTIVE
            self._touch(s)
            self._event(s, "activated", authorization=s.authorization)
            self._persist(s)
            if self.on_activate is not None:
                try:
                    self.on_activate()
                except Exception:
                    logger.exception("Resetting the live service failed")
            return self._view(s)

    def end(self, session_id: str, reason: Optional[str] = None,
            error: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        """Cancel / stop / report a failure. Idempotent: ending a finished session changes nothing."""
        with self._lock:
            s = self._get(session_id)
            if s.state not in TERMINAL:
                if error:
                    self._finish(s, ERROR, reason, error)
                else:
                    self._finish(s, ENDED if s.state == ACTIVE else CANCELLED, reason)
            return self._view(s)

    # -- gate for the live endpoints -------------------------------------------
    def _why_not_active(self, s: _Session) -> str:
        return {
            AWAITING_CLIP: "Camera setup validation has not been run for this live session.",
            VALIDATING: "Camera setup validation has not finished.",
            VALIDATION_FAILED: "Camera setup validation failed. Bypassing the failed checks must be confirmed first.",
            AUTHORIZED: "The live session has not been started yet.",
            ACTIVE: "The live session is already active.",
        }.get(s.state, "The live session has ended.")

    def require_active(self, session_id: Optional[str]) -> None:
        """Raises NotAuthorized unless the session is ACTIVE: the rule behind every live endpoint."""
        with self._lock:
            try:
                s = self._get(session_id)
            except UnknownSession:
                raise NotAuthorized("Live needs a session that passed camera setup validation: start it from "
                                    "the Live Camera screen.") from None
            if s.state != ACTIVE:
                raise NotAuthorized(self._why_not_active(s))
            self._touch(s)

    def attach_websocket(self, session_id: Optional[str]) -> None:
        with self._lock:
            self.require_active(session_id)
            s = self._sessions[session_id]
            if s.ws_attached:
                raise SessionBusy("This live session already has a connection.")
            s.ws_attached = True
            self._event(s, "websocket_attached")

    def detach_websocket(self, session_id: Optional[str]) -> None:
        with self._lock:
            s = self._sessions.get(session_id or "")
            if s is not None and s.ws_attached:
                s.ws_attached = False
                self._touch(s)
                self._event(s, "websocket_detached")

    def is_active(self, session_id: Optional[str]) -> bool:
        """True (and counts as activity) while the session is ACTIVE."""
        with self._lock:
            try:
                self.require_active(session_id)
            except SessionError:
                return False
            return True
