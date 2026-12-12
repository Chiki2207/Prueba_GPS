/**
 * JT/T 808 (2013) para rastreadores que hablan "808". (Ojo: el Topin rosado de mascotas NO usa
 * este protocolo por defecto; habla el suyo, tramas 78 78; ver topin.js.)
 *
 * Trama: 0x7E | cabecera | cuerpo | checksum (XOR) | 0x7E
 * Escape dentro de la trama: 0x7E <-> 0x7D 0x02, 0x7D <-> 0x7D 0x01.
 * Referencia: "Protocol & Data Format based on JT/T 808-2013" del fabricante (V1.07).
 *
 * Flujo típico del equipo: registro (0x0100) -> le respondemos 0x8100 con un código ->
 * autenticación (0x0102) con ese código -> latidos (0x0002) y ubicaciones (0x0200 / 0x0704).
 * Si el servidor no responde al registro, el equipo suele repetirlo y no manda ubicaciones.
 */

const TZ_CO = "America/Bogota";
const coLocaleOpts = { timeZone: TZ_CO, dateStyle: "short", timeStyle: "medium" };

/** Zona horaria en la que el equipo manda la hora. El estándar (y este fabricante) usa GMT+8. */
const DEVICE_TZ_HOURS = Number(process.env.JT808_DEVICE_TZ_HOURS ?? 8);
/** Código que le damos al registrarse; el equipo lo devuelve en la autenticación (máx. 20 bytes). */
const AUTH_CODE = (process.env.JT808_AUTH_CODE || "BUSCANINOS").slice(0, 20);
/** Si llega basura sin delimitadores, no dejar crecer el búfer indefinidamente. */
const MAX_BUFFER = 64 * 1024;

export const MSG_NAMES = {
  0x0001: "respuesta del equipo",
  0x0002: "latido",
  0x0003: "baja del equipo",
  0x0100: "registro",
  0x0102: "autenticación",
  0x0104: "respuesta de parámetros",
  0x0109: "pide hora",
  0x0200: "ubicación",
  0x0210: "batería en reposo",
  0x0704: "ubicaciones en lote",
  0x0808: "aviso 808 estándar",
  0x1004: "pide servidor de distribución",
  0x1005: "voltaje/corriente externa",
  0x1006: "estado GPRS en reposo",
  0x1107: "ICCID",
  0x8001: "respuesta general",
  0x8100: "respuesta de registro",
  0x8109: "hora",
};

/** Mensajes que, según el documento, el servidor no necesita responder. */
const NO_REPLY = new Set([0x0001, 0x0808, 0x1004, 0x1005]);

const hex4 = (n) => `0x${n.toString(16).padStart(4, "0")}`;

function chunkHex(buf, max = 128) {
  const s = buf.toString("hex");
  return s.length > max * 2 ? `${s.slice(0, max * 2)}…` : s;
}

function bcdString(buf) {
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Texto ASCII de un campo de ancho fijo: quita relleno 0x00 y caracteres no imprimibles. */
function asciiField(buf) {
  return buf
    .toString("latin1")
    .replace(/[^\x20-\x7e]/g, "")
    .trim();
}

export function unescapeBytes(buf) {
  const out = [];
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b === 0x7d && i + 1 < buf.length) {
      const next = buf[i + 1];
      if (next === 0x02) {
        out.push(0x7e);
        i++;
        continue;
      }
      if (next === 0x01) {
        out.push(0x7d);
        i++;
        continue;
      }
    }
    out.push(b);
  }
  return Buffer.from(out);
}

export function escapeBytes(buf) {
  const out = [];
  for (const b of buf) {
    if (b === 0x7e) out.push(0x7d, 0x02);
    else if (b === 0x7d) out.push(0x7d, 0x01);
    else out.push(b);
  }
  return Buffer.from(out);
}

export function xorChecksum(buf) {
  let c = 0;
  for (const b of buf) c ^= b;
  return c;
}

/**
 * Separa tramas completas (contenido entre dos 0x7E, todavía escapado).
 * Devuelve lo que sobra (trama incompleta) para juntarlo con el siguiente paquete TCP.
 */
