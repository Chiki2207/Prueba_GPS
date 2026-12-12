import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { PlaceBook, distanceM } from "../src/places.js";
import { GpsStore } from "../src/store.js";
import { createTopinSession } from "../src/topin.js";
import { createPanelAuth, createPanelRouter } from "../src/panel.js";

const wifi = (...macs) => macs.map((mac, i) => ({ mac, signal: 40 + i * 5 }));

test("lugar marcado: se reconoce con 2 de sus redes; con una sola de 3 no", () => {
  const pb = new PlaceBook({ persist: false });
  pb.addPlace({ name: "Casa", lat: 4.7, lon: -74.1, macs: ["aa:aa:aa:aa:aa:01", "aa:aa:aa:aa:aa:02", "aa:aa:aa:aa:aa:03"] });
  const hit = pb.locate(wifi("AA:AA:AA:AA:AA:01", "aa:aa:aa:aa:aa:02", "ff:ff:ff:ff:ff:ff"));
  assert.equal(hit.source, "place");
  assert.equal(hit.placeName, "Casa");
  assert.deepEqual([hit.lat, hit.lon], [4.7, -74.1]);

  const pb2 = new PlaceBook({ persist: false });
  pb2.addPlace({ name: "Casa", lat: 4.7, lon: -74.1, macs: ["aa:aa:aa:aa:aa:01", "aa:aa:aa:aa:aa:02", "aa:aa:aa:aa:aa:03"] });
  pb2.learned.clear(); // sin redes aprendidas, solo el lugar
  assert.equal(pb2.locate(wifi("aa:aa:aa:aa:aa:01")), null);
});

test("redes aprendidas: ubica en el promedio de las redes conocidas", () => {
  const pb = new PlaceBook({ persist: false });
  pb.learn(["m1", "m2"], 4.7000, -74.1000);
  pb.learn(["m2", "m3"], 4.7004, -74.1004);
  const r = pb.locate(wifi("m1", "m2"));
  assert.equal(r.source, "wifi");
  assert.equal(r.provider, "redes aprendidas");
  assert.ok(distanceM(r, { lat: 4.7, lon: -74.1 }) < 60);
  assert.ok(r.accuracyM >= 30);
  assert.equal(pb.locate(wifi("m9", "m8")), null);
});

test("sesión: aprende redes junto a un GPS quieto y después ubica sin preguntar afuera", async () => {
  const store = new GpsStore({ persist: false });
  const places = new PlaceBook({ persist: false });
  let externalCalls = 0;
  const geolocator = { provider: "prueba", locate: async () => (externalCalls++, { error: "no" }) };
  const s = createTopinSession({ write() {} }, "x", { store, places, geolocator, log() {}, logError() {} });
  const send = (hex) => s.onData(Buffer.from(hex, "hex"));

  send("78780d01" + "0123456789012345" + "1a" + "0d0a"); // login
  // GPS quieto con 8 satélites en 4.711 N, 74.072 W
  const c = Buffer.alloc(21);
  const n = new Date();
  Buffer.from([n.getUTCFullYear() - 2000, n.getUTCMonth() + 1, n.getUTCDate(), n.getUTCHours(), n.getUTCMinutes(), n.getUTCSeconds()]).copy(c, 0);
  c[6] = 0xc8;
  c.writeUInt32BE(Math.round(4.711 * 1_800_000), 7);
  c.writeUInt32BE(Math.round(74.072 * 1_800_000), 11);
  c[15] = 0;
  c.writeUInt16BE((1 << 10) | (1 << 11) | (1 << 12), 16);
  send(Buffer.concat([Buffer.from([0x78, 0x78, 0x15, 0x10]), c, Buffer.from([0x0d, 0x0a])]).toString("hex"));

  // Enseguida, WiFi con 2 redes: se aprenden en el punto GPS y ese mismo reporte ya se ubica con ellas.
  const p2 = (v) => String(v).padStart(2, "0");
  const bcdNow = `${p2(n.getUTCFullYear() - 2000)}${p2(n.getUTCMonth() + 1)}${p2(n.getUTCDate())}${p2(n.getUTCHours())}${p2(n.getUTCMinutes())}${p2(n.getUTCSeconds())}`;
  const wifiFrame = "78780218" + bcdNow + "aabbccddeeff2e" + "11223344556637" + "00" + "02dc" + "65" + "0d0a";
  send(wifiFrame);
  await new Promise((r) => setImmediate(r));
  assert.equal(places.learned.size, 2);

  // Siguiente reporte con las mismas redes: también con datos propios. Nunca se preguntó afuera.
  send(wifiFrame);
  await new Promise((r) => setImmediate(r));
  assert.equal(externalCalls, 0);
  const last = store.listDevices()[0].lastPosition;
  assert.equal(last.provider, "redes aprendidas");
  assert.ok(distanceM(last, { lat: 4.711, lon: -74.072 }) < 5);
  // La lista de dispositivos no expone las MAC.
  assert.equal(store.listDevices()[0].lastWifiScan.wifiCount, 2);
  assert.equal(store.listDevices()[0].lastWifiScan.wifi, undefined);
});

test("panel: marcar y borrar un lugar con las redes del último escaneo", async () => {
  const store = new GpsStore({ persist: false });
  const places = new PlaceBook({ persist: false });
  const app = express();
  app.use(createPanelRouter({ store, places, auth: createPanelAuth({ getCredentials: () => ({ user: "u", pass: "p" }) }) }));
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: `Basic ${Buffer.from("u:p").toString("base64")}`, "Content-Type": "application/json" };
  try {
    const body = JSON.stringify({ name: "Casa", lat: 4.7, lon: -74.1 });
    // Sin escaneo WiFi reciente: no se puede marcar.
    assert.equal((await fetch(`${base}/api/gps/devices/555/places`, { method: "POST", headers, body })).status, 409);

    store.updateDevice("555", { lastWifiScan: { ts: Date.now(), wifi: wifi("a1", "a2", "a3") } });
    const created = await (await fetch(`${base}/api/gps/devices/555/places`, { method: "POST", headers, body })).json();
    assert.equal(created.place.wifiCount, 3);
    assert.equal(created.place.macs, undefined);

    const list = await (await fetch(`${base}/api/gps/places`, { headers })).json();
    assert.equal(list.places.length, 1);
    assert.equal(list.places[0].macs, undefined);

    assert.equal((await fetch(`${base}/api/gps/places/${created.place.id}`, { method: "DELETE", headers })).status, 200);
    assert.equal((await (await fetch(`${base}/api/gps/places`, { headers })).json()).places.length, 0);
  } finally {
    server.close();
  }
});
