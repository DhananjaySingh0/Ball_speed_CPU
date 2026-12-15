"""
Live Camera session tests: camera setup validation before going live, with a confirmed bypass.

Covers the required scenarios on the backend:
  1 all checks pass            -> authorised without any question, live can start
  2 one check fails            -> a decision is required, live cannot start
  3 several checks fail        -> every failure is in the report
  4 Cancel                     -> live never starts
  5 Bypass confirmed           -> live starts; the validation result stays FAIL and on record
  6 Bypass not confirmed       -> live does not start
  7 validation cannot run      -> live never starts by itself
  8 camera fails after a pass  -> the failure is recorded and the session is released
  9 repeated start requests    -> never two sessions, never two activations, never two connections

The validation engine itself is the real one (synthetic setup videos from tests/setup_validation_synth.py, a
stand-in stump model). Where a test is about the session rules rather than the engine, a stand-in manager replays
reports that the real engine produced. Nothing is written inside the project.
"""

import base64
import copy
import io
import json
import os
import shutil
import sys
import tempfile
import threading
import time
import unittest
import uuid
from unittest import mock

import cv2
import numpy as np

ROOT_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
for _p in (ROOT_DIR, os.path.join(ROOT_DIR, "tests")):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from fastapi.testclient import TestClient  # noqa: E402
from starlette.websockets import WebSocketDisconnect  # noqa: E402

import backend.app as app_module  # noqa: E402
import backend.live_session as ls  # noqa: E402
import backend.live_session_api as session_api  # noqa: E402
import backend.setup_validation_api as validation_api  # noqa: E402
import backend.setup_validation_service as svc  # noqa: E402
import setup_validation_synth as synth  # noqa: E402

CHECKS = list(svc.CHECK_LABELS)
ORIGINAL_SESSIONS = session_api.sessions      # the instance app.py wired, before any test patches it
TMP = None
_VIDEOS = {}
_REPORTS = {}      # reports produced by the real engine, by scenario name


def setUpModule():
    global TMP
    TMP = tempfile.mkdtemp(prefix="live_session_test_")


def tearDownModule():
    shutil.rmtree(TMP, ignore_errors=True)


# ----------------------------------------------------------------------------
# Setup clips and the real engine's reports
# ----------------------------------------------------------------------------
# scenario -> setup clip. good: every check passes; one_fail: only the 5 s requirement fails;
# no_bails: both wickets fail; broken: not a video at all.
SCENARIO_CLIP = {"good": "good", "one_fail": "short", "no_bails": "no_bails", "broken": "broken"}


def video(name):
    """The synthetic setup clip of a clip name (created once)."""
    if name not in _VIDEOS:
        path = os.path.join(TMP, name + ".mp4")
        if name == "broken":
            with open(path, "wb") as fh:
                fh.write(os.urandom(20_000))
        else:
            options = {"good": {}, "short": {"seconds": 3.0}}.get(name, {})
            render = {"bails": {synth.NEAR_Z: (), synth.FAR_Z: ()}} if name == "no_bails" else None
            synth.write_video(path, synth.render(synth.camera(), **(render or {})), **options)
        _VIDEOS[name] = path
    return _VIDEOS[name]


def real_manager(storage):
    camera = synth.camera()
    return svc.SetupValidationManager(
        storage_dir=storage, model_loader=lambda: {"stumps": synth.stump_model(camera), "pitch": None})


def wait_for_report(manager, validation_id):
    for _ in range(900):
        report = manager.report(validation_id)
        if report and report["job_status"] == "COMPLETED" and not manager._run_lock.locked():
            return report
        time.sleep(0.2)
    raise AssertionError("validation did not finish")


def engine_report(name):
    """The report the real engine and manager produce for a scenario (computed once): see SCENARIO_CLIP."""
    if name not in _REPORTS:
        manager = real_manager(tempfile.mkdtemp(dir=TMP))
        with open(video(SCENARIO_CLIP[name]), "rb") as fh:
            validation_id = manager.start(name + ".mp4", fh, 1 << 30)
        _REPORTS[name] = wait_for_report(manager, validation_id)
    return copy.deepcopy(_REPORTS[name])


