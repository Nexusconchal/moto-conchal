// Entregas do MotoJÁ Food no app do motoboy. O Food roda em outro serviço; este backend confere o
// login do motoboy e fala com o Food servidor-a-servidor com FOOD_PLATFORM_KEY (a mesma chave do resumo).
// O Food também chama /api/food/notify com a chave quando um pedido fica pronto.
import { timingSafeEqual } from 'node:crypto';

// O app de corridas grava "engenheiro_coelho"; o Food usa "engenheiro-coelho".
export const CIDADE_FOOD = { conchal: 'conchal', aguai: 'aguai', engenheiro_coelho: 'engenheiro-coelho', araras: 'araras' };
const CIDADE_APP = Object.fromEntries(Object.entries(CIDADE_FOOD).map(([app, food]) => [food, app]));
export const ACOES_FOOD = ['accept', 'pickup', 'arrived', 'deliver'];

// No alerta contínuo do motoboy, a entrega do Food é uma "deliveries" com id "food-<pedido>":
// o app Android 1.0.5 já aceita esse formato. Toca enquanto o pedido estiver livre, até 15 min.
export const FOOD_OFFER_MS = 15 * 60000;
export const idOfertaFood = (orderId) => `food-${orderId}`;
export function pedidoDaOferta(id = '') {
  const m = String(id).match(/^food-([a-zA-Z0-9-]{1,64})$/);
  return m ? m[1] : null;
}

export function foodConfigurado(env = process.env) {
  return !!String(env.FOOD_URL || '').trim() && String(env.FOOD_PLATFORM_KEY || '').length >= 24;
}

// Corpo que o Food espera: CPF, nome e a cidade em que o motoboy pode pegar entrega agora
// (nenhuma quando ele desligou "Entregas"; ainda vê as que já aceitou).
export function motoboyParaFood(cpf, driver = {}, { cidade, recebeEntregas = true } = {}) {
  return { cpf, name: String(driver.nome || 'Motoboy MotoJÁ').slice(0, 70), cities: recebeEntregas && CIDADE_FOOD[cidade] ? [CIDADE_FOOD[cidade]] : [] };
}

// Pedido do MotoJá Food: o id é um UUID (as entregas das empresas do app de corridas usam outro formato).
export const ehPedidoFood = (id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(id || ''));

// Posição que o app Android manda em segundo plano (latitude/longitude/timestamp) no formato do Food.
export function posicaoParaFood(corpo = {}) {
  return {
    lat: Number(corpo.latitude),
    lon: Number(corpo.longitude),
    accuracy: Math.min(999, Math.max(1, Number(corpo.accuracy) || 50)),
    observedAt: Number(corpo.timestamp) || Date.now()
  };
}

