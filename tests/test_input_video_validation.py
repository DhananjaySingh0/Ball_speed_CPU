"""
Automatic setup validation of every uploaded Input Video (backend/input_video_validation.py).

  RealEngine   : uploads through /api/video/upload with the real validation engine: one check fails, several fail,
                 all ten fail, everything passes, several videos one after another (scenarios 1, 2, 3, 4, 7).
  Failures     : a corrupted upload, an engine error, a missing report, a busy engine, repeated starts (5, 6).
  Rules        : the verdict is never softened; the original report is kept; nothing else is touched.

Everything is written to temp folders. The real engine is used for the reports, with the synthetic videos of
tests/setup_validation_synth.py (the same ones tests/test_setup_validation.py uses).
"""
import copy
import io
import json
import math
import os
import shutil
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
for _p in (ROOT, os.path.join(ROOT, "backend"), HERE, os.path.join(ROOT, "cricket_ball_speed")):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import cv2  # noqa: E402
import numpy as np  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import backend.app as app_module  # noqa: E402
import backend.input_video_validation as iv  # noqa: E402
import backend.setup_validation_api as validation_api  # noqa: E402
import backend.setup_validation_service as svc  # noqa: E402
import setup_validation_synth as synth  # noqa: E402
import v5  # noqa: E402

CHECKS = list(svc.CHECK_LABELS)
TMP = None


def setUpModule():
    global TMP
    TMP = tempfile.mkdtemp(prefix="input_validation_test_")


def tearDownModule():
    shutil.rmtree(TMP, ignore_errors=True)


def make_video(name, seconds=6.0, **options):
    path = os.path.join(TMP, name + ".mp4")
    if not os.path.exists(path):
        synth.write_video(path, synth.render(options.pop("camera", synth.camera()),
                                             **options.pop("render", {})), seconds=seconds, **options)
    return path


def shaky_dark_video():
    """Camera shake and a dark blur on top of a scene without wickets: every check has a reason to fail."""
    return make_video(
        "everything_wrong", shift=lambda t: (40 * math.sin(t * 9), 30 * math.cos(t * 7)),
        transform=lambda img: (cv2.GaussianBlur(img, (41, 41), 14) * 0.15).astype(np.uint8))


def real_manager(storage, wickets=True):
    camera = synth.camera()
    stumps = synth.stump_model(camera) if wickets else v5.StaticModel([])
    return svc.SetupValidationManager(storage_dir=storage, model_loader=lambda: {"stumps": stumps, "pitch": None})