class ReplayValidation:
    """Stands in for SetupValidationManager: answers at once with a report the real engine produced."""

    def __init__(self, scenario="good"):
        self.scenario = scenario
        self.processing = False
        self.reports = {}
        self.fail_start = None

    def start(self, filename, stream, max_bytes):
        if self.fail_start:
            raise self.fail_start
        if len(stream.read()) > max_bytes:          # the real manager refuses an oversized upload the same way
            raise OverflowError("The setup video is larger than the upload limit.")
        validation_id = uuid.uuid4().hex
        self.reports[validation_id] = {**engine_report(self.scenario), "validation_id": validation_id}
        return validation_id

    def report(self, validation_id):
        report = copy.deepcopy(self.reports.get(validation_id))
        if report and self.processing:
            return {"validation_id": validation_id, "job_status": "PROCESSING", "progress_pct": 40.0,
                    "stage": "Detecting both wickets"}
        return report

    def status(self):
        return {"setup_status": "VALIDATING" if self.processing else "NOT_READY"}


class Base(unittest.TestCase):
    """A fresh session manager and audit folder per test, wired like backend/app.py wires the real one."""

    def setUp(self):
        self.audit = tempfile.mkdtemp(dir=TMP)
        self.validation = ReplayValidation()
        self.activated = mock.Mock()
        self.released = mock.Mock()
        # the existing validation API (which the session upload calls) talks to the stand-in, never to the real engine
        patcher = mock.patch.object(validation_api, "manager", self.validation)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.sessions = self.new_sessions(lambda: validation_api.manager)
        self.client = TestClient(app_module.app)

    def new_sessions(self, validation_manager, **kwargs):
        sessions = ls.LiveSessionManager(validation_manager=validation_manager, storage_dir=self.audit, **kwargs)
        sessions.on_activate, sessions.on_end = self.activated, self.released
        for target, attr in ((session_api, "sessions"), (app_module, "live_sessions")):
            patcher = mock.patch.object(target, attr, sessions)
            patcher.start()
            self.addCleanup(patcher.stop)
        return sessions

    # -- helpers ---------------------------------------------------------------
    def create(self):
        response = self.client.post("/api/live/session")
        self.assertEqual(response.status_code, 201, response.text)
        return response.json()["session_id"]

    def upload(self, sid, name="live_setup_clip.webm"):
        return self.client.post(f"/api/live/session/{sid}/validation",
                                files={"file": (name, io.BytesIO(b"clip"), "video/webm")})

    def view(self, sid):
        response = self.client.get(f"/api/live/session/{sid}")
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def session_after_validation(self, scenario):
        self.validation.scenario = scenario
        sid = self.create()
        self.assertEqual(self.upload(sid).status_code, 202)
        return sid, self.view(sid)

    def post(self, sid, action, **body):
        return self.client.post(f"/api/live/session/{sid}/{action}", json=body or None)

    def bypass(self, sid, view, confirm=True):
        return self.post(sid, "bypass", confirm=confirm, validation_id=view["validation"]["validation_id"])

    def ws_refusal(self, sid):
        """The close code with which /ws/live turns this session away."""
        with self.client.websocket_connect(f"/ws/live?session_id={sid}") as ws:
            with self.assertRaises(WebSocketDisconnect) as caught:
                ws.receive_json()
        return caught.exception.code

    def assert_live_refused(self, sid):
        """No live entry point accepts the session."""
        self.assertEqual(self.ws_refusal(sid), app_module.WS_NOT_AUTHORIZED)
        with mock.patch.object(app_module.live_service, "start_camera", return_value=True) as start:
            self.assertEqual(self.client.post(f"/api/camera/connect?session_id={sid}", json={}).status_code, 403)
            start.assert_not_called()
        self.assertEqual(
            self.client.post(f"/api/live/process_frame?session_id={sid}", json={"image_base64": "x"}).status_code, 403)
        self.assertEqual(self.post(sid, "activate").status_code, 409)
        self.activated.assert_not_called()

    def assert_live_allowed(self, sid):
        with self.client.websocket_connect(f"/ws/live?session_id={sid}") as ws:
            self.assertEqual(ws.receive_json(), {"type": "connected", "session_id": sid})