export async function chamarFood(caminho, corpo, { env = process.env, fetcher = fetch } = {}) {
  const base = String(env.FOOD_URL || '').replace(/\/+$/, '');
  // O Food pode estar acordando no Render: espera até 25 s antes de desistir.
  const resposta = await fetcher(`${base}/api/platform/${caminho}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-motoja-key': String(env.FOOD_PLATFORM_KEY || '') },
    body: JSON.stringify(corpo),
    signal: AbortSignal.timeout(25000)
  });
  const dados = await resposta.json().catch(() => ({}));
  if (!resposta.ok) {
    const erro = new Error(dados.message || `O MotoJÁ Food respondeu ${resposta.status}.`);
    // Erro do motoboy (código errado, já aceita) volta como veio; falha do Food vira 502.
    erro.status = resposta.status >= 400 && resposta.status < 500 ? resposta.status : 502;
    erro.code = dados.error || 'food_erro';
    throw erro;
  }
  return dados;
}

export function chaveFoodConfere(recebida, env = process.env) {
  const a = Buffer.from(String(recebida || ''));
  const b = Buffer.from(String(env.FOOD_PLATFORM_KEY || ''));
  return b.length >= 24 && a.length === b.length && timingSafeEqual(a, b);
}

// Aviso que o Food manda: só o que precisa para o push (sem endereço nem telefone do cliente).
export function avisoFood(corpo = {}) {
  const cidade = CIDADE_APP[corpo.city];
  if (!cidade || !/^[a-zA-Z0-9-]{1,64}$/.test(String(corpo.orderId || ''))) return null;
  const valido = (v) => Number.isSafeInteger(v) && v >= 0;
  // O ganho do motoboy (frete menos a parte do app, mais gorjeta); pedidos antigos mandam só o frete.
  const frete = valido(corpo.earning) ? corpo.earning : valido(corpo.fee) ? corpo.fee : 0;
  return {
    orderId: String(corpo.orderId),
    cidade,
    loja: String(corpo.storeName || 'Loja').slice(0, 60),
    bairro: String(corpo.district || '').slice(0, 60),
    frete,
    km: Number.isFinite(corpo.distanceKm) ? corpo.distanceKm : null,
    // Prazo da chamada (15 min desde o pronto ou desde a loja chamar de novo).
    ate: Number.isSafeInteger(corpo.callUntil) && corpo.callUntil > Date.now() ? corpo.callUntil : Date.now() + FOOD_OFFER_MS
  };
}

// Nota que o cliente do Food deu ao motoboy MotoJÁ. Devolve null se algo não confere.
export function avaliacaoFood(corpo = {}) {
  const cpf = String(corpo.cpf || '').replace(/\D/g, '');
  const nota = Number(corpo.nota);
  const orderId = String(corpo.orderId || '');
  if (cpf.length !== 11 || !Number.isInteger(nota) || nota < 1 || nota > 5 || !/^[a-zA-Z0-9-]{1,64}$/.test(orderId)) return null;
  return { cpf, nota, orderId, comentario: String(corpo.comentario || '').trim().slice(0, 300), loja: String(corpo.loja || '').slice(0, 60), cidade: CIDADE_APP[corpo.city || corpo.cidade] || '' };
}

// Entrega do Food finalizada vira um ganho no extrato do motoboy, igual às outras entregas.
// pedido = uma linha do acerto do Food (id, code, storeName, at, share em centavos, payment, collector).
export function eventoGanhoFood(pedido = {}, dia) {
  const ganhoCentavos = Math.max(0, Math.round(Number(pedido.share || 0)));
  const emMs = Date.parse(pedido.at) || Date.now();
  const dinheiro = pedido.collector === 'motoboy' || pedido.payment === 'dinheiro';
  const loja = String(pedido.storeName || 'Loja').slice(0, 80);
  return {
    serviceId: idOfertaFood(pedido.id),
    tipo: 'entrega',
    modalidade: 'entrega',
    titulo: `${loja} · MotoJÁ Food`,
    origem: loja,
    destino: pedido.code ? `Pedido #${String(pedido.code).slice(0, 12)}` : '',
    quantidadeEntregas: 1,
    entregaNaNota: false,
    ganhoCentavos,
    quilometrosMetros: 0,
    finalizadaEmMs: emMs,
    dia,
    forma: dinheiro ? 'dinheiro' : 'app',
    recebedor: dinheiro ? '' : 'motoja',
    valorCobradoCentavos: 0
  };
}

// Push de mensagem nova no chat do pedido do Food (sem o texto: ele só aparece no app).
export function pushChatFood({ orderId, code, from }, tokens, link) {
  const quem = from === 'loja' ? 'da loja' : 'do cliente';
  return {
    tokens,
    notification: { title: `💬 Mensagem ${quem}${code ? ` · pedido #${code}` : ''}`, body: 'Abra a entrega do MotoJÁ Food para responder.' },
    webpush: { headers: { Urgency: 'high', TTL: '600' }, fcmOptions: { link } },
    data: { tipo: 'chat_food', foodOrderId: String(orderId || '') }
  };
}

// Texto dos grupos dos motoboys da cidade (Telegram e WhatsApp): só o que o motoboy ganha,
// a loja e o bairro. Endereço e telefone do cliente só aparecem no app, depois do aceite.
export function textoGrupoFood(aviso, link) {
  const valor = (aviso.frete / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  const linhas = [`🍔 NOVA ENTREGA MotoJÁ Food — você recebe ${valor}`, `Loja: ${aviso.loja}`];
  if (aviso.bairro) linhas.push(`Entregar no bairro: ${aviso.bairro}`);
  if (aviso.km != null) linhas.push(`Distância da entrega: ${String(aviso.km).replace('.', ',')} km`);
  linhas.push('', `Quem aceitar primeiro leva. Abra o app:\n${link}`);
  return linhas.join('\n');
}

export function pushEntregaFood(aviso, tokens, link) {
  const valor = (aviso.frete / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  const onde = [aviso.bairro, aviso.km != null ? `${String(aviso.km).replace('.', ',')} km` : ''].filter(Boolean).join(' • ');
  return {
    tokens,
    notification: { title: '🍔 Entrega MotoJÁ Food', body: `${aviso.loja}${onde ? ` • ${onde}` : ''} • você ganha ${valor}` },
    webpush: { headers: { Urgency: 'high', TTL: '300' }, fcmOptions: { link } },
    data: { tipo: 'entrega_food', foodOrderId: aviso.orderId }
  };
}
