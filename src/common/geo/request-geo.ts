import { AsyncLocalStorage } from 'async_hooks';
import { isISO31661Alpha2 } from 'class-validator';
import { clientIp, lookupGeo } from '../../modules/analytics/analytics-context.util';
import { isRegion, Region, regionOfCountry } from './regions';

export interface GeoLocation {
  country: string | null;
  region: Region | null;
}

export const NO_LOCATION: GeoLocation = { country: null, region: null };

// Cloudflare sends XX for unknown and T1 for Tor; neither is a real country.
function headerCountry(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const code = value.trim().toUpperCase();
  if (code === 'XX' || code === 'T1') return null;
  return isISO31661Alpha2(code) ? code : null;
}

// Where a request comes from, by IP. Trusts Cloudflare's headers (the API is only reachable
// through the tunnel) and falls back to a local geoip lookup of CF-Connecting-IP.
export function geoFromRequest(req: any): GeoLocation {
  const headers = req?.headers ?? {};
  const country =
    headerCountry(headers['cf-ipcountry']) ??
    headerCountry(lookupGeo(clientIp(req)).country);
  const continent = typeof headers['cf-ipcontinent'] === 'string'
    ? headers['cf-ipcontinent'].trim().toUpperCase()
    : '';
  return {
    country,
    region: isRegion(continent) ? continent : regionOfCountry(country),
  };
}

// The current request's IP location, for services that only get a user id.
const store = new AsyncLocalStorage<GeoLocation>();

export function geoContextMiddleware(req: any, _res: unknown, next: () => void) {
  let geo = NO_LOCATION;
  try {
    geo = geoFromRequest(req);
  } catch {
    // Location is best-effort; a failed lookup means "unknown".
  }
  req.geo = geo;
  store.run(geo, next);
}

// Null outside an HTTP request (jobs, sockets).
export function currentRequestGeo(): GeoLocation | null {
  return store.getStore() ?? null;
}
