import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { batteryAlerts, estimateBattery, learnDrain, pushSample } from "./battery.js";
import { bestPosition } from "./precision.js";

const DAY_MS = 86_400_000;
const MAX_ALERTS = 50;
// Un punto con fecha más de 10 min en el futuro trae el reloj del GPS dañado (se vio uno de 2036
// entre los puntos guardados que mandó al reconectarse): se descarta para que no quede "último".
const FUTURE_MS = 10 * 60_000;
const futureDated = (p) => Boolean(p) && p.ts > (p.receivedAt ?? Date.now()) + FUTURE_MS;

/**
 * Estado de cada GPS y su recorrido, guardado en archivos del propio proyecto de prueba:
 *   data/devices.json    -> último estado de cada equipo (batería, firmware, conexión, última ubicación)
 *   data/positions.jsonl -> un punto por línea (GPS, WiFi o antenas)
 * Al arrancar se cargan los puntos de los últimos `keepDays` días y se descartan los más viejos.
 */
export class GpsStore {
  constructor({ dir = "data", keepDays = 30, maxPointsPerDevice = 50_000, persist = true } = {}) {
    this.dir = dir;
    this.keepDays = keepDays;
    this.maxPointsPerDevice = maxPointsPerDevice;
    this.persist = persist;
    this.devices = new Map();
    this.positions = new Map();
    this.connections = new Map(); // imei -> Set de conexiones TCP abiertas
    this.saveTimer = null;
    // Avisa cada cambio (el panel lo usa para actualizarse al instante).
    this.events = new EventEmitter();
    this.events.setMaxListeners(100);
  }

