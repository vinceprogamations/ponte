'use strict';
// Discovery has no chat. Each authorized peer has a separate private store.
const fs = require('node:fs');
const path = require('node:path');
const { ChatStore } = require('./chat');
const PRIVATE_TEXT = 'privado';
const isPrivateChannel = id => id === PRIVATE_TEXT;
function read(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, 'utf8')); // Fail closed on corrupt migration data.
}
function atomic(file, data) {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(data));
  fs.renameSync(`${file}.tmp`, file);
}
class ScopedChatStore {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    // Reset every launch, including after a downgrade. Never import a public cache
    // into a new pair or let it reach the renderer/network during startup.
    const oldPublic = path.join(dir, 'public-v2');
    for (const file of ['history.json', 'channels.json']) {
      const target = path.join(oldPublic, file);
      if (fs.existsSync(target)) atomic(target, []);
    }
    this.filesFile = path.join(dir, 'file-scopes-v2.json');
    this.files = new Map(Object.entries(read(this.filesFile, {})));
    const media = path.join(dir, 'media');
    if (fs.existsSync(media)) {
      for (const id of fs.readdirSync(media)) if (/^[0-9a-f-]{36}$/.test(id) && !this.files.has(id)) this.files.set(id, 'unassigned');
    }
    this.active = false;
    this.pin = null;
  }
  saveFiles() { atomic(this.filesFile, Object.fromEntries(this.files)); }
  // Only a pair already authorized at upgrade can inherit its existing private chat.
  // Never promote the old shared history or an unpaired device's local archive.
  setPeer(pin, upgrading = false) {
    const previous = path.join(this.dir, 'private-v2');
    const binding = path.join(previous, 'pair.json');
    if (upgrading && fs.existsSync(path.join(previous, 'history.json')) && !fs.existsSync(binding)) {
      atomic(binding, pin || 'unassigned');
    }
    if (pin === this.pin) return;
    this.close();
    this.active = false;
    this.private = null;
    this.pin = null;
    if (!pin || !/^[a-f0-9]{64}$/.test(pin)) return;
    const dir = read(binding, null) === pin ? previous : path.join(this.dir, 'pairs', pin);
    this.private = new ChatStore(dir, { maxHistory: Infinity, defaults: [
      { id: PRIVATE_TEXT, name: 'Privado 🔒', kind: 'text', fixed: true, ts: 0 },
    ] });
    this.pin = pin;
    for (const m of this.private.messages) {
      if (m.file?.id && this.files.get(m.file.id) !== 'public') this.files.set(m.file.id, pin);
    }
    this.saveFiles();
    this.active = true;
  }
  get messages() { return this.active ? this.private.messages : []; }
  recent(n = 300, privateTransport = false) { return privateTransport && this.active ? this.private.recent(n) : []; }
  get(id) { return this.active ? this.private.get(id) : undefined; }
  isPrivateChannel(id) { return isPrivateChannel(id); }
  isPrivateMessage(id) { return !!this.get(id); }
  registerFile(id, privateTransport) {
    if (!privateTransport || !this.active) throw new Error('Chat privado indisponível.');
    const scope = this.pin;
    if (this.files.has(id) && this.files.get(id) !== scope) throw new Error('O anexo pertence a outra conversa.');
    this.files.set(id, scope);
    this.saveFiles();
  }
  canAccessFile(id, privateTransport) { return !!privateTransport && this.active && this.files.get(id) === this.pin; }
  merge(list, privateTransport = true) {
    const out = { fresh: [], updated: [] };
    if (!this.active || !privateTransport) return out;
    for (const m of list) {
      if (!m || m.channel !== PRIVATE_TEXT || typeof m.id !== 'string' || m.id.startsWith('pub-')) continue;
      if (m.file?.id && this.files.has(m.file.id) && this.files.get(m.file.id) !== this.pin) continue;
      const result = this.private.merge([m]);
      for (const item of [...result.fresh, ...result.updated]) if (item.file) this.registerFile(item.file.id, true);
      out.fresh.push(...result.fresh);
      out.updated.push(...result.updated);
    }
    return out;
  }
  apply(op, by, scope = true) {
    return this.active && scope ? this.private.apply(op, by) : null;
  }
  listChannels() { return this.active ? this.private.listChannels().filter(c => c.id === PRIVATE_TEXT) : []; }
  close() { this.private?.close(); }
}
module.exports = { ScopedChatStore, isPrivateChannel, PRIVATE_TEXT };
