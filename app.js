/**
 * スクワットカウンター（ポケット収納・自動カウントPWA）
 * -------------------------------------------------------------------------
 * 感度や動作時間の微調整は、以下の CONFIG 定数を変更してください。
 * -------------------------------------------------------------------------
 */
const CONFIG = {
  // === 角度・ヒステリシス判定 ===
  /** しゃがみ判定の角度（基準の立位姿勢から何度以上傾いたら「しゃがみ」とみなすか） */
  DOWN_THRESHOLD_DEG: 48,
  /** 立ち上がり（戻り）判定の角度（何度以下に戻ったら1回完了とみなすか） */
  UP_THRESHOLD_DEG: 22,
  /** しゃがみ閾値を超えた状態がこの時間(ms)以上続いたらしゃがみ確定（瞬間ノイズ除去） */
  MIN_HOLD_BOTTOM_MS: 80,

  // === 時間フィルタ ===
  /** 1回の動作（立位を離れて戻るまで）の最短時間(ms)。歩行や細かな揺れを除外 */
  MIN_REP_DURATION_MS: 750,
  /** カウント直後に次のカウントを受け付けないクールダウン時間(ms) */
  MIN_COOLDOWN_MS: 350,

  // === キャリブレーション（基準姿勢の自動取得） ===
  /** 計測開始ボタンから基準取得を始めるまでの準備カウントダウン秒数（UIでON/OFF可） */
  START_DELAY_SECONDS: 3,
  /** 立位の基準重力ベクトルを平均化する時間(ms) */
  CALIBRATION_DURATION_MS: 700,
  /** キャリブレーションに必要な最低サンプル数（タイムアウト時は1件以上で採用） */
  CALIBRATION_MIN_SAMPLES: 5,

  // === センサーフィルタ・フォールバック ===
  /** DeviceOrientationが更新されない場合にDeviceMotionへ切り替える猶予時間(ms) */
  ORIENTATION_STALE_MS: 1200,
  /** DeviceMotionの加速度から重力方向を取り出すローパスフィルタ係数（小さいほど滑らか） */
  GRAVITY_LPF_ALPHA: 0.22,
  /** 角度変化のスムージング係数（1.0で生値、小さいほど滑らか） */
  ANGLE_SMOOTH_ALPHA: 0.35,
  /** 加速度の補助フィルタの初期値 */
  DEFAULT_USE_ACCEL_FILTER: true,
  /**
   * 補助加速度フィルタ: 1回の動作中に必要な加速度変化(m/s²)のピーク最小値。
   * ゆっくりとしたスクワットも拾えるよう控えめに設定しています。
   */
  MIN_REP_ACCEL_PEAK: 1.0,

  // === 目標回数・消費カロリー計算 ===
  DEFAULT_TARGET: 20,
  MAX_TARGET: 500,
  /** 体重未入力時の1回あたり消費カロリー目安（体重60kg・自重スクワット基準） */
  DEFAULT_KCAL_PER_REP: 0.4,
  /** 体重入力時の基準体重(kg) */
  REFERENCE_WEIGHT_KG: 60,

  // === 誤操作防止ロック ===
  /** スライド解除に必要な移動割合（0.0〜1.0） */
  SLIDE_UNLOCK_RATIO: 0.88,
  /** 長押し解除に必要な時間(ms) */
  HOLD_UNLOCK_MS: 1500,

  // === サウンド（Web Audio API） ===
  BEEP_FREQ_HZ: 880,
  BEEP_DURATION_SEC: 0.095,
  BEEP_GAIN: 0.28,
  FANFARE_GAIN: 0.24,

  // === 保存キー ===
  STORAGE_KEY: 'sukuwattoKiroku.v1',
  RING_CIRCUMFERENCE: 2 * Math.PI * 102
};

// =========================================================================
// 状態管理
// =========================================================================
const DEFAULT_STORE = {
  settings: {
    target: CONFIG.DEFAULT_TARGET,
    soundOn: true,
    weightKg: '',
    delayEnabled: true,
    autoLock: false,
    useAccelFilter: CONFIG.DEFAULT_USE_ACCEL_FILTER
  },
  history: {}
};

const state = {
  store: loadStore(),
  // セッション状態: 'idle' | 'countdown' | 'calibrating' | 'running' | 'paused'
  mode: 'idle',
  sessionReps: 0,
  goalReachedForSession: false,

  // センサー関連
  sensorsAttached: false,
  permissionState: '未要求',
  source: '-', // 'orientation' | 'motion' | 'sim' | '-'
  lastOrientationAt: 0,
  lastMotionAt: 0,
  gravityVec: null,       // 現在の正規化重力ベクトル（上向き基準でも可・比較で統一）
  motionLpfVec: null,     // DeviceMotionのローパスフィルタ値
  baselineVec: null,      // 立位時の基準単位ベクトル
  calibSamples: [],
  calibStartAt: 0,
  currentAngleDeg: null,
  smoothedAngleDeg: 0,
  lastAccelMag: 0,
  repAccelPeak: 0,

  // ヒステリシス・ステートマシン
  repPhase: 'IDLE', // 'IDLE' | 'DESCENDED'
  motionStartAt: null,
  descendCandidateAt: null,
  lastCountAt: 0,

  // タイマー類
  countdownTimerId: null,
  countdownRemaining: 0,
  simTimerId: null,
  holdUnlockTimerId: null,
  holdUnlockRafId: null,
  holdUnlockStartAt: 0,

  // Wake Lock / Audio / UI
  wakeLock: null,
  wakeLockSupported: Boolean(navigator.wakeLock && typeof navigator.wakeLock.request === 'function'),
  wakeLockStatusText: 'OFF',
  audioCtx: null,
  isLocked: false,
  activeTab: 'measure',
  alertTimerId: null,
  pulseTimerId: null
};

