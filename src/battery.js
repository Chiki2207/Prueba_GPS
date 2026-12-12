/**
 * Batería del GPS: historial, cuánto le queda y alertas.
 *
 * El equipo manda el porcentaje en el mensaje de estado (0x13), más o menos cada 8 minutos.
 * El porcentaje sale del voltaje y va a saltos (24 % durante una hora y luego 22 %), por eso
 * la duración se calcula con una recta sobre todo el tramo y no con dos lecturas sueltas.
 */

const HOUR_MS = 3_600_000;

/** Niveles en los que se avisa batería baja (cada uno una sola vez por descarga). */
export const LOW_LEVELS = [20, 10, 5];

/** ~3 días de historial con un estado cada 8 minutos. */
export const HISTORY_MAX = 600;

export function pushSample(history, sample, max = HISTORY_MAX) {
  const list = Array.isArray(history) ? history : [];
  list.push(sample);
  if (list.length > max) list.splice(0, list.length - max);
  return list;
}

/** Pendiente en % por hora (mínimos cuadrados). */
function slopePerHour(points) {
  const t0 = points[0].ts;
  const xs = points.map((p) => (p.ts - t0) / HOUR_MS);
  const ys = points.map((p) => p.battery);
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let num = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    den += (xs[i] - mx) ** 2;
  }
  return den ? num / den : 0;
}

const round1 = (n) => Math.round(n * 10) / 10;

const MIN_MS = 60_000;

/**
 * Consumo típico medido con el ZX910 el 11-dic-2026 reportando cada 1 minuto: entre 1,5 y
 * 2,5 % por hora. Se usa el valor alto (conservador) hasta que el equipo tenga datos propios.
 * Clave = intervalo de reporte en segundos.
 */
export const TYPICAL_DRAIN = { 60: 2.5 };

/** Consumo de referencia: el aprendido del equipo o el típico; si no hay del mismo intervalo, el más cercano por debajo. */
export function referenceDrain(profile, intervalSec) {
  const table = { ...TYPICAL_DRAIN, ...(profile ?? {}) };
  const keys = Object.keys(table).map(Number).filter((k) => table[k] > 0).sort((a, b) => a - b);
  if (!keys.length) return null;
  if (intervalSec && table[intervalSec]) return { rate: table[intervalSec], intervalSec, exact: true };
  let k = keys[0];
  for (const x of keys) if (intervalSec && x <= intervalSec) k = x;
  return { rate: table[k], intervalSec: k, exact: false };
}

/** Inicio del tramo actual (mismo estado: cargando o sin cargar) dentro de la ventana. */
function segmentStart(history, windowMs) {
  const last = history[history.length - 1];
  const charging = Boolean(last.charging);
  let i = history.length - 1;
  while (i > 0 && Boolean(history[i - 1].charging) === charging && last.ts - history[i - 1].ts <= windowMs) i--;
  return i;
}

/**
 * Consumo medido solo con las lecturas del tramo sin cargador actual. Los primeros 10 min
 * después de desconectar el cargador no cuentan: el voltaje todavía está "inflado".
 */
export function measuredDrain(history, { windowMs = 24 * HOUR_MS, minSpanMs = 30 * MIN_MS } = {}) {
  if (!Array.isArray(history) || history.length < 3) return null;
  const last = history[history.length - 1];
  if (last.charging) return null;
  const i = segmentStart(history, windowMs);
  let seg = history.slice(i);
  if (i > 0 && history[i - 1].charging) seg = seg.filter((s) => s.ts >= seg[0].ts + 10 * MIN_MS);
  if (seg.length < 3) return null;
  const spanMs = last.ts - seg[0].ts;
  if (spanMs < minSpanMs) return null;
  return { rate: Math.max(0, -slopePerHour(seg)), spanMs, samples: seg.length };
}

/** Cada cuánto llegan las lecturas de batería (mediana de las últimas). */
function readingEveryMs(history) {
  const recent = history.slice(-10);
  const gaps = recent.slice(1).map((s, i) => s.ts - recent[i].ts).filter((g) => g > 30_000 && g < 2 * HOUR_MS).sort((a, b) => a - b);
  return gaps.length ? gaps[Math.floor(gaps.length / 2)] : null;
}

/**
 * Cuánto le queda. Desde la primera lectura da un número con el consumo de referencia y lo
 * va corrigiendo con lo que mide el propio equipo (a las 3 h de datos pesa 85 % lo medido).
 *  - sin cargar: ratePerHour, hoursLeft, hoursFullCharge, method ("típico" | "mixto" | "medido")
 *  - cargando:   ratePerHour, hoursToFull (cuando hay 15 min de lecturas)
 * El panel descuenta el tiempo pasado desde lastTs para que la cuenta baje en vivo.
 */
