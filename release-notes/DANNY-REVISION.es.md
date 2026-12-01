# Revisión de Danny — S3-0963

**Estado: borrador, sin publicar.**

## Cambios de la ronda 3

- `daemon.mjs` y `sync.mjs` cargan Baileys dinámicamente y conservan un resolvedor local si el actualizador 2.x/3.0.x no copia `lib/`. La skill usa el updater instalado y cae al updater del clon si falta.
- `update.sh` prepara los lockfiles y `npm ci` antes de detener los jobs. El cambio es transaccional: guarda los programas, conserva el lockfile anterior hasta que npm termina, renombra `node_modules` a `.prev`, repone programas/dependencias y vuelve a cargar daemon y watchdog tras errores. El script que se está ejecutando se reemplaza por temporal + `mv`.
- La guarda semver del actualizador nuevo bloquea el descenso desde Baileys 6.17.x a 6.7.24 salvo que se use `--allow-baileys-downgrade`. No alcanza la primera actualización desde un clon 2.11.x/2.12.x: el `update.sh` antiguo hace `git pull` y `npm install`, y baja Baileys sin preguntar. El daemon nuevo respalda byte a byte `baileys_auth/` al arrancar, antes del socket, con modo `0700`; registra la versión nueva después del respaldo. `wa-fix repair` conserva estos respaldos.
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

La prueba de actualización corre `git show v3.0.1:update.sh` y `git show origin/main:update.sh` con HOME temporal y dobles de launchctl/npm/git/sleep/cp. Ambas rutas heredadas actualizan contra el árbol 3.1.0; un fixture separado de 2.12 registra que el npm falso instala 6.7.24 sobre 6.17.16 sin que el actualizador se detenga. El daemon importó con `lib/` ausente. Otra prueba ejecuta el daemon real con Baileys falso, `VAULT_ROOT` y `WA_INBOX_PATH` temporales, y confirma respaldo byte a byte y sin duplicado en el segundo arranque. Esto no verifica credenciales reales 6.17.x → 6.7.24.

Los tests de instalador usan nodos/npm/launchctl falsos y HOME aislado; el updater nunca llamó launchctl real. Los mutantes de npm exit 1, cp fallido, downgrade sin indicador, metadatos de versión, source sin avance, bytes/sidecar y registro MCP dejaron el control rojo correspondiente. No instalé dependencias en una cuenta ni ejecuté el instalador sobre una instalación real.

## Auditoría y riesgo abierto

El expediente conserva el `npm audit` de ronda 2: exit 0, JSON válido, 0 avisos, decisión `no afecta` para GHSA-qvv5-jq5g-4cgg; no se regeneró el lockfile. La fuente upstream consultada manualmente el 29-nov-2026 sitúa el rango afectado debajo de 6.7.22 y lista 6.7.22 como corregida.

Sigue abierto si 6.7.24 reutiliza credenciales reales creadas por 6.17.x sin QR. El respaldo conserva bytes, pero no prueba compatibilidad. **Condición que bloquea el push a `main`: Danny debe elegir una opción antes del push:** (a) fijar Baileys 6.17.x en Mac y dejar 6.7.24 solo en Windows; o (b) ensayar antes del push la transición 6.17 → 6.7.24 con una cuenta de prueba. Con (b), la primera actualización heredada no tiene vuelta atrás automática: el actualizador viejo no creó `.update-prev/` ni guardó el lock anterior. Si 6.7.24 rechaza la sesión, se necesita un QR para continuar en esa versión. Se puede volver a mano con `git -C <clon> checkout v2.12.1`, programas y lock de ese tag, `npm ci --omit=dev` en `SCRIPTS_DIR` y el respaldo de credenciales (renombrando antes la carpeta actual). El nuevo `--rollback` imprime esa guía sin ejecutarla; no se debe usar el actualizador viejo para recuperar porque hace pull de `main`. Con (a) sigue pendiente probar el paquete real elegido, aunque la resolución de versión ya tolera `exports` sin `require` y cae a `desconocida`. No migré instalaciones reales.

## Publicación

Rama `release/3.1.0`; los cambios de esta ronda quedan listos para commit local. Push sigue desactivado en `NO_PUSH`, y además espera la elección de Danny indicada arriba. No hice push, tag ni release. **Push a `main` = actualización disponible para todas las instalaciones desde clon.** Publicar el release de GitHub es diferente; ambas acciones esperan revisión y un segundo sí.

## Ronda 4 — revisión de Opus R3

| Hallazgo | Cambio | Prueba / mutante | Exit |
|---|---|---|---:|
| N-1: primera actualización heredada | El daemon respalda byte a byte las credenciales antes del socket y registra `.baileys-version` después; `wa-fix repair` conserva estos respaldos. Notas y skills describen que el actualizador 2.x baja Baileys sin preguntar. | Fixture 2.12 ejecuta `origin/main:update.sh` con 6.17.16 y npm falso: registra instalación 6.7.24. Daemon real + Baileys falso: respaldo byte a byte, segundo arranque sin copia extra; mutante sin llamada de respaldo deja roja la aserción. | 0 |
| N-2: updater congelado tras pull | Tras `git pull`, el actualizador ejecuta la copia nueva una vez con `WA_UPDATE_REEXEC=1`; valida los archivos después del pull. | Fuente con updater que escribe una marca: queda una sola marca y el update completa. | 0 |
| N-3: confirmar sin daemon y sin vuelta atrás | Espera hasta 45 s por heartbeat y hace rollback si falta. Conserva programas, plists, skill y locks en `.update-prev/`; agrega `--rollback`, con uso de `node_modules.prev` o el `npm ci` exacto. | Daemon falso que no publica heartbeat: snapshot restaurado y ambos jobs recargados. Rollback tras update bueno restaura bytes anteriores; caso sin árbol previo imprime comando. | 0 |
| N-4: rollback destructivo | Antes de `UPDATE_STARTED` no restaura archivos vivos; `EXISTED` se registra tras `cp`; `restore_one` copia primero y luego mueve el destino. Si falla rollback, preserva txn y da su ruta. | Doble `cp` falla al respaldar plist: plists, skill, updater y árbol de programas quedan byte a byte; no descarga jobs. | 0 |
| P2 a–f: stdio MCP, ignore, señales, origen y pruebas | npm del launcher va a stderr y `mcp-server.mjs` se copia al final; `.gitignore` añade patrones sin duplicar; atrapa HUP y limpia transacciones antiguas; `__CLONE_DIR__` usa `SOURCE_TO_REGISTER`; assertions de marcadores vuelven; prueba Baileys marca skip; mutante sidecar usa tmp. | Tests de launcher stdout/stderr, `.gitignore` repetido, stale txn/HUP, skill generada, preflight opcional y sidecar alterado. | 0 |
| Suites completas | Suite Mac con `OUT=/private/tmp/out-310` y Windows con los mismos artefactos temporales; corrida secuencial para evitar colisión de fixtures de estado del repo. | `node --test --test-concurrency=1 scripts/test/*.test.mjs` (53 pruebas) y `node --test --test-concurrency=1 scripts/win/test/*.test.mjs` (25 pruebas). | 0 |