// =========================================================================
// DOM参照
// =========================================================================
const dom = {
  // ヘッダー・タブ
  headerSoundBtn: document.getElementById('headerSoundBtn'),
  headerSoundIcon: document.getElementById('headerSoundIcon'),
  headerSoundLabel: document.getElementById('headerSoundLabel'),
  tabBtns: Array.from(document.querySelectorAll('.tab-btn')),
  tabPanels: {
    measure: document.getElementById('panel-measure'),
    history: document.getElementById('panel-history'),
    guide: document.getElementById('panel-guide')
  },

  // 今日の合計・ステータス
  todayDateLabel: document.getElementById('todayDateLabel'),
  todayRepsValue: document.getElementById('todayRepsValue'),
  todayKcalValue: document.getElementById('todayKcalValue'),
  sensorChip: document.getElementById('sensorChip'),
  sensorChipText: document.getElementById('sensorChipText'),
  wakeLockChip: document.getElementById('wakeLockChip'),
  wakeLockChipText: document.getElementById('wakeLockChipText'),

  // カウンターカード
  counterCard: document.getElementById('counterCard'),
  phaseBadge: document.getElementById('phaseBadge'),
  lockScreenBtn: document.getElementById('lockScreenBtn'),
  progressRingFill: document.getElementById('progressRingFill'),
  countdownNotice: document.getElementById('countdownNotice'),
  sessionRepsDisplay: document.getElementById('sessionRepsDisplay'),
  targetDisplay: document.getElementById('targetDisplay'),
  remainingText: document.getElementById('remainingText'),
  sessionKcalDisplay: document.getElementById('sessionKcalDisplay'),
  currentAngleDisplay: document.getElementById('currentAngleDisplay'),
  tiltStateLabel: document.getElementById('tiltStateLabel'),
  tiltBarFill: document.getElementById('tiltBarFill'),
  upThresholdMarker: document.getElementById('upThresholdMarker'),
  downThresholdMarker: document.getElementById('downThresholdMarker'),
  upThresholdText: document.getElementById('upThresholdText'),
  downThresholdText: document.getElementById('downThresholdText'),
  startPauseBtn: document.getElementById('startPauseBtn'),
  finishBtn: document.getElementById('finishBtn'),
  recalibrateBtn: document.getElementById('recalibrateBtn'),
  undoBtn: document.getElementById('undoBtn'),
  resetSessionBtn: document.getElementById('resetSessionBtn'),
  inlineAlert: document.getElementById('inlineAlert'),

  // 設定
  presetBtns: Array.from(document.querySelectorAll('.preset-btn')),
  targetInput: document.getElementById('targetInput'),
  weightInput: document.getElementById('weightInput'),
  clearWeightBtn: document.getElementById('clearWeightBtn'),
  soundToggle: document.getElementById('soundToggle'),
  testBeepBtn: document.getElementById('testBeepBtn'),
  testFanfareBtn: document.getElementById('testFanfareBtn'),
  delayToggle: document.getElementById('delayToggle'),
  autoLockToggle: document.getElementById('autoLockToggle'),
  accelFilterToggle: document.getElementById('accelFilterToggle'),

  // テスト・診断
  requestPermissionBtn: document.getElementById('requestPermissionBtn'),
  manualCountBtn: document.getElementById('manualCountBtn'),
  simAngleSlider: document.getElementById('simAngleSlider'),
  simAngleValue: document.getElementById('simAngleValue'),
  simAutoRepBtn: document.getElementById('simAutoRepBtn'),
  diagSource: document.getElementById('diagSource'),
  diagAngle: document.getElementById('diagAngle'),
  diagState: document.getElementById('diagState'),
  diagAccel: document.getElementById('diagAccel'),
  diagPerm: document.getElementById('diagPerm'),
  diagWake: document.getElementById('diagWake'),

  // 履歴
  totalDaysDisplay: document.getElementById('totalDaysDisplay'),
  totalRepsDisplay: document.getElementById('totalRepsDisplay'),
  totalKcalDisplay: document.getElementById('totalKcalDisplay'),
  historyList: document.getElementById('historyList'),
  clearAllHistoryBtn: document.getElementById('clearAllHistoryBtn'),

  // ロックオーバーレイ
  lockOverlay: document.getElementById('lockOverlay'),
  lockWakeStatus: document.getElementById('lockWakeStatus'),
  lockPhaseText: document.getElementById('lockPhaseText'),
  lockCountDisplay: document.getElementById('lockCountDisplay'),
  lockTargetDisplay: document.getElementById('lockTargetDisplay'),
  lockKcalDisplay: document.getElementById('lockKcalDisplay'),
  lockAngleDisplay: document.getElementById('lockAngleDisplay'),
  slideUnlockTrack: document.getElementById('slideUnlockTrack'),
  slideUnlockFill: document.getElementById('slideUnlockFill'),
  slideUnlockKnob: document.getElementById('slideUnlockKnob'),
  holdUnlockBtn: document.getElementById('holdUnlockBtn'),
  holdUnlockFill: document.getElementById('holdUnlockFill')
};

// =========================================================================
// ユーティリティ
// =========================================================================
function getTodayKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatDateLabel(dateKey) {
  const parts = dateKey.split('-');
  if (parts.length !== 3) return dateKey;
  const dateObj = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
  const weekdays = ['日', '月', '火', '水', '木', '金', '土'];
  const wd = weekdays[dateObj.getDay()] || '';
  return `${parts[0]}/${parts[1]}/${parts[2]}（${wd}）`;
}

function roundKcal(value) {
  return Math.round(value * 1000) / 1000;
}

function getKcalPerRep() {
  const w = parseFloat(state.store.settings.weightKg);
  if (Number.isFinite(w) && w >= 20 && w <= 250) {
    return CONFIG.DEFAULT_KCAL_PER_REP * (w / CONFIG.REFERENCE_WEIGHT_KG);
  }
  return CONFIG.DEFAULT_KCAL_PER_REP;
}

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

function normalizeVec3(v) {
  const len = Math.hypot(v.x, v.y, v.z);
  if (!Number.isFinite(len) || len < 1e-6) return null;
  return { x: v.x / len, y: v.y / len, z: v.z / len };
}

function angleBetweenUnitVecsDeg(a, b) {
  const dot = clamp(a.x * b.x + a.y * b.y + a.z * b.z, -1, 1);
  return Math.acos(dot) * (180 / Math.PI);
}

/**
 * W3C DeviceOrientationEvent の beta/gamma から、
 * 端末ローカル座標系におけるワールド鉛直方向ベクトル(単位ベクトル)を算出。
 * alpha(方位角)は重力方向に影響しないため、向き・表裏・上下に依存せずジンバルロックも回避できる。
 */
function orientationToGravityUnitVec(betaDeg, gammaDeg) {
  const deg2rad = Math.PI / 180;
  const b = betaDeg * deg2rad;
  const g = gammaDeg * deg2rad;
  const cb = Math.cos(b);
  const sb = Math.sin(b);
  const cg = Math.cos(g);
  const sg = Math.sin(g);
  return normalizeVec3({
    x: -cb * sg,
    y: sb,
    z: cb * cg
  });
}

// =========================================================================
// localStorage 永続化
// =========================================================================
function loadStore() {
  try {
    const raw = localStorage.getItem(CONFIG.STORAGE_KEY);
    if (!raw) {
      return {
        settings: { ...DEFAULT_STORE.settings },
        history: {}
      };
    }
    const parsed = JSON.parse(raw);
    return {
      settings: {
        ...DEFAULT_STORE.settings,
        ...(parsed && typeof parsed.settings === 'object' ? parsed.settings : {})
      },
      history: parsed && typeof parsed.history === 'object' && parsed.history !== null
        ? parsed.history
        : {}
    };
  } catch {
    return {
      settings: { ...DEFAULT_STORE.settings },
      history: {}
    };
  }
}

function saveStore() {
  try {
    localStorage.setItem(CONFIG.STORAGE_KEY, JSON.stringify(state.store));
  } catch {
    showAlert('記録の保存に失敗しました（ブラウザのストレージ容量・設定を確認してください）。', true);
  }
}

function getTodayEntry() {
  const key = getTodayKey();
  const entry = state.store.history[key];
  if (!entry) return { reps: 0, kcal: 0 };
  return {
    reps: Number(entry.reps) || 0,
    kcal: Number(entry.kcal) || 0
  };
}

function addTodayRecord(deltaReps, deltaKcal) {
  const key = getTodayKey();
  const current = getTodayEntry();
  const nextReps = Math.max(0, current.reps + deltaReps);
  const nextKcal = Math.max(0, roundKcal(current.kcal + deltaKcal));

  if (nextReps === 0) {
    delete state.store.history[key];
  } else {
    state.store.history[key] = {
      reps: nextReps,
      kcal: nextKcal,
      updatedAt: new Date().toISOString()
    };
  }
  saveStore();
}