  #changed(imei) {
    this.#scheduleSave();
    this.events.emit("change", imei);
  }

  get devicesFile() {
    return path.join(this.dir, "devices.json");
  }

  get positionsFile() {
    return path.join(this.dir, "positions.jsonl");
  }

  load() {
    if (!this.persist) return this;
    fs.mkdirSync(this.dir, { recursive: true });
    if (fs.existsSync(this.devicesFile)) {
      try {
        for (const d of JSON.parse(fs.readFileSync(this.devicesFile, "utf8"))) {
          this.devices.set(d.imei, { ...d, connected: false });
        }
      } catch (e) {
        console.error("[GPS-STORE] no se pudo leer devices.json:", e.message);
      }
    }
    if (fs.existsSync(this.positionsFile)) {
      const cutoff = Date.now() - this.keepDays * DAY_MS;
      const kept = [];
      let dropped = 0;
      for (const line of fs.readFileSync(this.positionsFile, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const p = JSON.parse(line);
          if ((p.receivedAt ?? 0) < cutoff || futureDated(p)) {
            dropped++;
            continue;
          }
          kept.push(line);
          this.#pushMemory(p);
        } catch {
          dropped++;
        }
      }
      if (dropped) fs.writeFileSync(this.positionsFile, kept.length ? `${kept.join("\n")}\n` : "");
    }
    for (const d of this.devices.values()) this.#repairLast(d);
    return this;
  }

  /** Si la última ubicación guardada tiene fecha imposible, la recalcula con los puntos buenos. */
  #repairLast(d) {
    if (!futureDated(d.lastPosition) && !futureDated(d.lastGpsPosition)) return;
    let last = null;
    let lastGps = null;
    for (const p of this.positions.get(d.imei) ?? []) {
      if (futureDated(p)) continue;
      if (!last || p.ts >= last.ts) last = p;
      if (p.source === "gps" && p.valid !== false && (!lastGps || p.ts >= lastGps.ts)) lastGps = p;
    }
    if (last) d.lastPosition = last;
    else delete d.lastPosition;
    if (lastGps) d.lastGpsPosition = lastGps;
    else delete d.lastGpsPosition;
    console.log(`[GPS-STORE] imei=${d.imei} | última ubicación con fecha imposible corregida`);
  }

  #pushMemory(p) {
    let list = this.positions.get(p.imei);
    if (!list) {
      list = [];
      this.positions.set(p.imei, list);
    }
    list.push(p);
    if (list.length > this.maxPointsPerDevice) list.splice(0, list.length - this.maxPointsPerDevice);
  }

  #device(imei) {
    let d = this.devices.get(imei);
    if (!d) {
      d = { imei, firstSeenAt: Date.now(), connected: false, counts: {} };
      this.devices.set(imei, d);
    }
    return d;
  }

  #scheduleSave() {
    if (!this.persist || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, 2000);
    this.saveTimer.unref?.();
  }

  flush() {
    if (!this.persist) return;
    fs.mkdirSync(this.dir, { recursive: true });
    const list = [...this.devices.values()].map(({ connected, ...rest }) => rest);
    fs.writeFileSync(this.devicesFile, JSON.stringify(list, null, 2));
  }

  /** Actualiza datos del equipo (batería, firmware, etc.) y marca la hora del último mensaje. */
  updateDevice(imei, patch = {}) {
    const d = this.#device(imei);
    Object.assign(d, patch, { lastSeenAt: Date.now() });
    this.#changed(imei);
    return d;
  }

  /** Nombre de la mascota (no cuenta como mensaje del GPS). */
  setPetName(imei, name) {
    const d = this.devices.get(imei);
    if (!d) return null;
    if (name) d.petName = name;
    else delete d.petName;
    this.#changed(imei);
    return d;
  }

  countMessage(imei, type) {
    const d = this.#device(imei);
    d.counts[type] = (d.counts[type] ?? 0) + 1;
    d.lastSeenAt = Date.now();
    this.#changed(imei);
  }

  setConnected(imei, connectionId, connected, remote) {
    let set = this.connections.get(imei);
    if (!set) {
      set = new Set();
      this.connections.set(imei, set);
    }
    if (connected) set.add(connectionId);
    else set.delete(connectionId);
    const d = this.#device(imei);
    d.connected = set.size > 0;
    if (connected) {
      d.lastConnectedAt = Date.now();
      if (remote) d.remote = remote;
    } else {
      d.lastDisconnectedAt = Date.now();
    }
    this.#changed(imei);
  }

  /**
   * Guarda un punto. `ts` es la hora del punto según el equipo; `receivedAt` la de llegada.
   * source: "gps" (satélites), "wifi" o "lbs" (antenas).
   */
  addPosition(imei, pos) {
    const p = { imei, receivedAt: Date.now(), ...pos };
    if (!Number.isFinite(p.ts)) p.ts = p.receivedAt;
    if (futureDated(p)) {
      console.log(`[GPS-STORE] imei=${imei} | punto descartado: fecha imposible (${new Date(p.ts).toISOString()})`);
      return null;
    }
    this.#pushMemory(p);
    if (this.persist) {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.appendFileSync(this.positionsFile, `${JSON.stringify(p)}\n`);
    }
    const d = this.#device(imei);
    if (!d.lastPosition || p.ts >= d.lastPosition.ts) d.lastPosition = p;
    if (p.source === "gps" && p.valid !== false && (!d.lastGpsPosition || p.ts >= d.lastGpsPosition.ts)) {
      d.lastGpsPosition = p;
    }
    this.#changed(imei);
    return p;
  }

  /** Guarda una alerta del equipo (batería baja, cargador, apagado...) y la escribe en el log. */
  addAlert(imei, alert) {
    const d = this.#device(imei);
    const a = { id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, ts: Date.now(), ...alert };
    d.alerts = [...(d.alerts ?? []), a].slice(-MAX_ALERTS);
    console.log(`[ALERTA] imei=${imei} | ${a.level} | ${a.text}`);
    this.#changed(imei);
    return a;
  }

  /** Igual que addAlert, pero no repite el mismo tipo dentro de `windowMs`. */
  addAlertOnce(imei, alert, windowMs) {
    const d = this.#device(imei);
    const last = [...(d.alerts ?? [])].reverse().find((a) => a.type === alert.type);
    if (last && Date.now() - last.ts < windowMs) return null;
    return this.addAlert(imei, alert);
  }

  /**
   * Lectura de batería del mensaje de estado: la guarda en el historial (para calcular cuánto
   * dura) y genera las alertas que toquen. Devuelve las alertas nuevas.
   */
  recordBattery(imei, { battery, charging, ts = Date.now() }) {
    if (!Number.isFinite(battery)) return [];
    const d = this.#device(imei);
    const history = Array.isArray(d.batteryHistory) ? d.batteryHistory : [];
    const prev = history[history.length - 1];
    // El firmware 30 manda también un estado corto (5 bytes) que no dice si carga: se toma el último conocido.
    const knownCharging = charging ?? d.charging;
    const sample = { ts, battery, ...(knownCharging != null ? { charging: knownCharging } : {}) };
    const { alerts, memo } = batteryAlerts(prev, sample, d.batteryMemo);
    d.batteryHistory = pushSample(history, sample);
    d.batteryMemo = memo;
    if (!sample.charging) d.batteryProfile = learnDrain(d.batteryProfile, d.batteryHistory, d.intervalSec);
    this.#changed(imei);
    return alerts.map((a) => this.addAlert(imei, a));
  }

  /**
   * El GPS avisó que conectaron o desconectaron el cargador (mensajes 0x82/0x83). Se guarda como
   * una lectura más (con el último porcentaje conocido) para que salga la alerta al instante.
   */
  setCharging(imei, charging) {
    const d = this.#device(imei);
    if (d.charging === charging) return [];
    d.charging = charging;
    d.chargingAt = Date.now();
    if (Number.isFinite(d.battery)) return this.recordBattery(imei, { battery: d.battery, charging });
    this.#changed(imei);
    return [];
  }

  /** Comando mandado desde el panel (no cuenta como mensaje del GPS). Guarda los últimos 20. */
  noteCommand(imei, command) {
    const d = this.#device(imei);
    const c = { ts: Date.now(), ...command };
    d.commands = [...(d.commands ?? []), c].slice(-20);
    if (command.name === "locationInterval") d.requestedLocationIntervalSec = command.value;
    if (command.name === "statusInterval") d.requestedStatusIntervalMin = command.value;
    if (command.name === "motionOn") {
      d.motionAlarm = true;
      d.motionLevel = command.value ?? 1;
    }
    if (command.name === "motionOff") d.motionAlarm = false;
    if (command.name === "overspeed") d.overspeedKmh = command.value;
    this.#changed(imei);
    return c;
  }

  /** El GPS marcó "batería baja" en un reporte de ubicación (llega cada minuto, antes que el estado). */
  deviceLowBattery(imei) {
    const d = this.#device(imei);
    if (d.charging || d.batteryMemo?.lowAlerted != null) return null;
    d.batteryMemo = { ...d.batteryMemo, lowAlerted: 20 };
    return this.addAlert(imei, {
      type: "battery_low",
      level: "warning",
      text: `El GPS avisa batería baja${d.battery != null ? ` (${d.battery} %)` : ""}`,
    });
  }

  listDevices() {
    return [...this.devices.values()]
      .map(({ lastWifiScan, batteryHistory, batteryMemo, batteryProfile, alerts, ...d }) => ({
        ...d,
        iccid: d.iccid ? `…${String(d.iccid).slice(-4)}` : undefined,
        // Las MAC de las redes no salen del servidor; solo cuántas vio y cuándo.
        lastWifiScan: lastWifiScan ? { ts: lastWifiScan.ts, wifiCount: lastWifiScan.wifi?.length ?? 0 } : undefined,
        positionsStored: this.positions.get(d.imei)?.length ?? 0,
        bestPosition: bestPosition(d, (this.positions.get(d.imei) ?? []).slice(-40)),
        batteryEstimate: estimateBattery(batteryHistory, { intervalSec: d.intervalSec, profile: batteryProfile }),
        batteryProfile,
        alerts: (alerts ?? []).slice(-20),
      }))
      .sort((a, b) => (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0));
  }

  getTrack(imei, sinceMs = 0, { limit = 5000 } = {}) {
    const list = (this.positions.get(imei) ?? []).filter((p) => p.ts >= sinceMs);
    list.sort((a, b) => a.ts - b.ts);
    return list.length > limit ? list.slice(list.length - limit) : list;
  }
}