export function extractFrames(buffer) {
  const frames = [];
  let start = buffer.indexOf(0x7e);
  if (start < 0) return { frames, rest: Buffer.alloc(0), discarded: buffer.length };
  let discarded = start;
  for (;;) {
    const end = buffer.indexOf(0x7e, start + 1);
    if (end < 0) break;
    if (end === start + 1) {
      // Dos 0x7E seguidos: el segundo abre la siguiente trama.
      start = end;
      continue;
    }
    frames.push(buffer.subarray(start + 1, end));
    const next = buffer.indexOf(0x7e, end + 1);
    if (next < 0) {
      discarded += buffer.length - (end + 1);
      return { frames, rest: Buffer.alloc(0), discarded };
    }
    discarded += next - (end + 1);
    start = next;
  }
  return { frames, rest: buffer.subarray(start), discarded };
}

/** Interpreta una trama ya sin escape (sin los 0x7E de los extremos). */
export function parseFrame(content) {
  if (content.length < 13) return { error: `trama muy corta (${content.length} bytes)` };
  const checksum = content[content.length - 1];
  const data = content.subarray(0, content.length - 1);
  const checksumOk = xorChecksum(data) === checksum;

  let o = 0;
  const msgId = data.readUInt16BE(o);
  o += 2;
  const attr = data.readUInt16BE(o);
  o += 2;
  const bodyLength = attr & 0x03ff;
  const encryption = (attr >> 10) & 0x07;
  const subpackage = Boolean(attr & 0x2000);
  // Bit 14: cabecera de la versión 2019 (versión de protocolo + teléfono de 10 bytes).
  const is2019 = Boolean(attr & 0x4000);
  let protocolVersion = null;
  if (is2019) {
    protocolVersion = data[o];
    o += 1;
  }
  const phoneLen = is2019 ? 10 : 6;
  if (data.length < o + phoneLen + 2 + (subpackage ? 4 : 0)) {
    return { error: "cabecera incompleta", msgId };
  }
  const phoneBuf = Buffer.from(data.subarray(o, o + phoneLen));
  o += phoneLen;
  const seq = data.readUInt16BE(o);
  o += 2;
  let packetTotal = null;
  let packetIndex = null;
  if (subpackage) {
    packetTotal = data.readUInt16BE(o);
    packetIndex = data.readUInt16BE(o + 2);
    o += 4;
  }
  const body = Buffer.from(data.subarray(o));
  return {
    msgId,
    attr,
    bodyLength,
    bodyLengthOk: body.length === bodyLength,
    encryption,
    subpackage,
    packetTotal,
    packetIndex,
    is2019,
    protocolVersion,
    phoneBuf,
    phone: bcdString(phoneBuf).replace(/^0+(?=\d)/, ""),
    seq,
    body,
    checksumOk,
  };
}

/** Arma una trama lista para enviar (con checksum, escape y los 0x7E). */
export function buildFrame({ msgId, phoneBuf, seq, body = Buffer.alloc(0), is2019 = false, protocolVersion = 1 }) {
  let attr = body.length & 0x03ff;
  if (is2019) attr |= 0x4000;
  const head = Buffer.alloc(4);
  head.writeUInt16BE(msgId, 0);
  head.writeUInt16BE(attr, 2);
  const seqBuf = Buffer.alloc(2);
  seqBuf.writeUInt16BE(seq & 0xffff, 0);
  const parts = [head];
  if (is2019) parts.push(Buffer.from([protocolVersion ?? 1]));
  parts.push(phoneBuf, seqBuf, body);
  const data = Buffer.concat(parts);
  const withSum = Buffer.concat([data, Buffer.from([xorChecksum(data)])]);
  return Buffer.concat([Buffer.from([0x7e]), escapeBytes(withSum), Buffer.from([0x7e])]);
}

/** Hora BCD YYMMDDhhmmss en la zona del equipo -> milisegundos UTC. */
export function parseBcdTime(buf, tzHours = DEVICE_TZ_HOURS) {
  const raw = bcdString(buf);
  if (!/^\d{12}$/.test(raw)) return { raw, ms: NaN };
  const [yy, mo, dd, hh, mi, ss] = raw.match(/../g).map(Number);
  const ms = Date.UTC(2000 + yy, mo - 1, dd, hh, mi, ss) - tzHours * 3600_000;
  return { raw, ms };
}

/**
 * Registro (0x0100). El documento dice modelo de 20 bytes (2013) pero su ejemplo usa
 * el diseño 2011 (modelo de 8 bytes); se elige por el largo del cuerpo.
 */