// =========================================================================
// Web Audio API（通知音・達成ファンファーレ）
// =========================================================================
function ensureAudioContext() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  if (!state.audioCtx) {
    state.audioCtx = new AudioCtx();
  }
  if (state.audioCtx.state === 'suspended') {
    state.audioCtx.resume().catch(() => {});
  }
  return state.audioCtx;
}

/**
 * ユーザー操作時にAudioContextを初期化・アンロックする
 */
function unlockAudio() {
  const ctx = ensureAudioContext();
  if (!ctx) return;
  try {
    const buffer = ctx.createBuffer(1, 1, 22050);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    src.start(0);
  } catch {
    // 再生制限時の例外は無視
  }
}

function playTone(ctx, freq, startOffset, duration, gainPeak, type = 'sine') {
  const now = ctx.currentTime + startOffset;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, now);

  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(gainPeak, now + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(now);
  osc.stop(now + duration + 0.02);
}

function playCountBeep(force = false) {
  if (!force && !state.store.settings.soundOn) return;
  const ctx = ensureAudioContext();
  if (!ctx) return;
  playTone(ctx, CONFIG.BEEP_FREQ_HZ, 0, CONFIG.BEEP_DURATION_SEC, CONFIG.BEEP_GAIN, 'triangle');
}

function playGoalFanfare(force = false) {
  if (!force && !state.store.settings.soundOn) return;
  const ctx = ensureAudioContext();
  if (!ctx) return;
  const g = CONFIG.FANFARE_GAIN;
  // C5 -> E5 -> G5 -> C6（短いファンファーレ和音）
  playTone(ctx, 523.25, 0.00, 0.14, g * 0.85, 'triangle');
  playTone(ctx, 659.25, 0.11, 0.14, g * 0.85, 'triangle');
  playTone(ctx, 783.99, 0.22, 0.16, g * 0.90, 'triangle');
  playTone(ctx, 1046.50, 0.34, 0.48, g * 1.00, 'triangle');
  playTone(ctx, 523.25, 0.34, 0.48, g * 0.40, 'sine');
  playTone(ctx, 783.99, 0.34, 0.48, g * 0.35, 'sine');
}

function vibrate(pattern) {
  if (navigator.vibrate) {
    try {
      navigator.vibrate(pattern);
    } catch {
      // 非対応または拒否
    }
  }
}

// =========================================================================
// Screen Wake Lock API（スリープ防止）
// =========================================================================
async function requestWakeLock() {
  if (!state.wakeLockSupported) {
    state.wakeLockStatusText = '非対応';
    renderWakeLockChip();
    return false;
  }
  if (document.visibilityState !== 'visible') return false;
  if (state.wakeLock) return true;

  try {
    const sentinel = await navigator.wakeLock.request('screen');
    state.wakeLock = sentinel;
    state.wakeLockStatusText = 'ON';
    sentinel.addEventListener('release', () => {
      if (state.wakeLock === sentinel) {
        state.wakeLock = null;
        if (shouldKeepWakeLock()) {
          state.wakeLockStatusText = '待機中';
        } else {
          state.wakeLockStatusText = 'OFF';
        }
        renderWakeLockChip();
      }
    });
    renderWakeLockChip();
    return true;
  } catch {
    state.wakeLockStatusText = '取得失敗';
    renderWakeLockChip();
    return false;
  }
}

async function releaseWakeLock() {
  if (state.wakeLock) {
    try {
      await state.wakeLock.release();
    } catch {
      // 無視
    }
    state.wakeLock = null;
  }
  state.wakeLockStatusText = state.wakeLockSupported ? 'OFF' : '非対応';
  renderWakeLockChip();
}

function shouldKeepWakeLock() {
  return state.mode === 'countdown' || state.mode === 'calibrating' || state.mode === 'running';
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && shouldKeepWakeLock()) {
    requestWakeLock();
  }
});

// =========================================================================
// センサー許可・リスナー管理
// =========================================================================
function hasMotionSupport() {
  return 'DeviceMotionEvent' in window || 'DeviceOrientationEvent' in window;
}

async function requestSensorPermission() {
  if (!hasMotionSupport()) {
    state.permissionState = '非対応';
    renderDiagnostics();
    showAlert('この環境はモーションセンサー非対応です。下の「テスト操作」で動作を確認できます。');
    return false;
  }

  let granted = true;
  const results = [];

  try {
    const needsOrientationPerm =
      typeof DeviceOrientationEvent !== 'undefined' &&
      typeof DeviceOrientationEvent.requestPermission === 'function';
    const needsMotionPerm =
      typeof DeviceMotionEvent !== 'undefined' &&
      typeof DeviceMotionEvent.requestPermission === 'function';

    if (needsOrientationPerm || needsMotionPerm) {
      // iOS Safari 13+ はユーザー操作から同期的に呼び出す必要があるため並列で実行
      const promises = [];
      if (needsOrientationPerm) {
        promises.push(
          DeviceOrientationEvent.requestPermission()
            .then((r) => ({ type: 'orientation', result: r }))
            .catch(() => ({ type: 'orientation', result: 'error' }))
        );
      }
      if (needsMotionPerm) {
        promises.push(
          DeviceMotionEvent.requestPermission()
            .then((r) => ({ type: 'motion', result: r }))
            .catch(() => ({ type: 'motion', result: 'error' }))
        );
      }
      const resList = await Promise.all(promises);
      for (const item of resList) {
        results.push(`${item.type}:${item.result}`);
      }
      granted = resList.some((item) => item.result === 'granted');
      state.permissionState = granted ? '許可済' : `拒否 (${results.join(', ')})`;
    } else {
      state.permissionState = '不要/対応';
    }
  } catch {
    granted = false;
    state.permissionState = 'エラー';
  }

  if (granted) {
    attachSensorListeners();
  } else {
    showAlert('センサーへのアクセスが許可されませんでした。ブラウザの設定でモーションセンサーを許可してください。', true);
  }
  renderSensorChip();
  renderDiagnostics();
  return granted;
}

function attachSensorListeners() {
  if (state.sensorsAttached) return;
  if ('DeviceOrientationEvent' in window) {
    window.addEventListener('deviceorientation', handleDeviceOrientation, { passive: true });
  }
  if ('DeviceMotionEvent' in window) {
    window.addEventListener('devicemotion', handleDeviceMotion, { passive: true });
  }
  state.sensorsAttached = true;
}

function handleDeviceOrientation(event) {
  if (!Number.isFinite(event.beta) || !Number.isFinite(event.gamma)) return;
  const vec = orientationToGravityUnitVec(event.beta, event.gamma);
  if (!vec) return;

  state.lastOrientationAt = performance.now();
  state.source = 'orientation';
  processGravityVector(vec);
}