Artefactos validados en temporal: Mac 24 archivos, SHA-256 `e8c8148746bc2178cd28f44147c109488cfba00ec899139004f15f5490dcfc10`; Windows 2301 entradas, SHA-256 `14d2c33e814c133b664ce99bbfdec79bd0c7d7ba0beec38de368329606a19606`. Los cambios entran en el ZIP Mac y requieren que el orquestador vuelva a armar `../out-310`. El sistema de archivos de esta sesión permite escribir en el repo y en `/private/tmp`, pero no en el `../out-310` hermano; por eso no sustituí allí los ZIP.

## Ronda 5 — revisión de Opus R4

Se aplicaron M-1 a M-8, M-5b, la parte de código de M-9 y los cuatro P3. Los pines de Baileys y los manifiestos/lockfiles de dependencias permanecen sin cambios. La decisión N-1 (a)/(b) sigue pendiente de Danny, con la limitación de recuperación heredada escrita junto a esa decisión.

| Hallazgo | Cambio | Prueba / mutante | Exit |
|---|---|---|---:|
| M-1: rollback no interactivo | Se elimina `/dev/tty`; `--restore-auth <dir>` y `--restore-auth-latest` requieren una decisión explícita. Sin indicador, imprime ruta y comando. La skill pregunta en chat. La restauración renombra y conserva las credenciales actuales. | `update-r5.test.mjs`: rollback en una sesión nueva sin terminal y con stdin `/dev/null`, respaldo presente; restauración por ruta después del rollback y por último respaldo junto al rollback; bytes anteriores conservados. | 0 |
| M-2: dependencias ajenas y rollback repetido | Manifiesto con árboles realmente movidos, cambios y versión Baileys; solo intercambia árboles registrados cuya versión coincide. Marca `consumed` y observa el daemon después de restaurar. | Casos A (U1 cambia dependencias, U2 no) y B (segunda ejecución rechazada), versión alterada y rollback cuyo daemon no arranca; conserva la marca de consumo incluso si falla salud. | 0 |
| M-3: recuperación heredada | Clon con `.git` y sin `.update-prev/`: guía manual sin ejecutar comandos. Incluye checkout de `v2.12.1`, extracción de scripts/lock desde ese tag, `npm ci` en el directorio instalado y renombrado de credenciales. README, skills y notas describen la falta de rollback automático y el QR si 6.7.24 rechaza la sesión. | Fixture heredado verifica comandos exactos, guía de QR, archivos intactos y registro de herramientas vacío. Revisión de ambos idiomas y de la decisión (a)/(b). | 0 |
| M-4: actualizador ejecutado desde el clon | `SELF_SHA` se captura antes del pull y se compara con la fuente nueva. El re-exec conserva el lock y evita un segundo pull. | Git falso reemplaza mediante `mv` el archivo que está corriendo; la marca del nuevo actualizador aparece exactamente una vez. | 0 |
| M-5: primera actualización tras ruta heredada | Un `PKG_DIR` con `.git` sin fuente registrada hace pull desde la primera ejecución y queda registrado al completar. | Fixture de clon sin `.connector-source`: verifica pull y registro de la ruta. | 0 |
| M-5b: entrega a actualizador antiguo | Se declara y exige `# wa-updater-protocol: 2` antes de re-ejecutar. | `--source` con el `update.sh` real de `v3.0.1`: error de fuente incompleta, sin npm, git ni launchctl y sin cambios en la instalación. | 0 |
| M-6: respaldos y emparejamiento | El daemon y el respaldo de downgrade solicitan exclusión de Time Machine, toleran su ausencia, retienen el respaldo más reciente del origen al crear uno nuevo y eliminan copias parciales. `sync.mjs` registra `.baileys-version` al conectar. | `auth-version-r5.test.mjs`: daemon real + paquete Baileys falso; rama 2.12 sin metadato, bytes y modos, doble tmutil, tmutil ausente, retención por origen, copia parcial fallida y emparejamiento seguido de daemon sin copia desconocida adicional. Se conserva el mutante sin respaldo de R4. | 0 |
| M-7: muerte tras primer latido | Observa toda la ventana, mantiene el PID observado y falla si muere o aparece `LOGGED_OUT`. El daemon publica ese estado antes de salir con código 2. | Daemon falso publica latido y luego sale con 2; se restauran los programas. Fixtures `LOGGED_OUT` y `RECONNECTING` con `connected=false`: falla el primero y acepta el segundo. | 0 |
| M-8: material de recuperación | Un rollback incompleto deja `rollback-failed` en `TXN_DIR`; ambas limpiezas respetan esa marca. | Doble cp falla al instalar y al restaurar. Se envejece el directorio más de 24 horas; el intento siguiente conserva todos sus bytes. | 0 |
| M-9: resolución de versión | `loadedBaileysVersion()` devuelve `desconocida` si no resuelve la versión, sin impedir cargar el módulo. | Daemon real con paquete de prueba cuyo `package.json` tiene solo `exports.import`, sin `require` ni `default`; arranca, lee la sesión y escribe `desconocida`. No sustituye la prueba con el paquete real si Danny elige (a). | 0 |
| P3: concurrencia | `WA_LEGACY_SOCKET_PATH` hace configurable la limpieza del socket heredado; todos los fixtures del daemon usan sockets temporales. El mutante de empaquetado usa una copia temporal de los builders. | Se identificaron dos recursos compartidos: `/tmp/whatsapp-daemon.sock` y los archivos `scripts/baileys_auth` / `scripts/.message_store.json` que el mutante creaba en el repo mientras otros tests empaquetaban. Ambas suites pasan con concurrencia por defecto, sin `--test-concurrency=1`. | 0 |
| P3: mensaje previo a UPDATE_STARTED | Informa que la instalación quedó sin cambios si el fallo fue anterior a modificar programas vivos. | npm falso falla durante staging; mensaje correcto y bytes intactos. | 0 |
| P3: lock compartido | Actualización, rollback y restauración de credenciales usan `.update-lock`, conservado durante re-exec y liberado al salir. | Fixture con lock de otro proceso: actualización y rollback se niegan antes de llamar herramientas o modificar archivos. | 0 |
| P3: SIGPIPE | `trap '' PIPE` al inicio del actualizador. | Aserción de la trampa y comprobación de sintaxis con `bash -n update.sh`. | 0 |
| Suites completas | Node 22.22.2; artefactos construidos en `/private/tmp/out-310`; concurrencia por defecto. | `OUT=/private/tmp/out-310 node --test scripts/test/*.test.mjs`: 74/74. `OUT=/private/tmp/out-310 node --test scripts/win/test/*.test.mjs`: 25/25. Sin skips. | 0 |

El primer intento de la suite Mac detectó un error del nuevo fixture temporal: `/var` y `/private/var` hacían que el guard de entrada del builder no ejecutara el preflight. El fixture ahora usa `realpath`; la suite completa final pasó con 74 pruebas. No se añadió serialización de tests. `git diff --check`, la sintaxis Bash y la comprobación de manifiestos/lockfiles sin cambios pasan.

