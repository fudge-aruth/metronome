import { SILENT_VIDEO } from './wakevideo.js';

const MIN_BPM = 30;
const MAX_BPM = 240;

// The volume bar runs in even loudness steps. 0 to DEFAULT_VOLUME raises the
// click's gain from -6 dB to +24 dB, where it already fills the phone's whole
// output range. Pushing the click harder than that only makes it crackle, so
// the boost zone above adds a clean tone behind the click instead, growing
// louder and longer towards the top of the bar.
const VOLUME_MIN_DB = -6;
const VOLUME_MAX_DB = 24;
const DEFAULT_VOLUME = 60;
const MAX_GAIN = 10 ** (VOLUME_MAX_DB / 20);

// The pitch bar moves in tenths of an octave around the first click this app
// shipped with: -25 is two and a half octaves below it, 15 one and a half above.
const PITCH_MIN = -25;
const PITCH_MAX = 15;
const DEFAULT_PITCH = -9;

const BEATS = [1, 2, 3, 4, 6];
const AUTOSTOP = [
  { id: 15, label: '15 min' },
  { id: 30, label: '30 min' },
  { id: 60, label: '1 hour' },
];

const $ = (id) => document.getElementById(id);
const el = {
  notice: $('notice'), arm: $('arm'), weight: $('weight'), dots: $('dots'), bpm: $('bpm'), slider: $('slider'),
  toggle: $('toggle'), status: $('status'),
  volume: $('volume'), pitch: $('pitch'), beats: $('beats'), autostop: $('autostop'),
};

// ---------- settings ----------

const STORE = 'metronome-2'; // bumped when the volume scale changed
const API = 'api/settings';   // shared settings, the same for everyone

const settings = { bpm: 80, volume: DEFAULT_VOLUME, pitch: DEFAULT_PITCH, beats: 4, autostop: 30 };
adopt(loadSettings());

// Copy known settings from a saved or shared copy, keeping every value in range.
function adopt(from) {
  for (const key of Object.keys(settings)) {
    if (from && from[key] !== undefined) settings[key] = from[key];
  }
  settings.bpm = clampBpm(settings.bpm);
  settings.volume = clampVolume(settings.volume);
  settings.pitch = clampPitch(settings.pitch);
  if (!BEATS.includes(settings.beats)) settings.beats = 4;
  if (!AUTOSTOP.some((a) => a.id === settings.autostop)) settings.autostop = 30;
}

function loadSettings() {
  try { return JSON.parse(localStorage.getItem(STORE)) || {}; } catch { return {}; }
}
function storeLocally() {
  try { localStorage.setItem(STORE, JSON.stringify(settings)); } catch { /* private mode */ }
}

// Every change is kept on this phone (so it works offline) and sent to the
// server, where it becomes the setting everyone gets the next time they open the app.
let edits = 0;
let pushTimer = 0;

function saveSettings() {
  storeLocally();
  edits++;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(pushSettings, 400);
}
function pushSettings() {
  clearTimeout(pushTimer);
  pushTimer = 0;
  fetch(API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(settings),
    keepalive: true,
  }).catch(() => {});
}
async function pullSettings() {
  if (pushTimer) return; // our own change is still on its way out
  const before = edits;
  try {
    const res = await fetch(API, { cache: 'no-store' });
    if (!res.ok) return;
    const shared = await res.json();
    if (!shared || before !== edits) return; // changed here while waiting
    adopt(shared);
    storeLocally();
    renderSettings();
  } catch { /* offline, or no server: keep this phone's copy */ }
}

function clampVolume(n) {
  n = Number(n);
  return Number.isFinite(n) ? Math.min(100, Math.max(0, Math.round(n))) : DEFAULT_VOLUME;
}
function clampPitch(n) {
  n = Number(n);
  return Number.isFinite(n) ? Math.min(PITCH_MAX, Math.max(PITCH_MIN, Math.round(n))) : DEFAULT_PITCH;
}
function volumeBoost() { // 0 below the boost zone, rising to 1 at the top
  return Math.max(0, (settings.volume - DEFAULT_VOLUME) / (100 - DEFAULT_VOLUME));
}
function volumeGain() {
  const level = Math.min(1, settings.volume / DEFAULT_VOLUME);
  return 10 ** ((VOLUME_MIN_DB + (VOLUME_MAX_DB - VOLUME_MIN_DB) * level) / 20);
}
function clampBpm(n) {
  return Math.min(MAX_BPM, Math.max(MIN_BPM, Math.round(Number(n) || 80)));
}