# ----------------------------------------------------------------------------
# Scenarios 1, 2, 3 and 5 with the real validation engine
# ----------------------------------------------------------------------------
class RealEngineFlow(unittest.TestCase):
    def setUp(self):
        self.storage = tempfile.mkdtemp(dir=TMP)
        self.audit = tempfile.mkdtemp(dir=TMP)
        self.manager = real_manager(self.storage)
        patcher = mock.patch.object(validation_api, "manager", self.manager)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.sessions = ls.LiveSessionManager(validation_manager=lambda: validation_api.manager,
                                              storage_dir=self.audit)
        for target, attr in ((session_api, "sessions"), (app_module, "live_sessions")):
            p = mock.patch.object(target, attr, self.sessions)
            p.start()
            self.addCleanup(p.stop)
        self.client = TestClient(app_module.app)

    def run_session(self, name):
        sid = self.client.post("/api/live/session").json()["session_id"]
        with open(video(name), "rb") as fh:
            response = self.client.post(f"/api/live/session/{sid}/validation",
                                        files={"file": ("live_setup_clip.mp4", fh, "video/mp4")})
        self.assertEqual(response.status_code, 202, response.text)
        for _ in range(900):
            view = self.client.get(f"/api/live/session/{sid}").json()
            if view["state"] not in ("AWAITING_CLIP", "VALIDATING") and not self.manager._run_lock.locked():
                return sid, view
            time.sleep(0.2)
        self.fail("session did not leave VALIDATING")

    def test_1_all_checks_pass_authorises_live_without_a_question(self):
        sid, view = self.run_session("good")
        self.assertEqual((view["state"], view["authorization"]), ("AUTHORIZED", "VALIDATION_PASSED"))
        self.assertTrue(view["can_start_live"])
        self.assertFalse(view["requires_decision"])
        v = view["validation"]
        self.assertEqual((v["status"], v["passed_checks"], v["failed_checks"], v["total_checks"]), ("PASS", 10, 0, 10))
        self.assertEqual([c["key"] for c in v["checks"]], CHECKS)
        self.assertTrue(all(c["status"] == "PASS" for c in v["checks"]))
        self.assertTrue(v["timestamp"])
        self.assertIsNone(view["bypass"])
        # nothing to bypass
        self.assertEqual(self.client.post(f"/api/live/session/{sid}/bypass",
                                          json={"confirm": True, "validation_id": v["validation_id"]}).status_code, 409)
        self.assertEqual(self.client.post(f"/api/live/session/{sid}/activate").json()["state"], "ACTIVE")

    def test_2_one_failed_check_requires_a_decision(self):
        sid, view = self.run_session("short")
        self.assertEqual(view["state"], "VALIDATION_FAILED")
        self.assertTrue(view["requires_decision"])
        self.assertFalse(view["can_start_live"])
        v = view["validation"]
        self.assertEqual((v["status"], v["passed_checks"], v["failed_checks"]), ("FAIL", 9, 1))
        failed = [c for c in v["checks"] if c["status"] == "FAIL"]
        self.assertEqual([c["key"] for c in failed], ["continuous_verification"])
        self.assertIn("only 3.0 s long", failed[0]["reason"])
        self.assertEqual(self.client.post(f"/api/live/session/{sid}/activate").status_code, 409)

    def test_3_several_failed_checks_are_all_reported(self):
        sid, view = self.run_session("no_bails")
        v = view["validation"]
        failed = {c["key"]: c for c in v["checks"] if c["status"] == "FAIL"}
        self.assertEqual(set(failed), {"near_wicket", "far_wicket"})
        for check in failed.values():
            self.assertIn("only 0 of 2 bails", check["reason"])
            self.assertTrue(check["measurements"])
        self.assertEqual(v["failed_checks"], 2)
        self.assertEqual(len(v["failure_reasons"]), 2)
        self.assertEqual([c["key"] for c in v["checks"]], CHECKS, "passed checks are listed too")
        self.assertEqual(sum(c["status"] == "PASS" for c in v["checks"]), 8)

    def test_5_bypass_starts_live_but_the_validation_result_does_not_change(self):
        config_before = svc.load_config()
        sid, view = self.run_session("short")
        vid = view["validation"]["validation_id"]
        original = self.client.get(f"/api/setup-validation/{vid}").json()
        self.assertEqual(self.client.get("/api/setup-validation/status").json()["setup_status"], "NOT_READY")

        response = self.client.post(f"/api/live/session/{sid}/bypass", json={"confirm": True, "validation_id": vid})
        self.assertEqual(response.status_code, 200, response.text)
        bypassed = response.json()
        self.assertEqual((bypassed["state"], bypassed["authorization"]), ("AUTHORIZED", "BYPASSED"))
        self.assertEqual(bypassed["bypass"]["failed_checks"], ["continuous_verification"])
        # the validation result is untouched: still FAIL, same checks, same reasons
        self.assertEqual(bypassed["validation"]["status"], "FAIL")
        self.assertEqual(bypassed["validation"]["failed_checks"], 1)
        self.assertEqual(self.client.get(f"/api/setup-validation/{vid}").json(), original)
        self.assertEqual(self.client.get("/api/setup-validation/status").json()["setup_status"], "NOT_READY")
        self.assertEqual(svc.load_config(), config_before, "bypassing must not change any threshold")

        self.assertEqual(self.client.post(f"/api/live/session/{sid}/activate").json()["state"], "ACTIVE")
        # the audit record keeps the original report, who decided and when
        with open(os.path.join(self.audit, f"{sid}.json"), encoding="utf-8") as fh:
            audit = json.load(fh)
        self.assertEqual(audit["authorization"], "BYPASSED")
        self.assertEqual(audit["validation"]["report"], original)
        self.assertEqual(audit["validation"]["status"], "FAIL")
        self.assertTrue(audit["bypass"]["confirmed_at"])
        self.assertEqual([e["event"] for e in audit["events"]],
                         ["created", "clip_upload_started", "validation_started", "validation_completed",
                          "bypass_confirmed", "activated"])


