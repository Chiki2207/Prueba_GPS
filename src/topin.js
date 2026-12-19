/**
 * Protocolo propio de Topin (rastreador rosado de mascotas): tramas 0x78 0x78 ... 0x0D 0x0A,
 * parecido a Concox/GT06 pero sin número de serie ni CRC.
 *
 *   78 78 | largo | tipo | contenido | 0D 0A
 *
 * Ojo: el "largo" no siempre es el largo real (en el login vale 0x0D aunque vienen menos bytes,
 * y en los reportes WiFi es la cantidad de redes). Por eso las tramas se cortan como lo hace
 * Traccar (Gt06FrameDecoder): primero por el largo y, si no cuadra, por el primer 0D 0A válido.
 *
 * Formatos y respuestas basados en el decodificador Topin de Traccar (Apache 2.0):
 * https://github.com/traccar/traccar/blob/master/src/main/java/org/traccar/protocol/TopinProtocolDecoder.java
 */

const TZ_CO = "America/Bogota";
const coLocaleOpts = { timeZone: TZ_CO, dateStyle: "short", timeStyle: "medium" };
const MAX_BUFFER = 64 * 1024;

export const TOPIN_TYPES = {
  0x01: "login",
  0x08: "GPS (formato 2)",
  0x09: "GPS guardado (formato 2)",
  0x10: "GPS",
  0x11: "GPS guardado",
  0x13: "estado",
  0x14: "reposo",
  0x15: "restablecer de fábrica",
  0x17: "WiFi guardado",
  0x18: "WiFi + antenas",
  0x19: "WiFi + antenas guardado",
  0x1a: "WiFi + antenas (formato 2)",
  0x30: "pide hora",
  0x41: "número SOS",
  0x48: "reiniciar",
  0x49: "buscar (sonar)",
  0x57: "sincronización (vacío)",
  0x69: "WiFi",
  0x80: "ubicar ahora",
  0x81: "carga completa",
  0x82: "cargador conectado",
  0x83: "cargador desconectado",
  0x86: "exceso de velocidad",
  0x92: "vibración activada",
  0x93: "vibración desactivada",
  0x94: "alarma de vibración",
  0x97: "intervalo de ubicación (servidor)",
  0x98: "intervalo de reporte",
  0x99: "alarma SOS",
  0xb3: "ICCID de la SIM",
  0xfc: "firmware",
};

const WIFI_TYPES = new Set([0x17, 0x18, 0x19, 0x1a, 0x69]);

const hex2 = (n) => `0x${n.toString(16).padStart(2, "0")}`;

function chunkHex(buf, max = 128) {
  const s = buf.toString("hex");
  return s.length > max * 2 ? `${s.slice(0, max * 2)}…` : s;
}

function colombiaTime(ms) {
  return new Date(ms).toLocaleString("es-CO", coLocaleOpts);
}

function isHeader(buf, i) {
  return (buf[i] === 0x78 && buf[i + 1] === 0x78) || (buf[i] === 0x79 && buf[i + 1] === 0x79);
}

/**
 * Separa tramas completas. Devuelve lo que sobra para juntarlo con el siguiente paquete TCP.
 * Si el búfer no empieza con 78 78 (o 79 79), salta hasta la siguiente cabecera.
 */
export function extractTopinFrames(buffer) {
  const frames = [];
  let discarded = 0;
  let buf = buffer;
  for (;;) {
    let start = 0;
    while (start + 1 < buf.length && !isHeader(buf, start)) start++;
    if (start > 0) {
      discarded += start;
      buf = buf.subarray(start);
    }
    if (buf.length < 5 || !isHeader(buf, 0)) break;

    let expected = 4; // cabecera + 0D 0A
    if (buf[0] === 0x78) expected += 1 + buf[2];
    else expected += 2 + buf.readUInt16BE(2);

    let frameLength = 0;
    if (buf.length >= expected && buf[expected - 2] === 0x0d && buf[expected - 1] === 0x0a) {
      frameLength = expected;
    } else {
      for (let i = 0; i + 1 < buf.length; i++) {
        if (buf[i] === 0x0d && buf[i + 1] === 0x0a && i + 2 >= expected - 3) {
          frameLength = i + 2;
          break;
        }
      }
    }
    if (!frameLength) break; // trama incompleta: esperar más datos
    frames.push(buf.subarray(0, frameLength));
    buf = buf.subarray(frameLength);
  }
  return { frames, rest: buf, discarded };
}

