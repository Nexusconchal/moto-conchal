// Repasse dos representantes de cada cidade: R$ 0,50 por entrega finalizada (das empresas e avulsas do app),
// pago por semana (segunda a domingo, horário de Brasília), separado pela cidade onde a entrega foi feita.
// Não entram as entregas de plano com motoboy fixo nem a diária do MotoJá Exclusivo.
import { SERVED_CITIES, SERVED_CITY_NAMES } from './served-cities.js';

export const REPASSE_POR_ENTREGA = Number(process.env.REPASSE_REPRESENTANTE_AVULSA || 0.5);

const DIA_MS = 86400000;
const centavos = (v) => Math.round(Number(v || 0) * 100);
const reais = (c) => Math.round(c) / 100;

// Data (AAAA-MM-DD) em Brasília e o dia da semana (0 = domingo).
function diaSP(ms) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { data: `${p.year}-${p.month}-${p.day}`, dia: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday) };
}
const somaDias = (data, n) => new Date(Date.parse(`${data}T12:00:00Z`) + n * DIA_MS).toISOString().slice(0, 10);

// Segunda-feira (AAAA-MM-DD) da semana do momento, em Brasília.
export function semanaDe(ms) {
  const { data, dia } = diaSP(ms);
  return somaDias(data, -((dia + 6) % 7));
}

// Semana válida para marcar como paga: AAAA-MM-DD e segunda-feira.
export function semanaValida(semana) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(semana || '')) && semanaDe(Date.parse(`${semana}T15:00:00Z`)) === semana;
}

// Entrega de empresa que entra no repasse: finalizada e sem motoboy fixo (plano) nem MotoJá Exclusivo.
export function entregaEmpresaNoRepasse(delivery = {}) {
  if (delivery.status !== 'finalizada') return false;
  if (String(delivery.motoboyExclusivoCpf || '').replace(/\D/g, '').length === 11) return false;
  return delivery.tipo !== 'servico_exclusivo';
}

// Quantas entregas a chamada da empresa teve (cada parada é uma entrega).
export function entregasDaChamada(delivery = {}) {
  return Math.max(1, Math.floor(Number(delivery.paradas) || 1));
}

// entregas: [{ quandoMs, cidade, tipo: 'empresa' | 'avulsa', quantidade }]. Devolve as últimas `semanas` semanas
// (a atual primeiro), mesmo as sem entrega, com cada cidade atendida, quantas entregas de cada tipo e quanto pagar.
export function repasseSemanal(entregas, { semanas = 8, agoraMs = Date.now(), valor = REPASSE_POR_ENTREGA, pagos = [] } = {}) {
  const atual = semanaDe(agoraMs);
  const lista = Array.from({ length: semanas }, (_, i) => somaDias(atual, -7 * i));
  const conta = new Map(lista.map((s) => [s, new Map(SERVED_CITIES.map((c) => [c, { empresas: 0, avulsas: 0 }]))]));
  for (const e of entregas) {
    if (!Number.isFinite(e.quandoMs)) continue;
    const porCidade = conta.get(semanaDe(e.quandoMs));
    if (!porCidade) continue;
    const cidade = porCidade.get(porCidade.has(e.cidade) ? e.cidade : 'conchal');
    const n = Math.max(1, Math.floor(Number(e.quantidade) || 1));
    if (e.tipo === 'empresa') cidade.empresas += n;
    else cidade.avulsas += n;
  }
  const pago = new Map(pagos.map((p) => [`${p.semana}_${p.cidade}`, p]));
  return lista.map((semana) => {
    const cidades = SERVED_CITIES.map((cidade) => {
      const { empresas, avulsas } = conta.get(semana).get(cidade), n = empresas + avulsas, marca = pago.get(`${semana}_${cidade}`);
      return { cidade, nome: SERVED_CITY_NAMES[cidade], empresas, avulsas, entregas: n, valor: reais(n * centavos(valor)), pagoEm: marca?.pagoEmMs || null, pagoValor: marca ? marca.valor : null };
    });
    const soma = (campo) => cidades.reduce((t, c) => t + c[campo], 0);
    const total = soma('entregas');
    return { semana, inicio: semana, fim: somaDias(semana, 6), atual: semana === atual, empresas: soma('empresas'), avulsas: soma('avulsas'), entregas: total, valor: reais(total * centavos(valor)), cidades };
  });
}
