'use strict';
// Keeps public discovery/control and private authenticated traffic disjoint.
const { EventEmitter } = require('node:events');
const { isPrivateChannel } = require('./scoped-chat');
const { DirectCall } = require('./direct-call');
const isDirect = room => typeof room === 'string' && room.startsWith('dm-');
const APP_TYPES = new Set(['chat', 'history', 'chat-op', 'typing', 'file-get', 'file-start', 'file-data', 'file-end']);
class PrivacyNetwork extends EventEmitter {
  constructor({ lan, secure, chat }) {
    super();
    Object.assign(this, { lan, secure, chat });
    this.state = {};
    this.direct = new DirectCall(lan, secure);
    this.direct.on('change', info => {
      if (info.phase === 'ended' && this.state.room === info.id) {
        this.state = { playing: this.state.playing, voice: false };
      }
      this.emit('direct', info);
      this.emit('peers');
    });
    this.direct.on('packet', msg => {
      const call = this.direct.active;
      if (!call) return;
      if (msg.t === 'state') {
        const state = msg.state;
        if (!state?.voice || state.room !== call.info.id || !state.callSession) return;
        call.state = this._voiceState(state, call.info.id);
        this.emit('peers');
      } else if (msg.t === 'signal' && this.state.voice && this.state.room === call.info.id &&
          msg.room === call.info.id && call.state.callSession && msg.session === call.state.callSession &&
          this.state.callSession && msg.toSession === this.state.callSession) {
        this.emit('message', call.info.peerId, msg, false);
      }
    });
    lan.on('log', line => this.emit('log', line));
    lan.on('rtt', (id, ms) => this.emit('rtt', id, ms));
    secure.on('connected', id => this.emit('connected', id, true));
    for (const transport of [lan, secure]) transport.on('peers', () => this.emit('peers'));
    secure.on('message', (id, packet) => this._receive(id, packet, true));
    secure.on('disconnected', () => {
      const call = this.direct.status();
      if (call?.paired && !secure.status().paired) this.direct.end(call.id);
      this.emit('private-disconnected');
    });
    secure.on('status', () => {
      chat.setPeer(secure.status().peer?.fingerprint || null);
      this.emit('privacy-status', secure.status());
    });
  }
  get tcpPort() { return this.lan.tcpPort; }
  get discoveryPort() { return this.lan.discoveryPort; }
  async start() {
    try { await this.secure.start(); }
    catch {
      this.secure.stop();
      this.secure.error = 'Não foi possível abrir a identidade privada com segurança. As ligações e o chat estão bloqueados.';
    }
    if (this.secure.status().available) this.chat.setPeer(this.secure.status().peer?.fingerprint || null, true);
    if (this.secure.status().available) this.lan.direct = { pin: this.secure.pin, port: this.secure.port };
    await this.lan.start();
  }
  stop() { this.direct.stop(); this.lan.stop(); this.secure.stop(); }
  setName(name) { this.lan.setName(name); this.secure.name = name; }
  addManualHost(ip) { this.lan.addManualHost(ip); }
  removeManualHost(ip) { this.lan.removeManualHost(ip); }
  _publicState(state) {
    return typeof state?.playing === 'string' && state.playing ? { playing: state.playing.slice(0, 100) } : {};
  }
  _voiceState(state, room, playing = '') {
    return { voice: true, room, muted: !!state.muted, deafened: !!state.deafened, sharing: !!state.sharing,
      quality: String(state.quality || '').slice(0, 8), cam: !!state.cam, camId: String(state.camId || '').slice(0, 80),
      screenId: String(state.screenId || '').slice(0, 80), callSession: String(state.callSession || '').slice(0, 64), playing };
  }
  setState(patch) {
    const next = { ...this.state, ...patch };
    const direct = !!next.voice && !!next.room && next.room === this.direct.active?.info.id;
    if ((next.voice || next.room) && !direct) throw new Error('Só é possível falar após atender uma ligação.');
    if (isDirect(this.state.room) && this.state.room !== next.room) this.direct.end(this.state.room);
    this.state = next;
    if (direct) {
      this.direct.send({ t: 'state', state: this._voiceState(next, next.room) });
      // Avoid broadcasting even empty updates when the two people toggle mic or screen.
      if (!this.lan.state.voice && !this.secure.state.voice && (next.playing || '') === (this.lan.state.playing || '')) return;
    }
    this.lan.state = this._publicState(next); // Auth on future TCP connections also sees only public state.
    this.lan.setState(this.lan.state);
    this.secure.setState(this.lan.state);
  }
  listPeers() {
    const peers = new Map(this.lan.listPeers().map(p => [p.id, { ...p, callPin: this.direct.contact(p)?.pin, state: this._publicState(p.state) }]));
    for (const p of this.secure.listPeers()) peers.set(p.id, { ...p, callPin: peers.get(p.id)?.callPin, privateAuthorized: true,
      state: this._publicState(p.state) });
    const call = this.direct.active;
    if (call) {
      const { peerId: id, name, address } = call.info;
      peers.set(id, { ...peers.get(id), id, name, address, state: call.state });
    }
    return [...peers.values()].sort((a,b) => a.name.localeCompare(b.name));
  }
  _allowed(msg, priv) {
    if (!priv || !this.chat.active || !msg || !APP_TYPES.has(msg.t)) return false;
    if (msg.t === 'chat') return isPrivateChannel(msg.msg?.channel);
    if (msg.t === 'typing') return isPrivateChannel(msg.channel);
    if (msg.t === 'chat-op') return this.chat.isPrivateMessage(msg.id);
    if (msg.t.startsWith('file-')) return typeof msg.id === 'string' && this.chat.canAccessFile(msg.id, true);
    return msg.t === 'history' && Array.isArray(msg.msgs) && msg.msgs.length <= 100 &&
      msg.msgs.every(m => isPrivateChannel(m?.channel));
  }
  _receive(id, msg, priv) {
    if (this._allowed(msg, priv)) this.emit('message', id, msg, true);
  }
  sendTo(id, msg, priv = true) {
    if (msg?.t === 'signal' && isDirect(this.state.room)) {
      const call = this.direct.active;
      if (!call || call.info.peerId !== id || this.state.room !== call.info.id || !this.state.callSession || !call.state.callSession) return false;
      return this.direct.send({ t: 'signal', data: msg.data, room: call.info.id, session: this.state.callSession, toSession: call.state.callSession });
    }
    return this._allowed(msg, priv) && this.secure.sendTo(id, msg);
  }
  sendWait(id, msg) {
    return this._allowed(msg, true) ? this.secure.sendWait(id, msg) : Promise.resolve(false);
  }
  broadcast(msg) {
    if (this._allowed(msg, true)) this.secure.broadcast(msg);
  }
}
module.exports = { PrivacyNetwork };
