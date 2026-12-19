import crypto from "node:crypto";
import { cleanTrack } from "./precision.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";

const PANEL_HTML = path.join(path.dirname(fileURLToPath(import.meta.url)), "public", "panel.html");

function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/**
 * Protección con usuario y contraseña (HTTP Basic). Se configuran en .env:
 *   GPS_PANEL_USER=...
 *   GPS_PANEL_PASS=...
 * Sin esas variables el panel queda apagado (503). Tras 10 intentos fallidos desde una IP,
 * se bloquea 15 minutos.
 */
export function createPanelAuth({ getCredentials = () => ({ user: process.env.GPS_PANEL_USER, pass: process.env.GPS_PANEL_PASS }) } = {}) {
  const failures = new Map(); // ip -> { count, until }
  return (req, res, next) => {
    const { user, pass } = getCredentials();
    if (!user || !pass) {
      return res.status(503).type("text/plain; charset=utf-8").send("Panel GPS desactivado: falta configurar GPS_PANEL_USER y GPS_PANEL_PASS en .env");
    }
    const ip = req.ip ?? req.socket.remoteAddress ?? "?";
    const f = failures.get(ip);
    if (f?.until && f.until > Date.now()) {
      return res.status(429).type("text/plain; charset=utf-8").send("Demasiados intentos. Espera unos minutos.");
    }
    const [scheme, encoded] = (req.headers.authorization ?? "").split(" ");
    if (scheme === "Basic" && encoded) {
      const decoded = Buffer.from(encoded, "base64").toString("utf8");
      const sep = decoded.indexOf(":");
      const u = decoded.slice(0, sep);
      const p = decoded.slice(sep + 1);
      if (sep > 0 && safeEqual(u, user) && safeEqual(p, pass)) {
        failures.delete(ip);
        return next();
      }
      const count = (f?.count ?? 0) + 1;
      failures.set(ip, { count, until: count >= 10 ? Date.now() + 15 * 60_000 : 0 });
    }
    res.set("WWW-Authenticate", 'Basic realm="Panel GPS", charset="UTF-8"');
    return res.status(401).type("text/plain; charset=utf-8").send("Usuario y contraseña requeridos");
  };
}

const SCAN_MAX_AGE_MS = 15 * 60_000;

