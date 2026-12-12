import { test } from "node:test";
import assert from "node:assert/strict";
import { batteryAlerts, estimateBattery, learnDrain } from "../src/battery.js";
import { GpsStore } from "../src/store.js";
import { createTopinSession, parseStatus } from "../src/topin.js";

const MIN = 60_000;
const H = 60 * MIN;
const t0 = Date.UTC(2026, 11, 11, 20, 0, 0);

test("estado ZX910: 'cargando' es el byte 5 (comprobado con el cargador)", () => {
  // Contenidos con la forma real del ZX910 (21 bytes): sin cargar y luego con cargador.
  const off = parseStatus(Buffer.from("151afb0a43000000000000016000151a0c0b160b1e", "hex"));
  assert.equal(off.battery, 21);
  assert.equal(off.rssi, 0x43);
  assert.equal(off.charging, false);
  const on = parseStatus(Buffer.from("121afb0a64010000000000016000151a0c0b161813", "hex"));
  assert.equal(on.battery, 18);
  assert.equal(on.rssi, 100);
  assert.equal(on.charging, true);
  // El estado corto (5 bytes) no dice nada de la carga.
  assert.equal(parseStatus(Buffer.from("1e1afb0a57", "hex")).charging, undefined);
});

test("duración: con lecturas a saltos calcula el ritmo y cuánto le queda", () => {
  // 30 % -> 21 % en 3 h, con escalones como el GPS real (~3 % por hora).
  const values = [30, 30, 29, 29, 28, 27, 27, 26, 25, 25, 24, 24, 23, 22, 22, 21];
  const history = values.map((battery, i) => ({ ts: t0 + i * 12 * MIN, battery, charging: false }));
  const e = estimateBattery(history);
  assert.equal(e.ready, true);
  assert.equal(e.charging, false);
  assert.ok(e.ratePerHour > 2.5 && e.ratePerHour < 3.5, `ritmo ${e.ratePerHour}`);
  assert.ok(e.hoursLeft > 6 && e.hoursLeft < 9, `quedan ${e.hoursLeft} h`);
  assert.ok(e.hoursFullCharge > 28 && e.hoursFullCharge < 40);
});

test("duración: desde la primera lectura da un número con el consumo típico", () => {
  const e = estimateBattery([{ ts: t0, battery: 50, charging: false }], { intervalSec: 60 });
  assert.equal(e.ready, true);
  assert.equal(e.method, "típico");
  assert.equal(e.ratePerHour, 2.5);
  assert.equal(e.hoursLeft, 20);
  assert.equal(e.hoursFullCharge, 40);
  assert.equal(e.approxInterval, null);
  // Con otro intervalo de reporte usa el típico de 1 min y avisa que es aproximado.
  assert.equal(estimateBattery([{ ts: t0, battery: 50 }], { intervalSec: 600 }).approxInterval, 60);
  assert.equal(estimateBattery([]), null);
});

test("duración: el consumo aprendido del equipo reemplaza al típico", () => {
  // 6 h sin cargador bajando 1 % por hora.
  const history = Array.from({ length: 46 }, (_, i) => ({ ts: t0 + i * 8 * MIN, battery: 90 - Math.floor((i * 8) / 60), charging: false }));
  const profile = learnDrain(null, history, 600);
  assert.ok(profile[600] > 0.8 && profile[600] < 1.2, `aprendió ${profile[600]}`);
  const e = estimateBattery([{ ts: t0, battery: 50 }], { intervalSec: 600, profile });
  assert.equal(e.method, "típico");
  assert.equal(e.ratePerHour, profile[600]);
  assert.equal(e.approxInterval, null);
});

test("duración: después de desconectar el cargador no cuenta los primeros 10 min", () => {
  const history = [
    { ts: t0, battery: 100, charging: true },
    { ts: t0 + 8 * MIN, battery: 100, charging: false }, // voltaje inflado
    { ts: t0 + 16 * MIN, battery: 92, charging: false },
    ...Array.from({ length: 8 }, (_, i) => ({ ts: t0 + (24 + i * 8) * MIN, battery: 92 - Math.floor(((i + 1) * 8) / 30), charging: false })),
  ];
  const e = estimateBattery(history, { intervalSec: 60 });
  assert.equal(e.ready, true);
  assert.ok(e.ratePerHour < 4, `no debe contar la caída de 100 a 92: ${e.ratePerHour}`);
});

test("duración: cargando usa solo el tramo de carga y calcula cuándo se llena", () => {
  const history = [
    ...[40, 38, 36].map((battery, i) => ({ ts: t0 + i * H, battery, charging: false })),
    ...[36, 46, 56, 66].map((battery, i) => ({ ts: t0 + 3 * H + i * 30 * MIN, battery, charging: true })),
  ];
  const e = estimateBattery(history);
  assert.equal(e.charging, true);
  assert.equal(e.ready, true);
  assert.equal(e.ratePerHour, 20);
  assert.equal(e.hoursToFull, 1.7);
});

test("alertas: 20 %, 10 % y 5 % una sola vez por descarga; cargador conectado y desconectado", () => {
  let memo = {};
  let prev = null;
  const seen = [];
  const feed = (battery, charging = false) => {
    const sample = { ts: t0, battery, charging };
    const r = batteryAlerts(prev, sample, memo);
    memo = r.memo;
    prev = sample;
    seen.push(...r.alerts.map((a) => a.type + (a.type === "battery_low" ? `@${battery}` : "")));
  };
  for (const b of [25, 21, 20, 19, 18, 12, 10, 9, 6, 5, 4]) feed(b);
  assert.deepEqual(seen, ["battery_low@20", "battery_low@10", "battery_low@5"]);

  seen.length = 0;
  feed(4, true);
  feed(60, true);
  feed(100, true);
  feed(100, true);
  feed(99, false);
  feed(20, false);
  assert.deepEqual(seen, ["charger_on", "battery_full", "charger_off", "battery_low@20"]);
});

test("sesión: guarda el historial, alerta batería baja y avisa si se apaga sin batería", () => {
  const s = new GpsStore({ persist: false });
  const sent = [];
  const session = createTopinSession({ write: (b) => sent.push(b.toString("hex")) }, "x", {
    store: s,
    statusIntervalMin: 3,
    log() {},
    logError() {},
  });
  const frame = (hex) => session.onData(Buffer.from(hex, "hex"));
  const origLog = console.log;
  console.log = () => {};
  try {
    frame("78780d01" + "0123456789012345" + "1a" + "0d0a"); // login
    frame("78781613" + "081afb0a43000000000000016000151a0c0b160b1e" + "0d0a"); // estado: 8 %, sin cargar
    // La confirmación pide el estado cada 3 (byte de intervalo cambiado de 0a a 03).
    assert.equal(sent.at(-1), "78781613" + "081afb0343000000000000016000151a0c0b160b1e" + "0d0a");

    let d = s.listDevices()[0];
    assert.equal(d.battery, 8);
    assert.equal(d.charging, false);
    assert.deepEqual(d.alerts.map((a) => a.text), ["Batería baja: 8 %"]);
    assert.equal(d.batteryEstimate.method, "típico"); // da número desde la primera lectura
    assert.equal(d.batteryHistory, undefined); // el historial completo no sale en la lista

    session.onClose();
    d = s.listDevices()[0];
    assert.equal(d.alerts.at(-1).type, "offline_low");
  } finally {
    console.log = origLog;
  }
});
