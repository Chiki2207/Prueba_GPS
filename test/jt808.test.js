import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import {
  buildFrame,
  escapeBytes,
  extractFrames,
  parseFrame,
  parseLocation,
  parseRegistration,
  unescapeBytes,
} from "../src/jt808.js";
import { startXexunTcpServer } from "../src/tcpXexun.js";

// Ejemplos tomados del documento "Protocol & Data Format based on JT/T 808-2013" (checksum válido).
const EX_REGISTER =
  "7e010000219999999991180000002a0852313233343539393939393939393939393931313801d4c1423838383838be7e";
const EX_LOCATION =
  "7e02000055999999999118003b0000008000000000015989f606cbf01c00000000000098082020011501040000000004020101050100eb2101cc00262c0e3101262c0e6326262c0e6124262c0deb2225fc0fac2225fc110a1f06010030011031010a847e";
const EX_TIME = "7e81090008777777777943bbb207e208160f1f0c00547e";

function frameFromHex(hex) {
  const buf = Buffer.from(hex, "hex");
  return parseFrame(unescapeBytes(buf.subarray(1, buf.length - 1)));
}

test("los ejemplos del documento pasan checksum y largo", () => {
  for (const hex of [EX_REGISTER, EX_LOCATION, EX_TIME]) {
    const f = frameFromHex(hex);
    assert.equal(f.checksumOk, true);
    assert.equal(f.bodyLengthOk, true);
  }
  const f = frameFromHex(EX_LOCATION);
  assert.equal(f.msgId, 0x0200);
  assert.equal(f.phone, "999999999118");
  assert.equal(f.seq, 0x3b);
});

test("ubicación de ejemplo: coordenadas, alarma y campos adicionales", () => {
  const loc = parseLocation(frameFromHex(EX_LOCATION).body);
  assert.equal(loc.lat, 22.645238);
  assert.equal(loc.lon, 114.028572); // 0x06cbf01c / 1e6 (Shenzhen)
  assert.equal(loc.fix, false);
  assert.deepEqual(loc.alarms, ["batería baja"]);
  assert.equal(loc.battery, 1);
  assert.equal(loc.charging, false);
  assert.equal(loc.moving, false);
  assert.equal(loc.rssi, 0x10);
  assert.equal(loc.satellites, 10);
  assert.equal(loc.lbs.mcc, 460);
  assert.equal(loc.lbs.cells.length, 6);
  assert.deepEqual(loc.unknownExtras, []);
});

test("latitud sur y longitud oeste salen negativas (Colombia: oeste)", () => {
  const body = Buffer.alloc(28);
  body.writeUInt32BE(0x02 | 0x08, 4); // con posición + longitud oeste
  body.writeUInt32BE(4_711_000, 8); // 4.711 N
  body.writeUInt32BE(74_072_000, 12); // 74.072 W
  Buffer.from("261211183000", "hex").copy(body, 22); // 2026-12-11 18:30:00 GMT+8
  const loc = parseLocation(body);
  assert.equal(loc.lat, 4.711);
  assert.equal(loc.lon, -74.072);
  assert.equal(loc.fix, true);
  assert.equal(new Date(loc.timestampMs).toISOString(), "2026-12-11T10:30:00.000Z");
});

test("registro de ejemplo: fabricante y diseño 2011", () => {
  const r = parseRegistration(frameFromHex(EX_REGISTER).body);
  assert.equal(r.manufacturer, "12345");
  assert.equal(r.layout, "2011");
});

test("escape y armado de trama son reversibles", () => {
  const body = Buffer.from([0x7e, 0x01, 0x7d, 0x02, 0x7d]);
  const out = buildFrame({ msgId: 0x8001, phoneBuf: Buffer.from("013312345678", "hex"), seq: 7, body });
  assert.equal(out[0], 0x7e);
  assert.equal(out[out.length - 1], 0x7e);
  assert.equal(out.subarray(1, -1).includes(0x7e), false);
  const f = parseFrame(unescapeBytes(out.subarray(1, -1)));
  assert.equal(f.checksumOk, true);
  assert.deepEqual(f.body, body);
  assert.equal(f.seq, 7);
  assert.deepEqual(escapeBytes(Buffer.from([0x7e, 0x7d])), Buffer.from([0x7d, 0x02, 0x7d, 0x01]));
});

test("separa tramas pegadas y guarda la incompleta para el siguiente paquete", () => {
  const a = Buffer.from(EX_REGISTER, "hex");
  const b = Buffer.from(EX_LOCATION, "hex");
  const all = Buffer.concat([a, b]);
  const cut = a.length + 10;
  const first = extractFrames(all.subarray(0, cut));
  assert.equal(first.frames.length, 1);
  assert.equal(first.rest.length, 10);
  const second = extractFrames(Buffer.concat([first.rest, all.subarray(cut)]));
  assert.equal(second.frames.length, 1);
  assert.equal(second.rest.length, 0);
});

function readFrame(socket) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > 1 && buf[0] === 0x7e && buf[buf.length - 1] === 0x7e) {
        socket.off("data", onData);
        resolve(parseFrame(unescapeBytes(buf.subarray(1, -1))));
      }
    };
    socket.on("data", onData);
    setTimeout(() => reject(new Error("sin respuesta del servidor")), 2000);
  });
}

test("por TCP: el puerto 5003 responde registro y ubicación JT808, y sigue con Xexun", async () => {
  const port = 45000 + Math.floor(Math.random() * 1000);
  const server = startXexunTcpServer(port);
  await new Promise((r) => server.once("listening", r));
  try {
    const gps = net.connect(port, "127.0.0.1");
    await new Promise((r) => gps.once("connect", r));

    gps.write(Buffer.from(EX_REGISTER, "hex"));
    const reg = await readFrame(gps);
    assert.equal(reg.msgId, 0x8100);
    assert.equal(reg.checksumOk, true);
    assert.equal(reg.body.readUInt16BE(0), 0); // seq del registro
    assert.equal(reg.body[2], 0); // registro exitoso
    assert.equal(reg.body.subarray(3).toString("ascii"), "BUSCANINOS");

    gps.write(Buffer.from(EX_LOCATION, "hex"));
    const ack = await readFrame(gps);
    assert.equal(ack.msgId, 0x8001);
    assert.equal(ack.body.readUInt16BE(0), 0x3b);
    assert.equal(ack.body.readUInt16BE(2), 0x0200);
    assert.equal(ack.body[4], 0);
    gps.destroy();

    // Una conexión que no empieza con 7E sigue por el camino Xexun (responde 0x00).
    const other = net.connect(port, "127.0.0.1");
    await new Promise((r) => other.once("connect", r));
    const reply = new Promise((r) => other.once("data", r));
    other.write(Buffer.from("hola"));
    assert.deepEqual(await reply, Buffer.from([0x00]));
    other.destroy();
  } finally {
    await new Promise((r) => server.close(r));
  }
});