export function parseRegistration(body) {
  if (body.length < 25) return { error: "registro incompleto", hex: body.toString("hex") };
  const layout2013 = body.length >= 37;
  const modelLen = layout2013 ? 20 : 8;
  const idStart = 9 + modelLen;
  return {
    province: body.readUInt16BE(0),
    city: body.readUInt16BE(2),
    manufacturer: asciiField(body.subarray(4, 9)),
    model: asciiField(body.subarray(9, idStart)),
    terminalId: asciiField(body.subarray(idStart, idStart + 7)),
    plateColor: body[idStart + 7],
    plate: asciiField(body.subarray(idStart + 8)),
    layout: layout2013 ? "2013" : "2011",
    hex: body.toString("hex"),
  };
}

const ALARM_BITS = {
  0: "SOS",
  1: "exceso de velocidad",
  5: "antena GPS desconectada",
  6: "antena GPS en corto",
  7: "batería baja",
  8: "corte de alimentación",
};

function describeAlarms(alarm) {
  return Object.entries(ALARM_BITS)
    .filter(([bit]) => alarm & (1 << Number(bit)))
    .map(([, name]) => name);
}

/** Ubicación (0x0200): información básica de 28 bytes + campos adicionales (id, largo, valor). */
export function parseLocation(body) {
  if (body.length < 28) return { error: "ubicación incompleta", hex: body.toString("hex") };
  const alarm = body.readUInt32BE(0);
  const status = body.readUInt32BE(4);
  let lat = body.readUInt32BE(8) / 1e6;
  let lon = body.readUInt32BE(12) / 1e6;
  if (status & 0x04) lat = -lat; // bit 2: latitud sur
  if (status & 0x08) lon = -lon; // bit 3: longitud oeste (Colombia)
  const time = parseBcdTime(body.subarray(22, 28));
  const loc = {
    alarm,
    alarms: describeAlarms(alarm),
    status,
    acc: Boolean(status & 0x01),
    fix: Boolean(status & 0x02),
    lat,
    lon,
    altitudeM: body.readUInt16BE(16),
    speedKmh: body.readUInt16BE(18) / 10,
    courseDeg: body.readUInt16BE(20),
    timeRaw: time.raw,
    timestampMs: time.ms,
    unknownExtras: [],
  };

  let o = 28;
  while (o + 2 <= body.length) {
    const id = body[o];
    const len = body[o + 1];
    const v = body.subarray(o + 2, o + 2 + len);
    if (v.length < len) {
      loc.extrasTruncated = true;
      break;
    }
    switch (id) {
      case 0x01:
        if (len >= 4) loc.mileageKm = v.readUInt32BE(0) / 10;
        break;
      case 0x30:
        loc.rssi = v[0];
        break;
      case 0x31:
        loc.satellites = v[0];
        break;
      case 0x04: // formato viejo del mismo campo (el documento lo pasó a 0xE4)
      case 0xe4:
        if (len >= 2) {
          loc.charging = v[0] === 0;
          loc.battery = v[1];
        }
        break;
      case 0x05:
      case 0xe5:
        loc.moving = v[0] === 1;
        break;
      case 0x06:
      case 0xe6:
        loc.smsFlag = v[0];
        break;
      case 0xe7:
        loc.statusExtraHex = v.toString("hex");
        break;
      case 0xeb: {
        // Antenas celulares: MCC (2), MNC (1) y hasta 6 x [LAC (2), CID (2), señal (1)].
        if (len >= 3) {
          const cells = [];
          for (let i = 3; i + 5 <= len; i += 5) {
            cells.push({ lac: v.readUInt16BE(i), cid: v.readUInt16BE(i + 2), signal: v[i + 4] });
          }
          loc.lbs = { mcc: v.readUInt16BE(0), mnc: v[2], cells };
        }
        break;
      }
      case 0xec: {
        // Redes WiFi cercanas: hasta 6 x [MAC (6), señal (1)].
        const wifi = [];
        for (let i = 0; i + 7 <= len; i += 7) {
          wifi.push({ mac: [...v.subarray(i, i + 6)].map((b) => b.toString(16).padStart(2, "0")).join(":"), signal: v[i + 6] });
        }
        loc.wifi = wifi;
        break;
      }
      case 0xee:
        loc.lbs4gHex = v.toString("hex"); // formato no documentado
        break;
      default:
        loc.unknownExtras.push(`${id.toString(16).padStart(2, "0")}:${v.toString("hex")}`);
    }
    o += 2 + len;
  }
  return loc;
}

