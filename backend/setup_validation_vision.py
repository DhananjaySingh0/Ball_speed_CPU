"""
Image measurements used only by Camera Setup Validation.

The stump model detects a whole wicket as one box and no model detects bails or the far popping
crease, so those are measured here from pixels. Wicket detection, near-end crease detection and
calibration are NOT re-implemented: the service calls the existing v5 functions for them.
"""

from __future__ import annotations

import math
from typing import Any, Dict, List, Optional, Tuple

import cv2
import numpy as np

import v5

# --------------------------------------------------------------------------
# Stumps and bails
# --------------------------------------------------------------------------
_CROP_SET_WIDTH_PX = 120.0       # the wicket crop is upscaled so the stump set is at least this wide
_MIN_CONTRAST = 10.0             # Lab units: weaker than this is not a visible object
_MIN_PAINT_CONTRAST = 8.0        # grey levels: a white line is at least this much brighter than the ground


def _runs(mask: np.ndarray) -> List[Tuple[int, int]]:
    """[start, stop) of every run of True values."""
    edges = np.flatnonzero(np.diff(np.r_[False, mask, False].astype(np.int8)))
    return list(zip(edges[::2].tolist(), edges[1::2].tolist()))


def _shear(img: np.ndarray, k: float, mid: float) -> np.ndarray:
    """Straightens stumps that lean by k pixels per row."""
    m = np.array([[1.0, -k, k * mid], [0.0, 1.0, 0.0]])
    return cv2.warpAffine(img, m, (img.shape[1], img.shape[0]), flags=cv2.INTER_LINEAR,
                          borderMode=cv2.BORDER_REPLICATE)


def _find_bars(response: np.ndarray, rows: slice, x1: float, x2: float, sw: float
               ) -> Tuple[List[Tuple[int, int]], float, float]:
    """Vertical bars inside the wicket box. Returns (bars, shear, threshold)."""
    mid = (rows.start + rows.stop) / 2.0
    best_k, best_score, best_profile, best_img = 0.0, -1.0, None, None
    for k in np.linspace(-0.12, 0.12, 25):
        sheared = _shear(response, float(k), mid)
        profile = np.median(sheared[rows], axis=0)
        score = float(np.sum(profile ** 2))
        if score > best_score:
            best_k, best_score, best_profile, best_img = float(k), score, profile, sheared

    lo, hi = max(0, int(x1 - 0.12 * sw)), min(response.shape[1], int(x2 + 0.12 * sw) + 1)
    inside = best_profile[lo:hi]
    thr = max(_MIN_CONTRAST, 0.35 * float(np.percentile(inside, 95)))
    merged: List[List[int]] = []
    for a, b in _runs(inside > thr):
        if merged and a - merged[-1][1] < 0.02 * sw:
            merged[-1][1] = b
        else:
            merged.append([a, b])
    bars = []
    for a, b in merged:
        width = b - a
        if not 0.04 * sw <= width <= 0.40 * sw:
            continue
        if not x1 - 0.05 * sw <= lo + (a + b) / 2.0 <= x2 + 0.05 * sw:    # the box encloses every stump
            continue
        column = best_img[rows, lo + a:lo + b].max(axis=1)
        if float(np.mean(column > 0.6 * thr)) >= 0.6:        # continuous from top to bottom
            bars.append((lo + a, lo + b))
    return bars, best_k, thr


def _three_regular(bars: List[Tuple[int, int]], x1: float, x2: float, sw: float) -> bool:
    if len(bars) != 3:
        return False
    c = [(a + b) / 2.0 for a, b in bars]
    g1, g2 = c[1] - c[0], c[2] - c[1]
    return (0.55 <= g1 / max(g2, 1e-6) <= 1.8 and c[2] - c[0] >= 0.55 * sw
            and abs(c[0] - x1) <= 0.28 * sw and abs(c[2] - x2) <= 0.28 * sw)


