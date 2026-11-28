// Cidades atendidas pelo MotoJá (mototáxi, entregas e motoboys), na ordem em que aparecem nos apps.
// Para abrir uma cidade nova: some aqui, no cadastro de ruas (conchal-gazetteer.js), no centro da
// cidade (RIDE_CITY_CENTERS do server.js) e nos apps (index.html, motoboy.html).
export const SERVED_CITIES = ['conchal', 'aguai', 'engenheiro_coelho', 'araras'];

export const SERVED_CITY_NAMES = {
  conchal: 'Conchal',
  aguai: 'Aguaí',
  engenheiro_coelho: 'Engenheiro Coelho',
  araras: 'Araras'
};

// "Conchal, Aguaí, Engenheiro Coelho e Araras"
export const SERVED_CITIES_TEXT = SERVED_CITIES.map(key => SERVED_CITY_NAMES[key])
  .reduce((text, name, index, all) => (index === 0 ? name : `${text}${index === all.length - 1 ? ' e ' : ', '}${name}`), '');

// { conchal: false, aguai: false, ... }: motoboy fora de todas as cidades atendidas.
export const noServedCities = () => Object.fromEntries(SERVED_CITIES.map(key => [key, false]));

// { conchal: false, ..., araras: true }: so a cidade onde o GPS do motoboy esta.
export const onlyServedCity = city => Object.fromEntries(SERVED_CITIES.map(key => [key, key === city]));