# ----------------------------------------------------------------------------
# The session rules
# ----------------------------------------------------------------------------
class PassedSetup(Base):
    def test_1_passed_validation_goes_live_and_the_services_are_wired(self):
        sid, view = self.session_after_validation("good")
        self.assertEqual((view["state"], view["authorization"]), ("AUTHORIZED", "VALIDATION_PASSED"))
        self.assertEqual(self.post(sid, "activate").json()["state"], "ACTIVE")
        self.activated.assert_called_once_with()
        self.assert_live_allowed(sid)

    def test_app_wires_the_live_service_to_the_session_lifecycle(self):
        service = app_module.live_service
        self.assertEqual(ORIGINAL_SESSIONS.on_activate, service.reset_session_state)
        self.assertEqual(ORIGINAL_SESSIONS.on_end, app_module._release_live_camera)
        service.is_calibrated, service.camera_drift_px = True, 9.0
        service.release_speed_kmh = 120.0
        service.reset_session_state()
        self.assertFalse(service.is_calibrated)
        self.assertEqual((service.camera_drift_px, service.release_speed_kmh, service.measurement_status),
                         (0.0, None, "NOT_MEASURED"))

    def test_session_view_describes_measured_against_expected(self):
        sid, view = self.session_after_validation("good")
        rows = {c["key"]: {r["name"]: r for r in c["measurements"]} for c in view["validation"]["checks"]}
        cfg = svc.load_config()
        fps = rows["video_quality"]["Measured frame rate"]
        self.assertAlmostEqual(float(fps["measured"].split()[0]), 60.0, delta=0.5)
        self.assertEqual(fps["expected"], f">= {cfg['video']['min_fps'] - cfg['quality']['fps_tolerance']:.1f} FPS")
        self.assertEqual(rows["near_wicket"]["Stumps verified"]["measured"], "3 of 3")
        self.assertEqual(rows["metric_calibration"]["Calibration status"]["expected"], "valid")
        self.assertIn("Reprojection error", rows["metric_calibration"])


