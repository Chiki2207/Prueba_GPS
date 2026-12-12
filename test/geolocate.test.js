import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGeolocator } from "../src/geolocate.js";
import { PlaceBook } from "../src/places.js";
import { GpsStore } from "../src/store.js";
import { createTopinSession } from "../src/topin.js";

const scan = (n) => ({ wifi: [{ mac: `aa:00:00:00:00:0${n}`, signal: 50 }, { mac: `bb:00:00:00:00:0${n}`, signal: 60 }], mcc: 732, mnc: 101, wideCells: true, cells: [{ lac: 1, cid: n, signal: 50 }] });
const okJson = (lat) => ({ ok: true, status: 200, json: async () => ({ location: { lat, lng: -74.1 }, accuracy: 20 }) });

function recorder(handler = () => okJson(4.65)) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const who = url.includes("googleapis") ? "google" : "beacondb";
    calls.push(who);
    return handler(who, JSON.parse(opts.body));
  };
  return { calls, fetchImpl };
}

test("tope: al llegar al límite del mes deja de usar Google y sigue gratis con BeaconDB", async () => {
  const { calls, fetchImpl } = recorder();
  const g = createGeolocator({ googleKey: "k", fetchImpl, monthlyLimit: 2, dailyLimit: 100 });
  assert.match(g.describe(), /google \(respaldo gratis: beacondb\)/);
  for (const n of [1, 2, 3]) await g.locate(scan(n));
  assert.deepEqual(calls, ["google", "google", "beacondb"]);
  const s = g.stats();
  assert.equal(s.google, 2);
  assert.equal(s.fallback, 1);
  assert.equal(s.googleBlocked, true);
});

test("tope: el diario se reinicia al otro día y el mensual al mes siguiente (hora del Pacífico)", async () => {
  let t = Date.UTC(2026, 11, 15, 18, 0, 0);
  const { calls, fetchImpl } = recorder();
  const g = createGeolocator({ googleKey: "k", fetchImpl, monthlyLimit: 3, dailyLimit: 1, now: () => t });
  await g.locate(scan(1));
  await g.locate(scan(2)); // mismo día: tope diario
  t += 86_400_000;
  await g.locate(scan(3)); // otro día: Google otra vez
  await g.locate(scan(4)); // tope diario
  t += 86_400_000;
  await g.locate(scan(5)); // 3.ª de Google en el mes: llega al tope mensual
  t += 86_400_000;
  await g.locate(scan(6)); // tope mensual
  t = Date.UTC(2027, 0, 2, 18, 0, 0);
  await g.locate(scan(7)); // mes nuevo
  assert.deepEqual(calls, ["google", "beacondb", "google", "beacondb", "google", "beacondb", "google"]);
  assert.equal(g.stats().month, "2027-01");
});

test("respaldo: si Google falla, pregunta a BeaconDB", async () => {
  const { calls, fetchImpl } = recorder((who) => (who === "google" ? { ok: false, status: 429, json: async () => ({ error: { message: "quota" } }) } : okJson(4.6)));
  const r = await createGeolocator({ googleKey: "k", fetchImpl }).locate({ wifi: scan(1).wifi });
  assert.equal(r.provider, "beacondb");
  assert.deepEqual(calls, ["google", "beacondb"]);
});

test("antenas aprendidas: la misma antena no se vuelve a preguntar y la cuenta sobrevive al reinicio", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "geo-"));
  const { calls, fetchImpl } = recorder();
  const g = createGeolocator({ googleKey: "k", fetchImpl, dir, cacheMs: 0 });
  const onlyCells = { mcc: 732, mnc: 101, wideCells: true, cells: [{ lac: 9, cid: 77, signal: 50 }] };
  const r1 = await g.locate(onlyCells);
  assert.equal(r1.provider, "google");
  const g2 = createGeolocator({ googleKey: "k", fetchImpl, dir, cacheMs: 0 }); // "reinicio"
  const r2 = await g2.locate({ ...onlyCells, cells: [{ lac: 9, cid: 77, signal: 40 }, { lac: 9, cid: 78, signal: 30 }] });
  assert.equal(r2.provider, "antenas aprendidas");
  assert.deepEqual(calls, ["google"]);
  assert.equal(g2.stats().google, 1);
  assert.equal(g2.stats().learnedHits, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("aprende solo: las redes que ubicó Google quedan guardadas y la próxima vez no pregunta", async () => {
  const store = new GpsStore({ persist: false });
  const places = new PlaceBook({ persist: false });
  let asked = 0;
  const geolocator = { provider: "google", countLearned() {}, locate: async () => (asked++, { lat: 4.65, lon: -74.1, accuracyM: 18, provider: "google", usedWifi: true }) };
  const session = createTopinSession({ write() {} }, "x", { store, places, geolocator, log() {}, logError() {} });
  const wifiFrame = "78780218" + "261212101010" + "aabbccddeeff2e" + "11223344556637" + "01" + "02dc" + "65" + "0000520a00054a9b3b" + "00" + "0d0a";
  session.onData(Buffer.from("78780d01" + "0123456789012345" + "1a" + "0d0a", "hex"));
  session.onData(Buffer.from(wifiFrame, "hex"));
  await new Promise((r) => setImmediate(r));
  assert.equal(asked, 1);
  session.onData(Buffer.from(wifiFrame, "hex"));
  await new Promise((r) => setImmediate(r));
  assert.equal(asked, 1, "la segunda vez la ubica con las redes aprendidas");
  const last = store.listDevices()[0].lastPosition;
  assert.equal(last.provider, "redes aprendidas");
  assert.ok(Math.abs(last.lat - 4.65) < 1e-9);
});

test("tope: por defecto frena en 9.999 y ni con consultas al mismo tiempo se pasa", async () => {
  const { calls, fetchImpl } = recorder();
  const g = createGeolocator({ googleKey: "k", fetchImpl });
  assert.equal(g.stats().monthlyLimit, 9999);
  assert.equal(g.stats().dailyLimit, null); // sin tope diario
  const tight = createGeolocator({ googleKey: "k", fetchImpl, monthlyLimit: 3 });
  await Promise.all([1, 2, 3, 4, 5].map((n) => tight.locate(scan(n))));
  assert.equal(calls.filter((c) => c === "google").length, 3);
  assert.equal(tight.stats().google, 3);
});
