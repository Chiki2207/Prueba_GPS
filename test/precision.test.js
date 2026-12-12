import { test } from "node:test";
import assert from "node:assert/strict";
import { bestPosition, cleanTrack, restingFix } from "../src/precision.js";
import { GpsStore } from "../src/store.js";
import { createTopinSession, reconnectTopin } from "../src/topin.js";

const MIN = 60_000;
const now = Date.UTC(2026, 11, 12, 15, 0, 0);
const gps = (i, lat, lon, extra = {}) => ({ ts: now - (20 - i) * MIN, lat, lon, source: "gps", valid: true, satellites: 12, speedKmh: 0, ...extra });

test("precisión: quita un salto falso pero no un viaje real", () => {
  const pts = [gps(0, 4.65, -74.1), gps(1, 4.6501, -74.1), gps(2, 4.70, -74.1), gps(3, 4.6502, -74.1), gps(4, 4.6503, -74.1)];
  const clean = cleanTrack(pts);
  assert.equal(clean.length, 4);
  assert.ok(!clean.some((p) => p.lat === 4.7));
  // Un viaje de verdad (se queda lejos) no se borra.
  const trip = [gps(0, 4.65, -74.1), gps(10, 4.66, -74.1, { speedKmh: 40 }), gps(11, 4.661, -74.1, { speedKmh: 40 })];
  assert.equal(cleanTrack(trip).length, 3);
  // Pocos satélites o sin señal: fuera. WiFi se queda.
  const mixed = [gps(0, 4.65, -74.1, { satellites: 3 }), gps(1, 4.65, -74.1, { valid: false }), { ts: now, lat: 4.65, lon: -74.1, source: "wifi" }];
  assert.deepEqual(cleanTrack(mixed).map((p) => p.source), ["wifi"]);
});

test("precisión: quieto, promedia los últimos puntos; moviéndose, no", () => {
  // Tiembla ±5 m alrededor de un punto.
  const jitter = [0.00004, -0.00003, 0.00002, -0.00004, 0.00001];
  const pts = jitter.map((d, i) => gps(15 + i, 4.65 + d, -74.1 - d));
  const fix = restingFix(pts, { now });
  assert.equal(fix.averaged, 5);
  assert.ok(Math.abs(fix.lat - 4.65) < 0.00001, `promedio ${fix.lat}`);
  const moving = pts.map((p, i) => ({ ...p, speedKmh: i === 4 ? 12 : 0 }));
  assert.equal(restingFix(moving, { now }), null);
  assert.equal(restingFix(pts.slice(0, 2), { now }), null); // pocos puntos
});

test("precisión: GPS de hace menos de 3 min antes que una ubicación por WiFi", () => {
  const g = gps(19, 4.65, -74.1, { speedKmh: 5 });
  const wifi = { ts: now - 30_000, lat: 4.651, lon: -74.101, source: "wifi", accuracyM: 40 };
  assert.equal(bestPosition({ lastPosition: wifi, lastGpsPosition: g }, [g], now).source, "gps");
  // Si el GPS es viejo, la de WiFi.
  const old = { ...g, ts: now - 10 * MIN };
  assert.equal(bestPosition({ lastPosition: wifi, lastGpsPosition: old }, [old], now).source, "wifi");
});

test("pedir batería: cierra la conexión sin alerta de apagado y el GPS vuelve a entrar", () => {
  const s = new GpsStore({ persist: false });
  let destroyed = 0;
  const socket = { write() {}, destroy() { destroyed++; session.onClose(); } };
  const session = createTopinSession(socket, "x", { store: s, log() {}, logError() {} });
  const origLog = console.log;
  console.log = () => {};
  try {
    session.onData(Buffer.from("78780d01" + "0123456789012345" + "1a" + "0d0a", "hex"));
    session.onData(Buffer.from("78781613" + "081afb0a43000000000000016000151a0c0b160b1e" + "0d0a", "hex")); // 8 %
    assert.equal(reconnectTopin("123456789012345"), 1);
    assert.equal(destroyed, 1);
    const d = s.listDevices()[0];
    assert.equal(d.connected, false);
    assert.ok(!d.alerts.some((a) => a.type === "offline_low"), "no debe decir que se apagó");
    assert.equal(reconnectTopin("123456789012345"), 0);
  } finally {
    console.log = origLog;
  }
});