function handleDeviceMotion(event) {
  const now = performance.now();

  // 1. 補助加速度ピークの更新（重力除去済み acceleration を優先、なければ Norm 差分）
  const acc = event.acceleration;
  let linearMag = 0;
  if (acc && Number.isFinite(acc.x) && Number.isFinite(acc.y) && Number.isFinite(acc.z)) {
    linearMag = Math.hypot(acc.x, acc.y, acc.z);
    state.lastMotionAt = now;
  } else if (event.accelerationIncludingGravity) {
    const ag = event.accelerationIncludingGravity;
    if (Number.isFinite(ag.x) && Number.isFinite(ag.y) && Number.isFinite(ag.z)) {
      linearMag = Math.abs(Math.hypot(ag.x, ag.y, ag.z) - 9.81);
      state.lastMotionAt = now;
    }
  }

  state.lastAccelMag = linearMag;
  if (state.mode === 'running' && (state.repPhase === 'DESCENDED' || state.motionStartAt !== null)) {
    if (linearMag > state.repAccelPeak) {
      state.repAccelPeak = linearMag;
    }
  }

  // 2. DeviceOrientationが来ていない環境では、accelerationIncludingGravityを重力ベクトル源にする
  const orientationFresh = now - state.lastOrientationAt < CONFIG.ORIENTATION_STALE_MS;
  if (orientationFresh) return;

  const ag = event.accelerationIncludingGravity;
  if (!ag || !Number.isFinite(ag.x) || !Number.isFinite(ag.y) || !Number.isFinite(ag.z)) return;

  const a = CONFIG.GRAVITY_LPF_ALPHA;
  if (!state.motionLpfVec) {
    state.motionLpfVec = { x: ag.x, y: ag.y, z: ag.z };
  } else {
    state.motionLpfVec = {
      x: state.motionLpfVec.x + a * (ag.x - state.motionLpfVec.x),
      y: state.motionLpfVec.y + a * (ag.y - state.motionLpfVec.y),
      z: state.motionLpfVec.z + a * (ag.z - state.motionLpfVec.z)
    };
  }

  const vec = normalizeVec3(state.motionLpfVec);
  if (!vec) return;
  state.source = 'motion';
  processGravityVector(vec);
}

// =========================================================================
// 姿勢キャリブレーション & スクワット判定ステートマシン
// =========================================================================
function processGravityVector(vec) {
  state.gravityVec = vec;
  const now = performance.now();

  if (state.mode === 'calibrating') {
    state.calibSamples.push(vec);
    const elapsed = now - state.calibStartAt;
    if (elapsed >= CONFIG.CALIBRATION_DURATION_MS && state.calibSamples.length >= CONFIG.CALIBRATION_MIN_SAMPLES) {
      finishCalibration();
    } else if (elapsed >= CONFIG.CALIBRATION_DURATION_MS * 2 && state.calibSamples.length >= 1) {
      finishCalibration();
    }
    return;
  }

  if (!state.baselineVec) {
    renderDiagnostics();
    return;
  }

  const rawAngle = angleBetweenUnitVecsDeg(vec, state.baselineVec);
  const alpha = CONFIG.ANGLE_SMOOTH_ALPHA;
  if (state.currentAngleDeg === null) {
    state.smoothedAngleDeg = rawAngle;
  } else {
    state.smoothedAngleDeg = state.smoothedAngleDeg + alpha * (rawAngle - state.smoothedAngleDeg);
  }
  state.currentAngleDeg = state.smoothedAngleDeg;

  if (state.mode === 'running') {
    evaluateSquatAngle(state.currentAngleDeg, now, false);
  }

  renderAngleUI();
  renderDiagnostics();
}

function finishCalibration() {
  if (state.calibSamples.length === 0 && state.gravityVec) {
    state.calibSamples.push(state.gravityVec);
  }
  const sum = state.calibSamples.reduce(
    (acc, v) => ({ x: acc.x + v.x, y: acc.y + v.y, z: acc.z + v.z }),
    { x: 0, y: 0, z: 0 }
  );
  const base = normalizeVec3(sum);
  if (!base) {
    showAlert('基準姿勢の取得に失敗しました。スマホを安定させて再試行してください。', true);
    state.mode = 'paused';
    renderAll();
    return;
  }

  state.baselineVec = base;
  state.currentAngleDeg = 0;
  state.smoothedAngleDeg = 0;
  resetRepStateMachine();
  state.mode = 'running';

  // キャリブレーション完了の軽い通知音
  playToneSafeReady();
  vibrate(40);

  if (state.store.settings.autoLock) {
    lockScreen();
  }

  renderAll();
}

function playToneSafeReady() {
  if (!state.store.settings.soundOn) return;
  const ctx = ensureAudioContext();
  if (!ctx) return;
  playTone(ctx, 660, 0, 0.07, 0.16, 'sine');
  playTone(ctx, 880, 0.08, 0.09, 0.18, 'sine');
}

function resetRepStateMachine() {
  state.repPhase = 'IDLE';
  state.motionStartAt = null;
  state.descendCandidateAt = null;
  state.repAccelPeak = 0;
}

/**
 * ヒステリシス + 最短維持時間 + 最短動作時間 + クールダウン + 補助加速度で1回判定
 */
function evaluateSquatAngle(angleDeg, now, isSimulation = false) {
  const downTh = CONFIG.DOWN_THRESHOLD_DEG;
  const upTh = CONFIG.UP_THRESHOLD_DEG;

  if (state.repPhase === 'IDLE') {
    if (angleDeg <= upTh + 4) {
      // 立位付近に戻ったら開始時刻をリセット
      state.motionStartAt = null;
      state.descendCandidateAt = null;
      state.repAccelPeak = 0;
    } else if (state.motionStartAt === null) {
      // 傾き始めた時刻を記録
      state.motionStartAt = now;
      state.repAccelPeak = state.lastAccelMag;
    }

    if (angleDeg >= downTh) {
      if (state.descendCandidateAt === null) {
        state.descendCandidateAt = now;
      } else if (now - state.descendCandidateAt >= CONFIG.MIN_HOLD_BOTTOM_MS) {
        state.repPhase = 'DESCENDED';
        renderPhaseUI();
      }
    } else {
      state.descendCandidateAt = null;
    }
    return;
  }

  // DESCENDED 状態：戻り閾値以下に戻ったら1回判定
  if (angleDeg <= upTh) {
    const startTs = state.motionStartAt ?? (state.descendCandidateAt ?? now);
    const repDuration = now - startTs;
    const sinceLastCount = now - state.lastCountAt;

    const passDuration = repDuration >= CONFIG.MIN_REP_DURATION_MS;
    const passCooldown = sinceLastCount >= CONFIG.MIN_COOLDOWN_MS;
    const hasFreshMotion = state.lastMotionAt > 0 && now - state.lastMotionAt < 1500;
    const needAccel = !isSimulation && state.store.settings.useAccelFilter && hasFreshMotion;
    const passAccel = !needAccel || state.repAccelPeak >= CONFIG.MIN_REP_ACCEL_PEAK;

    if (passDuration && passCooldown && passAccel) {
      state.lastCountAt = now;
      incrementRep(isSimulation ? 'シミュレーション' : 'センサー');
    } else if (!passAccel && hasFreshMotion) {
      // 短い揺れや傾けだけの動作はリセットして誤カウントを防ぐ
      showAlert('動きが小さいためカウントを見送りました（誤検知防止）。');
    }
    resetRepStateMachine();
    renderPhaseUI();
  }
}

