'use strict';
// Hear a live AI call. Twilio streams the call's audio (both sides) to us over a websocket, and we pass the frames to the
// owner or manager who asked, over a second websocket. The stream only listens: it does not change the call, and nothing
// is sent back to the caller, so the AI keeps talking. One listener per call. Owner and manager only (checked when the
// listen is started, see calls2.js).

const crypto = require('crypto');
let WebSocketServer = null;
try { ({ WebSocketServer } = require('ws')); } catch (e) { console.error('live call audio is off: ' + e.message.split('\n')[0]); }

const TICKET_MS = 60 * 1000;        // the browser must connect within a minute of starting
const STREAM_MS = 20 * 60 * 1000;   // a call is at most about this long
const SWEEP_MS = 15 * 1000;
const sessions = new Map();         // call sid -> session

const token = () => crypto.randomBytes(24).toString('base64url');

// G.711 mu-law byte to a 16-bit sample (Twilio streams 8 kHz mu-law).
function mulawToPcm16(b) {
  const u = ~b & 0xff, sign = u & 0x80, exp = (u >> 4) & 0x07, man = u & 0x0f;
  const s = (((man << 3) + 0x84) << exp) - 0x84;
  return sign ? -s : s;
}

// Start a listen for one call. Returns the tokens, or null when someone is already listening to it.
function open(sid, email, now = Date.now()) {
  const cur = sessions.get(sid);
  if (cur && cur.expires > now) return null;
  const s = { sid, email, streamToken: token(), ticket: token(), restSid: null, twilio: null, browser: null, frames: 0, streamSid: null,
    twilioUsed: false, ticketUsed: false, everHeard: false, expires: now + STREAM_MS, ticketExpires: now + TICKET_MS, closed: false };
  sessions.set(sid, s);
  return { streamToken: s.streamToken, ticket: s.ticket };
}

// Twilio's id for the stream it created with the REST call, so the stream can be stopped later.
function setRestSid(sid, restSid) { const s = sessions.get(sid); if (s) s.restSid = restSid; }

let stopStream = async () => {};
function close(sid) {
  const s = sessions.get(sid);
  if (!s || s.closed) return;
  s.closed = true;
  if (sessions.get(sid) === s) sessions.delete(sid);
  try { if (s.browser && s.browser.readyState === 1) s.browser.close(1000, 'ended'); } catch { /* already closed */ }
  try { if (s.twilio && s.twilio.readyState === 1) s.twilio.close(); } catch { /* already closed */ }
  if (s.restSid) Promise.resolve().then(() => stopStream(sid, s.restSid)).catch(e => console.error('call audio: could not stop the stream:', e.message));
}

// What the listen is doing right now (no tokens), for the Calls page and for diagnosis.
function status(sid, now = Date.now()) {
  const s = sessions.get(sid);
  if (!s || s.closed) return { active: false };
  return { active: true, twilioConnected: !!(s.twilio && s.twilio.readyState === 1), browserConnected: !!(s.browser && s.browser.readyState === 1), frames: s.frames, streamSid: s.streamSid, restSid: s.restSid, heard: s.everHeard, secondsLeft: Math.max(0, Math.round((s.expires - now) / 1000)) };
}

function findByStream(t, now) {
  for (const s of sessions.values()) if (s.streamToken === t && !s.twilioUsed && !s.closed && s.expires > now) return s;
  return null;
}
function findByTicket(t, now) {
  for (const s of sessions.values()) if (s.ticket === t && !s.ticketUsed && !s.closed && s.ticketExpires > now) return s;
  return null;
}

function twilioSide(s, ws) {
  s.twilio = ws;
  ws.on('message', raw => {
    let m; try { m = JSON.parse(String(raw)); } catch { return; }
    if (m.event === 'start') { s.streamSid = m.start && m.start.streamSid; console.log('call-audio: stream started ' + (s.streamSid || '')); }
    if (m.event === 'media' && m.media && s.browser && s.browser.readyState === 1) {
      s.everHeard = true; s.frames++;
      if (s.frames === 1 || s.frames % 500 === 0) console.log('call-audio: frames sent to the browser: ' + s.frames);
      s.browser.send(JSON.stringify({ t: m.media.track, p: m.media.payload }));
    } else if (m.event === 'stop') close(s.sid);
  });
  ws.on('close', () => close(s.sid));
  ws.on('error', () => close(s.sid));
}

function browserSide(s, ws) {
  s.browser = ws;
  ws.send(JSON.stringify({ event: 'waiting' }));
  ws.on('message', raw => { let m; try { m = JSON.parse(String(raw)); } catch { return; } if (m.event === 'stop') close(s.sid); });
  ws.on('close', () => close(s.sid));
  ws.on('error', () => close(s.sid));
}

function reject(socket) { try { socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); } catch { /* */ } socket.destroy(); }

// Attach to the HTTP server: Twilio's stream connects to /api/webhooks/twilio/call-audio, the owner's browser to
// /api/admin/call-audio. Both need a one-time token that the server issued, so nobody else can connect.
function attach(httpServer, opts = {}) {
  if (opts.stopStream) stopStream = opts.stopStream;
  if (!WebSocketServer) return;
  const wss = new WebSocketServer({ noServer: true });
  httpServer.on('upgrade', (req, socket, head) => {
    let u; try { u = new URL(req.url, 'http://local'); } catch { return reject(socket); }
    const now = Date.now();
    if (u.pathname === '/api/webhooks/twilio/call-audio') {
      const s = findByStream(u.searchParams.get('token') || '', now);
      console.log('call-audio: Twilio connected to the stream URL, ' + (s ? 'accepted' : 'REFUSED (no matching listen)'));
      if (!s) return reject(socket);
      s.twilioUsed = true;
      wss.handleUpgrade(req, socket, head, ws => twilioSide(s, ws));
    } else if (u.pathname === '/api/admin/call-audio') {
      const s = findByTicket(u.searchParams.get('ticket') || '', now);
      console.log('call-audio: browser connected, ' + (s ? 'accepted' : 'REFUSED (ticket not valid)'));
      if (!s) return reject(socket);
      s.ticketUsed = true;
      wss.handleUpgrade(req, socket, head, ws => browserSide(s, ws));
    } else reject(socket);
  });
  // Clean up: a listen whose browser never connected, or that ran past its time, is closed and its stream stopped.
  const timer = setInterval(() => {
    const now = Date.now();
    for (const s of [...sessions.values()]) {
      if ((!s.everHeard && !s.browser && now > s.ticketExpires) || now > s.expires) close(s.sid);
    }
  }, SWEEP_MS);
  if (timer.unref) timer.unref();
}

module.exports = { open, setRestSid, close, attach, status, mulawToPcm16, available: () => !!WebSocketServer, _sessions: sessions };
