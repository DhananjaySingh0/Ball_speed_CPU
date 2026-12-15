/*
 * Tests for frontend/static/live-gate.js: the sequence behind Start Live (camera setup validation first,
 * bypass only after a confirmation) and the report popup. No dependencies: open live_gate.test.html in a browser,
 * or let tests/test_live_gate_frontend.py run it in headless Chrome.
 *
 * The controller is tested with fakes for everything outside it (backend calls, camera, WebSocket, UI), and the
 * DOM part against the real DOM. "log" records every outside effect in order, so a test can prove not only that
 * something happened but that live did NOT start before the decision.
 */
(function () {
  'use strict';

  const { GateError, createController, createApi, createDomUi, renderReport, describeError } = window.LiveGate;

  // ---- a tiny runner -------------------------------------------------------
  const tests = [];
  const test = (name, fn) => tests.push({ name, fn });
  const assert = (cond, msg) => { if (!cond) throw new Error(msg || 'assertion failed'); };
  const eq = (actual, expected, msg) => {
    const a = JSON.stringify(actual);
    const b = JSON.stringify(expected);
    if (a !== b) throw new Error(`${msg || 'not equal'}\n  actual:   ${a}\n  expected: ${b}`);
  };
  const before = (log, a, b) => {
    assert(log.includes(a), `${a} never happened: ${log.join(', ')}`);
    assert(log.includes(b), `${b} never happened: ${log.join(', ')}`);
    assert(log.indexOf(a) < log.indexOf(b), `${a} must happen before ${b}: ${log.join(', ')}`);
  };
  const never = (log, ...names) => names.forEach((n) => assert(!log.some((e) => e.startsWith(n)),
    `${n} must not happen, but did: ${log.join(', ')}`));

  // ---- fixtures ------------------------------------------------------------
  const CHECKS = [
    ['near_wicket', 'Near wicket - 3 stumps + 2 bails'], ['far_wicket', 'Far wicket - 3 stumps + 2 bails'],
    ['near_crease', 'Near popping crease'], ['far_crease', 'Far popping crease'],
    ['middle_stump_alignment', 'Middle stump alignment'], ['camera_alignment', 'Camera alignment'],
    ['camera_stability', 'Camera stability'], ['video_quality', 'Focus, exposure and FPS'],
    ['metric_calibration', 'Metric calibration'], ['continuous_verification', 'Continuous verification']
  ];

  function makeView(state, failedKeys, extra) {
    const failed = new Set(failedKeys || []);
    const checks = CHECKS.map(([key, label]) => ({
      key, label, status: failed.has(key) ? 'FAIL' : 'PASS',
      reason: failed.has(key) ? `${label} did not meet its limit` : 'verified',
      measurements: [{ name: 'Value', measured: failed.has(key) ? '3' : '9', expected: '>= 5' }]
    }));
    const passed = checks.filter((c) => c.status === 'PASS').length;
    return Object.assign({
      session_id: 's1', state, authorization: state === 'AUTHORIZED' ? 'VALIDATION_PASSED' : null,
      validation: {
        validation_id: 'v1', job_status: 'COMPLETED', status: failed.size ? 'FAIL' : 'PASS',
        timestamp: '2026-12-09T10:00:00+00:00', total_checks: 10, passed_checks: passed,
        failed_checks: 10 - passed, checks, preview_image: null, progress_pct: 100, stage: 'Validation finished'
      }
    }, extra);
  }
  const passedView = () => makeView('AUTHORIZED');
  const failedView = (...keys) => makeView('VALIDATION_FAILED', keys.length ? keys : ['near_wicket']);
  const bypassedView = (...keys) => makeView('AUTHORIZED', keys.length ? keys : ['near_wicket'],
    { authorization: 'BYPASSED', bypass: { failed_checks: keys.length ? keys : ['near_wicket'] } });
  const processing = (pct) => ({ session_id: 's1', state: 'VALIDATING',
    validation: { stage: 'Detecting both wickets', progress_pct: pct } });
  const httpError = (status, message) => new GateError('http', message, { status });
  const domError = (name, message) => Object.assign(new Error(message || name), { name });

  /** o.polls: what GET returns, in order (the last one repeats); o.choices / o.confirms: the user's answers. */
  function harness(o) {
    o = o || {};
    const log = [];
    const errors = [];
    const polls = (o.polls || [passedView()]).slice();
    const choices = (o.choices || ['cancel']).slice();
    const confirms = (o.confirms || [false]).slice();
    const next = (list) => (list.length > 1 ? list.shift() : list[0]);
    const maybeThrow = (error) => { if (error) throw error; };
    const api = {
      createSession: async () => {
        log.push('api.create'); maybeThrow(o.createError);
        return { session_id: 's1', state: 'AWAITING_CLIP', setup_clip: { record_seconds: 8 } };
      },
      uploadClip: async () => { log.push('api.upload'); maybeThrow(o.uploadError); return {}; },
      getSession: async () => {
        log.push('api.get'); maybeThrow(o.pollError);
        return next(polls);
      },
      bypass: async (id, validationId) => {
        log.push(`api.bypass:${validationId}`); maybeThrow(o.bypassError);
        return o.bypassView || bypassedView();
      },
      activate: async () => { log.push('api.activate'); maybeThrow(o.activateError); return {}; },
      end: async (id, info) => {
        log.push(`api.end:${info && info.reason}`);
        if (info && info.stage) errors.push(info);
        if (o.endError) throw o.endError;
        return {};
      },
      endUrl: (id) => `/api/live/session/${id}/end`
    };
    const ui = {
      setBusy: (b) => log.push(`ui.busy:${b}`),
      showProgress: () => { log.push('ui.progress'); },
      hideProgress: () => log.push('ui.hideProgress'),
      showPass: () => log.push('ui.pass'),
      askBypass: async () => { log.push('ui.askBypass'); return next(choices); },
      confirmBypass: async () => { log.push('ui.confirm'); return next(confirms); },
      showError: (info) => { log.push(`ui.error:${info.stage}`); errors.push(info); },
      showLive: () => log.push('ui.live'),
      hideLive: () => log.push('ui.hideLive'),
      dismissDialogs: () => log.push('ui.dismiss')
    };
    const beacons = [];
    const deps = {
      api, ui,
      captureClip: async (seconds, tick) => {
        log.push('camera.capture'); maybeThrow(o.captureError); tick(2);
        return new Blob(['clip'], { type: 'video/webm' });
      },
      openCamera: async () => { log.push('camera.open'); maybeThrow(o.openError); },
      closeCamera: () => log.push('camera.close'),
      connectSocket: async () => { log.push('ws.connect'); maybeThrow(o.socketError); },
      sleep: o.sleep || (async () => {}),
      sendBeacon: (url, blob) => { beacons.push({ url, blob }); return true; },
      options: Object.assign({ pollIntervalMs: 0, passDisplayMs: 0, maxPollFailures: 3 }, o.options)
    };
    return { controller: createController(deps), log, errors, beacons, deps };
  }

  // ===========================================================================
  // 1. All checks pass: live starts automatically, nothing is asked
  // ===========================================================================
  test('1. all checks pass: validation runs first, then live starts without asking anything', async () => {
    const h = harness({ polls: [processing(10), processing(60), passedView()] });
    const result = await h.controller.start();
    eq(result.outcome, 'LIVE');
    eq(result.authorization, 'VALIDATION_PASSED');
    before(h.log, 'camera.capture', 'api.upload');
    before(h.log, 'api.upload', 'api.get');
    before(h.log, 'api.get', 'ui.pass');
    before(h.log, 'ui.pass', 'camera.open');          // the live camera is opened only after the validation
    before(h.log, 'camera.open', 'api.activate');
    before(h.log, 'api.activate', 'ws.connect');
    before(h.log, 'ws.connect', 'ui.live');
    never(h.log, 'ui.askBypass', 'ui.confirm', 'api.bypass', 'ui.error');
    assert(h.controller.isLive(), 'controller should report live');
    eq(h.log.filter((e) => e === 'api.get').length, 3, 'polled until the report was ready');
  });

  test('1b. the live camera is not initialised before the validation result exists', async () => {
    let opened = false;
    const h = harness({ polls: [processing(5), processing(50), passedView()] });
    const originalGet = h.deps.api.getSession;
    h.deps.api.getSession = async () => { opened = opened || h.log.includes('camera.open'); return originalGet(); };
    await h.controller.start();
    assert(!opened, 'camera.open happened while the validation was still running');
  });

  // ===========================================================================
  // 2. One check fails: the Bypass popup, and nothing starts before the decision
  // ===========================================================================
  test('2. one failed check: the popup is shown and live has not started when it is', async () => {
    let seen = null;
    const h = harness({ polls: [failedView('near_wicket')], choices: ['cancel'] });
    h.deps.ui.askBypass = async (view) => { seen = { log: h.log.slice(), view }; return 'cancel'; };
    await h.controller.start();
    assert(seen, 'the failure popup was never offered');
    eq(seen.view.state, 'VALIDATION_FAILED');
    never(seen.log, 'camera.open', 'api.activate', 'ws.connect', 'ui.pass');
  });

  // ===========================================================================
  // 4. Cancel: live does not start, back to the setup screen
  // ===========================================================================
  test('4. Cancel: live does not start and the session is released', async () => {
    const h = harness({ polls: [failedView('near_wicket', 'far_wicket')], choices: ['cancel'] });
    const result = await h.controller.start();
    eq(result.outcome, 'CANCELLED');
    never(h.log, 'camera.open', 'api.activate', 'ws.connect', 'api.bypass', 'ui.confirm', 'ui.live', 'ui.error');
    assert(h.log.includes('api.end:user_cancelled'), 'the server was not told: ' + h.log.join(', '));
    assert(h.log.includes('ui.hideProgress'), 'the setup screen is not shown again');
    assert(!h.controller.isLive() && !h.controller.isBusy() && h.controller.sessionId() === null);
    // and Start works again afterwards
    h.log.length = 0;
    const again = await h.controller.start();
    eq(again.outcome, 'CANCELLED');
    assert(h.log.includes('api.create'), 'a new start must create a new session');
  });

  // ===========================================================================
  // 5. Bypass Checks + confirmation: live starts
  // ===========================================================================
  test('5. Bypass Checks, then confirm: live starts, with the bypass on record', async () => {
    const h = harness({ polls: [failedView('near_wicket')], choices: ['bypass'], confirms: [true] });
    const result = await h.controller.start();
    eq(result.outcome, 'LIVE');
    eq(result.authorization, 'BYPASSED');
    before(h.log, 'ui.askBypass', 'ui.confirm');
    before(h.log, 'ui.confirm', 'api.bypass:v1');       // the bypass names the report that was shown
    before(h.log, 'api.bypass:v1', 'camera.open');
    before(h.log, 'camera.open', 'api.activate');
    before(h.log, 'api.activate', 'ws.connect');
    never(h.log, 'ui.pass', 'ui.error');
  });

  // ===========================================================================
  // 6. Bypass Checks, but the confirmation is cancelled
  // ===========================================================================
  test('6. Bypass Checks but Go back at the confirmation: nothing is bypassed and live does not start', async () => {
    const h = harness({ polls: [failedView('near_wicket')], choices: ['bypass', 'cancel'], confirms: [false] });
    const result = await h.controller.start();
    eq(result.outcome, 'CANCELLED');
    eq(h.log.filter((e) => e === 'ui.askBypass').length, 2, 'the report is shown again after Go back');
    never(h.log, 'api.bypass', 'camera.open', 'api.activate', 'ws.connect', 'ui.live');
  });

  test('6b. after Go back the person can still bypass for real', async () => {
    const h = harness({ polls: [failedView('near_wicket')], choices: ['bypass', 'bypass'], confirms: [false, true] });
    const result = await h.controller.start();
    eq(result.outcome, 'LIVE');
    eq(h.log.filter((e) => e.startsWith('api.bypass')).length, 1);
  });

  // ===========================================================================
  // 7. The validation cannot run: live never starts by itself, no bypass is offered
  // ===========================================================================
  test('7a. the session cannot be created', async () => {
    const h = harness({ createError: httpError(500, 'boom') });
    const result = await h.controller.start();
    eq([result.outcome, result.stage], ['ERROR', 'session']);
    never(h.log, 'camera', 'api.upload', 'ui.askBypass', 'api.activate', 'ws.connect');
    assert(h.errors.length === 1 && /boom/.test(h.errors[0].message));
  });

  test('7b. the upload to the validation API fails', async () => {
    const h = harness({ uploadError: httpError(409, 'Another camera setup check is already running.') });
    const result = await h.controller.start();
    eq([result.outcome, result.stage], ['ERROR', 'validation']);
    assert(/already running/.test(result.message), result.message);
    never(h.log, 'camera.open', 'ui.askBypass', 'api.bypass', 'api.activate', 'ws.connect', 'ui.live');
    assert(h.log.includes('api.end:validation_failed'), 'the session must be released: ' + h.log.join(', '));
  });

  test('7c. the server cannot be reached while waiting for the report', async () => {
    const h = harness({ pollError: new GateError('network', 'The server could not be reached.') });
    const result = await h.controller.start();
    eq([result.outcome, result.stage], ['ERROR', 'validation']);
    eq(h.log.filter((e) => e === 'api.get').length, 3, 'a few failed polls are tolerated, then it gives up');
    never(h.log, 'camera.open', 'ui.askBypass', 'api.activate', 'ws.connect');
  });

  test('7d. the session disappeared on the server (404): stops at once', async () => {
    const h = harness({ pollError: httpError(404, 'Unknown live session.') });
    const result = await h.controller.start();
    eq(result.outcome, 'ERROR');
    eq(h.log.filter((e) => e === 'api.get').length, 1);
    never(h.log, 'camera.open', 'ui.askBypass', 'api.activate');
  });

  test('7e. the server ended the session itself (ERROR): never authorised', async () => {
    const h = harness({ polls: [processing(30), { session_id: 's1', state: 'ERROR', error: { message: 'report missing' } }] });
    const result = await h.controller.start();
    eq([result.outcome, result.stage], ['ERROR', 'validation']);
    assert(/report missing/.test(result.message), result.message);
    never(h.log, 'camera.open', 'ui.askBypass', 'api.bypass', 'api.activate', 'ws.connect');
  });

  test('7f. validation that takes too long is an error, not a pass', async () => {
    const h = harness({ polls: [processing(10)], options: { maxWaitMs: -1 } });
    const result = await h.controller.start();
    eq([result.outcome, result.stage], ['ERROR', 'validation']);
    never(h.log, 'camera.open', 'api.activate');
  });

  test('7g. the server refuses the bypass: live does not start', async () => {
    const h = harness({ polls: [failedView('near_wicket')], choices: ['bypass'], confirms: [true],
      bypassError: httpError(409, 'The confirmation refers to a different validation report.') });
    const result = await h.controller.start();
    eq([result.outcome, result.stage], ['ERROR', 'bypass']);
    never(h.log, 'camera.open', 'api.activate', 'ws.connect', 'ui.live');
  });

  // ===========================================================================
  // 8. The camera cannot be started
  // ===========================================================================
  test('8. camera fails after a successful validation: an appropriate error, and everything is released', async () => {
    const h = harness({ openError: domError('NotReadableError') });
    const result = await h.controller.start();
    eq([result.outcome, result.stage], ['ERROR', 'camera']);
    assert(/Your camera setup was fine, but the live camera could not start/.test(result.message), result.message);
    assert(/Another app may be using it/.test(result.message), result.message);
    never(h.log, 'api.activate', 'ws.connect', 'ui.live');
    assert(h.log.includes('camera.close'), 'the camera must be released');
    assert(h.log.includes('api.end:camera_failed'), 'the server must be told: ' + h.log.join(', '));
    eq(h.errors[0].stage, 'camera');
    assert(!h.controller.isLive());
  });

  test('8b. the camera cannot be opened for the setup check', async () => {
    const h = harness({ captureError: domError('NotAllowedError') });
    const result = await h.controller.start();
    eq([result.outcome, result.stage], ['ERROR', 'camera']);
    assert(/for the setup check/.test(result.message) && /blocked/.test(result.message), result.message);
    never(h.log, 'api.upload', 'camera.open', 'api.activate');
    assert(h.log.includes('api.end:camera_failed'));
  });

  test('8c. the server will not activate the session', async () => {
    const h = harness({ activateError: httpError(409, 'The live session has not been started yet.') });
    const result = await h.controller.start();
    eq([result.outcome, result.stage], ['ERROR', 'activate']);
    assert(h.log.includes('camera.close'));
    never(h.log, 'ws.connect', 'ui.live');
  });

  test('8d. the WebSocket connection fails', async () => {
    const h = harness({ socketError: new Error('The connection was closed (code 4403).') });
    const result = await h.controller.start();
    eq([result.outcome, result.stage], ['ERROR', 'websocket']);
    assert(/live connection could not be made/.test(result.message), result.message);
    assert(!/4403|code/.test(result.message), 'no code is shown to the person: ' + result.message);
    assert(h.log.includes('camera.close'), 'the camera must be released');
    assert(h.log.includes('api.end:websocket_failed'), 'the server must be told');
    never(h.log, 'ui.live');
    assert(!h.controller.isLive());
  });

  test('8e. a failed start can be retried with a new session', async () => {
    const h = harness({ openError: domError('NotFoundError') });
    await h.controller.start();
    h.log.length = 0;
    const result = await h.controller.start();
    eq(result.outcome, 'ERROR');
    assert(h.log.includes('api.create'), 'retry must create a session');
  });

  // ===========================================================================
  // 9. Repeated Start clicks
  // ===========================================================================
  test('9. repeated Start clicks open exactly one session and one camera', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const h = harness({ polls: [passedView()], sleep: () => gate });
    h.deps.sleep = () => gate;
    const controller = createController(h.deps);
    const first = controller.start();
    const rest = await Promise.all([controller.start(), controller.start(), controller.start(), controller.start()]);
    rest.forEach((r) => eq(r.outcome, 'IGNORED'));
    assert(controller.isBusy(), 'still working on the first click');
    release();
    eq((await first).outcome, 'LIVE');
    eq(h.log.filter((e) => e === 'api.create').length, 1, 'one session');
    eq(h.log.filter((e) => e === 'camera.capture').length, 1, 'one setup clip');
    eq(h.log.filter((e) => e === 'camera.open').length, 1, 'one camera');
    eq(h.log.filter((e) => e === 'ws.connect').length, 1, 'one connection');
    eq((await controller.start()).outcome, 'IGNORED', 'a click while live does nothing');
    eq(h.log.filter((e) => e === 'api.create').length, 1);
  });

  test('9b. the button is disabled while a start is in progress and free again afterwards', async () => {
    const h = harness({ polls: [failedView()], choices: ['cancel'] });
    await h.controller.start();
    eq(h.log.filter((e) => e.startsWith('ui.busy')), ['ui.busy:true', 'ui.busy:false']);
  });

  // ===========================================================================
  // Leaving the Live screen, stopping, closing the page
  // ===========================================================================
  test('leaving while the report popup is open cancels the start', async () => {
    let resolveChoice;
    const h = harness({ polls: [failedView()] });
    h.deps.ui.askBypass = () => new Promise((resolve) => { resolveChoice = resolve; });
    h.deps.ui.dismissDialogs = () => { h.log.push('ui.dismiss'); resolveChoice('cancel'); };
    const run = h.controller.start();
    await new Promise((r) => setTimeout(r, 0));
    await h.controller.release('mode_changed');          // what app.js does through stopLiveCamera
    eq((await run).outcome, 'CANCELLED');
    never(h.log, 'camera.open', 'api.activate', 'api.bypass');
    assert(h.log.includes('api.end:user_cancelled'));
  });

  test('leaving while the report is still being computed cancels the start', async () => {
    const h = harness({ polls: [processing(20)] });
    let polls = 0;
    const baseGet = h.deps.api.getSession;
    h.deps.api.getSession = async () => { if (++polls === 2) h.controller.abort(); return baseGet(); };
    const result = await h.controller.start();
    eq(result.outcome, 'CANCELLED');
    never(h.log, 'camera.open', 'api.activate', 'ui.askBypass');
  });

  test('stopping live tells the server and allows a new start', async () => {
    const h = harness();
    await h.controller.start();
    await h.controller.release('user_stopped');
    assert(h.log.includes('api.end:user_stopped') && h.log.includes('ui.hideLive'));
    assert(!h.controller.isLive() && h.controller.sessionId() === null);
    h.log.length = 0;
    eq((await h.controller.start()).outcome, 'LIVE');
    assert(h.log.includes('api.create'));
  });

  test('closing the page ends the session by beacon', async () => {
    const h = harness();
    await h.controller.start();
    h.controller.endOnUnload();
    eq(h.beacons.length, 1);
    eq(h.beacons[0].url, '/api/live/session/s1/end');
    eq(JSON.parse(await h.beacons[0].blob.text()), { reason: 'page_closed' });
    const idle = harness();
    idle.controller.endOnUnload();
    eq(idle.beacons.length, 0, 'no session, nothing to end');
  });

  // ===========================================================================
  // The API client and the wording of errors
  // ===========================================================================
  test('api client: paths, bodies, and the server detail in errors', async () => {
    const calls = [];
    const reply = (status, body) => async (url, options) => {
      calls.push({ url, options });
      return { ok: status < 400, status, json: async () => body };
    };
    let api = createApi(reply(200, { ok: true }));
    await api.createSession();
    await api.getSession('s1');
    await api.bypass('s1', 'v1');
    await api.activate('s1');
    await api.end('s1', { reason: 'x' });
    eq(calls.map((c) => `${c.options.method || 'GET'} ${c.url}`), [
      'POST /api/live/session', 'GET /api/live/session/s1', 'POST /api/live/session/s1/bypass',
      'POST /api/live/session/s1/activate', 'POST /api/live/session/s1/end']);
    eq(JSON.parse(calls[2].options.body), { confirm: true, validation_id: 'v1' });
    await api.uploadClip('s1', new Blob(['x'], { type: 'video/webm;codecs=vp9' }));
    await api.uploadClip('s1', new Blob(['x'], { type: 'video/mp4' }));
    eq(calls[5].options.body.get('file').name, 'live_setup_clip.webm');
    eq(calls[6].options.body.get('file').name, 'live_setup_clip.mp4');

    api = createApi(reply(409, { detail: 'Live is already starting or running.' }));
    try { await api.createSession(); assert(false, 'should have thrown'); } catch (e) {
      eq([e.kind, e.status, e.message], ['http', 409, 'Live is already starting or running.']);
    }
    api = createApi(reply(422, { detail: [{ msg: 'Field required' }] }));
    try { await api.uploadClip('s1', new Blob(['x'])); assert(false); } catch (e) { eq(e.message, 'Field required'); }
    api = createApi(async () => { throw new TypeError('Failed to fetch'); });
    try { await api.createSession(); assert(false); } catch (e) { eq(e.kind, 'network'); }
    api = createApi(async () => ({ ok: false, status: 502, json: async () => { throw new Error('not json'); } }));
    try { await api.createSession(); assert(false); } catch (e) { eq(e.message, 'Something went wrong. Please try again.'); assert(!/502/.test(e.message), 'no status code is shown'); }
  });

  test('error wording', () => {
    assert(/already starting or running|already starting/.test(describeError('session', httpError(409, 'x'))));
    assert(/blocked/.test(describeError('camera', domError('NotAllowedError'), 'setup')));
    assert(/No camera was found/.test(describeError('camera', domError('NotFoundError'), 'live')));
    assert(/1280 x 720/.test(describeError('camera', domError('OverconstrainedError'), 'live')));
    assert(/boom/.test(describeError('camera', new Error('boom'), 'live')));
    assert(/Live was not started/.test(describeError('validation', new Error('x'))));
    // developer wording from a server is never shown
    const leaked = describeError('validation', new Error('Traceback: ValueError at C:\\app\\v5.py'));
    assert(!/Traceback|ValueError|v5/.test(leaked), leaked);
  });

  // ===========================================================================
  // The report popup (real DOM)
  // ===========================================================================
  const stage = document.getElementById('stage');
  const startButton = document.getElementById('startBtn');
  const badge = document.getElementById('setupBadge');
  const badgeText = document.getElementById('setupBadgeText');
  const cleanDom = () => document.querySelectorAll('.lg-overlay').forEach((n) => n.remove());
  const newUi = () => createDomUi({ document, host: stage, startButton, setupBadge: badge, setupBadgeText: badgeText });
  const press = (node, key) => node.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));

  test('3. report: overall result, every check passed or needing attention, measured values, what we need, reasons, time', () => {
    const view = failedView('near_wicket', 'far_crease', 'video_quality');
    const dom = renderReport(document, view);
    eq(dom.querySelectorAll('.lg-check').length, 10, 'every check is listed');
    eq(dom.querySelectorAll('.lg-check.fail').length, 3);
    eq(dom.querySelectorAll('.lg-check.pass').length, 7);
    const overall = dom.querySelector('.lg-overall');
    eq(overall.textContent, 'Camera setup needs attention');
    assert(overall.classList.contains('fail'));
    assert(/7 of 10 checks passed, 3 need attention/.test(dom.querySelector('.lg-counts').textContent));
    assert(/Checked/.test(dom.querySelector('.lg-time').textContent), 'timestamp missing');
    ['Stumps closest to the camera', 'Crease line at the far end', 'Picture quality'].forEach((name) => {
      const li = [...dom.querySelectorAll('.lg-check.fail')].find((n) => n.textContent.includes(name));
      assert(li, `${name} is not shown as failed`);
      assert(/try again/.test(li.querySelector('.lg-reason').textContent), 'what to do next is missing');
      assert(!/did not meet its limit/.test(li.textContent), 'the raw reason must not be shown');
      assert(li.querySelector('.lg-state').textContent === 'Needs attention');
      assert(li.querySelector('details').open, 'measurements of a failed check start expanded');
      const cells = [...li.querySelectorAll('tbody td')].map((n) => n.textContent);
      eq(cells, ['Measurement', '3', 'at least 5'], 'measured value and expected threshold');
    });
    const ok = dom.querySelector('.lg-check.pass');
    eq(ok.querySelector('.lg-state').textContent, 'Passed');
    assert(!ok.querySelector('details').open);
    const pass = renderReport(document, passedView());
    eq(pass.querySelector('.lg-overall').textContent, 'Camera setup is good');
    assert(pass.querySelector('.lg-overall').classList.contains('pass'));
  });

  test('report: server text is shown as text, never as markup', () => {
    const view = failedView('near_wicket');
    view.validation.checks[0].reason = '<img src=x onerror="window.__xss=1">';
    view.validation.checks[0].measurements[0].measured = '<b>bold</b>';
    const dom = renderReport(document, view);
    stage.append(dom);
    assert(!dom.querySelector('img') && !dom.querySelector('b'), 'markup from the server was interpreted');
    assert(dom.textContent.includes('<b>bold</b>'), 'the measured text should still be visible');
    assert(!dom.textContent.includes('<img'), 'a technical reason is replaced by plain words, never shown');
    assert(!window.__xss);
    dom.remove();
  });

  test('failure popup: Cancel and a clearly visible Start Anyway; focus starts on Cancel', async () => {
    cleanDom();
    const ui = newUi();
    const answer = ui.askBypass(failedView('near_wicket', 'far_wicket'));
    const dialog = document.querySelector('.lg-dialog');
    eq(dialog.getAttribute('role'), 'dialog');
    eq(dialog.getAttribute('aria-modal'), 'true');
    assert(document.getElementById(dialog.getAttribute('aria-labelledby')).textContent.includes('Camera Setup Needs Attention'));
    eq([...dialog.querySelectorAll('.lg-btn')].map((b) => b.textContent), ['Cancel', 'Start Anyway']);
    assert(dialog.querySelector('.lg-btn.bypass'), 'Start Anyway needs its own prominent style');
    eq(document.activeElement.textContent, 'Cancel', 'the safe choice has the focus');
    assert(dialog.querySelectorAll('.lg-check.fail').length === 2 && dialog.querySelector('.lg-overall.fail'));
    dialog.querySelector('[data-action=bypass]').click();
    eq(await answer, 'bypass');
    assert(!document.querySelector('.lg-overlay'), 'the popup must close');
  });

  test('failure popup: Cancel and Escape both cancel', async () => {
    cleanDom();
    const ui = newUi();
    let answer = ui.askBypass(failedView());
    document.querySelector('[data-action=cancel]').click();
    eq(await answer, 'cancel');
    answer = ui.askBypass(failedView());
    press(document.activeElement, 'Escape');
    eq(await answer, 'cancel');
    assert(!document.querySelector('.lg-overlay'));
  });

  test('failure popup: Tab stays inside the dialog', async () => {
    cleanDom();
    const ui = newUi();
    const answer = ui.askBypass(failedView());
    const buttons = document.querySelectorAll('.lg-btn');
    buttons[1].focus();
    press(buttons[1], 'Tab');                         // from the last control, wraps to the first
    assert(document.querySelector('.lg-dialog').contains(document.activeElement));
    document.querySelector('[data-action=cancel]').click();
    await answer;
  });

  test('confirmation: names the failed checks; Go back / Escape do not confirm; Yes does', async () => {
    cleanDom();
    const ui = newUi();
    const view = failedView('near_wicket', 'camera_stability');
    let answer = ui.confirmBypass(view);
    const dialog = document.querySelector('.lg-dialog');
    eq([...dialog.querySelectorAll('.lg-failed-list li')].map((n) => n.textContent),
      ['Stumps closest to the camera', 'Camera held steady']);
    assert(/2 checks did not pass/.test(dialog.textContent));
    assert(/keep a note of the problems/.test(dialog.textContent));
    eq(document.activeElement.textContent, 'Go back');
    document.querySelector('[data-action=back]').click();
    eq(await answer, false);
    answer = ui.confirmBypass(view);
    press(document.activeElement, 'Escape');
    eq(await answer, false);
    answer = ui.confirmBypass(view);
    document.querySelector('[data-action=confirm]').click();
    eq(await answer, true);
  });

  test('dismissDialogs cancels an open popup (mode switch)', async () => {
    cleanDom();
    const ui = newUi();
    const answer = ui.askBypass(failedView());
    ui.dismissDialogs();
    eq(await answer, 'cancel');
    assert(!document.querySelector('.lg-overlay'));
  });

  test('error dialog, progress panel, pass status and the Start button', async () => {
    cleanDom();
    const ui = newUi();
    startButton.textContent = '▶ Start Camera';
    const ui2 = newUi();
    ui2.setBusy(true);
    assert(startButton.disabled && /Checking your setup/.test(startButton.textContent));
    ui2.setBusy(false);
    assert(!startButton.disabled && startButton.textContent === '▶ Start Camera');

    ui.showProgress('Finding the stumps...', 40);
    const panel = stage.querySelector('.lg-panel');
    assert(panel && !panel.hidden && /Finding the stumps/.test(panel.textContent));
    eq(panel.querySelector('.lg-meter > div').style.width, '40%');
    ui.showPass(passedView());
    assert(/Camera setup is good/.test(panel.textContent) && panel.classList.contains('pass'));
    assert(/All 10 checks passed/.test(panel.textContent));
    ui.hideProgress();
    assert(panel.hidden);

    ui.showError({ stage: 'camera', message: 'No camera was found.' });
    const dialog = document.querySelector('.lg-dialog');
    assert(/Live was not started/.test(dialog.textContent) && /No camera was found/.test(dialog.textContent));
    dialog.querySelector('[data-action=close]').click();
    assert(!document.querySelector('.lg-overlay'));
  });

  test('live badge shows GOOD, or NEEDS ATTENTION with the number of checks that did not pass', () => {
    const ui = newUi();
    ui.showLive(passedView());
    eq(badgeText.textContent, 'GOOD');
    assert(badge.classList.contains('success') && badge.style.display === 'flex');
    ui.showLive(bypassedView('near_wicket', 'far_wicket'));
    eq(badgeText.textContent, 'NEEDS ATTENTION (2)');
    assert(badge.classList.contains('warning'));
    assert(/Stumps closest to the camera/.test(badge.title) && /Stumps at the far end/.test(badge.title));
    ui.hideLive();
    eq(badge.style.display, 'none');
  });

  test('no technical word is on screen in a failed report, the popups or the progress panel', async () => {
    cleanDom();
    const TECH = /\b(FAIL|px|FPS|DRS|V5|JSON|API|HTTP|WebSocket|bypass|validation|calibrat\w*|reprojection|homography|kinematic\w*|telemetry|session|server)\b|OVERALL|\bnull\b|undefined|NaN/i;
    const view = failedView('near_wicket', 'metric_calibration', 'video_quality', 'camera_stability');
    view.validation.checks.forEach((c) => {
      c.measurements = [{ name: 'Reprojection error', measured: '0.9 px', expected: '<= 0.5 px' },
        { name: 'Measured frame rate', measured: '29 FPS', expected: '>= 30 FPS' },
        { name: 'DRS line between the wickets', measured: 'invalid', expected: 'valid' }];
    });
    const ui = newUi();
    const answer = ui.askBypass(view);
    const text = document.querySelector('.lg-dialog').textContent;
    assert(!TECH.test(text), 'technical wording on screen: ' + (text.match(TECH) || [])[0]);
    document.querySelector('[data-action=bypass]').click();
    await answer;
    const confirm = ui.confirmBypass(view);
    const text2 = document.querySelector('.lg-dialog').textContent;
    assert(!TECH.test(text2), 'technical wording on screen: ' + (text2.match(TECH) || [])[0]);
    document.querySelector('[data-action=back]').click();
    await confirm;
    ui.showProgress('Finding the stumps...', 10);
    assert(!TECH.test(stage.querySelector('.lg-panel').textContent));
    ui.showPass(passedView());
    assert(!TECH.test(stage.querySelector('.lg-panel').textContent), stage.querySelector('.lg-panel').textContent);
    ui.hideProgress();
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
      cleanDom();
    }
    out.textContent += `\n${tests.length - failed} passed, ${failed} failed\n`;
    document.body.dataset.failed = String(failed);
    document.body.dataset.total = String(tests.length);
    document.body.dataset.done = 'true';
  })();
})();
