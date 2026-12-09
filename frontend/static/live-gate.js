/**
 * LIVE CAMERA: SETUP VALIDATION BEFORE GOING LIVE
 *
 * Start Live no longer opens the live camera straight away. The sequence is:
 *   1. ask the backend for a live session            POST /api/live/session
 *   2. record a short setup clip from the camera     (captureClip, provided by app.js)
 *   3. the backend runs the EXISTING setup validation on it
 *   4. every check passed  -> go live automatically
 *      some check failed   -> show the full report; the user can Cancel, or Bypass Checks (after a confirmation)
 *   5. open the camera, activate the session, connect /ws/live (the server refuses all of this without step 4)
 *
 * The server enforces the rule (see backend/live_session.py); this file only drives the sequence and shows it.
 * The controller has no DOM dependency, so it is tested with fakes (tests/frontend/live_gate.test.html).
 * Every value shown comes from the backend report; server text is only ever inserted as text.
 */
(function (root, factory) {
  'use strict';
  const exported = factory(root.PlainText || (typeof require === 'function' ? require('./plain-language.js') : null));
  if (typeof module === 'object' && module.exports) module.exports = exported;
  root.LiveGate = exported;
})(typeof self !== 'undefined' ? self : this, function (PT) {
  'use strict';

  // --------------------------------------------------------------------------
  // Errors and their wording
  // --------------------------------------------------------------------------
  class GateError extends Error {
    constructor(kind, message, extra) {
      super(message);
      this.name = 'GateError';
      this.kind = kind;
      Object.assign(this, extra || {});
    }
  }

  function detailOf(body) {
    if (!body) return '';
    const detail = body.detail;
    if (typeof detail === 'string') return detail;
    if (Array.isArray(detail)) return detail.map((d) => (d && d.msg) || '').filter(Boolean).join('; ');
    return '';
  }

  /** What the person is told when a step of starting live fails. `phase` is 'setup' (setup clip) or 'live'. */
  function describeError(stage, err, phase) {
    const detail = PT.problem(err && err.message, 'Something went wrong. Please try again.');
    const name = (err && err.name) || '';
    if (stage === 'camera') {
      let reason = PT.problem(err && err.message, 'Please check that your camera is connected and allowed, then try again.');
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        reason = 'Camera access was blocked. Please allow camera access for this website in your browser, then try again.';
      } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        reason = 'No camera was found. Please connect a camera and try again.';
      } else if (name === 'NotReadableError' || name === 'TrackStartError') {
        reason = 'The camera could not be used. Another app may be using it. Close other apps that use the camera, then try again.';
      } else if (name === 'OverconstrainedError') {
        reason = 'This camera is not good enough. It needs a picture size of at least 1280 x 720 and 30 frames per second.';
      }
      return phase === 'live'
        ? `Your camera setup was fine, but the live camera could not start. ${reason}`
        : `We could not open your camera for the setup check, so Live was not started. ${reason}`;
    }
    if (stage === 'session') {
      return err && err.status === 409
        ? 'Live is already starting or running. Please stop it first, then try again.'
        : `Live could not be started. ${detail}`;
    }
    if (stage === 'validation') {
      return `The camera setup check could not be finished, so Live was not started. ${detail}`;
    }
    if (stage === 'bypass') return `Live was not started. ${detail}`;
    if (stage === 'activate') return `Live could not be started. ${detail}`;
    if (stage === 'websocket') return 'The live connection could not be made. Please check your internet and try again.';
    return detail;
  }

  // --------------------------------------------------------------------------
  // API client (the backend: backend/live_session_api.py)
  // --------------------------------------------------------------------------
  function createApi(fetchFn, base) {
    const root = base || '/api/live/session';
    const json = { 'Content-Type': 'application/json' };

    async function request(path, options) {
      let res;
      try {
        res = await fetchFn(root + path, options);
      } catch (e) {
        throw new GateError('network', 'We could not connect. Please check your internet connection and try again.', { cause: e });
      }
      let body = null;
      try { body = await res.json(); } catch (_) { /* no JSON body */ }
      if (!res.ok) {
        throw new GateError('http', detailOf(body) || 'Something went wrong. Please try again.',
          { status: res.status, body });
      }
      return body;
    }

    return {
      createSession: () => request('', { method: 'POST' }),
      uploadClip(id, blob) {
        const form = new FormData();
        form.append('file', blob, 'live_setup_clip' + (/mp4/i.test(blob.type || '') ? '.mp4' : '.webm'));
        return request(`/${id}/validation`, { method: 'POST', body: form });
      },
      getSession: (id) => request(`/${id}`, { cache: 'no-store' }),
      bypass: (id, validationId) => request(`/${id}/bypass`, {
        method: 'POST', headers: json, body: JSON.stringify({ confirm: true, validation_id: validationId })
      }),
      activate: (id) => request(`/${id}/activate`, { method: 'POST' }),
      end: (id, info) => request(`/${id}/end`, { method: 'POST', headers: json, body: JSON.stringify(info || {}) }),
      endUrl: (id) => `${root}/${id}/end`
    };
  }

  // --------------------------------------------------------------------------
  // Controller: the sequence, with every outside effect injected
  // --------------------------------------------------------------------------
  /**
   * deps.api            createApi(...)
   * deps.ui             see createDomUi; the same shape is used by the tests
   * deps.captureClip    (seconds, onTick(elapsed, total)) => Promise<Blob>   opens, records and releases the camera
   * deps.openCamera     () => Promise                                         opens the live camera and preview
   * deps.closeCamera    () => void                                            releases it again
   * deps.connectSocket  (sessionId) => Promise                                connects /ws/live for the session
   * deps.sleep          (ms) => Promise (default: setTimeout)
   * deps.sendBeacon     (url, blob) => bool (optional)
   * deps.options        { pollIntervalMs, passDisplayMs, maxPollFailures, maxWaitMs }
   */
  function createController(deps) {
    const { api, ui } = deps;
    const options = Object.assign(
      { pollIntervalMs: 1500, passDisplayMs: 900, maxPollFailures: 5, maxWaitMs: 20 * 60 * 1000 }, deps.options);
    const sleep = deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

    let busy = false;      // a start sequence is running: further Start clicks are ignored
    let live = false;
    let aborted = false;
    let sessionId = null;

    async function endQuietly(info) {
      const id = sessionId;
      if (!id) return;
      try { await api.end(id, info); } catch (_) { /* the server expires an abandoned session by itself */ }
    }

    async function cancelled(reason) {
      ui.dismissDialogs();
      ui.hideProgress();
      await endQuietly({ reason: reason || 'user_cancelled' });
      sessionId = null;
      return { outcome: 'CANCELLED' };
    }

    async function failed(stage, err, phase) {
      const message = describeError(stage, err, phase);
      ui.dismissDialogs();
      ui.hideProgress();
      await endQuietly({ reason: `${stage}_failed`, stage, message });
      sessionId = null;
      ui.showError({ stage, message });
      return { outcome: 'ERROR', stage, message };
    }

    async function waitForDecision() {
      const startedAt = Date.now();
      let failures = 0;
      for (;;) {
        if (aborted) return null;
        let view;
        try {
          view = await api.getSession(sessionId);
          failures = 0;
        } catch (e) {
          if (e.status === 404 || ++failures >= options.maxPollFailures) throw e;
          await sleep(options.pollIntervalMs);
          continue;
        }
        if (view.state !== 'VALIDATING' && view.state !== 'AWAITING_CLIP') return view;
        const v = view.validation;
        ui.showProgress(PT.stage(v && v.stage, 'Checking your camera setup...'), v ? v.progress_pct : 0);
        if (Date.now() - startedAt > options.maxWaitMs) {
          throw new GateError('timeout', 'The camera setup check is taking too long. Please try again.');
        }
        await sleep(options.pollIntervalMs);
      }
    }

    async function goLive(view) {
      ui.showProgress('Starting the live camera...', 100);
      try {
        await deps.openCamera();
      } catch (e) {
        deps.closeCamera();
        return failed('camera', e, 'live');
      }
      if (aborted) { deps.closeCamera(); return cancelled(); }
      try {
        await api.activate(sessionId);
      } catch (e) {
        deps.closeCamera();
        return failed('activate', e);
      }
      try {
        await deps.connectSocket(sessionId);
      } catch (e) {
        deps.closeCamera();
        return failed('websocket', e);
      }
      live = true;
      ui.hideProgress();
      ui.showLive(view);
      return { outcome: 'LIVE', authorization: view.authorization, sessionId };
    }

    async function run() {
      let session;
      try {
        session = await api.createSession();
      } catch (e) {
        return failed('session', e);
      }
      sessionId = session.session_id;

      // 1. a short clip from the camera, for the existing setup validation
      const total = (session.setup_clip && session.setup_clip.record_seconds) || 8;
      const recordingText = (elapsed) =>
        `Recording your test video: ${Math.min(total, Math.ceil(elapsed))} of ${Math.round(total)} seconds. ` +
        'Keep the camera still and the whole pitch in view.';
      ui.showProgress(recordingText(0), 0);
      let clip;
      try {
        clip = await deps.captureClip(total, (elapsed) =>
          ui.showProgress(recordingText(elapsed), 100 * Math.min(1, elapsed / total)));
      } catch (e) {
        return failed('camera', e, 'setup');
      }
      if (aborted) return cancelled();

      // 2. the existing validation runs on it
      ui.showProgress('Sending your test video...', null);
      try {
        await api.uploadClip(sessionId, clip);
      } catch (e) {
        return failed('validation', e);
      }
      let view;
      try {
        view = await waitForDecision();
      } catch (e) {
        return failed('validation', e);
      }
      if (aborted || !view) return cancelled();

      // 3. proceed, ask, or stop
      if (view.state === 'AUTHORIZED') {                       // every check passed: no question asked
        ui.showPass(view);
        await sleep(options.passDisplayMs);
        if (aborted) return cancelled();
      } else if (view.state === 'VALIDATION_FAILED') {
        for (;;) {
          const choice = await ui.askBypass(view);
          if (aborted || choice !== 'bypass') return cancelled('user_cancelled');
          const sure = await ui.confirmBypass(view);
          if (aborted) return cancelled();
          if (!sure) continue;                                 // back to the report: nothing was bypassed
          try {
            view = await api.bypass(sessionId, view.validation.validation_id);
          } catch (e) {
            return failed('bypass', e);
          }
          break;
        }
      } else {                                                 // ERROR / CANCELLED / ENDED: never authorised
        const message = PT.problem(view.error && view.error.message, 'The camera setup check stopped unexpectedly. Please try again.');
        return failed('validation', new GateError('state', message));
      }

      return goLive(view);
    }

    async function start() {
      if (busy || live) return { outcome: 'IGNORED' };         // repeated clicks never open a second session
      busy = true;
      aborted = false;
      ui.setBusy(true);
      try {
        return await run();
      } finally {
        busy = false;
        ui.setBusy(false);
      }
    }

    /** Stops a sequence that is still running (mode switch, page change). */
    function abort() {
      if (!busy) return;
      aborted = true;
      ui.dismissDialogs();
    }

    /** The live session ended (Stop Camera, or the server ended it): tell the server, and allow a new start. */
    async function release(reason) {
      if (busy) { abort(); return; }
      const wasLive = live;
      live = false;
      ui.hideLive();
      if (wasLive || sessionId) await endQuietly({ reason: reason || 'user_stopped' });
      sessionId = null;
    }

    return {
      start,
      abort,
      release,
      isBusy: () => busy,
      isLive: () => live,
      sessionId: () => sessionId,
      /** For pagehide: the browser may close before a normal request finishes. */
      endOnUnload() {
        if (!sessionId || !deps.sendBeacon) return;
        const body = new Blob([JSON.stringify({ reason: 'page_closed' })], { type: 'application/json' });
        deps.sendBeacon(api.endUrl(sessionId), body);
      }
    };
  }

  // --------------------------------------------------------------------------
  // DOM
  // --------------------------------------------------------------------------
  function h(doc, tag, className, text) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function formatTime(iso) {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString();
  }

  function renderCheck(doc, check) {
    const pass = check.status === 'PASS';
    const li = h(doc, 'li', `lg-check ${pass ? 'pass' : 'fail'}`);
    li.dataset.check = check.key;
    li.dataset.status = check.status;
    const head = h(doc, 'div', 'lg-check-head');
    const mark = h(doc, 'span', 'lg-mark', pass ? '✓' : '✕');
    mark.setAttribute('aria-hidden', 'true');
    head.append(mark, h(doc, 'span', 'lg-name', PT.checkName(check.key, check.label)),
      h(doc, 'span', 'lg-state', PT.statusWord(check.status)));
    li.append(head, h(doc, 'div', 'lg-reason', PT.checkReason(check)));

    const rows = check.measurements || [];
    if (rows.length) {
      const details = h(doc, 'details', 'lg-measure');
      if (!pass) details.open = true;
      details.append(h(doc, 'summary', '', 'What we measured'));
      const table = h(doc, 'table');
      const thead = h(doc, 'thead');
      const headRow = h(doc, 'tr');
      ['What', 'We measured', 'We need'].forEach((t) => headRow.append(h(doc, 'th', '', t)));
      thead.append(headRow);
      table.append(thead);
      const body = h(doc, 'tbody');
      rows.forEach((r) => {
        const tr = h(doc, 'tr');
        tr.append(h(doc, 'td', '', PT.measureName(r.name)), h(doc, 'td', 'lg-measured', PT.measureValue(r.measured)),
          h(doc, 'td', 'lg-expected', PT.measureValue(r.expected || '-')));
        body.append(tr);
      });
      table.append(body);
      details.append(table);
      li.append(details);
    }
    return li;
  }

  /** The full validation report of a session view: overall status, every check, measured vs expected, time. */
  function renderReport(doc, view) {
    const v = view.validation || {};
    const rootEl = h(doc, 'div', 'lg-report');
    const summary = h(doc, 'div', 'lg-summary');
    summary.append(
      h(doc, 'span', `lg-overall ${v.status === 'PASS' ? 'pass' : 'fail'}`, PT.overallWord(v.status)),
      h(doc, 'span', 'lg-counts', `${v.passed_checks} of ${v.total_checks} checks passed, ${v.failed_checks} need attention`),
      h(doc, 'span', 'lg-time', v.timestamp ? `Checked ${formatTime(v.timestamp)}` : ''));
    const list = h(doc, 'ul', 'lg-checks');
    (v.checks || []).forEach((check) => list.append(renderCheck(doc, check)));
    rootEl.append(summary, list);
    if (v.preview_image) {
      const link = h(doc, 'a', 'lg-preview-link', 'See the picture we checked');
      link.href = v.preview_image;
      link.target = '_blank';
      link.rel = 'noopener';
      rootEl.append(link);
    }
    return rootEl;
  }

  let dialogSeq = 0;

  /** A modal dialog. Resolves with the id of the chosen action. Escape resolves `escapeId`. No backdrop click. */
  function openDialog(doc, spec) {
    const previous = doc.activeElement;
    const overlay = h(doc, 'div', 'lg-overlay');
    const dialog = h(doc, 'div', `lg-dialog ${spec.tone || ''}`);
    const titleId = `lg-title-${++dialogSeq}`;
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', titleId);

    const header = h(doc, 'div', 'lg-head');
    const title = h(doc, 'h2', 'lg-title', spec.title);
    title.id = titleId;
    header.append(title);
    const body = h(doc, 'div', 'lg-body');
    body.append(spec.content);
    const footer = h(doc, 'div', 'lg-foot');
    const buttons = {};
    spec.actions.forEach((a) => {
      const b = h(doc, 'button', `lg-btn ${a.kind || 'secondary'}`, a.label);
      b.type = 'button';
      b.dataset.action = a.id;
      buttons[a.id] = b;
      footer.append(b);
    });
    dialog.append(header, body, footer);
    overlay.append(dialog);

    let settle;
    const promise = new Promise((resolve) => { settle = resolve; });
    let closed = false;
    function close(result) {
      if (closed) return;
      closed = true;
      overlay.remove();
      if (previous && typeof previous.focus === 'function') { try { previous.focus(); } catch (_) { /* gone */ } }
      settle(result);
    }
    spec.actions.forEach((a) => buttons[a.id].addEventListener('click', () => close(a.id)));
    overlay.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); close(spec.escapeId); return; }
      if (e.key !== 'Tab') return;
      const focusable = Array.from(dialog.querySelectorAll('button, a[href], summary')).filter((n) => !n.disabled);
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && doc.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && doc.activeElement === last) { e.preventDefault(); first.focus(); }
    });
    doc.body.append(overlay);
    (buttons[spec.focusId] || footer.firstChild).focus();
    return { promise, close };
  }

  /**
   * opts: { document, host (element that holds the video), startButton, setupBadge, setupBadgeText }
   * The failure popup offers Cancel and Bypass Checks; Bypass Checks asks for a confirmation first.
   */
  function createDomUi(opts) {
    const doc = opts.document;
    const startButton = opts.startButton || null;
    const startLabel = startButton ? startButton.textContent : '';
    let panel = null;
    let current = null;      // the open dialog, if any

    function ensurePanel() {
      if (panel || !opts.host) return panel;
      panel = h(doc, 'div', 'lg-panel');
      panel.hidden = true;
      panel.setAttribute('role', 'status');
      panel.setAttribute('aria-live', 'polite');
      panel.append(h(doc, 'div', 'lg-panel-title'), h(doc, 'div', 'lg-meter'), h(doc, 'div', 'lg-panel-sub'));
      panel.children[1].append(h(doc, 'div'));
      opts.host.append(panel);
      return panel;
    }

    function setPanel(title, sub, pct, tone) {
      const p = ensurePanel();
      if (!p) return;
      p.hidden = false;
      p.className = `lg-panel ${tone || ''}`;
      p.children[0].textContent = title;
      p.children[2].textContent = sub || '';
      const fill = p.children[1].firstChild;
      p.children[1].hidden = pct === null || pct === undefined;
      fill.style.width = `${Math.max(0, Math.min(100, pct || 0))}%`;
    }

    function ask(spec) {
      if (current) current.close(spec.escapeId);
      current = openDialog(doc, spec);
      const dialog = current;
      return dialog.promise.then((id) => { if (current === dialog) current = null; return id; });
    }

    const failedNames = (view) => view.validation.checks.filter((c) => c.status !== 'PASS')
      .map((c) => PT.checkName(c.key, c.label));

    return {
      setBusy(busy) {
        if (!startButton) return;
        startButton.disabled = busy;
        startButton.textContent = busy ? 'Checking your setup...' : startLabel;
      },
      showProgress(text, pct) {
        setPanel('Checking your camera setup', text, pct);
      },
      hideProgress() {
        if (panel) panel.hidden = true;
      },
      showPass(view) {
        const t = view.validation && view.validation.timestamp;
        setPanel('Camera setup is good', `All ${view.validation.total_checks} checks passed` +
          (t ? ` (${formatTime(t)}). Starting the live camera...` : '. Starting the live camera...'), null, 'pass');
      },
      askBypass(view) {
        if (panel) panel.hidden = true;
        const content = h(doc, 'div');
        content.append(
          h(doc, 'p', 'lg-lead', 'Live was not started because your camera setup needs attention. ' +
            'Please read the results below.'),
          renderReport(doc, view),
          h(doc, 'p', 'lg-warning', 'You can start Live anyway. The problems above will not go away, and speed results may be ' +
            'less accurate. We will keep a note of them.'));
        return ask({
          title: 'Camera Setup Needs Attention', tone: 'fail', content, escapeId: 'cancel', focusId: 'cancel',
          actions: [{ id: 'cancel', label: 'Cancel', kind: 'secondary' },
                    { id: 'bypass', label: 'Start Anyway', kind: 'bypass' }]
        }).then((id) => (id === 'bypass' ? 'bypass' : 'cancel'));
      },
      confirmBypass(view) {
        const names = failedNames(view);
        const content = h(doc, 'div');
        const list = h(doc, 'ul', 'lg-failed-list');
        names.forEach((n) => list.append(h(doc, 'li', '', n)));
        content.append(
          h(doc, 'p', 'lg-lead', `${names.length} check${names.length === 1 ? '' : 's'} did not pass:`), list,
          h(doc, 'p', 'lg-warning', 'If you continue, Live starts without fixing these. Speed results from this setup ' +
            'may be less accurate, or a speed may not be shown at all. We will keep a note of the problems.'));
        return ask({
          title: 'Start Live anyway?', tone: 'fail', content, escapeId: 'back', focusId: 'back',
          actions: [{ id: 'back', label: 'Go back', kind: 'secondary' },
                    { id: 'confirm', label: 'Yes, start anyway', kind: 'bypass' }]
        }).then((id) => id === 'confirm');
      },
      showError(info) {
        const content = h(doc, 'p', 'lg-lead', info.message);
        ask({ title: 'Live was not started', tone: 'fail', content, escapeId: 'close', focusId: 'close',
              actions: [{ id: 'close', label: 'OK', kind: 'secondary' }] });
      },
      showLive(view) {
        if (!opts.setupBadge) return;
        const bypassed = view.authorization === 'BYPASSED';
        const failed = view.validation ? view.validation.failed_checks : 0;
        opts.setupBadge.style.display = 'flex';
        opts.setupBadge.className = `hud-badge ${bypassed ? 'warning' : 'success'}`;
        if (opts.setupBadgeText) {
          opts.setupBadgeText.textContent = bypassed ? `NEEDS ATTENTION (${failed})` : 'GOOD';
        }
        opts.setupBadge.title = bypassed
          ? `Live was started even though ${failed} camera check${failed === 1 ? '' : 's'} did not pass: ` + failedNames(view).join(', ')
          : 'Your camera setup passed every check';
      },
      hideLive() {
        if (opts.setupBadge) opts.setupBadge.style.display = 'none';
      },
      dismissDialogs() {
        if (current) { const dialog = current; current = null; dialog.close('cancel'); }
      }
    };
  }

  return { GateError, describeError, createApi, createController, createDomUi, renderReport, openDialog };
});
