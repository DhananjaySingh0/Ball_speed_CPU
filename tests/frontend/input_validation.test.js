/*
 * Tests for frontend/static/input-validation.js: following the automatic setup validation of an uploaded video and
 * showing its complete report. No dependencies: open input_validation.test.html in a browser, or let
 * tests/test_live_gate_frontend.py run it in headless Chrome.
 *
 * The controller is tested with fakes for the backend and the screen; the card against the real DOM.
 */
(function () {
  'use strict';

  const { createApi, createController, createCardUi, renderFailureSummary } = window.InputValidation;
  const { GateError } = window.LiveGate;

  const tests = [];
  const test = (name, fn) => tests.push({ name, fn });
  const assert = (cond, msg) => { if (!cond) throw new Error(msg || 'assertion failed'); };
  const eq = (actual, expected, msg) => {
    const a = JSON.stringify(actual);
    const b = JSON.stringify(expected);
    if (a !== b) throw new Error(`${msg || 'not equal'}\n  actual:   ${a}\n  expected: ${b}`);
  };

  // ---- fixtures: what GET /api/video/validation/{id} returns -----------------
  const CHECKS = [
    ['near_wicket', 'Near wicket - 3 stumps + 2 bails'], ['far_wicket', 'Far wicket - 3 stumps + 2 bails'],
    ['near_crease', 'Near popping crease'], ['far_crease', 'Far popping crease'],
    ['middle_stump_alignment', 'Middle stump alignment'], ['camera_alignment', 'Camera alignment'],
    ['camera_stability', 'Camera stability'], ['video_quality', 'Focus, exposure and FPS'],
    ['metric_calibration', 'Metric calibration'], ['continuous_verification', 'Continuous verification']
  ];

  function finished(failedKeys, fileName) {
    const failed = new Set(failedKeys);
    const checks = CHECKS.map(([key, label], i) => ({
      key, label, status: failed.has(key) ? 'FAIL' : 'PASS',
      reason: failed.has(key) ? `${label} did not meet its limit (reason ${i})` : 'verified',
      measurements: [{ name: 'Value', measured: failed.has(key) ? `${i} of 9` : '9', expected: '>= 5' }]
    }));
    const passed = checks.filter((c) => c.status === 'PASS').length;
    return {
      id: 'r1', state: 'COMPLETED', complete: true, passed: failed.size === 0,
      video: { file_name: fileName || 'ball1_guest.mp4' },
      validation: {
        validation_id: 'v1', job_status: 'COMPLETED', status: failed.size ? 'FAIL' : 'PASS',
        timestamp: '2026-12-09T10:00:00+00:00', total_checks: 10, passed_checks: passed,
        failed_checks: 10 - passed, failure_reasons: [], checks, preview_image: null, error: null
      },
      error: null
    };
  }
  const running = (pct, state) => ({ id: 'r1', state: state || 'RUNNING', complete: false, passed: null,
    video: { file_name: 'ball1_guest.mp4' }, validation: state === 'QUEUED' ? null : { stage: 'Detecting both wickets', progress_pct: pct }, error: null });
  const errored = (message) => ({ id: 'r1', state: 'ERROR', complete: true, passed: null,
    video: { file_name: 'ball1_guest.mp4' }, validation: null, error: { message } });
  const upload = (validation) => ({ file_name: 'ball1_guest.mp4', file_path: '/x/ball1_guest.mp4', validation });

  /** `polls`: the GET answers in order (the last repeats); an Error in the list is thrown instead. */
  function harness(polls, options) {
    const log = [];
    const queue = polls.slice();
    const api = {
      get: async (id) => {
        log.push(`get:${id}`);
        const next = queue.length > 1 ? queue.shift() : queue[0];
        if (next instanceof Error) throw next;
        return JSON.parse(JSON.stringify(next));
      }
    };
    const ui = {
      showProgress: (p) => log.push(`progress:${p.state}:${Math.round(p.pct)}`),
      showReport: (v) => log.push(`report:${v.validation.status}`),
      showError: (e) => log.push(`error:${e.message}`),
      clear: () => log.push('clear')
    };
    const controller = createController({ api, ui, sleep: async () => {}, options: Object.assign({ maxPollFailures: 3 }, options) });
    return { controller, log };
  }

  // ===========================================================================
  // Scenario 1: passes all
  // ===========================================================================
  test('1. video passes every check: waits for the report, then shows PASS', async () => {
    const h = harness([running(30), running(70), finished([])]);
    const result = await h.controller.run(upload(running(0)));
    eq([result.outcome, result.passed], ['COMPLETED', true]);
    eq(h.log.filter((e) => e.startsWith('get:')).length, 3, 'polled until the validation was complete');
    assert(h.log.indexOf('report:PASS') > h.log.lastIndexOf('progress:RUNNING:70'), h.log.join(', '));
    assert(!h.log.some((e) => e.startsWith('error')));
  });

  test('1b. a validation that is already complete in the upload response needs no polling', async () => {
    const h = harness([finished([])]);
    const result = await h.controller.run(upload(finished([])));
    eq(result.outcome, 'COMPLETED');
    eq(h.log.filter((e) => e.startsWith('get:')).length, 0);
    assert(h.log.includes('report:PASS'));
  });

  test('queued behind another validation: progress says so, then the report arrives', async () => {
    const h = harness([running(0, 'QUEUED'), finished(['near_wicket'])]);
    const result = await h.controller.run(upload(running(0, 'QUEUED')));
    eq([result.outcome, result.passed], ['COMPLETED', false]);
    assert(h.log.some((e) => e.startsWith('progress:QUEUED')));
  });

  // ===========================================================================
  // Scenarios 2, 3, 4: one, several, all checks fail: nothing is hidden
  // ===========================================================================
  const cardParts = () => {
    const card = document.getElementById('card');
    const body = document.getElementById('body');
    const oldToggle = document.getElementById('toggle');          // a fresh button: no listeners from earlier tests
    const toggle = oldToggle.cloneNode(true);
    oldToggle.replaceWith(toggle);
    const label = document.getElementById('file');
    return { card, body, toggle, label, ui: createCardUi({ document, card, body, toggle, fileLabel: label }) };
  };

  function checkReportShows(failedKeys) {
    const c = cardParts();
    const view = finished(failedKeys);
    const before = JSON.stringify(view);
    c.ui.showReport(view);
    const failed = [...c.body.querySelectorAll('.lg-check.fail')];
    const passedRows = [...c.body.querySelectorAll('.lg-check.pass')];
    eq(failed.length, failedKeys.length, 'every failed check is in the report');
    eq(passedRows.length, 10 - failedKeys.length, 'the passed checks are listed too');
    eq(failed.map((n) => n.dataset.check), CHECKS.map((x) => x[0]).filter((k) => failedKeys.includes(k)));
    // the quick list names every failed check with its reason
    const summary = [...c.body.querySelectorAll('.iv-failed li')];
    eq(summary.map((n) => n.dataset.check), failed.map((n) => n.dataset.check), 'the summary lists every failure');
    // and each failed check carries state, reason, measured value and expected threshold
    failed.forEach((li) => {
      eq(li.querySelector('.lg-state').textContent, 'Needs attention');
      assert(/try again/.test(li.querySelector('.lg-reason').textContent), 'what to do next is missing');
      const cells = [...li.querySelectorAll('tbody td')].map((n) => n.textContent);
      eq(cells[2], 'at least 5', 'expected threshold');
      assert(cells[1] !== '9', 'measured value of the failure');
    });
    summary.forEach((li) => assert(/try again/.test(li.textContent) && !/did not meet its limit/.test(li.textContent), 'reason missing in the summary'));
    eq(JSON.stringify(view), before, 'the report data is not modified by showing it');
    return c;
  }

  test('2. one failed check: overall FAIL, that check shown with its reason, the other nine PASS', () => {
    const c = checkReportShows(['near_wicket']);
    eq(c.body.querySelector('.lg-overall').textContent, 'Camera setup needs attention');
    assert(/9 of 10 checks passed, 1 need attention/.test(c.body.querySelector('.lg-counts').textContent));
    eq(c.body.querySelector('.iv-failed-title').textContent, '1 check needs attention');
    assert(c.card.dataset.tone === 'fail');
  });

  test('3. several failed checks: ALL are shown, not only the first', () => {
    const c = checkReportShows(['near_wicket', 'far_crease', 'camera_stability', 'continuous_verification']);
    eq(c.body.querySelector('.iv-failed-title').textContent, '4 checks need attention');
    assert(/6 of 10 checks passed, 4 need attention/.test(c.body.querySelector('.lg-counts').textContent));
  });

  test('4. all checks fail: all ten are shown as FAIL with a reason', () => {
    const c = checkReportShows(CHECKS.map((x) => x[0]));
    eq(c.body.querySelectorAll('.lg-check.pass').length, 0);
    eq(c.body.querySelectorAll('.iv-failed li').length, 10);
    assert(/0 of 10 checks passed, 10 need attention/.test(c.body.querySelector('.lg-counts').textContent));
  });

  test('PASS report: overall PASS, ten green checks, no failure box', () => {
    const c = cardParts();
    c.ui.showReport(finished([]));
    eq(c.body.querySelector('.lg-overall').textContent, 'Camera setup is good');
    eq(c.body.querySelectorAll('.lg-check.pass').length, 10);
    assert(!c.body.querySelector('.iv-failed'));
    assert(c.card.dataset.tone === 'pass');
    assert(/Checked/.test(c.body.querySelector('.lg-time').textContent), 'timestamp');
  });

  test('a failure is never shown as a pass: the status comes from the report, not from a guess', () => {
    const view = finished(['near_wicket']);
    view.passed = true;                              // even a wrong top-level flag cannot recolour a failed check
    const c = cardParts();
    c.ui.showReport(view);
    eq(c.body.querySelectorAll('.lg-check.fail').length, 1);
    eq(c.body.querySelector('.lg-overall').textContent, 'Camera setup needs attention');
  });

  test('server text is shown as text, never as markup', () => {
    const view = finished(['near_wicket']);
    view.validation.checks[0].reason = '<img src=x onerror="window.__xss=1">';
    view.video.file_name = '<b>evil</b>.mp4';
    const c = cardParts();
    c.ui.showReport(view);
    assert(!c.body.querySelector('img') && !c.body.querySelector('b'), 'markup was interpreted');
    assert(!c.body.textContent.includes('<img'), 'a technical reason is replaced by plain words');
    assert(c.label.textContent.includes('<b>evil</b>.mp4'), 'the file name is shown as text');
    assert(!window.__xss);
  });

  test('toggle hides and shows the report without losing it', () => {
    const c = cardParts();
    c.ui.showReport(finished(['near_wicket']));
    c.toggle.click();
    assert(c.body.hidden && /Show results/.test(c.toggle.textContent) && c.toggle.getAttribute('aria-expanded') === 'false');
    c.toggle.click();
    assert(!c.body.hidden && c.body.querySelectorAll('.lg-check').length === 10);
  });

  // ===========================================================================
  // Scenario 5: invalid or corrupted video
  // ===========================================================================
  test('5a. the engine could not analyse the video: the report with every check "not verified" is shown', async () => {
    const view = finished(CHECKS.map((x) => x[0]));
    view.validation.error = 'Corrupted or unreadable video file';
    view.validation.checks.forEach((c) => { c.reason = 'not verified: Corrupted or unreadable video file'; c.measurements = []; });
    const h = harness([view]);
    const result = await h.controller.run(upload(running(0)));
    eq([result.outcome, result.passed], ['COMPLETED', false]);
    const c = cardParts();
    c.ui.showReport(view);
    eq(c.body.querySelectorAll('.lg-check.fail').length, 10);
    assert(/could not complete this check/.test(c.body.textContent), 'plain words for a check that could not run');
    assert(!/Corrupted|not verified/.test(c.body.textContent), 'no raw engine text');
  });

  test('5b. the validation could not be started: an explicit error, never a pass', async () => {
    const h = harness([errored('x')]);
    const result = await h.controller.run(upload(errored('We could not start checking your camera setup for this video.')));
    eq([result.outcome, result.passed], ['ERROR', null]);
    assert(h.log.includes('error:We could not start checking your camera setup for this video.'), h.log.join(', '));
    const technical = harness([errored('x')]);
    await technical.controller.run(upload(errored('Traceback (most recent call last): ValueError at C:\\app\\x.py')));
    assert(technical.log.includes('error:We could not finish checking this video.'), 'developer text is never shown: ' + technical.log.join(', '));
    assert(!h.log.some((e) => e.startsWith('report')));
  });

  test('5c. the upload response carries no validation at all', async () => {
    const h = harness([finished([])]);
    const result = await h.controller.run({ file_name: 'a.mp4' });
    eq(result.outcome, 'ERROR');
    assert(/could not check this video/.test(result.message), result.message);
    eq(h.log.filter((e) => e.startsWith('get:')).length, 0);
  });

  // ===========================================================================
  // Scenario 6: the validation API fails
  // ===========================================================================
  test('6a. the server cannot be reached while waiting: a few failed polls are tolerated, then an error', async () => {
    const h = harness([new GateError('network', 'The server could not be reached.')]);
    const result = await h.controller.run(upload(running(10)));
    eq(result.outcome, 'ERROR');
    eq(h.log.filter((e) => e.startsWith('get:')).length, 3);
    assert(/could not get the result/.test(result.message), result.message);
    assert(!/server|reached/.test(result.message), 'no technical wording: ' + result.message);
    assert(!h.log.some((e) => e.startsWith('report')));
  });

  test('6b. a failed poll in between does not lose the validation', async () => {
    const h = harness([new GateError('network', 'blip'), running(50), finished(['near_wicket'])]);
    const result = await h.controller.run(upload(running(0)));
    eq([result.outcome, result.passed], ['COMPLETED', false]);
  });

  test('6c. the validation record is gone (404): stops at once with the reason', async () => {
    const h = harness([new GateError('http', 'We could not find this camera setup check. Please upload your video again.', { status: 404 })]);
    const result = await h.controller.run(upload(running(0)));
    eq(result.outcome, 'ERROR');
    eq(h.log.filter((e) => e.startsWith('get:')).length, 1);
    assert(/could not find this camera setup check/.test(result.message));
  });

  test('6d. the backend reports that the validation failed to run (ERROR state)', async () => {
    const h = harness([running(20), errored('We could not find the result of the camera setup check. Please try uploading your video again.')]);
    const result = await h.controller.run(upload(running(0)));
    eq([result.outcome, result.passed], ['ERROR', null]);
    assert(/could not find the result/.test(result.message));
  });

  test('6e. a validation that never finishes ends in an error, not a pass', async () => {
    const h = harness([running(10)], { maxWaitMs: -1 });
    const result = await h.controller.run(upload(running(0)));
    eq(result.outcome, 'ERROR');
    assert(/taking too long/.test(result.message));
  });

  test('6f. the error card says the camera setup was not verified and that the speed analysis is separate', () => {
    const c = cardParts();
    c.ui.showError({ message: 'We could not connect. Please check your internet connection and try again.', view: null });
    const box = c.body.querySelector('.iv-error');
    assert(box && box.getAttribute('role') === 'alert');
    assert(/could not check this video/.test(box.textContent) && /could not confirm/.test(box.textContent));
    assert(c.card.dataset.tone === 'error' && c.toggle.hidden);
  });

  test('api client: path, server detail in errors, network failures', async () => {
    const calls = [];
    const reply = (status, body) => async (url) => { calls.push(url); return { ok: status < 400, status, json: async () => body }; };
    let api = createApi(reply(200, { id: 'r 1' }));
    await api.get('r 1');
    eq(calls, ['/api/video/validation/r%201']);
    api = createApi(reply(404, { detail: 'We could not find this camera setup check. Please upload your video again.' }));
    try { await api.get('x'); assert(false); } catch (e) { eq([e.status, e.message], [404, 'We could not find this camera setup check. Please upload your video again.']); }
    api = createApi(reply(500, { detail: 'Traceback: ValueError in v5.py' }));
    try { await api.get('x'); assert(false); } catch (e) { eq(e.message, 'Something went wrong. Please try again.'); }
    api = createApi(async () => { throw new TypeError('Failed to fetch'); });
    try { await api.get('x'); assert(false); } catch (e) { eq(e.kind, 'network'); }
    api = createApi(async () => ({ ok: false, status: 502, json: async () => { throw new Error('no json'); } }));
    try { await api.get('x'); assert(false); } catch (e) { assert(!/502/.test(e.message), 'no status code is shown'); }
  });

  // ===========================================================================
  // Scenario 7: several videos, one after the other
  // ===========================================================================
  test('7a. videos uploaded one after another each get their own report', async () => {
    const seen = [];
    const ui = {
      showProgress() {}, showError(e) { seen.push(`error:${e.message}`); }, clear() {},
      showReport(v) { seen.push(`${v.video.file_name}:${v.validation.status}`); }
    };
    const replies = { v1: finished([], 'ball1.mp4'), v2: finished(['near_wicket', 'far_wicket'], 'ball2.mp4'), v3: finished(['camera_stability'], 'ball3.mp4') };
    const api = { get: async (id) => JSON.parse(JSON.stringify(replies[id])) };
    const controller = createController({ api, ui, sleep: async () => {} });
    for (const id of ['v1', 'v2', 'v3']) {
      await controller.run(upload(Object.assign(running(0), { id })));
    }
    eq(seen, ['ball1.mp4:PASS', 'ball2.mp4:FAIL', 'ball3.mp4:FAIL']);
  });

  test('7b. a newer upload supersedes the older one: the old report never appears', async () => {
    const seen = [];
    let releaseOld;
    const oldGate = new Promise((resolve) => { releaseOld = resolve; });
    const ui = { showProgress() {}, showError() {}, clear() {}, showReport(v) { seen.push(v.video.file_name); } };
    const api = {
      get: async (id) => {
        if (id === 'old') { await oldGate; return finished(['near_wicket'], 'old.mp4'); }
        return finished([], 'new.mp4');
      }
    };
    const controller = createController({ api, ui, sleep: async () => {} });
    const first = controller.run(upload(Object.assign(running(0), { id: 'old' })));
    const second = await controller.run(upload(Object.assign(running(0), { id: 'new' })));
    eq(second.outcome, 'COMPLETED');
    releaseOld();
    eq((await first).outcome, 'CANCELLED');
    eq(seen, ['new.mp4'], 'only the newest upload\'s report is shown');
  });

  test('7c. clear() abandons a validation in progress and hides the card', async () => {
    const seen = [];
    const ui = { showProgress() {}, showError() {}, clear() { seen.push('clear'); }, showReport() { seen.push('report'); } };
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const controller = createController({ api: { get: async () => { await gate; return finished([]); } }, ui, sleep: async () => {} });
    const run = controller.run(upload(running(0)));
    controller.clear();
    release();
    eq((await run).outcome, 'CANCELLED');
    eq(seen, ['clear']);
  });

  test('clear() hides the card and empties it', () => {
    const c = cardParts();
    c.ui.showReport(finished(['near_wicket']));
    assert(c.card.style.display === 'block');
    c.ui.clear();
    assert(c.card.style.display === 'none' && c.body.childNodes.length === 0);
  });

  test('progress is shown while validating: stage and percentage, with the file name', () => {
    const c = cardParts();
    c.ui.showProgress({ fileName: 'ball4.mp4', stage: 'Finding the stumps...', pct: 40, state: 'RUNNING' });
    assert(/Checking your camera setup: Finding the stumps\.\.\. \(40%\)/.test(c.body.textContent), c.body.textContent);
    eq(c.label.textContent, 'ball4.mp4');
    assert(c.toggle.hidden && c.card.dataset.tone === 'running');
    c.ui.showProgress({ fileName: 'ball4.mp4', stage: 'Waiting', pct: 0, state: 'QUEUED' });
    assert(/Please wait/.test(c.body.textContent));
  });

  test('renderFailureSummary: nothing for a pass', () => {
    eq(renderFailureSummary(document, finished([])), null);
  });

  // ===========================================================================
  // Low frame rate warning (below 35 FPS): Cancel or Continue, before the validation starts
  // ===========================================================================
  const fpsCheck = (fps) => ({ status: fps === null ? 'UNKNOWN' : (fps >= 35 ? 'OK' : 'LOW'), warn: fps === null || fps < 35,
    detected_fps: fps, minimum_fps: 35 });
  const held = () => ({ id: null, state: 'AWAITING_CONFIRMATION', complete: false, passed: null,
    video: { file_name: 'ball1_guest.mp4', file_path: '/x/ball1_guest.mp4' }, validation: null, error: null });
  const uploadAt = (fps) => ({ file_name: 'ball1_guest.mp4', file_path: '/x/ball1_guest.mp4', fps_check: fpsCheck(fps),
    validation: fps === null || fps < 35 ? held() : running(0) });

  function fpsHarness(choice, polls, startError) {
    const log = [];
    const queue = (polls || [finished(['near_wicket'])]).slice();
    const api = {
      start: async (path) => { log.push(`start:${path}`); if (startError) throw startError; return running(0); },
      get: async () => { log.push('get'); return JSON.parse(JSON.stringify(queue.length > 1 ? queue.shift() : queue[0])); }
    };
    const ui = {
      askLowFps: async (f) => { log.push(`ask:${f.detected_fps}`); return choice; },
      showProgress() {}, showReport: (v) => log.push(`report:${v.validation.status}`),
      showError: (e) => log.push(`error:${e.message}`), clear: () => log.push('clear')
    };
    return { controller: createController({ api, ui, sleep: async () => {} }), log };
  }

  [[60, 'OK'], [35, 'OK']].forEach(([fps]) => test(`${fps === 60 ? '1' : '2'}. ${fps} FPS: no warning, the validation just runs`, async () => {
    const h = fpsHarness('cancel', [finished([])]);
    const result = await h.controller.run(uploadAt(fps));
    eq(result.outcome, 'COMPLETED');
    assert(!h.log.some((e) => e.startsWith('ask')), 'a warning was shown at ' + fps);
    assert(!h.log.some((e) => e.startsWith('start')), 'the held-validation start must not be used');
  }));

  [[34, '3'], [30, '4']].forEach(([fps, n]) => test(`${n}. ${fps} FPS: the warning is shown before anything is validated`, async () => {
    const h = fpsHarness('cancel');
    await h.controller.run(uploadAt(fps));
    eq(h.log[0], `ask:${fps}`);
    assert(!h.log.some((e) => e === 'get' || e.startsWith('start') || e.startsWith('report')), h.log.join(', '));
  }));

  test('5. Cancel: processing stops, no validation, no report, the controller reports DECLINED', async () => {
    const h = fpsHarness('cancel');
    const result = await h.controller.run(uploadAt(30));
    eq(result.outcome, 'DECLINED');
    eq(h.log, ['ask:30', 'clear']);
  });

  test('6. Continue: the existing validation starts, runs, and its full report is shown (not an approval)', async () => {
    const h = fpsHarness('continue', [running(40), finished(['near_wicket', 'far_wicket'])]);
    const result = await h.controller.run(uploadAt(30));
    eq([result.outcome, result.passed], ['COMPLETED', false], 'a failing video still fails after Continue');
    eq(h.log.slice(0, 2), ['ask:30', 'start:/x/ball1_guest.mp4']);
    assert(h.log.includes('report:FAIL'));
    assert(h.log.indexOf('start:/x/ball1_guest.mp4') < h.log.indexOf('get'));
  });

  test('6b. Continue on a video that passes the validation shows PASS as usual', async () => {
    const h = fpsHarness('continue', [finished([])]);
    eq((await h.controller.run(uploadAt(34))).passed, true);
  });

  test('6c. Continue but the validation cannot be started: an error, never a pass', async () => {
    const h = fpsHarness('continue', null, new GateError('http', 'This video is not waiting for a camera setup check.', { status: 404 }));
    const result = await h.controller.run(uploadAt(30));
    eq(result.outcome, 'ERROR');
    assert(/not waiting/.test(result.message));
  });

  test('7. missing or invalid FPS metadata: the user is warned (not silently passed) and can continue', async () => {
    const h = fpsHarness('continue', [finished([])]);
    const result = await h.controller.run(uploadAt(null));
    eq(result.outcome, 'COMPLETED');
    eq(h.log[0], 'ask:null');
    eq((await fpsHarness('cancel').controller.run(uploadAt(null))).outcome, 'DECLINED', 'and cancel works too');
  });

  test('a newer upload while the warning is open: the old answer is ignored', async () => {
    let answer;
    const log = [];
    const ui = { askLowFps: () => new Promise((r) => { answer = r; }), showProgress() {}, showError() {}, clear() {},
      showReport: () => log.push('report') };
    const api = { start: async () => { log.push('start'); return running(0); }, get: async () => finished([]) };
    const controller = createController({ api, ui, sleep: async () => {} });
    const old = controller.run(uploadAt(30));
    controller.cancel();                                   // the next upload supersedes it
    answer('continue');
    eq((await old).outcome, 'CANCELLED');
    eq(log, [], 'nothing started for the superseded upload');
  });

  test('the api posts the video path to start the held validation', async () => {
    const calls = [];
    const api = createApi(async (url, options) => { calls.push([url, options.method, options.body]);
      return { ok: true, status: 202, json: async () => ({ id: 'r1' }) }; });
    await api.start('/x/a.mp4');
    eq(calls, [['/api/video/validation', 'POST', JSON.stringify({ video_path: '/x/a.mp4' })]]);
  });

  const press = (node, key) => node.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  const cleanDialogs = () => document.querySelectorAll('.lg-overlay').forEach((n) => n.remove());

  test('popup: title, message, detected and minimum FPS, warning, Cancel and Continue; focus on Cancel', async () => {
    cleanDialogs();
    const c = cardParts();
    const answer = c.ui.askLowFps(fpsCheck(30));
    const dialog = document.querySelector('.lg-dialog');
    eq(dialog.getAttribute('role'), 'dialog');
    eq(dialog.querySelector('.lg-title').textContent, 'Low Video Quality');
    assert(dialog.textContent.includes('This video is not smooth enough. It records fewer than 35 pictures every second. ' +
      'A choppy video can make it harder to follow the ball, so the speed may be less accurate.'), dialog.textContent);
    eq([...dialog.querySelectorAll('.iv-fps-row')].map((r) => r.textContent),
      ['Your video (pictures per second)30', 'Recommended (pictures per second)at least 35']);
    assert(/Your speed result may be less accurate/.test(dialog.textContent));
    assert(!/FPS|frame rate|detection|tracking|calculation|validation/i.test(dialog.textContent), 'no technical wording: ' + dialog.textContent);
    eq([...dialog.querySelectorAll('.lg-btn')].map((b) => b.textContent), ['Cancel', 'Continue Anyway']);
    eq(document.activeElement.textContent, 'Cancel');
    dialog.querySelector('[data-action=continue]').click();
    eq(await answer, 'continue');
    assert(!document.querySelector('.lg-overlay'));
  });

  test('popup: Cancel and Escape cancel; unknown FPS has its own wording', async () => {
    cleanDialogs();
    const c = cardParts();
    let answer = c.ui.askLowFps(fpsCheck(null));
    const dialog = document.querySelector('.lg-dialog');
    assert(/could not tell how smooth/.test(dialog.textContent) && /Not available/.test(dialog.textContent));
    press(document.activeElement, 'Escape');
    eq(await answer, 'cancel');
    answer = c.ui.askLowFps(fpsCheck(29.97));
    document.querySelector('[data-action=cancel]').click();
    eq(await answer, 'cancel');
    assert(!document.querySelector('.lg-overlay'));
  });

  test('popup: clear() (a new upload) closes it as a cancel', async () => {
    cleanDialogs();
    const c = cardParts();
    const answer = c.ui.askLowFps(fpsCheck(30));
    c.ui.clear();
    eq(await answer, 'cancel');
    assert(!document.querySelector('.lg-overlay'));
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
