# radar_gun

Reads the speed shown on a handheld radar gun's LCD in a video, and saves the frame it was read from.

The package is self-contained. It needs only OpenCV, numpy and RapidOCR, and it imports nothing from the app around it. To use it in another project, copy this `radar_gun/` folder into that project.

## Install

```bash
pip install -r radar_gun/requirements.txt
```

The OCR models ship inside the `rapidocr_onnxruntime` wheel, so reading works offline.

## Use

```python
from radar_gun import read_radar_speed

result = read_radar_speed("delivery.mp4", output_dir="out/delivery_1")

if result["status"] == "READ":
    print(result["speed_kmh"])       # e.g. 128.0
    print(result["frame_image"])     # out/delivery_1/radar_frame.jpg
else:
    print(result["message"])         # why there is no speed
```

`output_dir` is optional. Without it, nothing is written to disk.

`progress_callback` is optional too. When given, it is called with a fraction from 0.0 to 1.0 as frames are read.

From the command line:

```bash
python -m radar_gun video1.mp4 video2.mov --output-dir out/
```

This prints one JSON line per video. When several videos are given, each one gets its own sub-folder.

## Result

| `status` | Meaning | `speed_kmh` |
|---|---|---|
| `READ` | The gun's reading was found and confirmed | the speed |
| `UNCERTAIN` | A gun display was seen, but its number could not be confirmed. Check `frame_image` by eye. | `None` (the unconfirmed number is in `candidate_kmh`) |
| `NOT_FOUND` | No readable radar gun in the video | `None` |
| `UNAVAILABLE` | `rapidocr_onnxruntime` is not installed | `None` |

A wrong speed is worse than none, so only a confirmed reading is returned as `speed_kmh`. Use it only when `status == "READ"`.

Other fields:

| Field | Description |
|---|---|
| `unit` | `KPH` or `MPH`, as shown on the gun. MPH readings are converted, so `speed_kmh` is always in km/h. |
| `raw_value` | The number exactly as shown on the display |
| `frame_index`, `time_s` | The frame the speed was read from |
| `confidence` | The winning number's share of all readings, from 0 to 1 |
| `votes` | How many frames showed the winning number |
| `frames_scanned` | How many frames were read |
| `problems` | Why an `UNCERTAIN` reading was not confirmed |
| `readings` | Every individual reading, for debugging |
| `frame_image` | Path to the full frame with the LCD boxed: green when confirmed, orange when not |
| `message` | A one-line summary |

## How it reads the gun

1. Frames are read newest first, because the gun keeps showing the previous delivery's speed until it measures the new one.
2. OCR finds text on each frame. Its digits are decoded as a seven-segment display, which is more reliable on the gun's LCD than general OCR.
3. A number counts only if it looks like the gun's display: a KPH/MPH label next to it, or a pale, even LCD background.
4. The winning number must be read twice and hold most of the votes. If it is not, the frames around the gun are read more closely before the result is given as `UNCERTAIN`.

The tuning constants are at the top of `reader.py`.

## Tests

From the folder that contains `radar_gun/`:

```bash
python -m pytest radar_gun/tests
```

`test_imports_nothing_from_the_host_app` fails if anything outside OpenCV, numpy, RapidOCR and the standard library is imported. It keeps the package copyable.
