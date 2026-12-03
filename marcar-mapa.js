(() => {
  'use strict';
  // "Marcar no mapa": quando o mapa nao acha a rua (rua nova, cidade de fora), o cliente toca em cima
  // do local e o campo recebe as coordenadas. O calculo usa esse ponto e mede os km pela rua.
  const CENTROS = {
    conchal: [-22.3308, -47.1724], aguai: [-22.0572, -46.9781], 'engenheiro coelho': [-22.48805, -47.21572],
    araras: [-22.3569, -47.3842], 'artur nogueira': [-22.5731, -47.1725], 'arthur nogueira': [-22.5731, -47.1725],
    holambra: [-22.6331, -47.0556], 'santo antonio de posse': [-22.6061, -46.9192], limeira: [-22.5647, -47.4017],
    americana: [-22.7392, -47.3311], campinas: [-22.9056, -47.0608], cosmopolis: [-22.6458, -47.1961],
    leme: [-22.1856, -47.3903], pirassununga: [-21.9961, -47.4258], 'rio claro': [-22.4114, -47.5614],
    'mogi mirim': [-22.4319, -46.9578], 'mogi guacu': [-22.3675, -46.9428], 'martinho prado': [-22.2895, -47.135],
    'estiva gerbi': [-22.2708, -46.9478]
  };
  const normal = (v) => String(v || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

  function centroDoTexto(texto) {
    const t = normal(texto);
    const coord = t.match(/(-?\d{1,2}[.,]\d{3,})\s*,\s*(-?\d{1,3}[.,]\d{3,})/);
    if (coord) {
      const lat = Number(coord[1].replace(',', '.')), lon = Number(coord[2].replace(',', '.'));
      if (lat >= -25 && lat <= -20 && lon >= -50 && lon <= -44) return { ponto: [lat, lon], zoom: 17 };
    }
    for (const [nome, ponto] of Object.entries(CENTROS)) if (new RegExp(`\\b${nome}\\b`).test(t)) return { ponto, zoom: 15 };
    return null;
  }

  function abrir(campo, botao) {
    const input = document.getElementById(campo);
    if (!input || !window.L) return;
    const outro = document.getElementById(campo === 'origem' ? 'destino' : 'origem');
    const inicio = centroDoTexto(input.value) || centroDoTexto(outro?.value) || { ponto: CENTROS.conchal, zoom: 14 };
    const fundo = document.createElement('div');
    fundo.style.cssText = 'position:fixed;inset:0;z-index:30000;background:rgba(0,0,0,.75);display:flex;align-items:center;justify-content:center;padding:12px;box-sizing:border-box';
    fundo.innerHTML = `<div role="dialog" aria-modal="true" aria-label="Marcar no mapa" style="width:min(560px,100%);height:min(640px,100%);background:#11151f;color:#f3f5f8;border-radius:18px;border:1px solid rgba(255,154,0,.45);display:flex;flex-direction:column;overflow:hidden;font-family:inherit">
      <div style="padding:14px 16px 10px"><strong style="font-size:1.05rem">📍 Toque em cima do local exato</strong><div style="font-size:.85rem;color:#aeb4c3;margin-top:4px">Aproxime o mapa com dois dedos (ou a rodinha do mouse) até ver a rua e toque na casa. Dá para arrastar o alfinete.</div></div>
      <div data-mapa style="flex:1;min-height:260px"></div>
      <div style="padding:12px 16px;display:grid;gap:8px">
        <div data-ponto style="font-size:.85rem;color:#ffd38a">Nenhum ponto marcado ainda.</div>
        <button type="button" data-usar disabled style="padding:13px;border-radius:14px;border:0;background:#25d366;color:#05200f;font:inherit;font-weight:900;font-size:1rem;opacity:.5">Usar este ponto</button>
        <button type="button" data-cancelar style="padding:10px;border:0;background:none;color:#aeb4c3;font:inherit;font-weight:800">Cancelar</button>
      </div>
    </div>`;
    document.body.appendChild(fundo);
    const L = window.L;
    const mapa = L.map(fundo.querySelector('[data-mapa]'), { zoomControl: true }).setView(inicio.ponto, inicio.zoom);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap' }).addTo(mapa);
    setTimeout(() => mapa.invalidateSize(), 60);
    let marcador = null;
    const usar = fundo.querySelector('[data-usar]');
    const texto = fundo.querySelector('[data-ponto]');
    const marcar = (latlng) => {
      if (!marcador) {
        const icone = L.divIcon({ className: '', html: '<div style="font-size:36px;line-height:36px;filter:drop-shadow(0 2px 3px rgba(0,0,0,.6))">📍</div>', iconSize: [36, 36], iconAnchor: [18, 34] });
        marcador = L.marker(latlng, { draggable: true, icon: icone }).addTo(mapa);
        marcador.on('dragend', () => marcar(marcador.getLatLng()));
      } else marcador.setLatLng(latlng);
      texto.textContent = `Ponto marcado: ${latlng.lat.toFixed(6)}, ${latlng.lng.toFixed(6)}`;
      usar.disabled = false;
      usar.style.opacity = '1';
    };
    mapa.on('click', (e) => marcar(e.latlng));
    const fechar = () => { mapa.remove(); fundo.remove(); };
    fundo.querySelector('[data-cancelar]').onclick = fechar;
    usar.onclick = () => {
      if (!marcador) return;
      const { lat, lng } = marcador.getLatLng();
      input.value = `${lat.toFixed(6)}, ${lng.toFixed(6)}`;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      if (botao) botao.textContent = '📍 Ponto marcado no mapa ✓ (toque para mudar)';
      fechar();
    };
  }

  document.addEventListener('click', (event) => {
    const botao = event.target.closest('[data-marcar-mapa]');
    if (!botao) return;
    event.preventDefault();
    abrir(botao.dataset.marcarMapa, botao);
  });
})();
