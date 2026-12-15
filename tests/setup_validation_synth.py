"""
Synthetic setup test videos for tests/test_setup_validation.py (test data only, never used by the app).

A pitch is rendered through a known camera: both wickets (stumps and bails), the four creases and a
textured background so camera motion is measurable. The stump model is replaced by v5.StaticModel,
which returns the wicket boxes that a detector would report.
"""

import json
import os
import sys

import cv2
import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

import v5  # noqa: E402

W, H, FPS, FOCAL = 1080, 1920, 60.0, 2800.0
CAMERA = dict(position=(0.1, 1.8, -3.8), target=(0.0, 0.0, 6.0))
NEAR_Z, FAR_Z = 0.0, v5.PITCH_LENGTH_M


def camera(position=CAMERA["position"], target=CAMERA["target"]):
    return v5.synthetic_camera(W, H, focal=FOCAL, position=position, target=target)


def stump_model(cam, ends=(NEAR_Z, FAR_Z)):
    return v5.StaticModel([v5.synthetic_wicket_box(cam, z) for z in ends])


def intrinsics_file(folder, cam):
    path = os.path.join(folder, "intrinsics.json")
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(dict(camera_matrix=cam.K.tolist(), dist_coeffs=[0] * 5, image_size=[W, H]), fh)
    return path


def render(cam, *, wickets=(NEAR_Z, FAR_Z), stumps=None, bails=None,
           creases=(0.0, 1.22, v5.PITCH_LENGTH_M - 1.22, v5.PITCH_LENGTH_M)):
    """`stumps` maps a wicket z to the x positions drawn; `bails` maps it to the gaps (0, 1) with a bail."""
    stumps, bails = stumps or {}, bails or {}
    ss = 2
    img = np.full((H * ss, W * ss, 3), (45, 125, 50), np.uint8)

    def poly(world, color):
        p = cam.project(world) * ss
        cv2.fillPoly(img, [np.round(p * 16).astype(np.int32)], color, cv2.LINE_AA, 4)

    def ground(x0, x1, z0, z1, color):
        edge = ([(x, 0, z0) for x in np.linspace(x0, x1, 20)] + [(x1, 0, z) for z in np.linspace(z0, z1, 60)]
                + [(x, 0, z1) for x in np.linspace(x1, x0, 20)] + [(x0, 0, z) for z in np.linspace(z1, z0, 60)])
        poly(np.array(edge), color)

    def upright(x0, x1, y0, y1, z, color):
        poly([(x0, y0, z), (x1, y0, z), (x1, y1, z), (x0, y1, z)], color)

    half = v5.PITCH_WIDTH_M / 2
    ground(-half, half, -1.5, v5.PITCH_LENGTH_M + 1.5, (110, 165, 200))
    for z in creases:
        ground(-1.32, 1.32, z - 0.025, z + 0.025, (245, 245, 245))

    # static grain: ground detail for sharpness and optical flow (stumps are drawn on top, clean)
    rng = np.random.default_rng(3)
    grain = rng.integers(-8, 9, (H // 2, W // 2), np.int16)
    grain = cv2.resize(grain.astype(np.float32), (W * ss, H * ss), interpolation=cv2.INTER_NEAREST)
    img = np.clip(img.astype(np.float32) + grain[..., None], 0, 255).astype(np.uint8)
    for _ in range(500):                                  # outfield / crowd detail above the pitch
        x, y = int(rng.integers(0, W * ss)), int(rng.integers(0, int(0.28 * H * ss)))
        cv2.rectangle(img, (x, y), (x + int(rng.integers(8, 40)), y + int(rng.integers(8, 40))),
                      [int(c) for c in rng.integers(30, 220, 3)], -1)

    for z in sorted(wickets, reverse=True):
        for x in stumps.get(z, (-0.095, 0.0, 0.095)):
            upright(x - 0.019, x + 0.019, 0.0, 0.711, z, (30, 40, 190))
        for gap in bails.get(z, (0, 1)):
            x0 = -0.095 + 0.095 * gap
            upright(x0 - 0.008, x0 + 0.103, 0.711, 0.737, z, (30, 40, 190))
    return cv2.resize(img, (W, H), interpolation=cv2.INTER_AREA)


def write_video(path, frame, seconds=6.0, fps=FPS, shift=None, transform=None):
    """`shift(t) -> (dx, dy)` moves the camera; `transform(img)` changes the picture (blur, exposure)."""
    picture = transform(frame) if transform else frame
    writer = cv2.VideoWriter(path, cv2.VideoWriter_fourcc(*"mp4v"), fps, (W, H))
    if not writer.isOpened():
        raise RuntimeError("cannot write the synthetic video")
    for i in range(int(round(seconds * fps))):
        out = picture
        if shift is not None:
            dx, dy = shift(i / fps)
            out = cv2.warpAffine(picture, np.float32([[1, 0, dx], [0, 1, dy]]), (W, H),
                                 borderMode=cv2.BORDER_REFLECT)
        writer.write(out)
    writer.release()
    return path
