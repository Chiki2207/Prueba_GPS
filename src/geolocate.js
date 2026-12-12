/**
 * Convierte redes WiFi y antenas celulares en una ubicación aproximada.
 *
 * Proveedores (mismo formato de petición, el de Google Geolocation):
 *   - Google:   si existe GOOGLE_GEOLOCATION_API_KEY (de pago, más preciso).
 *   - BeaconDB: por defecto, gratis y sin clave (https://beacondb.net).
 *   - Desactivar: GEOLOCATION_PROVIDER=off
 *
 * Ojo: el proveedor recibe las MAC de las redes WiFi que ve el GPS y las antenas.
 */

const BEACONDB_URL = "https://api.beacondb.net/v1/geolocate";
const GOOGLE_URL = "https://www.googleapis.com/geolocation/v1/geolocate";

const toDbm = (v) => (Number.isFinite(v) && v > 0 ? -v : v);

/** Arma el cuerpo de la petición. Google y BeaconDB piden al menos 2 redes WiFi. */
export function buildGeolocationRequest(w, { includeWifi = true } = {}) {
  const body = { considerIp: false };
  if (includeWifi && w.wifi?.length >= 2) {
    body.wifiAccessPoints = w.wifi.map((a) => ({ macAddress: a.mac, signalStrength: toDbm(a.signal) }));
  }
  if (w.cells?.length && w.mcc) {
    body.cellTowers = w.cells.map((c) => ({
      radioType: w.wideCells ? "lte" : "gsm",
      mobileCountryCode: w.mcc,
      mobileNetworkCode: w.mnc,
      locationAreaCode: c.lac,
      cellId: c.cid,
      signalStrength: toDbm(c.signal),
    }));
  }
  return body;
}

function signature(body) {
  const macs = (body.wifiAccessPoints ?? []).map((a) => a.macAddress).sort();
  const cells = (body.cellTowers ?? []).map((c) => `${c.mobileCountryCode}-${c.mobileNetworkCode}-${c.locationAreaCode}-${c.cellId}`).sort();
  return JSON.stringify([macs, cells]);
}

export function createGeolocator({
  provider = process.env.GEOLOCATION_PROVIDER,
  googleKey = process.env.GOOGLE_GEOLOCATION_API_KEY,
  fetchImpl = globalThis.fetch,
  cacheMs = 10 * 60_000,
  timeoutMs = 8000,
} = {}) {
  const name = provider === "off" ? "off" : googleKey ? "google" : "beacondb";
  const url = name === "google" ? `${GOOGLE_URL}?key=${encodeURIComponent(googleKey)}` : BEACONDB_URL;
  const cache = new Map();

  async function request(body) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": "gps-receiver-prueba/1.0" },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json.location) {
        return { lat: json.location.lat, lon: json.location.lng, accuracyM: Math.round(json.accuracy ?? 0), provider: name };
      }
      const reason = json.error?.errors?.[0]?.reason ?? json.error?.message ?? `HTTP ${res.status}`;
      return { error: reason === "notFound" ? "el proveedor no conoce estas redes/antenas" : reason, provider: name };
    } catch (e) {
      return { error: e.name === "AbortError" ? "tiempo de espera agotado" : e.message, provider: name };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    provider: name,
    /** Devuelve { lat, lon, accuracyM, provider, usedWifi } o { error, provider }. */
    async locate(w) {
      if (name === "off") return { error: "geolocalización desactivada", provider: name };
      const body = buildGeolocationRequest(w);
      if (!body.wifiAccessPoints && !body.cellTowers) return { error: "sin redes ni antenas suficientes", provider: name };

      const key = signature(body);
      const hit = cache.get(key);
      if (hit && Date.now() - hit.at < cacheMs) return { ...hit.result, cached: true };

      let result = { ...(await request(body)), usedWifi: Boolean(body.wifiAccessPoints) };
      // Si con WiFi + antenas no encuentra nada, intentar solo con antenas.
      if (result.error && body.wifiAccessPoints && body.cellTowers) {
        const cellsOnly = await request(buildGeolocationRequest(w, { includeWifi: false }));
        if (!cellsOnly.error) result = { ...cellsOnly, usedWifi: false };
      }
      cache.set(key, { at: Date.now(), result });
      if (cache.size > 2000) cache.delete(cache.keys().next().value);
      return result;
    },
  };
}