class FailedSetup(Base):
    def test_2_one_failed_check_blocks_live_until_decided(self):
        sid, view = self.session_after_validation("one_fail")
        self.assertEqual(view["state"], "VALIDATION_FAILED")
        self.assertTrue(view["requires_decision"])
        self.assertEqual(view["validation"]["failed_checks"], 1)
        self.assert_live_refused(sid)

    def test_3_every_failed_check_has_a_reason(self):
        sid, view = self.session_after_validation("no_bails")
        failed = [c for c in view["validation"]["checks"] if c["status"] == "FAIL"]
        self.assertGreaterEqual(len(failed), 2)
        self.assertTrue(all(c["reason"] for c in failed))
        self.assert_live_refused(sid)

    def test_4_cancel_never_starts_live(self):
        sid, view = self.session_after_validation("one_fail")
        self.assertEqual(self.post(sid, "end", reason="user_cancelled").json()["state"], "CANCELLED")
        self.assert_live_refused(sid)
        self.assertEqual(self.bypass(sid, view).status_code, 409, "a cancelled session cannot be bypassed")
        self.released.assert_not_called()
        self.create()                                   # the user can start again

    def test_5_confirmed_bypass_allows_live(self):
        sid, view = self.session_after_validation("one_fail")
        self.assert_live_refused(sid)
        response = self.bypass(sid, view)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["authorization"], "BYPASSED")
        self.assertEqual(self.post(sid, "activate").json()["state"], "ACTIVE")
        self.assert_live_allowed(sid)

    def test_6_bypass_without_confirmation_does_nothing(self):
        sid, view = self.session_after_validation("one_fail")
        for body in ({"confirm": False, "validation_id": view["validation"]["validation_id"]},
                     {"validation_id": view["validation"]["validation_id"]}):
            self.assertEqual(self.client.post(f"/api/live/session/{sid}/bypass", json=body).status_code, 400)
        self.assertEqual(self.view(sid)["state"], "VALIDATION_FAILED")
        self.assert_live_refused(sid)

    def test_bypass_must_name_the_report_that_was_shown(self):
        sid, view = self.session_after_validation("one_fail")
        wrong = self.post(sid, "bypass", confirm=True, validation_id="f" * 32)
        self.assertEqual(wrong.status_code, 409)
        self.assertEqual(self.post(sid, "bypass", confirm=True).status_code, 409)
        self.assertEqual(self.view(sid)["state"], "VALIDATION_FAILED")

    def test_bypass_is_recorded_before_it_counts(self):
        sid, view = self.session_after_validation("one_fail")
        real_persist = self.sessions._persist

        def failing(session, strict=False):
            if strict:
                raise OSError("disk full")
            return real_persist(session, strict)

        with mock.patch.object(self.sessions, "_persist", failing):
            response = self.bypass(sid, view)
        self.assertEqual(response.status_code, 400)
        self.assertIn("not applied", response.json()["detail"])
        after = self.view(sid)
        self.assertEqual((after["state"], after["authorization"], after["bypass"]), ("VALIDATION_FAILED", None, None))
        self.assert_live_refused(sid)

    def test_a_bypass_can_be_used_once(self):
        sid, view = self.session_after_validation("one_fail")
        self.assertEqual(self.bypass(sid, view).status_code, 200)
        self.assertEqual(self.bypass(sid, view).status_code, 409)
        self.assertEqual(self.post(sid, "activate").status_code, 200)
        self.assertEqual(self.bypass(sid, view).status_code, 409)

    def test_a_validation_that_could_not_analyse_the_clip_is_a_failure_not_a_pass(self):
        sid, view = self.session_after_validation("broken")
        self.assertEqual(view["state"], "VALIDATION_FAILED")
        self.assertEqual(view["validation"]["failed_checks"], len(CHECKS))
        self.assertTrue(view["validation"]["error"])
        self.assert_live_refused(sid)

    def test_an_inconsistent_report_never_authorises(self):
        report = engine_report("good")
        for tamper in ({"validation_status": "FAIL"}, {"setup_ready": False}, {"setup_ready": None}):
            with self.subTest(tamper=tamper):
                self.validation.reports.clear()
                sid = self.create()
                self.upload(sid)
                (vid,) = self.validation.reports
                self.validation.reports[vid] = {**report, **tamper, "validation_id": vid}
                self.assertEqual(self.view(sid)["state"], "VALIDATION_FAILED")
                self.post(sid, "end")
        # a report that lacks a check
        self.validation.reports.clear()
        sid = self.create()
        self.upload(sid)
        (vid,) = self.validation.reports
        checks = {k: v for k, v in report["checks"].items() if k != "camera_stability"}
        self.validation.reports[vid] = {**report, "checks": checks, "validation_id": vid}
        view = self.view(sid)
        self.assertEqual(view["state"], "VALIDATION_FAILED")
        self.assertEqual([c["key"] for c in view["validation"]["checks"] if c["status"] == "FAIL"],
                         ["camera_stability"])