Artefactos R5 verificados: Mac 24 entradas, SHA-256 `582a4c18952b7d65df8461d5f982fde96e23df5f5c1f7c0180f4b7c1ca049d86`; Windows 2301 entradas / 114 paquetes, SHA-256 `14d2c33e814c133b664ce99bbfdec79bd0c7d7ba0beec38de368329606a19606`. Las notas bilingües usan estos hashes. Los cambios requieren reconstruir el ZIP Mac del directorio de entrega; Windows conserva los mismos bytes. Los artefactos de `/private/tmp/out-310` y los temporales de esta ronda se eliminan al terminar, según el encargo. No se ejecutaron instalaciones reales, launchctl real, push, tag ni release.

Commit local intentado: `git add … && git commit -m "fix: harden transactional updates and recovery for R5"` terminó con exit 128 en `git add`: no se pudo crear `.git/index.lock` (`Operation not permitted`). El sandbox mantiene `.git` en solo lectura; el commit queda a cargo del orquestador. `../ENTREGA-S3-0963.md` tampoco se modificó porque el directorio padre queda fuera de las rutas autorizadas de escritura; la entrega completa de R5 queda en esta sección.

## Ronda 6 — revisión de Opus R5

Se aplicaron únicamente R5-1 a R5-4, R5-5b, R5-5c, R5-6, R5-7 y P3-c, P3-f, P3-g, con los cambios de empaquetado y documentación necesarios. Los pines de Baileys y los manifiestos/lockfiles de dependencias no cambian. La decisión N-1 (a)/(b) sigue siendo de Danny.

| Hallazgo | Cambio | Prueba | Exit |
|---|---|---|---:|
| R5-1: lock vencido y corrida interrumpida | Lock con PID y hora; si el dueño murió o pasaron dos horas, lo mueve a `.update-lock.stale-<ts>` y avisa. Antes de otra operación recupera el TXN sin confirmar, repone programas y los árboles originales identificados antes de los renombrados, elimina el pendiente de esa corrida y recarga ambos jobs. La skill indica cómo interpretar el mensaje. | `update-r6.test.mjs`: PID muerto, dueño vivo con lock de más de dos horas, SIGKILL después de unload y después de intercambiar dependencias; siguiente invocación restaura bytes, plists, árboles live/prev y jobs. | 0 |
| R5-2: duración de la salud y tope de la herramienta | Termina con dos latidos frescos distintos, consecutivos, conectados y del mismo PID. Un latido repetido no cuenta dos veces. Ambas skills indican 600000 ms o segundo plano y leer resultado/exit. | `update-r6.test.mjs`: ventana por defecto con daemon conectado falso termina en menos de diez segundos y cuenta tres sleeps (parada y dos latidos); una sola muestra conserva la observación. | 0 |
| R5-3: privacidad de la restauración | Añade `baileys_auth_before_*/` y `.baileys_auth.restore-*/` antes de restaurar, también en instalador y mantenimiento del ignore. Excluye de Time Machine la sesión renombrada; elimina una copia parcial de auth. Guía manual con nombre ya ignorado; ignore del repo cubre snapshots, locks y credenciales renombradas. | `update-r6.test.mjs`: `git check-ignore` en repositorio temporal, bytes de la sesión anterior, doble tmutil y fallo parcial de copia sin residuos ni alteración de la sesión viva. | 0 |
| R5-4: sesión existente en sync y reinstalación | Respaldo compartido en `lib/auth-version-backup.mjs`, con fallback local para actualizadores sin `lib/`. Sync determina si la sesión existía leyendo `creds.json` antes de `useMultiFileAuthState`; respalda sesiones QR aunque `registered:false` antes del socket, y solo una sesión sin `creds.json` escribe metadatos sin respaldo. El instalador aplica la misma guarda semver, respalda con 0700 antes de npm y recomienda update.sh. El helper entra en el ZIP y en las rutas de copia. | `auth-version-r5.test.mjs`: aserción R5 corregida, respaldo byte a byte antes del socket, sin duplicado al arrancar daemon, fallback en ambos programas y sesión nueva sin copia. `update-r6.test.mjs`: fixture 2.12/6.17.16 rechaza reinstalación con exit 3; con indicador, exige respaldo antes de npm, bytes y modos 0700/0600. | 0 |
| R5-5b y R5-5c: acceso a la guía | Rollback en skills elige updater instalado o del clon mediante if/else. La guía depende de la ausencia de instantáneas confirmadas, aunque exista el directorio vacío. | `update-r6.test.mjs`: primera actualización falla, deja `.update-prev/` vacío y luego rollback imprime la guía sin ejecutar comandos; revisión de ambas skills. | 0 |
| R5-6: última muestra y escritura del latido | Tres reintentos ante JSON inválido; aceptación final solo con PID observado vivo y latido válido de los últimos 25 segundos. Daemon publica mediante temporal y rename, también al indicar LOGGED_OUT. | `update-r6.test.mjs`: última muestra inválida con tres reintentos, acepta latido reciente y rechaza el vencido. `auth-version-r5.test.mjs`: daemon real con tick acelerado conserva el archivo anterior durante la escritura y publica JSON completo por rename. | 0 |
| R5-7: protocolo futuro | Acepta marcador numérico >= 2 y añade el comentario «no quitar». | `update-r6.test.mjs`: fuente protocolo 3 completa actualización; se conserva el rechazo de fuente 3.0.1 sin protocolo en la suite R5. | 0 |
| P3-c: limpieza del socket heredado | Comprueba `lstat().isSocket()` antes de unlink. | `auth-version-r5.test.mjs`: archivo ordinario y enlace real sobreviven; doble dirigido de lstat verifica eliminación del socket. El sandbox rechazó bind de un socket Unix, por lo que el caso positivo usa ese doble, sin skip. | 0 |
| P3-f: mensaje de restore-auth | El fallo de salud de restauración de credenciales informa esa operación. | `update-r6.test.mjs`: exige mensaje de credenciales restauradas y ausencia del mensaje de rollback de programas. | 0 |
| P3-g: señales durante rollback | Ignora TERM, INT y HUP alrededor del Python de rollback hasta recargar los jobs. | `update-r6.test.mjs`: Python verifica SIG_IGN y envía TERM a sí mismo y al shell; restauración termina y ambos jobs se recargan. | 0 |

Validación final con Node 22.22.2 y concurrencia por defecto, sin `--test-concurrency=1`:

| Hallazgo / control | Cambio | Prueba | Exit |
|---|---|---|---:|
| Suite completa Mac | Artefactos R6 en `/private/tmp/out-310` | `OUT=/private/tmp/out-310 node --test scripts/test/*.test.mjs`: 94/94, sin skips. | 0 |
| Suite completa Windows | Mismo OUT temporal | `OUT=/private/tmp/out-310 node --test scripts/win/test/*.test.mjs`: 25/25, sin skips. | 0 |
| Sintaxis y alcance | Bash/Node válidos; pines y lockfiles intactos | `bash -n update.sh install.sh`, `node --check` en daemon, sync y helper, `git diff --check` y diff vacío de los manifiestos/lockfiles de ambos árboles. | 0 |