// =========================================================================
// カウント操作
// =========================================================================
function incrementRep(reason = 'manual') {
  state.sessionReps += 1;
  const kcalPerRep = getKcalPerRep();
  addTodayRecord(1, kcalPerRep);

  const target = getTarget();
  const reachedJustNow = !state.goalReachedForSession && state.sessionReps === target;

  if (reachedJustNow) {
    state.goalReachedForSession = true;
    playGoalFanfare();
    vibrate([90, 60, 90, 60, 180]);
  } else {
    playCountBeep();
    vibrate(55);
  }

  triggerCountPulse();
  renderCounter();
  renderTodayBanner();
  renderHistory();
  if (reason === 'manual' && state.sessionReps === 1) {
    // テスト手動確認用メッセージは出さない（静かに動作）
  }
}

function undoLastRep() {
  if (state.sessionReps <= 0) return;
  state.sessionReps -= 1;
  addTodayRecord(-1, -getKcalPerRep());
  if (state.sessionReps < getTarget()) {
    state.goalReachedForSession = false;
  }
  renderCounter();
  renderTodayBanner();
  renderHistory();
}

function resetSessionOnly() {
  if (state.sessionReps === 0) return;
  const ok = window.confirm(
    '今回のセット表示を 0 回にリセットしますか？\n※「今日の合計」および履歴の記録は削除されません。記録を消したい場合は「記録」タブから削除してください。'
  );
  if (!ok) return;
  state.sessionReps = 0;
  state.goalReachedForSession = false;
  resetRepStateMachine();
  renderCounter();
}

function triggerCountPulse() {
  dom.counterCard.classList.remove('is-pulse');
  // 再発火のためにリフロー
  void dom.counterCard.offsetWidth;
  dom.counterCard.classList.add('is-pulse');
  clearTimeout(state.pulseTimerId);
  state.pulseTimerId = setTimeout(() => {
    dom.counterCard.classList.remove('is-pulse');
  }, 280);
}

function getTarget() {
  const val = parseInt(state.store.settings.target, 10);
  if (!Number.isFinite(val) || val < 1) return CONFIG.DEFAULT_TARGET;
  return clamp(val, 1, CONFIG.MAX_TARGET);
}

// =========================================================================
// 計測ライフサイクル
// =========================================================================
function clearCountdown() {
  if (state.countdownTimerId !== null) {
    clearInterval(state.countdownTimerId);
    state.countdownTimerId = null;
  }
  state.countdownRemaining = 0;
}

async function handleStartPauseClick() {
  // ユーザー操作と同期してオーディオをアンロック
  unlockAudio();

  if (state.mode === 'idle' || state.mode === 'paused') {
    const resumingWithBase = state.mode === 'paused' && state.baselineVec !== null;
    // iOS Safari向けにユーザー操作から即座に許可要求
    const ok = await requestSensorPermission();
    await requestWakeLock();

    if (!ok && state.permissionState.startsWith('拒否')) {
      return;
    }

    if (resumingWithBase) {
      resetRepStateMachine();
      state.mode = 'running';
      renderAll();
      return;
    }

    // 準備カウントダウン後に基準角度を取得
    startWithCalibration(state.store.settings.delayEnabled);
    return;
  }

  if (state.mode === 'countdown' || state.mode === 'calibrating') {
    clearCountdown();
    state.mode = 'idle';
    releaseWakeLock();
    renderAll();
    return;
  }

  if (state.mode === 'running') {
    state.mode = 'paused';
    resetRepStateMachine();
    releaseWakeLock();
    renderAll();
  }
}

function startWithCalibration(useDelay) {
  clearCountdown();
  state.calibSamples = [];
  resetRepStateMachine();

  if (!hasMotionSupport()) {
    // 非対応PC環境でもボタン挙動・ロック・Wake LockUIを試せるようにrunningへ遷移
    state.mode = 'running';
    showAlert('センサー非対応環境のため待機計測モードで開始しました。下のテスト操作や「手動 +1」で動作確認できます。');
    renderAll();
    return;
  }

  if (useDelay && CONFIG.START_DELAY_SECONDS > 0) {
    state.mode = 'countdown';
    state.countdownRemaining = CONFIG.START_DELAY_SECONDS;
    renderAll();
    const startCtx = state.store.settings.soundOn ? ensureAudioContext() : null;
    if (startCtx) playTone(startCtx, 520, 0, 0.06, 0.14, 'sine');

    state.countdownTimerId = setInterval(() => {
      state.countdownRemaining -= 1;
      if (state.countdownRemaining <= 0) {
        clearCountdown();
        beginCalibrationPhase();
      } else {
        if (state.store.settings.soundOn) {
          const tickCtx = ensureAudioContext();
          if (tickCtx) playTone(tickCtx, 520, 0, 0.06, 0.14, 'sine');
        }
        renderAll();
      }
    }, 1000);
  } else {
    beginCalibrationPhase();
  }
}

function beginCalibrationPhase() {
  state.mode = 'calibrating';
  state.calibSamples = [];
  state.calibStartAt = performance.now();
  renderAll();

  // 万一センサーイベントが全く届かない場合のタイムアウト保護
  setTimeout(() => {
    if (state.mode !== 'calibrating') return;
    if (state.calibSamples.length > 0 || state.gravityVec) {
      finishCalibration();
    } else {
      state.mode = 'paused';
      showAlert('センサーの値を取得できませんでした。HTTPS環境か、端末のモーション許可・PCテスト機能をご確認ください。', true);
      renderAll();
    }
  }, 2600);
}

function handleFinishClick() {
  clearCountdown();
  state.mode = 'idle';
  resetRepStateMachine();
  unlockScreen();
  releaseWakeLock();
  renderAll();
}

function handleRecalibrateClick() {
  unlockAudio();
  if (!hasMotionSupport()) {
    showAlert('センサー非対応環境のため基準姿勢は再設定できません。');
    return;
  }
  state.baselineVec = null;
  state.currentAngleDeg = null;
  startWithCalibration(true);
}

// =========================================================================
// ポケット誤操作防止ロック（スライド解除 ＆ 長押し解除）
// =========================================================================
function lockScreen() {
  state.isLocked = true;
  document.body.classList.add('is-locked');
  dom.lockOverlay.hidden = false;
  resetSlideKnob();
  resetHoldUnlock();
  renderLockOverlay();
}

function unlockScreen() {
  state.isLocked = false;
  document.body.classList.remove('is-locked');
  dom.lockOverlay.hidden = true;
  resetSlideKnob();
  resetHoldUnlock();
}

let slideDrag = null;

function getSlideMaxOffset() {
  const trackW = dom.slideUnlockTrack.clientWidth;
  const knobW = dom.slideUnlockKnob.offsetWidth || 54;
  return Math.max(1, trackW - knobW - 10);
}

function resetSlideKnob() {
  dom.slideUnlockKnob.style.transition = 'transform 0.2s ease';
  dom.slideUnlockFill.style.transition = 'width 0.2s ease';
  dom.slideUnlockKnob.style.transform = 'translateX(0px)';
  dom.slideUnlockFill.style.width = '0px';
  slideDrag = null;
}

