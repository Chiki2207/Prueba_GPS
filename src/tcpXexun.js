import net from "node:net";
import { decodePacket, splitPackets, hasTrustworthyGps } from "./xexunDecoder.js";
import { createJt808Session } from "./jt808.js";
import { createTopinSession } from "./topin.js";

/**
 * Rastreadores Xexun (PO2, etc.): muchos hablan por TCP con tramas 0xFA 0xAF, no por HTTP.
 * Documentación: el servidor a veces debe responder 1 byte (p. ej. 0x00) al recibir;
 * se puede desactivar con XEXUN_TCP_ACK=0.
 */
function chunkHex(buf, max = 128) {
  const s = buf.toString("hex");
  return s.length > max * 2 ? `${s.slice(0, max * 2)}…` : s;
}

const TZ_CO = "America/Bogota";
const coLocaleOpts = { timeZone: TZ_CO, dateStyle: "short", timeStyle: "medium" };

function nowColombiaString() {
  return new Date().toLocaleString("es-CO", coLocaleOpts);
}

function deviceTimestampMs(dec) {
  if (typeof dec.timestamp === "number" && Number.isFinite(dec.timestamp)) {
    return dec.timestamp * 1000;
  }
  if (dec.timestampISO) {
    const t = Date.parse(dec.timestampISO);
    return Number.isNaN(t) ? NaN : t;
  }
  return NaN;
}

/**
 * Aviso si el instante del punto GPS es claramente anterior a la llegada (cola/reenvío en el rastreador).
 */
function colaAproximadaHint(deviceMs) {
  if (Number.isNaN(deviceMs)) return null;
  const sec = (Date.now() - deviceMs) / 1000;
  if (sec < 90) return null;
  if (sec < 3600) return `~${Math.round(sec / 60)}m más antiguo que llegóCO`;
  return `~${(sec / 3600).toFixed(1)}h más antiguo que llegóCO`;
}

function describePacket(dec) {
  const parts = [
    `imei=${dec.imei}`,
    `msg=${dec.msgIdHex}`,
    `seq=${dec.seq}`,
    `len=${dec.lengthPayload ?? dec.length}`,
  ];
  // llegóCO = ahora (Colombia) al escribir el log = cuándo le llegó al VPS (la que te cuadra con "ahora")
  // puntoGpsCO = hora del registro DENTRO de la trama; suele ser anterior si el equipo reenvía cola
  parts.push(`llegóCO=${nowColombiaString()}`);
  if (dec.parseError) parts.push(`parse=${dec.parseError}`);
  if (dec.gpsRejected) parts.push(`GPS=${dec.gpsRejected}`);
  if (dec.timestampISO) parts.push(`tsUTC=${dec.timestampISO}`);
  const devMs = deviceTimestampMs(dec);
  if (!Number.isNaN(devMs)) {
    const puntoGpsCo = new Date(devMs).toLocaleString("es-CO", coLocaleOpts);
    const cola = colaAproximadaHint(devMs);
    parts.push(
      cola
        ? `puntoGpsCO=${puntoGpsCo} | ${cola}`
        : `puntoGpsCO=${puntoGpsCo}`,
    );
  }
  if (dec.rssi != null) parts.push(`rssi=${dec.rssi}`);
  if (dec.battery != null) {
    const b = dec.battery > 100 ? `${dec.battery}(raw)` : `${dec.battery}%`;
    parts.push(`bat=${b}${dec.charging ? " cargando" : ""}`);
  }
  if (dec.satellites != null) parts.push(`sats=${dec.satellites}`);
  if (dec.speedKmh != null) parts.push(`vel=${dec.speedKmh.toFixed(1)}km/h`);
  if (dec.courseDeg != null) parts.push(`rumbo=${dec.courseDeg.toFixed(1)}°`);
  if (dec.altitudeM != null) parts.push(`alt=${dec.altitudeM.toFixed(0)}m`);
  if (dec.lat != null && dec.lon != null) {
    parts.push(`lat=${dec.lat.toFixed(6)} lon=${dec.lon.toFixed(6)}`);
    if (dec.valid === false) parts.push("fix=no");
  } else if (dec.fallbackCells?.length) {
    const c = dec.fallbackCells[0];
    parts.push(
      `ref=LBS de trama previa en mismo TCP MCC=${c.mcc} MNC=${c.mnc} LAC=${c.lac} CID=${c.cid} (no hay GPS fiable en esta trama)`,
    );
  } else if (dec.cells?.length) {
    const c = dec.cells[0];
    parts.push(
      `LBS MCC=${c.mcc} MNC=${c.mnc} LAC=${c.lac} CID=${c.cid} (sin lat/lon en trama; torre GSM)`,
    );
  } else if (dec.wifi?.length) {
    parts.push(`WiFi APs=${dec.wifi.length} (sin lat/lon en trama)`);
  } else if ((dec.lengthPayload ?? dec.length) === 12) {
    parts.push("heartbeat (sin posición)");
  } else {
    parts.push("sin coordenadas en trama (revisar máscara / tipo de dato)");
  }
  return parts.join(" | ");
}