Artefactos R6 verificados: Mac, 25 entradas, SHA-256 `bcb858ad85ec88d63ea4a3310132225a91e5b75bf658e05447d26d0748ac8a1c`; Windows, 2301 entradas / 114 paquetes, SHA-256 `14d2c33e814c133b664ce99bbfdec79bd0c7d7ba0beec38de368329606a19606`. Los sidecars y reconstrucciones deterministas coinciden; las notas bilingües incluyen los hashes actuales. El ZIP Mac de entrega debe reconstruirse desde estos cambios. Los artefactos y logs temporales de esta ronda se eliminan al terminar, según el encargo.

Todos los escenarios de instalación y recuperación usaron HOME temporal, credenciales sintéticas y dobles de launchctl/npm/tmutil; no se realizaron instalaciones reales, launchctl real, push, tag ni release.

Pendientes explícitos para **3.1.1**, sin aplicar en esta ronda:

- **R5-5a:** sustituir el destino fijo `v2.12.1` de la guía por el origen previo adecuado (incluido 3.0.x).
- **R5-5d:** ejecutar la guía heredada completa contra el fixture real y verificar/restaurar también plists, skill y launcher MCP.
- **P3-a:** ordenar instantáneas por fecha registrada en el manifiesto y definir retención de instantáneas consumidas o inalcanzables. Esta ronda solo recupera el pendiente de la transacción interrumpida exigido por R5-1.
- **P3-b:** volver a asegurar los patrones de `.gitignore` después de un rollback a una instantánea antigua.
- **P3-d:** publicar un estado específico cuando falla el respaldo de credenciales por falta de espacio.
- **P3-e:** distinguir los distintos orígenes hoy agrupados como `desconocida`, conservando referencias a respaldos restaurados.
- **P3-h:** reforzar las pruebas restantes de SIGPIPE, ejecución completa de M-3, movimiento explícito de U1 en M-2 A y los tiempos de M-7. Los casos de lock vencido y respaldo de sync se cubren aquí por ser requisitos explícitos de R5-1/R5-4.

Commit local intentado con `git add … && git commit -m "fix: recover interrupted updates and protect auth for R6"`: exit 128 en `git add`, porque el sandbox rechazó crear `.git/index.lock` (`Operation not permitted`). No se creó commit; los cambios quedan en el árbol de trabajo para el orquestador. No se solicitó elevación ni se intentó sortear la restricción de `.git` en solo lectura.

## Ronda 6b

R6-1 detecta sesiones existentes por la presencia de `creds.json` antes de `useMultiFileAuthState`. El fixture QR sintético con `registered:false` confirma que sync hace el respaldo antes del socket y no deja `.baileys-version` sin ese respaldo. El predicado anterior (`state.creds.registered === false`) deja roja esta prueba. R6-6 cambia el nombre manual a `baileys_auth_before_manual_*`, y la prueba de la guía verifica que no use el prefijo restaurable `baileys_auth_backup_before_manual_*`.

Validación: Node 22.22.2; `OUT=/private/tmp/out-310 node --test scripts/test/*.test.mjs` (95/95) y `OUT=/private/tmp/out-310 node --test scripts/win/test/*.test.mjs` (25/25), concurrencia por defecto. ZIP Mac reconstruido en temporal: 25 entradas, SHA-256 `bcb858ad85ec88d63ea4a3310132225a91e5b75bf658e05447d26d0748ac8a1c`; Windows mantiene SHA-256 `14d2c33e814c133b664ce99bbfdec79bd0c7d7ba0beec38de368329606a19606`. Se eliminaron artefactos y temporales de `/private/tmp/out-310` al terminar.

## Ensayo real y ronda 7 (F2), 30-nov

**Ensayo con la cuenta Business de Soporte, en la Mac.**
- Montaje:
  - HOME aparte y etiquetas `com.whatsapp-connector.soporte.*`;
  - vault `~/soporte-system3`;
  - sin tocar el conector personal: las huellas de su lanzador, skill, `.mcp.json`, `settings.json` y plists quedaron iguales en cada paso, y su daemon siguió vivo.
- Resultados:
  - Se instaló la 2.12.1 con Baileys 6.17.16 y se emparejó con QR.
  - Actualización en su lugar con el `update.sh` del ZIP 3.1.0: exit 0 en 55 s, Baileys 6.7.24, la misma cuenta, `connected=true`, **sin QR**, respaldo 0700.
  - `--rollback`: exit 0 en 36 s, volvió a 6.17.16, conectado.
  - Vuelta a 3.1.0: exit 0 en 50 s, conectado.
- La decisión N-1 queda en **(b)**: todos pasan a 6.7.24.

**F2.** El ensayo mostró que la guarda semver frenaba a todo usuario 2.12, porque numéricamente 6.17.16 > 6.7.24. Ahora `update.sh` e `install.sh` tratan 6.17.x → 6.7.22 o superior como la migración prevista:
- siguen sin bandera, siempre después del respaldo privado;
- cualquier otro descenso (por ejemplo 6.8.0 → 6.7.24, o 6.17.x → 6.7.21) se sigue deteniendo sin `--allow-baileys-downgrade`.

Pruebas nuevas:
- `F2: Baileys 6.17.x -> 6.7.24 is the supported migration…`: sin bandera; respaldo byte a byte con permisos 0700.
- `F2: reinstall over a 2.12 session…`: `install.sh`, con el respaldo antes de `npm ci`.
- El caso bloqueado ahora usa 6.8.0.
- Mutante (la regla siempre falsa): las 2 pruebas F2 quedan en rojo.

**Hallazgos del ensayo que no entran en esta ronda:**

| | Hallazgo | Destino |
|---|---|---|
| F1 | La 2.12.1 publicada no empareja instalada desde cero: `makeWASocket is not a function` en `sync.mjs` con 6.17.16. | La 3.1.0 lo corrige. |
| F3 | El watchdog y `wa-fix` buscan el daemon por nombre de proceso. Con dos instancias en la misma Mac, uno puede terminar el daemon de la otra. | Ficha `--instance`. |
| F4 | El primer arranque del daemon 3.1.0 crea además `baileys_auth_backup_desconocida_*`, y `--rollback` sugiere ese en lugar del respaldo del actualizador. | 3.1.1 |
| F5 | Después del rollback, `.baileys-version` queda en la versión nueva y se sugiere `npm ci` en `mcp/`, aunque no había árbol previo. | 3.1.1 |
| F6 | `sync.mjs` 2.12.1 deja llaves con permisos abiertos. | La 3.1.0 no lo hereda; verificar en la 3.1.1. |

## Ronda 8 (F3): cada instalación reconoce solo su propio daemon, 30-nov

Danny pidió reparar la herramienta de inmediato y dejar encendido el conector de Soporte.

**Problema.** `wa-fix.py` (`_daemon_pid`, con `pgrep -f daemon.mjs`) y el watchdog (con un respaldo por nombre) tomaban el primer `daemon.mjs` de la Mac. Con dos instalaciones, el doctor, el `fix` del gancho de inicio de sesión, el `repair` (`os.kill`) y el watchdog (SIGTERM) podían diagnosticar, terminar o reiniciar el daemon de la otra. En la Mac, el `wa-fix` 2.12.1 de Danny informó «Lock claims PID 5048 but pgrep finds PID 1712»; el 1712 era el daemon de Soporte.