function initSlideUnlock() {
  const knob = dom.slideUnlockKnob;
  knob.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    knob.setPointerCapture(e.pointerId);
    knob.style.transition = 'none';
    dom.slideUnlockFill.style.transition = 'none';
    slideDrag = {
      pointerId: e.pointerId,
      startX: e.clientX,
      maxOffset: getSlideMaxOffset(),
      currentOffset: 0
    };
  });

  knob.addEventListener('pointermove', (e) => {
    if (!slideDrag || e.pointerId !== slideDrag.pointerId) return;
    const dx = e.clientX - slideDrag.startX;
    const offset = clamp(dx, 0, slideDrag.maxOffset);
    slideDrag.currentOffset = offset;
    knob.style.transform = `translateX(${offset}px)`;
    dom.slideUnlockFill.style.width = `${offset + 32}px`;

    if (offset >= slideDrag.maxOffset * CONFIG.SLIDE_UNLOCK_RATIO) {
      vibrate(35);
      unlockScreen();
    }
  });

  const endHandler = (e) => {
    if (!slideDrag || e.pointerId !== slideDrag.pointerId) return;
    if (slideDrag.currentOffset >= slideDrag.maxOffset * CONFIG.SLIDE_UNLOCK_RATIO) {
      unlockScreen();
    } else {
      resetSlideKnob();
    }
  };
  knob.addEventListener('pointerup', endHandler);
  knob.addEventListener('pointercancel', endHandler);
}

function resetHoldUnlock() {
  if (state.holdUnlockTimerId !== null) {
    clearTimeout(state.holdUnlockTimerId);
    state.holdUnlockTimerId = null;
  }
  if (state.holdUnlockRafId !== null) {
    cancelAnimationFrame(state.holdUnlockRafId);
    state.holdUnlockRafId = null;
  }
  dom.holdUnlockFill.style.width = '0%';
}

function initHoldUnlock() {
  const btn = dom.holdUnlockBtn;
  const startHold = (e) => {
    e.preventDefault();
    resetHoldUnlock();
    state.holdUnlockStartAt = performance.now();

    const tick = () => {
      const elapsed = performance.now() - state.holdUnlockStartAt;
      const pct = clamp((elapsed / CONFIG.HOLD_UNLOCK_MS) * 100, 0, 100);
      dom.holdUnlockFill.style.width = `${pct}%`;
      if (pct < 100 && state.holdUnlockTimerId !== null) {
        state.holdUnlockRafId = requestAnimationFrame(tick);
      }
    };

    state.holdUnlockTimerId = setTimeout(() => {
      vibrate(35);
      unlockScreen();
    }, CONFIG.HOLD_UNLOCK_MS);
    state.holdUnlockRafId = requestAnimationFrame(tick);
  };

  btn.addEventListener('pointerdown', startHold);
  btn.addEventListener('pointerup', resetHoldUnlock);
  btn.addEventListener('pointerleave', resetHoldUnlock);
  btn.addEventListener('pointercancel', resetHoldUnlock);
}

// =========================================================================
// 擬似傾きシミュレーター（PC動作確認用）
// =========================================================================
function handleSimSliderInput() {
  const angle = Number(dom.simAngleSlider.value);
  dom.simAngleValue.textContent = `${angle}°`;
  state.source = 'sim';
  state.currentAngleDeg = angle;
  state.smoothedAngleDeg = angle;
  evaluateSquatAngle(angle, performance.now(), true);
  renderAngleUI();
  renderDiagnostics();
}

function runAutoSimRep() {
  if (state.simTimerId !== null) {
    clearInterval(state.simTimerId);
    state.simTimerId = null;
  }
  unlockAudio();
  const steps = [0, 10, 22, 36, 49, 58, 62, 58, 48, 35, 24, 14, 5, 0];
  let idx = 0;
  state.simTimerId = setInterval(() => {
    const val = steps[idx];
    dom.simAngleSlider.value = String(val);
    handleSimSliderInput();
    idx += 1;
    if (idx >= steps.length) {
      clearInterval(state.simTimerId);
      state.simTimerId = null;
    }
  }, 110);
}

// =========================================================================
// アラート表示
// =========================================================================
function showAlert(message, isError = false) {
  dom.inlineAlert.textContent = message;
  dom.inlineAlert.classList.toggle('is-error', isError);
  dom.inlineAlert.hidden = false;
  clearTimeout(state.alertTimerId);
  state.alertTimerId = setTimeout(() => {
    dom.inlineAlert.hidden = true;
  }, 6000);
}

// =========================================================================
// 描画関数
// =========================================================================
function renderAll() {
  renderSoundUI();
  renderTodayBanner();
  renderSensorChip();
  renderWakeLockChip();
  renderPhaseUI();
  renderCounter();
  renderAngleUI();
  renderSettingsUI();
  renderHistory();
  renderDiagnostics();
  renderLockOverlay();
}

function renderSoundUI() {
  const on = Boolean(state.store.settings.soundOn);
  dom.headerSoundBtn.setAttribute('aria-pressed', String(on));
  dom.headerSoundIcon.textContent = on ? '🔊' : '🔇';
  dom.headerSoundLabel.textContent = on ? '音ON' : '音OFF';
  dom.soundToggle.checked = on;
}

function renderTodayBanner() {
  const todayKey = getTodayKey();
  const today = getTodayEntry();
  dom.todayDateLabel.textContent = formatDateLabel(todayKey);
  dom.todayRepsValue.textContent = String(today.reps);
  dom.todayKcalValue.textContent = today.kcal.toFixed(1);
}

function renderSensorChip() {
  dom.sensorChip.className = 'chip';
  if (state.mode === 'running' && state.source !== '-') {
    dom.sensorChip.classList.add('chip-ok');
    dom.sensorChipText.textContent =
      state.source === 'orientation'
        ? 'センサー: 稼働（傾き）'
        : state.source === 'motion'
          ? 'センサー: 稼働（加速度）'
          : 'センサー: テスト中';
  } else if (state.mode === 'calibrating' || state.mode === 'countdown') {
    dom.sensorChip.classList.add('chip-warn');
    dom.sensorChipText.textContent = 'センサー: 準備中';
  } else if (!hasMotionSupport()) {
    dom.sensorChip.classList.add('chip-warn');
    dom.sensorChipText.textContent = 'センサー: 非対応（テスト可）';
  } else if (state.permissionState.startsWith('拒否')) {
    dom.sensorChip.classList.add('chip-err');
    dom.sensorChipText.textContent = 'センサー: 未許可';
  } else {
    dom.sensorChip.classList.add('chip-neutral');
    dom.sensorChipText.textContent = 'センサー: 待機';
  }
}

function renderWakeLockChip() {
  dom.wakeLockChip.className = 'chip';
  if (state.wakeLock) {
    dom.wakeLockChip.classList.add('chip-ok');
    dom.wakeLockChipText.textContent = 'スリープ防止: ON';
  } else if (!state.wakeLockSupported) {
    dom.wakeLockChip.classList.add('chip-warn');
    dom.wakeLockChipText.textContent = 'スリープ防止: 非対応';
  } else if (state.wakeLockStatusText === '取得失敗') {
    dom.wakeLockChip.classList.add('chip-err');
    dom.wakeLockChipText.textContent = 'スリープ防止: 取得失敗';
  } else {
    dom.wakeLockChip.classList.add('chip-neutral');
    dom.wakeLockChipText.textContent = `スリープ防止: ${state.wakeLockStatusText}`;
  }
  dom.lockWakeStatus.textContent = state.wakeLock
    ? 'スリープ防止 ON'
    : `スリープ防止 ${state.wakeLockStatusText}`;
}