/** Rutas del panel: /panel (página) y /api/gps/* (datos). */
export function createPanelRouter({ store, places = null, geolocatorName = "?", auth = createPanelAuth(), refreshDevice = null, geolocator = null, sendCommand = null, findAutoOffMs = 60_000 }) {
  const router = express.Router();
  router.use(["/panel", "/api/gps"], auth);

  // Clave de Google Maps para el mapa del panel (solo usuarios con contraseña). Va en .env: GOOGLE_MAPS_JS_KEY.
  router.get("/api/gps/config", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ ok: true, googleMapsKey: process.env.GOOGLE_MAPS_JS_KEY || null });
  });

  router.get("/api/gps/places", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ ok: true, places: places?.listPlaces() ?? [] });
  });

  // Marca un lugar con las redes WiFi que el GPS reportó hace poco y el punto elegido en el mapa.
  router.post("/api/gps/devices/:imei/places", express.json({ limit: "10kb" }), (req, res) => {
    if (!places) return res.status(503).json({ ok: false, error: "Lugares desactivados" });
    const { name, lat, lon } = req.body ?? {};
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
      return res.status(400).json({ ok: false, error: "Coordenadas inválidas" });
    }
    const scan = store.devices.get(req.params.imei)?.lastWifiScan;
    if (!scan?.wifi?.length || Date.now() - scan.ts > SCAN_MAX_AGE_MS) {
      return res.status(409).json({
        ok: false,
        error: "El GPS no ha reportado redes WiFi en los últimos 15 minutos. Espera el siguiente reporte con el GPS en el lugar.",
      });
    }
    const place = places.addPlace({ name: name || "Casa", lat, lon, macs: scan.wifi.map((a) => a.mac) });
    res.json({ ok: true, place: { ...place, macs: undefined, wifiCount: place.macs.length } });
  });

  router.delete("/api/gps/places/:id", (req, res) => {
    if (!places?.removePlace(req.params.id)) return res.status(404).json({ ok: false, error: "Lugar no encontrado" });
    res.json({ ok: true });
  });

  router.get("/panel", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.sendFile(PANEL_HTML);
  });

  router.get("/api/gps/devices", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ ok: true, now: Date.now(), geolocation: geolocatorName, geolocationUsage: geolocator?.stats?.() ?? null, devices: store.listDevices() });
  });

  router.get("/api/gps/devices/:imei/track", (req, res) => {
    const hours = Math.min(Math.max(Number(req.query.hours) || 24, 0.25), 24 * 30);
    const since = Date.now() - hours * 3600_000;
    const includeApprox = req.query.approx !== "0";
    let track = store.getTrack(req.params.imei, since);
    // Sin saltos falsos ni puntos con muy pocos satélites (raw=1 para verlos todos).
    if (req.query.raw !== "1") track = cleanTrack(track);
    if (!includeApprox) track = track.filter((p) => p.source === "gps");
    res.set("Cache-Control", "no-store");
    res.json({ ok: true, imei: req.params.imei, hours, count: track.length, positions: track });
  });

  // Avisos en vivo: el panel se actualiza apenas el GPS manda algo (Server-Sent Events).
  router.get("/api/gps/stream", (req, res) => {
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    res.flushHeaders?.();
    res.write("retry: 3000\n\n");
    const pending = new Set();
    let timer = null;
    const onChange = (imei) => {
      pending.add(imei);
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        res.write(`event: update\ndata: ${JSON.stringify({ imeis: [...pending] })}\n\n`);
        pending.clear();
      }, 300);
    };
    store.events?.on("change", onChange);
    const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
    req.on("close", () => {
      clearInterval(ping);
      clearTimeout(timer);
      store.events?.off("change", onChange);
    });
  });

  // "Pedir batería ahora": el GPS se reconecta y al entrar manda su estado. Máximo una vez por minuto.
  const lastRefresh = new Map();
  router.post("/api/gps/devices/:imei/refresh", (req, res) => {
    const d = store.devices.get(req.params.imei);
    if (!d) return res.status(404).json({ ok: false, error: "GPS no encontrado" });
    if (!refreshDevice) return res.status(503).json({ ok: false, error: "No disponible" });
    if (!d.connected) return res.status(409).json({ ok: false, error: "El GPS no está conectado" });
    const waitMs = (lastRefresh.get(req.params.imei) ?? 0) + 60_000 - Date.now();
    if (waitMs > 0) return res.status(429).json({ ok: false, error: "Espera un momento", retryInSec: Math.ceil(waitMs / 1000) });
    lastRefresh.set(req.params.imei, Date.now());
    const closed = refreshDevice(req.params.imei);
    console.log(`[PANEL] batería pedida para ${req.params.imei.slice(-6)} (reconexión, ${closed} conexión/es)`);
    res.json({ ok: true, closed, requestedAt: Date.now() });
  });

  // Comandos al GPS por internet (sin SMS). Solo los de esta lista; valores revisados en topin.js.
  const COMMANDS = new Set(["locate", "findOn", "findOff", "locationInterval", "statusInterval", "restart", "motionOn", "motionOff", "overspeed"]);
  const lastCommand = new Map();
  // "Detener" y "apagar" nunca esperan: si no, el GPS se queda sonando.
  const ALWAYS_ALLOWED = new Set(["findOff", "motionOff"]);
  // Si nadie lo detiene, el servidor apaga el sonido solo (aunque se cierre el panel).
  const findTimers = new Map();
  function scheduleFindOff(imei) {
    clearTimeout(findTimers.get(imei));
    const timer = setTimeout(() => {
      findTimers.delete(imei);
      try {
        if (store.devices.get(imei)?.connected && sendCommand(imei, "findOff").sent) {
          store.noteCommand?.(imei, { name: "findOff", value: null, label: "Dejar de buscar (automático)" });
        }
      } catch {}
    }, findAutoOffMs);
    timer.unref?.();
    findTimers.set(imei, timer);
  }
  router.post("/api/gps/devices/:imei/command", express.json({ limit: "2kb" }), (req, res) => {
    const d = store.devices.get(req.params.imei);
    if (!d) return res.status(404).json({ ok: false, error: "GPS no encontrado" });
    if (!sendCommand) return res.status(503).json({ ok: false, error: "No disponible" });
    const { name, value } = req.body ?? {};
    if (!COMMANDS.has(name)) return res.status(400).json({ ok: false, error: "Comando no permitido" });
    if (value != null && !Number.isInteger(value)) return res.status(400).json({ ok: false, error: "Valor inválido" });
    if (!d.connected) return res.status(409).json({ ok: false, error: "El GPS no está conectado" });
    const waitMs = ALWAYS_ALLOWED.has(name) ? 0 : (lastCommand.get(req.params.imei) ?? 0) + 3000 - Date.now();
    if (waitMs > 0) return res.status(429).json({ ok: false, error: "Espera un momento", retryInSec: Math.ceil(waitMs / 1000) });
    let result;
    try {
      result = sendCommand(req.params.imei, name, value);
    } catch (e) {
      return res.status(400).json({ ok: false, error: e.message });
    }
    lastCommand.set(req.params.imei, Date.now());
    if (!result.sent) return res.status(409).json({ ok: false, error: "El GPS no está conectado" });
    store.noteCommand?.(req.params.imei, { name, value: value ?? null, label: result.label });
    if (name === "findOn") scheduleFindOff(req.params.imei);
    if (name === "findOff") {
      clearTimeout(findTimers.get(req.params.imei));
      findTimers.delete(req.params.imei);
    }
    res.json({ ok: true, ...result, sentAt: Date.now() });
  });

  // Lecturas de batería para la gráfica del panel.
  router.get("/api/gps/devices/:imei/battery", (req, res) => {
    const d = store.devices.get(req.params.imei);
    if (!d) return res.status(404).json({ ok: false, error: "GPS no encontrado" });
    const hours = Math.min(Math.max(Number(req.query.hours) || 24, 1), 24 * 7);
    const since = Date.now() - hours * 3600_000;
    const samples = (d.batteryHistory ?? []).filter((s) => s.ts >= since);
    res.set("Cache-Control", "no-store");
    res.json({ ok: true, hours, samples });
  });

  // Nombre de la mascota que lleva el GPS (vacío = sin nombre).
  router.patch("/api/gps/devices/:imei", express.json({ limit: "2kb" }), (req, res) => {
    if (!store.devices.has(req.params.imei)) return res.status(404).json({ ok: false, error: "GPS no encontrado" });
    const raw = req.body?.name;
    if (raw != null && typeof raw !== "string") return res.status(400).json({ ok: false, error: "Nombre inválido" });
    const name = String(raw ?? "").replace(/\s+/g, " ").trim().slice(0, 30);
    store.setPetName(req.params.imei, name);
    res.json({ ok: true, petName: name || null });
  });

  return router;
}
