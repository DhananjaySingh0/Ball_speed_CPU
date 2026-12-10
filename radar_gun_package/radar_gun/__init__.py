"""
radar_gun: read the speed shown on a handheld radar gun's LCD in a video.

Self-contained: it needs only opencv-python, numpy and rapidocr_onnxruntime
(see requirements.txt) and imports nothing from the app it lives in, so this
folder can be copied into any other project as is.

    from radar_gun import read_radar_speed

    result = read_radar_speed("delivery.mp4", output_dir="out/")
    if result["status"] == "READ":
        print(result["speed_kmh"], result["frame_image"])

See README.md for the full result format.
"""

from .reader import (
    FRAME_IMAGE_NAME,
    MAX_KMH,
    MIN_KMH,
    decode_seven_segment,
    ocr_available,
    read_radar_speed,
)

__version__ = "1.0.0"

__all__ = [
    "read_radar_speed",
    "ocr_available",
    "decode_seven_segment",
    "FRAME_IMAGE_NAME",
    "MIN_KMH",
    "MAX_KMH",
]
