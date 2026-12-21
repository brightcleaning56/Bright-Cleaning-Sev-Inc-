// Listening to a call that the AI is handling must not move the caller into a room (that ends the AI's conversation).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'calls2.js'), 'utf8');
const start = src.indexOf("app.post('/api/admin/calls/live/:sid/listen'");
assert.ok(start > 0, 'listen route found');
const body = src.slice(start, src.indexOf("app.post('/api/admin/calls/live/:sid/accept'", start));
assert.ok(/ai_call_sessions WHERE call_sid=\?/.test(body), 'listen checks whether the AI is on the call');
assert.ok(/aiOn\.finalized/.test(body) && /res\.status\(409\)/.test(body.slice(body.indexOf('aiOn'))), 'listen refuses while the AI is on the call');
const refuseAt = body.indexOf('aiOn &&'), redirectAt = body.indexOf('monitor/customer');
assert.ok(refuseAt > 0 && redirectAt > refuseAt, 'the refusal comes before the caller is moved');
console.log('PASS  listening refuses while the AI is talking to the caller, before the caller is moved');
