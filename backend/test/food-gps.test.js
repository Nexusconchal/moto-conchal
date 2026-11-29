import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { ehPedidoFood, posicaoParaFood } from '../src/food-bridge.js';

const PEDIDO = '227a7e8e-f6dd-472b-8d80-ade4e786f871';

test('pedido do Food tem id UUID; a posição do app Android vira o formato do Food', () => {
  assert.equal(ehPedidoFood(PEDIDO), true);
  assert.equal(ehPedidoFood('Xy12AbC34dEf56GhI78j'), false, 'entrega de empresa (id do Firestore)');
  assert.equal(ehPedidoFood('cap_123'), false);
  assert.deepEqual(posicaoParaFood({ latitude: -22.33, longitude: -47.17, accuracy: 2000, timestamp: 1000 }), { lat: -22.33, lon: -47.17, accuracy: 999, observedAt: 1000 });
  assert.equal(posicaoParaFood({ latitude: -22.3, longitude: -47.1 }).accuracy, 50);
});

// motoboy-tracking.js de verdade, com o GPS do navegador e o app Android falsos.
function harness() {
  let nextGps;
  let watchCount = 0;
  let cleared = 0;
  const nativo = [];
  const events = {};
  const window = {
    addEventListener: (name, fn) => { events[name] = fn; },
    NexusNative: { startGps: (json) => { nativo.push(JSON.parse(json)); return true; }, stopGps: () => { nativo.push(null); } }
  };
  const document = { visibilityState: 'visible', querySelectorAll: () => [], getElementById: () => null, addEventListener: () => {} };
  const context = vm.createContext({
    window, document, Date,
    navigator: { onLine: true, geolocation: { watchPosition: (next) => { nextGps = next; return ++watchCount; }, clearWatch: () => { cleared += 1; } } },
    localStorage: { getItem: () => JSON.stringify({ cpf: '12345678901', cnh: '12345678901', telefone: '19999999999', driverToken: 'tok' }) },
    AbortController, setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 1,
    MutationObserver: class { observe() {} }, requestAnimationFrame: () => 1,
    fetch: async () => ({ ok: true, json: async () => ({ ok: true, jobs: [] }) })
  });
  vm.runInContext(fs.readFileSync(new URL('../../motoboy-tracking.js', import.meta.url), 'utf8'), context);
  events.DOMContentLoaded?.();
  return { window, nativo, watchCount: () => watchCount, cleared: () => cleared, gps: (posicao) => nextGps(posicao) };
}

test('entrega do Food usa o GPS do mototáxi e entra no envio em segundo plano do app Android', () => {
  const h = harness();
  const recebidas = [];
  assert.equal(h.window.MotojaGpsFood.seguir(PEDIDO, (p) => recebidas.push(p)), true);
  assert.equal(h.watchCount(), 1, 'um GPS só, o mesmo das corridas');
  assert.deepEqual(h.nativo.at(-1).jobs, [{ tipo: 'entrega', id: PEDIDO }], 'o app Android manda com a tela apagada');
  assert.equal(h.nativo.at(-1).driverCpf, '12345678901');
  h.gps({ timestamp: Date.now(), coords: { latitude: -22.33, longitude: -47.17, accuracy: 10 } });
  assert.equal(recebidas.length, 1);
  h.window.MotojaGpsFood.seguir(PEDIDO, () => {});
  assert.equal(h.watchCount(), 1, 'chamar de novo não abre outro GPS');
  assert.equal(h.window.MotojaGpsFood.seguir('../x', () => {}), false, 'id inválido não entra');
  h.window.MotojaGpsFood.parar(PEDIDO);
  assert.equal(h.nativo.at(-1), null, 'sem entrega, o app Android para o GPS');
  assert.equal(h.cleared(), 1);
  assert.deepEqual([...h.window.MotojaGpsFood.ativos()], []);
});

test('app do motoboy manda a posição do Food desde o aceite e pelo GPS do mototáxi', () => {
  const fonte = fs.readFileSync(new URL('../../motoboy-food.js', import.meta.url), 'utf8');
  assert.match(fonte, /e\.status === "entrega" \|\| e\.status === "pronto"/, 'indo buscar na loja também');
  assert.match(fonte, /window\.MotojaGpsFood\?\.seguir\(atual\.id, enviar, falhou\)/);
  assert.match(fonte, /\/api\/food\/posicao\//);
  const servidor = fs.readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const rota = servidor.slice(servidor.indexOf("app.post('/api/deliveries/:deliveryId/location'"), servidor.indexOf("app.post('/api/deliveries/:deliveryId/accept'"));
  assert.match(rota, /ehPedidoFood\(req\.params\.deliveryId\)/, 'o GPS do app Android para o pedido do Food vai para o Food');
  assert.match(rota, /status\(409\)/, 'pedido encerrado: o app para de mandar');
});
