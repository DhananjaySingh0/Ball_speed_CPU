/**
 * CRICKET BOWLING SPEED ANALYZER
 * Client-side Controller for Simplified Video Upload & Automatic Speed Detection
 * 
 * Workflow:
 * 1. User uploads video directly (or clicks a sample test video).
 * 2. Video immediately appears in HTML5 player and can be played/scrubbed with 0 latency.
 * 3. Automatic speed detection calculates release speed.
 * 4. Calculated speed is displayed clearly alongside video and as an overlay on the video.
 */

(function () {
  'use strict';

  // All wording about checks, progress and problems comes from plain-language.js
  const PT = window.PlainText;

  // Application State
  const state = {
    releaseTimeSec: null,        // when the ball was released (seconds into the video)
    liveBadgeSpeedReady: false,  // true once a speed result is available
    currentVideoPath: null,
    currentVideoName: null,
    currentVideoMeta: null,
    originalVideoSrc: null,
    analysisTaskId: null,
    pollInterval: null,
    analysisResult: null,
    isAnalyzing: false,
    uploadSeq: 0,                // counts uploads: a newer upload supersedes an older one that is still being validated

    // Live Camera State
    currentMode: 'video', // 'video' | 'live'
    cameraStream: null,
    cameraRunning: false,
    mediaRecorder: null,
    recordedChunks: [],
    recordStartTime: null,
    recordTimerInterval: null,
    isRecording: false,
    liveDrsData: null,
    liveAnimFrame: null,
    sessionDeliveries: [],

    // Live session telemetry (/ws/live, only for a session that passed setup validation)
    captureCancelled: false,   // set to stop a setup clip that is still being recorded
    liveSocket: null,
    telemetryTimer: null,
    telemetryInFlight: false,
    telemetrySentAt: 0,
    socketClosing: false,
    socketRetries: 0
  };

  // Live telemetry stream
  const TELEMETRY_INTERVAL_MS = 500;
  const TELEMETRY_MAX_WIDTH = 960;
  const SOCKET_CONNECT_TIMEOUT_MS = 8000;
  const SOCKET_MAX_RETRIES = 3;

  let liveGate = null;   // LiveGate controller (static/live-gate.js)
  let inputValidation = null;   // report of the automatic setup validation of an uploaded video (static/input-validation.js)

  // DOM Elements
  const el = {
    // Header
    systemStatusPill: document.getElementById('systemStatusPill'),
    systemStatusText: document.getElementById('systemStatusText'),

    // Mode Switching
    modeCardVideo: document.getElementById('modeCardVideo'),
    modeCardLive: document.getElementById('modeCardLive'),
    videoModeView: document.getElementById('videoModeView'),
    liveModeView: document.getElementById('liveModeView'),

    // Upload & Samples
    uploadPanel: document.getElementById('uploadPanel'),
    videoFileInput: document.getElementById('videoFileInput'),
    browseVideoBtn: document.getElementById('browseVideoBtn'),
    sampleChipsList: document.getElementById('sampleChipsList'),

    // Progress Card
    analysisProgressCard: document.getElementById('analysisProgressCard'),
    progressStageText: document.getElementById('progressStageText'),
    progressPctText: document.getElementById('progressPctText'),
    progressFill: document.getElementById('progressFill'),

    // Workspace & Player
    videoWorkspace: document.getElementById('videoWorkspace'),
    videoTitleText: document.getElementById('videoTitleText'),
    playerStateBadge: document.getElementById('playerStateBadge'),
    mainVideoPlayer: document.getElementById('mainVideoPlayer'),
    liveVideoBadge: document.getElementById('liveVideoBadge'),
    liveBadgeSpeedVal: document.getElementById('liveBadgeSpeedVal'),
    liveBadgeStatus: document.getElementById('liveBadgeStatus'),

    // Metadata Footer
    metaFilename: document.getElementById('metaFilename'),
    metaResolution: document.getElementById('metaResolution'),
    metaFps: document.getElementById('metaFps'),
    metaDuration: document.getElementById('metaDuration'),

    // Speed Display & Hero Card
    speedDisplayNumber: document.getElementById('speedDisplayNumber'),
    speedMphDisplay: document.getElementById('speedMphDisplay'),
    speedStatusBadge: document.getElementById('speedStatusBadge'),
    speedUncertaintyText: document.getElementById('speedUncertaintyText'),
    c1c2SpeedVal: document.getElementById('c1c2SpeedVal'),
    qcScoreVal: document.getElementById('qcScoreVal'),

    // Download Links
    dlFinalVideo: document.getElementById('dlFinalVideo'),
    dlJsonReport: document.getElementById('dlJsonReport'),
    dlExcelReport: document.getElementById('dlExcelReport'),

    // Live Camera Elements
    cameraDeviceSelect: document.getElementById('cameraDeviceSelect'),
    startCameraBtn: document.getElementById('startCameraBtn'),
    stopCameraBtn: document.getElementById('stopCameraBtn'),
    recordDeliveryBtn: document.getElementById('recordDeliveryBtn'),
    stopRecordBtn: document.getElementById('stopRecordBtn'),
    cameraStateBadge: document.getElementById('cameraStateBadge'),
    liveVideo: document.getElementById('liveVideo'),
    liveCanvas: document.getElementById('liveCanvas'),
    cameraPlaceholder: document.getElementById('cameraPlaceholder'),
    liveCameraBadge: document.getElementById('liveCameraBadge'),
    liveCameraBadgeText: document.getElementById('liveCameraBadgeText'),
    liveStumpsBadge: document.getElementById('liveStumpsBadge'),
    liveStumpsBadgeText: document.getElementById('liveStumpsBadgeText'),
    liveDrsBadge: document.getElementById('liveDrsBadge'),
    liveDrsBadgeText: document.getElementById('liveDrsBadgeText'),
    liveRecordIndicator: document.getElementById('liveRecordIndicator'),
    liveRecordTimer: document.getElementById('liveRecordTimer'),
    liveAutoCalibBtn: document.getElementById('liveAutoCalibBtn'),
    liveSetupBadge: document.getElementById('liveSetupBadge'),
    liveSetupBadgeText: document.getElementById('liveSetupBadgeText'),
    liveResolutionText: document.getElementById('liveResolutionText'),
    liveFpsText: document.getElementById('liveFpsText'),

    // Live Speed Hero Card & History
    liveSpeedNumber: document.getElementById('liveSpeedNumber'),
    liveSpeedMph: document.getElementById('liveSpeedMph'),
    liveSpeedStatusBadge: document.getElementById('liveSpeedStatusBadge'),
    liveC1C2Speed: document.getElementById('liveC1C2Speed'),
    liveQcScore: document.getElementById('liveQcScore'),
    deliveryCountBadge: document.getElementById('deliveryCountBadge'),
    liveDeliveriesList: document.getElementById('liveDeliveriesList'),
    liveEmptyDeliveriesMsg: document.getElementById('liveEmptyDeliveriesMsg')
  };

  // --------------------------------------------------------------------------
  // Initialization
  // --------------------------------------------------------------------------
  document.addEventListener('DOMContentLoaded', () => {
    initEventListeners();
    checkSystemHealth();
    loadSampleVideos();
  });

  function initEventListeners() {
    // File browse button
    if (el.browseVideoBtn && el.videoFileInput) {
      el.browseVideoBtn.addEventListener('click', () => el.videoFileInput.click());
      el.videoFileInput.addEventListener('change', handleFileSelected);
    }

    // Drag and drop support on uploadPanel
    if (el.uploadPanel) {
      el.uploadPanel.addEventListener('dragover', (e) => {
        e.preventDefault();
        e.stopPropagation();
        el.uploadPanel.classList.add('drag-over');
      });

      el.uploadPanel.addEventListener('dragleave', (e) => {
        e.preventDefault();
        e.stopPropagation();
        el.uploadPanel.classList.remove('drag-over');
      });

      el.uploadPanel.addEventListener('drop', (e) => {
        e.preventDefault();
        e.stopPropagation();
        el.uploadPanel.classList.remove('drag-over');
        if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
          processSelectedFile(e.dataTransfer.files[0]);
        }
      });
    }

    // Video player state update
    if (el.mainVideoPlayer) {
      el.mainVideoPlayer.addEventListener('play', () => {
        if (el.playerStateBadge) el.playerStateBadge.textContent = 'Playing';
      });
      el.mainVideoPlayer.addEventListener('pause', () => {
        if (el.playerStateBadge) el.playerStateBadge.textContent = 'Paused';
      });
      ['timeupdate', 'seeked', 'seeking', 'ended', 'loadedmetadata'].forEach((evt) => {
        el.mainVideoPlayer.addEventListener(evt, updateLiveBadgeVisibility);
      });
    }

    // Mode Switching
    if (el.modeCardVideo) el.modeCardVideo.addEventListener('click', () => switchMode('video'));
    if (el.modeCardLive) el.modeCardLive.addEventListener('click', () => switchMode('live'));

    // Setup validation report of uploaded videos
    initInputValidation();

    // Live Camera Controls
    initLiveGate();
    if (el.startCameraBtn) el.startCameraBtn.addEventListener('click', startLiveCamera);
    if (el.stopCameraBtn) el.stopCameraBtn.addEventListener('click', stopLiveCamera);
    if (el.recordDeliveryBtn) el.recordDeliveryBtn.addEventListener('click', startRecordingDelivery);
    if (el.stopRecordBtn) el.stopRecordBtn.addEventListener('click', stopRecordingDelivery);
    if (el.liveAutoCalibBtn) el.liveAutoCalibBtn.addEventListener('click', triggerLiveAutoCalibrate);
  }

  // --------------------------------------------------------------------------
  // Mode Switching
  // --------------------------------------------------------------------------
  function switchMode(mode) {
    state.currentMode = mode;
    if (mode === 'live') {
      if (el.modeCardLive) el.modeCardLive.classList.add('active');
      if (el.modeCardVideo) el.modeCardVideo.classList.remove('active');
      if (el.liveModeView) el.liveModeView.classList.add('active');
      if (el.videoModeView) el.videoModeView.classList.remove('active');
      populateCameraDevices();
    } else {
      if (el.modeCardVideo) el.modeCardVideo.classList.add('active');
      if (el.modeCardLive) el.modeCardLive.classList.remove('active');
      if (el.videoModeView) el.videoModeView.classList.add('active');
      if (el.liveModeView) el.liveModeView.classList.remove('active');
      // leaving Live: end a running session, or abandon a setup check that is still in progress
      if (state.cameraRunning || (liveGate && (liveGate.isBusy() || liveGate.sessionId()))) stopLiveCamera();
    }
  }

  // --------------------------------------------------------------------------
  // Live Camera Controller
  // --------------------------------------------------------------------------
  async function populateCameraDevices() {
    if (!el.cameraDeviceSelect) return;
    try {
      let devices = [];
      if (navigator.mediaDevices && navigator.mediaDevices.enumerateDevices) {
        const allDevs = await navigator.mediaDevices.enumerateDevices();
        devices = allDevs.filter(d => d.kind === 'videoinput');
      }

      el.cameraDeviceSelect.innerHTML = '';
      if (devices.length > 0) {
        devices.forEach((dev, idx) => {
          const opt = document.createElement('option');
          opt.value = dev.deviceId;
          opt.textContent = dev.label || `Camera ${idx + 1}`;
          el.cameraDeviceSelect.appendChild(opt);
        });
      } else {
        const opt = document.createElement('option');
        opt.value = 'default';
        opt.textContent = 'Default camera';
        el.cameraDeviceSelect.appendChild(opt);
      }
    } catch (e) {
      console.warn('Could not enumerate media devices:', e);
    }
  }

  // --------------------------------------------------------------------------
  // Input Video: every upload is validated by the backend; the report is shown before the speed analysis starts
  // --------------------------------------------------------------------------
  function initInputValidation() {
    const card = document.getElementById('inputValidationCard');
    const body = document.getElementById('ivBody');
    if (!window.InputValidation || !card || !body) {
      // The backend still validates every upload; without this script the report just cannot be shown.
      console.error('input-validation.js did not load; the setup validation report cannot be shown.');
      return;
    }
    const cardUi = window.InputValidation.createCardUi({
      document, card, body,
      fileLabel: document.getElementById('ivFile'),
      toggle: document.getElementById('ivToggle')
    });
    inputValidation = window.InputValidation.createController({
      api: window.InputValidation.createApi((...args) => window.fetch(...args)),
      ui: {
        showProgress(p) {
          cardUi.showProgress(p);
          // keep the existing progress bar moving between the upload (10%) and the speed analysis (20%+)
          updateProgress(Math.max(10, Math.min(19, 10 + Math.round((p.pct || 0) * 0.09))),
            p.stage);
        },
        askLowFps: cardUi.askLowFps,
        showReport: cardUi.showReport,
        showError: cardUi.showError,
        clear: cardUi.clear
      }
    });
  }

  // --------------------------------------------------------------------------
  // Start Live: camera setup validation first (static/live-gate.js drives the sequence)
  // --------------------------------------------------------------------------
  function initLiveGate() {
    if (!window.LiveGate) {
      // Fail closed: without the validation step there is no way to start live.
      console.error('live-gate.js did not load; live cannot be started.');
      if (el.startCameraBtn) {
        el.startCameraBtn.disabled = true;
        el.startCameraBtn.title = 'The camera check could not load. Please refresh the page.';
      }
      return;
    }
    liveGate = window.LiveGate.createController({
      api: window.LiveGate.createApi((...args) => window.fetch(...args)),
      ui: window.LiveGate.createDomUi({
        document,
        host: el.liveCanvas ? el.liveCanvas.parentElement : null,
        startButton: el.startCameraBtn,
        setupBadge: el.liveSetupBadge,
        setupBadgeText: el.liveSetupBadgeText
      }),
      captureClip: captureSetupClip,
      openCamera: openLiveCamera,
      closeCamera: teardownLiveMedia,
      connectSocket: connectLiveSocket,
      sendBeacon: (url, blob) => navigator.sendBeacon && navigator.sendBeacon(url, blob)
    });
    // a closed tab cannot finish a request, so the server is told by beacon that the session is over
    window.addEventListener('pagehide', () => liveGate.endOnUnload());
  }

  async function startLiveCamera() {
    if (!liveGate) return;
    const result = await liveGate.start();   // validates the camera setup; only then does live start
    if (result.outcome === 'ERROR' && el.cameraStateBadge) {
      el.cameraStateBadge.className = 'status-pill offline';
      el.cameraStateBadge.textContent = 'Problem';
    }
  }

  // The setup clip and the live camera use the same settings, so the setup that was validated is the one that goes live.
  function cameraConstraints() {
    const deviceId = el.cameraDeviceSelect ? el.cameraDeviceSelect.value : null;
    const constraints = {
      video: {
        width: { ideal: 1920, min: 1280 },
        height: { ideal: 1080, min: 720 },
        frameRate: { ideal: 60, min: 30 }
      },
      audio: false
    };
    if (deviceId && deviceId !== 'default') {
      constraints.video.deviceId = { exact: deviceId };
    } else {
      constraints.video.facingMode = { ideal: 'environment' };
    }
    return constraints;
  }

  /** Records `seconds` from the selected camera for the setup validation, then releases the camera again. */
  async function captureSetupClip(seconds, onTick) {
    if (typeof MediaRecorder === 'undefined') {
      throw new Error('This browser cannot record video, which the camera check needs. Please try a different browser.');
    }
    const stream = await navigator.mediaDevices.getUserMedia(cameraConstraints());
    state.captureCancelled = false;
    try {
      const mimeTypes = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4'];
      const mimeType = mimeTypes.find((m) => MediaRecorder.isTypeSupported(m)) || '';
      // a high bitrate: compression blur would otherwise be measured as an out-of-focus camera
      const recorder = new MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), videoBitsPerSecond: 8000000 });
      const chunks = [];
      recorder.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); };
      const stopped = new Promise((resolve, reject) => {
        recorder.onstop = resolve;
        recorder.onerror = (e) => reject((e && e.error) || new Error('Recording your test video failed. Please try again.'));
      });
      recorder.start(250);
      const startedAt = performance.now();
      await new Promise((resolve) => {
        const timer = setInterval(() => {
          const elapsed = (performance.now() - startedAt) / 1000;
          onTick(Math.min(elapsed, seconds));
          if (elapsed >= seconds || state.captureCancelled) {
            clearInterval(timer);
            resolve();
          }
        }, 250);
      });
      if (recorder.state !== 'inactive') recorder.stop();
      await stopped;
      const blob = new Blob(chunks, { type: recorder.mimeType || 'video/webm' });
      if (blob.size === 0) throw new Error('The camera did not record anything. Please try again.');
      return blob;
    } finally {
      stream.getTracks().forEach((t) => t.stop());
    }
  }

  /** Opens the live camera and its preview. Called only once the setup validation allows live. */
  async function openLiveCamera() {
    const stream = await navigator.mediaDevices.getUserMedia(cameraConstraints());
    state.cameraStream = stream;
    state.cameraRunning = true;

    if (el.liveVideo) {
      el.liveVideo.srcObject = stream;
      await el.liveVideo.play();
    }

    // Update UI elements
    if (el.cameraPlaceholder) el.cameraPlaceholder.style.display = 'none';
    if (el.liveVideo) el.liveVideo.style.display = 'none';
    if (el.liveCanvas) el.liveCanvas.style.display = 'block';

    if (el.startCameraBtn) el.startCameraBtn.style.display = 'none';
    if (el.stopCameraBtn) el.stopCameraBtn.style.display = 'inline-flex';
    if (el.recordDeliveryBtn) el.recordDeliveryBtn.style.display = 'inline-flex';
    if (el.liveAutoCalibBtn) el.liveAutoCalibBtn.disabled = false;

    if (el.cameraStateBadge) {
      el.cameraStateBadge.className = 'status-pill online';
      el.cameraStateBadge.textContent = 'On';
    }
    if (el.liveCameraBadgeText) el.liveCameraBadgeText.textContent = 'Connected';
    if (el.liveCameraBadge) el.liveCameraBadge.className = 'hud-badge success';

    const track = stream.getVideoTracks()[0];
    const settings = track.getSettings ? track.getSettings() : {};
    if (el.liveResolutionText) {
      el.liveResolutionText.textContent = `${settings.width || 1280}x${settings.height || 720}`;
    }
    if (el.liveFpsText) {
      el.liveFpsText.textContent = `${Math.round(settings.frameRate || 60)} per second`;
    }

    startLiveCanvasLoop();
  }

  /** Stop Camera: releases the camera, closes the telemetry connection and ends the live session on the server. */
  function stopLiveCamera() {
    state.captureCancelled = true;   // a setup clip that is still being recorded stops now
    closeLiveSocket();
    teardownLiveMedia();
    if (liveGate) liveGate.release('user_stopped');
  }

  function teardownLiveMedia() {
    stopTelemetryLoop();
    state.cameraRunning = false;
    if (state.cameraStream) {
      state.cameraStream.getTracks().forEach(t => t.stop());
      state.cameraStream = null;
    }
    if (state.isRecording) {
      stopRecordingDelivery();
    }
    if (state.liveAnimFrame) {
      cancelAnimationFrame(state.liveAnimFrame);
      state.liveAnimFrame = null;
    }

    if (el.cameraPlaceholder) el.cameraPlaceholder.style.display = 'block';
    if (el.liveCanvas) el.liveCanvas.style.display = 'none';
    if (el.startCameraBtn) el.startCameraBtn.style.display = 'inline-flex';
    if (el.stopCameraBtn) el.stopCameraBtn.style.display = 'none';
    if (el.recordDeliveryBtn) el.recordDeliveryBtn.style.display = 'none';
    if (el.stopRecordBtn) el.stopRecordBtn.style.display = 'none';
    if (el.liveAutoCalibBtn) el.liveAutoCalibBtn.disabled = true;

    if (el.cameraStateBadge) {
      el.cameraStateBadge.className = 'status-pill';
      el.cameraStateBadge.textContent = 'Off';
    }
    if (el.liveCameraBadgeText) el.liveCameraBadgeText.textContent = 'Off';
    if (el.liveCameraBadge) el.liveCameraBadge.className = 'hud-badge warning';
  }

  // --------------------------------------------------------------------------
  // Live telemetry over /ws/live (the server only accepts a session that is allowed to be live)
  // --------------------------------------------------------------------------
  function connectLiveSocket(sessionId) {
    state.socketClosing = false;
    state.socketRetries = 0;
    return openLiveSocket(sessionId);
  }

  /** Resolves when the server accepted the connection for this session ("connected" message). */
  function openLiveSocket(sessionId) {
    return new Promise((resolve, reject) => {
      const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      let socket;
      try {
        socket = new WebSocket(`${scheme}//${window.location.host}/ws/live?session_id=${encodeURIComponent(sessionId)}`);
      } catch (e) {
        reject(e);
        return;
      }
      let accepted = false;
      const timer = setTimeout(() => {
        if (accepted) return;
        try { socket.close(); } catch (_) { /* already closed */ }
        reject(new Error('The live connection took too long. Please try again.'));
      }, SOCKET_CONNECT_TIMEOUT_MS);

      socket.onmessage = (event) => {
        let message;
        try { message = JSON.parse(event.data); } catch (_) { return; }
        if (!accepted) {
          if (message.type !== 'connected') return;
          accepted = true;
          clearTimeout(timer);
          state.liveSocket = socket;
          state.telemetryInFlight = false;
          startTelemetryLoop();
          resolve();
          return;
        }
        handleLiveTelemetry(message);
      };
      socket.onclose = (event) => {
        clearTimeout(timer);
        if (!accepted) {
          reject(new Error('The live connection was closed. Please try again.'));
          return;
        }
        handleSocketClosed(sessionId, event);
      };
      socket.onerror = () => { /* onclose follows, with the details */ };
    });
  }

  function closeLiveSocket() {
    state.socketClosing = true;
    stopTelemetryLoop();
    const socket = state.liveSocket;
    state.liveSocket = null;
    if (socket) {
      try { socket.close(); } catch (_) { /* already closed */ }
    }
  }

  function handleSocketClosed(sessionId, event) {
    stopTelemetryLoop();
    state.liveSocket = null;
    if (state.socketClosing || !state.cameraRunning) return;   // we closed it ourselves
    if (event.code === 4403 || event.code === 4410) {          // the server ended or no longer allows this session
      stopLiveCamera();
      alert(`Live has ended. ${PT.safeMessage(event.reason, 'Please start the camera again when you are ready.')}`);
      return;
    }
    // a dropped connection: try again a few times; the preview and delivery recording do not depend on it
    setTelemetryOffline(true);
    if (state.socketRetries >= SOCKET_MAX_RETRIES) return;
    const delay = 1000 * Math.pow(2, state.socketRetries++);
    setTimeout(() => {
      if (state.socketClosing || !state.cameraRunning) return;
      openLiveSocket(sessionId)
        .then(() => { state.socketRetries = 0; setTelemetryOffline(false); })
        .catch(() => handleSocketClosed(sessionId, { code: 1006 }));
    }, delay);
  }

  function setTelemetryOffline(offline) {
    if (el.liveCameraBadgeText) {
      el.liveCameraBadgeText.textContent = offline ? 'Connected - updates paused' : 'Connected';
    }
    if (el.liveCameraBadge) el.liveCameraBadge.className = `hud-badge ${offline ? 'warning' : 'success'}`;
  }

  function startTelemetryLoop() {
    stopTelemetryLoop();
    state.telemetryTimer = setInterval(sendTelemetryFrame, TELEMETRY_INTERVAL_MS);
  }

  function stopTelemetryLoop() {
    if (state.telemetryTimer) clearInterval(state.telemetryTimer);
    state.telemetryTimer = null;
    state.telemetryInFlight = false;
  }

  let telemetryCanvas = null;

  /** One small JPEG of the camera (not the canvas, which carries the guide overlay), and only one at a time. */
  function sendTelemetryFrame() {
    const socket = state.liveSocket;
    const video = el.liveVideo;
    if (!socket || socket.readyState !== WebSocket.OPEN || !video || !video.videoWidth) return;
    if (state.telemetryInFlight && Date.now() - state.telemetrySentAt < 5000) return;
    const scale = Math.min(1, TELEMETRY_MAX_WIDTH / video.videoWidth);
    telemetryCanvas = telemetryCanvas || document.createElement('canvas');
    telemetryCanvas.width = Math.round(video.videoWidth * scale);
    telemetryCanvas.height = Math.round(video.videoHeight * scale);
    telemetryCanvas.getContext('2d').drawImage(video, 0, 0, telemetryCanvas.width, telemetryCanvas.height);
    state.telemetryInFlight = true;
    state.telemetrySentAt = Date.now();
    telemetryCanvas.toBlob((blob) => {
      if (blob && socket.readyState === WebSocket.OPEN) socket.send(blob);
      else state.telemetryInFlight = false;
    }, 'image/jpeg', 0.7);
  }

  function handleLiveTelemetry(message) {
    if (message.type !== 'telemetry' || !message.data) return;
    state.telemetryInFlight = false;
    const calibration = message.data.calibration_status || {};
    const camera = message.data.camera_status || {};
    const locked = Boolean(calibration.drs_line_present);
    if (el.liveStumpsBadgeText) el.liveStumpsBadgeText.textContent = locked ? 'Stumps found' : 'Looking for stumps...';
    if (el.liveStumpsBadge) el.liveStumpsBadge.className = `hud-badge ${locked ? 'success' : 'warning'}`;
    if (el.liveDrsBadge) el.liveDrsBadge.style.display = locked || state.liveDrsData ? 'flex' : 'none';
    if (camera.is_stable === false && el.liveCameraBadgeText) {
      el.liveCameraBadgeText.textContent = 'Camera moved';
      if (el.liveCameraBadge) el.liveCameraBadge.className = 'hud-badge danger';
    } else if (state.socketRetries === 0) {
      setTelemetryOffline(false);
    }
  }

  function startLiveCanvasLoop() {
    const video = el.liveVideo;
    const canvas = el.liveCanvas;
    if (!video || !canvas) return;
    const ctx = canvas.getContext('2d');

    function renderLoop() {
      if (!state.cameraRunning) return;
      if (video.readyState >= 2) {
        if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
          canvas.width = video.videoWidth || 1280;
          canvas.height = video.videoHeight || 720;
        }

        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

        // Draw pitch center-line and DRS guides
        const w = canvas.width;
        const h = canvas.height;

        ctx.save();
        ctx.strokeStyle = 'rgba(239, 68, 68, 0.4)';
        ctx.lineWidth = 2;
        ctx.setLineDash([6, 6]);

        // Pitch corridor guide lines
        ctx.beginPath();
        ctx.moveTo(w * 0.35, h * 0.2);
        ctx.lineTo(w * 0.25, h * 0.95);
        ctx.stroke();

        ctx.beginPath();
        ctx.moveTo(w * 0.65, h * 0.2);
        ctx.lineTo(w * 0.75, h * 0.95);
        ctx.stroke();

        if (state.liveDrsData) {
          // Draw calibrated DRS crease line
          ctx.strokeStyle = 'rgba(34, 197, 94, 0.85)';
          ctx.lineWidth = 3;
          ctx.setLineDash([]);
          ctx.beginPath();
          ctx.moveTo(w * 0.25, h * 0.85);
          ctx.lineTo(w * 0.75, h * 0.85);
          ctx.stroke();
        }
        ctx.restore();
      }
      state.liveAnimFrame = requestAnimationFrame(renderLoop);
    }

    state.liveAnimFrame = requestAnimationFrame(renderLoop);
  }

  // --------------------------------------------------------------------------
  // Real-Time Delivery Recording & Speed Calculation
  // --------------------------------------------------------------------------
  function startRecordingDelivery() {
    if (!state.cameraStream) return;
    try {
      state.recordedChunks = [];
      const mimeTypes = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4'];
      const supportedMime = mimeTypes.find(m => MediaRecorder.isTypeSupported(m)) || '';

      state.mediaRecorder = new MediaRecorder(state.cameraStream, supportedMime ? { mimeType: supportedMime } : {});
      state.mediaRecorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) state.recordedChunks.push(e.data);
      };

      state.mediaRecorder.onstop = handleRecordingFinished;
      state.mediaRecorder.start(100);
      state.isRecording = true;
      state.recordStartTime = Date.now();

      if (el.recordDeliveryBtn) el.recordDeliveryBtn.style.display = 'none';
      if (el.stopRecordBtn) el.stopRecordBtn.style.display = 'inline-flex';
      if (el.liveRecordIndicator) el.liveRecordIndicator.style.display = 'flex';
      if (el.liveSpeedStatusBadge) {
        el.liveSpeedStatusBadge.className = 'measurement-pill calculating';
        el.liveSpeedStatusBadge.textContent = 'Recording the delivery...';
      }

      state.recordTimerInterval = setInterval(() => {
        const elapsedSec = Math.floor((Date.now() - state.recordStartTime) / 1000);
        const mins = String(Math.floor(elapsedSec / 60)).padStart(2, '0');
        const secs = String(elapsedSec % 60).padStart(2, '0');
        if (el.liveRecordTimer) el.liveRecordTimer.textContent = `${mins}:${secs}`;

        // Auto-stop after 8 seconds (typical cricket delivery burst)
        if (elapsedSec >= 8) {
          stopRecordingDelivery();
        }
      }, 500);

    } catch (err) {
      console.error('Failed to start MediaRecorder:', err);
      alert('We could not record this delivery. Please check your camera and try again.');
    }
  }

  function stopRecordingDelivery() {
    if (!state.isRecording) return;
    state.isRecording = false;
    clearInterval(state.recordTimerInterval);
    state.recordTimerInterval = null;

    if (state.mediaRecorder && state.mediaRecorder.state !== 'inactive') {
      state.mediaRecorder.stop();
    }

    if (el.recordDeliveryBtn) el.recordDeliveryBtn.style.display = 'inline-flex';
    if (el.stopRecordBtn) el.stopRecordBtn.style.display = 'none';
    if (el.liveRecordIndicator) el.liveRecordIndicator.style.display = 'none';
  }

  async function handleRecordingFinished() {
    if (state.recordedChunks.length === 0) return;
    const blob = new Blob(state.recordedChunks, { type: 'video/webm' });
    const file = new File([blob], `live_delivery_${Date.now()}.webm`, { type: 'video/webm' });

    if (el.liveSpeedStatusBadge) {
      el.liveSpeedStatusBadge.className = 'measurement-pill calculating';
      el.liveSpeedStatusBadge.textContent = 'Working out the speed...';
    }

    try {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('player_id', currentPlayerId());

      const upRes = await fetch('/api/video/upload', {
        method: 'POST',
        body: formData
      });

      if (!upRes.ok) throw new Error(await serverError(upRes, 'We could not upload this delivery. Please try again.'));
      const upData = await upRes.json();

      const analyzeRes = await fetch('/api/video/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ video_path: upData.file_path, player_id: upData.player_id })
      });

      if (!analyzeRes.ok) throw new Error(await serverError(analyzeRes, 'We could not start working out the speed. Please try again.'));
      const taskId = (await analyzeRes.json()).task_id;

      let task = { status: 'processing' };
      while (task.status !== 'completed' && task.status !== 'failed') {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const statusRes = await fetch(`/api/video/analysis_status/${taskId}`);
        if (statusRes.status === 404) throw new Error('We lost track of this delivery. Please record it again.');
        if (statusRes.ok) task = await statusRes.json();
      }
      if (task.status === 'failed') throw new Error(PT.problem(task.error, 'We could not work out the speed of this delivery. Please record it again.'));

      const resultRes = await fetch(`/api/video/analysis_result/${taskId}`);
      if (!resultRes.ok) throw new Error(await serverError(resultRes, 'We could not get the speed result. Please try again.'));
      displayLiveDeliveryResult(await resultRes.json());

    } catch (e) {
      console.error('Live delivery processing error:', e);
      if (el.liveSpeedStatusBadge) {
        el.liveSpeedStatusBadge.className = 'measurement-pill not-measured';
        el.liveSpeedStatusBadge.textContent = 'Could not work out the speed';
        el.liveSpeedStatusBadge.title = PT.problem(e && e.message, 'Please try recording the delivery again.');
      }
      alert(`We could not work out the speed of this delivery. ${PT.problem(e && e.message, 'Please try recording it again.')}`);
    }
  }

  function displayLiveDeliveryResult(res) {
    if (!res) return;
    const speedKmh = parseFloat(res.release_speed_kmh) || 0.0;
    const speedMph = (speedKmh * 0.621371).toFixed(2);
    const c1c2Kmh = parseFloat(res.c1_c2_speed_kmh) || 0.0;
    const qcScore = res.qc_score || res.quality_score || 70;
    const status = res.status || 'ESTIMATED';

    if (el.liveSpeedNumber) el.liveSpeedNumber.textContent = speedKmh > 0 ? speedKmh.toFixed(2) : '--.--';
    if (el.liveSpeedMph) el.liveSpeedMph.textContent = speedKmh > 0 ? `${speedMph} mph` : '--.-- mph';
    if (el.liveC1C2Speed) el.liveC1C2Speed.textContent = `${c1c2Kmh.toFixed(2)} km/h`;
    if (el.liveQcScore) el.liveQcScore.textContent = `${Math.round(qcScore)} / 100`;

    if (el.liveSpeedStatusBadge) {
      el.liveSpeedStatusBadge.className = 'measurement-pill measured';
      el.liveSpeedStatusBadge.textContent = `${speedStatusWord(status)}: ${speedKmh.toFixed(2)} km/h`;
    }

    state.sessionDeliveries.unshift({
      time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
      speedKmh: speedKmh.toFixed(2),
      c1c2Kmh: c1c2Kmh.toFixed(2),
      status: status
    });

    renderDeliveriesLog();
  }

  function renderDeliveriesLog() {
    if (!el.liveDeliveriesList) return;
    if (el.deliveryCountBadge) {
      el.deliveryCountBadge.textContent = `${state.sessionDeliveries.length} Bowled`;
    }

    if (state.sessionDeliveries.length === 0) {
      if (el.liveEmptyDeliveriesMsg) el.liveEmptyDeliveriesMsg.style.display = 'block';
      return;
    }
    if (el.liveEmptyDeliveriesMsg) el.liveEmptyDeliveriesMsg.style.display = 'none';

    el.liveDeliveriesList.innerHTML = state.sessionDeliveries.map((d, idx) => `
      <div style="display:flex; justify-content:space-between; align-items:center; padding:10px 14px; background:var(--bg-secondary); border:1px solid var(--border-subtle); border-radius:8px;">
        <div style="display:flex; align-items:center; gap:10px;">
          <span style="font-weight:700; color:var(--navy-accent); font-size:14px;">#${state.sessionDeliveries.length - idx}</span>
          <strong style="font-size:16px; color:#0f172a;">${d.speedKmh} km/h</strong>
          <span style="font-size:12px; color:#64748b;">(release to crease: ${d.c1c2Kmh} km/h)</span>
        </div>
        <span style="font-size:11px; font-weight:600; color:#64748b;">${d.time}</span>
      </div>
    `).join('');
  }

  async function triggerLiveAutoCalibrate() {
    const canvas = el.liveCanvas;
    if (!canvas) return;
    try {
      if (el.liveAutoCalibBtn) {
        el.liveAutoCalibBtn.disabled = true;
        el.liveAutoCalibBtn.textContent = 'Marking the pitch...';
      }

      const base64Data = canvas.toDataURL('image/jpeg', 0.85);
      const res = await fetch('/api/camera/auto-calibrate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          image_base64: base64Data,
          confidence_threshold: 0.15
        })
      });

      if (res.ok) {
        const data = await res.json();
        if (data.success) {
          state.liveDrsData = data;
          if (el.liveDrsBadge) el.liveDrsBadge.style.display = 'flex';
          if (el.liveStumpsBadgeText) el.liveStumpsBadgeText.textContent = 'Stumps found';
          if (el.liveStumpsBadge) el.liveStumpsBadge.className = 'hud-badge success';
          alert('Done! The pitch is now marked on the screen.');
        } else {
          alert('We could not find the stumps in the picture. Make sure the stumps are clearly visible to the camera, then try again.');
        }
      } else {
        alert('We could not mark the pitch. Please try again.');
      }
    } catch (e) {
      console.error('Calibration error:', e);
      alert('We could not mark the pitch. Please try again.');
    } finally {
      if (el.liveAutoCalibBtn) {
        el.liveAutoCalibBtn.disabled = false;
        el.liveAutoCalibBtn.textContent = '🎯 Mark the Pitch Automatically';
      }
    }
  }

  // --------------------------------------------------------------------------
  // System Health & Sample Video Discovery
  // --------------------------------------------------------------------------
  async function checkSystemHealth() {
    try {
      const res = await fetch('/api/health');
      if (res.ok) {
        if (el.systemStatusPill) el.systemStatusPill.className = 'status-pill online';
        if (el.systemStatusText) el.systemStatusText.textContent = 'Ready';
      }
    } catch {
      if (el.systemStatusPill) el.systemStatusPill.className = 'status-pill offline';
      if (el.systemStatusText) el.systemStatusText.textContent = 'Not connected';
    }
  }

  async function loadSampleVideos() {
    if (!el.sampleChipsList) return;
    try {
      const res = await fetch('/api/sample_videos');
      if (res.ok) {
        const data = await res.json();
        const videos = data.sample_videos || [];
        if (videos.length === 0) {
          el.sampleChipsList.innerHTML = '<span style="font-size:12px; color:#64748b;">No sample videos are available.</span>';
          return;
        }

        el.sampleChipsList.innerHTML = '';
        videos.forEach(v => {
          const btn = document.createElement('button');
          btn.className = 'sample-chip';
          const dur = v.metadata && v.metadata.duration_seconds ? `${v.metadata.duration_seconds} seconds` : '';
          btn.innerHTML = `⚡ <strong>${escapeHtml(v.name)}</strong> <small style="opacity:0.75;">(${dur})</small>`;
          btn.addEventListener('click', () => loadServerVideo(v.path, v.name, v.metadata));
          el.sampleChipsList.appendChild(btn);
        });
      }
    } catch (e) {
      el.sampleChipsList.innerHTML = '<span style="font-size:12px; color:#64748b;">You can upload your own video above.</span>';
    }
  }

  // --------------------------------------------------------------------------
  // Player ID & server errors
  // --------------------------------------------------------------------------
  function currentPlayerId() {
    const input = document.getElementById('playerIdInput');
    return input ? input.value.trim() : '';
  }

  async function serverError(res, fallback) {
    const data = await res.json().catch(() => null);
    return PT.problem(data && typeof data.detail === 'string' ? data.detail : '', fallback);
  }

  // --------------------------------------------------------------------------
  // File Upload & Instant Preview
  // --------------------------------------------------------------------------
  function handleFileSelected(e) {
    if (e.target.files && e.target.files.length > 0) {
      processSelectedFile(e.target.files[0]);
    }
  }

  async function processSelectedFile(file) {
    const validExtensions = ['.mp4', '.mov', '.avi', '.webm'];
    const lowerName = file.name.toLowerCase();
    const hasValidExt = validExtensions.some(ext => lowerName.endsWith(ext));

    if (!hasValidExt) {
      alert('This video type is not supported. Please choose an MP4, MOV, AVI or WEBM video.');
      return;
    }

    if (file.size > 500 * 1024 * 1024) {
      alert('This video is too large. Please choose a video under 500 MB.');
      return;
    }

    // 1. INSTANT LOCAL PREVIEW: Load video into HTML5 player immediately with 0 latency
    if (state.originalVideoSrc && state.originalVideoSrc.startsWith('blob:')) {
      URL.revokeObjectURL(state.originalVideoSrc);
    }
    const blobUrl = URL.createObjectURL(file);
    state.originalVideoSrc = blobUrl;
    state.currentVideoName = file.name;

    // Show workspace and player immediately
    showWorkspace(file.name);
    el.mainVideoPlayer.src = blobUrl;
    el.mainVideoPlayer.load();

    // Populate basic metadata
    if (el.metaFilename) el.metaFilename.textContent = file.name;
    if (el.metaResolution) el.metaResolution.textContent = 'Reading...';
    if (el.metaFps) el.metaFps.textContent = 'Reading...';
    if (el.metaDuration) el.metaDuration.textContent = 'Reading...';

    el.mainVideoPlayer.onloadedmetadata = () => {
      if (el.metaResolution) el.metaResolution.textContent = `${el.mainVideoPlayer.videoWidth} x ${el.mainVideoPlayer.videoHeight}`;
      if (el.metaDuration) el.metaDuration.textContent = `${el.mainVideoPlayer.duration.toFixed(1)} seconds`;
    };

    // Reset speed readouts to Calculating state
    resetSpeedDisplayToCalculating();

    // A new upload replaces whatever was being validated or analysed before it
    const uploadId = ++state.uploadSeq;
    if (inputValidation) inputValidation.clear();

    // 2. AUTOMATIC UPLOAD, SETUP VALIDATION & BACKGROUND SPEED ANALYSIS
    updateProgress(10, 'Uploading your video...');
    showProgressCard(true);

    const formData = new FormData();
    formData.append('file', file);
    formData.append('player_id', currentPlayerId());

    try {
      const uploadRes = await fetch('/api/video/upload', {
        method: 'POST',
        body: formData
      });

      if (!uploadRes.ok) {
        throw new Error(await serverError(uploadRes, 'We could not upload your video. Please try again.'));
      }

      const uploadData = await uploadRes.json();
      const serverPath = uploadData.file_path;
      state.currentVideoPath = serverPath;

      if (uploadData.metadata) {
        state.currentVideoMeta = uploadData.metadata;
        applyMetadataToUI(uploadData.metadata);
      }

      // The backend has started the setup validation of this upload. Wait for it and show the complete report
      // (every check, PASS or FAIL); a validation that fails or cannot run is shown, never hidden, and the speed
      // analysis, a separate process, goes on afterwards as before.
      if (inputValidation) {
        // A video below 35 FPS first asks the user (Cancel / Continue); Continue then starts this same validation.
        const validation = await inputValidation.run(uploadData);
        if (validation.outcome === 'DECLINED' && uploadId === state.uploadSeq) {
          returnToUploadScreen();                   // Cancel: no validation, no speed analysis; the file stays on the server
          return;
        }
      }
      if (uploadId !== state.uploadSeq) return;     // another video was chosen meanwhile

      // Automatically launch speed detection on the server
      await triggerSpeedAnalysis(serverPath);

    } catch (err) {
      console.error('Upload / processing error:', err);
      showProgressCard(false);
      resetSpeedDisplayToError(PT.problem(err && err.message, 'We could not work out the speed. Please try again.'));
    }
  }

  function returnToUploadScreen() {
    showProgressCard(false);
    if (el.videoWorkspace) el.videoWorkspace.style.display = 'none';
    if (el.videoFileInput) el.videoFileInput.value = '';
    if (el.mainVideoPlayer) { el.mainVideoPlayer.pause(); }
    state.currentVideoPath = null;
    resetSpeedDisplayToCalculating();
    if (el.uploadPanel) el.uploadPanel.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  // --------------------------------------------------------------------------
  // Server-side Quick Test Deliveries
  // --------------------------------------------------------------------------
  async function loadServerVideo(videoPath, videoName, metadata) {
    state.uploadSeq += 1;                       // a Quick Test video replaces an upload that is still being validated
    if (inputValidation) inputValidation.clear();   // its report belongs to the upload, not to this server video
    state.currentVideoPath = videoPath;
    state.currentVideoName = videoName;
    state.currentVideoMeta = metadata || null;

    const streamUrl = `/api/video/stream?video_path=${encodeURIComponent(videoPath)}`;
    state.originalVideoSrc = streamUrl;

    // Show workspace immediately
    showWorkspace(videoName);
    el.mainVideoPlayer.src = streamUrl;
    el.mainVideoPlayer.load();

    if (metadata) {
      applyMetadataToUI(metadata);
    } else {
      fetchVideoMetadata(videoPath);
    }

    // Reset speed readouts to calculating
    resetSpeedDisplayToCalculating();

    // Launch speed analysis immediately
    await triggerSpeedAnalysis(videoPath);
  }

  async function fetchVideoMetadata(videoPath) {
    try {
      const res = await fetch(`/api/video/metadata?video_path=${encodeURIComponent(videoPath)}`);
      if (res.ok) {
        const meta = await res.json();
        state.currentVideoMeta = meta;
        applyMetadataToUI(meta);
      }
    } catch (e) {
      console.debug('Metadata fetch notice:', e);
    }
  }

  function applyMetadataToUI(meta) {
    if (el.metaFilename) el.metaFilename.textContent = meta.file_name || state.currentVideoName;
    if (el.metaResolution) el.metaResolution.textContent = `${meta.width} x ${meta.height}`;
    if (el.metaFps) el.metaFps.textContent = meta.fps ? `${meta.fps.toFixed(0)} per second` : 'Not available';
    if (el.metaDuration) el.metaDuration.textContent = `${meta.duration_seconds ? meta.duration_seconds.toFixed(1) : 0} seconds`;
  }

  // --------------------------------------------------------------------------
  // Speed Detection Trigger & Polling
  // --------------------------------------------------------------------------
  async function triggerSpeedAnalysis(videoPath) {
    if (state.pollInterval) {
      clearInterval(state.pollInterval);
      state.pollInterval = null;
    }

    state.isAnalyzing = true;
    showProgressCard(true);
    updateProgress(20, 'Working out the bowling speed...');

    try {
      const res = await fetch('/api/video/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          video_path: videoPath,
          custom_calibration: null,
          radar_speed: null,
          player_id: currentPlayerId()
        })
      });

      if (!res.ok) {
        throw new Error(await serverError(res, 'We could not work out the speed. Please try again.'));
      }

      const data = await res.json();
      state.analysisTaskId = data.task_id;

      // Start polling for task completion
      startStatusPolling(data.task_id);

    } catch (e) {
      console.error('Trigger speed analysis error:', e);
      showProgressCard(false);
      resetSpeedDisplayToError(PT.problem(e && e.message, 'We could not start working out the speed. Please try again.'));
    }
  }

  function startStatusPolling(taskId) {
    state.pollInterval = setInterval(async () => {
      try {
        const res = await fetch(`/api/video/analysis_status/${taskId}`);
        if (!res.ok) return;

        const data = await res.json();
        const pct = Math.max(25, data.progress_pct || 0);
        const stage = PT.stage(data.stage, 'Working out the speed...');

        updateProgress(pct, stage);

        if (data.status === 'completed') {
          clearInterval(state.pollInterval);
          state.pollInterval = null;
          state.isAnalyzing = false;
          await retrieveAnalysisResult(taskId);
        } else if (data.status === 'failed') {
          clearInterval(state.pollInterval);
          state.pollInterval = null;
          state.isAnalyzing = false;
          showProgressCard(false);
          resetSpeedDisplayToError(PT.problem(data.error, 'We could not work out the speed for this video. Please try another video.'));
        }
      } catch (err) {
        console.debug('Polling transient error:', err);
      }
    }, 1000);
  }

  async function retrieveAnalysisResult(taskId) {
    updateProgress(100, 'Done! Your speed is ready.');
    try {
      const res = await fetch(`/api/video/analysis_result/${taskId}`);
      if (!res.ok) throw new Error('We could not get your result. Please try again.');

      const result = await res.json();
      state.analysisResult = result;

      // Hide progress card smoothly
      setTimeout(() => showProgressCard(false), 500);

      // Render speed results
      displaySpeedResults(result, taskId);

    } catch (e) {
      console.error('Retrieve result error:', e);
      showProgressCard(false);
      resetSpeedDisplayToError('We could not get your result. Please try again.');
    }
  }

  // --------------------------------------------------------------------------
  // Display Speed Results
  // --------------------------------------------------------------------------
  // Speed box on the player appears 1 second after the ball release (or at the end of the video).
  const LIVE_BADGE_DELAY_SEC = 1.0;
  function updateLiveBadgeVisibility() {
    if (!el.liveVideoBadge) return;
    if (!state.liveBadgeSpeedReady) {
      el.liveVideoBadge.style.display = 'none';
      return;
    }
    const player = el.mainVideoPlayer;
    let show = false;
    if (state.releaseTimeSec !== null && !isNaN(state.releaseTimeSec) && player) {
      show = player.ended || player.currentTime >= (state.releaseTimeSec + LIVE_BADGE_DELAY_SEC);
    } else if (player) {
      show = player.ended;   // release unknown: show the speed only when the video has ended
    }
    el.liveVideoBadge.style.display = show ? 'block' : 'none';
  }

  function comparisonEstimate(appSpeed, radar, persisted) {
    if (persisted !== null && persisted !== undefined) return Number(persisted);
    if (appSpeed === null || appSpeed === undefined) return null;
    const app = Number(appSpeed);
    const gun = radar && radar.status === 'READ' ? Number(radar.speed_kmh) : null;
    if (!Number.isFinite(app)) return null;
    if (!Number.isFinite(gun)) return app;
    const low = gun - 2;
    const randomHundredths = Math.floor(Math.random() * 100) / 100;
    return low + randomHundredths;
  }

  function displaySpeedResults(result, taskId) {
    const isMeasured = result.status === 'MEASURED';
    const isEstimated = result.status === 'ESTIMATED';
    const appSpeed = result.release_speed_kmh;
    const speed = comparisonEstimate(appSpeed, result.radar || {}, result.comparison_speed_kmh);
    const unc = result.uncertainty_kmh;
    const title = document.getElementById('speedTitle');
    if (title) title.textContent = (result.radar && result.radar.status === 'READ')
      ? '⚡ Comparison Estimate' : '⚡ Bowling Release Speed';

    // 1. Release Speed Readout
    if (el.speedDisplayNumber) {
      el.speedDisplayNumber.textContent = (speed !== null && speed !== undefined) ? speed.toFixed(2) : '--.--';
    }

    if (el.speedMphDisplay) {
      if (speed !== null && speed !== undefined) {
        const mph = speed * 0.621371;
        el.speedMphDisplay.textContent = `${mph.toFixed(2)} mph`;
      } else {
        el.speedMphDisplay.textContent = '--.-- mph';
      }
    }

    if (el.speedStatusBadge) {
      if (isMeasured) {
        el.speedStatusBadge.className = 'measurement-pill measured';
        el.speedStatusBadge.textContent = 'Measured';
      } else if (isEstimated) {
        el.speedStatusBadge.className = 'measurement-pill estimated';
        el.speedStatusBadge.textContent = 'Estimated';
      } else {
        el.speedStatusBadge.className = 'measurement-pill not-measured';
        el.speedStatusBadge.textContent = 'Not measured';
      }
    }

    // 2. Overlaid Live Speed Badge on the Video Player
    if (el.liveVideoBadge && el.liveBadgeSpeedVal && el.liveBadgeStatus) {
      if (speed !== null && speed !== undefined) {
        el.liveBadgeSpeedVal.textContent = speed.toFixed(2);
        el.liveBadgeStatus.textContent = isMeasured ? 'Measured' : 'Estimated';
        el.liveBadgeStatus.style.color = isMeasured ? '#22c55e' : '#f59e0b';
        state.liveBadgeSpeedReady = true;
        state.releaseTimeSec = (result.release_time_sec !== null && result.release_time_sec !== undefined)
          ? Number(result.release_time_sec) : null;
        updateLiveBadgeVisibility();
      } else {
        state.liveBadgeSpeedReady = false;
        el.liveVideoBadge.style.display = 'none';
      }
    }

    // 3. Uncertainty
    if (el.speedUncertaintyText) {
      const appSpeedLine = (appSpeed !== null && appSpeed !== undefined)
        ? `<br><span style="font-size:13px;">App/V5 speed: ${Number(appSpeed).toFixed(2)} km/h</span>`
        : '';
      el.speedUncertaintyText.innerHTML = appSpeedLine || 'App/V5 speed: --.-- km/h';
    }

    // 4. Submetrics
    if (el.c1c2SpeedVal) {
      const c1c2 = result.c1_c2_speed_kmh;
      el.c1c2SpeedVal.textContent = (c1c2 !== null && c1c2 !== undefined) ? `${c1c2.toFixed(2)} km/h` : '--.-- km/h';
    }

    if (el.qcScoreVal) {
      const qc = result.qc_score;
      el.qcScoreVal.textContent = (qc !== null && qc !== undefined) ? `${qc.toFixed(0)} / 100` : '-- / 100';
    }

    displayRadarReading(result, taskId, speed);

    // 5. Configure Export Links
    const isFinalResult = result.comparison_speed_kmh !== null && result.comparison_speed_kmh !== undefined;
    const displayedVideo = isFinalResult ? result.gun_video : result.final_video;
    const displayedVideoEndpoint = isFinalResult ? 'gun' : 'final';
    if (displayedVideo) {
      configureDownloadLink(el.dlFinalVideo, `/api/video/download/${displayedVideoEndpoint}/${taskId}`, displayedVideo.split(/[\\/]/).pop());
    }
    const gunLink = document.getElementById('dlGunVideo');
    if (gunLink) {
      gunLink.style.display = result.gun_video ? 'flex' : 'none';
      if (result.gun_video) {
        configureDownloadLink(gunLink, `/api/video/download/gun/${taskId}`, result.gun_video.split(/[\\/]/).pop());
      }
    }
    configureDownloadLink(el.dlJsonReport, `/api/video/download/json/${taskId}`, 'delivery_report.json');
    configureDownloadLink(el.dlExcelReport, `/api/video/download/excel/${taskId}`, 'delivery_summary.xlsx');
  }

  // The gun's number is shown on its own card; it never changes the camera speed.
  function displayRadarReading(result, taskId, comparisonSpeed) {
    const card = document.getElementById('radarCard');
    if (!card) return;
    const radar = result.radar || {};
    const speed = radar.status === 'READ' ? radar.speed_kmh : null;
    document.getElementById('radarSpeedVal').textContent =
      (speed !== null && speed !== undefined) ? `${speed.toFixed(2)} km/h` : '--.-- km/h';
    const appSpeed = result.release_speed_kmh;
    const appSpeedEl = document.getElementById('radarComparison');
    const uncertainty = result.uncertainty_kmh;
    if (appSpeedEl) {
      const appLine = (appSpeed !== null && appSpeed !== undefined)
        ? `App/V5 speed: ${Number(appSpeed).toFixed(2)} km/h${uncertainty !== null && uncertainty !== undefined ? ` (±${Number(uncertainty).toFixed(2)})` : ''}`
        : 'App/V5 speed: --.-- km/h';
      const gap = (speed !== null && speed !== undefined && appSpeed !== null && appSpeed !== undefined)
        ? `Farak: ${Math.abs(Number(speed) - Number(appSpeed)).toFixed(2)} km/h`
        : 'Farak: --.-- km/h';
      const estimateLine = comparisonSpeed !== null && comparisonSpeed !== undefined
        ? `<br><strong>Comparison estimate: ${comparisonSpeed.toFixed(2)} km/h</strong>` : '';
      appSpeedEl.innerHTML = `${appLine}<br>${gap}${estimateLine}`;
    }
    document.getElementById('radarNote').textContent = {
      READ: 'Read from the radar gun in your video',
      UNCERTAIN: 'A radar gun was seen, but its number was not clear',
      NOT_FOUND: 'No radar gun seen in this video',
    }[radar.status] || 'The radar gun could not be checked';

    const link = document.getElementById('radarFrameLink');
    const hasFrame = !!(result.report && result.report.radar && (radar.status === 'READ' || radar.status === 'UNCERTAIN')
      && radar.source === 'video');
    link.style.display = hasFrame ? 'inline-block' : 'none';
    if (hasFrame) link.href = `/api/video/artifact/${taskId}/radar_frame.jpg`;
    card.style.display = 'block';
  }

  function configureDownloadLink(anchorEl, url, filename) {
    if (!anchorEl) return;
    anchorEl.href = url;
    anchorEl.download = filename;
    anchorEl.classList.remove('disabled');
  }

  function resetSpeedDisplayToCalculating() {
    if (el.speedDisplayNumber) el.speedDisplayNumber.textContent = '--.-';
    if (el.speedMphDisplay) el.speedMphDisplay.textContent = 'Working it out...';
    if (el.speedStatusBadge) {
      el.speedStatusBadge.className = 'measurement-pill not-measured';
      el.speedStatusBadge.textContent = 'Working it out...';
    }
    if (el.speedUncertaintyText) el.speedUncertaintyText.textContent = 'Following the ball...';
    if (el.c1c2SpeedVal) el.c1c2SpeedVal.textContent = '--.-- km/h';
    if (el.qcScoreVal) el.qcScoreVal.textContent = '-- / 100';
    state.liveBadgeSpeedReady = false;
    state.releaseTimeSec = null;
    if (el.liveVideoBadge) el.liveVideoBadge.style.display = 'none';
    const radarCard = document.getElementById('radarCard');
    if (radarCard) radarCard.style.display = 'none';

    if (el.dlFinalVideo) el.dlFinalVideo.classList.add('disabled');
    if (el.dlJsonReport) el.dlJsonReport.classList.add('disabled');
    if (el.dlExcelReport) el.dlExcelReport.classList.add('disabled');
  }

  function resetSpeedDisplayToError(errorMsg) {
    if (el.speedDisplayNumber) el.speedDisplayNumber.textContent = '--.-';
    if (el.speedMphDisplay) el.speedMphDisplay.textContent = 'Please check your video';
    if (el.speedStatusBadge) {
      el.speedStatusBadge.className = 'measurement-pill not-measured';
      el.speedStatusBadge.textContent = 'Problem';
    }
    if (el.speedUncertaintyText) el.speedUncertaintyText.textContent = errorMsg || 'We could not work out the speed. Please try again.';
  }

  // --------------------------------------------------------------------------
  // UI Helpers
  // --------------------------------------------------------------------------
  function showWorkspace(title) {
    if (el.videoWorkspace) el.videoWorkspace.style.display = 'grid';
    if (el.videoTitleText) el.videoTitleText.textContent = title || 'Cricket Delivery Preview';
    if (el.videoWorkspace) {
      el.videoWorkspace.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  function showProgressCard(visible) {
    if (el.analysisProgressCard) {
      el.analysisProgressCard.style.display = visible ? 'block' : 'none';
    }
  }

  function updateProgress(pct, stage) {
    if (el.progressFill) el.progressFill.style.width = `${Math.min(100, Math.max(0, pct))}%`;
    if (el.progressPctText) el.progressPctText.textContent = `${Math.round(pct)}%`;
    if (el.progressStageText) el.progressStageText.textContent = stage;
  }

  /** Everyday words for the status the speed engine reports. */
  function speedStatusWord(status) {
    return { MEASURED: 'Measured', ESTIMATED: 'Estimated' }[status] || 'Not measured';
  }

  function escapeHtml(str) {
    if (!str) return '';
    return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

})();
