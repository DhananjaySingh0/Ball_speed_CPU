/*
 * Tests for frontend/static/plain-language.js: every message a person can see must be plain words.
 * No dependencies: open plain_language.test.html in a browser, or let tests/test_live_gate_frontend.py run it.
 */
(function () {
  'use strict';

  const PT = window.PlainText;
  const tests = [];
  const test = (name, fn) => tests.push({ name, fn });
  const assert = (cond, msg) => { if (!cond) throw new Error(msg || 'assertion failed'); };
  const eq = (actual, expected, msg) => {
    const a = JSON.stringify(actual);
    const b = JSON.stringify(expected);
    if (a !== b) throw new Error(`${msg || 'not equal'}\n  actual:   ${a}\n  expected: ${b}`);
  };

  // Words a cricket player should never meet on the website.
  const TECH = /\b(px|FPS|DRS|V5|JSON|API|HTTP|WebSocket|telemetry|kinematic\w*|homography|reprojection|calibrat\w*|validation|session|server|traceback|exception|null|undefined|NaN|PASS|FAIL)\b|OVERALL|[A-Za-z]:\\|\.py\b|\b[45]\d\d\b/i;
  const noTech = (text, what) => assert(!TECH.test(text), `technical wording in ${what}: "${text}"`);

  const KEYS = ['near_wicket', 'far_wicket', 'near_crease', 'far_crease', 'middle_stump_alignment', 'camera_alignment',
    'camera_stability', 'video_quality', 'metric_calibration', 'continuous_verification'];

  test('every check has a plain name, a plain pass message and a plain problem message that says what to do', () => {
    KEYS.forEach((key) => {
      noTech(PT.checkName(key, 'x'), `name of ${key}`);
      noTech(PT.checkReason({ key, status: 'PASS', reason: 'verified' }), `pass message of ${key}`);
      const raws = ['', 'not detected', 'only 20 px tall: too small', 'the test video is only 2.0 s long', 'not verified: boom',
        'reprojection error 3 px exceeds 2 px', 'Traceback ValueError at C:\\a\\b.py'];
      raws.forEach((reason) => {
        const text = PT.checkReason({ key, status: 'FAIL', reason });
        noTech(text, `problem message of ${key} for "${reason}"`);
        assert(/try again|record again|Please/i.test(text), `no next step for ${key}: ${text}`);
      });
    });
  });

  test('the raw reason of the engine is never shown', () => {
    const text = PT.checkReason({ key: 'metric_calibration', status: 'FAIL', reason: 'reprojection error 3.2 px exceeds 2.0 px' });
    assert(!/3\.2|reprojection/.test(text), text);
  });

  test('specific problems get a specific plain message', () => {
    assert(/could not find the stumps/.test(PT.checkReason({ key: 'near_wicket', status: 'FAIL', reason: 'Near wicket was not detected' })));
    assert(/too small/.test(PT.checkReason({ key: 'far_wicket', status: 'FAIL', reason: 'Far wicket is only 12 px tall: too small' })));
    assert(/too short/.test(PT.checkReason({ key: 'camera_stability', status: 'FAIL', reason: 'the video is too short to measure camera movement' })));
    assert(/could not complete this check/.test(PT.checkReason({ key: 'video_quality', status: 'FAIL', reason: 'not verified: the validation was interrupted' })));
  });

  test('result words', () => {
    eq([PT.statusWord('PASS'), PT.statusWord('FAIL')], ['Passed', 'Needs attention']);
    eq([PT.overallWord('PASS'), PT.overallWord('FAIL'), PT.overallWord(null)],
      ['Camera setup is good', 'Camera setup needs attention', 'Result not available']);
  });

  test('measurements: names and units are written in everyday words, numbers are untouched', () => {
    [['Reprojection error', '0.9 px', '<= 0.5 px'], ['Measured frame rate', '29.5 FPS', '>= 28.0 FPS'],
      ['Middle-stump axis tilt', '4.2 deg', '<= 3 deg'], ['Longest run with every condition met', '3.1 s', '>= 5 s'],
      ['DRS line between the wickets', 'invalid', 'valid'], ['Camera height', '1.4 m', '1.0 - 2.5 m'],
      ['Resolution', '1280x720', 'long side >= 1280 px, short side >= 720 px']].forEach(([name, measured, expected]) => {
      noTech(PT.measureName(name), `name "${name}"`);
      noTech(PT.measureValue(measured), `value "${measured}"`);
      noTech(PT.measureValue(expected), `value "${expected}"`);
    });
    eq(PT.measureValue('0.9 px'), '0.9 pixels');
    eq(PT.measureValue('>= 5'), 'at least 5');
    eq(PT.measureValue('<= 3 deg'), 'at most 3°');
    eq(PT.measureValue('1.0 - 2.5 m'), '1.0 to 2.5 m');
    eq(PT.measureValue('valid'), 'Good');
    eq(PT.measureValue('invalid'), 'Not good');
    eq(PT.measureValue('29.5 FPS'), '29.5 frames per second');
    eq(PT.measureValue('3.1 s'), '3.1 seconds');
    eq(PT.measureName('Something new'), 'Measurement');
  });

  test('progress messages from the engines become plain words', () => {
    ['Initializing V5 bowling analysis engine...', 'Validating input video', 'Normalizing rotated video frames',
      'Loading V5 detection models', 'Running V5 calibration, ball tracking, and 3D speed estimation',
      'Validating V5 speed result', 'Rendering annotated broadcast video', 'Generating Excel summary report',
      'Writing JSON report', 'Analysis complete', 'Analysis finished successfully.', 'Decoding the setup test video',
      'Detecting both wickets', 'Counting stumps and bails', "Calibrating with the speed engine's calibration",
      'Checking the popping creases', 'Checking alignment, stability and picture quality', 'Running continuous verification',
      'Drawing the diagnostic preview', 'Starting', 'Validation finished', 'Uploading the setup clip', 'Something unexpected']
      .forEach((raw) => {
        const text = PT.stage(raw);
        noTech(text, `progress "${raw}"`);
        assert(text.length > 3, 'empty message');
      });
    eq(PT.stage('Rendering annotated broadcast video'), 'Creating your video with the speed on it...');
    eq(PT.stage('Something unexpected'), 'Working on it...');
    eq(PT.stage('', 'Please wait...'), 'Please wait...');
    eq(PT.stage('Checking your camera setup...'), 'Checking your camera setup...', 'plain words are kept');
  });

  test('problems: developer wording, paths and codes are replaced; plain text is kept', () => {
    [
      'Traceback (most recent call last): ValueError', 'Corrupted or unreadable video file: C:\\Users\\a\\b.mp4',
      'Invalid video FPS (0) in: /srv/app/x.mp4', 'Request failed with status 500', 'Failed to fetch', 'KeyError: video_path',
      'Could not open video for orientation normalization: C:\\x.mp4', 'JSON parse error', 'Required V5 model not found'
    ].forEach((raw) => {
      const text = PT.problem(raw, 'Something went wrong. Please try again.');
      noTech(text, `problem "${raw}"`);
      assert(text !== raw, `shown as it is: ${raw}`);
    });
    eq(PT.problem('Wrong password.', 'x'), 'Wrong password.');
    eq(PT.problem('Please choose a video file.', 'x'), 'Please choose a video file.');
    eq(PT.problem('', 'Fallback.'), 'Fallback.');
    eq(PT.problem(null, 'Fallback.'), 'Fallback.');
    eq(PT.problem(new Error('Traceback at x.py'), 'Fallback.'), 'Fallback.');
    assert(/damaged|format/.test(PT.problem('Corrupted or unreadable video file: C:\\x.mp4')), 'a damaged video has its own message');
    assert(PT.problem('x'.repeat(500), 'Short.') === 'Short.', 'a very long message is not shown');
  });

  test('the reason a speed could not be measured is plain', () => {
    noTech(PT.speedNote('V5 report missing or invalid.'), 'speed note');
    noTech(PT.speedNote('QC rejected: reprojection 9 px'), 'speed note');
    noTech(PT.speedNote(null), 'speed note');
    assert(/clearly visible/.test(PT.speedNote('Traceback')), 'it says what to do');
    eq(PT.speedNote('The ball was hidden behind the batter.'), 'The ball was hidden behind the batter.');
  });

  // ---- run -----------------------------------------------------------------
  (async function run() {
    const out = document.getElementById('results');
    let failed = 0;
    for (const t of tests) {
      try {
        await t.fn();
        out.textContent += `PASS  ${t.name}\n`;
      } catch (e) {
        failed += 1;
        out.textContent += `FAIL  ${t.name}\n      ${String(e && e.message).replace(/\n/g, '\n      ')}\n`;
      }
    }
    out.textContent += `\n${tests.length - failed} passed, ${failed} failed\n`;
    document.body.dataset.failed = String(failed);
    document.body.dataset.total = String(tests.length);
    document.body.dataset.done = 'true';
  })();
})();
