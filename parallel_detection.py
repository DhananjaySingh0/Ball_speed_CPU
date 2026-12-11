"""
CPU-parallel replacement for v5.run_detection.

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
from collections import deque
from concurrent.futures import ProcessPoolExecutor
from concurrent.futures.process import BrokenProcessPool

import cv2
import numpy as np

import v5

logger = logging.getLogger("CricketBallSpeed.ParallelDetection")

_serial_run_detection = v5.run_detection
_worker_model = None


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


def _init_worker(model_path, overrides, threads):
    global _worker_model
    import torch
    from ultralytics import YOLO
    torch.set_num_threads(threads)
    _worker_model = YOLO(model_path)
    _worker_model.overrides.update(overrides)


def _detect(frame, roi_px, scales, conf, top_k):
    v5.SCALE_HITS.clear()
    found = v5.detect_ball_candidates(frame, _worker_model, roi_px, scales, conf, top_k)
    return found, dict(v5.SCALE_HITS)


def _parallel(path, model_path, overrides, roi_px, workers):
    cap = cv2.VideoCapture(path)
    if not cap.isOpened():
        raise RuntimeError(f"Could not open video: {path}")
    total_threads = int(os.environ.get("BALL_CPU_THREADS", "0") or "0") or _cpu_count()
    cands, hits, stamps, pending = {}, {}, [], deque()
    idx = done = 0

    def collect():
        nonlocal done
        found, frame_hits = pending.popleft().result()      # oldest first, so frame order is kept
        if found:
            cands[done] = found
        for scale, n in frame_hits.items():
            hits[scale] = hits.get(scale, 0) + n
        done += 1
        if done % 50 == 0:
            print(f"  processed {done} frames")

    try:
        # "spawn": forking a process that already runs torch threads can deadlock
        with ProcessPoolExecutor(workers, mp_context=multiprocessing.get_context("spawn"),
                                 initializer=_init_worker,
                                 initargs=(model_path, overrides, max(1, total_threads // workers))) as pool:
            while True:
                ok, frame = cap.read()
                if not ok:
                    break
                stamps.append(float(cap.get(cv2.CAP_PROP_POS_MSEC)) / 1000.0)
                pending.append(pool.submit(_detect, frame, roi_px, v5.DETECT_SCALES, v5.DETECT_CONF,
                                           v5.CANDIDATES_PER_FRAME))
                idx += 1
                if len(pending) >= 2 * workers:             # do not hold the whole video in memory
                    collect()
            while pending:
                collect()
    finally:
        cap.release()
    for scale, n in hits.items():
        v5.SCALE_HITS[scale] = v5.SCALE_HITS.get(scale, 0) + n
    return cands, idx, np.asarray(stamps)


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
