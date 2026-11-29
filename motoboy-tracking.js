(function () {
  'use strict';

  const BACKEND = 'https://motoboy-conchal.onrender.com';
  const STORAGE_KEY = 'motoJaMotoboyDados';
  const watches = new Map();
  const jobs = new Map();
  const rideWatches = new Map();
  const rideJobs = new Map();
  let loading = false;
  let mineDeliveriesLoaded = false;
  let mineRidesLoaded = false;
  let decorationScheduled = false;
  const gpsSubscribers = new Set();
  // Entregas do MotoJá Food em andamento (motoboy-food.js): id do pedido -> inscrição no GPS.
  const foodJobs = new Map();
  let gpsWatchId = null;
  let lastGpsAt = 0;
  let gpsDenied = false;

  // App de iPhone: o GPS continua com a tela apagada ou com o Waze/Google Maps aberto (plugin
  // nativo, barra azul no topo do iPhone). Liga e desliga junto com a corrida/entrega, como aqui.
  // No Android e no navegador continua o GPS do navegador de sempre.
  let nativeWatchId = null;
  let gpsRun = 0;
  function nativeGps() {
    const cap = window.Capacitor;
    return cap?.isNativePlatform?.() && cap.getPlatform?.() === 'ios' && cap.Plugins?.BackgroundGeolocation
      ? cap.Plugins.BackgroundGeolocation
      : null;
  }
  function stopGpsWatch() {
    gpsRun += 1;
    if (gpsWatchId !== null && gpsWatchId !== 'nativo') navigator.geolocation.clearWatch(gpsWatchId);
    if (nativeWatchId) nativeGps()?.removeWatcher({ id: nativeWatchId }).catch(() => {});
    gpsWatchId = null;
    nativeWatchId = null;
  }
  function startNativeGps(bg) {
    const run = gpsRun;
    gpsWatchId = 'nativo';
    bg.addWatcher({
      backgroundTitle: 'MotoJá: corrida em andamento',
      backgroundMessage: 'Enviando sua posição para o cliente acompanhar.',
      requestPermissions: true,
      stale: false,
      distanceFilter: 15
    }, (location, error) => {
      if (run !== gpsRun) return;
      if (error) {
        gpsDenied = error.code === 'NOT_AUTHORIZED';
        gpsSubscribers.forEach((subscriber) => subscriber.error({ code: gpsDenied ? 1 : 2 }));
        return;
      }
      if (!location) return;
      lastGpsAt = Date.now();
      if (!Number.isFinite(location.accuracy) || location.accuracy > 100) {
        gpsSubscribers.forEach((subscriber) => subscriber.error({ code: 2 }));
        return;
      }
      const position = {
        coords: { latitude: location.latitude, longitude: location.longitude, accuracy: location.accuracy, altitude: location.altitude ?? null, speed: location.speed ?? null, heading: location.bearing ?? null },
        timestamp: Number(location.time) || Date.now()
      };
      gpsSubscribers.forEach((subscriber) => subscriber.next(position));
    }).then((id) => {
      if (run === gpsRun && gpsWatchId === 'nativo') nativeWatchId = id;
      else bg.removeWatcher({ id }).catch(() => {});
    }).catch(() => {
      if (run === gpsRun) gpsSubscribers.forEach((subscriber) => subscriber.error({ code: 2 }));
    });
  }

  function restartGps() {
    stopGpsWatch();
    // Com corrida/entrega em andamento mandando GPS pro cliente, a tela fica acesa.
    if (gpsSubscribers.size && !gpsDenied) window.MotojaTelaAcesa?.ligar('gps');
    else window.MotojaTelaAcesa?.desligar('gps');
    if (!gpsSubscribers.size || gpsDenied) return;
    const bg = nativeGps();
    if (bg) { lastGpsAt = Date.now(); startNativeGps(bg); return; }
    if (!navigator.geolocation) return;
    lastGpsAt = Date.now();
    gpsWatchId = navigator.geolocation.watchPosition((position) => {
      lastGpsAt = Date.now();
      const age = Date.now() - position.timestamp;
      if (age > 30000 || age < -10000 || !Number.isFinite(position.coords.accuracy) || position.coords.accuracy > 100) {
        gpsSubscribers.forEach((subscriber) => subscriber.error({ code: 2 }));
        return;
      }
      gpsSubscribers.forEach((subscriber) => subscriber.next(position));
    }, (error) => {
      gpsDenied = error.code === 1;
      gpsSubscribers.forEach((subscriber) => subscriber.error(error));
    }, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
  }

  function subscribeGps(next, error) {
    const subscriber = { next, error };
    gpsSubscribers.add(subscriber);
    if (gpsWatchId === null) restartGps();
    return subscriber;
  }

  function unsubscribeGps(subscriber) {
    gpsSubscribers.delete(subscriber);
    if (!gpsSubscribers.size && gpsWatchId !== null) stopGpsWatch();
  }

  function setButtonState(button, disabled, text) {
    if (!button) return;
    if (button.disabled !== disabled) button.disabled = disabled;
    if (button.textContent !== text) button.textContent = text;
  }

  function savedDriver() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    } catch (_) {
      return {};
    }
  }

  function proof() {
    const driver = savedDriver();
    return {
      driverCpf: String(driver.cpf || '').replace(/\D/g, ''),
      driverCnh: String(driver.cnh || '').replace(/\D/g, ''),
      driverTelefone: String(driver.telefone || '').replace(/\D/g, ''),
      driverToken: String(driver.driverToken || ''),
      driverName: String(driver.nome || '').trim()
    };
  }

  async function post(path, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(`${BACKEND}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        cache: 'no-store',
        signal: controller.signal
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.message || data.error || 'Nao consegui atualizar a entrega.');
      return data;
    } catch (error) {
      if (error?.name === 'AbortError') throw new Error('O servidor demorou para responder. Tente novamente.');
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  function distanceMeters(a, b) {
    if (!a || !b) return Infinity;
    const rad = Math.PI / 180;
    const dLat = (b.latitude - a.latitude) * rad;
    const dLon = (b.longitude - a.longitude) * rad;
    const lat1 = a.latitude * rad;
    const lat2 = b.latitude * rad;
    const value = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
    return 6371000 * 2 * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value));
  }

  // App Android 1.0.10+: com o Waze aberto, a tela apagada ou o app fechado, o Android para o GPS
  // do site. O app nativo assume o envio da posicao fora da tela (dentro do app continua o site).
  let nativeGpsKey = '';
  let nativeGpsAt = 0;
  function syncNativeGps() {
    const bridge = window.NexusNative;
    if (!bridge || typeof bridge.startGps !== 'function') return;
    const lista = [
      ...[...watches.keys()].map((id) => ({ tipo: 'entrega', id })),
      ...[...foodJobs.keys()].map((id) => ({ tipo: 'entrega', id })),
      ...[...rideWatches.keys()].map((id) => ({ tipo: 'corrida', id }))
    ];
    const key = JSON.stringify(lista);
    if (key === nativeGpsKey && Date.now() - nativeGpsAt < 60 * 60 * 1000) return;
    try {
      if (!lista.length) {
        bridge.stopGps();
      } else {
        const { driverCpf, driverToken } = proof();
        if (!bridge.startGps(JSON.stringify({ backend: BACKEND, driverCpf, driverToken, jobs: lista }))) return;
      }
      nativeGpsKey = key;
      nativeGpsAt = Date.now();
    } catch (_) {}
  }

  // Entrega do MotoJá Food: mesmo GPS do mototáxi (no iPhone continua com a tela apagada; a tela fica
  // acesa) e, no app Android, o envio em segundo plano com o Waze aberto ou a tela apagada.
  window.MotojaGpsFood = {
    seguir(id, enviar, falhou) {
      const pedido = String(id || '');
      if (!/^[A-Za-z0-9_-]{1,80}$/.test(pedido)) return false;
      const atual = foodJobs.get(pedido);
      if (atual) { atual.enviar = enviar; atual.falhou = falhou; return true; }
      const job = { enviar, falhou, sub: null };
      job.sub = subscribeGps((posicao) => job.enviar?.(posicao), (erro) => job.falhou?.(erro));
      foodJobs.set(pedido, job);
      syncNativeGps();
      return true;
    },
    parar(id) {
      const job = foodJobs.get(String(id || ''));
      if (!job) return;
      unsubscribeGps(job.sub);
      foodJobs.delete(String(id || ''));
      syncNativeGps();
    },
    ativos: () => [...foodJobs.keys()]
  };

  function stopTracking(deliveryId) {
    const current = watches.get(deliveryId);
    if (!current) return;
    unsubscribeGps(current.watchId);
    watches.delete(deliveryId);
    syncNativeGps();
  }

  function startTracking(deliveryId) {
    if (watches.has(deliveryId) || !navigator.geolocation) return;
    const state = { watchId: 0, lastSentAt: 0, lastLocation: null, sending: false };
    state.watchId = subscribeGps(async (position) => {
      const currentJob = jobs.get(deliveryId);
      // GPS desde o aceite: a empresa ve o motoboy indo retirar e depois indo entregar.
      if (!currentJob || !['aceita', 'retirada'].includes(currentJob.status) || currentJob.conclusaoStatus) {
        stopTracking(deliveryId);
        return;
      }
      const location = {
        latitude: position.coords.latitude,
        longitude: position.coords.longitude,
        accuracy: position.coords.accuracy,
        heading: position.coords.heading,
        speed: position.coords.speed,
        timestamp: position.timestamp || Date.now()
      };
      const elapsed = Date.now() - state.lastSentAt;
      if (!navigator.onLine || state.sending || Date.now() - (state.lastAttemptAt || 0) < 8000 ||
          (elapsed < 20000 && distanceMeters(state.lastLocation, location) < 12)) return;
      state.lastAttemptAt = Date.now();
      state.sending = true;
      try {
        await post(`/api/deliveries/${encodeURIComponent(deliveryId)}/location`, { ...proof(), ...location });
        state.lastSentAt = Date.now();
        state.lastLocation = location;
        setTrackingMessage(deliveryId, 'GPS ativo: a empresa esta acompanhando esta entrega.', false);
      } catch (error) {
        if (/rastreamento_nao_ativo|finalizada|cancelada/i.test(error.message)) {
          jobs.delete(deliveryId);
          stopTracking(deliveryId);
        }
        setTrackingMessage(deliveryId, error.message || 'Falha ao enviar GPS.', true);
      } finally {
        state.sending = false;
      }
    }, (error) => {
      const message = error.code === 1
        ? 'GPS bloqueado. Libere a localizacao do app para continuar a entrega.'
        : 'Nao consegui obter o GPS. Verifique a localizacao e a internet.';
      setTrackingMessage(deliveryId, message, true);
    });
    watches.set(deliveryId, state);
    syncNativeGps();
  }

  function stopRideTracking(rideId) {
    const current = rideWatches.get(rideId);
    if (!current) return;
    unsubscribeGps(current.watchId);
    rideWatches.delete(rideId);
    syncNativeGps();
  }

  function startRideTracking(rideId) {
    if (rideWatches.has(rideId) || !navigator.geolocation) return;
    const state = { watchId: 0, lastSentAt: 0, lastLocation: null, sending: false };
    state.watchId = subscribeGps(async (position) => {
      const ride = rideJobs.get(rideId);
      if (!ride || ride.status !== 'aceita' || !ride.clienteAvisadoEm) {
        stopRideTracking(rideId);
        return;
      }
      const location = {
        latitude: position.coords.latitude,
        longitude: position.coords.longitude,
        accuracy: position.coords.accuracy,
        heading: position.coords.heading,
        speed: position.coords.speed,
        timestamp: position.timestamp || Date.now()
      };
      const elapsed = Date.now() - state.lastSentAt;
      if (!navigator.onLine || state.sending || Date.now() - (state.lastAttemptAt || 0) < 8000 ||
          (elapsed < 20000 && distanceMeters(state.lastLocation, location) < 12)) return;
      state.lastAttemptAt = Date.now();
      state.sending = true;
      try {
        await post(`/api/rides/${encodeURIComponent(rideId)}/location`, { ...proof(), ...location });
        state.lastSentAt = Date.now();
        state.lastLocation = location;
        setTrackingMessage(rideId, 'GPS ativo: o cliente acompanha sua chegada. Mantenha o app aberto.', false);
      } catch (error) {
        if (/rastreamento_nao_ativo|finalizada|cancelada/i.test(error.message)) {
          rideJobs.delete(rideId);
          stopRideTracking(rideId);
        }
        setTrackingMessage(rideId, error.message || 'Falha ao enviar GPS.', true);
      } finally {
        state.sending = false;
      }
    }, (error) => {
      const message = error.code === 1
        ? 'GPS bloqueado. Libere a localizacao para o cliente acompanhar sua chegada.'
        : 'Nao consegui obter o GPS. Verifique a localizacao e a internet.';
      setTrackingMessage(rideId, message, true);
    });
    rideWatches.set(rideId, state);
    syncNativeGps();
  }

  function cardFor(deliveryId) {
    return [...document.querySelectorAll('[data-finalizar]')]
      .find((button) => button.dataset.finalizar === deliveryId)
      ?.closest('article');
  }

  function setTrackingMessage(deliveryId, message, isError) {
    const card = cardFor(deliveryId);
    if (!card) return;
    let box = card.querySelector('[data-tracking-message]');
    if (!box) {
      box = document.createElement('p');
      box.dataset.trackingMessage = '1';
      const actions = card.querySelector('.actions');
      actions?.before(box);
    }
    const className = isError ? 'status danger' : 'status';
    if (box.className !== className) box.className = className;
    if (box.style.display !== 'block') box.style.display = 'block';
    if (box.textContent !== message) box.textContent = message;
  }

  function decorateCards() {
    jobs.forEach((job, id) => { if (['aceita', 'retirada'].includes(job.status) && !job.conclusaoStatus) startTracking(id); else stopTracking(id); });
    document.querySelectorAll('[data-finalizar]').forEach((finishButton) => {
      const deliveryId = finishButton.dataset.finalizar;
      const job = jobs.get(deliveryId);
      if (!job || job.tipo !== 'entrega_empresarial') return;
      const exclusive = job.tipoEntrega === 'MotoJa Exclusivo' || job.tipo === 'servico_exclusivo';
      const card = finishButton.closest('article');
      const actions = card?.querySelector('.actions');
      if (!actions) return;

      let pickupButton = actions.querySelector('[data-confirmar-retirada]');
      if (!exclusive && !pickupButton) {
        pickupButton = document.createElement('button');
        pickupButton.type = 'button';
        pickupButton.className = 'done';
        pickupButton.dataset.confirmarRetirada = deliveryId;
        actions.insertBefore(pickupButton, finishButton);
        pickupButton.addEventListener('click', async () => {
          pickupButton.disabled = true;
          pickupButton.textContent = 'Confirmando...';
          try {
            await post(`/api/deliveries/${encodeURIComponent(deliveryId)}/pickup`, proof());
            job.status = 'retirada';
            startTracking(deliveryId);
            decorateCards();
          } catch (error) {
            alert(error.message || 'Nao consegui confirmar a retirada.');
            pickupButton.disabled = false;
            pickupButton.textContent = 'Confirmei a retirada';
          }
        });
      }

      if (exclusive) return;
      if (job.conclusaoStatus) {
        setButtonState(pickupButton, true, 'Retirada registrada');
        setButtonState(finishButton, true, job.conclusaoStatus === 'contestada' ? 'Em conferência pelo dono' : 'Aguardando confirmação da empresa');
        stopTracking(deliveryId);
        setTrackingMessage(deliveryId, job.conclusaoStatus === 'contestada' ? 'Problema registrado. O dono vai conferir o serviço. Você pode aceitar outras chamadas.' : 'Conclusão solicitada. O ganho será registrado após confirmação da empresa ou decisão do dono. Você pode aceitar outras chamadas.', false);
      } else if (job.status === 'aceita') {
        setButtonState(pickupButton, false, 'Confirmei a retirada');
        if (!finishButton.disabled) finishButton.disabled = true;
        startTracking(deliveryId);
        setTrackingMessage(deliveryId, job.confirmacaoEmpresaVersao === 1 ? 'GPS ativo: a loja vê você chegando. Peça à loja para confirmar a retirada no app da empresa e depois toque aqui.' : 'GPS ativo: a loja vê você chegando. Ao retirar o pedido, confirme aqui para liberar a entrega.', false);
      } else if (job.status === 'retirada') {
        setButtonState(pickupButton, true, 'Pedido retirado - GPS ativo');
        if (finishButton.disabled) finishButton.disabled = false;
        startTracking(deliveryId);
        const fresh = navigator.onLine && Date.now() - (watches.get(deliveryId)?.lastSentAt || 0) < 30000;
        setTrackingMessage(deliveryId, fresh ? 'GPS atualizado. Mantenha o app aberto durante o trajeto.' : 'Aguardando sinal GPS e internet para atualizar a empresa.', !fresh);
      } else {
        if (!pickupButton.disabled) pickupButton.disabled = true;
        stopTracking(deliveryId);
      }
    });
  }

  function decorateRideCards() {
    rideJobs.forEach((ride, id) => {
      if (ride.status === 'aceita' && ride.clienteAvisadoEm) startRideTracking(id);
    });
    document.querySelectorAll('[data-finalizar]').forEach((finishButton) => {
      const rideId = finishButton.dataset.finalizar;
      const ride = rideJobs.get(rideId);
      if (!ride || ride.tipo === 'entrega_empresarial') return;
      if (ride.status === 'aceita' && ride.clienteAvisadoEm) {
        startRideTracking(rideId);
        const fresh = navigator.onLine && Date.now() - (rideWatches.get(rideId)?.lastSentAt || 0) < 30000;
        setTrackingMessage(rideId, fresh ? 'GPS atualizado. O cliente acompanha sua chegada.' : 'Aguardando sinal GPS e internet para atualizar o cliente.', !fresh);
      } else {
        stopRideTracking(rideId);
      }
    });
  }

  async function refreshJobs() {
    if (loading) return;
    const credentials = proof();
    if (credentials.driverCpf.length !== 11 || credentials.driverCnh.length !== 11 || credentials.driverTelefone.length < 10) return;
    if (mineDeliveriesLoaded && mineRidesLoaded) return;
    loading = true;
    try {
      if (!mineDeliveriesLoaded) {
        const data = await post(`/api/drivers/${credentials.driverCpf}/jobs`, {
          ...credentials,
          kind: 'deliveries',
          scope: 'mine'
        });
        jobs.clear();
        (data.jobs || []).forEach((job) => jobs.set(job.id, job));
        mineDeliveriesLoaded = true;
        window.dispatchEvent(new CustomEvent('motoja:mine-deliveries', { detail: { jobs: data.jobs || [] } }));
        for (const deliveryId of watches.keys()) {
          if (!['aceita', 'retirada'].includes(jobs.get(deliveryId)?.status) || jobs.get(deliveryId)?.conclusaoStatus) stopTracking(deliveryId);
        }
        decorateCards();
      }
      if (!mineRidesLoaded) {
        const rides = await post(`/api/drivers/${credentials.driverCpf}/jobs`, {
          ...credentials,
          kind: 'rides',
          scope: 'mine'
        });
        rideJobs.clear();
        (rides.jobs || []).forEach((job) => rideJobs.set(job.id, job));
        mineRidesLoaded = true;
        for (const rideId of rideWatches.keys()) {
          const ride = rideJobs.get(rideId);
          if (!ride || ride.status !== 'aceita' || !ride.clienteAvisadoEm) stopRideTracking(rideId);
        }
        decorateRideCards();
      }
    } catch (_) {
      // O painel principal ja mostra erros de conexao; aqui mantemos o GPS atual sem interromper.
    } finally {
      loading = false;
    }
  }

  function scheduleDecoration() {
    if (decorationScheduled) return;
    decorationScheduled = true;
    requestAnimationFrame(() => {
      decorationScheduled = false;
      decorateCards();
      decorateRideCards();
    });
  }

  const observer = new MutationObserver(scheduleDecoration);
  window.addEventListener('DOMContentLoaded', () => {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js?v=170', { updateViaCache: 'none' }).then((registration) => registration.update()).catch(() => {});
    }
    const list = document.getElementById('lista');
    // O painel troca os cards diretamente dentro de #lista. Observar toda a
    // subarvore faria as decoracoes de GPS dispararem o proprio observer.
    if (list) observer.observe(list, { childList: true });
    // O painel principal entrega os trabalhos pelo evento abaixo. A consulta de
    // recuperacao fica atrasada para nao competir com o primeiro carregamento.
    const recoverWhenIdle = () => {
      if (window.__motojaJobsLoading || loading) {
        setTimeout(recoverWhenIdle, 3000);
        return;
      }
      refreshJobs();
    };
    setTimeout(recoverWhenIdle, 12000);
    window.addEventListener('motoja:jobs-rendered', (event) => {
      if (event.detail?.scope !== 'mine' || !Array.isArray(event.detail?.jobs)) return;
      const incoming = event.detail.jobs;
      if (event.detail.kind === 'deliveries') {
        mineDeliveriesLoaded = true;
        jobs.clear();
        incoming.forEach((job) => jobs.set(job.id, job));
        for (const deliveryId of watches.keys()) {
          if (!['aceita', 'retirada'].includes(jobs.get(deliveryId)?.status) || jobs.get(deliveryId)?.conclusaoStatus) stopTracking(deliveryId);
        }
        decorateCards();
        return;
      }
      if (event.detail.kind === 'rides') {
        mineRidesLoaded = true;
        rideJobs.clear();
        incoming.forEach((job) => rideJobs.set(job.id, job));
        for (const rideId of rideWatches.keys()) {
          const ride = rideJobs.get(rideId);
          if (!ride || ride.status !== 'aceita' || !ride.clienteAvisadoEm) stopRideTracking(rideId);
        }
        decorateRideCards();
      }
    });
    window.addEventListener('motoja:delivery-gps-start', (event) => {
      const deliveryId = String(event.detail?.deliveryId || '');
      if (!deliveryId) return;
      const job = jobs.get(deliveryId) || { id: deliveryId, tipo: 'entrega_empresarial' };
      job.status = job.status === 'retirada' ? 'retirada' : 'aceita';
      jobs.set(deliveryId, job);
      startTracking(deliveryId);
    });
    window.addEventListener('motoja:ride-gps-start', (event) => {
      const rideId = String(event.detail?.rideId || '');
      if (!rideId) return;
      const ride = rideJobs.get(rideId) || { id: rideId, status: 'aceita' };
      ride.clienteAvisadoEm = ride.clienteAvisadoEm || { seconds: Math.floor(Date.now() / 1000) };
      rideJobs.set(rideId, ride);
      startRideTracking(rideId);
    });
    setInterval(() => {
      if (document.visibilityState === 'visible' && (watches.size > 0 || rideWatches.size > 0)) {
        mineDeliveriesLoaded = false;
        mineRidesLoaded = false;
        refreshJobs();
      }
    }, 5 * 60 * 1000);
    const recoverGps = () => {
      if (document.visibilityState !== 'visible' || !navigator.onLine) return;
      gpsDenied = false;
      restartGps();
      mineDeliveriesLoaded = false;
      mineRidesLoaded = false;
      refreshJobs();
    };
    window.addEventListener('online', recoverGps);
    document.addEventListener('visibilitychange', recoverGps);
    setInterval(() => {
      if (document.visibilityState === 'visible' && navigator.onLine && !gpsDenied && Date.now() - lastGpsAt > 45000) restartGps();
      if (document.visibilityState === 'visible') syncNativeGps();
    }, 15000);
    // Motoboy parado (farol, esperando o cliente): o GPS do celular quase nao manda posicao nova.
    // Pede uma posicao a cada 15 s para o cliente/loja verem "ao vivo" (e "Parado"), nao "congelado".
    let pedindoPosicao = false;
    setInterval(() => {
      if (pedindoPosicao || document.visibilityState !== 'visible' || !navigator.onLine || gpsDenied || !gpsSubscribers.size) return;
      if (Date.now() - lastGpsAt < 15000 || !navigator.geolocation) return;
      pedindoPosicao = true;
      navigator.geolocation.getCurrentPosition((position) => {
        pedindoPosicao = false;
        lastGpsAt = Date.now();
        const age = Date.now() - position.timestamp;
        if (age > 30000 || age < -10000 || !Number.isFinite(position.coords.accuracy) || position.coords.accuracy > 100) return;
        gpsSubscribers.forEach((subscriber) => subscriber.next(position));
      }, () => { pedindoPosicao = false; }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 12000 });
    }, 5000);
  });
})();