**Cambio.**
- Un PID solo cuenta como «el daemon» si su comando contiene `daemon.mjs` y su carpeta de trabajo real (`lsof … -d cwd`) es la carpeta de scripts de esa instalación. launchd fija `WorkingDirectory`.
- `wa-fix` prueba en este orden: el lock propio, el PID que launchd informa para su propia etiqueta y los `daemon.mjs` vivos. Nunca devuelve el de otra instalación.
- El watchdog aplica el mismo criterio al lock y al respaldo.

**Pruebas** (`instance-pid-f3.test.mjs`):
- Dos daemons falsos vivos, con el de Soporte arrancado primero para que `pgrep` lo liste antes:
  - `wa-fix` y el watchdog de cada instalación devuelven su propio PID;
  - un lock que nombra el PID de la otra se rechaza;
  - el doctor da PASS en `daemon-process` y `daemon-lock`.
- Solo el daemon personal vivo: la instalación de Soporte no ve ningún daemon y su doctor da FAIL en `daemon-process`.
- Mutantes «tomar cualquier `daemon.mjs`», en `wa-fix` y en el watchdog: las 2 pruebas quedan en rojo; las dos devolvieron el PID real del daemon de Soporte.

**En la Mac**, con una comprobación que solo lee: la lógica nueva da 5048 para la instalación personal y 1712 para la de Soporte.

**No se tocó el conector de Danny.** Su 2.12.1 instalada sigue con la búsqueda por nombre hasta que se actualice, y eso espera su sí. Mientras tanto, su gancho `fix --quiet` puede volver a confundir los PIDs.

## Ronda 9: correcciones de la revisión de R8 (Sonnet), 30-nov

La revisión independiente dejó R7 lista y R8 lista con cambios por dos P1. Se corrigieron P1-1, P1-2, P2-1, P2-2 (en `wa-fix`), P2-3 y P3-1, y la parte de P3-2 que toca el CHANGELOG y las notas.

| Hallazgo | Corrección |
|---|---|
| P1-1: rutas con tildes, emoji u otras mayúsculas no coincidían con la salida de `lsof` | `lsof` corre con `LC_ALL=en_US.UTF-8` y desde `/usr/sbin/lsof`. La carpeta se compara por identidad (`-ef` en bash y `os.path.samefile` en Python), no por texto. |
| P1-2: una instalación sin variables actuaba sobre la etiqueta por defecto | `wa-fix` y el watchdog buscan su propio job de launchd: el plist cuyo `WorkingDirectory` es su carpeta (daemon) o el que ejecuta su `wa-watchdog.sh`. Si no hay ninguno, no hacen kickstart, unload ni load, y el doctor marca FAIL en `launchd-plist` con la carpeta del dueño de esa etiqueta. `repair` sale con código 2 antes de respaldar o borrar nada. El `update.sh` instalado dentro de una carpeta del conector se niega si la etiqueta apunta a otra carpeta. |
| P2-1: `lsof` fallando se trataba como «no es mío» | Hay tres estados: mío, ajeno y desconocido. Un PID desconocido cuenta como propio solo si launchd lo informa para la etiqueta ya verificada. Si sigue desconocido, el doctor da WARN sin arreglo automático y el watchdog registra `cwd_unknown` sin reiniciar. |
| P2-2: lock con PID reutilizado | El chequeo `daemon-lock` y su arreglo tratan como rancio un lock que nombra un proceso vivo que no es el daemon de esta instalación. Queda pendiente la misma regla en `acquireLock` de `daemon.mjs` (3.1.1). |
| P3-1: un `tail` o `vim` sobre `daemon.mjs` pasaba por daemon | Se exige que el ejecutable sea `node` y que un argumento sea `daemon.mjs`. |
| P3-2: CHANGELOG | La entrada pasó de 3.0.1 a 3.1.0, y las notas en/es la mencionan. También se quitó la frase de que 6.17.x necesitaba ensayo manual, porque el ensayo ya se hizo. |

**Pruebas** (`instance-pid-f3.test.mjs`, 10 casos, todos con un entorno como el de launchd, sin `LANG`):
- ruta `José Núñez ⚙️ Meta` (con `PYTHONCOERCECLOCALE=0`, porque si no Python exporta un locale UTF-8 y esconde el fallo);
- la misma carpeta escrita con otras mayúsculas;
- una instalación sin plist propio, con y sin `WHATSAPP_DAEMON_LABEL` por defecto: `doctor`, `fix`, `repair --yes` y el watchdog completo no llaman a `launchctl` con acciones;
- Soporte con plist propio y la variable apuntando a la etiqueta por defecto: el kickstart va a la etiqueta de Soporte;
- `lsof` que falla;
- launchd informando el PID ajeno para la etiqueta propia;
- `tail -f daemon.mjs`;
- lock con un PID reutilizado;
- `update.sh` de otra carpeta.

**Mutantes, todos en rojo:**
- comparar por texto, en Python o en bash;
- quitar el locale en bash, y en Python con la coerción apagada;
- dar la etiqueta por verificada, en Python o en bash;
- tratar «desconocido» como «ajeno», en los dos lados;
- quitar la comparación de carpeta, en los dos lados;
- aceptar cualquier ejecutable;
- conservar el lock con PID reutilizado;
- quitar la guarda de `update.sh`.

**Suites:** Mac 107/107, Windows 25/25. El ZIP Mac nuevo tiene SHA-256 `d9a0fa79…a75`; el de Windows no cambia.

**En la Mac:**
- La comprobación del watchdog nuevo, que solo lee, sin variables ni locale, dio PID 5048 con la etiqueta por defecto para la instalación personal y 1712 con la etiqueta de Soporte para la de Soporte.
- En la instancia de Soporte se reemplazaron `wa-fix.py`, `wa-watchdog.sh` y `update.sh` por los corregidos. Los originales están en `ensayo/soporte-pre-r9/`. No se reinició nada y su watchdog sigue descargado.
- El doctor de Soporte sin variables da PASS en plist, proceso y lock.
- `update.sh --rollback` de Soporte sin variables se negó con exit 1.
- Las huellas de Danny no cambiaron y su daemon sigue con el PID 5048.

**Queda para 3.1.1:** `acquireLock` en `daemon.mjs` (P2-2) y los P3-3 a P3-6 de F2.

## Ronda 10: los dos P2 de la re-revisión de R9, 30-nov

La re-revisión de Sonnet sobre `00ef33b` dio «lista con cambios», sin P1.

