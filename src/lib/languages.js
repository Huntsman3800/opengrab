// Language codes for audio-track and subtitle preferences.

const ISO1 = ('aa ab ae af ak am an ar as av ay az ba be bg bi bm bn bo br bs ca ce ch co cr cs cu cv cy da de dv dz ee el en eo es et eu fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ik io is it iu ja jv ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi mk ml mn mr ms mt my na nb nd ne ng nl nn no nr nv ny oc oj om or os pa pi pl ps pt qu rm rn ro ru rw sa sc sd se sg si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti tk tl tn to tr ts tt tw ty ug uk ur uz ve vi vo wa wo xh yi yo za zh zu').split(' ');
const REGIONAL = ['en-US', 'en-GB', 'en-AU', 'en-IN', 'es-419', 'es-ES', 'es-MX', 'fr-CA', 'fr-FR', 'pt-BR', 'pt-PT', 'de-DE', 'zh-Hans', 'zh-Hant', 'zh-HK', 'zh-TW', 'yue', 'fil'];

export const LANGUAGE_CODES = [...ISO1, ...REGIONAL, 'mul'];

const ISO2_TO_1 = {
  eng: 'en', spa: 'es', fra: 'fr', fre: 'fr', deu: 'de', ger: 'de', ita: 'it', por: 'pt', rus: 'ru', jpn: 'ja',
  kor: 'ko', zho: 'zh', chi: 'zh', ara: 'ar', hin: 'hi', nld: 'nl', dut: 'nl', pol: 'pl', tur: 'tr', swe: 'sv',
  nor: 'no', nob: 'nb', nno: 'nn', dan: 'da', fin: 'fi', ces: 'cs', cze: 'cs', ell: 'el', gre: 'el', heb: 'he',
  hun: 'hu', ind: 'id', msa: 'ms', may: 'ms', tha: 'th', ukr: 'uk', vie: 'vi', ron: 'ro', rum: 'ro', bul: 'bg',
  hrv: 'hr', srp: 'sr', slk: 'sk', slo: 'sk', slv: 'sl', cat: 'ca', eus: 'eu', baq: 'eu', glg: 'gl', fas: 'fa',
  per: 'fa', ben: 'bn', tam: 'ta', tel: 'te', urd: 'ur', tgl: 'tl', fil: 'fil', lit: 'lt', lav: 'lv', est: 'et',
  isl: 'is', ice: 'is', gle: 'ga', cym: 'cy', wel: 'cy', mar: 'mr', guj: 'gu', kan: 'kn', mal: 'ml', pan: 'pa',
  sin: 'si', nep: 'ne', khm: 'km', lao: 'lo', mya: 'my', bur: 'my', amh: 'am', swa: 'sw', zul: 'zu', xho: 'xh',
  afr: 'af', sqi: 'sq', alb: 'sq', hye: 'hy', arm: 'hy', aze: 'az', bel: 'be', bos: 'bs', kat: 'ka', geo: 'ka',
  kaz: 'kk', kir: 'ky', mkd: 'mk', mac: 'mk', mon: 'mn', tat: 'tt', tgk: 'tg', tuk: 'tk', uzb: 'uz', yid: 'yi',
  yor: 'yo', hau: 'ha', ibo: 'ig', som: 'so', lat: 'la', epo: 'eo', mlt: 'mt', ltz: 'lb', yue: 'yue', mul: 'mul',
};
const ISO1_TO_2 = Object.fromEntries(Object.entries(ISO2_TO_1).filter(([k]) => !['fre', 'ger', 'chi', 'dut', 'cze', 'gre', 'may', 'rum', 'slo', 'baq', 'per', 'ice', 'wel', 'bur', 'alb', 'arm', 'geo', 'mac'].includes(k)).map(([a, b]) => [b, a]));

/** Normalizes "en_US", "ENG", "en-us.4" (YouTube track ids) to BCP-47-ish lowercase "en-us". */
export function normalizeLang(code) {
  if (!code) return '';
  let c = String(code).trim().replace(/_/g, '-').split('.')[0].toLowerCase();
  const [primary, ...rest] = c.split('-');
  const p = ISO2_TO_1[primary] || primary;
  return [p, ...rest].join('-');
}

export function primaryLang(code) {
  return normalizeLang(code).split('-')[0];
}

/** 3-letter ISO 639-2 code used for container metadata (mp4/mkv language tags). */
export function toIso639_2(code) {
  const p = primaryLang(code);
  if (!p) return 'und';
  if (p.length === 3) return p;
  return ISO1_TO_2[p] || 'und';
}

/**
 * Picks the best candidate for an ordered list of preferred languages.
 * candidates: [{ lang, ... }]. Returns the first exact match, else the first primary-subtag match.
 */
export function pickByLanguage(candidates, preferred) {
  const prefs = (preferred || []).map(normalizeLang).filter(Boolean);
  for (const want of prefs) {
    const exact = candidates.find((c) => normalizeLang(c.lang) === want);
    if (exact) return exact;
    const prim = candidates.find((c) => primaryLang(c.lang) === want.split('-')[0]);
    if (prim) return prim;
  }
  return null;
}

let displayNames = null;
export function languageName(code, uiLang = 'en') {
  if (code === 'mul') return 'Multiple languages';
  try {
    displayNames ||= new Intl.DisplayNames([uiLang], { type: 'language' });
    const n = displayNames.of(code);
    return n && n !== code ? n : code;
  } catch {
    return code;
  }
}

