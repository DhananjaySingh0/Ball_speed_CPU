"""Runs the browser tests of frontend/static/live-gate.js (tests/frontend/live_gate.test.html) and of
frontend/static/input-validation.js (tests/frontend/input_validation.test.html) in a headless Chrome or Edge and
fails if any of them fails. Skipped when no such browser is installed (there is no Node here:
the frontend tests are plain browser scripts, so a browser is all they need)."""
import html
import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PAGES = {
    "live_gate": (ROOT / "tests" / "frontend" / "live_gate.test.html", 30),
    "input_validation": (ROOT / "tests" / "frontend" / "input_validation.test.html", 25),
    "plain_language": (ROOT / "tests" / "frontend" / "plain_language.test.html", 8),
}

_CANDIDATES = (
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
)
_NAMES = ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome", "msedge")


def find_browser():
    for name in _NAMES:
        found = shutil.which(name)
        if found:
            return found
    for path in _CANDIDATES:
        if os.path.exists(path):
            return path
    return None


@unittest.skipUnless(find_browser(), "no Chrome/Chromium/Edge found for the headless frontend tests")
class LiveGateFrontend(unittest.TestCase):
    def run_page(self, name):
        page, minimum = PAGES[name]
        profile = tempfile.mkdtemp(prefix="live_gate_chrome_")
        try:
            proc = subprocess.run(
                [find_browser(), "--headless=new", "--disable-gpu", "--no-sandbox", "--allow-file-access-from-files",
                 f"--user-data-dir={profile}", "--virtual-time-budget=20000", "--dump-dom", page.as_uri()],
                capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120)
        except subprocess.TimeoutExpired:
            self.fail("the frontend test page never finished (a hang, e.g. a start sequence that loops forever)")
        finally:
            shutil.rmtree(profile, ignore_errors=True)
        dom = proc.stdout
        match = re.search(r'<pre id="results">(.*?)</pre>', dom, re.S)
        results = html.unescape(match.group(1)) if match else dom[:500]
        self.assertIn('data-done="true"', dom, "the test page did not finish:\n" + results)
        self.assertIn('data-failed="0"', dom, "frontend tests failed:\n" + results)
        total = int(re.search(r'data-total="(\d+)"', dom).group(1))
        self.assertGreaterEqual(total, minimum, "the suite ran fewer tests than expected:\n" + results)

    def test_live_gate_suite_passes(self):
        self.run_page("live_gate")

    def test_input_validation_suite_passes(self):
        self.run_page("input_validation")

    def test_plain_language_suite_passes(self):
        self.run_page("plain_language")


if __name__ == "__main__":
    unittest.main()