// ---------- audio ----------

let ctx = null;
let noise = null;
let master = null;
let limiter = null;
let boostBus = null; // the clean boost tone, kept out of the click's limiter
let ceiling = null;

function audio() {
  if (!ctx) {
    // Ask iOS to treat this as media playback so the ringer switch doesn't mute it.
    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch { /* unsupported */ }
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    noise = ctx.createBuffer(1, ctx.sampleRate * 0.12, ctx.sampleRate);
    const data = noise.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  }
  if (!limiter) {
    // Rounds off the peaks so loud settings get louder instead of crackling.
    const half = 32768;
    const curve = new Float32Array(2 * half + 1);
    for (let i = 0; i < curve.length; i++) curve[i] = Math.tanh((i / half - 1) * MAX_GAIN);
    limiter = ctx.createWaveShaper();
    limiter.curve = curve;
    // Everything meets here. Sound passes untouched up to 90% of full scale and
    // is eased in below 100% above that, so the output itself never clips.
    const soft = (y) => (Math.abs(y) <= 0.9 ? y : Math.sign(y) * (0.9 + 0.1 * Math.tanh((Math.abs(y) - 0.9) / 0.1)));
    const shape = new Float32Array(2 * half + 1);
    for (let i = 0; i < shape.length; i++) shape[i] = soft((i / half - 1) * 2);
    const shaper = ctx.createWaveShaper();
    shaper.curve = shape;
    shaper.connect(ctx.destination);
    ceiling = ctx.createGain();
    ceiling.gain.value = 0.5; // the curve above covers inputs from -2 to 2
    ceiling.connect(shaper);
    limiter.connect(ceiling);
  }
  if (!master) {
    master = ctx.createGain();
    master.gain.value = volumeGain() / MAX_GAIN;
    master.connect(limiter);
    boostBus = ctx.createGain();
    boostBus.connect(ceiling);
  }
  return ctx;
}

function envelope(time, peak, decay) {
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, time);
  g.gain.exponentialRampToValueAtTime(peak, time + 0.002);
  g.gain.exponentialRampToValueAtTime(0.0001, time + decay);
  g.connect(master);
  return g;
}

function tone(type, freq, time, peak, decay) {
  const osc = ctx.createOscillator();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, time);
  osc.connect(envelope(time, peak, decay));
  osc.start(time);
  osc.stop(time + decay + 0.02);
}

function playClick(time, accent) {
  const vol = accent ? 1 : 0.65;
  const pitch = 2 ** (settings.pitch / 10);
  const src = ctx.createBufferSource();
  src.buffer = noise;
  const band = ctx.createBiquadFilter();
  band.type = 'bandpass';
  band.frequency.value = (accent ? 4200 : 2800) * pitch;
  band.Q.value = 1.5;
  src.connect(band);
  band.connect(envelope(time, vol * 1.6, 0.03));
  src.start(time);
  tone('square', (accent ? 2000 : 1500) * pitch, time, vol * 0.25, 0.02);

  const boost = volumeBoost();
  if (boost > 0) {
    // A pure tone at the click's own pitch. It swells in just as the click
    // dies away, so the two never pile up into distortion.
    const peak = (accent ? 0.9 : 0.8) * Math.min(1, boost * 4) * 10 ** ((boost - 1) * 14 / 20);
    const hold = 0.008 + 0.06 * boost; // stays at full strength this long
    const length = hold + 0.04;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, time);
    g.gain.linearRampToValueAtTime(peak, time + 0.008);
    g.gain.setValueAtTime(peak, time + hold);
    g.gain.exponentialRampToValueAtTime(0.0001, time + length);
    g.connect(boostBus);
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.value = (accent ? 4200 : 2800) * pitch;
    osc.connect(g);
    osc.start(time);
    osc.stop(time + length + 0.02);
  }
}

// ---------- scheduler ----------

const LOOKAHEAD_MS = 25;
const SCHEDULE_AHEAD = 0.12; // seconds

