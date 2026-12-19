import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { GpsStore } from "../src/store.js";
import { createPanelAuth, createPanelRouter } from "../src/panel.js";
import { buildTopinCommand, createTopinSession, sendTopinCommand } from "../src/topin.js";

const LOGIN = "78780d01" + "0123456789012345" + "1a" + "0d0a";

test("comandos: tramas iguales a las del documento de Topin", () => {
  assert.equal(buildTopinCommand("locate").toString("hex"), "787801800d0a");
  assert.equal(buildTopinCommand("findOn").toString("hex"), "78780249010d0a");
  assert.equal(buildTopinCommand("findOff").toString("hex"), "78780249000d0a");
  assert.equal(buildTopinCommand("locationInterval", 80).toString("hex"), "78780397" + "0050" + "0d0a"); // ejemplo del documento
  assert.equal(buildTopinCommand("statusInterval", 3).toString("hex"), "78780213030d0a"); // ejemplo del documento
  assert.equal(buildTopinCommand("restart").toString("hex"), "787801480d0a");
  assert.throws(() => buildTopinCommand("locationInterval", 5), /10 a 7200/);
  assert.throws(() => buildTopinCommand("statusInterval", 0), /1 a 60/);
  assert.throws(() => buildTopinCommand("factoryReset"), /desconocido/);
});

test("comandos: llegan a la conexión del GPS; el cargador avisa al instante; 0x98 se confirma", () => {
  const store = new GpsStore({ persist: false });
  const written = [];
  const session = createTopinSession({ write: (b) => written.push(b.toString("hex")), destroy() {} }, "x", { store, log() {}, logError() {} });
  const frame = (hex) => session.onData(Buffer.from(hex, "hex"));
  const origLog = console.log;
  console.log = () => {};
  try {
    frame(LOGIN);
    frame("78781613" + "321afb0a43000000000000016000151a0c0b160b1e" + "0d0a"); // 50 %, sin cargar
    const r = sendTopinCommand("123456789012345", "locate");
    assert.equal(r.sent, 1);
    assert.equal(written.at(-1), "787801800d0a");

    frame("787801820d0a"); // cargador conectado
    let d = store.listDevices()[0];
    assert.equal(d.charging, true);
    assert.equal(d.alerts.at(-1).text, "Se conectó el cargador (50 %)");
    frame("787801830d0a"); // desconectado
    d = store.listDevices()[0];
    assert.equal(d.charging, false);
    assert.equal(d.alerts.at(-1).type, "charger_off");
    frame("787801810d0a"); // carga completa
    assert.equal(store.listDevices()[0].alerts.at(-1).text, "Carga completa");

    frame("78780398003c0d0a"); // intervalo 60 s puesto por SMS
    assert.equal(written.at(-1), "78780398003c0d0a");
    assert.equal(store.listDevices()[0].intervalSec, 60);
  } finally {
    console.log = origLog;
  }
});

test("panel: manda comandos permitidos, revisa valores y conexión, y los guarda", async () => {
  const store = new GpsStore({ persist: false });
  store.setConnected("555", "c1", true, "c1");
  const sent = [];
  const sendCommand = (imei, name, value) => {
    if (name === "locationInterval" && value < 10) throw new Error("el intervalo de ubicación va de 10 a 7200 segundos");
    sent.push([imei, name, value]);
    return { sent: 1, hex: "x", label: "L" };
  };
  const app = express();
  app.use(createPanelRouter({ store, geolocatorName: "x", auth: createPanelAuth({ getCredentials: () => ({ user: "a", pass: "b" }) }), sendCommand }));
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: `Basic ${Buffer.from("a:b").toString("base64")}`, "Content-Type": "application/json" };
  const post = (body) => fetch(`${base}/api/gps/devices/555/command`, { method: "POST", headers, body: JSON.stringify(body) });
  try {
    assert.equal((await post({ name: "factoryReset" })).status, 400);
    assert.equal((await post({ name: "locationInterval", value: 5 })).status, 400);
    assert.equal((await post({ name: "locationInterval", value: 60 })).status, 200);
    assert.equal((await post({ name: "locate" })).status, 429); // 3 s entre comandos
    assert.deepEqual(sent, [["555", "locationInterval", 60]]);
    const d = store.listDevices()[0];
    assert.equal(d.requestedLocationIntervalSec, 60);
    assert.equal(d.commands.at(-1).name, "locationInterval");
    store.setConnected("555", "c1", false);
    await new Promise((r) => setTimeout(r, 3100));
    assert.equal((await post({ name: "locate" })).status, 409);
  } finally {
    server.close();
  }
});