/** Separa cabecera, largo, tipo y contenido (sin el 0D 0A final). */
export function parseTopinFrame(frame) {
  const short = frame[0] === 0x78;
  const length = short ? frame[2] : frame.readUInt16BE(2);
  const typeIndex = short ? 3 : 4;
  return {
    short,
    length,
    type: frame[typeIndex],
    content: Buffer.from(frame.subarray(typeIndex + 1, frame.length - 2)),
  };
}

/** Arma una respuesta: 78 78 | largo | tipo | contenido | 0D 0A. */
export function buildTopinResponse(length, type, content = Buffer.alloc(0)) {
  return Buffer.concat([Buffer.from([0x78, 0x78, length & 0xff, type]), content, Buffer.from([0x0d, 0x0a])]);
}

/** Hora actual en UTC: año (2), mes, día, hora, minuto, segundo. */
export function utcTimeBytes(date = new Date()) {
  const b = Buffer.alloc(7);
  b.writeUInt16BE(date.getUTCFullYear(), 0);
  b[2] = date.getUTCMonth() + 1;
  b[3] = date.getUTCDate();
  b[4] = date.getUTCHours();
  b[5] = date.getUTCMinutes();
  b[6] = date.getUTCSeconds();
  return b;
}

export function parseLogin(content) {
  return {
    imei: content.subarray(0, 8).toString("hex").slice(1),
    extraHex: content.subarray(8).toString("hex"),
  };
}

function binaryTimeMs(b, o) {
  // AA MM DD hh mm ss en binario, UTC (así lo maneja Traccar para Topin).
  return Date.UTC(2000 + b[o], b[o + 1] - 1, b[o + 2], b[o + 3], b[o + 4], b[o + 5]);
}

function bcdTimeMs(b, o) {
  const s = b.subarray(o, o + 6).toString("hex");
  if (!/^\d{12}$/.test(s)) return NaN;
  const [yy, mo, dd, hh, mi, ss] = s.match(/../g).map(Number);
  return Date.UTC(2000 + yy, mo - 1, dd, hh, mi, ss);
}

function decodeAlarm(byte) {
  const alarms = [];
  if (byte & 0x01) alarms.push("vibración");
  if (byte & 0x02) alarms.push("exceso de velocidad");
  if (byte & 0x10) alarms.push("batería baja");
  return alarms;
}

/** GPS (0x10 / 0x11), formato GT06: hora, satélites, lat, lon, velocidad, rumbo/banderas, [altitud, alarma]. */
export function parseGps(content) {
  if (content.length < 18) return { error: "GPS incompleto" };
  let lat = content.readUInt32BE(7) / 1_800_000;
  let lon = content.readUInt32BE(11) / 1_800_000;
  const flags = content.readUInt16BE(16);
  if (!(flags & (1 << 10))) lat = -lat; // bit 10 = norte
  if (flags & (1 << 11)) lon = -lon; // bit 11 = oeste
  const gps = {
    timestampMs: binaryTimeMs(content, 0),
    satellites: content[6] & 0x0f,
    lat,
    lon,
    speedKmh: content[15],
    courseDeg: flags & 0x3ff,
    fix: Boolean(flags & (1 << 12)),
    alarms: [],
  };
  if (content.length >= 21) {
    gps.altitudeM = content.readInt16BE(18);
    gps.alarms = decodeAlarm(content[20]);
  }
  return gps;
}

function readCoordinate2(b, o) {
  const degrees = b[o];
  const negative = (b[o + 1] & 0xf0) > 0;
  const decimal = b.readUIntBE(o + 1, 3) & 0x0fffff;
  const v = degrees + decimal / 1_000_000;
  return negative ? -v : v;
}

/** GPS formato 2 (0x08 / 0x09). */
export function parseGps2(content) {
  if (content.length < 25) return { error: "GPS (formato 2) incompleto" };
  return {
    timestampMs: binaryTimeMs(content, 0),
    lat: readCoordinate2(content, 6),
    lon: readCoordinate2(content, 10),
    speedKmh: content[22],
    courseDeg: content[23] * 2,
    satellites: content[24],
    alarms: [],
  };
}

/**
 * WiFi + antenas (0x17, 0x18, 0x19, 0x1A, 0x69): hora BCD, N redes WiFi (N = campo largo),
 * cantidad de antenas, MCC, MNC y antenas. Las antenas pueden venir con LAC/CID de 2 bytes
 * o de 4 (4G); se decide por los bytes que quedan.
 */
