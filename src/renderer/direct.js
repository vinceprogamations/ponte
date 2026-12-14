'use strict';
// A one-to-one call has no channel entry and never changes chat membership.
const Direct = (() => {
  let call = null;
  let repeat, stopNotes, clock, connectedAt, deadline;
  const matches = room => call?.phase === 'active' && room === call.id;
  const error = err => toast(String(err.message || err).replace(/^.*Error: /, ''));
  function button(peer) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'direct-button';
    b.disabled = !peer.callPin || !!call;
    b.title = !peer.callPin ? 'Ligação indisponível. Atualizem a Ponte nos dois computadores.' :
      call ? 'Já existe uma ligação em andamento' : 'Ligar só para ' + peer.name + ' · ' + peer.address;
    b.setAttribute('aria-label', 'Ligar só para ' + peer.name);
    b.append($('#call-answer svg').cloneNode(true));
    b.onclick = () => api.dial(peer.id, peer.callPin).catch(error);
    return b;
  }
  function bind() {
    const end = () => { if (call) api.endCall(call.id).catch(error); };
    $('#call-end').onclick = end;
    $('#call-answer').onclick = () => { if (call?.phase === 'incoming') api.answer(call.id).catch(error); };
    $('#dlg-call').oncancel = e => { e.preventDefault(); end(); };
    $('#direct-live').onclick = () => setView('voice');
    api.onDirect(info => { if (me) update(info); });
  }
  function tick() {
    if (call?.phase !== 'active') return;
    const connected = conns.get(call.peerId)?.pc.connectionState === 'connected';
    if (connected) connectedAt ||= Date.now();
    const seconds = Math.floor((Date.now() - connectedAt) / 1000);
    const elapsed = [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
    $('#direct-live small').textContent = connected ? 'Individual · ' + elapsed : connectedAt ? 'Reconectando…' : 'Conectando…';
    $('#direct-live').classList.toggle('connected', connected);
    if (connected) deadline = Date.now() + 30000;
    else if (Date.now() > deadline) api.endCall(call.id).catch(error);
  }
  async function update(info) {
    if (!info || (info.phase === call?.phase && info.id === call.id)) return;
    const dlg = $('#dlg-call');
    const previous = call;
    clearInterval(repeat);
    clearInterval(clock);
    stopNotes?.();
    stopNotes = null;
    call = info.phase === 'ended' ? null : info;
    $('#direct-live').hidden = info.phase !== 'active';
    if (info.phase === 'ended') {
      dlg.close();
      if (local.room === info.id) leaveVoice({ quiet: true });
      const messages = {
        busy: 'Essa pessoa já está em outra ligação.',
        timeout: previous?.phase === 'incoming' ? 'Ligação perdida de ' + info.name : 'Ninguém atendeu.',
        declined: previous?.phase === 'incoming' ? 'Você recusou a ligação.' : info.name + ' recusou a ligação.',
        cancelled: 'Ligação cancelada.', lost: 'Conexão interrompida. Confira a rede da Ponte.'
      };
      toast(deadline && previous?.phase === 'active' && Date.now() > deadline ?
        'A mídia não conectou. Confira a rede do Radmin.' : messages[info.reason] || 'Ligação encerrada.');
      sound('leave');
      render();
      return;
    }
    if (info.phase === 'active') {
      dlg.close();
      setMembers(false);
      $('#direct-live strong').textContent = info.name;
      $('#direct-live').title = 'Voltar à ligação com ' + info.name;
      connectedAt = 0;
      deadline = Date.now() + 30000;
      tick();
      clock = setInterval(tick, 1000);
      try { await joinVoice(info.id); } catch (err) {
        if (matches(info.id)) {
          await api.endCall(info.id);
          error(err);
        }
        return;
      }
      if (matches(info.id) && local.room !== info.id) api.endCall(info.id).catch(error);
      return;
    }
    const incoming = info.phase === 'incoming';
    $('#call-name').textContent = info.name;
    $('#call-initials').textContent = initials(info.name);
    $('#call-status').textContent = incoming ? 'Está ligando pra você' : 'Chamando…';
    $('#call-contact').textContent = info.address + ' · ' + (info.paired ? 'Dispositivo pareado' : 'ID ' + info.pin.slice(0, 12).toUpperCase());
    $('#call-note').textContent = local.voice ?
      'Ao conectar, você sai da sala atual.' + (local.sharing || local.cam ? ' A tela e a câmera serão desligadas.' : '') :
      'Só vocês dois participam desta ligação.';
    $('#call-answer').hidden = !incoming;
    $('#call-end span').textContent = incoming ? 'Recusar' : 'Cancelar';
    dlg.dataset.direction = info.phase;
    dlg.showModal();
    const ring = () => { stopNotes = sound(incoming ? 'ring' : 'calling'); };
    ring();
    repeat = setInterval(ring, 2600);
    render();
  }
  return { matches, button, bind, update, name: () => call?.name };
})();