test("alarmas: movimiento, velocidad y SOS van a la campanita (movimiento sin repetir en 10 min)", () => {
  assert.equal(buildTopinCommand("motionOn", 1).toString("hex"), "78780292010d0a");
  assert.equal(buildTopinCommand("motionOff").toString("hex"), "787801930d0a");
  assert.equal(buildTopinCommand("overspeed", 0x50).toString("hex"), "78780286500d0a"); // ejemplo del documento
  assert.throws(() => buildTopinCommand("motionOn", 9), /1 a 5/);
  const store = new GpsStore({ persist: false });
  const session = createTopinSession({ write() {}, destroy() {} }, "x", { store, log() {}, logError() {} });
  const origLog = console.log;
  console.log = () => {};
  try {
    session.onData(Buffer.from(LOGIN, "hex"));
    session.onData(Buffer.from("787801940d0a", "hex"));
    session.onData(Buffer.from("787801940d0a", "hex")); // otra sacudida: no repite
    session.onData(Buffer.from("78780286280d0a", "hex"));
    session.onData(Buffer.from("787801990d0a", "hex"));
    const texts = store.listDevices()[0].alerts.map((a) => a.text);
    assert.deepEqual(texts, ["Movimiento detectado", "Exceso de velocidad (más de 40 km/h)", "SOS: presionaron el botón de emergencia"]);
  } finally {
    console.log = origLog;
  }
});

test("confirmación: si el GPS devuelve el comando recién mandado no es una alarma", () => {
  const store = new GpsStore({ persist: false });
  const session = createTopinSession({ write() {}, destroy() {} }, "x", { store, log() {}, logError() {} });
  const origLog = console.log;
  console.log = () => {};
  try {
    session.onData(Buffer.from(LOGIN, "hex"));
    sendTopinCommand("123456789012345", "overspeed", 40);
    session.onData(Buffer.from("78780286280d0a", "hex")); // confirma
    assert.equal((store.listDevices()[0].alerts ?? []).length, 0);
    session.onData(Buffer.from("78780286280d0a", "hex")); // ahora sí: va rápido
    assert.equal(store.listDevices()[0].alerts.at(-1).type, "overspeed");
  } finally {
    console.log = origLog;
  }
});

test("sonar: 'Detener' nunca espera y el servidor lo apaga solo si nadie lo detiene", async () => {
  const store = new GpsStore({ persist: false });
  store.setConnected("556", "c1", true, "c1");
  const sent = [];
  const sendCommand = (imei, name) => (sent.push(name), { sent: 1, hex: "x", label: name });
  const app = express();
  app.use(createPanelRouter({ store, geolocatorName: "x", auth: createPanelAuth({ getCredentials: () => ({ user: "a", pass: "b" }) }), sendCommand, findAutoOffMs: 80 }));
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: `Basic ${Buffer.from("a:b").toString("base64")}`, "Content-Type": "application/json" };
  const post = (name) => fetch(`${base}/api/gps/devices/556/command`, { method: "POST", headers, body: JSON.stringify({ name }) });
  try {
    assert.equal((await post("findOn")).status, 200);
    assert.equal((await post("findOff")).status, 200); // enseguida, sin esperar 3 s
    assert.equal((await post("locate")).status, 429); // los demás sí esperan
    assert.deepEqual(sent, ["findOn", "findOff"]);
    await new Promise((r) => setTimeout(r, 3100));
    assert.equal((await post("findOn")).status, 200);
    await new Promise((r) => setTimeout(r, 200)); // nadie lo detiene
    assert.deepEqual(sent, ["findOn", "findOff", "findOn", "findOff"]);
    assert.equal(store.listDevices()[0].commands.at(-1).label, "Dejar de buscar (automático)");
  } finally {
    server.close();
  }
});

test("ajustes: al conectarse el GPS se le vuelven a mandar intervalo, movimiento y velocidad", async () => {
  const store = new GpsStore({ persist: false });
  const origLog = console.log;
  console.log = () => {};
  try {
    store.updateDevice("123456789012345", {});
    store.noteCommand("123456789012345", { name: "locationInterval", value: 60 });
    store.noteCommand("123456789012345", { name: "motionOn", value: 1 });
    store.noteCommand("123456789012345", { name: "overspeed", value: 30 });
    const written = [];
    const session = createTopinSession({ write: (b) => written.push(b.toString("hex")), destroy() {} }, "y", { store, log() {}, logError() {}, reapplyDelayMs: 10, reapplyGapMs: 10 });
    session.onData(Buffer.from(LOGIN, "hex"));
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(written.includes("78780397003c0d0a"), "intervalo 60 s");
    assert.ok(written.includes("78780292010d0a"), "movimiento");
    assert.ok(written.includes("787802861e0d0a"), "velocidad 30");
    // Las confirmaciones de los tres no son alarmas.
    session.onData(Buffer.from("78780292010d0a", "hex"));
    session.onData(Buffer.from("787802861e0d0a", "hex"));
    assert.equal((store.listDevices()[0].alerts ?? []).length, 0);
    session.onClose();
  } finally {
    console.log = origLog;
  }
});