export function parseWifiLbs(type, length, content) {
  if (content.length < 6) return { error: "reporte WiFi incompleto" };
  const out = { timestampMs: bcdTimeMs(content, 0), wifi: [], cells: [], alarms: [], wideCells: false };
  let o = 6;
  for (let i = 0; i < length && o + 7 <= content.length; i++, o += 7) {
    out.wifi.push({
      mac: [...content.subarray(o, o + 6)].map((b) => b.toString(16).padStart(2, "0")).join(":"),
      signal: content[o + 6],
    });
  }
  if (o + 4 > content.length) return out;
  const cellCount = content[o];
  out.mcc = content.readUInt16BE(o + 1);
  out.mnc = content[o + 3];
  o += 4;
  const remaining = content.length - o;
  const wide = type === 0x1a || remaining >= cellCount * 9;
  out.wideCells = wide;
  const size = wide ? 9 : 5;
  for (let i = 0; i < cellCount && o + size <= content.length; i++, o += size) {
    out.cells.push(
      wide
        ? { lac: content.readUInt32BE(o), cid: content.readUInt32BE(o + 4), signal: content[o + 8] }
        : { lac: content.readUInt16BE(o), cid: content.readUInt16BE(o + 2), signal: content[o + 4] },
    );
  }
  if (o < content.length) out.alarms = decodeAlarm(content[o]);
  return out;
}

/** Estado (0x13): batería, versión, zona horaria, intervalo y opcionales (señal, temperatura, carga, pulso). */
export function parseStatus(content) {
  const s = {
    battery: content[0],
    firmware: content[1],
    timezone: content[2] > 127 ? content[2] - 256 : content[2], // con signo: 0xFB = -5 (Colombia)
    intervalRaw: content[3],
  };
  // ZX910: el estado trae 21 bytes y "cargando" va justo después de la señal (byte 5).
  // Comprobado conectando el cargador: pasó de 00 a 01. El formato de Traccar (abajo) lo
  // busca en el byte 8, que en este equipo siempre llega en 00.
  if (content.length >= 21) {
    s.rssi = content[4];
    s.charging = content[5] > 0;
    return s;
  }
  let o = 4;
  if (content.length >= o + 1) s.rssi = content[o++];
  if (content.length >= o + 3) o += 3; // temperatura
  if (content.length >= o + 1) s.charging = content[o++] > 0;
  if (content.length >= o + 1) s.heartRate = content[o++];
  return s;
}

function durationText(sec) {
  if (sec < 3600) return `${Math.round(sec / 60)}m`;
  if (sec < 48 * 3600) return `${(sec / 3600).toFixed(1)}h`;
  return `${(sec / 86400).toFixed(1)} días`;
}

function ageText(ms) {
  if (Number.isNaN(ms)) return null;
  const sec = (Date.now() - ms) / 1000;
  if (sec < 90 && sec > -90) return null;
  if (sec < 0) return `reloj del equipo adelantado ~${durationText(-sec)}`;
  return `~${durationText(sec)} más antiguo`;
}

function describeGps(g) {
  if (g.error) return `error=${g.error}`;
  const parts = [`llegóCO=${colombiaTime(Date.now())}`];
  if (!Number.isNaN(g.timestampMs)) {
    parts.push(`puntoGpsCO=${colombiaTime(g.timestampMs)}`);
    const age = ageText(g.timestampMs);
    if (age) parts.push(age);
  }
  parts.push(`lat=${g.lat.toFixed(6)} lon=${g.lon.toFixed(6)}`);
  if (g.fix != null) parts.push(`fix=${g.fix ? "sí" : "no"}`);
  parts.push(`vel=${g.speedKmh}km/h`, `rumbo=${g.courseDeg}°`);
  if (g.altitudeM != null) parts.push(`alt=${g.altitudeM}m`);
  parts.push(`sats=${g.satellites}`);
  if (g.alarms.length) parts.push(`alarmas=${g.alarms.join(",")}`);
  if (g.fix !== false) parts.push(`mapa=https://maps.google.com/?q=${g.lat.toFixed(6)},${g.lon.toFixed(6)}`);
  return parts.join(" | ");
}

