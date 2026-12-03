// Shared metronome settings: one copy for everyone, kept in Redis.
//   GET  /api/settings  -> the saved settings, or null if none yet
//   POST /api/settings  -> save new settings
//
// Uses the Upstash Redis REST API, so there is nothing to install. Vercel sets
// the two environment variables when a Redis store is connected to the project.
const REDIS_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const KEY = 'metronome:settings';

// Whole numbers only, each within the range the app itself allows.
const RANGES = {
  bpm: [30, 240],
  volume: [0, 100],
  pitch: [-25, 15],
  beats: [1, 6],
  autostop: [15, 60],
};

async function redis(...command) {
  const res = await fetch(REDIS_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${REDIS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(command),
  });
  if (!res.ok) throw new Error(`Redis answered ${res.status}`);
  return (await res.json()).result;
}

function clean(input) {
  if (!input || typeof input !== 'object') return null;
  const out = {};
  for (const [key, [min, max]] of Object.entries(RANGES)) {
    const n = input[key];
    if (!Number.isInteger(n) || n < min || n > max) return null;
    out[key] = n;
  }
  return out;
}

async function readBody(req) {
  if (req.body !== undefined) return typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 2000) throw new Error('Too large');
  }
  return JSON.parse(text);
}

function send(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

module.exports = async (req, res) => {
  if (!REDIS_URL || !REDIS_TOKEN) return send(res, 503, { error: 'No Redis store is connected' });
  try {
    if (req.method === 'GET') {
      const saved = await redis('GET', KEY);
      return send(res, 200, saved ? clean(JSON.parse(saved)) : null);
    }
    if (req.method === 'POST') {
      let settings = null;
      try { settings = clean(await readBody(req)); } catch { /* not JSON */ }
      if (!settings) return send(res, 400, { error: 'Invalid settings' });
      await redis('SET', KEY, JSON.stringify(settings));
      return send(res, 200, settings);
    }
    return send(res, 405, { error: 'Use GET or POST' });
  } catch {
    return send(res, 502, { error: 'Could not reach the settings store' });
  }
};
