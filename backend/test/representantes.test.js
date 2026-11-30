import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { semanaDe, semanaValida, repasseSemanal, entregaEmpresaNoRepasse, entregasDaChamada } from '../src/representantes.js';

const sp = (texto) => Date.parse(`${texto}-03:00`); // horário de Brasília

test('a semana vai de segunda a domingo no horário de Brasília', () => {
  assert.equal(semanaDe(sp('2026-11-29T23:30:00')), '2026-11-23', 'domingo à noite ainda é a semana que começou na segunda 23/11');
  assert.equal(semanaDe(sp('2026-11-30T00:10:00')), '2026-11-30', 'segunda de madrugada já é a semana nova');
  assert.equal(semanaDe(sp('2026-11-25T12:00:00')), '2026-11-23');
});

test('marcar como pago aceita a segunda-feira da semana (antes recusava qualquer data)', () => {
  assert.equal(semanaValida('2026-11-23'), true);
  assert.equal(semanaValida('2026-11-24'), false, 'terça não é começo de semana');
  assert.equal(semanaValida('23/11/2026'), false);
  assert.equal(semanaValida(''), false);
});

test('entrega de empresa conta por parada e fica de fora com motoboy fixo ou MotoJá Exclusivo', () => {
  assert.equal(entregaEmpresaNoRepasse({ status: 'finalizada', tipo: 'entrega_empresarial' }), true);
  assert.equal(entregaEmpresaNoRepasse({ status: 'cancelada', tipo: 'entrega_empresarial' }), false);
  assert.equal(entregaEmpresaNoRepasse({ status: 'finalizada', motoboyExclusivoCpf: '123.456.789-01' }), false, 'plano com motoboy fixo');
  assert.equal(entregaEmpresaNoRepasse({ status: 'finalizada', tipo: 'servico_exclusivo' }), false, 'diária do MotoJá Exclusivo');
  assert.equal(entregasDaChamada({ paradas: 4 }), 4);
  assert.equal(entregasDaChamada({}), 1);
});

test('R$ 0,50 por entrega (empresas + avulsas), por semana e por cidade, com as semanas já pagas', () => {
  const entregas = [
    { quandoMs: sp('2026-11-24T19:00:00'), cidade: 'conchal', tipo: 'avulsa' },
    { quandoMs: sp('2026-11-25T20:00:00'), cidade: 'conchal', tipo: 'empresa', quantidade: 3 },
    { quandoMs: sp('2026-11-28T21:00:00'), cidade: 'araras', tipo: 'avulsa' },
    { quandoMs: sp('2026-11-18T12:00:00'), cidade: 'conchal', tipo: 'empresa', quantidade: 1 },
    { quandoMs: sp('2026-11-30T09:00:00'), cidade: 'aguai', tipo: 'avulsa' },
    { quandoMs: sp('2026-10-01T09:00:00'), cidade: 'conchal', tipo: 'avulsa' } // fora das 3 semanas
  ];
  const r = repasseSemanal(entregas, { semanas: 3, agoraMs: sp('2026-12-01T10:00:00'), valor: 0.5, pagos: [{ semana: '2026-11-23', cidade: 'conchal', valor: 2, pagoEmMs: 123 }] });
  assert.deepEqual(r.map((s) => s.semana), ['2026-11-30', '2026-11-23', '2026-11-16']);
  assert.equal(r[0].atual, true);
  assert.equal(r[0].fim, '2026-12-06');
  const passada = r[1];
  assert.deepEqual([passada.empresas, passada.avulsas, passada.entregas, passada.valor], [3, 2, 5, 2.5]);
  const conchal = passada.cidades.find((c) => c.cidade === 'conchal'), araras = passada.cidades.find((c) => c.cidade === 'araras');
  assert.deepEqual([conchal.empresas, conchal.avulsas, conchal.entregas, conchal.valor, conchal.pagoEm], [3, 1, 4, 2, 123]);
  assert.deepEqual([araras.entregas, araras.valor, araras.pagoEm], [1, 0.5, null]);
  assert.equal(r[0].cidades.find((c) => c.cidade === 'aguai').valor, 0.5);
  assert.equal(r[2].valor, 0.5);
  assert.equal(r[2].cidades.length, 4, 'todas as cidades atendidas aparecem, mesmo com zero');
});

test('servidor: rotas do repasse só para o dono, com entregas de empresas e avulsas finalizadas', () => {
  const fonte = fs.readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const rota = fonte.slice(fonte.indexOf("app.get('/api/admin/representantes'"), fonte.indexOf("app.get('/api/admin/repasses'"));
  for (const trecho of [
    "app.get('/api/admin/representantes', assertOwner",
    "where('modalidade', '==', 'entrega_avulsa')",
    "ride.status === 'finalizada'",
    "collection('entregas').where('finalizadaEm', '>=', desde)",
    'filter(entregaEmpresaNoRepasse)',
    "app.post('/api/admin/representantes/pago', assertOwner",
    'semanaValida(semana)'
  ]) assert.ok(rota.includes(trecho), `falta na rota: ${trecho}`);
});