function describeWifiLbs(w) {
  if (w.error) return `error=${w.error}`;
  const parts = [`llegóCO=${colombiaTime(Date.now())}`];
  if (!Number.isNaN(w.timestampMs)) {
    parts.push(`horaEquipoCO=${colombiaTime(w.timestampMs)}`);
    const age = ageText(w.timestampMs);
    if (age) parts.push(age);
  }
  parts.push(`WiFi=${w.wifi.length} redes`);
  if (w.cells.length) {
    const c = w.cells[0];
    parts.push(`LBS MCC=${w.mcc} MNC=${w.mnc} LAC=${c.lac} CID=${c.cid} (${w.cells.length} antenas)`);
  }
  if (w.alarms.length) parts.push(`alarmas=${w.alarms.join(",")}`);
  parts.push("sin GPS (ubicación aproximada por WiFi/antenas)");
  return parts.join(" | ");
}

function asciiText(buf) {
  return buf.toString("latin1").replace(/[^\x20-\x7e]/g, "").trim();
}

/** Firmware (0xFC): "ZX910.LA.26.20260526#FC552F...#" -> { firmware, model }. */
export function parseFirmware(content) {
  const text = asciiText(content);
  const firmware = text.split("#")[0];
  return { firmware, model: firmware.split(".")[0] || undefined, raw: text };
}

// Conexiones abiertas por IMEI. Cerrar una hace que el GPS se reconecte en segundos y, al
// volver a entrar, siempre manda su estado (batería): así se pide la batería "ya".
const openSockets = new Map();
const closedOnPurpose = new WeakSet();

/**
 * Comandos que el servidor le puede mandar al GPS por la misma conexión, sin SMS.
 * Fuente: "ZhongXun Topin Locator Communication Protocol" (2017). Los que pueden dejar el equipo
 * inservible (restaurar de fábrica 0x15, dejar de enviar datos 0x44) no están a propósito.
 */
export const TOPIN_COMMANDS = {
  locate: { type: 0x80, label: "Ubicar ahora", build: () => Buffer.alloc(0) },
  findOn: { type: 0x49, label: "Buscar (sonar)", build: () => Buffer.from([0x01]) },
  findOff: { type: 0x49, label: "Dejar de buscar", build: () => Buffer.from([0x00]) },
  locationInterval: {
    type: 0x97,
    label: "Intervalo de ubicación",
    build(sec) {
      if (!Number.isInteger(sec) || sec < 10 || sec > 7200) throw new Error("el intervalo de ubicación va de 10 a 7200 segundos");
      const b = Buffer.alloc(2);
      b.writeUInt16BE(sec);
      return b;
    },
  },
  statusInterval: {
    type: 0x13,
    label: "Intervalo de batería",
    build(min) {
      if (!Number.isInteger(min) || min < 1 || min > 60) throw new Error("el intervalo de batería va de 1 a 60 minutos");
      return Buffer.from([min]);
    },
  },
  restart: { type: 0x48, label: "Reiniciar", build: () => Buffer.alloc(0) },
  // Alarma de movimiento: el GPS manda 0x94 cuando lo mueven/sacuden. Nivel de sensibilidad 1 a 5.
  motionOn: {
    type: 0x92,
    label: "Alerta de movimiento",
    build(level = 1) {
      if (!Number.isInteger(level) || level < 1 || level > 5) throw new Error("la sensibilidad va de 1 a 5");
      return Buffer.from([level]);
    },
  },
  motionOff: { type: 0x93, label: "Sin alerta de movimiento", build: () => Buffer.alloc(0) },
  // Alarma de velocidad: el GPS manda 0x86 si pasa de esos km/h (0 = apagada).
  overspeed: {
    type: 0x86,
    label: "Alerta de velocidad",
    build(kmh) {
      if (!Number.isInteger(kmh) || kmh < 0 || kmh > 255) throw new Error("la velocidad va de 0 a 255 km/h");
      return Buffer.from([kmh]);
    },
  },
};

/** Trama de un comando: 78 78 | largo (tipo + contenido) | tipo | contenido | 0D 0A. Falla si el valor no sirve. */
export function buildTopinCommand(name, value) {
  const cmd = TOPIN_COMMANDS[name];
  if (!cmd) throw new Error(`comando desconocido: ${name}`);
  const content = cmd.build(value);
  return buildTopinResponse(1 + content.length, cmd.type, content);
}

// Comandos mandados hace poco por GPS: el equipo los confirma devolviendo el mismo tipo
// (visto con 0x80, 0x49 y 0x92). imei -> Map(tipo -> hora).
const lastSent = new Map();
function noteSent(imei, type) {
  if (!lastSent.has(imei)) lastSent.set(imei, new Map());
  lastSent.get(imei).set(type, Date.now());
}
const ACK_TYPES = new Set([0x48, 0x49, 0x80, 0x86, 0x92, 0x93]);

