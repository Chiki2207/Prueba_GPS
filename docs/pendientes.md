# Pendientes del GPS de prueba

## Más respaldos gratis para ubicar bajo techo

Orden previsto: lo aprendido (lugares, redes WiFi y antenas) → Google (tope 9.999 al mes) →
Unwired Labs → OpenCelliD → BeaconDB → último GPS.

- [ ] **Unwired Labs (LocationAPI)**: WiFi + antenas, plan gratis de unas 100 consultas al día.
  - Crear la cuenta gratis (plan *Free / Developer*) en https://unwiredlabs.com y copiar el **token**.
  - Falta en el código: proveedor `unwiredlabs` en `src/geolocate.js`, variable `UNWIREDLABS_TOKEN`
    en el `.env` del servidor y su propio tope diario (99) para que no cobren.
- [ ] **OpenCelliD**: base de antenas de Colombia (MCC 732) descargada en el servidor. Gratis e
  ilimitado (no se le pregunta a nadie), solo antenas (precisión de cientos de metros).
  - Crear la cuenta gratis en https://opencellid.org y copiar el **API key**.
  - Falta en el código: descargar `732.csv.gz` a `data/`, buscar por MCC/MNC/LAC/CID en el
    servidor, variable `OPENCELLID_TOKEN` y actualizar la base una vez al mes.

Los tokens van solo en el `.env` del servidor, nunca en este repositorio (es público).

## Otros

- [ ] Al terminar las pruebas: mandar por SMS `time#10` (reporta cada 10 min y dura más la batería).
- [ ] Preguntarle al fabricante: comando SMS para cambiar cada cuánto manda el estado (batería,
  mensaje 0x13) y si hay modo de GPS siempre encendido / alta precisión / AGPS.
- [ ] Revisar arriba a la derecha del panel si el mapa dice "Google" o "Google no habilitado".
  Si no está habilitado: crear una clave web con *Maps JavaScript API* (no cambiar la de la app).
- [ ] Logs viejos del rastreador Xexun en el servidor: decidir si se archivan o se borran.
