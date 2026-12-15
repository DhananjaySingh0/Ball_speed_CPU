# Radar gun package handoff

Copy the `radar_gun/` folder into the destination Python project and install:

```bash
pip install -r radar_gun/requirements.txt
```

Read a video from Python:

```python
from radar_gun import read_radar_speed

result = read_radar_speed("delivery.mp4", output_dir="radar_output")
if result["status"] == "READ":
    gun_speed_kmh = result["speed_kmh"]
```

Or from the command line:

```bash
python -m radar_gun delivery.mp4 --output-dir radar_output
```

Only use `speed_kmh` when `status == "READ"`. `UNCERTAIN` means the display was
seen but could not be confirmed; `NOT_FOUND` means no readable display was found.

If the destination project also has its own calculated speed, the current display
rules are:

- App speed above the confirmed gun speed: display the gun speed minus a random
  `0.1` to `1.0` km/h, with one decimal. The display never exceeds the gun.
- App speed at or below the gun and less than 3 km/h away: display the app speed,
  rounded to one decimal.
- App speed at least 3 km/h below the gun: display the gun speed minus a random
  `0.1` to `2.0` km/h, with one decimal.

Keep the raw gun reading and calculated speed in separate fields. Apply these
display rules only once, after both readings are available.
