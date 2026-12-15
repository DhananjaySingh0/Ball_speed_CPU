"""
Command line: python -m radar_gun video1.mp4 [video2.mov ...] [--output-dir DIR]

Prints one JSON line per video.
"""

import argparse
import json
import os
import time

from .reader import read_radar_speed


def main() -> None:
    parser = argparse.ArgumentParser(prog="python -m radar_gun",
                                     description="Read the radar gun speed shown in a delivery video.")
    parser.add_argument("video", nargs="+", help="Video file(s)")
    parser.add_argument("--output-dir", default=None, help="Save radar_frame.jpg here "
                        "(one sub-folder per video when several are given)")
    args = parser.parse_args()
    for path in args.video:
        out = args.output_dir
        if out and len(args.video) > 1:
            out = os.path.join(out, os.path.splitext(os.path.basename(path))[0])
        t0 = time.time()
        res = read_radar_speed(path, output_dir=out)
        res["elapsed_s"] = round(time.time() - t0, 1)
        print(json.dumps({"video": os.path.basename(path), **res}), flush=True)


if __name__ == "__main__":
    main()
