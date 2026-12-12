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

/**
 * Estima con el último tramo seguido en el mismo estado (cargando o sin cargar) de las
 * últimas 24 h. Hace falta al menos `minSpanMs` de datos para no inventar.
 *  - sin cargar: ratePerHour (% que gasta por hora), hoursLeft, hoursFullCharge (de 100 % a 0)
 *  - cargando:   ratePerHour (% que sube por hora), hoursToFull
 */
export function estimateBattery(history, { minSpanMs = 45 * 60_000, windowMs = 24 * HOUR_MS } = {}) {
  if (!Array.isArray(history) || !history.length) return null;
  const last = history[history.length - 1];
  const charging = Boolean(last.charging);
  let i = history.length - 1;
  while (i > 0 && Boolean(history[i - 1].charging) === charging && last.ts - history[i - 1].ts <= windowMs) i--;
  const seg = history.slice(i);
  const spanMs = last.ts - seg[0].ts;
  const base = { charging, battery: last.battery, samples: seg.length, basedOnMin: Math.round(spanMs / 60_000) };

  if (charging && last.battery >= 100) return { ...base, ready: true, full: true };
  if (seg.length < 3 || spanMs < minSpanMs) {
    return { ...base, ready: false, needMin: Math.max(1, Math.ceil((minSpanMs - spanMs) / 60_000)) };
  }

  const slope = slopePerHour(seg);
  if (!charging) {
    const rate = -slope;
    if (rate < 0.2) return { ...base, ready: false, reason: "casi no ha bajado todavía" };
    return { ...base, ready: true, ratePerHour: round1(rate), hoursLeft: round1(last.battery / rate), hoursFullCharge: Math.round(100 / rate) };
  }
  if (slope < 0.5) return { ...base, ready: false, reason: "casi no ha subido todavía" };
  return { ...base, ready: true, ratePerHour: round1(slope), hoursToFull: round1((100 - last.battery) / slope) };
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
