import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { streetNumber } from '../src/address-search.js';
import * as served from '../src/served-cities.js';
import { cidadeDeForaDoEndereco } from '../src/pickup-outside.js';

const html = fs.readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
const backend = fs.readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const normalizeText = value => String(value || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const estiva = { lat: -22.2708, lon: -46.9478 };

test('client app searches the address in Estiva Gerbi instead of appending Conchal', () => {
  const ctx = vm.createContext({});
  const load = (name, next) => vm.runInContext(html.slice(html.indexOf(`function ${name}(`), html.indexOf(`function ${next}(`)), ctx);
  load('textoBusca', 'cidadesAtendidas'); load('cidadesAtendidas', 'dicaLocal'); load('dicaLocal', 'localEsperado');
  load('textoMapa', 'variantesEnderecoMapa'); load('buscaCidadeExplicitada', 'mensagemErroAmigavel');
  assert.equal(ctx.dicaLocal('Rua Sete de Setembro, 100, Centro, Estiva Gerbi'), 'estiva gerbi');
  assert.equal(ctx.buscaCidadeExplicitada('Rua Sete de Setembro, 100, Estiva Gerbi - SP'), true);
});

test('client app sends rides that start in Estiva Gerbi to the Conchal motoboys', () => {
  const ctx = vm.createContext({});
  const load = (name, next) => vm.runInContext(html.slice(html.indexOf(`function ${name}(`), html.indexOf(`function ${next}(`)), ctx);
  load('distanciaKmMapa', 'cidadeOperacaoPorTexto'); load('textoBusca', 'cidadesAtendidas');
  load('cidadeOperacaoPorTexto', 'cidadeMapaPorTexto');
  vm.runInContext('function coordenadaValida(p){return !!p&&Number.isFinite(Number(p.lat))&&Number.isFinite(Number(p.lon))}', ctx);
  // Pelo GPS, Estiva fica um pouco mais perto do centro de Aguai do que de Conchal.
  assert.equal(ctx.cidadeOperacaoPorOrigem({ ...estiva, texto: 'Minha localizacao' }), 'conchal');
  assert.equal(ctx.cidadeOperacaoPorOrigem({}, 'Rua Sete de Setembro, 100, Estiva Gerbi'), 'conchal');
  assert.equal(ctx.cidadeOperacaoPorOrigem({ lat: -22.0572, lon: -46.9781 }), 'aguai');
  // Araras: pelo GPS (Uniararas), pelo municipio do mapa e pelo texto, sem confundir com nome de rua.
  assert.equal(ctx.cidadeOperacaoPorOrigem({ lat: -22.3744441, lon: -47.3692512, texto: 'Minha localizacao' }), 'araras');
  assert.equal(ctx.cidadeOperacaoPorOrigem({ texto: 'Avenida Dona Renata, 1500 - Centro, Araras - SP, 13600-001' }), 'araras');
  assert.equal(ctx.cidadeOperacaoPorTexto('Rua Conchal, 50, Jardim Rollo, Araras'), 'araras');
  assert.equal(ctx.cidadeOperacaoPorTexto('Rua Araras, 130, Centro, Conchal'), 'conchal');
});

test('server keeps Estiva Gerbi results and puts those rides in Conchal', () => {
  const ctx = vm.createContext({ streetNumber, normalizeText, Math, Number, Object, ...served, cidadeDeForaDoEndereco });
  vm.runInContext(backend.slice(backend.indexOf('function requestedPlaceHint('), backend.indexOf('function ensureResolvedPlaceMatches(')), ctx);
  vm.runInContext(backend.slice(backend.indexOf('const RIDE_CITY_CENTERS = {'), backend.indexOf('function normalizedPersonName(')), ctx);
  assert.equal(ctx.requestedPlaceHint('Rua Sete de Setembro, 100, Centro, Estiva Gerbi'), 'estiva gerbi');
  assert.equal(ctx.inferNewRideOperatingCity({ origemLat: estiva.lat, origemLon: estiva.lon, origem: 'Minha localizacao' }), 'conchal');
  assert.equal(ctx.inferNewRideOperatingCity({ origem: 'Rua Sete de Setembro, 100, Estiva Gerbi - SP' }, 'aguai'), 'conchal');
  assert.equal(ctx.inferNewRideOperatingCity({ origemLat: -22.0572, origemLon: -46.9781 }), 'aguai');
});

test('a ride from outside the served cities goes to the motoboys of the destination city', () => {
  const ctx = vm.createContext({ streetNumber, normalizeText, Math, Number, Object, ...served, cidadeDeForaDoEndereco });
  vm.runInContext(backend.slice(backend.indexOf('const RIDE_CITY_CENTERS = {'), backend.indexOf('function normalizedPersonName(')), ctx);
  // Limeira fica a uns 23 km de Araras e mais longe de Conchal e de Eng. Coelho; o destino decide.
  const limeira = { origemLat: -22.5647, origemLon: -47.4017, origem: 'Minha localização atual pelo GPS' };
  assert.equal(ctx.inferNewRideOperatingCity({ ...limeira, destino: 'Rua Benedito novo, 838, novo horizonte Conchal' }, 'engenheiro_coelho'), 'conchal');
  assert.equal(ctx.inferNewRideOperatingCity({ ...limeira, destinoLat: -22.3308, destinoLon: -47.1724, destino: 'Rua X' }), 'conchal');
  assert.equal(ctx.inferNewRideOperatingCity({ ...limeira, destinoLat: -22.48805, destinoLon: -47.21572, destino: 'Centro' }), 'engenheiro_coelho');
  assert.equal(ctx.inferNewRideOperatingCity({ ...limeira, destinoLat: -22.3569, destinoLon: -47.3842, destino: 'Centro' }), 'araras');
  // Corrida que sai de dentro de Conchal continua em Conchal, mesmo indo para Araras.
  assert.equal(ctx.inferNewRideOperatingCity({ origemLat: -22.335, origemLon: -47.17, destino: 'Uniararas, Araras' }), 'conchal');
});

test('a ride that starts in Araras goes to the Araras motoboys, even towards Conchal', () => {
  const ctx = vm.createContext({ streetNumber, normalizeText, Math, Number, Object, ...served, cidadeDeForaDoEndereco });
  vm.runInContext(backend.slice(backend.indexOf('const RIDE_CITY_CENTERS = {'), backend.indexOf('function normalizedPersonName(')), ctx);
  // Uniararas fica dentro de Araras.
  const uniararas = { origemLat: -22.3744441, origemLon: -47.3692512, origem: 'Minha localização atual pelo GPS' };
  assert.equal(ctx.inferNewRideOperatingCity({ ...uniararas, destinoLat: -22.3308, destinoLon: -47.1724, destino: 'Rua X, Conchal' }), 'araras');
  assert.equal(ctx.inferNewRideOperatingCity({ origemEncontrada: 'Avenida Dona Renata, 1500 - Centro, Araras - SP, 13600-001' }, 'conchal'), 'araras');
  assert.equal(ctx.inferNewRideOperatingCity({ origem: 'Rua Tiradentes, 800, Centro, Araras' }, 'conchal'), 'araras');
  // "Rua Araras" e nome de rua em Conchal; "Rua Conchal" e nome de rua em Araras.
  assert.equal(ctx.inferNewRideOperatingCity({ origem: 'Rua Araras, 130, Centro, Conchal' }, 'aguai'), 'conchal');
  assert.equal(ctx.inferNewRideOperatingCity({ origem: 'Rua Conchal, 50, Jardim Rollo, Araras' }, 'conchal'), 'araras');
  assert.equal(ctx.textRideCity('Rua Araras, 130 - Centro, Conchal - SP'), 'conchal');
  assert.equal(ctx.textRideCity('Rua Conchal, 50 - Jardim Rollo, Araras - SP'), 'araras');
  assert.equal(ctx.canonicalRideCity('araras'), 'araras');
  assert.equal(ctx.rideCityLabel('araras'), 'Araras');
});

test('a motoboy in Araras gets the Araras calls; in Limeira he is outside the service area', () => {
  const ctx = vm.createContext({ streetNumber, normalizeText, Math, Number, Object, ...served, cidadeDeForaDoEndereco });
  vm.runInContext(backend.slice(backend.indexOf('const RIDE_CITY_CENTERS = {'), backend.indexOf('function normalizedPersonName(')), ctx);
  vm.runInContext('this.DRIVER_CITY_KM = DRIVER_CITY_KM;', ctx);
  assert.equal(ctx.servedCityWithin({ lat: -22.3570, lon: -47.3840 }, ctx.DRIVER_CITY_KM), 'araras');
  assert.equal(ctx.servedCityWithin({ lat: -22.3744441, lon: -47.3692512 }, ctx.DRIVER_CITY_KM), 'araras', 'Uniararas');
  assert.equal(ctx.servedCityWithin({ lat: -22.5647, lon: -47.4017 }, ctx.DRIVER_CITY_KM), '', 'Limeira nao e cidade atendida');
  assert.equal(ctx.servedCityWithin({ lat: -22.48805, lon: -47.21572 }, ctx.DRIVER_CITY_KM), 'engenheiro_coelho');
  assert.equal(ctx.servedCityWithin({ lat: -22.3308, lon: -47.1724 }, ctx.DRIVER_CITY_KM), 'conchal');
  assert.deepEqual({ ...ctx.driverRideCities({ cidadeGps: 'fora' }) }, { conchal: false, aguai: false, engenheiro_coelho: false, araras: false });
  assert.deepEqual({ ...ctx.driverRideCities({ cidadeGps: 'araras' }) }, { conchal: false, aguai: false, engenheiro_coelho: false, araras: true });
  assert.equal(ctx.driverRideCities({}).conchal, true, 'quem ainda nao mandou o GPS continua em Conchal');
  // Fora da area: o servidor grava 'fora' e apaga a cidade antiga.
  const rota = backend.slice(backend.indexOf("app.post('/api/drivers/:cpf/location-city'"), backend.indexOf("app.post('/api/drivers/:cpf/earnings/summary'"));
  assert.match(rota, /cidadeGps: 'fora'/);
  assert.match(rota, /servedCityWithin\(point, DRIVER_CITY_KM\)/);
});

test('zona rural de Conchal perto de Eng. Coelho continua com os motoboys de Conchal', () => {
  const pertoDeCoelho = { lat: -22.455, lon: -47.20 };
  const cli = vm.createContext({});
  const load = (name, next) => vm.runInContext(html.slice(html.indexOf(`function ${name}(`), html.indexOf(`function ${next}(`)), cli);
  load('distanciaKmMapa', 'cidadeOperacaoPorTexto'); load('textoBusca', 'cidadesAtendidas');
  load('cidadeOperacaoPorTexto', 'cidadeMapaPorTexto');
  vm.runInContext('function coordenadaValida(p){return !!p&&Number.isFinite(Number(p.lat))&&Number.isFinite(Number(p.lon))}', cli);
  assert.equal(cli.cidadeOperacaoPorOrigem({ ...pertoDeCoelho, texto: 'Estrada 366, 170 - Estrada Para Engenheiro Coelho, Conchal - SP, 13835-000' }), 'conchal');
  // A rua pode ter nome de outra cidade: vale so o municipio no fim do endereco.
  assert.equal(cli.cidadeOperacaoPorOrigem({ lat: -22.33, lon: -47.17, texto: 'Rua Aguaí, 10 - Centro, Conchal - SP' }), 'conchal');
  const srv = vm.createContext({ streetNumber, normalizeText, Math, Number, Object, cidadeDeForaDoEndereco });
  vm.runInContext(backend.slice(backend.indexOf('function requestedPlaceHint('), backend.indexOf('function ensureResolvedPlaceMatches(')), srv);
  vm.runInContext(backend.slice(backend.indexOf('const RIDE_CITY_CENTERS = {'), backend.indexOf('function normalizedPersonName(')), srv);
  assert.equal(srv.inferNewRideOperatingCity({ origemLat: pertoDeCoelho.lat, origemLon: pertoDeCoelho.lon, origemEncontrada: 'Estrada 366, 170 - Estrada Para Engenheiro Coelho, Conchal - SP, 13835-000' }), 'conchal');
  assert.equal(srv.inferNewRideOperatingCity({ origemLat: pertoDeCoelho.lat, origemLon: pertoDeCoelho.lon }), 'engenheiro_coelho', 'sem endereco, vale a distancia');
});

test('coleta em Artur Nogueira com entrega em Conchal: motoboys de Conchal e preco com a ida ate la (app e servidor iguais)', () => {
  const coleta = { lat: -22.5731, lon: -47.1725, texto: 'Rua Dr. Sebastião Rodrigues, 120 - Centro, Artur Nogueira - SP, 13160-000, Brazil' };
  const entrega = { lat: -22.3262, lon: -47.1806, texto: 'Rua Antônio Otte, 35, Conchal - SP, 13835-000, Brazil' };
  const cli = vm.createContext({});
  const load = (name, next) => vm.runInContext(html.slice(html.indexOf(`function ${name}(`), html.indexOf(`function ${next}(`)), cli);
  load('distanciaKmMapa', 'cidadeOperacaoPorTexto'); load('textoBusca', 'cidadesAtendidas');
  vm.runInContext(html.slice(html.indexOf('const CIDADES_DE_FORA = ['), html.indexOf('function cidadeOperacaoPorOrigem(')), cli);
  vm.runInContext('function coordenadaValida(p){return !!p&&Number.isFinite(Number(p.lat))&&Number.isFinite(Number(p.lon))}', cli);
  assert.equal(cli.coletaForaDaCidade(coleta, 'Rua Dr Sebastiao Rodrigues 120, Artur Nogueira', entrega), 'conchal');
  // Coleta em Conchal (rua com nome de outra cidade) ou entrega fora das cidades atendidas: corrida normal.
  assert.equal(cli.coletaForaDaCidade({ ...entrega, texto: 'Rua Limeira, 30, Conchal - SP' }, 'Rua Limeira, 30', entrega), '');
  assert.equal(cli.coletaForaDaCidade(coleta, 'Artur Nogueira', { lat: -22.63, lon: -47.06 }), '');

  const srv = vm.createContext({ streetNumber, normalizeText, Math, Number, Object, cidadeDeForaDoEndereco });
  vm.runInContext(backend.slice(backend.indexOf('function requestedPlaceHint('), backend.indexOf('function ensureResolvedPlaceMatches(')), srv);
  vm.runInContext(backend.slice(backend.indexOf('const RIDE_CITY_CENTERS = {'), backend.indexOf('function normalizedPersonName(')), srv);
  const ride = { origemLat: coleta.lat, origemLon: coleta.lon, origemEncontrada: coleta.texto, origemDigitada: 'Rua Dr Sebastiao Rodrigues 120, Artur Nogueira',
    destinoLat: entrega.lat, destinoLon: entrega.lon, destino: 'R. Antônio Otte, 35, Conchal' };
  // Antes ia para Engenheiro Coelho (a cidade atendida mais perto da coleta).
  assert.equal(srv.pickupOutsideDestinationCity(ride), 'conchal');
  assert.equal(srv.inferNewRideOperatingCity(ride), 'conchal');
});