class ValidationCannotRun(Base):
    """Scenario 7."""

    def test_upload_rejected_by_the_existing_validation_api(self):
        sid = self.create()
        bad = self.client.post(f"/api/live/session/{sid}/validation",
                               files={"file": ("clip.txt", io.BytesIO(b"x"), "text/plain")})
        self.assertEqual(bad.status_code, 400)
        self.assertEqual(self.client.post(f"/api/live/session/{sid}/validation").status_code, 422)
        with mock.patch.dict(os.environ, {"MAX_UPLOAD_SIZE_MB": "0"}):
            self.assertEqual(self.upload(sid).status_code, 413)
        self.validation.fail_start = svc.ValidationBusy("A setup validation is already running.")
        self.assertEqual(self.upload(sid).status_code, 409)
        # none of this authorised anything, and the session can still try again
        self.assertEqual(self.view(sid)["state"], "AWAITING_CLIP")
        self.assert_live_refused(sid)
        self.validation.fail_start = None
        self.assertEqual(self.upload(sid).status_code, 202)

    def test_server_error_while_starting_the_validation(self):
        sid = self.create()
        self.validation.fail_start = RuntimeError("disk gone")
        with self.assertRaises(RuntimeError):
            self.upload(sid)
        self.assertEqual(self.view(sid)["state"], "AWAITING_CLIP")
        self.assert_live_refused(sid)

    def test_validation_that_never_finishes_does_not_authorise_and_expires(self):
        now = [1000.0]
        self.new_sessions(lambda: self.validation, clock=lambda: now[0], validating_ttl_s=60)
        self.validation.processing = True
        sid = self.create()
        self.assertEqual(self.upload(sid).status_code, 202)
        view = self.view(sid)
        self.assertEqual((view["state"], view["validation"]["stage"], view["validation"]["progress_pct"]),
                         ("VALIDATING", "Detecting both wickets", 40.0))
        self.assert_live_refused(sid)
        now[0] += 61
        view = self.view(sid)
        self.assertEqual(view["state"], "ERROR")
        self.assertEqual(view["error"]["stage"], "validation")
        self.assert_live_refused(sid)

    def test_missing_report_is_an_error_not_a_pass(self):
        sid = self.create()
        self.upload(sid)
        self.validation.reports.clear()
        view = self.view(sid)
        self.assertEqual(view["state"], "ERROR")
        self.assertIn("report", view["error"]["message"])
        self.assert_live_refused(sid)

    def test_unknown_and_malformed_session_ids(self):
        for bad in ("0" * 32, "..%2Fstatus", "not-an-id"):
            self.assertEqual(self.client.get(f"/api/live/session/{bad}").status_code, 404)
            self.assertEqual(self.post(bad, "activate").status_code, 404)
            self.assertEqual(self.post(bad, "end").status_code, 404)

    def test_live_endpoints_need_a_session(self):
        with self.client.websocket_connect("/ws/live") as ws:
            with self.assertRaises(WebSocketDisconnect) as caught:
                ws.receive_json()
        self.assertEqual(caught.exception.code, app_module.WS_NOT_AUTHORIZED)
        self.assertEqual(self.client.post("/api/camera/connect", json={}).status_code, 403)
        self.assertEqual(self.client.post("/api/live/process_frame", json={"image_base64": "x"}).status_code, 403)
        self.assertEqual(self.client.post("/api/camera/connect?session_id=" + "a" * 32, json={}).status_code, 403)


class CameraFailsAfterValidation(Base):
    """Scenario 8: the browser could not open the camera after a successful validation."""

    def test_failure_is_recorded_and_the_session_is_released(self):
        sid, view = self.session_after_validation("good")
        self.assertEqual(view["state"], "AUTHORIZED")
        ended = self.post(sid, "end", reason="camera_failed", stage="camera",
                          message="Setup validation was completed, but the live camera could not be started.")
        self.assertEqual(ended.json()["state"], "ERROR")
        self.assertEqual(ended.json()["error"]["stage"], "camera")
        self.assert_live_refused(sid)
        self.released.assert_not_called()                # no live camera was running
        with open(os.path.join(self.audit, f"{sid}.json"), encoding="utf-8") as fh:
            audit = json.load(fh)
        self.assertEqual(audit["state"], "ERROR")
        self.assertEqual(audit["validation"]["status"], "PASS")
        self.create()                                    # and the user can try again

    def test_websocket_failure_after_activation_ends_the_session_and_releases_the_camera(self):
        sid, _ = self.session_after_validation("good")
        self.post(sid, "activate")
        ended = self.post(sid, "end", reason="websocket_failed", stage="websocket", message="no connection")
        self.assertEqual(ended.json()["state"], "ERROR")
        self.released.assert_called_once_with()
        self.assertEqual(self.ws_refusal(sid), app_module.WS_NOT_AUTHORIZED)


