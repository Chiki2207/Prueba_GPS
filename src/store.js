import fs from "node:fs";
import path from "node:path";

const DAY_MS = 86_400_000;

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
          if ((p.receivedAt ?? 0) < cutoff) {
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
    return this;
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
    this.#scheduleSave();
    return d;
  }

  countMessage(imei, type) {
    const d = this.#device(imei);
    d.counts[type] = (d.counts[type] ?? 0) + 1;
    d.lastSeenAt = Date.now();
    this.#scheduleSave();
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
    this.#scheduleSave();
  }

  /**
   * Guarda un punto. `ts` es la hora del punto según el equipo; `receivedAt` la de llegada.
   * source: "gps" (satélites), "wifi" o "lbs" (antenas).
   */
  addPosition(imei, pos) {
    const p = { imei, receivedAt: Date.now(), ...pos };
    if (!Number.isFinite(p.ts)) p.ts = p.receivedAt;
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
    this.#scheduleSave();
    return p;
  }

  listDevices() {
    return [...this.devices.values()]
      .map(({ lastWifiScan, ...d }) => ({
        ...d,
        iccid: d.iccid ? `…${String(d.iccid).slice(-4)}` : undefined,
        // Las MAC de las redes no salen del servidor; solo cuántas vio y cuándo.
        lastWifiScan: lastWifiScan ? { ts: lastWifiScan.ts, wifiCount: lastWifiScan.wifi?.length ?? 0 } : undefined,
        positionsStored: this.positions.get(d.imei)?.length ?? 0,
      }))
      .sort((a, b) => (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0));
  }

  getTrack(imei, sinceMs = 0, { limit = 5000 } = {}) {
    const list = (this.positions.get(imei) ?? []).filter((p) => p.ts >= sinceMs);
    list.sort((a, b) => a.ts - b.ts);
    return list.length > limit ? list.slice(list.length - limit) : list;
  }
}