/** Lote de ubicaciones (0x0704): cantidad (2), tipo (1: 0 normal, 1 zona sin señal), [largo (2) + 0x0200]. */
export function parseBatch(body) {
  if (body.length < 3) return { error: "lote incompleto", items: [] };
  const count = body.readUInt16BE(0);
  const type = body[2];
  const items = [];
  let o = 3;
  while (o + 2 <= body.length && items.length < count) {
    const len = body.readUInt16BE(o);
    const item = body.subarray(o + 2, o + 2 + len);
    if (item.length < len) break;
    items.push(parseLocation(item));
    o += 2 + len;
  }
  return { count, type, items };
}

function colombiaTime(ms) {
  return new Date(ms).toLocaleString("es-CO", coLocaleOpts);
}

function describeLocation(loc) {
  if (loc.error) return `error=${loc.error} | hex=${loc.hex}`;
  const parts = [`llegóCO=${colombiaTime(Date.now())}`];
  if (!Number.isNaN(loc.timestampMs)) {
    parts.push(`puntoGpsCO=${colombiaTime(loc.timestampMs)}`);
    const ageSec = (Date.now() - loc.timestampMs) / 1000;
    if (ageSec >= 90) parts.push(ageSec < 3600 ? `~${Math.round(ageSec / 60)}m más antiguo` : `~${(ageSec / 3600).toFixed(1)}h más antiguo`);
  } else {
    parts.push(`hora=${loc.timeRaw} (inválida)`);
  }
  parts.push(`lat=${loc.lat.toFixed(6)} lon=${loc.lon.toFixed(6)}`, `fix=${loc.fix ? "sí" : "no"}`);
  parts.push(`vel=${loc.speedKmh.toFixed(1)}km/h`, `rumbo=${loc.courseDeg}°`, `alt=${loc.altitudeM}m`);
  if (loc.battery != null) parts.push(`bat=${loc.battery}%${loc.charging ? " cargando" : ""}`);
  if (loc.satellites != null) parts.push(`sats=${loc.satellites}`);
  if (loc.rssi != null) parts.push(`señal=${loc.rssi}`);
  if (loc.moving != null) parts.push(loc.moving ? "en movimiento" : "quieto");
  if (loc.alarms.length) parts.push(`alarmas=${loc.alarms.join(",")}`);
  if (loc.lbs?.cells?.length) {
    const c = loc.lbs.cells[0];
    parts.push(`LBS MCC=${loc.lbs.mcc} MNC=${loc.lbs.mnc} LAC=${c.lac} CID=${c.cid} (${loc.lbs.cells.length} antenas)`);
  }
  if (loc.wifi?.length) parts.push(`WiFi=${loc.wifi.length} redes`);
  if (loc.lbs4gHex) parts.push(`LBS4G=${loc.lbs4gHex}`);
  if (loc.unknownExtras.length) parts.push(`extras=${loc.unknownExtras.join(",")}`);
  if (loc.fix) parts.push(`mapa=https://maps.google.com/?q=${loc.lat.toFixed(6)},${loc.lon.toFixed(6)}`);
  return parts.join(" | ");
}

/**
 * Atiende una conexión TCP JT808: junta los paquetes, separa tramas, las interpreta,
 * responde lo que el equipo espera y escribe todo en el log.
 */
