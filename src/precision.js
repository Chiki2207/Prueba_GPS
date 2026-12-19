/**
 * Precisión de la ubicación sin cambiar nada en el GPS:
 *  - cleanTrack: quita "saltos" falsos (un punto que se va lejos y el siguiente vuelve) y
 *    puntos GPS con muy pocos satélites.
 *  - restingFix: si la mascota está quieta, promedia los últimos puntos GPS (cada punto suelto
 *    tiembla unos metros; el promedio queda más cerca del sitio real).
 *  - bestPosition: qué mostrar como "ubicación actual": GPS reciente antes que WiFi/antenas.
 */
import { distanceM } from "./places.js";

const MIN_SATS = 4;
const MAX_SPEED_MS = 42; // ~150 km/h: más rápido que eso es un error del GPS
const GPS_FRESH_MS = 3 * 60_000;

const goodGps = (p) => p.source === "gps" && p.valid !== false && (p.satellites == null || p.satellites >= MIN_SATS);
const speedMs = (a, b) => {
  const dt = Math.abs(b.ts - a.ts) / 1000;
  return dt > 0 ? distanceM(a, b) / dt : Infinity;
};

/** Recorrido limpio. Los puntos aproximados (WiFi, antenas, lugares) no se tocan. */
export function cleanTrack(points) {
  const gps = points.filter(goodGps);
  const spikes = new Set();
  for (let i = 1; i < gps.length - 1; i++) {
    const [a, p, b] = [gps[i - 1], gps[i], gps[i + 1]];
    const out = distanceM(a, p);
    // Salto: llega rapidísimo a un punto lejano y enseguida vuelve cerca de donde estaba.
    if (out > 100 && speedMs(a, p) > MAX_SPEED_MS && speedMs(p, b) > MAX_SPEED_MS && distanceM(a, b) < out / 2) spikes.add(p);
  }
  return points.filter((p) => (p.source === "gps" ? goodGps(p) && !spikes.has(p) : true));
}

/**
 * Promedio de los últimos puntos GPS si está quieta (velocidad ≤ 3 km/h, todos dentro de
 * `maxSpreadM`). Pesa más los puntos con más satélites. null si se está moviendo o hay pocos.
 */
export function restingFix(points, { now = Date.now(), windowMs = 10 * 60_000, maxSpreadM = 35, minPoints = 3, maxPoints = 10 } = {}) {
  const gps = cleanTrack(points).filter((p) => p.source === "gps" && !p.stored && now - p.ts <= windowMs);
  const run = [];
  for (let i = gps.length - 1; i >= 0 && run.length < maxPoints; i--) {
    if ((gps[i].speedKmh ?? 0) > 3) break;
    run.unshift(gps[i]);
  }
  if (run.length < minPoints) return null;
  const w = (p) => Math.max(1, (p.satellites ?? 6) - 3);
  const total = run.reduce((s, p) => s + w(p), 0);
  const center = {
    lat: run.reduce((s, p) => s + p.lat * w(p), 0) / total,
    lon: run.reduce((s, p) => s + p.lon * w(p), 0) / total,
  };
  if (run.some((p) => distanceM(p, center) > maxSpreadM)) return null;
  const last = run[run.length - 1];
  return { ...last, lat: center.lat, lon: center.lon, averaged: run.length, speedKmh: 0 };
}

/**
 * La mejor ubicación para mostrar:
 *  1. GPS quieto y reciente → el promedio de sus últimos puntos.
 *  2. GPS de hace menos de 3 min → ese punto, aunque después haya llegado uno por WiFi/antenas.
 *  3. Si no, la última que haya (WiFi, antenas o lugar conocido).
 */
export function bestPosition(device, recentPoints = [], now = Date.now()) {
  const last = device?.lastPosition ?? null;
  const gps = device?.lastGpsPosition ?? null;
  const gpsFresh = gps && now - gps.ts <= GPS_FRESH_MS && gps.ts <= now + 60_000;
  if (gpsFresh) {
    const fix = restingFix(recentPoints, { now });
    if (fix) return fix;
    if (!last || last.source === "gps" || gps.ts >= last.ts - GPS_FRESH_MS) return gps;
  }
  return last;
}
