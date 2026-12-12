import fs from "node:fs";
import path from "node:path";

/**
 * Convierte redes WiFi y antenas celulares en una ubicación aproximada.
 *
 * Proveedores (mismo formato de petición, el de Google Geolocation):
 *   - Google:   principal si existe GOOGLE_GEOLOCATION_API_KEY (más preciso).
 *   - BeaconDB: respaldo gratis y sin clave (https://beacondb.net). Se usa si Google no
 *               responde, no conoce las redes o se llegó al tope de consultas.
 *   - Desactivar: GEOLOCATION_PROVIDER=off · Solo BeaconDB: GEOLOCATION_PROVIDER=beacondb
 *
 * Para que Google no cobre: cuenta cada consulta del mes (hora del Pacífico, como factura
 * Google) y al llegar al tope deja de usarlo hasta el mes siguiente. La consulta se "reserva"
 * antes de enviarla, así que ni con varias a la vez se pasa del tope.
 *   GOOGLE_GEOLOCATION_MONTHLY_LIMIT (9999: Google regala 10.000 al mes)
 *   GOOGLE_GEOLOCATION_DAILY_LIMIT   (opcional; sin tope diario si no se pone)
 *
 * Además recuerda las antenas que ya ubicó (data/cells-learned.json): la misma antena no se
 * vuelve a preguntar. Las redes WiFi las aprende PlaceBook (ver topin.js).
 *
 * Ojo: el proveedor recibe las MAC de las redes WiFi que ve el GPS y las antenas.
 */

const BEACONDB_URL = "https://api.beacondb.net/v1/geolocate";
const GOOGLE_URL = "https://www.googleapis.com/geolocation/v1/geolocate";
const CELL_TTL_MS = 30 * 86_400_000;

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

/** Antena principal (la primera que reporta el GPS). */
const servingCell = (w) => (w.cells?.length && w.mcc ? `${w.mcc}-${w.mnc}-${w.cells[0].lac}-${w.cells[0].cid}` : null);

/** Mes y día como los cuenta Google para facturar (hora del Pacífico). */
export function billingPeriod(ms) {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
  return { month: day.slice(0, 7), day };
}

function readJson(file, fallback) {
  try {
    return file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data));
  } catch (e) {
    console.error("[GEO] no se pudo guardar", path.basename(file), e.message);
  }
}

