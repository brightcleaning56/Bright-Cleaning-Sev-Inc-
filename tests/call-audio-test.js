// Hear the AI: the audio relay passes frames only to the browser that holds a one-time ticket, one listener per call,
// and stops the Twilio stream when the browser leaves.
const assert = require('assert');
const http = require('http');
const WebSocket = require('ws');
const audio = require('../call-audio');

const wait = (fn, ms = 3000) => new Promise((resolve, reject) => {
  const t0 = Date.now();
  const tick = () => { if (fn()) return resolve(); if (Date.now() - t0 > ms) return reject(new Error('timed out')); setTimeout(tick, 20); };
  tick();
});
const opened = ws => new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });

(async () => {
  // Mu-law decodes to the expected 16-bit samples (silence at 0xFF and 0x7F; full scale at 0x00 and 0x80).
  assert.strictEqual(Math.abs(audio.mulawToPcm16(0xff)), 0);
  assert.strictEqual(Math.abs(audio.mulawToPcm16(0x7f)), 0);
  assert.strictEqual(audio.mulawToPcm16(0x00), -32124);
  assert.strictEqual(audio.mulawToPcm16(0x80), 32124);

  // One listener per call.
  const first = audio.open('CAhear0', 'owner@t.test');
  assert.ok(first && first.streamToken && first.ticket, 'first listener starts');
  assert.strictEqual(audio.open('CAhear0', 'manager@t.test'), null, 'a second listener is refused');
  assert.strictEqual(audio.status('CAhear0').active, true, 'status reports the listen');
  audio.close('CAhear0');
  assert.strictEqual(audio.status('CAhear0').active, false, 'status reports the end');

  // Relay: Twilio's stream feeds the browser, and both one-time tokens are refused after use.
  const stops = [];
  const srv = http.createServer((q, r) => { r.writeHead(404); r.end(); });
  audio.attach(srv, { stopStream: async (sid, restSid) => { stops.push([sid, restSid]); } });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = 'ws://127.0.0.1:' + srv.address().port;

  const s = audio.open('CAhear1', 'owner@t.test');
  audio.setRestSid('CAhear1', 'MZrest1');
  const got = [];
  const browser = new WebSocket(base + '/api/admin/call-audio?ticket=' + s.ticket);
  browser.on('message', d => got.push(JSON.parse(String(d))));
  await opened(browser);
  const twilio = new WebSocket(base + '/api/webhooks/twilio/call-audio?token=' + s.streamToken);
  await opened(twilio);
  twilio.send(JSON.stringify({ event: 'start', start: { streamSid: 'MZstream1', callSid: 'CAhear1' } }));
  twilio.send(JSON.stringify({ event: 'media', media: { track: 'inbound', payload: 'AAEC' } }));
  twilio.send(JSON.stringify({ event: 'media', media: { track: 'outbound', payload: 'BBCD' } }));
  await wait(() => got.filter(m => m.p).length >= 2);
  assert.ok(got.some(m => m.event === 'waiting'), 'the browser is told it is waiting for audio');
  assert.deepStrictEqual(got.filter(m => m.p).map(m => [m.t, m.p]), [['inbound', 'AAEC'], ['outbound', 'BBCD']], 'frames reach the browser with their track');

  // The ticket cannot be used a second time, and the Twilio token cannot be reused either.
  const again = new WebSocket(base + '/api/admin/call-audio?ticket=' + s.ticket);
  const refused = await new Promise(res => { again.once('error', () => res(true)); again.once('unexpected-response', () => res(true)); again.once('open', () => res(false)); });
  assert.ok(refused, 'a used ticket is refused');
  const twilioAgain = new WebSocket(base + '/api/webhooks/twilio/call-audio?token=' + s.streamToken);
  const refusedTwilio = await new Promise(res => { twilioAgain.once('error', () => res(true)); twilioAgain.once('unexpected-response', () => res(true)); twilioAgain.once('open', () => res(false)); });
  assert.ok(refusedTwilio, 'a used stream token is refused');

  // Leaving stops the stream at Twilio and closes the Twilio socket.
  browser.close();
  await wait(() => stops.length === 1);
  assert.deepStrictEqual(stops[0], ['CAhear1', 'MZrest1'], 'the Twilio stream is stopped');
  await wait(() => twilio.readyState === WebSocket.CLOSED || twilio.readyState === WebSocket.CLOSING);

  // After it ends, the call can be heard again.
  assert.ok(audio.open('CAhear1', 'owner@t.test'), 'a new listen is allowed after the last one ends');
  audio.close('CAhear1');
  await new Promise(r => srv.close(r));
  console.log('PASS  hearing the AI: one listener per call, one-time tokens, frames reach the browser, leaving stops the stream');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
