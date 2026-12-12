import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Ubicación bajo techo con datos propios (gratis, sin enviar nada afuera):
 *
 *  1. Lugares con nombre ("Casa", "Finca"...): se marcan desde el panel. Guardan las redes WiFi
 *     que el GPS veía en ese momento. Si el GPS vuelve a ver al menos 2 de ellas (o la única que
 *     tenía), está en ese lugar.
 *  2. Redes aprendidas: cuando el GPS da un punto con satélites estando quieto y, cerca en el
 *     tiempo, reporta redes WiFi, se guarda la posición de cada red (promedio). Con 2 o más redes
 *     conocidas se calcula la ubicación.
 *
 * Archivos: data/places.json y data/wifi-learned.json (fuera de git: son ubicaciones reales).
 */

const R = 6371000;
function distanceM(a, b) {
  const toRad = (x) => (x * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

const normMac = (m) => String(m).toLowerCase();

export class PlaceBook {
  constructor({ dir = "data", persist = true, maxSamples = 50 } = {}) {
    this.dir = dir;
    this.persist = persist;
    this.maxSamples = maxSamples;
    this.places = [];
    this.learned = new Map(); // mac -> { lat, lon, n, updatedAt }
    this.saveTimer = null;
  }

  get placesFile() {
    return path.join(this.dir, "places.json");
  }

  get learnedFile() {
    return path.join(this.dir, "wifi-learned.json");
  }

  load() {
    if (!this.persist) return this;
    try {
      if (fs.existsSync(this.placesFile)) this.places = JSON.parse(fs.readFileSync(this.placesFile, "utf8"));
      if (fs.existsSync(this.learnedFile)) {
        for (const [mac, v] of Object.entries(JSON.parse(fs.readFileSync(this.learnedFile, "utf8")))) this.learned.set(mac, v);
      }
    } catch (e) {
      console.error("[LUGARES] no se pudieron leer los archivos:", e.message);
    }
    return this;
  }

  flush() {
    if (!this.persist) return;
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.placesFile, JSON.stringify(this.places, null, 2));
    fs.writeFileSync(this.learnedFile, JSON.stringify(Object.fromEntries(this.learned)));
  }

  #scheduleSave() {
    if (!this.persist || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, 2000);
    this.saveTimer.unref?.();
  }

  addPlace({ name, lat, lon, macs }) {
    const place = {
      id: crypto.randomUUID(),
      name: String(name).trim().slice(0, 60) || "Lugar",
      lat,
      lon,
      macs: [...new Set(macs.map(normMac))],
      createdAt: Date.now(),
    };
    this.places.push(place);
    // Las redes del lugar también quedan "aprendidas" en ese punto.
    this.learn(place.macs, lat, lon, { weight: 5 });
    if (this.persist) this.flush();
    return place;
  }

  removePlace(id) {
    const before = this.places.length;
    this.places = this.places.filter((p) => p.id !== id);
    if (this.places.length !== before && this.persist) this.flush();
    return this.places.length !== before;
  }

  listPlaces() {
    return this.places.map(({ macs, ...p }) => ({ ...p, wifiCount: macs.length }));
  }

  /** Suma una observación: estas redes se vieron en (lat, lon). */
  learn(macs, lat, lon, { weight = 1 } = {}) {
    for (const raw of macs) {
      const mac = normMac(raw);
      const cur = this.learned.get(mac);
      if (!cur) {
        this.learned.set(mac, { lat, lon, n: weight, updatedAt: Date.now() });
        continue;
      }
      const n = Math.min(cur.n + weight, this.maxSamples);
      const w = weight / n;
      cur.lat += (lat - cur.lat) * w;
      cur.lon += (lon - cur.lon) * w;
      cur.n = n;
      cur.updatedAt = Date.now();
    }
    this.#scheduleSave();
  }

  /**
   * Ubica con datos propios. Devuelve null si no reconoce las redes.
   * wifi: [{ mac, signal }]
   */
  locate(wifi = []) {
    const seen = wifi.map((a) => ({ mac: normMac(a.mac), signal: a.signal }));
    const seenSet = new Set(seen.map((a) => a.mac));

    let best = null;
    for (const p of this.places) {
      const matches = p.macs.filter((m) => seenSet.has(m)).length;
      const needed = Math.min(2, p.macs.length);
      if (matches >= needed && matches > 0) {
        const score = matches / p.macs.length;
        if (!best || score > best.score) best = { place: p, score, matches };
      }
    }
    if (best) {
      return {
        lat: best.place.lat,
        lon: best.place.lon,
        accuracyM: 25,
        source: "place",
        placeName: best.place.name,
        provider: "lugares propios",
        matches: best.matches,
      };
    }

    const known = seen.filter((a) => this.learned.has(a.mac));
    if (known.length < 2) return null;
    let sw = 0;
    let lat = 0;
    let lon = 0;
    for (const a of known) {
      const l = this.learned.get(a.mac);
      // Señal más fuerte (número más pequeño en este equipo, p. ej. 46 = -46 dBm) pesa más.
      const strength = Number.isFinite(a.signal) ? Math.max(1, 100 - Math.abs(a.signal)) : 50;
      const w = strength * Math.min(l.n, 10);
      sw += w;
      lat += l.lat * w;
      lon += l.lon * w;
    }
    const center = { lat: lat / sw, lon: lon / sw };
    const spread = Math.max(...known.map((a) => distanceM(center, this.learned.get(a.mac))));
    return {
      lat: center.lat,
      lon: center.lon,
      accuracyM: Math.round(Math.max(30, spread)),
      source: "wifi",
      provider: "redes aprendidas",
      matches: known.length,
    };
  }
}

export { distanceM };