| Hallazgo | Corrección |
|---|---|
| P2-1: `update.sh` validaba la etiqueta del daemon y no la del watchdog. Con solo `WHATSAPP_DAEMON_LABEL`, reescribía el watchdog de otra instalación | Antes de cambiar nada, `update.sh` lee a qué carpeta pertenece el plist del watchdog (la del `wa-watchdog.sh` que ejecuta o su `WorkingDirectory`). Si es otra instalación, sale con 1 y pide `WHATSAPP_WATCHDOG_LABEL`. Vale para la copia instalada y para la de un ZIP o un clon. |
| P2-2: la salida que sugería la negativa («re-run install.sh») pisaba la instalación por defecto | `install.sh` revisa los dos plists antes del `unload`. Si alguno pertenece a otra carpeta que existe, sale con 1 sin tocar nada y muestra el comando con etiquetas propias. El mensaje de `wa-fix` dice que no se reinstale sin etiquetas y da el mismo comando. |

Un plist de una carpeta que ya no existe se puede reemplazar. Un plist ilegible hace que se detenga.

**Pruebas nuevas, aisladas, sin tocar nada real:**
- `update.sh` instalado y de paquete, con solo la variable del daemon: sale con 1, no llama a `launchctl` ni a `npm`, y el plist ajeno queda byte a byte.
- `install.sh` sin variables frente a los plists de otra instalación: sale con 1, solo corre la comprobación `npm --version`, y los plists y la carpeta quedan iguales.
- El mensaje de `wa-fix` ya no aconseja reinstalar sin etiquetas.
- Cierra P3-5: sin plist propio, el watchdog no mata a su daemon con el heartbeat vencido y no adopta el PID que launchd da para la etiqueta por defecto.

**Mutantes, todos en rojo:**
- sin la guarda de `update.sh`;
- el ayudante que siempre dice «es mía», en `update.sh` y en `install.sh`;
- sin la guarda de `install.sh`;
- volver al consejo viejo;
- `launchd_pid` sin la condición de etiqueta verificada;
- la guarda del watchdog movida después del `kill`. Este mutante primero salió verde, porque un hijo muerto queda zombi; la prueba ahora mira el estado del proceso.

**Suites:** Mac 110/110 y Windows 25/25. El ZIP Mac tiene SHA-256 `58703db6…2f25`; el de Windows no cambia. No se probó nada en vivo, y las huellas de Danny no cambiaron (daemon 5048).

**Queda para 3.1.1:**
- P3-1: distinguir «`ps` falló» de «no existe», y daemon propio caído con `lsof` roto;
- P3-2: sin plist propio, no leer el watchdog ajeno en el doctor;
- P3-3: dos plists para la misma carpeta;
- P3-4: descubrimiento de la etiqueta en el `update.sh` instalado;
- `acquireLock`;
- los P3 de F2.
- La copia de Soporte tiene los guiones de R9: los de R10 no se instalaron, por la regla de no probar en vivo. Hasta actualizarla, Soporte se actualiza o reinstala solo con sus dos variables.

## Ronda 11: archivos compartidos bajo ~/.claude (P1 de la revisión de R10), 30-nov

La revisión de `02209ec` cerró los dos P2 y encontró un P1 que ya venía de antes. El lanzador MCP (`~/.claude/whatsapp-mcp.sh`), la skill `whatsapp-recovery` y la entrada `whatsapp` de `.mcp.json` tienen un solo nombre por Mac. Instalar o actualizar una segunda cuenta los dejaba apuntando a esa cuenta: el MCP de Danny leería y enviaría desde la cuenta Business.

**Corrección mínima** (la completa es la ficha `--instance`):
- `install.sh` y `update.sh` leen a qué carpeta apuntan el lanzador y la skill que ya existen. Reconocen las dos formas históricas del lanzador (`SCRIPTS_DIR="…"` en 3.x y `cd "…" && exec node` en 2.x) y la de la skill (`python3 "…/wa-fix.py"`).
- Si es otra carpeta que existe, no los escriben, no registran la entrada MCP y avisan. La segunda instalación queda con su daemon, su watchdog y su vault, sin MCP ni skill propias.
- El rollback de `update.sh` no guarda ni restaura los archivos de otra instalación. Así no devuelve una versión vieja si la instalación dueña se actualizó entretanto.
- Un archivo sin forma reconocible, o que apunta a una carpeta que ya no existe, se reemplaza como antes.
- La instalación dueña los sigue renovando; hay una prueba de eso.

**P3 triviales cerrados:**
- P3-2: un plist ilegible da «cannot be read; move or delete it», en `install.sh`, `update.sh` y `wa-fix`.
- P3-3: el texto dice «No job, script or credential was changed», porque la carpeta del vault puede haberse creado.
- P3-4: pruebas de un plist ajeno solo para el watchdog y de un plist ilegible.

**Queda para 3.1.1:** P3-1, es decir, discos sin montar, carpetas inaccesibles y symlinks rotos tratados como libres.

**Pruebas nuevas.** Todas en un HOME temporal con dos instalaciones: la personal, en una carpeta con emoji, es dueña de los archivos compartidos.
- actualizar Soporte, con el lanzador 3.x y con el 2.12;
- su rollback después de que la personal cambió su lanzador;
- instalar Soporte con MCP;
- la dueña sigue renovándolos.
- Los archivos ajenos quedan byte a byte y `.mcp.json` no cambia.

**Mutantes, todos en rojo:**
- «lanzador compartido» en `update.sh` y en `install.sh`;
- skill compartida en los dos;
- registrar el MCP igual;
- el rollback guarda el lanzador ajeno (primero salió verde, porque restauraba los mismos bytes; la prueba ahora cambia el lanzador entre la actualización y el rollback);
- no reconocer la forma 2.12;
- cualquier dueño cuenta como propio;
- revisar solo el plist del daemon;
- sin el mensaje de plist ilegible.

**Suites:** Mac 115/115 y Windows 25/25. ZIP Mac `0ead048e…8653`; Windows no cambia.

No se probó nada en vivo. Las huellas de Danny no cambiaron (daemon 5048).

**Soporte:** con el HOME real solo se puede instalar o actualizar con este código, y aun así quedaría sin MCP ni skill propias. Hasta `--instance`, conviene seguir usando el HOME aparte del ensayo.

## Ronda 12: los dos P2 de la revisión de R11, 30-nov

La revisión de `f0a87d9` dio «lista con cambios», sin P1.

| Hallazgo | Corrección |
|---|---|
| P2-1: un lanzador o una skill editados a mano (sin forma reconocible) se reemplazaban | Se invirtió el criterio. Solo se escribe si el archivo no existe, si nombra esta carpeta o si su carpeta ya no existe. Un archivo sin forma reconocible se respeta, salvo que mencione literalmente esta carpeta; en ese caso se regenera dejando `.bak`. El aviso pide moverlo o borrarlo y repetir. |
| P2-2: el rollback restauraba o borraba sin mirar al dueño actual | La misma regla se evalúa al restaurar, en los tres caminos: el `restore_one` de una actualización fallida, `--rollback` y la recuperación de una transacción interrumpida. Un archivo compartido que ahora es ajeno no se restaura ni se borra. |

**P3 cerrados:**
- P3-1: si el lanzador o la skill son ajenos, no se crea ni se registra ninguno de los dos; y `install.sh` no pisa una entrada `whatsapp` de `.mcp.json` que ejecute otra cosa.
- P3-2: el aviso dice «si esa instalación ya no se usa, borra el archivo y repite».
- P3-3: casos con prueba nueva.

