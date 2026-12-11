(() => {
  "use strict";

  // Standard 6-string guitar open frequencies (A4 = 440Hz), ordered 6th -> 1st
  const STRINGS = [
    { num: 6, note: "E2", freq: 82.4069 },
    { num: 5, note: "A2", freq: 110.0 },
    { num: 4, note: "D3", freq: 146.8324 },
    { num: 3, note: "G3", freq: 195.9977 },
    { num: 2, note: "B3", freq: 246.9417 },
    { num: 1, note: "E4", freq: 329.6276 },
  ];

  // Musical midpoints (geometric mean) between string n and string n-1
  const MIDPOINTS = STRINGS.slice(0, -1).map((s, i) =>
    Math.sqrt(s.freq * STRINGS[i + 1].freq)
  );

  const IN_TUNE_CENTS = 6.0;
  const MIN_DETECT_HZ = 48;
  const MAX_DETECT_HZ = 520;
  const YIN_THRESHOLD = 0.22;

  // Initial short-window analysis timings (ms)
  const ATTACK_SKIP_MS = 50;
  const COLLECT_WINDOW_MS = 240;
  const COLLECT_MIN_FRAMES = 4;
  const COLLECT_MAX_SPREAD = 0.028;
  const COLLECT_CONSISTENCY_RATIO = 0.65;
  const COLLECT_MIN_CLARITY = 0.78;
  const SOFT_ONSET_CLARITY = 0.84;
  const SOFT_ONSET_REQUIRED_HITS = 2;
  const FEEDBACK_COOLDOWN_MS = 380;
  const QUIET_REARM_MS = 80;

  // Open-string sequence timings
  const REF_REPEATS_PER_STRING = 4;
  const REF_NOTE_DURATION_SEC = 2.6;
  const REF_PAUSE_AFTER_STOP_MS = 3000;

  const INSTRUMENT_PROFILES = {
    acoustic: {
      label: "통기타",
      onsetRms: 0.0055,
      softRms: 0.0032,
      quietRms: 0.0025,
    },
    electric: {
      label: "일렉기타",
      onsetRms: 0.0038,
      softRms: 0.0022,
      quietRms: 0.0018,
    },
  };

  const IS_IOS =
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

  const AUDIO_CLIP_KEYS = [
    "s6_low", "s6_high",
    "s5_low", "s5_high",
    "s4_low", "s4_high",
    "s3_low", "s3_high",
    "s2_low", "s2_high",
    "s1_low", "s1_high",
    "in_tune",
  ];

  // DOM elements
  const mainControls = document.getElementById("main-controls");
  const btnInfo = document.getElementById("btn-info");
  const infoPanel = document.getElementById("info-panel");
  const infoTitle = document.getElementById("info-title");
  const btnSolgaeApps = document.getElementById("btn-solgae-apps");
  const appsPanel = document.getElementById("apps-panel");
  const solgaeAppsContainer = document.getElementById("solgae-apps-container");
  const btnCopyEmail = document.getElementById("btn-copy-email");
  const btnCloseInfo = document.getElementById("btn-close-info");
  const copyStatus = document.getElementById("copy-status");
  const radioInputs = Array.from(document.querySelectorAll('input[name="instrument"]'));
  const instrumentCards = Array.from(document.querySelectorAll("[data-instrument-card]"));
  const btnReference = document.getElementById("btn-reference");
  const btnTune = document.getElementById("btn-tune");
  const referenceVisual = document.getElementById("reference-visual");
  const tuneVisual = document.getElementById("tune-visual");
  const statusMessage = document.getElementById("status-message");

  // Application state
  let selectedInstrument = "acoustic";
  let audioCtx = null;
  let outputLimiter = null;
  const rawClipCache = new Map();
  const decodedClipCache = new Map();
  const refBufferCache = new Map();
  let preloadPromise = null;

  // Open-string playback state
  let isPlayingReference = false;
  let refTimers = [];
  let activeRefSource = null;
  let activeRefGain = null;

  // Tuning mode state
  let isTuning = false;
  let mediaStream = null;
  let micSource = null;
  let highpassFilter = null;
  let lowpassFilter = null;
  let analyser = null;
  let timeDomainBuf = null;
  let rafId = null;
  let cooldownTimerId = null;
  let activeFeedbackSource = null;

  // Pluck state machine
  let detectorState = "IDLE";
  let stateEnteredAt = 0;
  let collectedPitches = [];
  let softPitchSamples = [];
  let lastSoftPitch = 0;
  let noiseFloor = 0.001;
  let prevRms = 0;
  let minRmsSinceDecay = 1;
  let quietSince = 0;

  // Screen Wake Lock
  let wakeLockSentinel = null;

  // Lightweight client-side error logger (mirrors error.log behavior for static web app)
  const ERROR_LOG_KEY = "tuninghaning_error_log";
  function logError(context, err) {
    try {
      const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      const entry = `[${new Date().toISOString()}] [${context}] ${message}`;
      console.error(entry);
      const prev = JSON.parse(localStorage.getItem(ERROR_LOG_KEY) || "[]");
      prev.push(entry);
      if (prev.length > 50) prev.splice(0, prev.length - 50);
      localStorage.setItem(ERROR_LOG_KEY, JSON.stringify(prev));
    } catch (_) {
      // Ignore storage quota or private mode errors
    }
  }

  window.addEventListener("error", (event) => {
    logError("window.error", event.error || event.message);
  });

  window.addEventListener("unhandledrejection", (event) => {
    logError("unhandledrejection", event.reason);
  });

  function setStatus(text, isError = false) {
    statusMessage.textContent = text;
    statusMessage.classList.toggle("is-error", isError);
  }

  function setAudioSessionType(type) {
    if ("audioSession" in navigator && navigator.audioSession) {
      try {
        navigator.audioSession.type = type;
      } catch (err) {
        logError("audioSession.type", err);
      }
    }
  }

  function ensureAudioContext() {
    if (!audioCtx || audioCtx.state === "closed") {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      audioCtx = new Ctx();
      decodedClipCache.clear();
      refBufferCache.clear();
      outputLimiter = audioCtx.createDynamicsCompressor();
      outputLimiter.threshold.value = -3;
      outputLimiter.knee.value = 6;
      outputLimiter.ratio.value = 12;
      outputLimiter.attack.value = 0.003;
      outputLimiter.release.value = 0.12;
      outputLimiter.connect(audioCtx.destination);
      audioCtx.addEventListener("statechange", () => {
        if (isTuning && audioCtx && audioCtx.state !== "running" && audioCtx.state !== "closed") {
          audioCtx.resume().catch(() => {});
        }
      });
    }
    if (audioCtx.state !== "running") {
      audioCtx.resume().catch((err) => logError("audioCtx.resume", err));
    }
    return audioCtx;
  }

  // Unlock iOS Safari audio output inside a user gesture
  function unlockAudioOutput(ctx) {
    try {
      const silentBuf = ctx.createBuffer(1, 1, ctx.sampleRate);
      const src = ctx.createBufferSource();
      src.buffer = silentBuf;
      src.connect(ctx.destination);
      src.start(0);
    } catch (_) {
      // Safe to ignore
    }
  }

  // Background prefetch raw MP3 bytes so decoding is instant when user starts tuning
  function prefetchClipBytes() {
    if (preloadPromise) return preloadPromise;
    preloadPromise = Promise.all(
      AUDIO_CLIP_KEYS.map(async (key) => {
        if (rawClipCache.has(key)) return;
        const resp = await fetch(`./audio/${key}.mp3`);
        if (!resp.ok) throw new Error(`HTTP ${resp.status} loading ${key}.mp3`);
        const arrayBuf = await resp.arrayBuffer();
        rawClipCache.set(key, arrayBuf);
      })
    ).catch((err) => {
      logError("prefetchClipBytes", err);
      preloadPromise = null;
      throw err;
    });
    return preloadPromise;
  }

  async function ensureClipsDecoded() {
    const ctx = ensureAudioContext();
    await prefetchClipBytes();
    await Promise.all(
      AUDIO_CLIP_KEYS.map(async (key) => {
        if (decodedClipCache.has(key)) return;
        const raw = rawClipCache.get(key);
        if (!raw) return;
        // slice(0) prevents detached ArrayBuffer issues across retries
        const audioBuf = await ctx.decodeAudioData(raw.slice(0));
        decodedClipCache.set(key, audioBuf);
      })
    );
  }

  async function requestWakeLock() {
    if (!("wakeLock" in navigator)) return;
    try {
      if (!wakeLockSentinel) {
        wakeLockSentinel = await navigator.wakeLock.request("screen");
        wakeLockSentinel.addEventListener("release", () => {
          wakeLockSentinel = null;
        });
      }
    } catch (_) {
      // Wake Lock can fail when low battery or unsupported; non-fatal
    }
  }

  async function releaseWakeLock() {
    if (!wakeLockSentinel) return;
    try {
      await wakeLockSentinel.release();
    } catch (_) {
      // Ignore
    } finally {
      wakeLockSentinel = null;
    }
  }

  // Deterministic PRNG (Mulberry32) so each string always produces a consistent timbre
  function createSeededRandom(seed) {
    let s = seed >>> 0;
    return () => {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // ---- Karplus-Strong Plucked Guitar String Synthesis (Acoustic & Electric) ----
  function createPluckedStringBuffer(ctx, freq, durationSec, instrument, stringNum = 1) {
    const sr = ctx.sampleRate;
    const totalSamples = Math.floor(sr * durationSec);
    const buf = ctx.createBuffer(1, totalSamples, sr);
    const out = buf.getChannelData(0);

    // Blend factor controls brightness of each feedback pass (phase delay = blend samples)
    const blend = instrument === "acoustic" ? 0.48 : 0.32;

    // Exact fractional delay length for sub-cent pitch accuracy
    const exactPeriod = sr / freq;
    const delaySamples = Math.max(2, exactPeriod - blend);
    const delayInt = Math.floor(delaySamples);
    const frac = delaySamples - delayInt;
    const ringLen = delayInt + 4;
    const ring = new Float32Array(ringLen);

    // Deterministic initial pluck noise excitation shaped by instrument character
    const rand = createSeededRandom((Math.imul(stringNum, 2654435761) ^ 0x9e3779b9) >>> 0);
    let prevNoise = 0;
    const smoothCoeff = instrument === "acoustic" ? 0.55 : 0.35;
    for (let i = 0; i < ringLen; i++) {
      const white = rand() * 2 - 1;
      prevNoise = prevNoise * smoothCoeff + white * (1 - smoothCoeff);
      ring[i] = prevNoise;
    }

    // Remove DC offset from excitation
    let mean = 0;
    for (let i = 0; i < ringLen; i++) mean += ring[i];
    mean /= ringLen;
    for (let i = 0; i < ringLen; i++) ring[i] -= mean;

    // Gentle circular smoothing pass softens sharp initial pick click and ring wrap discontinuity
    const smoothed = new Float32Array(ringLen);
    for (let i = 0; i < ringLen; i++) {
      const prev = ring[(i - 1 + ringLen) % ringLen];
      const next = ring[(i + 1) % ringLen];
      smoothed[i] = 0.25 * prev + 0.5 * ring[i] + 0.25 * next;
    }
    ring.set(smoothed);

    // Electric pickup comb flavor (softens certain harmonics like a neck/middle pickup)
    if (instrument === "electric") {
      const pickupOffset = Math.max(1, Math.round(delayInt * 0.22));
      const copy = new Float32Array(ring);
      for (let i = 0; i < ringLen; i++) {
        ring[i] = 0.72 * copy[i] - 0.28 * copy[(i + pickupOffset) % ringLen];
      }
    }

    // Re-center excitation after shaping
    mean = 0;
    for (let i = 0; i < ringLen; i++) mean += ring[i];
    mean /= ringLen;
    for (let i = 0; i < ringLen; i++) ring[i] -= mean;

    // Damping factor tuned by string pitch so low & high strings both ring naturally
    const baseDecay = instrument === "acoustic" ? 0.9968 : 0.9982;
    const pitchComp = Math.pow(freq / 110, 0.22);
    const decay = Math.min(0.9992, Math.pow(baseDecay, 1 / pitchComp));

    let writeIdx = 0;
    let prevOut = 0;
    let lpState = 0;

    // Soft 18ms raised-cosine attack for a gentler pluck onset
    const attackSamples = Math.floor(sr * 0.018);

    // Smooth fade-out on final 250ms so each note clearly stops before the 3-second pause
    const fadeSamples = Math.floor(sr * 0.25);
    const fadeStart = totalSamples - fadeSamples;

    for (let i = 0; i < totalSamples; i++) {
      const r0 = (writeIdx - delayInt + ringLen) % ringLen;
      const r1 = (r0 - 1 + ringLen) % ringLen;
      const r2 = (r1 - 1 + ringLen) % ringLen;

      // Exact fractional delay interpolation at D and D + 1 samples back
      const delayed = ring[r0] * (1 - frac) + ring[r1] * frac;
      const delayedPrev = ring[r1] * (1 - frac) + ring[r2] * frac;

      // 2-point Karplus-Strong lowpass filter (total phase delay = delaySamples + blend = exactPeriod)
      const filtered = decay * ((1 - blend) * delayed + blend * delayedPrev);
      ring[writeIdx] = filtered;
      writeIdx = (writeIdx + 1) % ringLen;

      // Subtle body warmth filter for acoustic guitar
      let sample = delayed;
      if (instrument === "acoustic") {
        lpState = lpState * 0.18 + sample * 0.82;
        sample = lpState;
      } else {
        sample = Math.tanh(sample * 1.15);
      }

      // Soft raised-cosine attack envelope
      if (i < attackSamples) {
        const t = i / attackSamples;
        sample *= 0.5 * (1 - Math.cos(Math.PI * t));
      }

      // Clean fade-out at end of note
      if (i >= fadeStart) {
        const t = (totalSamples - i) / fadeSamples;
        sample *= t * t;
      }

      // Subtle DC blocker
      const hp = sample - prevOut * 0.02;
      prevOut = sample;
      out[i] = hp;
    }

    // Normalize peak to comfortable level
    let peak = 0;
    for (let i = 0; i < totalSamples; i++) {
      const a = Math.abs(out[i]);
      if (a > peak) peak = a;
    }
    if (peak > 0.0001) {
      const scale = 0.85 / peak;
      for (let i = 0; i < totalSamples; i++) out[i] *= scale;
    }

    return buf;
  }

  function getOpenStringBuffer(ctx, stringInfo, instrument) {
    const key = `${instrument}:${stringInfo.num}:${ctx.sampleRate}`;
    let buffer = refBufferCache.get(key);
    if (!buffer) {
      buffer = createPluckedStringBuffer(
        ctx,
        stringInfo.freq,
        REF_NOTE_DURATION_SEC,
        instrument,
        stringInfo.num
      );
      refBufferCache.set(key, buffer);
    }
    return buffer;
  }

  function playSingleOpenString(stringInfo) {
    const ctx = ensureAudioContext();
    const buffer = getOpenStringBuffer(ctx, stringInfo, selectedInstrument);

    const src = ctx.createBufferSource();
    src.buffer = buffer;

    const gain = ctx.createGain();
    gain.gain.value = 0.95;

    // Gentle acoustic body resonance EQ
    if (selectedInstrument === "acoustic") {
      const bodyEq = ctx.createBiquadFilter();
      bodyEq.type = "peaking";
      bodyEq.frequency.value = 185;
      bodyEq.Q.value = 1.2;
      bodyEq.gain.value = 3.5;

      src.connect(bodyEq);
      bodyEq.connect(gain);
    } else {
      const toneFilter = ctx.createBiquadFilter();
      toneFilter.type = "lowpass";
      toneFilter.frequency.value = 3400;

      src.connect(toneFilter);
      toneFilter.connect(gain);
    }

    gain.connect(outputLimiter);

    activeRefSource = src;
    activeRefGain = gain;

    src.onended = () => {
      if (activeRefSource === src) {
        activeRefSource = null;
        activeRefGain = null;
      }
    };

    src.start(ctx.currentTime + 0.015);
  }

  function stopReferenceSequence(silentStatus = false) {
    if (!isPlayingReference) return;
    isPlayingReference = false;

    for (const id of refTimers) clearTimeout(id);
    refTimers = [];

    if (activeRefSource && activeRefGain && audioCtx) {
      try {
        const now = audioCtx.currentTime;
        activeRefGain.gain.cancelScheduledValues(now);
        activeRefGain.gain.setValueAtTime(activeRefGain.gain.value, now);
        activeRefGain.gain.linearRampToValueAtTime(0.0001, now + 0.025);
        activeRefSource.stop(now + 0.03);
      } catch (_) {
        // Ignore if already stopped
      }
      activeRefSource = null;
      activeRefGain = null;
    }

    btnReference.textContent = "개방현 소리 듣기";
    btnReference.classList.remove("is-active");
    referenceVisual.hidden = true;
    referenceVisual.textContent = "";

    if (!isTuning) {
      releaseWakeLock();
    }

    if (!silentStatus) {
      setStatus("개방현 소리 재생을 중지했습니다.");
    }
  }

  function startReferenceSequence() {
    if (isTuning) {
      stopTuning(true);
    }

    setAudioSessionType("playback");
    const ctx = ensureAudioContext();
    unlockAudioOutput(ctx);
    requestWakeLock();

    isPlayingReference = true;
    btnReference.textContent = "개방현 듣기 중지";
    btnReference.classList.add("is-active");
    referenceVisual.hidden = false;

    const instLabel = INSTRUMENT_PROFILES[selectedInstrument].label;
    setStatus(`${instLabel} 6번줄부터 1번줄까지 각 4회씩 개방현 소리를 재생합니다.`);

    // Build sequential schedule: 6th..1st string, 4 plucks each
    // Each note rings for REF_NOTE_DURATION_SEC, stops, then waits 3 seconds before next note.
    const steps = [];
    for (const s of STRINGS) {
      for (let rep = 1; rep <= REF_REPEATS_PER_STRING; rep++) {
        steps.push({ stringInfo: s, rep });
      }
    }

    const stepIntervalMs = Math.round(REF_NOTE_DURATION_SEC * 1000) + REF_PAUSE_AFTER_STOP_MS;

    function runStep(index) {
      if (!isPlayingReference) return;

      if (index >= steps.length) {
        isPlayingReference = false;
        refTimers = [];
        btnReference.textContent = "개방현 소리 듣기";
        btnReference.classList.remove("is-active");
        referenceVisual.hidden = true;
        referenceVisual.textContent = "";
        if (!isTuning) releaseWakeLock();
        setStatus("6번줄부터 1번줄까지 개방현 소리 재생을 마쳤습니다.");
        return;
      }

      const { stringInfo, rep } = steps[index];
      referenceVisual.textContent = `${stringInfo.num}번줄 (${stringInfo.note}) · ${rep} / ${REF_REPEATS_PER_STRING}회`;
      playSingleOpenString(stringInfo);

      const isLast = index === steps.length - 1;
      const delayMs = isLast
        ? Math.round(REF_NOTE_DURATION_SEC * 1000) + 120
        : stepIntervalMs;

      const timerId = setTimeout(() => runStep(index + 1), delayMs);
      refTimers.push(timerId);
    }

    // Small initial delay so VoiceOver status announcement doesn't overlap the very first pluck
    const firstTimer = setTimeout(() => runStep(0), 250);
    refTimers.push(firstTimer);
  }

  // ---- YIN Pitch Detection Algorithm ----
  function computeRms(buf) {
    let sum = 0;
    for (let i = 0; i < buf.length; i++) {
      const v = buf[i];
      sum += v * v;
    }
    return Math.sqrt(sum / buf.length);
  }

  function detectPitchYIN(buf, sampleRate) {
    const halfLen = Math.floor(buf.length / 2);
    const minTau = Math.max(2, Math.floor(sampleRate / MAX_DETECT_HZ));
    const maxTau = Math.min(halfLen - 2, Math.ceil(sampleRate / MIN_DETECT_HZ));
    if (maxTau <= minTau) return null;

    const diff = new Float32Array(maxTau + 1);
    const cmndf = new Float32Array(maxTau + 1);

    // Step 1 & 2: Squared difference function & cumulative mean normalized difference
    let runningSum = 0;
    cmndf[0] = 1;
    for (let tau = 1; tau <= maxTau; tau++) {
      let sum = 0;
      for (let i = 0; i < halfLen; i++) {
        const delta = buf[i] - buf[i + tau];
        sum += delta * delta;
      }
      diff[tau] = sum;
      runningSum += sum;
      cmndf[tau] = runningSum > 0 ? (sum * tau) / runningSum : 1;
    }

    // Step 3: Find the true minimum across the first contiguous valley below YIN_THRESHOLD.
    // Scanning the whole below-threshold valley avoids stopping early on small left-slope
    // noise ripples (which otherwise cause a systematic sharp pitch bias on soft plucks).
    let tauEstimate = -1;
    for (let tau = minTau; tau <= maxTau; tau++) {
      if (cmndf[tau] < YIN_THRESHOLD) {
        let bestTau = tau;
        let bestVal = cmndf[tau];
        while (tau + 1 <= maxTau && cmndf[tau + 1] < YIN_THRESHOLD) {
          tau++;
          if (cmndf[tau] < bestVal) {
            bestVal = cmndf[tau];
            bestTau = tau;
          }
        }
        tauEstimate = bestTau;
        break;
      }
    }

    if (tauEstimate === -1) return null;

    // Step 4: Subharmonic check to prevent smartphone mic octave-up errors on low strings (e.g. 6th E2 -> 164Hz).
    // Only consider 2*tau when the first minimum is noticeably imperfect (cmndf >= 0.04)
    // and 2*tau is substantially deeper, avoiding false octave-down jumps on clean fundamentals.
    const doubleTau = tauEstimate * 2;
    if (cmndf[tauEstimate] >= 0.04 && doubleTau + 3 <= maxTau) {
      const searchStart = Math.max(minTau, doubleTau - Math.round(tauEstimate * 0.08));
      const searchEnd = Math.min(maxTau - 1, doubleTau + Math.round(tauEstimate * 0.08));
      let bestSubTau = -1;
      let bestSubVal = Infinity;
      for (let t = searchStart; t <= searchEnd; t++) {
        if (cmndf[t] < bestSubVal) {
          bestSubVal = cmndf[t];
          bestSubTau = t;
        }
      }
      if (
        bestSubTau !== -1 &&
        bestSubVal < cmndf[tauEstimate] - 0.03 &&
        bestSubVal < cmndf[tauEstimate] * 0.55
      ) {
        tauEstimate = bestSubTau;
      }
    }

    // Step 5: Parabolic interpolation on diff[] (unbiased per YIN paper) for sub-sample precision
    let betterTau = tauEstimate;
    if (tauEstimate > 1 && tauEstimate < maxTau) {
      const s0 = diff[tauEstimate - 1];
      const s1 = diff[tauEstimate];
      const s2 = diff[tauEstimate + 1];
      const denom = 2 * (2 * s1 - s2 - s0);
      if (Math.abs(denom) > 1e-9 && s1 <= s0 && s1 <= s2) {
        betterTau = tauEstimate + (s2 - s0) / denom;
      }
    }

    const freq = sampleRate / betterTau;
    if (!Number.isFinite(freq) || freq < MIN_DETECT_HZ || freq > MAX_DETECT_HZ) {
      return null;
    }

    return {
      freq,
      clarity: 1 - cmndf[tauEstimate],
    };
  }

  function median(values) {
    const sorted = values.slice().sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1
      ? sorted[mid]
      : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  function classifyFrequency(freq) {
    // Midpoint rule: if freq === midpoint(n, n-1), <= assigns to string n ("n번줄보다 높음")
    let targetIdx = STRINGS.length - 1;
    for (let i = 0; i < MIDPOINTS.length; i++) {
      if (freq <= MIDPOINTS[i]) {
        targetIdx = i;
        break;
      }
    }

    const target = STRINGS[targetIdx];
    const cents = 1200 * Math.log2(freq / target.freq);

    if (Math.abs(cents) <= IN_TUNE_CENTS) {
      return { stringNum: target.num, status: "in_tune", clipKey: "in_tune", cents };
    }
    if (cents < 0) {
      return { stringNum: target.num, status: "low", clipKey: `s${target.num}_low`, cents };
    }
    return { stringNum: target.num, status: "high", clipKey: `s${target.num}_high`, cents };
  }

  function updateTuneVisual(text, mode = "waiting") {
    tuneVisual.textContent = text;
    tuneVisual.classList.toggle("is-adjust", mode === "adjust");
    tuneVisual.classList.toggle("is-intune", mode === "intune");
  }

  function formatVisualTuningResult(result) {
    if (result.status === "in_tune") {
      return { text: `${result.stringNum}번줄 튜닝 완료`, mode: "intune" };
    }
    if (result.status === "low") {
      return { text: `${result.stringNum}번줄보다 낮음`, mode: "adjust" };
    }
    return { text: `${result.stringNum}번줄보다 높음`, mode: "adjust" };
  }

  // ---- Audio Feedback Playback (with automatic mic gating) ----
  function playFeedbackClip(clipKey) {
    if (!isTuning || !audioCtx) return;

    const buffer = decodedClipCache.get(clipKey);
    if (!buffer) {
      logError("playFeedbackClip", `Missing decoded buffer for ${clipKey}`);
      detectorState = "WAIT_DECAY";
      minRmsSinceDecay = 1;
      quietSince = 0;
      return;
    }

    detectorState = "PLAYING_FEEDBACK";
    stateEnteredAt = performance.now();

    if (activeFeedbackSource) {
      try {
        activeFeedbackSource.stop();
      } catch (_) {
        // Ignore
      }
      activeFeedbackSource = null;
    }

    if (audioCtx.state !== "running") {
      audioCtx.resume().catch(() => {});
    }

    const src = audioCtx.createBufferSource();
    src.buffer = buffer;

    const gain = audioCtx.createGain();
    // Boost output slightly into limiter so voice stays clear during iOS play-and-record
    gain.gain.value = IS_IOS ? 1.45 : 1.25;

    src.connect(gain);
    gain.connect(outputLimiter);
    activeFeedbackSource = src;

    const finishPlayback = () => {
      if (activeFeedbackSource === src) {
        activeFeedbackSource = null;
      }
      if (!isTuning) return;

      // Keep mic gated briefly after audio finishes to avoid room echo self-triggering
      detectorState = "COOLDOWN";
      if (cooldownTimerId) clearTimeout(cooldownTimerId);
      cooldownTimerId = setTimeout(() => {
        cooldownTimerId = null;
        if (!isTuning) return;
        detectorState = "WAIT_DECAY";
        minRmsSinceDecay = 1;
        quietSince = 0;
      }, FEEDBACK_COOLDOWN_MS);
    };

    src.onended = finishPlayback;
    src.start();
  }

  function resetSoftOnset() {
    softPitchSamples = [];
    lastSoftPitch = 0;
  }

  function updateNoiseFloor(rms, riseAlpha = 0.015) {
    if (rms < noiseFloor) {
      noiseFloor = Math.max(0.0005, noiseFloor * 0.92 + rms * 0.08);
    } else {
      noiseFloor = noiseFloor * (1 - riseAlpha) + rms * riseAlpha;
    }
  }

  // ---- Real-time Pluck Analysis Loop ----
  function analyzeFrame() {
    if (!isTuning || !analyser || !timeDomainBuf || !audioCtx) return;

    analyser.getFloatTimeDomainData(timeDomainBuf);
    const rms = computeRms(timeDomainBuf);
    const now = performance.now();
    const profile = INSTRUMENT_PROFILES[selectedInstrument];
    const triggerThreshold = Math.max(profile.onsetRms, noiseFloor * 2.1);
    const softThreshold = Math.max(profile.softRms, noiseFloor * 1.65);
    const quietThreshold = Math.max(profile.quietRms, noiseFloor * 1.35);

    switch (detectorState) {
      case "IDLE": {
        if (rms >= triggerThreshold) {
          resetSoftOnset();
          detectorState = "ATTACK_SKIP";
          stateEnteredAt = now;
        } else if (rms >= softThreshold) {
          // Pitch-assisted detection for gently plucked strings below hard onset threshold
          const detected = detectPitchYIN(timeDomainBuf, audioCtx.sampleRate);
          if (detected && detected.clarity >= SOFT_ONSET_CLARITY) {
            if (
              softPitchSamples.length === 0 ||
              Math.abs(detected.freq - lastSoftPitch) / lastSoftPitch <= COLLECT_MAX_SPREAD
            ) {
              softPitchSamples.push(detected.freq);
            } else {
              softPitchSamples = [detected.freq];
            }
            lastSoftPitch = detected.freq;

            if (softPitchSamples.length >= SOFT_ONSET_REQUIRED_HITS) {
              collectedPitches = softPitchSamples.slice();
              resetSoftOnset();
              detectorState = "COLLECTING";
              stateEnteredAt = now;
            }
          } else {
            // Unpitched ambient sound: reset soft onset and let noiseFloor adapt
            resetSoftOnset();
            updateNoiseFloor(rms, 0.04);
          }
        } else {
          resetSoftOnset();
          updateNoiseFloor(rms, 0.015);
        }
        break;
      }

      case "ATTACK_SKIP": {
        if (rms < quietThreshold * 0.65) {
          // Very short tap/click, not a ringing guitar string
          detectorState = "IDLE";
          break;
        }
        if (now - stateEnteredAt >= ATTACK_SKIP_MS) {
          detectorState = "COLLECTING";
          stateEnteredAt = now;
          collectedPitches = [];
        }
        break;
      }

      case "COLLECTING": {
        if (rms >= quietThreshold * 0.65) {
          const detected = detectPitchYIN(timeDomainBuf, audioCtx.sampleRate);
          if (detected && detected.clarity >= COLLECT_MIN_CLARITY) {
            collectedPitches.push(detected.freq);
          }
        }

        if (now - stateEnteredAt >= COLLECT_WINDOW_MS) {
          if (collectedPitches.length >= COLLECT_MIN_FRAMES) {
            const rawMedian = median(collectedPitches);
            // Guitar strings hold a steady pitch; tighten spread to reject speech/VoiceOver
            const consistent = collectedPitches.filter(
              (f) => Math.abs(f - rawMedian) / rawMedian <= COLLECT_MAX_SPREAD
            );

            if (
              consistent.length >= COLLECT_MIN_FRAMES &&
              consistent.length / collectedPitches.length >= COLLECT_CONSISTENCY_RATIO
            ) {
              const finalFreq = median(consistent);
              const result = classifyFrequency(finalFreq);
              const visual = formatVisualTuningResult(result);
              updateTuneVisual(visual.text, visual.mode);
              playFeedbackClip(result.clipKey);
              prevRms = rms;
              rafId = requestAnimationFrame(analyzeFrame);
              return;
            }
          }

          // Noise or non-pitched sound; re-arm quietly without playing feedback
          detectorState = "WAIT_DECAY";
          minRmsSinceDecay = rms;
          quietSince = 0;
        }
        break;
      }

      case "PLAYING_FEEDBACK":
      case "COOLDOWN": {
        // Microphone detection paused while voice/chime plays and room echo decays
        break;
      }

      case "WAIT_DECAY": {
        if (rms < minRmsSinceDecay) {
          minRmsSinceDecay = rms;
        }

        if (rms < quietThreshold) {
          updateNoiseFloor(rms, 0.025);
          if (quietSince === 0) {
            quietSince = now;
          } else if (now - quietSince >= QUIET_REARM_MS) {
            resetSoftOnset();
            detectorState = "IDLE";
            quietSince = 0;
          }
        } else {
          quietSince = 0;
          // Allow re-plucking a still-ringing string if a clear new attack is detected
          const freshPluckThreshold = Math.max(triggerThreshold, minRmsSinceDecay * 1.9);
          if (rms >= freshPluckThreshold && rms > prevRms * 1.22) {
            resetSoftOnset();
            detectorState = "ATTACK_SKIP";
            stateEnteredAt = now;
          }
        }
        break;
      }
    }

    prevRms = rms;
    rafId = requestAnimationFrame(analyzeFrame);
  }

  function closeAudioContext() {
    if (!audioCtx) return;
    const oldCtx = audioCtx;
    audioCtx = null;
    outputLimiter = null;
    decodedClipCache.clear();
    refBufferCache.clear();
    try {
      oldCtx.close().catch(() => {});
    } catch (_) {}
  }

  function delayMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function startTuning() {
    if (isTuning) return;

    if (isPlayingReference) {
      stopReferenceSequence(true);
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setStatus(
        "이 브라우저에서는 마이크를 사용할 수 없습니다. HTTPS 주소의 최신 브라우저에서 열어주세요.",
        true
      );
      return;
    }

    btnTune.disabled = true;
    setStatus("마이크 권한을 확인하고 음성 안내를 준비하는 중입니다.");

    try {
      // On iOS Safari, tear down any pre-existing playback AudioContext and reset
      // audioSession to 'auto' BEFORE getUserMedia so iOS does not deadlock or silence VoiceOver.
      if (IS_IOS) {
        closeAudioContext();
        setAudioSessionType("auto");
      } else {
        const preCtx = ensureAudioContext();
        unlockAudioOutput(preCtx);
      }

      // On iOS Safari, forcing echoCancellation:false disables VoiceProcessingIO and can
      // silence VoiceOver and speaker output globally. Use standard { audio: true } on iOS.
      const micConstraints = IS_IOS
        ? { audio: true }
        : {
            audio: {
              echoCancellation: false,
              noiseSuppression: false,
              autoGainControl: false,
            },
          };

      const stream = await navigator.mediaDevices
        .getUserMedia(micConstraints)
        .catch(() => navigator.mediaDevices.getUserMedia({ audio: true }));

      mediaStream = stream;

      // Kick iOS audioSession into 'play-and-record' AFTER getUserMedia resolves,
      // then wait briefly for CoreAudio route switch to settle before creating AudioContext.
      if (IS_IOS) {
        setAudioSessionType("play-and-record");
        await delayMs(120);
      }

      const ctx = ensureAudioContext();
      if (ctx.state !== "running") {
        await ctx.resume().catch(() => {});
      }

      await ensureClipsDecoded();

      micSource = ctx.createMediaStreamSource(stream);

      highpassFilter = ctx.createBiquadFilter();
      highpassFilter.type = "highpass";
      highpassFilter.frequency.value = 55;

      lowpassFilter = ctx.createBiquadFilter();
      lowpassFilter.type = "lowpass";
      lowpassFilter.frequency.value = 1200;

      analyser = ctx.createAnalyser();
      analyser.fftSize = 4096;
      analyser.smoothingTimeConstant = 0;
      timeDomainBuf = new Float32Array(analyser.fftSize);

      // Connect mic -> filters -> analyser ONLY (never to destination to prevent howling)
      micSource.connect(highpassFilter);
      highpassFilter.connect(lowpassFilter);
      lowpassFilter.connect(analyser);

      isTuning = true;
      detectorState = "IDLE";
      noiseFloor = INSTRUMENT_PROFILES[selectedInstrument].quietRms * 0.4;
      prevRms = 0;
      collectedPitches = [];
      resetSoftOnset();

      btnTune.disabled = false;
      btnTune.textContent = "중지하기";
      btnTune.classList.add("is-tuning");
      updateTuneVisual("줄을 울려주세요", "waiting");
      tuneVisual.hidden = false;

      requestWakeLock();
      setStatus("튜닝 시작. 원하는 줄을 울려주세요.");

      // Brief startup delay so tapping the screen or VoiceOver readout doesn't trigger the mic
      detectorState = "COOLDOWN";
      cooldownTimerId = setTimeout(() => {
        cooldownTimerId = null;
        if (!isTuning) return;
        detectorState = "IDLE";
      }, 1400);

      rafId = requestAnimationFrame(analyzeFrame);
    } catch (err) {
      logError("startTuning", err);
      btnTune.disabled = false;
      stopTuning(true);

      if (err && (err.name === "NotAllowedError" || err.name === "PermissionDeniedError")) {
        setStatus("마이크 권한이 거부되었습니다. 브라우저 설정에서 마이크 접근을 허용해 주세요.", true);
      } else if (err && err.name === "NotFoundError") {
        setStatus("사용할 수 있는 마이크를 찾지 못했습니다.", true);
      } else {
        setStatus("튜닝 모드를 시작하지 못했습니다. 잠시 후 다시 시도해 주세요.", true);
      }
    }
  }

  function stopTuning(silentStatus = false) {
    isTuning = false;
    resetSoftOnset();

    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }

    if (cooldownTimerId !== null) {
      clearTimeout(cooldownTimerId);
      cooldownTimerId = null;
    }

    if (activeFeedbackSource) {
      try {
        activeFeedbackSource.stop();
      } catch (_) {
        // Ignore
      }
      activeFeedbackSource = null;
    }

    if (micSource) {
      try {
        micSource.disconnect();
      } catch (_) {}
      micSource = null;
    }
    if (highpassFilter) {
      try {
        highpassFilter.disconnect();
      } catch (_) {}
      highpassFilter = null;
    }
    if (lowpassFilter) {
      try {
        lowpassFilter.disconnect();
      } catch (_) {}
      lowpassFilter = null;
    }
    analyser = null;
    timeDomainBuf = null;

    if (mediaStream) {
      for (const track of mediaStream.getTracks()) {
        track.stop();
      }
      mediaStream = null;
    }

    // On iOS, close the play-and-record AudioContext and reset audioSession cleanly
    if (IS_IOS) {
      closeAudioContext();
    }
    setAudioSessionType("playback");
    setAudioSessionType("auto");

    btnTune.disabled = false;
    btnTune.textContent = "튜닝 시작";
    btnTune.classList.remove("is-tuning");
    tuneVisual.hidden = true;
    updateTuneVisual("", "waiting");

    if (!isPlayingReference) {
      releaseWakeLock();
    }

    if (!silentStatus) {
      setStatus("튜닝 모드를 중지했습니다.");
    }
  }

  // ---- Info panel toggle & anti-scraping email clipboard copy ----
  let copyFeedbackTimer = null;

  function buildContactAddress() {
    const u = [112, 108, 117, 115, 107, 121, 109];
    const h = [110, 97, 118, 101, 114];
    const t = [99, 111, 109];
    const decode = (arr) => String.fromCharCode(...arr);
    return decode(u) + String.fromCharCode(64) + decode(h) + String.fromCharCode(46) + decode(t);
  }

  async function copyTextToClipboard(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (_) {
        // Fallback below for restricted contexts
      }
    }
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "-9999px";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (_) {
      ok = false;
    } finally {
      document.body.removeChild(ta);
    }
    return ok;
  }

  const SOLGAE_APPS_SCRIPT_URL = "https://solgae1981.github.io/solgae-apps/showcase.js?v=1.3.0";
  let solgaeAppsScriptPromise = null;
  let appsReturnTarget = "main";

  function loadSolgaeAppsScript() {
    if (window.SolgaeApps && typeof window.SolgaeApps.render === "function") {
      return Promise.resolve(window.SolgaeApps);
    }
    if (solgaeAppsScriptPromise) return solgaeAppsScriptPromise;
    solgaeAppsScriptPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = SOLGAE_APPS_SCRIPT_URL;
      script.async = true;
      script.onload = () => {
        if (window.SolgaeApps && typeof window.SolgaeApps.render === "function") {
          resolve(window.SolgaeApps);
        } else {
          solgaeAppsScriptPromise = null;
          reject(new Error("SolgaeApps renderer missing"));
        }
      };
      script.onerror = () => {
        solgaeAppsScriptPromise = null;
        reject(new Error("Failed to load showcase.js"));
      };
      document.head.appendChild(script);
    });
    return solgaeAppsScriptPromise;
  }

  function updateAppsHash(showApps) {
    const nextHash = showApps ? "#apps" : "";
    const curHash = window.location.hash || "";
    if (curHash === nextHash) return;
    try {
      if (nextHash) {
        history.pushState(null, "", nextHash);
      } else {
        history.pushState(null, "", window.location.pathname + window.location.search);
      }
    } catch (_) {
      if (nextHash) {
        window.location.hash = nextHash;
      }
    }
  }

  function openAppsPanel({ fromInfo = false, updateHash = true, moveFocus = true } = {}) {
    if (!appsPanel || !solgaeAppsContainer) return;
    if (isTuning) stopTuning(true);
    if (isPlayingReference) stopReferenceSequence(true);
    appsReturnTarget = fromInfo ? "info" : "main";
    if (mainControls) mainControls.hidden = true;
    if (infoPanel) infoPanel.hidden = true;
    appsPanel.hidden = false;
    window.scrollTo({ top: 0 });
    if (updateHash) updateAppsHash(true);

    loadSolgaeAppsScript()
      .then((api) =>
        api.render(solgaeAppsContainer, {
          appId: "tuning-haning",
          closeLabel: "닫기",
          onClose: () => closeAppsPanel({ updateHash: true }),
        })
      )
      .then((headingEl) => {
        if (moveFocus && headingEl && typeof headingEl.focus === "function") {
          headingEl.focus();
        }
      })
      .catch(() => {
        solgaeAppsContainer.innerHTML = "";
        const h2 = document.createElement("h2");
        h2.className = "info-title";
        h2.tabIndex = -1;
        h2.textContent = "'솔개의 공방' 소개 페이지";
        const p = document.createElement("p");
        p.className = "info-paragraph";
        p.textContent = "프로그램 목록을 불러오지 못했습니다. 인터넷 연결 상태를 확인한 뒤 다시 시도해 주세요.";
        const closeBtn = document.createElement("button");
        closeBtn.type = "button";
        closeBtn.className = "info-action-btn";
        closeBtn.textContent = "닫기";
        closeBtn.addEventListener("click", () => closeAppsPanel({ updateHash: true }));
        solgaeAppsContainer.appendChild(h2);
        solgaeAppsContainer.appendChild(p);
        solgaeAppsContainer.appendChild(closeBtn);
        if (moveFocus) h2.focus();
      });
  }

  function closeAppsPanel({ updateHash = true } = {}) {
    if (!appsPanel) return;
    appsPanel.hidden = true;
    if (updateHash) updateAppsHash(false);
    if (appsReturnTarget === "info" && infoPanel) {
      if (mainControls) mainControls.hidden = true;
      infoPanel.hidden = false;
      window.scrollTo({ top: 0 });
      if (btnSolgaeApps) btnSolgaeApps.focus();
    } else {
      if (infoPanel) infoPanel.hidden = true;
      if (mainControls) mainControls.hidden = false;
      window.scrollTo({ top: 0 });
      if (btnInfo) btnInfo.focus();
    }
  }

  function setInfoPanelOpen(open) {
    if (!mainControls || !infoPanel) return;
    if (appsPanel) appsPanel.hidden = true;
    if (open) {
      if (isTuning) stopTuning(true);
      if (isPlayingReference) stopReferenceSequence(true);
      mainControls.hidden = true;
      infoPanel.hidden = false;
      window.scrollTo({ top: 0 });
      if (infoTitle) infoTitle.focus();
    } else {
      infoPanel.hidden = true;
      if (copyStatus) {
        copyStatus.hidden = true;
        copyStatus.textContent = "";
        copyStatus.classList.remove("is-error");
      }
      mainControls.hidden = false;
      window.scrollTo({ top: 0 });
      if (btnInfo) btnInfo.focus();
    }
  }

  if (btnInfo && infoPanel) {
    btnInfo.addEventListener("click", () => {
      setInfoPanelOpen(true);
    });
  }

  if (btnSolgaeApps) {
    btnSolgaeApps.addEventListener("click", () => {
      openAppsPanel({ fromInfo: true, updateHash: true, moveFocus: true });
    });
  }

  if (btnCloseInfo) {
    btnCloseInfo.addEventListener("click", () => {
      setInfoPanelOpen(false);
    });
  }

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      if (appsPanel && !appsPanel.hidden) {
        closeAppsPanel({ updateHash: true });
      } else if (infoPanel && !infoPanel.hidden) {
        setInfoPanelOpen(false);
      }
    }
  });

  function syncAppsRouteFromHash(moveFocus) {
    const isAppsHash = (window.location.hash || "").trim().toLowerCase() === "#apps";
    if (isAppsHash) {
      if (appsPanel && appsPanel.hidden) {
        openAppsPanel({ fromInfo: false, updateHash: false, moveFocus });
      }
    } else if (appsPanel && !appsPanel.hidden) {
      closeAppsPanel({ updateHash: false });
    }
  }

  window.addEventListener("hashchange", () => syncAppsRouteFromHash(true));
  window.addEventListener("popstate", () => syncAppsRouteFromHash(true));
  syncAppsRouteFromHash(false);

  if (btnCopyEmail) {
    btnCopyEmail.addEventListener("click", async () => {
      const addr = buildContactAddress();
      const copied = await copyTextToClipboard(addr);
      if (copyFeedbackTimer) clearTimeout(copyFeedbackTimer);
      if (copied) {
        btnCopyEmail.textContent = "이메일 주소 복사 완료";
        if (copyStatus) {
          copyStatus.textContent = "이메일 주소가 클립보드에 복사되었습니다.";
          copyStatus.classList.remove("is-error");
          copyStatus.hidden = false;
        }
        copyFeedbackTimer = setTimeout(() => {
          btnCopyEmail.textContent = "이메일 주소 복사하기";
          copyFeedbackTimer = null;
        }, 2200);
      } else if (copyStatus) {
        copyStatus.textContent = "클립보드 복사에 실패했습니다. 브라우저 권한을 확인해 주세요.";
        copyStatus.classList.add("is-error");
        copyStatus.hidden = false;
      }
    });
  }

  // ---- Instrument selection UI & click delegation ----
  function syncInstrumentSelection(value) {
    selectedInstrument = value;
    for (const card of instrumentCards) {
      card.classList.toggle("is-selected", card.dataset.instrumentCard === value);
    }
    if (isTuning) {
      noiseFloor = INSTRUMENT_PROFILES[selectedInstrument].quietRms * 0.4;
      resetSoftOnset();
    }
  }

  for (const radio of radioInputs) {
    radio.addEventListener("change", () => {
      if (radio.checked) {
        syncInstrumentSelection(radio.value);
      }
    });
  }

  // Click delegation on card container so mouse/touch clicks anywhere on the card focus & check the radio
  for (const card of instrumentCards) {
    card.addEventListener("click", (event) => {
      const radio = card.querySelector('input[type="radio"]');
      if (!radio) return;
      if (event.target !== radio) {
        radio.checked = true;
        radio.focus();
        syncInstrumentSelection(radio.value);
      }
    });
  }

  btnReference.addEventListener("click", () => {
    if (isPlayingReference) {
      stopReferenceSequence(false);
    } else {
      startReferenceSequence();
    }
  });

  btnTune.addEventListener("click", () => {
    if (isTuning) {
      stopTuning(false);
    } else {
      startTuning();
    }
  });

  // Re-acquire Wake Lock when returning to foreground while active
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && (isTuning || isPlayingReference)) {
      requestWakeLock();
      if (audioCtx && audioCtx.state === "suspended") {
        audioCtx.resume().catch(() => {});
      }
    }
  });

  window.addEventListener("pagehide", () => {
    if (isTuning) stopTuning(true);
    if (isPlayingReference) stopReferenceSequence(true);
    sendClosingBeacon();
  });

  // ---- Local server bridge (only active when served by local server.py) ----
  const btnShutdownServer = document.getElementById("btn-shutdown-server");
  const shutdownStatusEl = document.getElementById("shutdown-status");
  let localServerActive = false;
  let localHeartbeatTimer = null;
  let localClosingSent = false;

  function stopLocalHeartbeat() {
    if (localHeartbeatTimer !== null) {
      window.clearInterval(localHeartbeatTimer);
      localHeartbeatTimer = null;
    }
  }

  function sendClosingBeacon() {
    if (!localServerActive || localClosingSent) return;
    localClosingSent = true;
    stopLocalHeartbeat();
    try {
      if (navigator.sendBeacon) {
        navigator.sendBeacon("/closing", "");
      } else {
        fetch("/closing", { method: "POST", keepalive: true }).catch(() => {});
      }
    } catch (_) {
      // Ignore
    }
  }

  function initLocalServerBridge() {
    const loc = window.location;
    if (!loc || (loc.protocol !== "http:" && loc.protocol !== "https:")) return;
    if (loc.hostname !== "127.0.0.1" && loc.hostname !== "localhost") return;

    fetch("/health", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!data || data.app !== "tuning-haning") return;
        localServerActive = true;
        if (btnShutdownServer) {
          btnShutdownServer.hidden = false;
        }
        localHeartbeatTimer = window.setInterval(() => {
          if (!localServerActive) return;
          fetch("/heartbeat", { method: "POST", cache: "no-store" }).catch(() => {});
        }, 10000);
        window.addEventListener("beforeunload", sendClosingBeacon);
      })
      .catch(() => {
        // Static hosting environment: keep local shutdown button hidden
      });
  }

  if (btnShutdownServer) {
    btnShutdownServer.addEventListener("click", () => {
      if (!localServerActive) return;
      if (isTuning) stopTuning(true);
      if (isPlayingReference) stopReferenceSequence(true);
      localServerActive = false;
      localClosingSent = true;
      stopLocalHeartbeat();

      btnShutdownServer.disabled = true;
      if (shutdownStatusEl) {
        shutdownStatusEl.hidden = false;
        shutdownStatusEl.textContent = "로컬 서버를 종료했습니다. 이제 창을 닫으셔도 됩니다.";
      }
      fetch("/shutdown", { method: "POST", keepalive: true }).catch(() => {});
    });
  }

  initLocalServerBridge();

  // Register Service Worker and auto-reload once when a newer version takes over
  if ("serviceWorker" in navigator) {
    let swReloading = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (swReloading) return;
      swReloading = true;
      window.location.reload();
    });
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch((err) => {
        logError("serviceWorker.register", err);
      });
    });
  }

  // Prefetch audio bytes quietly in the background
  window.addEventListener("load", () => {
    prefetchClipBytes().catch(() => {});
  });
})();
