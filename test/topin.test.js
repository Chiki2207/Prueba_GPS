import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import {
  buildTopinResponse,
  extractTopinFrames,
  parseGps,
  parseLogin,
  parseTopinFrame,
  parseWifiLbs,
} from "../src/topin.js";
import { startXexunTcpServer } from "../src/tcpXexun.js";

// Tramas inventadas con la misma forma que las reales (IMEI y MAC falsos: el repo es público).
// Login real: el campo largo dice 0x0D pero solo vienen 10 bytes antes del 0D 0A.
const LOGIN = "78780d01" + "0123456789012345" + "1a" + "0d0a";

function wifiFrame() {
  const parts = [
    "7878", "02", "18", // largo = 2 redes WiFi, tipo 0x18
    "261211190937", // hora BCD 26-12-11 19:09:37
    "aabbccddeeff", "2e", // WiFi 1
    "112233445566", "37", // WiFi 2
    "02", "02dc", "65", // 2 antenas, MCC 732 (Colombia), MNC 101 (Claro)
    "0000520a", "00054a9b", "3b", // antena 1 (LAC/CID de 4 bytes, 4G)
    "0000520a", "00054a9c", "30", // antena 2
    "00", // alarmas
    "0d0a",
  ];
  return Buffer.from(parts.join(""), "hex");
}

function gpsFrame() {
  const c = Buffer.alloc(21);
  Buffer.from([26, 12, 12, 0, 9, 37]).copy(c, 0); // 2026-12-12 00:09:37 UTC
  c[6] = 0xc8; // satélites = 8 (nibble bajo)
  c.writeUInt32BE(Math.round(4.711 * 1_800_000), 7);
  c.writeUInt32BE(Math.round(74.072 * 1_800_000), 11);
  c[15] = 3; // km/h
  c.writeUInt16BE(90 | (1 << 10) | (1 << 11) | (1 << 12), 16); // rumbo 90, norte, oeste, con señal
  c.writeInt16BE(2600, 18); // altitud
  c[20] = 0x10; // batería baja
  return Buffer.concat([Buffer.from([0x78, 0x78, 0x16, 0x10]), c, Buffer.from([0x0d, 0x0a])]);
}

test("corta el login aunque el campo largo no coincida (como el GPS real)", () => {
  const all = Buffer.concat([Buffer.from(LOGIN, "hex"), wifiFrame()]);
  const { frames, rest } = extractTopinFrames(all);
  assert.equal(frames.length, 2);
  assert.equal(frames[0].length, 15);
  assert.equal(rest.length, 0);
  const f = parseTopinFrame(frames[0]);
  assert.equal(f.type, 0x01);
  assert.equal(parseLogin(f.content).imei, "123456789012345");
});

test("trama incompleta se guarda hasta que llegue el resto", () => {
  const w = wifiFrame();
  const first = extractTopinFrames(w.subarray(0, 20));
  assert.equal(first.frames.length, 0);
  const second = extractTopinFrames(Buffer.concat([first.rest, w.subarray(20)]));
  assert.equal(second.frames.length, 1);
});

test("WiFi + antenas: redes, MCC/MNC de Claro y antenas 4G", () => {
  const f = parseTopinFrame(wifiFrame());
  const w = parseWifiLbs(f.type, f.length, f.content);
  assert.equal(w.wifi.length, 2);
  assert.equal(w.wifi[0].mac, "aa:bb:cc:dd:ee:ff");
  assert.equal(w.mcc, 732);
  assert.equal(w.mnc, 101);
  assert.equal(w.cells.length, 2);
  assert.deepEqual(w.cells[0], { lac: 0x520a, cid: 0x54a9b, signal: 0x3b });
  assert.equal(new Date(w.timestampMs).toISOString(), "2026-12-11T19:09:37.000Z");
});

test("GPS: coordenadas en Colombia (norte/oeste), rumbo, satélites y alarma", () => {
  const g = parseGps(parseTopinFrame(gpsFrame()).content);
  assert.equal(g.lat.toFixed(6), "4.711000");
  assert.equal(g.lon.toFixed(6), "-74.072000");
  assert.equal(g.fix, true);
  assert.equal(g.courseDeg, 90);
  assert.equal(g.satellites, 8);
  assert.equal(g.speedKmh, 3);
  assert.equal(g.altitudeM, 2600);
  assert.deepEqual(g.alarms, ["batería baja"]);
  assert.equal(new Date(g.timestampMs).toISOString(), "2026-12-12T00:09:37.000Z");
});

test("respuesta tiene cabecera, largo, tipo, contenido y 0D 0A", () => {
  assert.equal(buildTopinResponse(0x0d, 0x01, Buffer.from([0x01])).toString("hex"), "78780d01010d0a");
});

/** Junta lo que responde el servidor hasta tener `bytes` bytes (o 3 s como máximo). */
function collect(socket, bytes) {
  return new Promise((resolve) => {
    let buf = Buffer.alloc(0);
    const done = () => {
      clearTimeout(timer);
      socket.off("data", onData);
      resolve(buf);
    };
    const onData = (c) => {
      buf = Buffer.concat([buf, c]);
      if (buf.length >= bytes) done();
    };
    const timer = setTimeout(done, 3000);
    socket.on("data", onData);
  });
}

test("por TCP: el puerto 5003 acepta el login Topin, manda la hora y confirma los reportes", async () => {
  const port = 46000 + Math.floor(Math.random() * 1000);
  const server = startXexunTcpServer(port);
  await new Promise((r) => server.once("listening", r));
  const gps = net.connect(port, "127.0.0.1");
  try {
    await new Promise((r) => gps.once("connect", r));

    // Login -> "login aceptado" (78 78 0d 01 01 0d 0a) y enseguida la hora UTC (tipo 0x30, 7 bytes).
    let got = collect(gps, 7 + 13);
    gps.write(Buffer.from(LOGIN, "hex"));
    let reply = (await got).toString("hex");
    assert.equal(reply.slice(0, 14), "78780d01010d0a");
    const time = Buffer.from(reply.slice(14), "hex");
    assert.equal(time.length, 13);
    assert.equal(time.subarray(0, 4).toString("hex"), "78780730");
    assert.equal(time.readUInt16BE(4), new Date().getUTCFullYear());
    assert.equal(time.subarray(11).toString("hex"), "0d0a");

    // WiFi + antenas -> devuelve la hora del reporte.
    got = collect(gps, 12);
    gps.write(wifiFrame());
    reply = (await got).toString("hex");
    assert.equal(reply, "78780218" + "261211190937" + "0d0a");

    // GPS -> devuelve la hora del punto. Nunca el byte 0x00 de Xexun.
    got = collect(gps, 12);
    gps.write(gpsFrame());
    reply = (await got).toString("hex");
    assert.equal(reply, "78781610" + "1a0c0c000925" + "0d0a");
  } finally {
    gps.destroy();
    await new Promise((r) => server.close(r));
  }
});