El lanzador falso del arnés (`# legacy MCP launcher`, sin forma) pasó a la forma real 2.x. Con el criterio nuevo se habría tratado como ajeno.

**Pruebas nuevas (12), todas en un HOME temporal con dos instalaciones:**
- tres ediciones a mano (`exec /ruta/node`, `cd` y `exec` en dos líneas, ruta en variable), por `update.sh` y por `install.sh`;
- el archivo propio editado se regenera con `.bak`;
- `--rollback` tras otra instalación que creó los archivos, o escribió uno sin forma;
- recuperación de una actualización matada con `SIGKILL`;
- rollback de una actualización que falla mientras otra instalación toma el lanzador;
- skill ajena sin lanzador, por `install.sh` y `update.sh`;
- entrada `whatsapp` ajena en `.mcp.json`.

**Mutantes, todos en rojo:**
- criterio viejo, en `update.sh` y en `install.sh`;
- sin `.bak`;
- `--rollback`, recuperación y `restore_one` sin mirar al dueño;
- lanzador y skill sin combinar, en los dos;
- pisar la entrada MCP;
- regla de Python que tome lo no reconocido como propio.
- H8 y H10 sobrevivieron al principio y se les agregó prueba.

**Suites:** Mac 127/127 y Windows 25/25. ZIP Mac `d0e37fb6…97a3`; el de Windows no cambia.

**En la Mac**, con una comprobación que solo lee: el lanzador y la skill de Danny dan «propio» para su carpeta y «ajeno» para Soporte. Nada en vivo. Huellas de Danny iguales (daemon 5048).

**Para 3.1.1:** P3-1 de R10 (discos sin montar, carpetas inaccesibles y symlinks rotos) y la ficha `--instance`.

## Ronda 13: el P2 de la revisión de R12, 30-nov

La revisión de `ea8a4c7` dio «lista con cambios», sin P1. El P2: con el criterio invertido, la instalación dueña podía quedar con su MCP roto o apagado sin aviso claro. Pasaba en dos casos: si había editado su lanzador sin la ruta literal, o si su lanzador era propio pero la skill estaba editada.

**Corrección.** Cada archivo compartido se clasifica por separado, con una sola regla. Es idéntica en bash y en los dos bloques Python de restauración:

| Clase | Qué significa |
|---|---|
| `own` | Nombra esta carpeta en una forma conocida. |
| `own-edited` | No tiene forma conocida, pero una línea que no es comentario nombra exactamente esta carpeta. |
| `free` | No existe. |
| `stale` | Nombra una carpeta absoluta que ya no existe. |
| `foreign` | Nombra otra carpeta que existe. |
| `unknown` | Cualquier otra cosa. |

- `own` y `own-edited` se renuevan siempre, aunque el otro archivo sea ajeno. El acoplamiento solo frena la **creación** de un archivo ausente o viejo.
- Sin `.mcp-enabled`, un lanzador que no es `foreign` mantiene MCP encendido.
- Si MCP está encendido y el lanzador no se pudo renovar, la actualización termina con una última línea clara: «WhatsApp MCP tools for this install will not work until you move or delete … and run the update again».

**P3 cerrados:**
- P3-1: una carpeta escrita con `$` o `~` es `unknown`, no «ya no existe».
- P3-2: la ruta propia cuenta solo fuera de comentarios y seguida de `/`, comillas, espacio o fin de línea.
- P3-3: la clasificación se repite justo antes de escribir. Queda para 3.1.1 el candado común entre dos instalaciones simultáneas.
- P3-4: no se regenera si no se pudo hacer el `.bak`. `install.sh` conserva una entrada `whatsapp` que no es un objeto, sin romperse, y ya no anuncia «registered» cuando la conserva.

**Prueba que dependía de la carga.** Dos aserciones de R8 aceptan ahora FAIL o el WARN «Could not tell whether». Bajo la suite en paralelo, el `daemon.mjs` de otra prueba puede morir en medio del chequeo y quedar con dueño desconocido. En los dos casos no se reinicia nada, y la prueba de P2-1 de R8 sigue fijando el WARN exacto.

**Pruebas nuevas (8), aisladas:**
- lanzador 2.x propio con la skill editada, por `update.sh` y por `install.sh`;
- lanzador propio con `$HOME`: MCP sigue encendido y el aviso queda al final;
- skill con `$HOME` y con `~`;
- ruta propia solo en un comentario, y carpeta `…-soporte` que tiene la ruta propia como prefijo;
- `.bak` que no se puede escribir;
- entrada MCP que no es un objeto;
- otra instalación que escribe el lanzador durante `npm ci`.

**Mutantes, todos en rojo:**
- acoplamiento que frena lo propio, en `update.sh` y en `install.sh` (el de `install.sh` sobrevivió al principio y se le agregó prueba);
- preferencia MCP solo con `own`;
- sin aviso final;
- `$` y `~` tomados como rutas;
- comentarios que cuentan;
- subcadena suficiente;
- escribir aunque falle el `.bak`;
- entrada que no es un objeto;
- sin reclasificar antes de escribir.

**Suites:** Mac 135/135 y Windows 25/25. ZIP Mac `94f5f0dd…eda3`; el de Windows no cambia.

**En la Mac**, con una comprobación que solo lee: el lanzador y la skill de Danny dan `own` para su carpeta y `foreign` para Soporte. Nada en vivo. Huellas iguales y daemon 5048.

## Ronda 14: el P2 de la revisión de R13, 30-nov

La revisión de `beb3ea3` dio «lista con cambios», sin P1. El P2: la última línea pedía mover o borrar el lanzador aunque fuera de otra instalación. Quien la siguiera dejaba a la otra cuenta sin MCP, y en la siguiente actualización se lo llevaba esta.

**Corrección.** La última línea depende de quién es el dueño:

| Caso | Última línea |
|---|---|
| Lanzador de otra instalación, o lanzador ausente frenado por la skill de otra | «NOTE: this install has no WhatsApp MCP tools.» Nombra el archivo que frena y la instalación dueña, y pide no borrarlo mientras se use. Una segunda cuenta no tendrá MCP propio hasta que existan nombres por instancia; su daemon, su watchdog y su vault funcionan. |
| Lanzador editado a mano sin dueño legible | «may not work». Si es de esta instalación, apartarlo y repetir; si lo usa otra instalación de esta Mac, dejarlo. |
| Lanzador propio editado cuyo `.bak` no se pudo escribir | Sigue el lanzador viejo; hacer escribible el `.bak` y repetir. |

El consejo intermedio para un archivo sin dueño legible dice lo mismo, condicionado, en `install.sh` y en `update.sh`.

**P3 cerrados:**
- P3-1:
  - `wa-fix` y el watchdog solo miran procesos del propio usuario (`pgrep -u`).
  - Un `daemon.mjs` cuya carpeta ya no existe cuenta como ajeno; la ruta escapada con `\x` se excluye.
  - Uno que terminó entre `ps` y `lsof`, o de otro usuario, también es ajeno.
  - Por eso las dos aserciones de R8 vuelven a exigir FAIL estricto: dos corridas completas en verde.
