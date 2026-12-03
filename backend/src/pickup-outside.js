// Coleta numa cidade de fora (ex.: Artur Nogueira) com entrega numa cidade atendida (ex.: Conchal):
// o motoboy sai da cidade da entrega, vai buscar e volta. O preco conta esse caminho todo pelo GPS
// (entrega -> coleta -> entrega) e a chamada toca para os motoboys da cidade da entrega.
// A mesma regra roda no app do cliente (index.html, coletaForaDaCidade), para o preco bater.

export const CIDADES_DE_FORA = [
  'artur nogueira', 'arthur nogueira', 'holambra', 'santo antonio de posse', 'limeira', 'americana',
  'campinas', 'cosmopolis', 'leme', 'pirassununga', 'rio claro', 'mogi mirim'
];

function normal(value) {
  return String(value || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

// "..., Artur Nogueira - SP, 13160-000" (endereco achado no mapa) ou ", Artur Nogueira" depois da
// rua (endereco digitado). "Rua Limeira" sozinha nao conta: a cidade vem depois de virgula ou hifen.
export function cidadeDeForaDoEndereco(...textos) {
  for (const texto of textos) {
    const t = normal(texto);
    const achada = CIDADES_DE_FORA.find((cidade) =>
      new RegExp(`\\b${cidade}\\s*-\\s*(?:sp|sao paulo)\\b`).test(t) || new RegExp(`[,\\-]\\s*${cidade}\\b`).test(t));
    if (achada) return achada.replace('arthur', 'artur');
  }
  return '';
}
