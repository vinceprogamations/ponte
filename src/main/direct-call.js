'use strict';
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const tls = require('node:tls');
const { fingerprint } = require('./private-link');

// One socket per invitation. It can never be promoted to a paired chat link.
class DirectCall extends EventEmitter {
  constructor(lan, secure) {
    super();
    this.lan = lan;
    this.secure = secure;
    this.sockets = new Set();
    secure.on('call-socket', socket => this._listen(socket, true));
  }
  contact(peer) {
    if (!peer || !this.lan.direct) return null;
    const conn = this.lan.peers.get(peer.id)?.conn;
    if (!conn?.ready || !conn.direct) return null;
    const trusted = this.secure.trust.peer;
    const paired = trusted?.id === peer.id;
    if (paired && trusted.fingerprint !== conn.direct.pin) return null;
    return { peerId: peer.id, name: paired ? trusted.name : peer.name, address: peer.address,
      ...conn.direct, paired, localAddress: conn.socket.localAddress };
  }
  status() { return this.current?.info || null; }
  get active() { return this.status()?.phase === 'active' ? this.current : null; }
  _start(socket, peer, id, phase) {
    const { peerId, name, address, pin, paired } = peer;
    const info = { id, phase, peerId, name, address, pin, paired };
    this.current = { socket, info, state: {}, timer: setTimeout(() => this.end(id, 'timeout'), 30000) };
    this.emit('change', info);
  }
  dial(peerId, expectedPin) {
    if (this.current) throw new Error('Já existe uma ligação em andamento.');
    const peer = this.contact(this.lan.listPeers().find(p => p.id === peerId));
    if (!peer) throw new Error('Contato indisponível. Confiram se os dois atualizaram a Ponte.');
    if (expectedPin !== peer.pin) throw new Error('O dispositivo mudou. Confira o contato antes de ligar de novo.');
    const { private: key, cert } = this.secure.identity;
    const socket = tls.connect({ host: peer.address, localAddress: peer.localAddress, port: peer.port, key, cert,
      ALPNProtocols: ['ponte-call-v1'], minVersion: 'TLSv1.3', rejectUnauthorized: false });
    const id = 'dm-' + randomUUID();
    this._start(socket, peer, id, 'outgoing');
    this._listen(socket);
    socket.once('secureConnect', () => {
      if (this.current?.socket !== socket || socket.alpnProtocol !== 'ponte-call-v1' ||
          fingerprint(socket.getPeerCertificate()) !== peer.pin) return socket.destroy();
      socket.callReady = true;
      socket.setTimeout(0);
      this.send({ t: 'ring', from: this.lan.id, id });
    });
  }
  _listen(socket, incoming = false) {
    this.sockets.add(socket);
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 5000);
    socket.setTimeout(8000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.once('close', () => {
      this.sockets.delete(socket);
      if (this.current?.socket === socket) this.end(this.status().id, 'lost');
    });
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', chunk => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        if (index > 1024 * 1024) return socket.destroy();
        let msg;
        try { msg = JSON.parse(buffer.slice(0, index)); } catch { return socket.destroy(); }
        buffer = buffer.slice(index + 1);
        if (!msg || typeof msg.t !== 'string' || socket.writableEnded) return socket.destroy();
        if (!socket.callReady) {
          if (!incoming || msg.t !== 'ring' || typeof msg.id !== 'string' || !/^dm-[0-9a-f-]{36}$/.test(msg.id)) return socket.destroy();
          const peer = this.contact(this.lan.listPeers().find(p => p.id === msg.from));
          if (!peer || peer.address !== socket.remoteAddress?.replace(/^::ffff:/, '') ||
              peer.pin !== fingerprint(socket.getPeerCertificate())) return socket.destroy();
          if (this.current) return socket.end('{"t":"end","reason":"busy"}\n');
          socket.callReady = true;
          socket.setTimeout(0);
          this._start(socket, peer, msg.id, 'incoming');
        } else if (this.current?.socket === socket) {
          if (msg.t === 'end') {
            const reason = ['busy', 'declined', 'cancelled', 'timeout'].includes(msg.reason) ? msg.reason : 'hangup';
            return this.end(this.status().id, reason, false);
          }
          if (msg.t === 'answer' && this.status().phase === 'outgoing') this._activate();
          else if (this.active && (msg.t === 'state' || msg.t === 'signal')) this.emit('packet', msg);
          else return socket.destroy();
        }
      }
      if (buffer.length > 1024 * 1024) socket.destroy();
    });
  }
  send(msg) {
    const socket = this.current?.socket;
    if (!socket?.callReady || !socket.writable) return false;
    socket.write(JSON.stringify(msg) + '\n');
    return true;
  }
  answer(id) {
    if (this.status()?.id !== id || this.status()?.phase !== 'incoming') return;
    if (this.send({ t: 'answer' })) this._activate();
  }
  _activate() {
    clearTimeout(this.current.timer);
    this.current.info = { ...this.status(), phase: 'active' };
    this.emit('change', this.status());
  }
  end(id, reason, notify = true) {
    if (!this.current || this.status().id !== id) return;
    const { socket, timer, info } = this.current;
    clearTimeout(timer);
    reason ||= { incoming: 'declined', outgoing: 'cancelled', active: 'hangup' }[info.phase];
    if (notify && this.send({ t: 'end', reason })) socket.end(() => socket.destroy());
    else socket.destroy();
    this.current = null;
    this.emit('change', { ...info, phase: 'ended', reason });
  }
  stop() {
    clearTimeout(this.current?.timer);
    this.current = null;
    for (const socket of this.sockets) socket.destroy();
  }
}

module.exports = { DirectCall };