class RepeatedStarts(Base):
    """Scenario 9."""

    def test_second_start_while_a_session_is_open_is_refused(self):
        sid = self.create()
        again = self.client.post("/api/live/session")
        self.assertEqual(again.status_code, 409)
        self.assertEqual((again.json()["session_id"], again.json()["state"]), (sid, "AWAITING_CLIP"))
        self.upload(sid)
        self.assertEqual(self.client.post("/api/live/session").status_code, 409)     # authorised
        self.post(sid, "activate")
        self.assertEqual(self.client.post("/api/live/session").status_code, 409)     # active

    def test_validation_runs_once_per_session(self):
        sid = self.create()
        self.assertEqual(self.upload(sid).status_code, 202)
        self.assertEqual(self.upload(sid).status_code, 409)
        self.assertEqual(len(self.validation.reports), 1)

    def test_activation_happens_once(self):
        sid, _ = self.session_after_validation("good")
        self.assertEqual(self.post(sid, "activate").status_code, 200)
        self.assertEqual(self.post(sid, "activate").status_code, 409)
        self.activated.assert_called_once_with()

    def test_one_connection_per_session(self):
        sid, _ = self.session_after_validation("good")
        self.post(sid, "activate")
        with self.client.websocket_connect(f"/ws/live?session_id={sid}") as first:
            self.assertEqual(first.receive_json()["type"], "connected")
            with self.client.websocket_connect(f"/ws/live?session_id={sid}") as second:
                with self.assertRaises(WebSocketDisconnect) as caught:
                    second.receive_json()
            self.assertEqual(caught.exception.code, app_module.WS_ALREADY_CONNECTED)
        # once the first one is gone the session can connect again (a reconnect)
        for _ in range(50):
            try:
                self.assert_live_allowed(sid)
                break
            except WebSocketDisconnect:
                time.sleep(0.05)

    def test_simultaneous_requests_create_one_session_and_one_activation(self):
        manager = ls.LiveSessionManager(validation_manager=lambda: self.validation, storage_dir=self.audit)
        results, barrier = [], threading.Barrier(16)

        def start():
            barrier.wait()
            try:
                results.append(manager.create()["session_id"])
            except ls.SessionBusy:
                results.append(None)

        threads = [threading.Thread(target=start) for _ in range(16)]
        [t.start() for t in threads]
        [t.join() for t in threads]
        self.assertEqual(len([r for r in results if r]), 1)

        # force the one session to AUTHORIZED, then race activations
        sid = next(r for r in results if r)
        session = manager._sessions[sid]
        session.state, session.authorization, session.validation_status = ls.AUTHORIZED, ls.PASSED, "PASS"
        manager.on_activate = mock.Mock()
        outcomes, barrier = [], threading.Barrier(16)

        def activate():
            barrier.wait()
            try:
                manager.activate(sid)
                outcomes.append("ok")
            except ls.SessionError:
                outcomes.append("refused")

        threads = [threading.Thread(target=activate) for _ in range(16)]
        [t.start() for t in threads]
        [t.join() for t in threads]
        self.assertEqual(outcomes.count("ok"), 1)
        manager.on_activate.assert_called_once_with()