/** Manda un comando a todas las conexiones abiertas de ese GPS. Devuelve cuántas y la trama. */
export function sendTopinCommand(imei, name, value) {
  const frame = buildTopinCommand(name, value);
  const sockets = [...(openSockets.get(imei) ?? [])];
  noteSent(imei, TOPIN_COMMANDS[name].type);
  for (const socket of sockets) socket.write(frame);
  console.log(`[TOPIN] → comando ${name}${value != null ? ` (${value})` : ""} | imei=${imei} | conexiones=${sockets.length} | hex=${frame.toString("hex")}`);
  return { sent: sockets.length, hex: frame.toString("hex"), label: TOPIN_COMMANDS[name].label };
}

/**
 * Ajustes que se pidieron desde el panel y que el GPS podría olvidar si se reinicia o se queda sin
 * batería: el servidor se los vuelve a mandar cada vez que se conecta.
 */
export function savedSettingsCommands(d) {
  const cmds = [];
  if (d?.requestedLocationIntervalSec) cmds.push(["locationInterval", d.requestedLocationIntervalSec]);
  if (d?.motionAlarm === true) cmds.push(["motionOn", d.motionLevel ?? 1]);
  if (d?.overspeedKmh > 0) cmds.push(["overspeed", d.overspeedKmh]);
  return cmds;
}

/** Cierra las conexiones de ese GPS para que se reconecte y mande el estado. Devuelve cuántas cerró. */
export function reconnectTopin(imei) {
  const set = openSockets.get(imei);
  if (!set?.size) return 0;
  const sockets = [...set];
  for (const socket of sockets) {
    closedOnPurpose.add(socket);
    socket.destroy();
  }
  return sockets.length;
}

/**
 * Atiende una conexión TCP Topin: junta paquetes, corta tramas, responde lo que el equipo
 * espera (login, hora, confirmaciones) y escribe todo en el log.
 *
 * Opcional: `store` (GpsStore) guarda estado y recorrido; `geolocator` convierte WiFi/antenas
 * en coordenadas aproximadas; `statusIntervalMin` (prueba) responde al estado pidiendo que lo
 * mande cada N minutos, cambiando el byte de intervalo de la confirmación.
 */
