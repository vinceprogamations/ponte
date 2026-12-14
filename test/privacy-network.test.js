'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { LanNode } = require('../src/main/lan');
const { PrivateLink } = require('../src/main/private-link');
const { ScopedChatStore } = require('../src/main/scoped-chat');
const { PrivacyNetwork } = require('../src/main/privacy-network');
const vault = { available: () => true, seal: s => Buffer.from(s).toString('base64'), open: s => Buffer.from(s, 'base64').toString() };
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn) { for (let i = 0; i < 180; i++) { if (fn()) return; await wait(50); } throw new Error('timeout'); }
test('three actual nodes isolate private chat, files, call state and SDP without public rooms', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ponte-routing-'));
  const networks = [];
  t.after(() => { for (const n of networks) { n.stop(); n.chat.close(); } fs.rmSync(dir, { recursive: true, force: true }); });
  for (const [index, id] of ['aaaa', 'bbbb', 'cccc'].entries()) {
    const profile = path.join(dir, id);
    const chat = new ScopedChatStore(profile);
    const lan = new LanNode({ id, name: id, discoveryPort: 46820, tcpPort: 46821 + index });
    const secure = new PrivateLink({ dir: path.join(profile, 'secure'), id, name: id, vault, port: 0 });
    networks.push(new PrivacyNetwork({ lan, secure, chat }));
  }
  const [a,b,c] = networks;
  await Promise.all(networks.map(n => n.start()));
  await until(() => networks.every(n => n.listPeers().length === 2));
  const received = { a: [], b: [], c: [] };
  for (const [i, n] of networks.entries()) n.on('message', (from, msg, priv) => received[['a','b','c'][i]].push({ from, msg, priv }));
  const code = a.secure.createInvite('127.0.0.1');
  await b.secure.acceptInvite(code);
  await until(() => a.secure.status().pending.length === 1);
  await a.secure.approve(b.secure.pin);
  await until(() => b.secure.listPeers().length === 1);
  a.broadcast({ t: 'chat', msg: { id: 'pvt-1', text: 'secret', channel: 'privado' } });
  await until(() => received.b.some(x => x.msg.t === 'chat'));
  await wait(100);
  assert.equal(received.c.length, 0);
  for (const room of ['sala', 'voz-privada', 'pub-x']) {
    assert.throws(() => a.setState({ voice: true, room, callSession: 'forged' }));
    assert.equal(a.sendTo('bbbb', { t: 'signal', room, data: 'old' }), false);
  }
  assert.deepEqual(a.chat.listChannels().map(c => c.id), ['privado']);
  assert.deepEqual(c.chat.listChannels(), []);
  // Legacy packets and public messages claiming a private channel never reach main.
  c.lan.sendTo('aaaa', { t: 'history', msgs: [{ text: 'legacy' }] });
  c.lan.sendTo('aaaa', { t: 'ponte-public-v2', data: { t: 'chat', msg: { id: 'pub-forged', channel: 'privado', text: 'intrusion' } } });
  const privateFile = '11111111-1111-4111-8111-111111111111';
  a.chat.registerFile(privateFile, true);
  c.lan.sendTo('aaaa', { t: 'ponte-public-v2', data: { t: 'file-get', id: privateFile } });
  await wait(150);
  assert.equal(received.a.some(x => x.msg.t === 'history' || x.msg.t === 'file-get' || x.msg.msg?.text === 'intrusion'), false);
  // Even older builds sending cached content cannot repopulate the public chat.
  const old = { id: 'pub-1', text: 'public', channel: 'geral' };
  const before = received.a.length;
  for (const data of [{ t:'history', msgs:[old] }, { t:'chat', msg:old }, { t:'typing', channel:'geral' },
    { t:'chat-op', id:old.id, op:'edit' }, { t:'file-get', id:privateFile }]) {
    assert.equal(a.sendTo('cccc', data, false), false);
    c.lan.sendTo('aaaa', { t:'ponte-public-v2', data });
  }
  await wait(150);
  assert.equal(received.a.length, before);
  // A can call C without admitting C to A and B's paired space.
  assert.equal(a.listPeers().find(p => p.id === 'cccc').callPin, c.secure.pin);
  assert.throws(() => a.direct.dial('cccc', b.secure.pin), /dispositivo mudou/);
  a.direct.dial('cccc', c.secure.pin);
  await until(() => c.direct.status()?.phase === 'incoming');
  const oldCall = c.direct.status().id;
  assert.throws(() => a.setState({ voice: true, room: oldCall }));
  c.direct.end(oldCall);
  await until(() => !a.direct.status());
  assert.ok(!a.state.voice);
  a.direct.dial('cccc', c.secure.pin);
  await until(() => c.direct.status()?.phase === 'incoming');
  const room = c.direct.status().id;
  c.direct.answer(oldCall);
  assert.equal(c.direct.status().phase, 'incoming');
  c.direct.answer(room);
  await until(() => a.direct.status()?.phase === 'active');
  a.setState({ voice: true, room, callSession: 'a-only', sharing: true, screenId: 'direct-screen' });
  c.setState({ voice: true, room, callSession: 'c-only' });
  await until(() => a.listPeers().find(p => p.id === 'cccc').state.callSession === 'c-only');
  await until(() => c.listPeers().find(p => p.id === 'aaaa').state.screenId === 'direct-screen');
  assert.deepEqual(a.secure.state, {});
  assert.deepEqual(a.lan.state, {});
  assert.equal(c.chat.active, false);
  b.direct.dial('aaaa', a.secure.pin);
  await until(() => !b.direct.status());
  assert.equal(a.direct.status().id, room);
  assert.equal(a.sendTo('bbbb', { t: 'signal', data: 'secret' }), false);
  assert.equal(a.sendTo('cccc', { t: 'signal', data: 'secret' }), true);
  await until(() => received.c.some(x => x.msg.data === 'secret'));
  assert.equal(received.b.some(x => x.msg.data === 'secret'), false);
  assert.deepEqual(b.listPeers().find(p => p.id === 'aaaa').state, {});
  b.lan.sendTo('aaaa', { t: 'ponte-public-v2', data: { t: 'signal', room, session: 'c-only', toSession: 'a-only', data: 'forged' } });
  c.direct.end(room);
  await until(() => !a.direct.status());
  assert.equal(a.state.voice, false);
  assert.equal(received.a.some(x => x.msg.data === 'forged'), false);
  b.direct.dial('aaaa', a.secure.pin);
  await until(() => a.direct.status()?.phase === 'incoming');
  assert.equal(a.direct.status().paired, true);
  a.direct.answer(a.direct.status().id);
  await until(() => b.direct.active);
  b.direct.active.socket.destroy();
  await until(() => !a.direct.status() && !b.direct.status());
  assert.equal(a.secure.status().online, true);
  a.secure.revoke();
  await until(() => !b.secure.listPeers().length);
});