export function createJt808Session(socket, id, options = {}) {
  const log = options.log ?? console.log;
  const logError = options.logError ?? console.error;
  let buffer = Buffer.alloc(0);
  let platformSeq = 0;

  function send(f, msgId, body) {
    const out = buildFrame({
      msgId,
      phoneBuf: f.phoneBuf,
      seq: platformSeq++,
      body,
      is2019: f.is2019,
      protocolVersion: f.protocolVersion,
    });
    try {
      socket.write(out);
    } catch (e) {
      logError(`[JT808] ${id} | error enviando ${hex4(msgId)}:`, e.message);
      return;
    }
    log(`[JT808] ${id} | → ${hex4(msgId)} ${MSG_NAMES[msgId] ?? ""} | hex=${out.toString("hex")}`);
  }

  function generalResponse(f, result = 0) {
    const b = Buffer.alloc(5);
    b.writeUInt16BE(f.seq, 0);
    b.writeUInt16BE(f.msgId, 2);
    b[4] = result;
    send(f, 0x8001, b);
  }

  function timeResponse(f) {
    // Formato según el ejemplo del documento: año (2), mes, día, hora, min, seg y un byte 0x00.
    const d = new Date(Date.now() + DEVICE_TZ_HOURS * 3600_000);
    const b = Buffer.alloc(8);
    b.writeUInt16BE(d.getUTCFullYear(), 0);
    b[2] = d.getUTCMonth() + 1;
    b[3] = d.getUTCDate();
    b[4] = d.getUTCHours();
    b[5] = d.getUTCMinutes();
    b[6] = d.getUTCSeconds();
    b[7] = 0;
    send(f, 0x8109, b);
  }

  function handleFrame(raw) {
    const f = parseFrame(unescapeBytes(raw));
    if (f.error) {
      log(`[JT808] ${id} | ${f.error} | hex=${raw.toString("hex")}`);
      return;
    }
    const base = `[JT808] ${id} | tel=${f.phone} | msg=${hex4(f.msgId)} ${MSG_NAMES[f.msgId] ?? "desconocido"} | seq=${f.seq}`;
    if (!f.checksumOk) {
      log(`${base} | checksum inválido, se ignora`);
      return;
    }
    if (f.subpackage) {
      log(`${base} | subpaquete ${f.packetIndex}/${f.packetTotal} (no se ensambla) | cuerpo=${chunkHex(f.body)}`);
      generalResponse(f);
      return;
    }

    switch (f.msgId) {
      case 0x0100: {
        const r = parseRegistration(f.body);
        log(
          r.error
            ? `${base} | ${r.error} | cuerpo=${r.hex}`
            : `${base} | fabricante=${r.manufacturer} modelo=${r.model} idTerminal=${r.terminalId} placa=${r.plate} | cuerpo=${r.hex}`,
        );
        const seqBuf = Buffer.alloc(3);
        seqBuf.writeUInt16BE(f.seq, 0);
        seqBuf[2] = 0; // 0 = registro exitoso
        send(f, 0x8100, Buffer.concat([seqBuf, Buffer.from(AUTH_CODE, "ascii")]));
        return;
      }
      case 0x0102: {
        const code = asciiField(f.body);
        log(`${base} | código=${code}${code === AUTH_CODE ? "" : " (no es el nuestro; se acepta igual en pruebas)"}`);
        generalResponse(f);
        return;
      }
      case 0x0200: {
        log(`[GPS-JT808] ${id} | tel=${f.phone} | seq=${f.seq} | ${describeLocation(parseLocation(f.body))}`);
        generalResponse(f);
        return;
      }
      case 0x0704: {
        const batch = parseBatch(f.body);
        log(`${base} | ${batch.items.length}/${batch.count} ubicaciones | tipo=${batch.type === 1 ? "zona sin señal" : "normal"}`);
        batch.items.forEach((loc, i) => {
          log(`[GPS-JT808] ${id} | tel=${f.phone} | lote ${i + 1}/${batch.count} | ${describeLocation(loc)}`);
        });
        generalResponse(f);
        return;
      }
      case 0x0210: {
        const bat = f.body[0];
        const t = parseBcdTime(f.body.subarray(1, 7));
        const when = Number.isNaN(t.ms) ? t.raw : colombiaTime(t.ms);
        log(`${base} | bat=${bat}% | hora=${when}`);
        generalResponse(f);
        return;
      }
      case 0x1107: {
        const len = f.body[0] ?? 0;
        log(`${base} | ICCID=${asciiField(f.body.subarray(1, 1 + len))} | cuerpo=${f.body.toString("hex")}`);
        generalResponse(f);
        return;
      }
      case 0x0109:
        log(base);
        timeResponse(f);
        return;
      case 0x0002:
      case 0x0003:
        log(base);
        generalResponse(f);
        return;
      default:
        log(`${base} | cuerpo=${chunkHex(f.body)}`);
        if (!NO_REPLY.has(f.msgId)) generalResponse(f);
    }
  }

  return {
    onData(chunk) {
      log(`[JT808] ${id} | len=${chunk.length} | hex=${chunkHex(chunk)}`);
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : Buffer.from(chunk);
      const { frames, rest, discarded } = extractFrames(buffer);
      if (discarded) log(`[JT808] ${id} | ${discarded} bytes fuera de trama descartados`);
      buffer = Buffer.from(rest);
      if (buffer.length > MAX_BUFFER) {
        log(`[JT808] ${id} | búfer sin cierre 0x7E (${buffer.length} bytes), se descarta`);
        buffer = Buffer.alloc(0);
      }
      for (const raw of frames) {
        try {
          handleFrame(raw);
        } catch (e) {
          logError(`[JT808] ${id} | error procesando trama:`, e.message, raw.toString("hex"));
        }
      }
    },
  };
}
