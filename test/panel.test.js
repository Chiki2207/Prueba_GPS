import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import express from "express";
import { GpsStore } from "../src/store.js";
import { buildGeolocationRequest, createGeolocator } from "../src/geolocate.js";
import { createPanelAuth, createPanelRouter } from "../src/panel.js";
import { createTopinSession } from "../src/topin.js";

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "gps-store-"));

test("almacén: guarda puntos, última ubicación y los recupera al reiniciar", () => {
  const dir = tmpDir();
  const s = new GpsStore({ dir }).load();
  s.updateDevice("111", { battery: 80, model: "ZX910" });
  s.addPosition("111", { ts: 1000, lat: 4.7, lon: -74.1, source: "wifi", accuracyM: 30 });
  s.addPosition("111", { ts: 2000, lat: 4.71, lon: -74.11, source: "gps", valid: true });
  s.setConnected("111", "conn1", true, "1.2.3.4:5");
  s.flush();

  const d = s.listDevices()[0];
  assert.equal(d.lastPosition.source, "gps");
  assert.equal(d.lastGpsPosition.ts, 2000);
  assert.equal(d.connected, true);
  assert.equal(s.getTrack("111", 1500).length, 1);

  const again = new GpsStore({ dir }).load();
  const d2 = again.listDevices()[0];
  assert.equal(d2.battery, 80);
  assert.equal(d2.connected, false); // al reiniciar nadie está conectado hasta que vuelva
  assert.equal(again.getTrack("111", 0).length, 2);
});

test("almacén: dos conexiones del mismo GPS; cerrar la vieja no lo marca desconectado", () => {
  const s = new GpsStore({ persist: false });
  s.setConnected("222", "a", true);
  s.setConnected("222", "b", true);
  s.setConnected("222", "a", false);
  assert.equal(s.listDevices()[0].connected, true);
  s.setConnected("222", "b", false);
  assert.equal(s.listDevices()[0].connected, false);
});

test("almacén: el ICCID sale enmascarado en la lista", () => {
  const s = new GpsStore({ persist: false });
  s.updateDevice("333", { iccid: "89571017027093102208" });
  assert.equal(s.listDevices()[0].iccid, "…2208");
});

const WIFI_LBS = {
  wifi: [
    { mac: "aa:bb:cc:dd:ee:ff", signal: 46 },
    { mac: "11:22:33:44:55:66", signal: 55 },
  ],
  mcc: 732,
  mnc: 101,
  wideCells: true,
  cells: [{ lac: 21002, cid: 346779, signal: 59 }],
};

test("geolocalización: arma la petición en formato Google/BeaconDB", () => {
  const body = buildGeolocationRequest(WIFI_LBS);
  assert.equal(body.considerIp, false);
  assert.deepEqual(body.wifiAccessPoints[0], { macAddress: "aa:bb:cc:dd:ee:ff", signalStrength: -46 });
  assert.deepEqual(body.cellTowers[0], {
    radioType: "lte", mobileCountryCode: 732, mobileNetworkCode: 101, locationAreaCode: 21002, cellId: 346779, signalStrength: -59,
  });
  // Con una sola red WiFi no se envía WiFi (los proveedores piden mínimo 2).
  assert.equal(buildGeolocationRequest({ ...WIFI_LBS, wifi: WIFI_LBS.wifi.slice(0, 1) }).wifiAccessPoints, undefined);
});

test("geolocalización: usa Google si hay clave, si no BeaconDB; guarda en caché", async () => {
  assert.equal(createGeolocator({ googleKey: "" }).provider, "beacondb");
  assert.equal(createGeolocator({ googleKey: "k" }).provider, "google");
  let calls = 0;
  const fetchImpl = async (url) => {
    calls++;
    assert.ok(url.startsWith("https://api.beacondb.net/"));
    return { ok: true, status: 200, json: async () => ({ location: { lat: 4.7, lng: -74.1 }, accuracy: 35.4 }) };
  };
  const g = createGeolocator({ googleKey: "", fetchImpl });
  const r1 = await g.locate(WIFI_LBS);
  assert.deepEqual([r1.lat, r1.lon, r1.accuracyM, r1.usedWifi], [4.7, -74.1, 35, true]);
  const r2 = await g.locate(WIFI_LBS);
  assert.equal(r2.cached, true);
  assert.equal(calls, 1);
});

test("geolocalización: si no conoce el WiFi, intenta solo con antenas", async () => {
  const bodies = [];
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    bodies.push(body);
    if (body.wifiAccessPoints) {
      return { ok: false, status: 404, json: async () => ({ error: { errors: [{ reason: "notFound" }] } }) };
    }
    return { ok: true, status: 200, json: async () => ({ location: { lat: 4.6, lng: -74.0 }, accuracy: 900 }) };
  };
  const r = await createGeolocator({ googleKey: "", fetchImpl }).locate(WIFI_LBS);
  assert.equal(bodies.length, 2);
  assert.equal(r.usedWifi, false);
  assert.equal(r.accuracyM, 900);
});