class ApiEnv(unittest.TestCase):
    """The app with its upload, task and output folders, the validation records and the engine in temp folders."""

    def patch_environment(self, manager):
        self.records = tempfile.mkdtemp(dir=TMP)
        self.manager = manager
        service = app_module.video_service
        self.uploads, self.tasks, self.outputs = (tempfile.mkdtemp(dir=TMP) for _ in range(3))
        for target, attr, value in ((service, "upload_dir", self.uploads), (service, "task_dir", self.tasks),
                                    (service, "output_dir", self.outputs),
                                    (app_module.input_validations, "_storage_dir", self.records),
                                    (validation_api, "manager", manager)):
            patcher = mock.patch.object(target, attr, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.client = TestClient(app_module.app)

    def upload(self, path, name=None, player_id=None):
        with open(path, "rb") as fh:
            data = {"player_id": player_id} if player_id else None
            return self.client.post("/api/video/upload", data=data,
                                    files={"file": (name or os.path.basename(path), fh, "video/mp4")})

    def wait_for_view(self, request_id, manager=None):
        manager = manager or self.manager
        for _ in range(900):
            view = self.client.get(f"/api/video/validation/{request_id}").json()
            if view["complete"] and not getattr(manager, "_run_lock", threading.Lock()).locked():
                return view
            time.sleep(0.2)
        self.fail("the validation did not finish")


# ----------------------------------------------------------------------------
# Scenarios 1, 2, 3, 4 and 7 with the real validation engine
# ----------------------------------------------------------------------------
class RealEngine(unittest.TestCase):
    """Uploads four different videos once; each test examines one of them."""

    @classmethod
    def setUpClass(cls):
        cls._cleanups = []
        cls.records = tempfile.mkdtemp(dir=TMP)
        cls.uploads, cls.tasks, cls.outputs = (tempfile.mkdtemp(dir=TMP) for _ in range(3))
        service = app_module.video_service
        for target, attr, value in ((service, "upload_dir", cls.uploads), (service, "task_dir", cls.tasks),
                                    (service, "output_dir", cls.outputs),
                                    (app_module.input_validations, "_storage_dir", cls.records)):
            patcher = mock.patch.object(target, attr, value)
            patcher.start()
            cls._cleanups.append(patcher.stop)
        cls.client = TestClient(app_module.app)
        cls.config_before = svc.load_config()
        cls.seeing = real_manager(tempfile.mkdtemp(dir=TMP))              # finds the wickets of the synthetic scene
        cls.blind = real_manager(tempfile.mkdtemp(dir=TMP), wickets=False)  # finds none
        scenarios = [("passes", make_video("good"), cls.seeing), ("one_fails", make_video("short", seconds=3.0), cls.seeing),
                     ("several_fail", make_video("no_bails", render={"bails": {synth.NEAR_Z: (), synth.FAR_Z: ()}}),
                      cls.seeing),
                     ("all_fail", shaky_dark_video(), cls.blind)]
        cls.results = {}
        for name, path, manager in scenarios:                              # one after another, like a user would
            cls.results[name] = cls.upload_and_wait(path, manager)
        cls.setup_status_after = (cls.seeing.status(), cls.blind.status())

    @classmethod
    def upload_and_wait(cls, path, manager):
        with mock.patch.object(validation_api, "manager", manager):
            with open(path, "rb") as fh:
                response = cls.client.post("/api/video/upload", files={"file": (os.path.basename(path), fh, "video/mp4")})
            assert response.status_code == 200, response.text
            body = response.json()
            for _ in range(900):
                view = cls.client.get(f"/api/video/validation/{body['validation']['id']}").json()
                if view["complete"] and not manager._run_lock.locked():
                    return {"upload": body, "view": view, "manager": manager}
                time.sleep(0.2)
        raise AssertionError("the validation did not finish")

    @classmethod
    def tearDownClass(cls):
        for stop in cls._cleanups:
            stop()

    def failed(self, name):
        return {c["key"]: c for c in self.results[name]["view"]["validation"]["checks"] if c["status"] == "FAIL"}

    def test_the_upload_still_returns_everything_it_returned_before(self):
        for result in self.results.values():
            body = result["upload"]
            self.assertTrue({"file_name", "file_path", "metadata", "player_id"} <= set(body))
            self.assertTrue(os.path.isfile(body["file_path"]))
            self.assertEqual(body["validation"]["video"]["file_path"], body["file_path"])

    def test_1_every_check_passes(self):
        view = self.results["passes"]["view"]
        self.assertEqual((view["state"], view["passed"]), ("COMPLETED", True))
        v = view["validation"]
        self.assertEqual((v["status"], v["passed_checks"], v["failed_checks"], v["total_checks"]), ("PASS", 10, 0, 10))
        self.assertEqual([c["key"] for c in v["checks"]], CHECKS)
        self.assertTrue(all(c["status"] == "PASS" for c in v["checks"]))
        self.assertTrue(v["timestamp"])
        self.assertEqual(v["failure_reasons"], [])

    def test_2_one_check_fails(self):
        view = self.results["one_fails"]["view"]
        self.assertEqual((view["state"], view["passed"]), ("COMPLETED", False))
        v = view["validation"]
        self.assertEqual((v["status"], v["passed_checks"], v["failed_checks"]), ("FAIL", 9, 1))
        failed = self.failed("one_fails")
        self.assertEqual(list(failed), ["continuous_verification"])
        self.assertIn("only 3.0 s long", failed["continuous_verification"]["reason"])
        self.assertTrue(failed["continuous_verification"]["measurements"], "measured vs expected is reported")

    def test_3_several_checks_fail_and_all_are_reported(self):
        view = self.results["several_fail"]["view"]
        v = view["validation"]
        failed = self.failed("several_fail")
        self.assertEqual(set(failed), {"near_wicket", "far_wicket"})
        self.assertEqual(v["failed_checks"], 2)
        self.assertEqual(len(v["checks"]), 10, "the passed checks are listed too")
        self.assertEqual(len(v["failure_reasons"]), 2, "every failure reason is in the report, not just the first")
        for check in failed.values():
            self.assertIn("only 0 of 2 bails", check["reason"])
            self.assertTrue(check["measurements"])
            self.assertTrue(all("measured" in row and "expected" in row for row in check["measurements"]))

    def test_4_all_ten_checks_fail(self):
        view = self.results["all_fail"]["view"]
        v = view["validation"]
        self.assertEqual((view["passed"], v["status"], v["passed_checks"], v["failed_checks"]), (False, "FAIL", 0, 10))
        self.assertEqual(list(self.failed("all_fail")), CHECKS, "all ten failures are listed")
        for check in v["checks"]:
            self.assertTrue(check["reason"], f"{check['key']} has no reason")
        self.assertEqual(len(v["failure_reasons"]), 10)

    def test_7_videos_uploaded_separately_are_validated_separately(self):
        uploads = [r["upload"] for r in self.results.values()]
        self.assertEqual(len({u["validation"]["id"] for u in uploads}), 4, "one validation per upload")
        self.assertEqual(len({u["file_path"] for u in uploads}), 4)
        engine_ids = {r["view"]["validation"]["validation_id"] for r in self.results.values()}
        self.assertEqual(len(engine_ids), 4, "four separate runs of the engine")
        names = [os.path.basename(u["file_path"]).split("_")[0] for u in uploads]
        self.assertEqual(names, ["ball1", "ball2", "ball3", "ball4"], "the existing ball numbering is unchanged")
        # each upload keeps its own result, and asking again later gives the same answer
        expected = {"passes": (True, 0), "one_fails": (False, 1), "several_fail": (False, 2), "all_fail": (False, 10)}
        for name, (passed, failed) in expected.items():
            again = self.client.get(f"/api/video/validation/{self.results[name]['upload']['validation']['id']}").json()
            self.assertEqual((again["passed"], again["validation"]["failed_checks"]), (passed, failed), name)
            self.assertEqual(again["video"]["file_name"], os.path.basename(self.results[name]["upload"]["file_path"]))

    def test_the_original_report_is_kept_unchanged(self):
        for name, result in self.results.items():
            view = result["view"]
            with open(os.path.join(self.records, f"{view['id']}.json"), encoding="utf-8") as fh:
                record = json.load(fh)
            engine_report = result["manager"].report(view["validation"]["validation_id"])
            self.assertEqual(record["report"], engine_report, f"{name}: the audit copy is the engine's own report")
            self.assertEqual(record["state"], "COMPLETED")
            self.assertEqual(record["status"], "FAIL" if name != "passes" else "PASS")
            self.assertEqual(record["failed_checks"],
                             [k for k, c in engine_report["checks"].items() if c["status"] != "PASS"])
            self.assertEqual(record["video"]["file_path"], result["upload"]["file_path"])

    def test_validating_an_upload_does_not_change_the_camera_setup_status_or_the_thresholds(self):
        for status in self.setup_status_after:
            self.assertEqual(status["setup_status"], "NOT_CHECKED")
        self.assertEqual(svc.load_config(), self.config_before, "no threshold changed")

    def test_the_speed_analysis_endpoint_is_unchanged(self):
        """Validation and speed calculation are separate: /api/video/analyze answers as it always did."""
        path = self.results["all_fail"]["upload"]["file_path"]
        with mock.patch("v5_adapter.run_v5_pipeline", lambda *a, **k: {"status": "completed"}):
            started = self.client.post("/api/video/analyze", json={"video_path": path})
        self.assertEqual(started.status_code, 200, started.text)
        self.assertIn("task_id", started.json())


# ----------------------------------------------------------------------------
# Scenario 5: invalid or corrupted video
# ----------------------------------------------------------------------------
class FakeManager:
    """Stands in for SetupValidationManager where the engine itself is not the point."""

    def __init__(self):
        self.started = []
        self.reports = {}
        self.start_errors = []          # raised one at a time by start()
        self.processing = False
        self.missing = False

    def start(self, filename, stream, max_bytes, *, update_status=True):
        if self.start_errors:
            raise self.start_errors.pop(0)
        stream.read()
        validation_id = f"{len(self.started) + 1:032x}"
        self.started.append({"filename": filename, "update_status": update_status, "max_bytes": max_bytes})
        self.reports[validation_id] = {"validation_id": validation_id, "job_status": "COMPLETED", "stage": "Validation finished",
                                       "validation_status": "PASS", "setup_ready": True,
                                       "validation_timestamp": "2026-12-09T10:00:00+00:00",
                                       "checks": {k: {"status": "PASS", "reason": "verified", "label": v, "details": {}}
                                                  for k, v in svc.CHECK_LABELS.items()}}
        return validation_id

    def report(self, validation_id):
        if self.missing:
            return None
        report = copy.deepcopy(self.reports.get(validation_id))
        if report and self.processing:
            return {"validation_id": validation_id, "job_status": "PROCESSING", "progress_pct": 40.0,
                    "stage": "Detecting both wickets"}
        return report


class Failures(ApiEnv):
    def setUp(self):
        self.fake = FakeManager()
        self.patch_environment(self.fake)
        self.video = make_video("tiny", seconds=0.5)

    def test_5_a_corrupted_video_is_rejected_cleanly(self):
        garbage = os.path.join(TMP, "garbage.mp4")
        with open(garbage, "wb") as fh:
            fh.write(os.urandom(5000))
        res = self.upload(garbage)
        self.assertEqual(res.status_code, 400, res.text)
        self.assertIn("not a readable video", res.json()["detail"])
        self.assertNotIn(self.uploads, res.json()["detail"], "no server path in the message")
        self.assertEqual(self.fake.started, [], "nothing is validated or analysed")
        leftovers = [f for _, _, files in os.walk(self.uploads) for f in files]
        self.assertEqual(leftovers, [], "the unreadable file is not kept as a delivery")
        # it did not use up a ball number: the next good upload is ball1
        ok = self.upload(self.video)
        self.assertEqual(ok.status_code, 200, ok.text)
        self.assertTrue(os.path.basename(ok.json()["file_path"]).startswith("ball1_guest_"))

    def test_5_player_id_handling_is_unchanged(self):
        self.assertEqual(self.upload(self.video, player_id="bad id!").status_code, 400)
        res = self.upload(self.video, player_id="rohit_7")
        self.assertEqual((res.status_code, res.json()["player_id"]), (200, "rohit_7"))
        self.assertIn("rohit_7", res.json()["file_path"])

    def test_5_a_video_the_engine_cannot_analyse_gets_a_full_failed_report(self):
        """The real manager, the engine crashing on the video: every check is listed as not verified, with the reason."""
        manager = real_manager(tempfile.mkdtemp(dir=TMP))
        with mock.patch.object(validation_api, "manager", manager), \
                mock.patch.object(svc, "run_validation", side_effect=RuntimeError("cannot decode the frames")):
            res = self.upload(self.video)
            self.assertEqual(res.status_code, 200, res.text)
            view = self.wait_for_view(res.json()["validation"]["id"], manager)
        self.assertEqual((view["state"], view["passed"]), ("COMPLETED", False))
        v = view["validation"]
        self.assertEqual((v["status"], v["failed_checks"], v["passed_checks"]), ("FAIL", 10, 0))
        self.assertEqual([c["key"] for c in v["checks"]], CHECKS)
        self.assertTrue(all("cannot decode the frames" in c["reason"] for c in v["checks"]))
        self.assertIn("cannot decode the frames", v["error"])

    def test_6_the_engine_cannot_be_started_the_upload_still_succeeds_and_says_so(self):
        self.fake.start_errors = [RuntimeError("disk full")]
        res = self.upload(self.video)
        self.assertEqual(res.status_code, 200, res.text)
        body = res.json()
        self.assertTrue(os.path.isfile(body["file_path"]) and body["metadata"])
        validation = body["validation"]
        self.assertEqual((validation["state"], validation["complete"], validation["passed"]), ("ERROR", True, None))
        self.assertIn("disk full", validation["error"]["message"])
        again = self.client.get(f"/api/video/validation/{validation['id']}").json()
        self.assertEqual((again["state"], again["passed"]), ("ERROR", None))
        self.assertIsNone(again["validation"], "no report, so nothing is claimed as verified")

    def test_6_a_missing_report_is_an_error_not_a_pass(self):
        self.fake.processing = True                      # the validation is running when its report disappears
        res = self.upload(self.video)
        self.fake.missing = True
        view = self.client.get(f"/api/video/validation/{res.json()['validation']['id']}").json()
        self.assertEqual((view["state"], view["passed"]), ("ERROR", None))
        self.assertIn("could not be found", view["error"]["message"])

    def test_6_unknown_validation_is_a_404(self):
        res = self.client.get("/api/video/validation/" + "0" * 32)
        self.assertEqual(res.status_code, 404)

    def test_6_the_validation_machinery_failing_never_fails_the_upload(self):
        with mock.patch.object(app_module.input_validations, "begin", side_effect=RuntimeError("registry broke")):
            res = self.upload(self.video)
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(res.json()["validation"]["state"], "ERROR")
        self.assertIn("registry broke", res.json()["validation"]["error"]["message"])

    def test_a_finished_result_is_final(self):
        res = self.upload(self.video)
        request_id = res.json()["validation"]["id"]
        first = self.client.get(f"/api/video/validation/{request_id}").json()
        self.assertEqual(first["passed"], True)
        for report in self.fake.reports.values():                      # later changes to the engine's copy change nothing
            report["checks"]["near_wicket"]["status"] = "FAIL"
        self.assertEqual(self.client.get(f"/api/video/validation/{request_id}").json(), first)

    def test_a_running_validation_reports_its_progress(self):
        self.fake.processing = True
        res = self.upload(self.video)
        view = self.client.get(f"/api/video/validation/{res.json()['validation']['id']}").json()
        self.assertEqual((view["state"], view["complete"], view["passed"]), ("RUNNING", False, None))
        self.assertEqual((view["validation"]["stage"], view["validation"]["progress_pct"]), ("Detecting both wickets", 40.0))
        self.fake.processing = False
        done = self.client.get(f"/api/video/validation/{res.json()['validation']['id']}").json()
        self.assertEqual((done["state"], done["passed"]), ("COMPLETED", True))

    def test_the_video_goes_to_the_engine_without_touching_the_camera_status(self):
        self.upload(self.video)
        self.assertEqual(len(self.fake.started), 1)
        self.assertFalse(self.fake.started[0]["update_status"])


# ----------------------------------------------------------------------------
# Low frame rate warning: below 35 FPS the validation waits for Continue
# ----------------------------------------------------------------------------
def video_at(fps):
    path = os.path.join(TMP, f"fps_{fps}.mp4")
    if not os.path.exists(path):
        synth.write_video(path, synth.render(synth.camera()), seconds=1.0, fps=float(fps))
    return path


class FpsWarning(ApiEnv):
    def setUp(self):
        self.fake = FakeManager()
        self.patch_environment(self.fake)

    def sha(self, path):
        import hashlib
        with open(path, "rb") as fh:
            return hashlib.sha256(fh.read()).hexdigest()

    def test_1_and_2_sixty_and_thirty_five_fps_get_no_warning_and_are_validated_at_once(self):
        for fps in (60, 35):
            before = len(self.fake.started)
            body = self.upload(video_at(fps)).json()
            self.assertEqual(body["fps_check"], {"status": "OK", "warn": False, "detected_fps": float(fps), "minimum_fps": 35.0})
            self.assertEqual(body["validation"]["state"], "COMPLETED", fps)
            self.assertEqual(len(self.fake.started), before + 1, f"{fps} FPS: the validation started with the upload")

    def test_3_and_4_thirty_four_and_thirty_fps_warn_and_nothing_is_validated_yet(self):
        for fps in (34, 30):
            body = self.upload(video_at(fps)).json()
            self.assertEqual(body["fps_check"], {"status": "LOW", "warn": True, "detected_fps": float(fps), "minimum_fps": 35.0})
            self.assertEqual((body["validation"]["state"], body["validation"]["id"]), ("AWAITING_CONFIRMATION", None))
            self.assertTrue(os.path.isfile(body["file_path"]), "the uploaded video is kept")
            self.assertEqual(body["metadata"]["fps_reported"], float(fps))
        self.assertEqual(self.fake.started, [], "no validation, so no processing, before the user decides")

    def test_5_cancel_leaves_the_upload_alone_and_starts_nothing(self):
        body = self.upload(video_at(30)).json()
        before = self.sha(body["file_path"])
        # Cancel is "no further request": nothing is validated or analysed and the file is not deleted
        self.assertEqual(self.fake.started, [])
        self.assertTrue(os.path.isfile(body["file_path"]))
        self.assertEqual(self.sha(body["file_path"]), before)

    def test_6_continue_starts_the_existing_validation_once(self):
        body = self.upload(video_at(30)).json()
        path = body["file_path"]
        first = self.client.post("/api/video/validation", json={"video_path": path})
        self.assertEqual(first.status_code, 202, first.text)
        again = self.client.post("/api/video/validation", json={"video_path": path})
        self.assertEqual(again.json()["id"], first.json()["id"], "a repeated Continue does not start a second validation")
        self.assertEqual(len(self.fake.started), 1)
        self.assertFalse(self.fake.started[0]["update_status"])
        view = self.client.get(f"/api/video/validation/{first.json()['id']}").json()
        self.assertEqual(view["state"], "COMPLETED")
        self.assertEqual(len(view["validation"]["checks"]), 10, "the full set of checks ran")

    def test_continue_is_not_an_approval_a_failing_video_still_fails(self):
        class Failing(FakeManager):
            def start(self, *a, **k):
                vid = super().start(*a, **k)
                self.reports[vid]["checks"]["near_wicket"] = {"status": "FAIL", "reason": "near wicket was not detected", "label": "x", "details": {}}
                self.reports[vid]["validation_status"], self.reports[vid]["setup_ready"] = "FAIL", False
                return vid
        manager = Failing()
        validation_api.manager = manager
        body = self.upload(video_at(30)).json()
        started = self.client.post("/api/video/validation", json={"video_path": body["file_path"]}).json()
        view = self.client.get(f"/api/video/validation/{started['id']}").json()
        self.assertEqual((view["passed"], view["validation"]["status"], view["validation"]["failed_checks"]), (False, "FAIL", 1))

    def test_only_a_held_upload_can_be_started_this_way(self):
        self.assertEqual(self.client.post("/api/video/validation", json={"video_path": video_at(60)}).status_code, 404)
        self.assertEqual(self.client.post("/api/video/validation", json={}).status_code, 422)
        self.assertEqual(self.fake.started, [])

    def test_7_missing_or_invalid_fps_metadata_warns_instead_of_passing(self):
        service = app_module.video_service
        real = service.get_video_metadata
        for reported in (None, 0.0, -3.0):
            def meta(path, reported=reported):
                m = real(path)
                m["fps_reported"] = reported
                return m
            with mock.patch.object(service, "get_video_metadata", meta):
                body = self.upload(video_at(60)).json()
            self.assertEqual((body["fps_check"]["status"], body["fps_check"]["warn"], body["fps_check"]["detected_fps"]),
                             ("UNKNOWN", True, None), reported)
            self.assertEqual(body["validation"]["state"], "AWAITING_CONFIRMATION")

    def test_a_file_that_declares_no_frame_rate_is_reported_as_such_by_the_metadata(self):
        service = app_module.video_service
        class Cap:
            def __init__(self, *a): pass
            def isOpened(self): return True
            def get(self, prop):
                return {cv2.CAP_PROP_FPS: 0.0, cv2.CAP_PROP_FRAME_WIDTH: 320, cv2.CAP_PROP_FRAME_HEIGHT: 240,
                        cv2.CAP_PROP_FRAME_COUNT: 10}[prop]
            def release(self): pass
        with mock.patch("cv2.VideoCapture", Cap):
            meta = service.get_video_metadata(video_at(60))
        self.assertIsNone(meta["fps_reported"])
        self.assertEqual(meta["fps"], 30.0, "the existing fallback value is unchanged")

    def test_the_rule_itself(self):
        self.assertEqual(iv.MIN_RECOMMENDED_FPS, 35.0)
        for reported, status in ((60, "OK"), (35, "OK"), (35.0001, "OK"), (34.99, "LOW"), (34, "LOW"), (30, "LOW"),
                                 (29.97, "LOW"), (1, "LOW"), (None, "UNKNOWN"), (0, "UNKNOWN"), (-1, "UNKNOWN"),
                                 (float("nan"), "UNKNOWN"), (float("inf"), "UNKNOWN"), ("abc", "UNKNOWN")):
            check = iv.fps_check({"fps_reported": reported})
            self.assertEqual(check["status"], status, reported)
            self.assertEqual(check["warn"], status != "OK", reported)
        self.assertEqual(iv.fps_check({})["status"], "UNKNOWN")

    def test_the_video_and_the_setup_validation_thresholds_are_untouched(self):
        before = svc.load_config()
        path = video_at(30)
        digest = self.sha(path)
        body = self.upload(path).json()
        self.client.post("/api/video/validation", json={"video_path": body["file_path"]})
        self.assertEqual(svc.load_config(), before)
        self.assertEqual(self.sha(body["file_path"]), digest, "the uploaded frames are stored exactly as sent")
        self.assertEqual(body["metadata"]["total_frames"], int(round(1.0 * 30)), "no frame added or dropped")


# ----------------------------------------------------------------------------
# One validation per upload, a busy engine
# ----------------------------------------------------------------------------
class OnePerUpload(unittest.TestCase):
    def setUp(self):
        self.fake = FakeManager()
        self.records = tempfile.mkdtemp(dir=TMP)
        self.registry = iv.InputVideoValidations(validation_manager=lambda: self.fake, storage_dir=self.records,
                                                 poll_s=0.01, queue_wait_s=5.0)
        self.video = make_video("tiny", seconds=0.5)

    def test_repeated_begin_for_the_same_upload_starts_one_validation(self):
        first = self.registry.begin(self.video)
        self.assertEqual(self.registry.begin(self.video)["id"], first["id"])
        self.assertEqual(len(self.fake.started), 1)

    def test_simultaneous_begin_calls_start_one_validation(self):
        ids, barrier = [], threading.Barrier(8)

        def call():
            barrier.wait()
            ids.append(self.registry.begin(self.video)["id"])

        threads = [threading.Thread(target=call) for _ in range(8)]
        [t.start() for t in threads]
        [t.join() for t in threads]
        self.assertEqual(len(set(ids)), 1)
        self.assertEqual(len(self.fake.started), 1)

    def test_a_busy_engine_queues_the_validation_and_runs_it_afterwards(self):
        self.fake.start_errors = [svc.ValidationBusy("busy"), svc.ValidationBusy("busy")]
        first = self.registry.begin(self.video)
        self.assertEqual((first["state"], first["complete"]), ("QUEUED", False))
        for _ in range(300):
            view = self.registry.get(first["id"])
            if view["complete"]:
                break
            time.sleep(0.02)
        self.assertEqual((view["state"], view["passed"]), ("COMPLETED", True))
        self.assertEqual(len(self.fake.started), 1)

    def test_an_engine_that_stays_busy_ends_in_an_error(self):
        registry = iv.InputVideoValidations(validation_manager=lambda: self.fake, storage_dir=self.records,
                                            poll_s=0.01, queue_wait_s=0.1)
        self.fake.start_errors = [svc.ValidationBusy("busy")] * 1000
        view = registry.begin(self.video)
        for _ in range(300):
            view = registry.get(view["id"])
            if view["complete"]:
                break
            time.sleep(0.02)
        self.assertEqual((view["state"], view["passed"]), ("ERROR", None))
        self.assertIn("busy", view["error"]["message"])

    def test_two_different_uploads_are_two_validations(self):
        other = make_video("tiny2", seconds=0.5)
        self.assertNotEqual(self.registry.begin(self.video)["id"], self.registry.begin(other)["id"])
        self.assertEqual(len(self.fake.started), 2)

    def test_a_validation_that_never_finishes_ends_in_an_error(self):
        now = [1000.0]
        registry = iv.InputVideoValidations(validation_manager=lambda: self.fake, storage_dir=self.records,
                                            clock=lambda: now[0], running_ttl_s=60)
        self.fake.processing = True
        view = registry.begin(self.video)
        self.assertEqual(registry.get(view["id"])["state"], "RUNNING")
        now[0] += 61
        late = registry.get(view["id"])
        self.assertEqual((late["state"], late["passed"]), ("ERROR", None))


# ----------------------------------------------------------------------------
# The verdict is never softened
# ----------------------------------------------------------------------------
def passing_report():
    return {"job_status": "COMPLETED", "validation_status": "PASS", "setup_ready": True,
            "checks": {k: {"status": "PASS", "reason": "ok", "label": v} for k, v in svc.CHECK_LABELS.items()}}


class Verdict(unittest.TestCase):
    def test_pass_only_when_everything_agrees(self):
        passed, failed, reasons = iv.evaluate_report(passing_report())
        self.assertEqual((passed, failed, reasons), (True, [], []))

    def test_any_failed_check_means_fail_whatever_the_report_claims(self):
        report = passing_report()
        report["checks"]["near_wicket"] = {"status": "FAIL", "reason": "no wicket", "label": "x"}
        passed, failed, reasons = iv.evaluate_report(report)      # the report still claims PASS / ready
        self.assertFalse(passed)
        self.assertEqual(failed, ["near_wicket"])
        self.assertTrue(reasons)

    def test_a_missing_check_is_a_failure(self):
        report = passing_report()
        del report["checks"]["camera_stability"]
        self.assertEqual(iv.evaluate_report(report)[:2], (False, ["camera_stability"]))

    def test_a_report_that_does_not_say_pass_is_a_failure(self):
        for change in ({"validation_status": "FAIL"}, {"setup_ready": False}, {"validation_status": None}):
            report = {**passing_report(), **change}
            passed, _, reasons = iv.evaluate_report(report)
            self.assertFalse(passed, change)
            self.assertTrue(reasons, change)

    def test_the_view_of_a_tampered_report_still_shows_the_failure(self):
        fake = FakeManager()
        registry = iv.InputVideoValidations(validation_manager=lambda: fake, storage_dir=tempfile.mkdtemp(dir=TMP))
        video = make_video("tiny", seconds=0.5)
        fake.processing = True
        view = registry.begin(video)
        report = fake.reports[next(iter(fake.reports))]
        report["checks"]["far_crease"]["status"] = "FAIL"           # the engine says PASS overall, but a check failed
        fake.processing = False
        view = registry.get(view["id"])
        self.assertEqual((view["passed"], view["validation"]["status"], view["validation"]["failed_checks"]), (False, "FAIL", 1))


# ----------------------------------------------------------------------------
# The one change to the existing manager
# ----------------------------------------------------------------------------
class ManagerStatusFlag(unittest.TestCase):
    def run_one(self, **kwargs):
        storage = tempfile.mkdtemp(dir=TMP)
        manager = real_manager(storage)
        with mock.patch.object(svc, "run_validation", return_value={
                "test_video": {}, "calibration": None, "preview_written": False, "error": None,
                "checks": {k: {**svc._check(True, "ok"), "label": v} for k, v in svc.CHECK_LABELS.items()}}):
            with open(make_video("tiny", seconds=0.5), "rb") as fh:
                validation_id = manager.start("tiny.mp4", fh, 1 << 30, **kwargs)
            for _ in range(200):
                report = manager.report(validation_id)
                if report["job_status"] == "COMPLETED" and not manager._run_lock.locked():
                    return manager, report
                time.sleep(0.05)
        self.fail("did not finish")

    def test_default_behaviour_is_unchanged_the_result_is_the_setup_status(self):
        manager, report = self.run_one()
        self.assertEqual(report["validation_status"], "PASS")
        self.assertEqual(manager.status()["setup_status"], "READY")

    def test_update_status_false_keeps_the_result_but_not_the_status(self):
        manager, report = self.run_one(update_status=False)
        self.assertEqual((report["validation_status"], report["setup_ready"]), ("PASS", True))
        self.assertEqual(manager.status()["setup_status"], "NOT_CHECKED")


if __name__ == "__main__":
    unittest.main()
