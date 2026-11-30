# Revisión de Danny — S3-0963

**Estado: borrador, sin publicar.**

## Cambios de la ronda 3

- `daemon.mjs` y `sync.mjs` cargan Baileys dinámicamente y conservan un resolvedor local si el actualizador 2.x/3.0.x no copia `lib/`. La skill usa el updater instalado y cae al updater del clon si falta.
- `update.sh` prepara los lockfiles y `npm ci` antes de detener los jobs. El cambio es transaccional: guarda los programas, conserva el lockfile anterior hasta que npm termina, renombra `node_modules` a `.prev`, repone programas/dependencias y vuelve a cargar daemon y watchdog tras errores. El script que se está ejecutando se reemplaza por temporal + `mv`.
- La guarda semver bloquea el descenso automático desde Baileys 6.17.x a 6.7.24. Afecta a todas las instalaciones 2.11.x y 2.12.x. `--allow-baileys-downgrade` hace un respaldo privado `0700` de `baileys_auth/` antes de seguir.
- El SDK MCP está en `scripts/mcp/`, separado del árbol principal. La instalación normal usa `npm ci --omit=dev` y conserva opcionales de plataforma como `sharp`; el SDK separado solo se instala si MCP está habilitado. El launcher migra instalaciones antiguas y el updater deja intactos los registros MCP del usuario.
- `install.sh` acepta `WA_MCP=true|false`. En stdin no interactivo, sin variable, el valor queda `false`, de modo que una `Y` para Continue mantiene su significado.
- `--source` de una vez conserva el checkout registrado, el updater avisa cuando una fuente no adelanta la versión instalada, y al lanzar el `update.sh` de un ZIP toma ese paquete antes que otro checkout registrado.
- Pruebas reforzadas: OUT es obligatorio para inventario; los ZIP y notas se barren por teléfonos y JIDs; la mutación de bytes se verifica contra el sidecar real; la consulta manual del GHSA quedó como constante `consulta manual 29-nov-2026`.

## Paquetes

- Mac: `whatsapp-vault-connector-v3.1.0-mac.zip`, 24 entradas, SHA-256 `11ade6c1f36e7c129448c48f66715a8052430e518d2fe3601be92f7ab4a75de5`.
- Windows: `whatsapp-vault-connector-v3.1.0-win-x64.zip`, 114 paquetes / 2301 entradas, SHA-256 `14d2c33e814c133b664ce99bbfdec79bd0c7d7ba0beec38de368329606a19606`.
- Los dos sidecars coinciden. El ZIP Mac se reconstruyó tras los cambios de ronda 3 y excluye `node_modules`, pruebas, credenciales, estado y datos personales. `check-readonly` pasa con el ZIP Windows actual.

## Pruebas — Node 22.22.2

Con `OUT=../out-310`, `node --test scripts/test/*.test.mjs` terminó con exit 0 (45 pruebas) y `node --test scripts/win/test/*.test.mjs` terminó con exit 0 (25 pruebas). Los archivos que cubren estas suites son:

| Archivo | Exit |
|---|---:|
| `scripts/test/audit-310.test.mjs` | 0 |
| `scripts/test/build-win.test.mjs` | 0 |
| `scripts/test/check-readonly.test.mjs` | 0 |
| `scripts/test/legacy-update.test.mjs` | 0 |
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

La prueba de actualización corre `git show v3.0.1:update.sh` y `git show origin/main:update.sh` con HOME temporal y dobles de launchctl/npm/git/sleep/cp. Ambos scripts actualizan contra el árbol 3.1.0; el daemon importó con `lib/` ausente. Otra prueba ejecuta el daemon real con Baileys falso, `VAULT_ROOT` y `WA_INBOX_PATH` temporales, y confirma que la sesión sintética registrada no solicita QR. Esto no verifica credenciales reales 6.17.x → 6.7.24.

Los tests de instalador usan nodos/npm/launchctl falsos y HOME aislado; el updater nunca llamó launchctl real. Los mutantes de npm exit 1, cp fallido, downgrade sin indicador, metadatos de versión, source sin avance, bytes/sidecar y registro MCP dejaron el control rojo correspondiente. No instalé dependencias en una cuenta ni ejecuté el instalador sobre una instalación real.

## Auditoría y riesgo abierto

El expediente conserva el `npm audit` de ronda 2: exit 0, JSON válido, 0 avisos, decisión `no afecta` para GHSA-qvv5-jq5g-4cgg; no se regeneró el lockfile. La fuente upstream consultada manualmente el 29-nov-2026 sitúa el rango afectado debajo de 6.7.22 y lista 6.7.22 como corregida.

Sigue abierto si 6.7.24 reutiliza credenciales reales creadas por 6.17.x sin QR. La guarda bloquea la transición por defecto y el override crea respaldo; no prueba compatibilidad. Próximo paso fuera de la ficha: ensayo manual en cuenta de prueba y evaluar `scripts/migrate-jids.py`. No migré instalaciones reales.

## Publicación

Rama `release/3.1.0`; los cambios de esta ronda quedan listos para commit local. Push sigue desactivado en `NO_PUSH`. No hice push, tag ni release. **Push a `main` = actualización disponible para todas las instalaciones desde clon.** Publicar el release de GitHub es diferente; ambas acciones esperan revisión y un segundo sí.