def analyze_wicket(frame: np.ndarray, box: Any) -> Dict[str, Any]:
    """Counts stumps and bails inside one detected wicket box (a v5.WicketBox).

    Returns stumps (0-3+), stump_x (base x of each, raw pixels), bails (per gap, left and right),
    and top_y (raw pixels). A part that cannot be seen is reported as absent, never assumed.
    """
    out: Dict[str, Any] = {"stumps": 0, "stump_x": [], "stump_top_x": [], "bails": [False, False], "top_y": None}
    h_img, w_img = frame.shape[:2]
    sw, height = box.width, box.height
    top = box.base - height
    cx0, cx1 = int(max(0, box.x1 - 0.8 * sw)), int(min(w_img, box.x2 + 0.8 * sw + 1))
    cy0, cy1 = int(max(0, top - 0.18 * height)), int(min(h_img, box.base + 0.04 * height + 1))
    if cx1 - cx0 < 8 or cy1 - cy0 < 20 or sw < 4:
        return out
    s = float(np.clip(_CROP_SET_WIDTH_PX / sw, 1.0, 8.0))
    crop = cv2.resize(frame[cy0:cy1, cx0:cx1], None, fx=s, fy=s, interpolation=cv2.INTER_CUBIC)
    lab = cv2.cvtColor(crop, cv2.COLOR_BGR2LAB).astype(np.float32)
    x1, x2, usw = (box.x1 - cx0) * s, (box.x2 - cx0) * s, sw * s
    top_u, h_u = (top - cy0) * s, height * s

    # Background colour of every row, taken from the strips left and right of the wicket. A crease,
    # net cord or rail that runs through the row is part of that colour and therefore cancels out.
    pad = np.r_[np.arange(0, max(0, int(x1 - 0.15 * usw))),
                np.arange(min(crop.shape[1], int(x2 + 0.15 * usw)), crop.shape[1])]
    if len(pad) < 4:
        return out
    bg = np.median(lab[:, pad], axis=1, keepdims=True)
    dist = np.linalg.norm(lab - bg, axis=2).astype(np.float32)

    rows = slice(int(max(0, top_u + 0.18 * h_u)), int(min(crop.shape[0], top_u + 0.80 * h_u)))
    if rows.stop - rows.start < 8:
        return out
    grey = lab[:, :, 0]
    kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (int(0.36 * usw) | 1, 1))
    responses = (dist,                                                 # differs from the background
                 cv2.morphologyEx(grey, cv2.MORPH_TOPHAT, kernel),     # bright stumps
                 cv2.morphologyEx(grey, cv2.MORPH_BLACKHAT, kernel))   # dark stumps
    chosen = None
    for response in responses:
        bars, k, thr = _find_bars(response, rows, x1, x2, usw)
        if _three_regular(bars, x1, x2, usw):
            chosen = (response, bars, k, thr, 3)
            break
        if chosen is None:
            count = len(bars) if len(bars) != 3 else 2     # three irregular bars are not three stumps
            chosen = (response, bars, k, thr, count)
    response, bars, k, thr, count = chosen
    mid = (rows.start + rows.stop) / 2.0
    out["stumps"] = int(count)
    def x_at(bar, y):                                   # raw x of a (possibly leaning) bar at raw height y
        return float(cx0 + ((bar[0] + bar[1]) / 2.0 + k * ((y - cy0) * s - mid)) / s)

    out["stump_x"] = [x_at(bar, box.base) for bar in bars]
    out["stump_top_x"] = [x_at(bar, top) for bar in bars]
    if count != 3:
        return out

    # --- stump tops ------------------------------------------------------
    straight = _shear(response, k, mid)
    tops = []
    for a, b in bars:
        column = straight[:rows.start + 1, a:b].max(axis=1) > 0.6 * thr
        y = len(column) - 1
        while y > 0 and column[max(0, y - 2):y].any():
            y -= 1
        tops.append(y)
    top_row = int(np.median(tops))
    out["top_y"] = float(cy0 + top_row / s)

    # --- bails: a thin bridge across each gap, only at the top of the stumps ---
    straight_dist = _shear(dist, k, mid)
    bail_thr = max(_MIN_CONTRAST, 0.4 * thr)
    for i in range(2):
        g0, g1 = bars[i][1], bars[i + 1][0]
        inset = max(1, int(0.12 * (g1 - g0)))
        g0, g1 = g0 + inset, g1 - inset
        if g1 - g0 < 3:
            continue
        covered = straight_dist[:, g0:g1] > bail_thr
        open_columns = covered[rows].mean(axis=0) < 0.5        # not the blurred edge of a stump
        if open_columns.sum() < max(3, 0.5 * (g1 - g0)):
            continue
        filled = covered[:, open_columns].mean(axis=1)         # per row, share of the gap covered
        r0 = max(0, int(top_row - 0.06 * h_u))
        r1 = min(len(filled), int(top_row + 0.05 * h_u) + 1)          # a bail starts above this row
        thickest = 0.07 * h_u + 2.0 * s            # + 2 source pixels: compression smears a far bail
        for a, b in _runs(filled[r0:min(len(filled), int(r1 + thickest) + 1)] >= 0.8):
            a, b = a + r0, b + r0
            if a >= r1 or not 0.006 * h_u <= b - a <= thickest:
                continue
            below = filled[min(len(filled), int(b + 0.04 * h_u)):min(len(filled), int(b + 0.12 * h_u))]
            above = filled[max(0, int(a - 0.09 * h_u)):max(0, int(a - 0.04 * h_u))]
            if len(below) and below.mean() <= 0.3 and (not len(above) or above.mean() <= 0.3):
                out["bails"][i] = True
                break
    return out


