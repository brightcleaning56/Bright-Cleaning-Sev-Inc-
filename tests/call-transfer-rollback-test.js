// C-5: a transfer adds the new number, then removes the staff member. If removing the staff member fails, the new number is taken back off.
// Uses a fake Twilio client; no calls are placed. Run: node tests/call-transfer-rollback-test.js
const assert = require('assert');
process.env.PHONE_TRANSFER_NUMBERS = '+15155550199';
const CC = require('../call-control');

const leg = { conf: CC.confName(42), agentSid: 'CA_agent', customerSid: 'CA_cust', from: '+15155550100' };
function fakeCfg({ failAgentDelete = false, failNewDelete = false, newSid = 'CA_new' } = {}) {
  const calls = [];
  const cfg = {
    api: 'https://api.twilio.test', sid: 'AC_test', token: 'tok',
    fetch: async (url, opts) => {
      const method = opts.method, path = url.replace(/^.*Accounts\/AC_test/, '');
      calls.push(method + ' ' + path);
      if (method === 'POST' && path.endsWith('/Participants.json')) return { ok: true, status: 201, text: async () => JSON.stringify({ call_sid: newSid }) };
      if (method === 'DELETE' && path.endsWith('/Participants/CA_agent.json')) return failAgentDelete ? { ok: false, status: 500, text: async () => JSON.stringify({ message: 'agent leg busy' }) } : { ok: true, status: 204, text: async () => '' };
      if (method === 'DELETE' && path.endsWith(`/Participants/${newSid}.json`)) return failNewDelete ? { ok: false, status: 500, text: async () => JSON.stringify({ message: 'no' }) } : { ok: true, status: 204, text: async () => '' };
      return { ok: true, status: 200, text: async () => '{}' };
    },
  };
  return { cfg, calls };
}

(async () => {
  // A: everything works.
  { const { cfg, calls } = fakeCfg();
    const out = await CC.run(cfg, 'transfer', leg, '+15155550199');
    assert.deepStrictEqual(out.state, { transferred: true });
    assert.ok(!calls.some(c => c.startsWith('DELETE') && c.endsWith('/Participants/CA_new.json')), 'nothing is rolled back when the transfer works');
    console.log('ok - transfer adds the new number and removes the staff member'); }

  // B: staff removal fails; the new number is taken back off.
  { const { cfg, calls } = fakeCfg({ failAgentDelete: true });
    let msg = '';
    try { await CC.run(cfg, 'transfer', leg, '+15155550199'); } catch (e) { msg = e.message; }
    assert.ok(/did not finish/.test(msg) && /taken off the call/.test(msg), 'the staff member is told the transfer did not finish: ' + msg);
    assert.ok(calls.includes('DELETE /Conferences/' + leg.conf + '/Participants/CA_new.json'), 'the new number is removed again: ' + calls.join(' | '));
    console.log('ok - a failed transfer removes the new number again and says so'); }

  // C: staff removal fails and so does the rollback; the user is told to remove it at the provider.
  { const { cfg } = fakeCfg({ failAgentDelete: true, failNewDelete: true });
    let msg = '';
    try { await CC.run(cfg, 'transfer', leg, '+15155550199'); } catch (e) { msg = e.message; }
    assert.ok(/could not be taken off the call/.test(msg), 'user is told the new number is still on the call: ' + msg);
    console.log('ok - if the rollback also fails, the user is told to remove the number at the provider'); }
})().catch(e => { console.log('FAIL ' + (e.stack || e.message).split('\n').slice(0, 3).join(' | ')); process.exit(1); });