export function startXexunTcpServer(port, options = {}) {
  const { sendAck = true, store = null, geolocator = null, places = null, statusIntervalMin = null } = options;
  if (!port || port < 1) return null;

  const server = net.createServer((socket) => {
    const id = `${socket.remoteAddress ?? "?"}:${socket.remotePort ?? "?"}`;
    let totalBytes = 0;
    // El protocolo se decide con el primer paquete:
    //   0x7E      = JT808
    //   0x78 0x78 = Topin (el rastreador rosado de mascotas)
    //   lo demás  = Xexun (FA AF), como siempre
    let session = null;
    let protocol = "xexun";
    let protocolChosen = false;
    console.log(`[TCP-Xexun] conexión ${id}`);

    socket.on("data", (chunk) => {
      totalBytes += chunk.length;
      if (!protocolChosen) {
        protocolChosen = true;
        if (chunk[0] === 0x7e) {
          protocol = "jt808";
          console.log(`[TCP] ${id} | protocolo JT808 detectado (trama 7E)`);
          session = createJt808Session(socket, id);
        } else if (chunk.length >= 2 && chunk[0] === 0x78 && chunk[1] === 0x78) {
          protocol = "topin";
          console.log(`[TCP] ${id} | protocolo Topin detectado (trama 78 78)`);
          session = createTopinSession(socket, id, { store, geolocator, places, statusIntervalMin });
        }
      }
      if (session) {
        // JT808 y Topin responden con sus propias tramas; no se manda el byte 0x00 de Xexun.
        session.onData(chunk);
        return;
      }

      const len = chunk.length;
      const head = len >= 2 && chunk[0] === 0xfa && chunk[1] === 0xaf;
      console.log(
        `[TCP-Xexun] ${id} | len=${len}${head ? " | cabecera FA AF" : ""} | hex=${chunkHex(chunk)}`,
      );

      try {
        const packets = splitPackets(chunk);
        let lastLbsCells = null;
        for (const p of packets) {
          const dec = decodePacket(p);
          if (!dec) continue;
          if (dec.cells?.length) lastLbsCells = dec.cells;
          // Solo si esta trama no trae LBS propia (p. ej. paquetes 94 con GPS basura):
          // no usar fallback cuando ya hay cells — evita el mensaje engañoso "trama previa"
          // en los dos primeros paquetes LBS de 55 bytes.
          if (
            !hasTrustworthyGps(dec) &&
            lastLbsCells?.length &&
            !dec.cells?.length
          ) {
            dec.fallbackCells = lastLbsCells;
          }
          console.log(`[GPS] ${id} | ${describePacket(dec)}`);
        }
      } catch (e) {
        console.error(`[TCP-Xexun] error decodificando ${id}:`, e.message);
      }

      if (sendAck) {
        try {
          socket.write(Buffer.from([0x00]));
        } catch {
          // ignorar
        }
      }
    });

    socket.on("error", (e) => {
      console.error(`[TCP-Xexun] error socket ${id}:`, e.message);
    });
    socket.on("close", () => {
      session?.onClose?.();
      if (totalBytes === 0) {
        console.log(
          `[TCP-Xexun] cierre ${id} | sin datos (0 bytes) — suele ser sondeo de red o cliente que no mandó carga; no es todavía una trama del GPS`,
        );
      } else {
        const tag = { jt808: "[JT808]", topin: "[TOPIN]" }[protocol] ?? "[TCP-Xexun]";
        console.log(`${tag} cierre ${id} | total recibido ${totalBytes} bytes`);
      }
    });
  });

  server.listen(port, "0.0.0.0", () => {
    console.log(`[TCP-Xexun] escuchando TCP 0.0.0.0:${port} (binario, no HTTP)`);
  });
  server.on("error", (e) => {
    console.error("[TCP-Xexun] error del servidor:", e.message);
  });

  return server;
}