let playing = false;
let schedulerId = 0;
let nextBeatTime = 0;
let beatIndex = 0;
let visualQueue = [];
let lastBeat = null; // the beat most recently heard
let swingSide = 1;
let rafId = 0;

const SWING_DEG = 28;

function schedule() {
  while (nextBeatTime < ctx.currentTime + SCHEDULE_AHEAD) {
    const beat = beatIndex % settings.beats;
    playClick(nextBeatTime, settings.beats > 1 && beat === 0);
    visualQueue.push({ beat, time: nextBeatTime, side: swingSide });
    swingSide = -swingSide;
    nextBeatTime += 60 / settings.bpm;
    beatIndex++;
  }
}

function draw() {
  const now = ctx.currentTime - (ctx.outputLatency || 0);
  while (visualQueue.length && visualQueue[0].time <= now) {
    lastBeat = visualQueue.shift();
    [...el.dots.children].forEach((dot, i) => dot.classList.toggle('on', i === lastBeat.beat));
  }
  // The pendulum reaches the far left or right exactly on each beat.
  if (lastBeat) {
    const next = visualQueue.length ? visualQueue[0].time : nextBeatTime;
    const progress = Math.min(1, (now - lastBeat.time) / (next - lastBeat.time));
    swing(SWING_DEG * lastBeat.side * Math.cos(Math.PI * progress));
  }
  rafId = requestAnimationFrame(draw);
}

function swing(deg) {
  el.arm.style.transform = `rotate(${deg.toFixed(2)}deg)`;
}

async function start() {
  if (playing) return;
  playing = true;
  showNotice('');
  renderToggle();
  try {
    audio();
    if (ctx.state !== 'running') await ctx.resume();
  } catch {
    playing = false;
    renderToggle();
    showNotice('Could not start the sound. Please tap Start again.');
    return;
  }
  if (!playing) return; // stopped while the audio was waking up
  beatIndex = 0;
  visualQueue = [];
  lastBeat = null;
  swingSide = 1;
  el.arm.classList.remove('resting');
  nextBeatTime = ctx.currentTime + 0.08;
  schedule();
  schedulerId = setInterval(schedule, LOOKAHEAD_MS);
  rafId = requestAnimationFrame(draw);
  keepAwake(true);
  touch();
  autoStopId = setInterval(checkAutoStop, 1000);
  renderStatus();
}

function stop(message = '') {
  if (!playing) return;
  playing = false;
  clearInterval(schedulerId);
  clearInterval(autoStopId);
  cancelAnimationFrame(rafId);
  visualQueue = [];
  el.arm.classList.add('resting');
  swing(0);
  [...el.dots.children].forEach((dot) => dot.classList.remove('on'));
  keepAwake(false);
  // Cut off any beat already queued, and let the phone's audio rest.
  if (master) { master.disconnect(); master = null; }
  if (boostBus) { boostBus.disconnect(); boostBus = null; }
  if (ctx) ctx.suspend().catch(() => {});
  renderToggle();
  renderStatus();
  showNotice(message);
}

// ---------- keep the screen on (only while playing) ----------

let sentinel = null;
let video = null;

// The Wake Lock API exists but does nothing in home-screen apps before iOS 18.4.
function wakeLockUnreliable() {
  const m = navigator.userAgent.match(/(?:iPhone|iPad|iPod).*? OS (\d+)_(\d+)/);
  if (!m) return false;
  const standalone = navigator.standalone === true
    || matchMedia('(display-mode: standalone)').matches;
  const version = Number(m[1]) + Number(m[2]) / 10;
  return standalone && version < 18.4;
}

function videoAwake(on) {
  if (on) {
    if (!video) {
      video = document.createElement('video');
      video.setAttribute('playsinline', '');
      video.loop = true;
      video.src = SILENT_VIDEO;
    }
    video.play().catch(() => {});
  } else if (video) {
    video.pause();
  }
}

async function keepAwake(on) {
  if (!on) {
    if (sentinel) { sentinel.release().catch(() => {}); sentinel = null; }
    videoAwake(false);
    return;
  }
  if (!('wakeLock' in navigator) || wakeLockUnreliable()) {
    videoAwake(true);
    return;
  }
  try {
    const lock = await navigator.wakeLock.request('screen');
    if (playing) sentinel = lock; else lock.release().catch(() => {});
  } catch {
    if (playing) videoAwake(true);
  }
}