# --------------------------------------------------------------------------
# White lines (creases)
# --------------------------------------------------------------------------
def line_support(frame: np.ndarray, m: float, c: float, u0: float, u1: float, set_width: float,
                 skip: Optional[Tuple[float, float]] = None) -> float:
    """Share of columns in [u0, u1] that carry white paint on the line v = m*u + c."""
    h, w = frame.shape[:2]
    u0, u1 = int(max(0, u0)), int(min(w - 1, u1))
    if u1 - u0 < 10:
        return 0.0
    reach = int(np.clip(0.25 * set_width, 6, 45))
    v0, v1 = m * u0 + c, m * u1 + c
    row0 = int(max(0, min(v0, v1) - 2 * reach))
    row1 = int(min(h, max(v0, v1) + 2 * reach + 1))
    if row1 - row0 < 8:
        return 0.0
    ridge = v5.paint_ridge_map(frame[:, u0:u1 + 1], row0, row1, set_width)
    tol = max(2, int(round(2.0 * v5.resolution_scale(w, h))))
    hit, total = 0, 0
    for i, u in enumerate(range(u0, u1 + 1)):
        if skip and skip[0] <= u <= skip[1]:
            continue
        v = int(round(m * u + c)) - row0
        if not 0 <= v < ridge.shape[0]:
            continue
        total += 1
        hit += bool(ridge[max(0, v - tol):v + tol + 1, i].max() >= 10.0)
    return hit / total if total else 0.0


def find_far_lines(img: np.ndarray, far: Any) -> List[Dict[str, float]]:
    """Parallel white lines around the far wicket (v = m*(u - uc) + c).

    The far popping and bowling creases are only a few pixels apart, so lines are separated by
    voting over one shared slope instead of removing a band around each fit.
    """
    h, w = img.shape[:2]
    sw = far.width
    uc = far.center[0]
    u0, u1 = int(max(0, uc - 9 * sw)), int(min(w, uc + 9 * sw + 1))
    row0, row1 = int(max(0, far.base - 1.0 * sw)), int(min(h, far.base + 3.0 * sw + 1))
    if u1 - u0 < 20 or row1 - row0 < 10:
        return []
    ridge = v5.paint_ridge_map(img[:, u0:u1], row0, row1, sw)
    thr = float(np.clip(0.35 * np.percentile(ridge, 99.5), 8.0, 40.0))
    keep = np.zeros(ridge.shape, bool)
    keep[1:-1] = (ridge[1:-1] >= ridge[:-2]) & (ridge[1:-1] > ridge[2:]) & (ridge[1:-1] > thr)
    ys, xs = np.nonzero(keep)
    u = xs + u0
    v = ys + row0
    outside = np.abs(u - uc) > 0.75 * sw                  # the stumps themselves are not paint
    u, v = u[outside].astype(float), v[outside].astype(float)
    if len(u) < 20:
        return []

    tol = max(1.0, v5.resolution_scale(w, h))
    best = None
    for m in np.linspace(-0.15, 0.15, 121):
        offsets = v - m * (u - uc)
        hist = np.bincount(np.clip(np.round(offsets - row0 + 50).astype(int), 0, None))
        score = float(np.sum(hist.astype(float) ** 2))
        if best is None or score > best[0]:
            best = (score, float(m), offsets)
    _, m, offsets = best

    lines: List[Dict[str, float]] = []
    free = np.ones(len(u), bool)
    for _ in range(6):
        if free.sum() < 20:
            break
        counts = np.array([np.count_nonzero(np.abs(offsets[free] - o) <= tol) for o in offsets[free]])
        centre = float(offsets[free][int(np.argmax(counts))])
        members = free & (np.abs(offsets - centre) <= tol)
        free &= np.abs(offsets - centre) > tol + 1.0
        cols = np.unique(u[members])
        if len(cols) < 10:
            continue
        span = float(cols.max() - cols.min())
        c = float(np.median(offsets[members]))
        lines.append({"m": m, "c": c, "u0": float(cols.min()), "u1": float(cols.max()), "span_sets": span / sw,
                      "coverage": len(cols) / (span + 1.0),
                      "contrast": _paint_contrast(img, m, c - m * uc, cols)})
    # A colour step (edge of the pitch) or ground grain also gives a ridge response. Paint is brighter
    # than BOTH sides, and the far creases are about equally bright.
    floor = max(_MIN_PAINT_CONTRAST, 0.35 * max((ln["contrast"] for ln in lines), default=0.0))
    return [ln for ln in lines if ln["contrast"] >= floor]


