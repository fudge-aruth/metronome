import { SILENT_VIDEO } from './wakevideo.js';

const MIN_BPM = 30;
const MAX_BPM = 240;

const SOUNDS = [
  { id: 'click', label: 'Click' },
  { id: 'wood', label: 'Wood' },
  { id: 'beep', label: 'Beep' },
  { id: 'cowbell', label: 'Cowbell' },
  { id: 'low', label: 'Low' },
];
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
  sounds: $('sounds'), beats: $('beats'), autostop: $('autostop'),
};

// ---------- settings ----------

const settings = Object.assign(
  { bpm: 80, sound: 'click', beats: 4, autostop: 30 },
  loadSettings(),
);
settings.bpm = clampBpm(settings.bpm);
if (!SOUNDS.some((s) => s.id === settings.sound)) settings.sound = 'click';
if (!BEATS.includes(settings.beats)) settings.beats = 4;
if (!AUTOSTOP.some((a) => a.id === settings.autostop)) settings.autostop = 30;

function loadSettings() {
  try { return JSON.parse(localStorage.getItem('metronome')) || {}; } catch { return {}; }
}
function saveSettings() {
  try { localStorage.setItem('metronome', JSON.stringify(settings)); } catch { /* private mode */ }
}
function clampBpm(n) {
  return Math.min(MAX_BPM, Math.max(MIN_BPM, Math.round(Number(n) || 80)));
}

// ---------- audio ----------

let ctx = null;
let noise = null;
let master = null;

function audio() {
  if (!ctx) {
    // Ask iOS to treat this as media playback so the ringer switch doesn't mute it.
    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch { /* unsupported */ }
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    noise = ctx.createBuffer(1, ctx.sampleRate * 0.05, ctx.sampleRate);
    const data = noise.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  }
  if (!master) {
    master = ctx.createGain();
    master.connect(ctx.destination);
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
  return osc;
}

function playSound(id, time, accent) {
  const vol = accent ? 1 : 0.65;
  switch (id) {
    case 'wood': {
      const osc = tone('triangle', accent ? 1150 : 860, time, vol, 0.07);
      osc.frequency.exponentialRampToValueAtTime(accent ? 900 : 700, time + 0.05);
      break;
    }
    case 'beep':
      tone('sine', accent ? 1320 : 880, time, vol * 0.9, 0.09);
      break;
    case 'cowbell': {
      const k = accent ? 1.2 : 1;
      const band = ctx.createBiquadFilter();
      band.type = 'bandpass';
      band.frequency.value = 800 * k;
      band.connect(envelope(time, vol * 0.8, 0.3));
      for (const f of [540, 800]) {
        const osc = ctx.createOscillator();
        osc.type = 'square';
        osc.frequency.value = f * k;
        osc.connect(band);
        osc.start(time);
        osc.stop(time + 0.32);
      }
      break;
    }
    case 'low':
      tone('triangle', accent ? 587 : 440, time, vol, 0.12);
      break;
    default: { // click
      const src = ctx.createBufferSource();
      src.buffer = noise;
      const band = ctx.createBiquadFilter();
      band.type = 'bandpass';
      band.frequency.value = accent ? 4200 : 2800;
      band.Q.value = 1.5;
      src.connect(band);
      band.connect(envelope(time, vol * 1.6, 0.03));
      src.start(time);
      tone('square', accent ? 2000 : 1500, time, vol * 0.25, 0.02);
    }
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
    playSound(settings.sound, nextBeatTime, settings.beats > 1 && beat === 0);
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
  if (document.hidden) stop();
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
}

el.toggle.addEventListener('click', () => (playing ? stop() : start()));
el.slider.addEventListener('input', () => setBpm(el.slider.value));
document.querySelectorAll('[data-step]').forEach((b) => {
  b.addEventListener('click', () => setBpm(settings.bpm + Number(b.dataset.step)));
});

chips(el.sounds, SOUNDS, 'sound', async (id) => {
  if (playing) return; // the next beat already uses the new sound
  // Play a sample so the choice can be heard.
  try {
    audio();
    if (ctx.state !== 'running') await ctx.resume();
    playSound(id, ctx.currentTime + 0.03, true);
    playSound(id, ctx.currentTime + 0.43, false);
  } catch { /* no sample */ }
});
chips(el.beats, BEATS.map((n) => ({ id: n, label: String(n) })), 'beats', () => {
  beatIndex = 0;
  renderDots();
});
chips(el.autostop, AUTOSTOP, 'autostop', () => renderStatus());

renderBpm();
renderDots();
renderToggle();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