class LiveEndpoints(Base):
    def active_session(self):
        sid, _ = self.session_after_validation("good")
        self.post(sid, "activate")
        return sid

    def test_frames_are_processed_for_an_active_session_only(self):
        telemetry = {"timestamp": 1.0, "marker": "processed"}
        sid = self.active_session()
        ok, buffer = cv2.imencode(".jpg", np.zeros((48, 64, 3), np.uint8))
        with mock.patch.object(app_module.live_service, "process_live_frame", return_value=telemetry) as process:
            with self.client.websocket_connect(f"/ws/live?session_id={sid}") as ws:
                self.assertEqual(ws.receive_json()["type"], "connected")
                ws.send_bytes(buffer.tobytes())
                self.assertEqual(ws.receive_json(), {"type": "telemetry", "data": telemetry})
            process.assert_called_once()
            response = self.client.post(f"/api/live/process_frame?session_id={sid}",
                                        json={"image_base64": "data:image/jpeg;base64,"
                                                              + base64.b64encode(buffer.tobytes()).decode()})
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(process.call_count, 2)

    def test_connect_camera_needs_an_active_session(self):
        sid, _ = self.session_after_validation("good")
        with mock.patch.object(app_module.live_service, "start_camera", return_value=True) as start:
            self.assertEqual(self.client.post(f"/api/camera/connect?session_id={sid}", json={}).status_code, 403)
            self.post(sid, "activate")
            response = self.client.post(f"/api/camera/connect?session_id={sid}", json={"device_index": 0})
            self.assertEqual(response.status_code, 200, response.text)
            start.assert_called_once()

    def test_ending_the_session_closes_the_connection_and_releases_the_camera(self):
        sid = self.active_session()
        ok, buffer = cv2.imencode(".jpg", np.zeros((48, 64, 3), np.uint8))
        with mock.patch.object(app_module.live_service, "process_live_frame", return_value={}) as process:
            with self.client.websocket_connect(f"/ws/live?session_id={sid}") as ws:
                ws.receive_json()
                self.assertEqual(self.post(sid, "end", reason="user_stopped").json()["state"], "ENDED")
                ws.send_bytes(buffer.tobytes())
                with self.assertRaises(WebSocketDisconnect) as caught:
                    ws.receive_json()
            self.assertEqual(caught.exception.code, app_module.WS_SESSION_ENDED)
            process.assert_not_called()
        self.released.assert_called_once_with()

    def test_ending_is_idempotent(self):
        sid = self.active_session()
        for _ in range(3):
            self.assertEqual(self.post(sid, "end", reason="user_stopped").json()["state"], "ENDED")
        self.released.assert_called_once_with()

    def test_disconnect_endpoint_is_never_gated(self):
        with mock.patch.object(app_module.live_service, "stop_camera") as stop:
            self.assertEqual(self.client.post("/api/camera/disconnect").status_code, 200)
            stop.assert_called_once()


class Expiry(Base):
    def test_abandoned_sessions_free_the_slot(self):
        now = [5000.0]
        self.new_sessions(lambda: self.validation, clock=lambda: now[0], idle_ttl_s=100, active_grace_s=20)
        stale = self.create()                       # never uploaded
        now[0] += 101
        fresh = self.create()                       # the slot was freed
        self.assertEqual(self.view(stale)["state"], "CANCELLED")
        self.assertNotEqual(fresh, stale)

        self.upload(fresh)
        self.post(fresh, "activate")                # active, but the browser never connected /ws/live
        now[0] += 21
        self.assertEqual(self.view(fresh)["state"], "ENDED")
        self.released.assert_called_once_with()

    def test_a_connected_session_does_not_expire(self):
        now = [5000.0]
        self.new_sessions(lambda: self.validation, clock=lambda: now[0], active_grace_s=20)
        sid, _ = self.session_after_validation("good")
        self.post(sid, "activate")
        with self.client.websocket_connect(f"/ws/live?session_id={sid}") as ws:
            ws.receive_json()
            now[0] += 3600
            self.assertEqual(self.view(sid)["state"], "ACTIVE")

    def test_finished_sessions_are_pruned(self):
        for _ in range(ls._KEPT_FINISHED_SESSIONS + 5):
            self.post(self.create(), "end")
        self.assertLessEqual(len(self.sessions._sessions), ls._KEPT_FINISHED_SESSIONS + 1)


class DescribeCheck(unittest.TestCase):
    def test_missing_details_are_skipped_and_nothing_raises(self):
        cfg = svc.load_config()
        for key in CHECKS:
            self.assertEqual(ls.describe_check(key, {}, cfg), [])
            self.assertEqual(ls.describe_check(key, None, cfg), [])
        self.assertEqual(ls.describe_check("near_wicket", {"stumps": 2}, {}), [], "a broken config is not fatal")

    def test_thresholds_come_from_the_validation_configuration(self):
        cfg = svc.load_config()
        cfg["stability"]["max_rotation_deg"] = 0.123
        rows = ls.describe_check("camera_stability", {"max_rotation_deg": 0.4, "max_drift_px": 12.5,
                                                      "limit_drift_px": 10.0}, cfg)
        by_name = {r["name"]: r for r in rows}
        self.assertEqual(by_name["Largest rotation"], {"name": "Largest rotation", "measured": "0.4 deg",
                                                      "expected": "<= 0.123 deg"})
        self.assertEqual(by_name["Largest drift from the first frame"]["expected"], "<= 10.0 px")


if __name__ == "__main__":
    unittest.main()
