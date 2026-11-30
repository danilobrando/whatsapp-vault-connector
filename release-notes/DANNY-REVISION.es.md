# Revisión de Danny — S3-0963

**Borrador para revisar; no publicar.**

## Diferencias preparadas

- Una línea 3.1.0 para Mac/Windows, pin Baileys 6.7.24 y compatibilidad de exportaciones 6.7.x/6.17.x.
- MCP opcional con elección guardada; el actualizador instalado usa fuente registrada o `--source`, reinstala desde lockfile cuando cambia y conserva cada archivo de autenticación.
- Windows continúa de solo lectura; Mac conserva los comandos de envío existentes, que requieren la elección explícita de MCP para las herramientas Claude.

## Evidencia disponible

- Base local de las referencias: `git rev-list --left-right --count origin/main...origin/windows-v3` → `0 8`; `origin/main` `67a2fabd4e414ddec7656f95890860de81f42c3e`; `origin/windows-v3` `1b79d981f0069488eda9bd495ab4052256fbe839`. Push de `origin` configurado como `NO_PUSH`. El `git fetch` y la consulta remota final no pudieron resolver `github.com`.
- Pruebas locales exitosas: `version-310.test.mjs`, `sync-baileys.test.mjs`, `update-in-place.test.mjs` y `mcp-optional.test.mjs` (cada una ejecutada por separado, exit 0).
- ZIP Mac armado: `whatsapp-vault-connector-v3.1.0-mac.zip`, SHA-256 `d92d3409dc97e1bec040b2546a31a9adefb6db6e8ea5a8cf106ae8d847c82b5c`; el inventario contiene 22 archivos y no contiene `node_modules`.
- ZIP Windows pendiente: no se pudo instalar Baileys porque el registro no resolvió; el constructor rechazó continuar sin la dependencia. No se atribuye hash al artefacto que no existe.
- `npm audit --omit=dev --package-lock-only --json` salió con código 1 y `ENOTFOUND registry.npmjs.org`; [el expediente](audit-3.1.0.json) guarda salida cruda y `sin determinar`. El upstream de GHSA-qvv5-jq5g-4cgg fija el rango afectado antes de 6.7.22 y señala 6.7.22 como corregida; revisar ese dato junto con una auditoría de registro accesible.

## Riesgos y siguiente paso

- **Riesgo abierto:** una sesión creada por Baileys 6.17.x puede pedir un QR al bajar a 6.7.24. La prueba usa claves sintéticas y un doble inyectado con `--import`; no demuestra compatibilidad de credenciales reales.
- Siguiente paso fuera de esta ficha: ensayo manual en una cuenta de prueba y evaluar si `scripts/migrate-jids.py` aplica. No se ha usado sobre una instalación real.
- Falta instalar las dependencias, producir el ZIP Windows y ejecutar las verificaciones conjuntas de ambos paquetes antes de considerar lista esta rama.

## Dos acciones que siguen separadas

- **Push a `main`:** habilitaría actualización para todas las instalaciones desde clon.
- **Publicar el release de GitHub:** haría visible la descarga del release.

No se hizo ninguna de las dos. Ambas esperan tu revisión y un segundo sí. No se creó tag local ni remoto. El ZIP Mac y su `.sha256` quedaron fuera del clon, en `../out/`.