function renderPhaseUI() {
  const badge = dom.phaseBadge;
  badge.className = 'phase-badge';

  let text = '待機中';
  if (state.mode === 'countdown') {
    badge.classList.add('is-countdown');
    text = `準備中（あと ${state.countdownRemaining} 秒）`;
    dom.countdownNotice.hidden = false;
    dom.countdownNotice.textContent = `ポケットに入れて立位で待機（${state.countdownRemaining}）`;
  } else if (state.mode === 'calibrating') {
    badge.classList.add('is-countdown');
    text = '立位の基準を合わせ中…';
    dom.countdownNotice.hidden = false;
    dom.countdownNotice.textContent = 'まっすぐ立ったままキープ';
  } else if (state.mode === 'running') {
    dom.countdownNotice.hidden = true;
    if (state.repPhase === 'DESCENDED') {
      badge.classList.add('is-down');
      text = 'しゃがみ検知！戻すと +1';
    } else if (state.sessionReps >= getTarget()) {
      badge.classList.add('is-goal');
      text = '目標達成！継続できます';
    } else {
      badge.classList.add('is-active');
      text = '計測中（立位）';
    }
  } else if (state.mode === 'paused') {
    dom.countdownNotice.hidden = true;
    text = '一時停止中';
  } else {
    dom.countdownNotice.hidden = true;
    text = state.sessionReps >= getTarget() ? '目標達成' : '待機中';
    if (state.sessionReps >= getTarget()) badge.classList.add('is-goal');
  }
  badge.textContent = text;

  // ボタン文言・表示切り替え
  if (state.mode === 'idle') {
    dom.startPauseBtn.textContent = '計測開始';
    dom.finishBtn.hidden = true;
    dom.recalibrateBtn.hidden = true;
  } else if (state.mode === 'countdown' || state.mode === 'calibrating') {
    dom.startPauseBtn.textContent = 'キャンセル';
    dom.finishBtn.hidden = true;
    dom.recalibrateBtn.hidden = true;
  } else if (state.mode === 'running') {
    dom.startPauseBtn.textContent = '一時停止';
    dom.finishBtn.hidden = false;
    dom.recalibrateBtn.hidden = false;
  } else if (state.mode === 'paused') {
    dom.startPauseBtn.textContent = '計測を再開';
    dom.finishBtn.hidden = false;
    dom.recalibrateBtn.hidden = false;
  }

  dom.lockScreenBtn.disabled = !(state.mode === 'running' || state.mode === 'countdown' || state.mode === 'calibrating');
  renderSensorChip();
}

function renderCounter() {
  const target = getTarget();
  const reps = state.sessionReps;
  const kcal = reps * getKcalPerRep();
  const ratio = clamp(reps / target, 0, 1);
  const offset = CONFIG.RING_CIRCUMFERENCE * (1 - ratio);

  dom.sessionRepsDisplay.textContent = String(reps);
  dom.targetDisplay.textContent = String(target);
  dom.sessionKcalDisplay.textContent = kcal.toFixed(1);
  dom.progressRingFill.style.strokeDasharray = String(CONFIG.RING_CIRCUMFERENCE);
  dom.progressRingFill.style.strokeDashoffset = String(offset);

  const isGoal = reps >= target;
  dom.counterCard.classList.toggle('is-goal', isGoal);
  dom.remainingText.textContent = isGoal
    ? '目標達成！おつかれさまです'
    : `あと ${target - reps} 回`;

  dom.undoBtn.disabled = reps <= 0;
  dom.resetSessionBtn.disabled = reps <= 0;

  if (state.isLocked) {
    renderLockOverlay();
  }
}

function renderAngleUI() {
  const angle = state.currentAngleDeg;
  const maxMeter = 90;

  // 閾値マーカー位置を更新（CONFIG変更時に自動反映）
  const upPct = clamp((CONFIG.UP_THRESHOLD_DEG / maxMeter) * 100, 0, 100);
  const downPct = clamp((CONFIG.DOWN_THRESHOLD_DEG / maxMeter) * 100, 0, 100);
  dom.upThresholdMarker.style.left = `${upPct}%`;
  dom.downThresholdMarker.style.left = `${downPct}%`;
  dom.upThresholdText.textContent = `戻り ${CONFIG.UP_THRESHOLD_DEG}°`;
  dom.downThresholdText.textContent = `しゃがみ ${CONFIG.DOWN_THRESHOLD_DEG}°`;

  if (angle === null) {
    dom.currentAngleDisplay.textContent = '--';
    dom.tiltBarFill.style.width = '0%';
    dom.tiltStateLabel.textContent = '未計測';
    dom.lockAngleDisplay.textContent = '--';
    return;
  }

  const rounded = Math.round(angle);
  dom.currentAngleDisplay.textContent = String(rounded);
  dom.lockAngleDisplay.textContent = String(rounded);
  dom.tiltBarFill.style.width = `${clamp((angle / maxMeter) * 100, 0, 100)}%`;

  if (state.repPhase === 'DESCENDED') {
    dom.tiltStateLabel.textContent = 'しゃがみ中（戻してカウント）';
  } else if (angle >= CONFIG.DOWN_THRESHOLD_DEG) {
    dom.tiltStateLabel.textContent = '判定角に到達';
  } else if (angle <= CONFIG.UP_THRESHOLD_DEG) {
    dom.tiltStateLabel.textContent = '立位付近';
  } else {
    dom.tiltStateLabel.textContent = '動作中';
  }
}

function renderSettingsUI() {
  const target = getTarget();
  dom.targetInput.value = String(target);
  dom.presetBtns.forEach((btn) => {
    btn.classList.toggle('is-selected', Number(btn.dataset.target) === target);
  });

  dom.weightInput.value = state.store.settings.weightKg ?? '';
  dom.delayToggle.checked = Boolean(state.store.settings.delayEnabled);
  dom.autoLockToggle.checked = Boolean(state.store.settings.autoLock);
  dom.accelFilterToggle.checked = Boolean(state.store.settings.useAccelFilter);
}

function renderHistory() {
  const keys = Object.keys(state.store.history)
    .filter((k) => state.store.history[k] && Number(state.store.history[k].reps) > 0)
    .sort((a, b) => (a < b ? 1 : -1));

  let totalReps = 0;
  let totalKcal = 0;
  keys.forEach((k) => {
    totalReps += Number(state.store.history[k].reps) || 0;
    totalKcal += Number(state.store.history[k].kcal) || 0;
  });

  dom.totalDaysDisplay.textContent = String(keys.length);
  dom.totalRepsDisplay.textContent = String(totalReps);
  dom.totalKcalDisplay.textContent = totalKcal.toFixed(1);
  dom.clearAllHistoryBtn.disabled = keys.length === 0;

  dom.historyList.innerHTML = '';
  if (keys.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'empty-state';
    empty.textContent = 'まだ記録がありません。計測タブでスクワットを始めましょう。';
    dom.historyList.appendChild(empty);
    return;
  }

  const todayKey = getTodayKey();
  keys.forEach((dateKey) => {
    const entry = state.store.history[dateKey];
    const row = document.createElement('div');
    row.className = 'history-item';

    const main = document.createElement('div');
    main.className = 'history-item-main';

    const dateEl = document.createElement('div');
    dateEl.className = 'history-date';
    dateEl.textContent = formatDateLabel(dateKey) + (dateKey === todayKey ? '・今日' : '');

    const statsEl = document.createElement('div');
    statsEl.className = 'history-stats';
    const repsStrong = document.createElement('strong');
    repsStrong.textContent = `${entry.reps} 回`;
    statsEl.appendChild(repsStrong);
    statsEl.appendChild(document.createTextNode(` ／ ${Number(entry.kcal || 0).toFixed(1)} kcal（目安）`));

    main.appendChild(dateEl);
    main.appendChild(statsEl);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'history-delete-btn';
    delBtn.textContent = '削除';
    delBtn.setAttribute('aria-label', `${formatDateLabel(dateKey)} の記録を削除`);
    delBtn.addEventListener('click', () => {
      if (!window.confirm(`${formatDateLabel(dateKey)} の記録（${entry.reps}回）を削除しますか？`)) return;
      delete state.store.history[dateKey];
      saveStore();
      renderTodayBanner();
      renderHistory();
    });

    row.appendChild(main);
    row.appendChild(delBtn);
    dom.historyList.appendChild(row);
  });
}

