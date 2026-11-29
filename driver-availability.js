(() => {
  'use strict';
  let socket, options, timer, stopped = true, state = { connected: false, desired: false, busy: false }, changing = false;
  let generation = 0, preferenceKey = '', restorePending = false;
  const remembered = new Map();
  // O Disponivel vale ate domingo (semana de segunda a domingo, horario de Brasilia): na segunda o
  // motoboy toca de novo. O app nao religa sozinho com a escolha de outra semana.
  const DIA_SP = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' });
  const partesDia = (ms) => Object.fromEntries(DIA_SP.formatToParts(ms).map((parte) => [parte.type, parte.value]));
  function semanaAtual() {
    const agora = Date.now();
    const volta = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 }[partesDia(agora).weekday] || 0;
    const segunda = partesDia(agora - volta * 86400000);
    return `${segunda.year}-${segunda.month}-${segunda.day}`;
  }
  function savedPreference() {
    let value;
    try { value = JSON.parse(localStorage.getItem(preferenceKey) || 'null') || remembered.get(preferenceKey); }
    catch { value = remembered.get(preferenceKey); }
    if (typeof value?.desired === 'boolean') return value;
  }
  function preference() {
    const value = savedPreference();
    if (value?.desired === true && value.semana !== semanaAtual()) return { desired: false, vencida: true };
    // Vencida e ja salva como Indisponivel pelo servidor: o aviso fica ate o motoboy tocar.
    if (value?.renovar && value.semana === semanaAtual()) return { ...value, vencida: true };
    return value;
  }
  function remember(desired, { servidor = false } = {}) {
    if (!preferenceKey) return;
    const antes = savedPreference();
    const renovar = servidor && !desired && (antes?.renovar === true || (antes?.desired === true && antes.semana !== semanaAtual()));
    const value = { desired, semana: semanaAtual(), ...(renovar ? { renovar: true } : {}) }; remembered.set(preferenceKey, value);
    try { localStorage.setItem(preferenceKey, JSON.stringify(value)); } catch {}
  }
  function forget() {
    remembered.delete(preferenceKey);
    try { localStorage.removeItem(preferenceKey); } catch {}
  }
  const box = () => document.getElementById('driver-availability');
  function render() {
    window.dispatchEvent(new CustomEvent('motoja:availability-changed'));
    const root = box(); if (!root) return;
    root.hidden = stopped;
    root.dataset.state = state.connected && state.available ? 'available' : 'offline';
    root.querySelectorAll('[data-available]').forEach(button => {
      button.setAttribute('aria-pressed', String(state.desired === (button.dataset.available === 'true')));
      button.disabled = !state.connected || changing;
    });
    const status = root.querySelector('[data-availability-status]');
    status.textContent = !state.connected ? state.desired ? 'Disponível selecionado · reconectando…' : 'Reconectando disponibilidade…' : state.busy ? 'Em atendimento · fora da contagem de disponíveis' : state.desired ? 'Disponível para novos serviços · vale até domingo' : preference()?.vencida ? 'Semana nova: toque em Disponível para voltar a receber chamadas' : 'Indisponível para novos serviços';
  }
  // The saved choice only changes by a confirmed click or by the server's own
  // retained preference. A heartbeat or broadcast after a failed restore never erases it.
  function apply(next, { save = false, servidor = false } = {}) {
    const previous = `${state.connected}:${state.desired}`; state = next;
    if (save && next.connected && !changing) remember(next.desired, { servidor });
    render(); if (previous !== `${state.connected}:${state.desired}`) options?.onChange?.();
  }
  function setAvailability(desired, restored = false) {
    if (!socket?.connected || changing) return;
    const current = generation, session = socket.id; changing = true; render();
    socket.timeout(15000).emit('availability:set', { available: desired }, (error, reply) => {
      if (current !== generation || stopped || session !== socket?.id || !socket.connected) return;
      changing = false;
      if (!error && reply?.ok) { restorePending = false; apply(reply, { save: true }); }
      else { render(); if (!restored) alert(reply?.message || 'Não consegui confirmar a disponibilidade. Tente novamente.'); }
    });
  }
  function library() {
    if (window.io) return Promise.resolve();
    if (window.__motojaSocketLibrary) return window.__motojaSocketLibrary;
    window.__motojaSocketLibrary = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = `${options.backend}/socket.io/socket.io.js`;
      const timeout = setTimeout(() => { script.remove(); reject(new Error('conexao_indisponivel')); }, 15000);
      script.onload = () => { clearTimeout(timeout); window.io ? resolve() : reject(new Error('conexao_indisponivel')); };
      script.onerror = () => { clearTimeout(timeout); reject(new Error('conexao_indisponivel')); };
      document.head.appendChild(script);
    }).catch(error => { delete window.__motojaSocketLibrary; throw error; });
    return window.__motojaSocketLibrary;
  }
  async function connect() {
    if (stopped || document.visibilityState === 'hidden') return;
    const current = generation;
    try {
      await library(); if (stopped || current !== generation || document.visibilityState === 'hidden') return;
      if (socket) { socket.connect(); return; }
      // tryAllTransports: se a operadora bloquear WebSocket, conecta pelo modo "polling" (HTTP).
      socket = window.io(`${options.backend}/driver-availability`, { auth: callback => callback(options.getProof()), transports: ['websocket', 'polling'], tryAllTransports: true, timeout: 20000, reconnectionDelay: 1500, reconnectionDelayMax: 10000 });
      socket.on('availability:state', next => {
        if (stopped || current !== generation) return;
        const saved = preference();
        if (next.preferenceMissing === true && saved?.desired === true) {
          // Restore a confirmed choice only after authentication and server job initialization.
          restorePending = true;
          state = { ...next, connected: false, desired: true, available: false }; setAvailability(true, true);
        } else {
          if (next.preferenceMissing === false) restorePending = false;
          apply(next, { save: next.preferenceMissing === false, servidor: true });
        }
      });
      socket.on('call-alert:changed', detail => window.dispatchEvent(new CustomEvent('motoja:call-alert-changed', { detail })));
      socket.on('disconnect', () => { if (current !== generation || stopped) return; changing = false; state = { ...state, connected: false, available: false }; render(); options?.onChange?.(); });
      socket.on('connect_error', () => {
        if (current !== generation || stopped) return;
        state = { ...state, connected: false, available: false }; render();
        const label = box()?.querySelector('[data-availability-status]');
        if (label) label.textContent = 'Sem conexão de disponibilidade · tentando reconectar';
      });
    } catch {
      const label = box()?.querySelector('[data-availability-status]');
      if (label) label.textContent = 'Disponibilidade sem conexão. Confira a internet.';
    }
  }
  // Internet lenta (comum no 3G/4G fraco): uma conferida demorada nao derruba a conexao;
  // so reconecta depois de 2 falhas seguidas (antes 1 resposta acima de 8 s ja reconectava).
  let heartbeatFails = 0;
  function heartbeat() {
    if (stopped) return;
    if (!socket?.connected) { connect(); return; }
    const current = generation, session = socket.id;
    socket.timeout(20000).emit('availability:heartbeat', {}, (error, reply) => {
      if (current !== generation || stopped || session !== socket?.id || !socket.connected) return;
      if (error && !reply && ++heartbeatFails < 2) return;
      heartbeatFails = 0;
      if (!error && reply?.ok) {
        // A restore that failed (slow network, server waking up) is retried, keeping the saved choice.
        if (restorePending && reply.desired === false && preference()?.desired === true) {
          state = { ...reply, connected: false, desired: true, available: false }; setAvailability(true, true);
        } else apply(reply);
      }
      else { state = { ...state, connected: false, available: false }; render(); socket.disconnect(); connect(); }
    });
  }
  window.MotojaDriverAvailability = {
    start(config) {
      this.stop({ forgetPreference: false }); options = config; stopped = false;
      const cpf = String(options.getProof()?.driverCpf || '').replace(/\D/g, '');
      preferenceKey = /^\d{11}$/.test(cpf) ? `motoja:availability:${cpf}` : '';
      state = { connected: false, desired: preference()?.desired === true, busy: false }; render();
      box()?.querySelectorAll('[data-available]').forEach(button => {
        button.onclick = async () => {
          restorePending = false;
          const desired = button.dataset.available === 'true';
          // Ficar Disponivel exige a localizacao: o app confirma a cidade antes de ligar.
          if (desired && options.beforeAvailable) {
            if (changing) return;
            changing = true; render();
            let allowed = false;
            try { allowed = await options.beforeAvailable(); } catch { allowed = false; }
            changing = false; render();
            if (!allowed) return;
          }
          setAvailability(desired);
        };
      });
      connect(); timer = setInterval(heartbeat, 30000);
    },
    stop({ forgetPreference = false } = {}) { stopped = true; generation++; restorePending = false; if (forgetPreference) forget(); clearInterval(timer); socket?.disconnect(); socket = null; changing = false; state = { connected: false, desired: false, busy: false }; render(); },
    canReceive() { return stopped ? null : state.connected && state.desired; },
    // So bloqueia lista/aceite quando o motoboy escolheu Indisponivel; reconectando (internet
    // oscilando) com Disponivel escolhido continua mostrando e aceitando chamadas pelo app.
    indisponivel() { return !stopped && !state.desired && preference()?.desired !== true; },
    canAlert() { return !stopped && state.desired && !state.busy; },
    // Em servico agora? true/false pelo servidor; null quando ainda nao sabe (sem conexao).
    ocupado() { return stopped || !state.connected ? null : state.busy === true; }
  };
  document.addEventListener('visibilitychange', () => {
    if (stopped) return;
    if (document.visibilityState === 'visible') heartbeat();
  });
  window.addEventListener('offline', () => socket?.disconnect());
  window.addEventListener('online', connect);
  window.addEventListener('pagehide', () => socket?.disconnect());
  window.addEventListener('pageshow', () => { if (!stopped) heartbeat(); });
})();