- P3-2: «menciona mi carpeta» exige límite delante (inicio, espacio, comilla o `=`) y detrás (`/`, comilla o fin de línea), sin espacio. Además quita la cola `# …` de cada línea. Las cuatro copias se cambiaron igual.
- P3-3: el candado común queda para 3.1.1.

**Pruebas nuevas, aisladas:**
- segunda instalación con MCP frente al lanzador ajeno y frente a la skill ajena sola: la última línea es la NOTE, nombra el archivo correcto, nunca dice «move or delete» ni «move it aside», y los archivos quedan byte a byte;
- daemon de una carpeta borrada;
- tres formas nuevas de falso propio.
- Se ajustaron los textos de R11 y R12.
- La prueba de la carpeta borrada sobrevivía a su mutante, porque `node` aún no había cargado `daemon.mjs` cuando se borraba la carpeta y el proceso moría. Ahora espera y confirma que siga vivo.

**Mutantes, todos en rojo:**
- última línea siempre con el texto viejo;
- NOTE que pide borrar;
- sin resolver el archivo que frena;
- sin la rama del `.bak`;
- carpeta borrada tomada como «desconocida», en `wa-fix` y en el watchdog;
- sin límite delante;
- sin quitar los comentarios al final.

**Sin prueba propia:** `pgrep -u` (haría falta otro usuario) y «terminó entre `ps` y `lsof`» (carrera).

**Suites:** Mac 137/137 dos veces y Windows 25/25. ZIP Mac `fbdf0670…97e2`; el de Windows no cambia. El lanzador y la skill de Danny dan `own` para su carpeta y `foreign` para Soporte. Nada en vivo. Huellas iguales y daemon 5048.

## Ronda 15: regresión de R14 con « #» en la ruta, 30-nov

La revisión de `73f2ceb` dio «lista con cambios», sin P1. El P2 venía de R14: el recorte de comentarios al final de línea (`\s+#.*$`) también cortaba dentro de las comillas, y el patrón `"([^"]+)"` podía cruzar de línea. Con un vault como «José # Meta», la dueña dejaba de reconocer sus archivos (salían `stale` o `unknown`), y una segunda instalación podía pisar el lanzador 3.1.0.

**Corrección, igual en las cuatro copias:**
- se recorta un comentario solo si detrás del `#` no hay comillas: `\s+#[^"']*$`;
- las rutas capturadas no cruzan líneas: `"([^"\n]+)"`, también en `global_owner_dir`.
- Con eso, en «José # Meta» el lanzador 3.1.0, el 2.12.1 y la skill dan `own` para la dueña y `foreign` para la otra. Los falsos propios siguen en `unknown`.

**P3 cerrados:**
- P3-1: el aviso de un plist ilegible queda condicionado en `install.sh`, `update.sh` y `wa-fix`: si es de esta instalación, apartarlo; si lo usa otra, dejarlo y usar etiquetas propias.
- P3-2: en `wa-fix` y en el watchdog, el PID de launchd para la etiqueta verificada se consulta antes de declarar ajena una carpeta inexistente. `lsof` escapa la barra invertida y el tabulador sin `\x`.
- P3-3: un lanzador propio sin comillas (`cd /ruta && …`, `cd /ruta; …`) vuelve a reconocerse como propio. Con comillas, el límite sigue siendo `/` o comilla.

**Pruebas nuevas, aisladas:**
- la dueña en «José # Meta» renueva sus archivos y los reconoce en la actualización siguiente;
- una segunda instalación, por `update.sh` y por `install.sh`, deja los de la dueña byte a byte, con los dos lanzadores, también tras su `--rollback`;
- el rollback y la recuperación de otra instalación no tocan archivos creados después por la dueña;
- la dueña recupera su lanzador con `--rollback` y con la recuperación tras `SIGKILL`;
- launchd gana sobre un cwd raro;
- lanzador propio sin comillas.

**Mutantes, todos en rojo:**
- el recorte viejo en cada una de las cuatro copias, por separado;
- launchd consultado después, en `wa-fix` y en el watchdog;
- sin aceptar la ruta sin comillas.
- Al principio sobrevivían las copias del `--rollback`, de la recuperación y de `install.sh`; se les agregaron pruebas.
- El mutante «rutas que cruzan líneas» sobrevive solo: protege junto con el recorte, que ya tiene prueba propia.

**Suites:** Mac 145/145 dos veces y Windows 25/25. ZIP Mac `99304438…f139`; el de Windows no cambia. El lanzador y la skill de Danny dan `own` para su carpeta y `foreign` para Soporte. Nada en vivo y daemon 5048.

**Huellas:** `~/.claude/settings.json` cambió a las 20:38, durante esta ronda, pero no por ella. Ninguna prueba usa el HOME real. El archivo no contiene rutas de prueba y su única línea de WhatsApp, el gancho de Danny, está intacta. Es configuración general de Claude que escriben la app y otras sesiones. No se movió la línea base.

## Rondas 16 y 17: versión web vigente (caída del 30-nov a las 19:14)

- **R16** (`a410771`, `7c2dab0`): el daemon, `sync.mjs` y el adaptador de Windows anuncian `WA_WEB_VERSION`; si no, la revisión de web.whatsapp.com; si no, la de Baileys. Registran cuál usaron. Ensayo en vivo en Soporte: reconectó sin QR. El detalle está en `ACTA-ENSAYO-SOPORTE-R16.md`.
- **Revisión de R16:** parche de la 2.12.1 «lista»; 3.1.0 «lista con cambios» por 1 P2.
- **R17:**
  - P2: `WA_WEB_VERSION` solo se acepta como tres grupos de dígitos decimales, con la revisión entre 1 y 2³²−1. Valores como `2.3000.`, `..`, `2..5`, hexadecimales, exponentes o números enormes se ignoran con una nota, y se cae a web.whatsapp.com y luego a Baileys.
  - P3-1: la revisión leída debe estar entre 10⁹ y 2³²−1.
  - P3-2: no se siguen redirecciones y una página de más de 1 MB no se usa.
- **Para 3.1.1:** P3-3 (`send.mjs`, `send-document.mjs` y `download_wa_photo.mjs` sueltos siguen con la versión de Baileys) y P3-4 (tope de tiempo a la caída a Baileys).
- **Pruebas:** 23 del resolvedor, sin red. Los mutantes dan rojo: parseo viejo, revisión sin rango, redirecciones seguidas y sin tope de tamaño.
- **Una prueba inestable:** las dos aserciones de R8 aceptan de nuevo el WARN «Could not tell whether», pero solo si no nombra ningún daemon de la propia prueba. Con la suite en paralelo y la Mac cargada, `lsof` puede fallar en el `daemon.mjs` de otro archivo de pruebas; eso es «desconocido» y no reinicia nada. Pasó una vez en rojo y después 168/168.
- **Suites:** Mac 168/168 y Windows 25/25. ZIP Mac `eb4ecbf5…51ea1`, Windows `738c9c7b…adbe3`.