function renderDiagnostics() {
  dom.diagSource.textContent = state.source;
  dom.diagAngle.textContent = state.currentAngleDeg === null ? '-' : `${state.currentAngleDeg.toFixed(1)}°`;
  dom.diagState.textContent = state.repPhase;
  dom.diagAccel.textContent = `${state.repAccelPeak.toFixed(2)} m/s²`;
  dom.diagPerm.textContent = state.permissionState;
  dom.diagWake.textContent = state.wakeLock ? 'ON' : state.wakeLockStatusText;
}

function renderLockOverlay() {
  if (!state.isLocked) return;
  const target = getTarget();
  const reps = state.sessionReps;
  dom.lockCountDisplay.textContent = String(reps);
  dom.lockTargetDisplay.textContent = String(target);
  dom.lockKcalDisplay.textContent = (reps * getKcalPerRep()).toFixed(1);
  dom.lockAngleDisplay.textContent = state.currentAngleDeg === null ? '--' : String(Math.round(state.currentAngleDeg));

  if (state.mode === 'countdown') {
    dom.lockPhaseText.textContent = `準備中… あと ${state.countdownRemaining} 秒`;
  } else if (state.mode === 'calibrating') {
    dom.lockPhaseText.textContent = '立位の基準を合わせ中…';
  } else if (state.repPhase === 'DESCENDED') {
    dom.lockPhaseText.textContent = 'しゃがみ検知！戻すと +1';
  } else if (reps >= target) {
    dom.lockPhaseText.textContent = '🎉 目標達成！';
  } else {
    dom.lockPhaseText.textContent = '計測中';
  }
}

// =========================================================================
// タブ切り替え・イベント登録
// =========================================================================
function switchTab(tabName) {
  state.activeTab = tabName;
  dom.tabBtns.forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  Object.entries(dom.tabPanels).forEach(([key, panel]) => {
    const active = key === tabName;
    panel.hidden = !active;
    panel.classList.toggle('is-active', active);
  });
  if (tabName === 'history') {
    renderHistory();
  }
}

function bindEvents() {
  // タブ
  dom.tabBtns.forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // ヘッダー音ON/OFF
  dom.headerSoundBtn.addEventListener('click', () => {
    const next = !state.store.settings.soundOn;
    state.store.settings.soundOn = next;
    saveStore();
    renderSoundUI();
    if (next) {
      unlockAudio();
      playCountBeep(true);
    }
  });

  // メインボタン
  dom.startPauseBtn.addEventListener('click', handleStartPauseClick);
  dom.finishBtn.addEventListener('click', handleFinishClick);
  dom.recalibrateBtn.addEventListener('click', handleRecalibrateClick);
  dom.lockScreenBtn.addEventListener('click', lockScreen);
  dom.undoBtn.addEventListener('click', undoLastRep);
  dom.resetSessionBtn.addEventListener('click', resetSessionOnly);

  // 目標プリセット
  dom.presetBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextTarget = clamp(Number(btn.dataset.target), 1, CONFIG.MAX_TARGET);
      state.store.settings.target = nextTarget;
      state.goalReachedForSession = state.sessionReps >= nextTarget;
      saveStore();
      renderSettingsUI();
      renderCounter();
      renderPhaseUI();
    });
  });

  dom.targetInput.addEventListener('change', () => {
    const raw = parseInt(dom.targetInput.value, 10);
    const nextTarget = Number.isFinite(raw) ? clamp(raw, 1, CONFIG.MAX_TARGET) : CONFIG.DEFAULT_TARGET;
    state.store.settings.target = nextTarget;
    state.goalReachedForSession = state.sessionReps >= nextTarget;
    saveStore();
    renderSettingsUI();
    renderCounter();
    renderPhaseUI();
  });

  // 体重
  dom.weightInput.addEventListener('input', () => {
    const val = dom.weightInput.value.trim();
    state.store.settings.weightKg = val;
    saveStore();
    renderCounter();
  });

  dom.clearWeightBtn.addEventListener('click', () => {
    state.store.settings.weightKg = '';
    dom.weightInput.value = '';
    saveStore();
    renderCounter();
  });

  // トグル
  dom.soundToggle.addEventListener('change', () => {
    state.store.settings.soundOn = dom.soundToggle.checked;
    saveStore();
    renderSoundUI();
    if (dom.soundToggle.checked) {
      unlockAudio();
      playCountBeep(true);
    }
  });

  dom.testBeepBtn.addEventListener('click', () => {
    unlockAudio();
    playCountBeep(true);
  });

  dom.testFanfareBtn.addEventListener('click', () => {
    unlockAudio();
    playGoalFanfare(true);
  });

  dom.delayToggle.addEventListener('change', () => {
    state.store.settings.delayEnabled = dom.delayToggle.checked;
    saveStore();
  });

  dom.autoLockToggle.addEventListener('change', () => {
    state.store.settings.autoLock = dom.autoLockToggle.checked;
    saveStore();
  });

  dom.accelFilterToggle.addEventListener('change', () => {
    state.store.settings.useAccelFilter = dom.accelFilterToggle.checked;
    saveStore();
  });

  // テスト・許可
  dom.requestPermissionBtn.addEventListener('click', () => {
    unlockAudio();
    requestSensorPermission();
  });

  dom.manualCountBtn.addEventListener('click', () => {
    unlockAudio();
    incrementRep('manual');
  });

  dom.simAngleSlider.addEventListener('input', handleSimSliderInput);
  dom.simAutoRepBtn.addEventListener('click', runAutoSimRep);

  // 全履歴削除
  dom.clearAllHistoryBtn.addEventListener('click', () => {
    if (!window.confirm('保存されているすべての日付の記録を削除しますか？\nこの操作は取り消せません。')) return;
    state.store.history = {};
    saveStore();
    renderTodayBanner();
    renderHistory();
  });

  // ロック解除操作
  initSlideUnlock();
  initHoldUnlock();
}

// =========================================================================
// Service Worker 登録（PWA対応・HTTPS/localhostのみ）
// =========================================================================
function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const isSecure = window.location.protocol === 'https:' || window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
  if (!isSecure) return;

  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {
      // 登録失敗してもアプリ本体の動作に影響しない
    });
  });
}

// =========================================================================
// 初期化
// =========================================================================
function init() {
  bindEvents();
  renderAll();
  registerServiceWorker();
}

init();