export function createTopinSession(socket, id, options = {}) {
  const log = options.log ?? console.log;
  const logError = options.logError ?? console.error;
  const store = options.store ?? null;
  const geolocator = options.geolocator ?? null;
  const places = options.places ?? null;
  const statusIntervalMin = options.statusIntervalMin ?? null;
  const reapplyDelayMs = options.reapplyDelayMs ?? 5000;
  const reapplyGapMs = options.reapplyGapMs ?? 1500;
  const LEARN_WINDOW_MS = 2 * 60_000;
  let buffer = Buffer.alloc(0);
  let imei = null;

  /** Aprende redes WiFi si hay un punto GPS bueno y quieto cerca en el tiempo. */
  function maybeLearn(gps, scan) {
    if (!places || !gps || !scan?.wifi?.length) return;
    if (gps.source !== "gps" || gps.valid === false) return;
    if (Math.abs((gps.receivedAt ?? 0) - scan.ts) > LEARN_WINDOW_MS) return;
    if ((gps.speedKmh ?? 0) > 5) return;
    if (gps.satellites != null && gps.satellites < 4) return;
    places.learn(scan.wifi.map((a) => a.mac), gps.lat, gps.lon);
    log(`[LUGARES] ${id} | imei=${imei} | aprendidas ${scan.wifi.length} redes WiFi en el último punto GPS`);
  }

  function saveFromWifi(w, type) {
    if (!store || !imei) return;
    const deviceImei = imei;
    const scan = { ts: Date.now(), wifi: w.wifi };
    if (w.wifi.length) {
      store.updateDevice(deviceImei, { lastWifiScan: scan });
      maybeLearn(store.devices.get(deviceImei)?.lastGpsPosition, scan);
    }

    const ts = Number.isNaN(w.timestampMs) ? Date.now() : w.timestampMs;
    const common = { ts, stored: type === 0x17 || type === 0x19, wifiCount: w.wifi.length, cellCount: w.cells.length };

    // 1) Datos propios: lugares marcados y redes aprendidas (gratis, no sale nada del servidor).
    const own = places?.locate(w.wifi);
    if (own) {
      geolocator?.countLearned?.();
      store.addPosition(deviceImei, { ...common, lat: own.lat, lon: own.lon, accuracyM: own.accuracyM, source: own.source, provider: own.provider, placeName: own.placeName });
      log(
        `[GPS-TOPIN] ${id} | imei=${deviceImei} | ${own.placeName ? `en "${own.placeName}"` : "aprox por redes aprendidas"} | lat=${own.lat.toFixed(6)} lon=${own.lon.toFixed(6)} | ±${own.accuracyM}m | ${own.matches} redes reconocidas`,
      );
      return;
    }

    // 2) Proveedor externo (Google si hay clave; si no, BeaconDB).
    if (!geolocator) return;
    geolocator
      .locate(w)
      .then((r) => {
        if (r.error) {
          log(`[GPS-TOPIN] ${id} | imei=${deviceImei} | sin ubicación aproximada (${r.provider}: ${r.error})`);
          return;
        }
        const source = r.usedWifi ? "wifi" : "lbs";
        store.addPosition(deviceImei, { ...common, lat: r.lat, lon: r.lon, accuracyM: r.accuracyM, source, provider: r.provider });
        // Aprende solo: estas redes quedan guardadas en ese punto y la próxima vez se ubican
        // gratis, sin preguntar afuera (pesan menos que lo aprendido con GPS).
        if (places && r.usedWifi && !r.cached && r.accuracyM > 0 && r.accuracyM <= 60 && w.wifi.length >= 2) {
          places.learn(w.wifi.map((a) => a.mac), r.lat, r.lon, { weight: 0.5 });
          log(`[LUGARES] ${id} | imei=${deviceImei} | aprendidas ${w.wifi.length} redes WiFi con la respuesta de ${r.provider} (±${r.accuracyM}m)`);
        }
        log(
          `[GPS-TOPIN] ${id} | imei=${deviceImei} | aprox por ${source === "wifi" ? "WiFi" : "antenas"} | lat=${r.lat.toFixed(6)} lon=${r.lon.toFixed(6)} | ±${r.accuracyM}m | ${r.provider}${r.cached ? " (caché)" : ""} | mapa=https://maps.google.com/?q=${r.lat.toFixed(6)},${r.lon.toFixed(6)}`,
        );
      })
      .catch((e) => logError(`[GPS-TOPIN] ${id} | error de geolocalización:`, e.message));
  }

  function saveGps(g, type, valid) {
    if (!store || !imei || g.error) return;
    if (!valid && g.lat === 0 && g.lon === 0) return;
    const saved = store.addPosition(imei, {
      ts: g.timestampMs,
      lat: g.lat,
      lon: g.lon,
      source: "gps",
      valid,
      speedKmh: g.speedKmh,
      courseDeg: g.courseDeg,
      satellites: g.satellites,
      altitudeM: g.altitudeM,
      stored: type === 0x11 || type === 0x09,
      alarms: g.alarms?.length ? g.alarms : undefined,
    });
    if (!saved) return; // fecha imposible: descartado
    // Si hace poco reportó redes WiFi, aprenderlas en este punto GPS.
    if (valid && !saved.stored) maybeLearn(saved, store.devices.get(imei)?.lastWifiScan);
    if (!saved.stored) noteAlarms(g.alarms);
  }

  /** Alarmas que vienen dentro de los reportes de ubicación (cada minuto). */
  function noteAlarms(alarms) {
    if (!store || !imei || !alarms?.length) return;
    store.updateDevice(imei, { lastAlarms: alarms, lastAlarmAt: Date.now() });
    if (alarms.includes("batería baja")) store.deviceLowBattery(imei);
  }

  /** Unos segundos después del login, le vuelve a mandar los ajustes guardados (uno cada 1,5 s). */
  function reapplySettings(deviceImei) {
    const cmds = store ? savedSettingsCommands(store.devices.get(deviceImei)) : [];
    cmds.forEach(([name, value], i) => {
      const timer = setTimeout(() => {
        if (!openSockets.get(deviceImei)?.has(socket)) return;
        try {
          noteSent(deviceImei, TOPIN_COMMANDS[name].type);
          send(buildTopinCommand(name, value), `reaplica ajuste ${name} (${value})`);
        } catch (e) {
          logError(`[TOPIN] ${id} | no se pudo reaplicar ${name}:`, e.message);
        }
      }, reapplyDelayMs + i * reapplyGapMs);
      timer.unref?.();
    });
  }

  function send(out, label) {
    try {
      socket.write(out);
    } catch (e) {
      logError(`[TOPIN] ${id} | error enviando ${label}:`, e.message);
      return;
    }
    log(`[TOPIN] ${id} | → ${label} | hex=${out.toString("hex")}`);
  }

  function sendTime(type) {
    send(buildTopinResponse(7, type, utcTimeBytes()), `${hex2(type)} hora UTC`);
  }

  function handleFrame(frame) {
    const f = parseTopinFrame(frame);
    const base = `[TOPIN] ${id} | imei=${imei ?? "?"} | msg=${hex2(f.type)} ${TOPIN_TYPES[f.type] ?? "desconocido"}`;

    if (f.type === 0x01) {
      const login = parseLogin(f.content);
      imei = login.imei;
      if (!openSockets.has(imei)) openSockets.set(imei, new Set());
      openSockets.get(imei).add(socket);
      log(`[TOPIN] ${id} | imei=${imei} | msg=0x01 login${login.extraHex ? ` | extra=${login.extraHex}` : ""}`);
      if (store) {
        store.setConnected(imei, id, true, id);
        store.countMessage(imei, "login");
      }
      send(buildTopinResponse(f.length, 0x01, Buffer.from([0x01])), "0x01 login aceptado");
      sendTime(0x30);
      reapplySettings(imei);
      return;
    }

    if (store && imei) store.countMessage(imei, hex2(f.type));

    // Confirmación de un comando que acabamos de mandar (no es una alarma nueva).
    const sentAt = imei && lastSent.get(imei)?.get(f.type);
    if (sentAt && ACK_TYPES.has(f.type) && Date.now() - sentAt < 15_000) {
      lastSent.get(imei).delete(f.type);
      log(`${base} | confirma el comando`);
      return;
    }

    if (f.type === 0x10 || f.type === 0x11) {
      const g = parseGps(f.content);
      log(`[GPS-TOPIN] ${id} | imei=${imei ?? "?"} | ${f.type === 0x11 ? "guardado | " : ""}${describeGps(g)}`);
      saveGps(g, f.type, g.fix !== false);
      send(buildTopinResponse(f.length, f.type, f.content.subarray(0, 6)), `${hex2(f.type)} confirmación`);
      return;
    }

    if (f.type === 0x08 || f.type === 0x09) {
      const g = parseGps2(f.content);
      log(`[GPS-TOPIN] ${id} | imei=${imei ?? "?"} | ${f.type === 0x09 ? "guardado | " : ""}${describeGps(g)}`);
      saveGps(g, f.type, f.type === 0x08);
      return; // Traccar no responde a este tipo
    }

    if (WIFI_TYPES.has(f.type)) {
      const w = parseWifiLbs(f.type, f.length, f.content);
      log(`${base} | ${describeWifiLbs(w)}`);
      send(buildTopinResponse(f.length, f.type, f.content.subarray(0, 6)), `${hex2(f.type)} confirmación`);
      if (!w.error) saveFromWifi(w, f.type);
      if (!w.error && f.type !== 0x17 && f.type !== 0x19) noteAlarms(w.alarms);
      return;
    }

    if (f.type === 0x13) {
      const s = parseStatus(f.content);
      const parts = [`bat=${s.battery}%`, `firmware=${s.firmware}`, `zona=${s.timezone}`, `intervalo=${s.intervalRaw}`];
      if (s.rssi != null) parts.push(`señal=${s.rssi}`);
      if (s.charging != null) parts.push(s.charging ? "cargando" : "sin cargar");
      log(`${base} | ${parts.join(" | ")} | contenido=${f.content.toString("hex")}`);
      if (store && imei) {
        store.updateDevice(imei, {
          battery: s.battery,
          firmwareVersion: s.firmware,
          timezone: s.timezone,
          statusInterval: s.intervalRaw,
          ...(s.rssi != null ? { signal: s.rssi } : {}),
          ...(s.charging != null ? { charging: s.charging } : {}),
          statusAt: Date.now(),
        });
        store.recordBattery(imei, { battery: s.battery, charging: s.charging });
      }
      // Normalmente se devuelve lo mismo que mandó. En prueba: responder con el intervalo de estado
      // en minutos, como dice el documento de Topin (78 78 02 13 MM 0D 0A).
      if (statusIntervalMin) send(buildTopinResponse(2, 0x13, Buffer.from([statusIntervalMin])), `0x13 confirmación (pide estado cada ${statusIntervalMin} min)`);
      else send(buildTopinResponse(f.length, 0x13, f.content), "0x13 confirmación");
      return;
    }

    if (f.type === 0x30) {
      log(base);
      sendTime(0x30);
      return;
    }

    if (f.type === 0xfc) {
      const fw = parseFirmware(f.content);
      log(`${base} | ${fw.raw}`);
      if (store && imei) store.updateDevice(imei, { firmware: fw.firmware, model: fw.model });
      return;
    }

    if (f.type === 0xb3) {
      const iccid = asciiText(f.content);
      log(`${base} | …${iccid.slice(-4)}`);
      if (store && imei) store.updateDevice(imei, { iccid });
      return;
    }

    if (f.type === 0x98 && f.content.length >= 2) {
      const seconds = f.content.readUInt16BE(0);
      log(`${base} | ${seconds} s`);
      if (store && imei) store.updateDevice(imei, { intervalSec: seconds, intervalAt: Date.now() });
      // El documento pide devolverlo igual para que el GPS sepa que quedó sincronizado.
      send(buildTopinResponse(3, 0x98, f.content.subarray(0, 2)), "0x98 confirmación");
      return;
    }

    // Cargador: el GPS avisa al instante (no hay que esperar el estado de cada 8 min).
    if (f.type === 0x82 || f.type === 0x83 || f.type === 0x81) {
      log(base);
      if (store && imei) {
        if (f.type === 0x81) store.addAlert(imei, { type: "battery_full", level: "info", text: "Carga completa" });
        else store.setCharging(imei, f.type === 0x82);
      }
      return;
    }

    if ((f.type === 0x94 || f.type === 0x99 || f.type === 0x86) && store && imei) {
      const kmh = f.type === 0x86 ? f.content[0] : null;
      store.updateDevice(imei, { lastAlarms: [f.type === 0x99 ? "SOS" : f.type === 0x86 ? "exceso de velocidad" : "movimiento"], lastAlarmAt: Date.now() });
      // A la campanita. El movimiento se avisa máximo cada 10 min para no llenarla.
      if (f.type === 0x99) store.addAlert(imei, { type: "sos", level: "critical", text: "SOS: presionaron el botón de emergencia" });
      if (f.type === 0x94) store.addAlertOnce(imei, { type: "motion", level: "warning", text: "Movimiento detectado" }, 10 * 60_000);
      if (f.type === 0x86) store.addAlertOnce(imei, { type: "overspeed", level: "warning", text: `Exceso de velocidad${kmh ? ` (más de ${kmh} km/h)` : ""}` }, 10 * 60_000);
    }

    // 0x94 vibración, 0x99 SOS y demás: solo registrar (Traccar no responde a estos).
    log(`${base} | largo=${f.length} | contenido=${chunkHex(f.content)}`);
  }

  return {
    onData(chunk) {
      log(`[TOPIN] ${id} | len=${chunk.length} | hex=${chunkHex(chunk)}`);
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : Buffer.from(chunk);
      const { frames, rest, discarded } = extractTopinFrames(buffer);
      if (discarded) log(`[TOPIN] ${id} | ${discarded} bytes fuera de trama descartados`);
      buffer = Buffer.from(rest);
      if (buffer.length > MAX_BUFFER) {
        log(`[TOPIN] ${id} | búfer sin cierre 0D 0A (${buffer.length} bytes), se descarta`);
        buffer = Buffer.alloc(0);
      }
      for (const frame of frames) {
        try {
          handleFrame(frame);
        } catch (e) {
          logError(`[TOPIN] ${id} | error procesando trama:`, e.message, frame.toString("hex"));
        }
      }
    },
    onClose() {
      if (imei) openSockets.get(imei)?.delete(socket);
      if (!store || !imei) return;
      store.setConnected(imei, id, false);
      const d = store.devices.get(imei);
      // Si la cerramos nosotros para pedir la batería, no es que se haya apagado.
      if (d && !d.connected && !closedOnPurpose.has(socket) && !d.charging && d.battery != null && d.battery <= 10) {
        store.addAlert(imei, {
          type: "offline_low",
          level: "critical",
          text: `Se desconectó con ${d.battery} % de batería: probablemente se apagó`,
        });
      }
    },
  };
}