def _paint_contrast(img: np.ndarray, m: float, c: float, cols: np.ndarray) -> float:
    """Median amount by which the line v = m*u + c is brighter than the ground on both sides of it."""
    h, w = img.shape[:2]
    rows = m * cols + c
    row0, row1 = int(max(0, rows.min() - 16)), int(min(h, rows.max() + 17))
    smooth = cv2.blur(img[row0:row1].min(axis=2).astype(np.float32), (21, 1))
    u = cols.astype(int)
    v = np.clip(np.round(rows - row0).astype(int), 0, smooth.shape[0] - 1)

    def at(offset: int) -> np.ndarray:
        return smooth[np.clip(v + offset, 0, smooth.shape[0] - 1), u]

    peak = np.maximum(np.maximum(at(-1), at(0)), at(1))
    k = max(1.0, v5.resolution_scale(w, h))
    both_sides = [np.minimum(peak - at(-int(round(d * k))), peak - at(int(round(d * k)))) for d in (3, 5)]
    return float(np.median(np.maximum(*both_sides)))


# --------------------------------------------------------------------------
# Image quality and camera motion
# --------------------------------------------------------------------------
def blur_metric(grey: np.ndarray) -> float:
    """No-reference blur measure (Crete et al. 2007): 0 = sharp, 1 = fully blurred."""
    g = grey.astype(np.float32)
    values = []
    for axis, kernel in ((1, (9, 1)), (0, (1, 9))):
        original = np.abs(np.diff(g, axis=axis))
        reblurred = np.abs(np.diff(cv2.blur(g, kernel), axis=axis))
        total = float(original.sum())
        if total <= 1e-6:
            return 1.0
        values.append((total - float(np.maximum(0.0, original - reblurred).sum())) / total)
    return float(max(values))


def global_motion(prev: np.ndarray, curr: np.ndarray, max_corners: int, min_inliers: int
                  ) -> Optional[Tuple[float, float, float]]:
    """Dominant (background) motion between two grey images.

    Returns (largest corner displacement px, |rotation| deg, |scale - 1|), or None when it cannot
    be measured. Moving people are outliers of the RANSAC fit.
    """
    pts = cv2.goodFeaturesToTrack(prev, maxCorners=max_corners, qualityLevel=0.01, minDistance=10)
    if pts is None or len(pts) < min_inliers:
        return None
    moved, status, _ = cv2.calcOpticalFlowPyrLK(prev, curr, pts, None, winSize=(21, 21), maxLevel=3)
    ok = status.ravel() == 1
    if ok.sum() < min_inliers:
        return None
    matrix, inliers = cv2.estimateAffinePartial2D(pts[ok], moved[ok], method=cv2.RANSAC,
                                                  ransacReprojThreshold=1.0)
    if matrix is None or int(inliers.sum()) < min_inliers:
        return None
    h, w = prev.shape[:2]
    corners = np.array([[0, 0], [w, 0], [0, h], [w, h]], float)
    shifted = corners @ matrix[:, :2].T + matrix[:, 2]
    a, b = matrix[0, 0], matrix[1, 0]
    return (float(np.max(np.linalg.norm(shifted - corners, axis=1))),
            abs(math.degrees(math.atan2(b, a))), abs(math.hypot(a, b) - 1.0))