test("sesión Topin: guarda estado, firmware, intervalo, GPS y ubicación aproximada", async () => {
  const s = new GpsStore({ persist: false });
  const geolocator = { provider: "prueba", locate: async () => ({ lat: 4.65, lon: -74.05, accuracyM: 40, provider: "prueba", usedWifi: true }) };
  const fakeSocket = { write() {} };
  const quiet = { log() {}, logError() {} };
  const session = createTopinSession(fakeSocket, "x", { store: s, geolocator, ...quiet });
  const frame = (hex) => session.onData(Buffer.from(hex, "hex"));

  frame("78780d01" + "0123456789012345" + "1a" + "0d0a"); // login
  frame("78780713" + "1e1afb0a57" + "0d0a"); // estado: 30 %, zona -5, señal 87 (largo 07, como el GPS real)
  const fw = Buffer.from("ZX910.LA.26.20260526#FC55#");
  frame("7878" + fw.length.toString(16).padStart(2, "0") + "fc" + fw.toString("hex") + "0d0a"); // firmware (largo = bytes del texto)
  frame("78780398003c0d0a"); // intervalo 60 s
  // WiFi + antenas (2 redes, 1 antena 4G)
  frame("78780218" + "261211190937" + "aabbccddeeff2e" + "11223344556637" + "01" + "02dc" + "65" + "0000520a00054a9b3b" + "00" + "0d0a");
  await new Promise((r) => setImmediate(r));

  const d = s.listDevices()[0];
  assert.equal(d.imei, "123456789012345");
  assert.equal(d.connected, true);
  assert.equal(d.battery, 30);
  assert.equal(d.timezone, -5);
  assert.equal(d.signal, 87);
  assert.equal(d.model, "ZX910");
  assert.equal(d.firmware, "ZX910.LA.26.20260526");
  assert.equal(d.intervalSec, 60);
  assert.equal(d.lastPosition.source, "wifi");
  assert.equal(d.lastPosition.accuracyM, 40);

  session.onClose();
  assert.equal(s.listDevices()[0].connected, false);
});