export function estimateBattery(history, { intervalSec = null, profile = null, windowMs = 24 * HOUR_MS } = {}) {
  if (!Array.isArray(history) || !history.length) return null;
  const last = history[history.length - 1];
  const charging = Boolean(last.charging);
  const every = readingEveryMs(history);
  const base = { charging, battery: last.battery, lastTs: last.ts, readingEveryMin: every ? Math.round(every / MIN_MS) : null };

  if (charging) {
    if (last.battery >= 100) return { ...base, ready: true, full: true };
    const seg = history.slice(segmentStart(history, windowMs));
    const spanMs = last.ts - seg[0].ts;
    if (seg.length >= 3 && spanMs >= 15 * MIN_MS) {
      const s = slopePerHour(seg);
      if (s >= 0.5) return { ...base, ready: true, method: "medido", ratePerHour: round1(s), hoursToFull: round1((100 - last.battery) / s) };
    }
    return { ...base, ready: false, reason: "Midiendo la carga" };
  }

  const own = measuredDrain(history, { windowMs });
  const ref = referenceDrain(profile, intervalSec);
  let rate = null;
  let method = null;
  if (own && ref) {
    const w = Math.min(0.85, own.spanMs / (3 * HOUR_MS));
    rate = w * own.rate + (1 - w) * ref.rate;
    method = w >= 0.85 ? "medido" : "mixto";
  } else if (own) {
    rate = own.rate;
    method = "medido";
  } else if (ref) {
    rate = ref.rate;
    method = "típico";
  }
  if (!rate || rate < 0.2) return { ...base, ready: false, reason: "Midiendo el consumo" };
  return {
    ...base,
    ready: true,
    method,
    ratePerHour: round1(rate),
    hoursLeft: round1(last.battery / rate),
    hoursFullCharge: Math.round(100 / rate),
    measuredMin: own ? Math.round(own.spanMs / MIN_MS) : 0,
    // El consumo de referencia es de otro intervalo de reporte: el número es aproximado.
    approxInterval: method !== "medido" && ref && !ref.exact ? ref.intervalSec : null,
  };
}

/**
 * Aprende el consumo del equipo por intervalo de reporte, con 2 h o más de lecturas sin cargador.
 * Devuelve el perfil nuevo o el mismo si no hay suficiente.
 */
export function learnDrain(profile, history, intervalSec) {
  const own = measuredDrain(history, { minSpanMs: 2 * HOUR_MS });
  if (!own || !intervalSec || own.rate < 0.2) return profile;
  const old = profile?.[intervalSec];
  const rate = old ? old * 0.9 + own.rate * 0.1 : own.rate;
  return { ...(profile ?? {}), [intervalSec]: round1(rate) };
}

/**
 * Compara la lectura nueva con la anterior y dice qué alertas tocan.
 * `memo` se guarda en el equipo: recuerda qué nivel bajo ya se avisó en esta descarga
 * (para no repetir) y si ya se avisó batería llena.
 */
export function batteryAlerts(prev, sample, memo = {}) {
  const alerts = [];
  const next = { ...memo };

  if (prev && prev.charging != null && sample.charging != null && Boolean(prev.charging) !== Boolean(sample.charging)) {
    alerts.push(
      sample.charging
        ? { type: "charger_on", level: "info", text: `Se conectó el cargador (${sample.battery} %)` }
        : { type: "charger_off", level: "info", text: `Se desconectó el cargador (${sample.battery} %)` },
    );
  }

  if (sample.charging) {
    next.lowAlerted = null; // la próxima descarga vuelve a avisar desde 20 %
    if (sample.battery >= 100 && !memo.fullAlerted) {
      alerts.push({ type: "battery_full", level: "info", text: "Batería llena (100 %)" });
      next.fullAlerted = true;
    }
    return { alerts, memo: next };
  }

  next.fullAlerted = false;
  const reached = LOW_LEVELS.filter((l) => sample.battery <= l);
  const level = reached.length ? reached[reached.length - 1] : null;
  if (level != null && (memo.lowAlerted == null || level < memo.lowAlerted)) {
    alerts.push(
      level <= 5
        ? { type: "battery_low", level: "critical", text: `Batería crítica: ${sample.battery} %. Se va a apagar pronto` }
        : { type: "battery_low", level: "warning", text: `Batería baja: ${sample.battery} %` },
    );
    next.lowAlerted = level;
  }
  return { alerts, memo: next };
}
