/**
 * PLAIN LANGUAGE
 *
 * One place that turns what the system reports into words an ordinary cricket player understands.
 * Every screen asks this file for its wording about checks, progress and problems, so no technical term,
 * error code, file path or developer message reaches the page.
 *
 * It only changes WORDS. Pass/fail, numbers and thresholds always come from the backend and are never altered here
 * (only their units are written out in full, for example "px" becomes "pixels").
 */
(function (root, factory) {
  'use strict';
  const exported = factory();
  if (typeof module === 'object' && module.exports) module.exports = exported;
  root.PlainText = exported;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // --------------------------------------------------------------------------
  // The ten camera checks
  // --------------------------------------------------------------------------
  const CHECK_NAMES = {
    near_wicket: 'Stumps closest to the camera',
    far_wicket: 'Stumps at the far end',
    near_crease: 'Crease line closest to the camera',
    far_crease: 'Crease line at the far end',
    middle_stump_alignment: 'Camera lined up with the pitch',
    camera_alignment: 'Camera position',
    camera_stability: 'Camera held steady',
    video_quality: 'Picture quality',
    metric_calibration: 'Pitch measurements',
    continuous_verification: 'Steady for the whole test'
  };

  const CHECK_PASS = {
    near_wicket: 'All 3 stumps and both bails are clearly visible.',
    far_wicket: 'All 3 stumps and both bails are clearly visible.',
    near_crease: 'The crease line is clearly visible and in the right place.',
    far_crease: 'The crease line is clearly visible and in the right place.',
    middle_stump_alignment: 'The pitch is lined up straight in the picture.',
    camera_alignment: 'The camera is at a good height and distance.',
    camera_stability: 'The camera stayed steady.',
    video_quality: 'The picture is sharp, well lit and smooth.',
    metric_calibration: 'The pitch can be measured accurately from this picture.',
    continuous_verification: 'Everything stayed right for the whole test.'
  };

  const WICKET_FAIL = {
    missing: 'We could not find the stumps at this end. Make sure they are fully in view and not blocked, then try again.',
    small: 'The stumps look too small in the picture. Move the camera a little closer, then try again.',
    other: 'We could not clearly see all 3 stumps and both bails at this end. Make sure they are fully in view, well lit and not blocked, then try again.'
  };

  const CHECK_FAIL = {
    near_wicket: WICKET_FAIL,
    far_wicket: WICKET_FAIL,
    near_crease: {
      other: 'We could not clearly see the crease line closest to the camera. Make sure the line is clean, fully in view and not hidden, then try again.'
    },
    far_crease: {
      other: 'We could not clearly see the crease line at the far end. Make sure the line is clean, fully in view and not hidden, then try again.'
    },
    middle_stump_alignment: {
      other: 'The pitch does not look straight in the picture. Move the camera so the pitch runs straight up the middle of the picture, then try again.'
    },
    camera_alignment: {
      other: 'The camera is not in the best spot. Place it behind the stumps, at about the height of the stumps or a little higher, in the middle, then try again.'
    },
    camera_stability: {
      short: 'The test video was too short to check if the camera stays steady. Record a longer video, then try again.',
      other: 'The camera moved while recording. Put it on a stand or tripod and keep it still, then try again.'
    },
    video_quality: {
      other: 'The picture is not good enough. It may be blurry, too dark, too bright or not smooth. Clean the lens, use good light, choose a higher quality setting on your camera, then try again.'
    },
    metric_calibration: {
      other: 'We could not match the picture to the real pitch. Make sure both sets of stumps and the crease lines are clearly visible, then try again.'
    },
    continuous_verification: {
      short: 'The test video was too short. Record a longer video with the camera fixed and the whole pitch in view, then try again.',
      other: 'Everything was not right for long enough. Keep the camera still with the whole pitch in view for the full test, then try again.'
    }
  };

  function checkName(key, fallback) {
    return CHECK_NAMES[key] || safeMessage(fallback, 'Camera check');
  }

  /** A plain sentence for one check: what happened and, for a problem, what to do next. */
  function checkReason(check) {
    const key = check && check.key;
    const raw = String((check && check.reason) || '').toLowerCase();
    if (check && check.status === 'PASS') return CHECK_PASS[key] || 'This check passed.';
    const set = CHECK_FAIL[key];
    if (!set) return 'This check did not pass. Please check your camera setup and try again.';
    if (/not verified|could not be verified|interrupted|did not run/.test(raw)) {
      return 'We could not complete this check. Please try again with a clear video.';
    }
    if (set.missing && /not detected|not found|cannot be located|no reliable/.test(raw)) return set.missing;
    if (set.small && /too small|only .* px tall/.test(raw)) return set.small;
    if (set.short && /too short|only .* s long|at least .* s/.test(raw)) return set.short;
    return set.other;
  }

  function statusWord(status) {
    return status === 'PASS' ? 'Passed' : 'Needs attention';
  }

  function overallWord(status) {
    if (status === 'PASS') return 'Camera setup is good';
    if (status === 'FAIL') return 'Camera setup needs attention';
    return 'Result not available';
  }

  // --------------------------------------------------------------------------
  // Measured values next to what is expected
  // --------------------------------------------------------------------------
  const MEASURE_NAMES = {
    'Detected in sampled frames': 'How often it was seen in the video',
    'Wicket height': 'Height of the stumps in the picture',
    'Stumps verified': 'Stumps found',
    'Bails verified': 'Bails found',
    'Painted-line coverage': 'How much of the line is visible',
    'Distance from near wicket': 'Distance from the stumps',
    'Distance in front of far bowling crease': 'Distance from the far-end line',
    'Middle-stump axis tilt': 'Tilt of the pitch in the picture',
    'Near middle stump off centre': 'Nearest stumps away from the middle',
    'Far middle stump off centre': 'Far stumps away from the middle',
    'Camera height': 'Camera height',
    'Camera distance behind near wicket': 'Camera distance behind the stumps',
    'Camera sideways offset': 'Camera sideways shift',
    'Largest frame-to-frame movement': 'Biggest sudden shake',
    'Largest drift from the first frame': 'Biggest slow drift',
    'Largest rotation': 'Biggest twist',
    'Movement not measurable': 'Moments we could not check for shake',
    'Resolution': 'Picture size',
    'Measured frame rate': 'Smoothness (frames per second)',
    'Late or dropped frames': 'Choppy moments',
    'Blur (0 sharp - 1 blurred)': 'Blurriness (0 is sharp, 1 is very blurry)',
    'Blurred frames': 'Blurry moments',
    'Mean brightness': 'Brightness',
    'Pure-white pixels': 'Washed-out bright areas',
    'Pure-black pixels': 'Very dark areas',
    'Reprojection error': 'How closely the pitch lines fit the picture',
    'Calibration status': 'Pitch measurement check',
    'DRS line between the wickets': 'Straight line between the two sets of stumps',
    'Longest run with every condition met': 'Longest stretch where everything was right'
  };

  function measureName(name) {
    return MEASURE_NAMES[name] || 'Measurement';
  }

  /** Writes units and symbols out in everyday words. The number itself is never changed. */
  function measureValue(text) {
    let s = String(text === undefined || text === null ? '' : text);
    if (/^valid$/i.test(s.trim())) return 'Good';
    if (/^invalid$/i.test(s.trim())) return 'Not good';
    return s
      .replace(/>=\s*/g, 'at least ')
      .replace(/<=\s*/g, 'at most ')
      .replace(/\+\/-/g, 'give or take')
      .replace(/\s*px\b/g, ' pixels')
      .replace(/\s*deg\b/g, '°')
      .replace(/\bFPS\b/g, 'frames per second')
      .replace(/(\d)\s*s\b/g, '$1 seconds')
      .replace(/long side/g, 'longest side')
      .replace(/to count stumps/g, 'to see the stumps')
      .replace(/\s+-\s+/g, ' to ')
      .replace(/(\d)\s*-\s*(\d)/g, '$1 to $2');
  }

  // --------------------------------------------------------------------------
  // Progress messages
  // --------------------------------------------------------------------------
  const STAGES = [
    [/initializ|starting$/i, 'Getting ready...'],
    [/uploading/i, 'Uploading your video...'],
    [/waiting for the setup/i, 'Waiting for your test video...'],
    [/starting the live|live camera/i, 'Starting the live camera...'],
    [/decoding|validating input|input video/i, 'Checking your video...'],
    [/normaliz/i, 'Getting your video ready...'],
    [/loading.*model/i, 'Getting ready to analyse your video...'],
    [/detecting both wickets|wickets/i, 'Finding the stumps...'],
    [/counting stumps|stumps and bails/i, 'Checking the stumps and bails...'],
    [/popping crease|creases/i, 'Checking the crease lines...'],
    [/alignment|stability|picture quality/i, 'Checking camera position and picture quality...'],
    [/continuous/i, 'Making sure everything stays right for long enough...'],
    [/diagnostic|preview/i, 'Preparing a picture of the results...'],
    [/calibrat.*speed|metric|calibrating|calibration|tracking|velocity|speed estimation|kinematic|stride/i,
      'Following the ball and working out its speed...'],
    [/validating.*(result|speed)|speed result/i, 'Checking the speed result...'],
    [/rendering|annotated|broadcast/i, 'Creating your video with the speed on it...'],
    [/excel|summary/i, 'Preparing your report...'],
    [/json|writing/i, 'Saving your results...'],
    [/complete|finished|done|success/i, 'All done!'],
    [/validat/i, 'Checking your camera setup...']
  ];

  function stage(text, fallback) {
    const raw = String(text || '');
    // frame counts such as 500 would otherwise be taken for an error code below
    if (/^Looking for the ball: frame \d+ of \d+\.\.\.$/.test(raw)) return raw;
    if (/\.\.\.$/.test(raw) && !TECHNICAL.test(raw) && !/initializ/i.test(raw)) return raw;   // already in plain words
    for (const [pattern, words] of STAGES) if (pattern.test(raw)) return words;
    return fallback || 'Working on it...';
  }

  // --------------------------------------------------------------------------
  // Problems
  // --------------------------------------------------------------------------
  // Anything that looks like it was written for a developer is replaced, never shown.
  const TECHNICAL = new RegExp([
    'traceback', 'exception', 'errno', 'stack', 'undefined', '\\bnull\\b', '\\bnan\\b', 'http', 'status \\d', '\\b[45]\\d\\d\\b',
    'json', '\\bapi\\b', '\\bv5\\b', 'kinematic', 'tensor', 'cuda', 'backend', 'endpoint', 'websocket', 'socket', 'parse',
    'decode', 'codec', 'token', '\\.py', '\\.mp4', '\\.json', '[A-Za-z]:\\\\', '\\\\', '/[a-z_]+/[a-z_]', '[{}\\[\\]]',
    'orientation', 'homography', 'calibrat', 'reprojection', '\\bdrs\\b', '\\bpx\\b', 'validation', 'session', 'server',
    'uuid', 'task id', '[a-z]error\\b', 'error:', '\\w+_\\w+', 'object', 'argument', 'invalid ', 'failed to', 'unexpected'
  ].join('|'), 'i');

  function safeMessage(raw, fallback) {
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (!text || text.length > 220 || TECHNICAL.test(text)) return fallback;
    return text;
  }

  const FRIENDLY_PROBLEMS = [
    [/corrupt|unreadable|could not open|not a readable|decod|fewer than 2|no frames|damaged/i,
      'We could not read this video. It may be damaged or in a format we do not support. Please choose another video.'],
    [/empty/i, 'This video file is empty. Please choose another video.'],
    [/not found|no such/i, 'We could not find this video any more. Please upload it again.'],
    [/too large|exceeds|size/i, 'This video is too large. Please choose a video under 500 MB.'],
    [/format|unsupported|extension/i, 'This video type is not supported. Please use an MP4, MOV, AVI or WEBM video.'],
    [/player/i, 'The player name can only use letters, numbers, spaces, dashes and underscores.'],
    [/camera/i, 'The camera could not be used. Please check it is connected and allowed, then try again.']
  ];

  /**
   * The words to show for a problem. `raw` is whatever the server or browser said; it is only shown when it is already
   * plain, otherwise a friendly sentence for the kind of problem (or `fallback`) is shown. Nothing technical is shown.
   */
  function problem(raw, fallback) {
    const text = typeof raw === 'string' ? raw : (raw && raw.message) || '';
    const safe = safeMessage(text, '');
    if (safe) return safe;
    for (const [pattern, words] of FRIENDLY_PROBLEMS) if (pattern.test(text)) return words;
    return fallback || 'Something went wrong. Please try again.';
  }

  /** Why a speed could not be measured. The reason from the engine is technical, so it is never shown as it is. */
  function speedNote(raw) {
    const safe = safeMessage(typeof raw === 'string' ? raw : '', '');
    return safe || 'We could not measure the speed clearly. Try a video where the ball and both sets of stumps are clearly visible.';
  }

  return {
    checkName, checkReason, statusWord, overallWord,
    measureName, measureValue,
    stage, problem, safeMessage, speedNote,
    CHECK_NAMES
  };
});