export function createGeolocator({
  provider = process.env.GEOLOCATION_PROVIDER,
  googleKey = process.env.GOOGLE_GEOLOCATION_API_KEY,
  fetchImpl = globalThis.fetch,
  cacheMs = 10 * 60_000,
  timeoutMs = 8000,
  dir = null,
  monthlyLimit = Number(process.env.GOOGLE_GEOLOCATION_MONTHLY_LIMIT) || 9999,
  dailyLimit = Number(process.env.GOOGLE_GEOLOCATION_DAILY_LIMIT) || Infinity,
  now = Date.now,
} = {}) {
  const backends = [];
  if (provider !== "off") {
    if (googleKey && provider !== "beacondb") backends.push({ name: "google", url: `${GOOGLE_URL}?key=${encodeURIComponent(googleKey)}` });
    backends.push({ name: "beacondb", url: BEACONDB_URL });
  }
  const name = backends[0]?.name ?? "off";
  const cache = new Map();

  // Consultas del mes/día (persisten en data/geo-usage.json para no perder la cuenta al reiniciar).
  const usageFile = dir ? path.join(dir, "geo-usage.json") : null;
  let usage = readJson(usageFile, {});
  function roll() {
    const p = billingPeriod(now());
    if (usage.month !== p.month) usage = { month: p.month, day: p.day, google: 0, googleToday: 0, fallback: 0, learnedHits: 0 };
    else if (usage.day !== p.day) Object.assign(usage, { day: p.day, googleToday: 0 });
  }
  const googleAllowed = () => {
    roll();
    return usage.google < monthlyLimit && usage.googleToday < dailyLimit;
  };
  function count(field) {
    roll();
    usage[field] = (usage[field] ?? 0) + 1;
    writeJson(usageFile, usage);
  }
  /** Reserva la consulta antes de enviarla (Node atiende una cosa a la vez: no hay carreras). */
  function reserve(backend) {
    if (backend.name !== "google") {
      count("fallback");
      return true;
    }
    if (!googleAllowed()) return false;
    usage.google += 1;
    usage.googleToday += 1;
    writeJson(usageFile, usage);
    return true;
  }

  // Antenas ya ubicadas: { "732-101-lac-cid": { lat, lon, accuracyM, ts } }
  const cellsFile = dir ? path.join(dir, "cells-learned.json") : null;
  const cells = new Map(Object.entries(readJson(cellsFile, {})));

  async function request(backend, body) {
    if (!reserve(backend)) return { error: "tope del mes alcanzado", provider: backend.name, capped: true };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(backend.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": "gps-receiver-prueba/1.0" },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json.location) {
        return { lat: json.location.lat, lon: json.location.lng, accuracyM: Math.round(json.accuracy ?? 0), provider: backend.name };
      }
      const reason = json.error?.errors?.[0]?.reason ?? json.error?.message ?? `HTTP ${res.status}`;
      return { error: reason === "notFound" ? "no conoce estas redes/antenas" : reason, provider: backend.name };
    } catch (e) {
      return { error: e.name === "AbortError" ? "tiempo de espera agotado" : e.message, provider: backend.name };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Un proveedor: WiFi + antenas y, si no las conoce, solo antenas. */
  async function attempt(backend, w, body) {
    let result = { ...(await request(backend, body)), usedWifi: Boolean(body.wifiAccessPoints) };
    if (result.error && body.wifiAccessPoints && body.cellTowers) {
      const cellsOnly = await request(backend, buildGeolocationRequest(w, { includeWifi: false }));
      if (!cellsOnly.error) result = { ...cellsOnly, usedWifi: false };
    }
    return result;
  }

  return {
    provider: name,
    describe: () => (backends.length > 1 ? `${name} (respaldo gratis: ${backends.slice(1).map((b) => b.name).join(", ")})` : name),
    /** Consultas de este mes y si Google está frenado por el tope. */
    stats() {
      roll();
      return {
        provider: name,
        month: usage.month,
        google: usage.google,
        googleToday: usage.googleToday,
        monthlyLimit,
        dailyLimit: Number.isFinite(dailyLimit) ? dailyLimit : null,
        fallback: usage.fallback ?? 0,
        learnedHits: usage.learnedHits ?? 0,
        googleBlocked: backends.some((b) => b.name === "google") && !googleAllowed(),
        cellsLearned: cells.size,
      };
    },
    /** Sumar una ubicación resuelta con datos propios (para las estadísticas). */
    countLearned() {
      count("learnedHits");
    },
    /** Devuelve { lat, lon, accuracyM, provider, usedWifi } o { error, provider }. */
    async locate(w) {
      if (!backends.length) return { error: "geolocalización desactivada", provider: name };
      const body = buildGeolocationRequest(w);
      if (!body.wifiAccessPoints && !body.cellTowers) return { error: "sin redes ni antenas suficientes", provider: name };

      const key = signature(body);
      const hit = cache.get(key);
      if (hit && now() - hit.at < cacheMs) return { ...hit.result, cached: true };

      // Sin WiFi útil: si esta antena ya se ubicó antes, gratis.
      const cellKey = servingCell(w);
      const known = cellKey && cells.get(cellKey);
      if (!body.wifiAccessPoints && known && now() - known.ts < CELL_TTL_MS) {
        count("learnedHits");
        return { lat: known.lat, lon: known.lon, accuracyM: known.accuracyM, provider: "antenas aprendidas", usedWifi: false, learned: true };
      }

      let result = null;
      const problems = [];
      for (const backend of backends) {
        if (backend.name === "google" && !googleAllowed()) {
          problems.push("google: tope del mes alcanzado");
          continue;
        }
        result = await attempt(backend, w, body);
        if (!result.error) break;
        problems.push(`${backend.name}: ${result.error}`);
      }
      if (!result || result.error) result = { error: problems.join(" · ") || "sin proveedor", provider: result?.provider ?? name };

      // Aprender la antena principal cuando se ubicó solo con antenas.
      if (!result.error && !result.usedWifi && cellKey) {
        cells.set(cellKey, { lat: result.lat, lon: result.lon, accuracyM: result.accuracyM, ts: now() });
        writeJson(cellsFile, Object.fromEntries(cells));
      }
      cache.set(key, { at: now(), result });
      if (cache.size > 2000) cache.delete(cache.keys().next().value);
      return result;
    },
  };
}
