/**
 * INPUT VIDEO: AUTOMATIC SETUP VALIDATION REPORT
 *
 * Every uploaded Input Video is validated by the backend (POST /api/video/upload starts the existing setup
 * validation). This file follows that validation and shows its complete report; app.js then starts the speed analysis,
 * exactly as before, once the report is in. Validation and speed calculation stay separate processes.
 *
 *   run(upload.validation)  polls GET /api/video/validation/{id} until the backend says it is complete, then shows
 *                           the report: overall PASS/FAIL, every check (PASS green, FAIL red) with the measured value,
 *                           the expected threshold and the failure reason, and the list of ALL failed checks.
 *
 * Nothing here decides pass or fail or changes a result: every value comes from the backend report and is inserted
 * as text. The controller has no DOM dependency, so it is tested with fakes (tests/frontend/input_validation.test.html).
 * The per-check report is the one the live camera gate uses (LiveGate.renderReport).
 */
(function (root, factory) {
  'use strict';
  const exported = factory(root.LiveGate || (typeof require === 'function' ? require('./live-gate.js') : null),
    root.PlainText || (typeof require === 'function' ? require('./plain-language.js') : null));
  if (typeof module === 'object' && module.exports) module.exports = exported;
  root.InputValidation = exported;
})(typeof self !== 'undefined' ? self : this, function (LiveGate, PT) {
  'use strict';

  const { GateError } = LiveGate;

  const NO_CONNECTION = 'We could not connect. Please check your internet connection and try again.';
  const SOMETHING_WRONG = 'Something went wrong. Please try again.';

  // --------------------------------------------------------------------------
  // API
  // --------------------------------------------------------------------------
  function createApi(fetchImpl) {
    const doFetch = fetchImpl || ((...args) => fetch(...args));
    return {
      async get(id) {
        let res;
        try {
          res = await doFetch(`/api/video/validation/${encodeURIComponent(id)}`);
        } catch (e) {
          throw new GateError('network', NO_CONNECTION);
        }
        let body = null;
        try { body = await res.json(); } catch (_) { /* not JSON */ }
        if (!res.ok) {
          const detail = body && body.detail;
          throw new GateError('http', PT.problem(typeof detail === 'string' ? detail : '', SOMETHING_WRONG),
            { status: res.status });
        }
        return body;
      },
      async start(videoPath) {
        let res;
        try {
          res = await doFetch('/api/video/validation', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ video_path: videoPath })
          });
        } catch (e) {
          throw new GateError('network', NO_CONNECTION);
        }
        let body = null;
        try { body = await res.json(); } catch (_) { /* not JSON */ }
        if (!res.ok) {
          const detail = body && body.detail;
          throw new GateError('http', PT.problem(typeof detail === 'string' ? detail : '', SOMETHING_WRONG),
            { status: res.status });
        }
        return body;
      }
    };
  }

  // --------------------------------------------------------------------------
  // Controller: follows one validation at a time; a newer upload supersedes the older one
  // --------------------------------------------------------------------------
  const OUTCOME = { COMPLETED: 'COMPLETED', ERROR: 'ERROR', CANCELLED: 'CANCELLED', DECLINED: 'DECLINED' };
  const AWAITING = 'AWAITING_CONFIRMATION';

  function createController(deps) {
    const { api, ui } = deps;
    const sleep = deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const options = Object.assign({ pollIntervalMs: 1000, maxPollFailures: 5, maxWaitMs: 30 * 60 * 1000 }, deps.options);
    let sequence = 0;
    let running = false;

    function fail(message, view) {
      ui.showError({ message, view: view || null });
      return { outcome: OUTCOME.ERROR, message, view: view || null, passed: null };
    }

    /** `upload` is the upload response: { validation: {id, state, complete, ...}, file_name }. */
    async function run(upload) {
      const mine = ++sequence;                   // a newer run (another upload) makes this one stop quietly
      const stale = () => mine !== sequence;
      running = true;
      try {
        let first = upload && upload.validation;
        const fileName = (upload && upload.file_name) || (first && first.video && first.video.file_name) || '';
        if (first && first.state === AWAITING) {
          // Below the recommended frame rate: the backend holds the validation until the user decides.
          const choice = await ui.askLowFps(upload.fps_check || {});
          if (stale()) return { outcome: OUTCOME.CANCELLED };
          if (choice !== 'continue') {                  // Cancel: nothing runs, the uploaded file is left alone
            ui.clear();
            return { outcome: OUTCOME.DECLINED };
          }
          try {
            first = await api.start((first.video && first.video.file_path) || upload.file_path);
          } catch (e) {
            return fail(`We could not start checking your video. ${PT.problem(e && e.message, SOMETHING_WRONG)}`);
          }
          if (stale()) return { outcome: OUTCOME.CANCELLED };
        }
        if (!first || !first.id) {
          const why = first && first.error && first.error.message;
          return fail(PT.problem(why, 'We could not check this video. Please try uploading it again.'));
        }
        let view = first;
        const startedAt = Date.now();
        let failures = 0;
        ui.showProgress({ fileName, stage: 'Getting started...', pct: 0, state: view.state });
        while (!view.complete) {
          if (Date.now() - startedAt > options.maxWaitMs) {
            return fail('Checking your video is taking too long. Please try uploading it again.');
          }
          await sleep(options.pollIntervalMs);
          if (stale()) return { outcome: OUTCOME.CANCELLED };
          try {
            view = await api.get(first.id);
            failures = 0;
          } catch (e) {
            if (stale()) return { outcome: OUTCOME.CANCELLED };
            failures += 1;
            if ((e && e.status === 404) || failures >= options.maxPollFailures) {
              return fail(`We could not get the result of the check. ${PT.problem(e && e.message, SOMETHING_WRONG)}`);
            }
            continue;
          }
          if (stale()) return { outcome: OUTCOME.CANCELLED };
          if (!view.complete) {
            const v = view.validation || {};
            ui.showProgress({ fileName, state: view.state, stage: view.state === 'QUEUED'
              ? 'Waiting for another check to finish...' : PT.stage(v.stage, 'Checking your video...'),
              pct: v.progress_pct || 0 });
          }
        }
        if (stale()) return { outcome: OUTCOME.CANCELLED };
        if (view.state === 'ERROR' || !view.validation) {
          const message = PT.problem(view.error && view.error.message, 'We could not finish checking this video.');
          return fail(message, view);
        }
        ui.showReport(view);
        return { outcome: OUTCOME.COMPLETED, view, passed: view.passed === true };
      } finally {
        if (mine === sequence) running = false;
      }
    }

    return {
      run,
      isRunning: () => running,
      cancel() { sequence += 1; running = false; },
      clear() { sequence += 1; running = false; ui.clear(); }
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

  /** Every failed check by name and reason: the report below carries the measurements. Never truncated. */
  function renderFailureSummary(doc, view) {
    const failed = ((view.validation && view.validation.checks) || []).filter((c) => c.status !== 'PASS');
    if (!failed.length) return null;
    const box = h(doc, 'div', 'iv-failed');
    box.append(h(doc, 'div', 'iv-failed-title',
      `${failed.length} ${failed.length === 1 ? 'check needs' : 'checks need'} attention`));
    const list = h(doc, 'ul', 'lg-failed-list');
    failed.forEach((c) => {
      const li = h(doc, 'li');
      li.dataset.check = c.key;
      li.append(h(doc, 'strong', '', PT.checkName(c.key, c.label)), h(doc, 'span', '', `: ${PT.checkReason(c)}`));
      list.append(li);
    });
    box.append(list);
    return box;
  }

  /**
   * The card above the video workspace.
   * opts: { document, card, body, fileLabel, toggle }
   */
  function createCardUi(opts) {
    const doc = opts.document;
    const { card, body, fileLabel, toggle } = opts;
    let collapsed = false;

    function applyCollapsed() {
      body.hidden = collapsed;
      if (toggle) {
        toggle.textContent = collapsed ? 'Show results' : 'Hide results';
        toggle.setAttribute('aria-expanded', String(!collapsed));
      }
    }
    if (toggle) toggle.addEventListener('click', () => { collapsed = !collapsed; applyCollapsed(); });

    function open(fileName, tone) {
      card.style.display = 'block';
      card.dataset.tone = tone;
      if (fileLabel) fileLabel.textContent = fileName || '';
      body.textContent = '';
    }

    let dialog = null;

    /** Low frame rate popup: resolves 'continue' or 'cancel' (Escape cancels). Continue is not a validation result. */
    function askLowFps(fps) {
      const known = typeof fps.detected_fps === 'number';
      const minimum = fps.minimum_fps || 35;
      const content = h(doc, 'div');
      content.append(h(doc, 'p', 'lg-lead', known
        ? `This video is not smooth enough. It records fewer than ${minimum} pictures every second. ` +
          'A choppy video can make it harder to follow the ball, so the speed may be less accurate.'
        : 'We could not tell how smooth this video is. A choppy video can make it harder to follow the ball, ' +
          'so the speed may be less accurate.'));
      const rows = h(doc, 'dl', 'iv-fps');
      [['Your video (pictures per second)', known ? String(fps.detected_fps) : 'Not available'],
       ['Recommended (pictures per second)', `at least ${minimum}`]].forEach(([k, v]) => {
        const row = h(doc, 'div', 'iv-fps-row');
        row.append(h(doc, 'dt', '', k), h(doc, 'dd', '', v));
        rows.append(row);
      });
      content.append(rows,
        h(doc, 'p', 'lg-warning', 'Your speed result may be less accurate. If you continue, we will still check your ' +
          'camera setup first. Continuing does not mean the video is approved.'));
      dialog = LiveGate.openDialog(doc, {
        title: 'Low Video Quality', tone: 'fail', content, escapeId: 'cancel', focusId: 'cancel',
        actions: [{ id: 'cancel', label: 'Cancel', kind: 'secondary' }, { id: 'continue', label: 'Continue Anyway', kind: 'primary' }]
      });
      const mine = dialog;
      return mine.promise.then((id) => { if (dialog === mine) dialog = null; return id === 'continue' ? 'continue' : 'cancel'; });
    }

    return {
      askLowFps,
      showProgress({ fileName, stage, pct, state }) {
        open(fileName, 'running');
        collapsed = false;
        applyCollapsed();
        if (toggle) toggle.hidden = true;
        const row = h(doc, 'div', 'iv-running');
        row.setAttribute('role', 'status');
        row.append(h(doc, 'span', 'spinner-icon'),
          h(doc, 'span', 'iv-running-text',
            `${state === 'QUEUED' ? 'Please wait' : 'Checking your camera setup'}: ${stage}${pct ? ` (${Math.round(pct)}%)` : ''}`));
        body.append(row);
      },
      showReport(view) {
        const pass = view.passed === true;
        open((view.video && view.video.file_name) || '', pass ? 'pass' : 'fail');
        if (toggle) toggle.hidden = false;
        collapsed = false;
        applyCollapsed();
        const summary = renderFailureSummary(doc, view);
        if (summary) body.append(summary);
        body.append(LiveGate.renderReport(doc, view));
      },
      showError({ message, view }) {
        open((view && view.video && view.video.file_name) || (fileLabel && fileLabel.textContent) || '', 'error');
        if (toggle) toggle.hidden = true;
        collapsed = false;
        applyCollapsed();
        const box = h(doc, 'div', 'iv-error');
        box.setAttribute('role', 'alert');
        box.append(h(doc, 'div', 'iv-error-title', 'We could not check this video'),
          h(doc, 'div', 'iv-error-text', message),
          h(doc, 'div', 'iv-error-note',
            'We could not confirm that your camera setup was right. Your speed result is worked out separately and will still appear.'));
        body.append(box);
      },
      clear() {
        if (dialog) { const open = dialog; dialog = null; open.close('cancel'); }
        card.style.display = 'none';
        card.dataset.tone = '';
        body.textContent = '';
      }
    };
  }

  return { createApi, createController, createCardUi, renderFailureSummary, OUTCOME };
});