// Leaving the app (or locking the phone) stops the metronome, so nothing
// keeps running or holding the screen on in the background.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    stop();
    if (pushTimer) pushSettings();
  } else {
    pullSettings();
  }
});
window.addEventListener('pagehide', () => stop());

// ---------- auto-stop ----------

let autoStopId = 0;
let lastTouch = Date.now();

function touch() {
  lastTouch = Date.now();
  if (playing) renderStatus();
}

function minutesLeft() {
  return Math.ceil((lastTouch + settings.autostop * 60000 - Date.now()) / 60000);
}

function checkAutoStop() {
  if (minutesLeft() <= 0) {
    const label = AUTOSTOP.find((a) => a.id === settings.autostop).label;
    stop(`Stopped by itself after ${label}. Tap Start to play again.`);
  } else {
    renderStatus();
  }
}

document.addEventListener('pointerdown', touch, true);
document.addEventListener('keydown', touch, true);

// ---------- UI ----------

function showNotice(text) {
  el.notice.textContent = text;
  el.notice.hidden = !text;
}

function renderToggle() {
  el.toggle.textContent = playing ? 'Stop' : 'Start';
  el.toggle.classList.toggle('playing', playing);
}

function renderStatus() {
  if (!playing) { el.status.textContent = ''; return; }
  const m = minutesLeft();
  el.status.textContent = `Stops by itself in ${m} ${m === 1 ? 'minute' : 'minutes'}`;
}

function renderBpm() {
  el.bpm.textContent = settings.bpm;
  el.slider.value = settings.bpm;
  // Like a real metronome: the weight sits lower on the arm for faster tempos.
  el.weight.style.top = `${4 + 62 * (settings.bpm - MIN_BPM) / (MAX_BPM - MIN_BPM)}%`;
}

function renderDots() {
  el.dots.replaceChildren(...Array.from({ length: settings.beats }, (_, i) => {
    const dot = document.createElement('i');
    if (i === 0 && settings.beats > 1) dot.className = 'first';
    return dot;
  }));
}

function setBpm(n) {
  settings.bpm = clampBpm(n);
  renderBpm();
  saveSettings();
}

function chips(container, options, key, onPick) {
  const render = () => {
    container.replaceChildren(...options.map((opt) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = opt.label;
      b.setAttribute('aria-pressed', String(settings[key] === opt.id));
      b.addEventListener('click', () => {
        settings[key] = opt.id;
        saveSettings();
        render();
        if (onPick) onPick(opt.id);
      });
      return b;
    }));
  };
  render();
  return render;
}

el.toggle.addEventListener('click', () => (playing ? stop() : start()));
el.slider.addEventListener('input', () => setBpm(el.slider.value));
document.querySelectorAll('[data-step]').forEach((b) => {
  b.addEventListener('click', () => setBpm(settings.bpm + Number(b.dataset.step)));
});

el.volume.addEventListener('input', () => {
  settings.volume = clampVolume(el.volume.value);
  saveSettings();
  if (master) master.gain.value = volumeGain() / MAX_GAIN;
});
el.pitch.addEventListener('input', () => {
  settings.pitch = clampPitch(el.pitch.value);
  saveSettings();
});
el.volume.addEventListener('change', sample);
el.pitch.addEventListener('change', sample);

// Play two clicks so a new volume or pitch can be heard.
async function sample() {
  if (playing) return; // the beat already uses the new setting
  try {
    audio();
    if (ctx.state !== 'running') await ctx.resume();
    playClick(ctx.currentTime + 0.03, true);
    playClick(ctx.currentTime + 0.43, false);
  } catch { /* no sample */ }
}
const renderBeats = chips(el.beats, BEATS.map((n) => ({ id: n, label: String(n) })), 'beats', () => {
  beatIndex = 0;
  renderDots();
});
const renderAutostop = chips(el.autostop, AUTOSTOP, 'autostop', () => renderStatus());

function renderSettings() {
  el.volume.value = settings.volume;
  el.pitch.value = settings.pitch;
  if (master) master.gain.value = volumeGain() / MAX_GAIN;
  renderBpm();
  renderDots();
  renderBeats();
  renderAutostop();
  renderStatus();
}

renderSettings();
renderToggle();
pullSettings();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
