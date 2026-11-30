# Revisión de Danny — S3-0963

**Estado: borrador, sin publicar.**

## Cambios y auditoría

- Se actualizó el SDK MCP opcional de `1.29.0` a `1.32.2`; el lockfile actualiza transitivas como `proxy-addr` 2.0.8, `follow-redirects` 1.16.3, `zod` 4.6.7, `body-parser` 2.4.0, `qs` 6.17.1 y `hono` 4.13.23.
- Después de ese cambio y de `npm audit fix`, `npm audit --omit=dev --package-lock-only --json` salió 0 y el JSON reporta **0 avisos** en el árbol. El informe válido no lista `@whiskeysockets/baileys` ni `GHSA-qvv5-jq5g-4cgg`: decisión **no afecta** para Baileys. El expediente conserva stdout/stderr, código de salida, validez del JSON y el total de avisos.
- Baileys permanece clavado en `6.7.24`. El GHSA afecta versiones `<6.7.22` y señala `6.7.22` como corregida; `6.7.24` queda fuera del rango.

## Paquetes

- Mac: `whatsapp-vault-connector-v3.1.0-mac.zip`, SHA-256 `c34e07da48f2fb1a23ff04db76e95ec2fc299815a041308163547bfaa2d9f997`.
- Windows: `whatsapp-vault-connector-v3.1.0-win-x64.zip`, SHA-256 `14d2c33e814c133b664ce99bbfdec79bd0c7d7ba0beec38de368329606a19606`. Contiene 114 paquetes; `check-readonly` pasó con 2301 entradas y sin superficie de envío.
- ZIPs y sidecars están en `../out-310/`; cada SHA coincide con su artefacto. Los cambios de ronda 2 no alteran el inventario del ZIP Mac.

## Pruebas

Cada archivo se ejecutó por separado con `OUT=../out-310 node --test <archivo>`:

| Archivo | Exit |
|---|---:|
| `scripts/test/audit-310.test.mjs` | 0 |
| `scripts/test/build-win.test.mjs` | 0 |
| `scripts/test/check-readonly.test.mjs` | 0 |
| `scripts/test/mcp-optional.test.mjs` | 0 |
| `scripts/test/package-310.test.mjs` | 0 |
| `scripts/test/release-notes-310.test.mjs` | 0 |
| `scripts/test/sync-baileys.test.mjs` | 0 |
| `scripts/test/update-in-place.test.mjs` | 0 |
| `scripts/test/version-310.test.mjs` | 0 |
| `scripts/test/zip.test.mjs` | 0 |
| `scripts/win/test/allowlist.test.mjs` | 0 |
| `scripts/win/test/cli.test.mjs` | 0 |
| `scripts/win/test/exitcodes.test.mjs` | 0 |
| `scripts/win/test/export.test.mjs` | 0 |
| `scripts/win/test/fsutil.test.mjs` | 0 |
| `scripts/win/test/privacy.test.mjs` | 0 |

La prueba nueva de auditoría cubre un informe JSON válido con un aviso en otro paquete y exit 1 (Baileys queda como «no afecta» y el total se conserva), un JSON ilegible («sin determinar») y reportes que sí listan Baileys o el GHSA. `package-310.test.mjs` repitió ambos armados y comparó bytes y sidecars.

## Riesgo abierto y actualización

- **Riesgo abierto:** una sesión creada con Baileys 6.17.x podría requerir un QR al bajar a 6.7.24. La prueba usa credenciales sintéticas y un doble de Baileys inyectado con `--import`; no prueba compatibilidad con credenciales reales ni migra una instalación.
- Siguiente paso fuera de esta ficha: ensayo manual con una cuenta de prueba y evaluar si `scripts/migrate-jids.py` aplica. No ejecutar sobre una instalación real en esta revisión.
- El actualizador instalado usa el clon registrado o una fuente extraída indicada con `--source`; conserva `baileys_auth/` y respeta si MCP se eligió al instalar.

## Publicación

La rama y el commit quedan locales, con push de `origin` configurado como `NO_PUSH`. No hubo push, tag ni release. **Push a `main` = actualización disponible para todas las instalaciones desde clon.** Publicar el release de GitHub es otra acción; ambas esperan revisión y un segundo sí. No se creó el tag local `v3.1.0`.
