// Regions (continents) for geofencing, using Cloudflare's CF-IPContinent codes.
export const REGIONS = {
  AF: 'Africa',
  AN: 'Antarctica',
  AS: 'Asia',
  EU: 'Europe',
  NA: 'North America',
  OC: 'Oceania',
  SA: 'South America',
} as const;

export type Region = keyof typeof REGIONS;

export const REGION_CODES = Object.keys(REGIONS) as Region[];

export function isRegion(code: unknown): code is Region {
  return typeof code === 'string' && code in REGIONS;
}

// Every ISO 3166-1 alpha-2 country, by continent.
const COUNTRIES_BY_REGION: Record<Region, string> = {
  AF: 'AO BF BI BJ BW CD CF CG CI CM CV DJ DZ EG EH ER ET GA GH GM GN GQ GW KE KM LR LS LY MA MG ML MR MU MW MZ NA NE NG RE RW SC SD SH SL SN SO SS ST SZ TD TG TN TZ UG YT ZA ZM ZW',
  AN: 'AQ BV GS HM TF',
  AS: 'AE AF AM AZ BD BH BN BT CC CN CX CY GE HK ID IL IN IO IQ IR JO JP KG KH KP KR KW KZ LA LB LK MM MN MO MV MY NP OM PH PK PS QA SA SG SY TH TJ TL TM TR TW UZ VN YE',
  EU: 'AD AL AT AX BA BE BG BY CH CZ DE DK EE ES FI FO FR GB GG GI GR HR HU IE IM IS IT JE LI LT LU LV MC MD ME MK MT NL NO PL PT RO RS RU SE SI SJ SK SM UA VA',
  NA: 'AG AI AW BB BL BM BQ BS BZ CA CR CU CW DM DO GD GL GP GT HN HT JM KN KY LC MF MQ MS MX NI PA PM PR SV SX TC TT UM US VC VG VI',
  OC: 'AS AU CK FJ FM GU KI MH MP NC NF NR NU NZ PF PG PN PW SB TK TO TV VU WF WS',
  SA: 'AR BO BR CL CO EC FK GF GY PE PY SR UY VE',
};

const REGION_OF_COUNTRY: Record<string, Region> = Object.fromEntries(
  REGION_CODES.flatMap((region) =>
    COUNTRIES_BY_REGION[region].split(' ').map((code) => [code, region]),
  ),
);

export const MAPPED_COUNTRIES = Object.keys(REGION_OF_COUNTRY);

// The continent of a country code, or null when unknown.
export function regionOfCountry(country?: string | null): Region | null {
  if (!country) return null;
  return REGION_OF_COUNTRY[country.trim().toUpperCase()] ?? null;
}
