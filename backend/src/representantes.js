// Repasse dos representantes de cada cidade: R$ 0,50 por entrega avulsa finalizada, pago por semana
// (segunda a domingo, horário de Brasília), separado pela cidade onde a entrega foi feita.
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

// entregas: [{ quandoMs, cidade }]. Devolve as últimas `semanas` semanas (a atual primeiro), mesmo as sem entrega,
// com cada cidade atendida, quantas entregas e quanto pagar.
export function repasseSemanal(entregas, { semanas = 8, agoraMs = Date.now(), valor = REPASSE_POR_ENTREGA, pagos = [] } = {}) {
  const atual = semanaDe(agoraMs);
  const lista = Array.from({ length: semanas }, (_, i) => somaDias(atual, -7 * i));
  const conta = new Map(lista.map((s) => [s, new Map(SERVED_CITIES.map((c) => [c, 0]))]));
  for (const e of entregas) {
    if (!Number.isFinite(e.quandoMs)) continue;
    const porCidade = conta.get(semanaDe(e.quandoMs));
    if (!porCidade) continue;
    const cidade = porCidade.has(e.cidade) ? e.cidade : 'conchal';
    porCidade.set(cidade, porCidade.get(cidade) + 1);
  }
  const pago = new Map(pagos.map((p) => [`${p.semana}_${p.cidade}`, p]));
  return lista.map((semana) => {
    const cidades = SERVED_CITIES.map((cidade) => {
      const n = conta.get(semana).get(cidade), marca = pago.get(`${semana}_${cidade}`);
      return { cidade, nome: SERVED_CITY_NAMES[cidade], entregas: n, valor: reais(n * centavos(valor)), pagoEm: marca?.pagoEmMs || null, pagoValor: marca ? marca.valor : null };
    });
    const total = cidades.reduce((t, c) => t + c.entregas, 0);
    return { semana, inicio: semana, fim: somaDias(semana, 6), atual: semana === atual, entregas: total, valor: reais(total * centavos(valor)), cidades };
  });
}