async function startApp(store, user, pass) {
  const app = express();
  app.use(createPanelRouter({ store, geolocatorName: "beacondb", auth: createPanelAuth({ getCredentials: () => ({ user, pass }) }) }));
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

test("panel: apagado sin contraseña, pide usuario y contraseña, y entrega datos con ellos", async () => {
  const store = new GpsStore({ persist: false });
  store.addPosition("444", { ts: Date.now(), lat: 4.7, lon: -74.1, source: "gps" });

  let { server, base } = await startApp(store, "", "");
  assert.equal((await fetch(`${base}/panel`)).status, 503);
  server.close();

  ({ server, base } = await startApp(store, "admin", "s3creta"));
  try {
    assert.equal((await fetch(`${base}/api/gps/devices`)).status, 401);
    const bad = { Authorization: `Basic ${Buffer.from("admin:mal").toString("base64")}` };
    assert.equal((await fetch(`${base}/api/gps/devices`, { headers: bad })).status, 401);

    const ok = { Authorization: `Basic ${Buffer.from("admin:s3creta").toString("base64")}` };
    const devices = await (await fetch(`${base}/api/gps/devices`, { headers: ok })).json();
    assert.equal(devices.devices[0].imei, "444");
    const track = await (await fetch(`${base}/api/gps/devices/444/track?hours=1`, { headers: ok })).json();
    assert.equal(track.count, 1);
    // La clave del mapa solo se entrega con usuario y contraseña.
    assert.equal((await fetch(`${base}/api/gps/config`)).status, 401);
    process.env.GOOGLE_MAPS_JS_KEY = "clave-prueba";
    assert.equal((await (await fetch(`${base}/api/gps/config`, { headers: ok })).json()).googleMapsKey, "clave-prueba");
    delete process.env.GOOGLE_MAPS_JS_KEY;
    const html = await fetch(`${base}/panel`, { headers: ok });
    assert.equal(html.status, 200);
    assert.match(await html.text(), /Panel GPS/);
  } finally {
    server.close();
  }
});

test("panel: nombre de la mascota y lecturas de batería para la gráfica", async () => {
  const store = new GpsStore({ persist: false });
  const origLog = console.log;
  console.log = () => {};
  store.recordBattery("555", { battery: 80, charging: false, ts: Date.now() - 2 * 3600_000 });
  store.recordBattery("555", { battery: 75, charging: false, ts: Date.now() - 3600_000 });
  store.recordBattery("555", { battery: 70, charging: false, ts: Date.now() - 48 * 3600_000 + 1 }); // fuera de 24 h no
  console.log = origLog;
  const lastSeen = store.devices.get("555").lastSeenAt;
  const { server, base } = await startApp(store, "admin", "s3creta");
  const ok = { Authorization: `Basic ${Buffer.from("admin:s3creta").toString("base64")}` };
  try {
    const bat = await (await fetch(`${base}/api/gps/devices/555/battery?hours=24`, { headers: ok })).json();
    assert.deepEqual(bat.samples.map((s) => s.battery), [80, 75]);
    assert.equal((await fetch(`${base}/api/gps/devices/999/battery`, { headers: ok })).status, 404);

    const send = (body) => fetch(`${base}/api/gps/devices/555`, { method: "PATCH", headers: { ...ok, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await (await send({ name: "  Luna   la  perrita  " })).json()).petName, "Luna la perrita");
    assert.equal(store.listDevices()[0].petName, "Luna la perrita");
    assert.equal(store.devices.get("555").lastSeenAt, lastSeen); // ponerle nombre no es un mensaje del GPS
    assert.equal((await send({ name: 5 })).status, 400);
    assert.equal((await (await send({ name: "" })).json()).petName, null);
    assert.equal(store.listDevices()[0].petName, undefined);
    assert.equal((await fetch(`${base}/api/gps/devices/555`, { method: "PATCH" })).status, 401);
  } finally {
    server.close();
  }
});

test("panel: avisos en vivo y pedir batería (máximo una vez por minuto)", async () => {
  const store = new GpsStore({ persist: false });
  store.setConnected("777", "c1", true, "c1");
  const asked = [];
  const app = express();
  app.use(createPanelRouter({ store, geolocatorName: "x", auth: createPanelAuth({ getCredentials: () => ({ user: "a", pass: "b" }) }), refreshDevice: (imei) => (asked.push(imei), 1) }));
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const ok = { Authorization: `Basic ${Buffer.from("a:b").toString("base64")}` };
  const ctrl = new AbortController();
  try {
    assert.equal((await fetch(`${base}/api/gps/stream`)).status, 401);
    const res = await fetch(`${base}/api/gps/stream`, { headers: ok, signal: ctrl.signal });
    assert.match(res.headers.get("content-type"), /text\/event-stream/);
    const reader = res.body.getReader();
    setTimeout(() => store.updateDevice("777", { battery: 50 }), 50);
    let text = "";
    while (!text.includes("event: update")) text += new TextDecoder().decode((await reader.read()).value);
    assert.match(text, /"imeis":\["777"\]/);

    const post = () => fetch(`${base}/api/gps/devices/777/refresh`, { method: "POST", headers: ok });
    assert.equal((await post()).status, 200);
    assert.deepEqual(asked, ["777"]);
    const again = await post();
    assert.equal(again.status, 429);
    assert.ok((await again.json()).retryInSec > 0);
    store.setConnected("777", "c1", false);
    assert.equal((await fetch(`${base}/api/gps/devices/777/refresh`, { method: "POST", headers: ok })).status, 409); // desconectado
  } finally {
    ctrl.abort();
    server.closeAllConnections?.();
    server.close();
  }
});

test("almacén: un punto con fecha imposible (2036) no queda como última ubicación, y se repara al cargar", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gps-futuro-"));
  const origLog = console.log;
  console.log = () => {};
  try {
    const s = new GpsStore({ dir });
    s.addPosition("888", { ts: Date.now() - 60_000, lat: 4.65, lon: -74.1, source: "gps" });
    assert.equal(s.addPosition("888", { ts: Date.UTC(2036, 7, 16), lat: 4.7, lon: -74.2, source: "gps", stored: true }), null);
    assert.equal(s.devices.get("888").lastPosition.lat, 4.65);
    assert.equal(s.getTrack("888").length, 1);

    // Datos viejos ya dañados en disco: al arrancar se limpian y se recalcula la última.
    s.flush();
    const bad = { imei: "888", receivedAt: Date.now(), ts: Date.UTC(2036, 7, 16), lat: 4.7, lon: -74.2, source: "gps" };
    fs.appendFileSync(path.join(dir, "positions.jsonl"), JSON.stringify(bad) + "\n");
    const devs = JSON.parse(fs.readFileSync(path.join(dir, "devices.json"), "utf8"));
    devs[0].lastPosition = bad;
    devs[0].lastGpsPosition = bad;
    fs.writeFileSync(path.join(dir, "devices.json"), JSON.stringify(devs));
    const again = new GpsStore({ dir }).load();
    assert.equal(again.devices.get("888").lastPosition.lat, 4.65);
    assert.equal(again.devices.get("888").lastGpsPosition.lat, 4.65);
    assert.equal(again.getTrack("888").length, 1);
  } finally {
    console.log = origLog;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
