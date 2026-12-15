"""
CPU-parallel replacement for v5.run_detection.

Partial scan: the ball is in the air for only a second or two, so every 2nd frame is detected first, the
ball's flight is picked out of those with v5's own tracker, and the other frames are detected only from
WINDOW_PAD_S before that flight to WINDOW_PAD_S after it. When no confident flight is found, every frame
is detected. BALL_PARTIAL_SCAN=0 always detects every frame.

Frames are decoded in order by this process and detected by several worker processes, each with its
own copy of the ball model and a share of the CPU threads. Every frame still goes through the unchanged
v5.detect_ball_candidates, so the model, its inputs and its thresholds are the same as in the serial loop.

BALL_DETECT_WORKERS sets the number of worker processes (1 = serial loop, unset/0 = automatic).
BALL_CPU_THREADS, if set, is the total number of threads shared between the workers.
Each worker holds its own model, so more workers need more RAM.
"""

import logging
import multiprocessing
import os
import threading
from collections import deque
from concurrent.futures import ProcessPoolExecutor
from concurrent.futures.process import BrokenProcessPool

import cv2
import numpy as np

import v5

logger = logging.getLogger("CricketBallSpeed.ParallelDetection")

_serial_run_detection = v5.run_detection
_worker_model = None
WINDOW_PAD_S = 1.0

# called as progress_callback(frames_done, total_frames) while the parallel loop runs
progress_callback = None


def _cpu_count() -> int:
    if hasattr(os, "sched_getaffinity"):
        return len(os.sched_getaffinity(0))
    return os.cpu_count() or 1


def worker_count() -> int:
    requested = int(os.environ.get("BALL_DETECT_WORKERS", "0") or "0")
    if requested > 0:
        return requested
    import torch
    if torch.cuda.is_available():            # one GPU: several processes would only fight over it
        return 1
    return max(1, min(4, _cpu_count() // 2))


def _exit_with_parent():
    """A stopped or killed server must not leave workers behind, still using CPU and RAM."""
    multiprocessing.parent_process().join()
    os._exit(1)


def _init_worker(model_path, overrides, threads):
    global _worker_model
    import torch
    from ultralytics import YOLO
    threading.Thread(target=_exit_with_parent, daemon=True).start()
    _worker_model = YOLO(model_path)
    _worker_model.overrides.update(overrides)
    # ultralytics resets torch to up to 8 threads when it sets its predictor up, on the first prediction.
    # Make that first prediction here and set this worker's share afterwards, or every worker would use
    # all the CPUs and they would slow each other down badly.
    _worker_model.predict(np.zeros((64, 64, 3), np.uint8), imgsz=64, verbose=False)
    torch.set_num_threads(threads)
    cv2.setNumThreads(threads)


def _detect(frame, roi_px, scales, conf, top_k):
    v5.SCALE_HITS.clear()
    found = v5.detect_ball_candidates(frame, _worker_model, roi_px, scales, conf, top_k)
    return found, dict(v5.SCALE_HITS)


def _delivery_window(coarse, stamps, fps, width, height):
    """Frame range around the ball's flight in the first pass, or None to scan everything."""
    times = v5.resolve_timing(fps, len(stamps), None, np.asarray(stamps))[1]
    scale = v5.resolution_scale(width, height)
    moving = v5.remove_static_candidates(coarse, times, scale)
    selection = v5.select_ball_track(moving, times, scale) if moving else None
    if selection is None or selection.low_confidence:
        return None
    pad = int(WINDOW_PAD_S * (fps if fps > 0 else 60.0))
    return range(max(0, selection.track[0][0] - pad), min(len(stamps), selection.track[-1][0] + pad + 1))


def _parallel(path, model_path, overrides, roi_px, workers):
    fps, width, height = v5.video_info(path)
    cap = cv2.VideoCapture(path)
    total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
    cap.release()
    partial = os.environ.get("BALL_PARTIAL_SCAN", "1") != "0"
    total_threads = int(os.environ.get("BALL_CPU_THREADS", "0") or "0") or _cpu_count()
    cands, hits, stamps = {}, {}, []

    def scan(pool, wanted, progress):
        """Detects the frames for which wanted(index) is true. Returns the number of frames in the video."""
        cap = cv2.VideoCapture(path)
        if not cap.isOpened():
            raise RuntimeError(f"Could not open video: {path}")
        pending, done, idx = deque(), 0, 0
        record_stamps = not stamps

        def collect():
            nonlocal done
            index, future = pending.popleft()               # oldest first, so frame order is kept
            found, frame_hits = future.result()
            if found:
                cands[index] = found
            for scale, n in frame_hits.items():
                hits[scale] = hits.get(scale, 0) + n
            done += 1
            progress(done)
            if done % 50 == 0:
                print(f"  processed {done} frames")

        try:
            while cap.grab():
                if record_stamps:
                    stamps.append(float(cap.get(cv2.CAP_PROP_POS_MSEC)) / 1000.0)
                if wanted(idx):
                    ok, frame = cap.retrieve()
                    if not ok:
                        break
                    pending.append((idx, pool.submit(_detect, frame, roi_px, v5.DETECT_SCALES, v5.DETECT_CONF,
                                                     v5.CANDIDATES_PER_FRAME)))
                    if len(pending) >= 2 * workers:         # do not hold the whole video in memory
                        collect()
                idx += 1
            while pending:
                collect()
        finally:
            cap.release()
        return idx

    def report(frames_covered):
        if progress_callback and total_frames > 0:
            progress_callback(min(int(frames_covered), total_frames), total_frames)

    # "spawn": forking a process that already runs torch threads can deadlock
    with ProcessPoolExecutor(workers, mp_context=multiprocessing.get_context("spawn"),
                             initializer=_init_worker,
                             initargs=(model_path, overrides, max(1, total_threads // workers))) as pool:
        if not partial:
            n_frames = scan(pool, lambda i: True, report)
        else:
            n_frames = scan(pool, lambda i: i % 2 == 0, report)
            window = _delivery_window(cands, stamps, fps, width, height)
            if window is None:
                print("  no clear ball flight in the first pass: detecting every frame")
                window = range(n_frames)
            rest = [i for i in window if i % 2]
            print(f"  detecting {len(rest)} more frames (frames {window.start}-{window.stop - 1})")
            half, wanted = (n_frames + 1) // 2, set(rest)
            scan(pool, wanted.__contains__,
                 lambda done: report(half + (n_frames - half) * done / len(rest)))
    for scale, n in hits.items():
        v5.SCALE_HITS[scale] = v5.SCALE_HITS.get(scale, 0) + n
    return {i: cands[i] for i in sorted(cands)}, n_frames, np.asarray(stamps)


def run_detection(path, ball_model, roi_px):
    """Same signature and return value as v5.run_detection."""
    workers = worker_count()
    model_path = getattr(ball_model, "ckpt_path", None)
    if workers > 1 and model_path and os.path.isfile(str(model_path)):
        try:
            return _parallel(path, str(model_path), dict(ball_model.overrides), roi_px, workers)
        except (BrokenProcessPool, OSError) as exc:          # e.g. a worker killed for lack of memory
            logger.warning("Parallel ball detection failed (%s); running it in one process instead", exc)
    return _serial_run_detection(path, ball_model, roi_px)


def install() -> None:
    v5.run_detection = run_detection
