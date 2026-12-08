# Próximas implementaciones

Documento vivo de retroalimentación de **TikLive Multichat**.

Aquí se registra cada mejora, corrección o idea que vayas dando al usar la aplicación. La lista se conserva como historial: los puntos implementados no se borran, se marcan como completados con su evidencia.

## Cómo funciona

1. Escribe tu retroalimentación en el chat, con el detalle que puedas (qué ves, qué esperabas, en qué sección ocurre).
2. Cada punto se registra en la tabla con un ID, fecha, área y prioridad.
3. Cuando pidas implementar, se toman las entradas pendientes en orden de prioridad.
4. Cada implementación se prueba y se marca como **Implementado** con una nota de verificación.
5. Nada se elimina sin que lo pidas explícitamente.

## Estados

| Estado | Significado |
|---|---|
| Pendiente | Registrado y aún no trabajado. |
| En análisis | Se está revisando el alcance o la causa. |
| En implementación | Se está modificando el código. |
| Implementado | Terminado, probado y verificado. |
| Bloqueado | Necesita credenciales, un servicio externo o una decisión tuya. |
| Descartado | Solo si tú lo pides; queda la justificación. |

## Prioridades

- **Alta:** rompe una función existente o impide usar la app.
- **Media:** mejora importante de uso, claridad o estabilidad.
- **Baja:** detalle estético o idea futura.

## Registro de retroalimentación

| ID | Fecha | Área | Retroalimentación | Prioridad | Estado | Notas / evidencia |
|---|---|---|---|---|---|---|
| R-001 | 2026-12-03 | Alertas / TTS | Mostrar en el formulario de reglas la lista de variables TTS disponibles y un ejemplo de uso junto al campo **Valor**. | Media | Implementado | Bloque **B (Acción y contenido)** del formulario "Nueva regla": panel de variables (`{nickname}`, `{username}`, `{giftName}`, `{count}`, `{coins}`, `{comment}`, `{likes}`, `{months}`, `{followers}`, `{points}`) con chips insertables y ejemplo `{nickname} dice: {comment}`. Visible solo con la acción **Voz (TTS)**. |
| R-002 | 2026-12-03 | Alertas / TTS | Permitir elegir voz, velocidad y volumen en las reglas de tipo **Voz (TTS)** desde la interfaz. El contrato ya admite `voice`, `rate` y `volume`; el formulario actual solo envía el texto. | Media | Implementado | Bloque **C (Audio previo y opciones avanzadas)**: selector de **Voz** (voces del navegador/sistema + Piper si está disponible, con recarga al cambiar de idioma), **Velocidad** (`rate`), **Volumen** (`volume`) y **Tono** (`pitch`). Se guardan en el paso de la regla y se restauran al editar; las reglas antiguas sin estos campos usan defaults (1). |
| R-003 | 2026-12-07 | Alertas / Motor (Fase A) | Motor de reglas estilo Streamer.bot — Fase A: comandos de chat (`!comando`), cooldowns global+usuario, filtro de roles, contadores persistentes (`{count:clave}`) y acciones directas de OBS (cambiar escena, mostrar/ocultar fuentes), 100% retrocompatible. | Alta | Implementado | **Contratos**: `CounterStep` (op `increment/decrement/set/reset`, clave alfanumérica, valor optional) y `ObsStep` (`set_scene`, `toggle_source`, `set_source_visible` con `visible: true/false/"toggle"`) en `RuleStep`; `trigger.command` y `rule.allowedRoles` en reglas unificadas; `UnifiedUser.isFollower`; variables `{args}`, `{arg1}`, `{arg2}` y `{count:clave}`.<br>**Servidor**: `CounterStore` persistente en `<dataDir>/multichat/counters.json` (escritura atómica con debounce; `GET /api/multichat/counters`), `ObsClient.getSceneItems` + `setSceneItemVisible`, ejecución de pasos `obs` contra OBS WebSocket; con OBS desconectado se registra un aviso no bloqueante en el historial (`system` / `rule-warning`) y la regla sigue produciendo su acción. Cooldowns global+usuario ya existían (`cooldown`/`userCooldown`, equivalen a `cooldownGlobalSec`/`cooldownUserSec`) con auto-limpieza periódica de mapas. Los pasos `counter`/`obs` se ejecutan en el servidor y nunca llegan al reproductor.<br>**Dashboard**: en «Alertas y eventos» — campo **Comando** (con `{args}/{arg1}/{arg2}`), selector de **Roles permitidos** (Todos/Seguidores/Suscriptores/Moderadores/Broadcaster), acciones **Contador** (operación+clave+cantidad) y **Control de OBS** (acción, escena con sugerencias de OBS conectado o texto libre, fuente, visible on/off/toggle) y resumen/edición/puesta a prueba completos.<br>**Pruebas**: `evaluate.test.ts` +11 casos (args, contadores con orden de ejecución, clamp ≥0, reset, `{count}` propio), `MultichatHttp.test.ts` describe «Fase A rules API» (aceptación/rechazo de esquema, simulación sin persistir, flujo real con TikTok falso: acción visible solo `speak`, contadores persistidos y leídos tras reinicio, secuencia OBS `SetCurrentProgramScene`+`SetSceneItemEnabled` con socket simulado, aviso «OBS desconectado» en historial), `ObsClient.test.ts` (listar ítems y alternar fuente). Verdes en `bun run test` y `bun run test:node`; `bun run typecheck` sin errores. |
| R-004 | 2026-12-07 | Audio / Cola TTS + Soundboard (Fase B) | Cola TTS inteligente (FIFO cancelable) con filtros anti-spam y voz por plataforma, controles saltar/vaciar/silenciar en tiempo real, y Soundboard integrado con pads persistentes, endpoints de disparo y atajos globales en el escritorio. | Alta | Implementado | **Contratos** (`multichat.ts`): `TtsSettings` (`enabled`, `policy` {`maxChars` 20-600 default 180, `dedupeWindowSec` default 10, `ratePerUserSec` optional}, `profiles` por plataforma `tiktok/twitch/kick/youtube` con `voice/rate/pitch/volume`), sección `tts` en `MultichatSettings` + defaults (merge retrocompatible en `mergeSettings`); `TtsQueueState` (`pendingCount`, `speakingText?`, `muted`) expuesto en `MultichatStatus`; `overlay.control` ampliado a target `tts` y acciones `skip/clear/mute/unmute`; `TtsControlRequest`; mensaje WS `soundboard.play` (`padId`, `label`, `url`, `volume` 0-100); `SoundboardPad`/`SaveSoundboardPadRequest` (valida `mediaId` o `url`, shortcut F1-F12 o combos Ctrl/Alt/Shift, volumen 0-100).<br>**Servidor**: `tts/TtsQueue.ts` — cola FIFO pura con reloj inyectable: truncado limpio a palabra (`truncateToWords`), deduplicación de texto normalizado en ventana, enfriamiento por usuario, perfiles de voz que solo rellenan campos que el paso no fija, duración estimada por palabras/`rate` para el pacing, `skip`/`clear`/`mute`/`unmute` que avisan al overlay vía `overlay.control` (target `tts`) y publican estado en `status.tts`. `MultichatService` enruta los pasos `speak` por la cola (con `tts.enabled=false` se emiten directo, comportamiento clásico); el resto de pasos se emiten al instante. `multichat/soundboard.ts` — `SoundboardStore` persistente en `<dataDir>/multichat/soundboard.json` (escritura atómica, máximo 64 pads). Nuevas rutas: `PUT /api/multichat/settings/tts`, `POST /api/tts/control`, `GET/POST /api/soundboard`, `DELETE /api/soundboard/:id`, `POST /api/soundboard/:id/play` (resuelve `mediaId` contra MediaStore y emite `soundboard.play` por el hub a todos los WS); `MultichatHub` gana `setTtsState`/`onSoundboard`/`emitSoundboard`. `sanitizeTtsNickname` intacto.<br>**Overlays**: `actions.html` reproduce `soundboard.play` (volumen 0-100→0-1, gate del master de audio) y reacciona a `overlay.control`/`tts` (skip interrumpe la locución; clear/mute vacían la cola local; unmute reanuda). `alerts.html` sin cambios funcionales (ignora targets que no son `alerts`).<br>**Dashboard** (`multichat.{html,js,css}`): subpanel «Audio y TTS» en Alertas — badge de cola en vivo (vía `status.tts` por WS), botones Saltar/Limpiar/Silenciar-Reanudar (`POST /api/tts/control`), texto hablando en curso, formulario de política (`maxChars`/`dedupe`/`rate por usuario`), perfiles de voz por plataforma (kick/youtube marcados como reservados) y cuadrícula de Soundboard con CRUD de pads (etiqueta, categoría, color, audio subido de `/api/media` o URL, volumen, atajo capturado por teclado), prueba con un clic, flash del pad al sonar (evento WS) y disparo por atajo también en el dashboard.<br>**Escritorio**: los atajos globales de los pads se registran ahora en el shell Tauri (`apps/tauri-desktop/src-tauri/src/shortcuts.rs`, atajos globales de Rust); la versión Electron original (`globalShortcut`) se retiró con `apps/desktop`. Recarga periódica del mapa de pads, tolera teclas ocupadas o inválidas, y libera todo al salir.<br>**Pruebas**: `TtsQueue.test.ts` (11 casos: FIFO/pacing, truncado por palabras, dedupe activo/inactivo, rate por usuario, skip, clear, mute/unmute idempotente, perfiles fill-only-missing, estados y dispose), `MultichatHttp.test.ts` +3 describes (defaults+merge de settings tts y endpoints de control, flujo real con cola y deduplicación vía TikTok falso, CRUD+play+persistencia del soundboard sobre WS), `contracts.test.ts` +5 casos (defaults, `TtsControlRequest`, overlay control tts, `soundboard.play`, validaciones de pad/shortcut/url). Verdes en `bun run test` y `bun run test:node`; `bun run typecheck` sin errores. |
| R-005 | 2026-12-07 | Interactividad (Fase C) | Encuestas por chat, Ruleta de premios/castigos y Tienda de Canjes conectada a los puntos, con overlays OBS personalizables desde el editor integrado. | Alta | Implementado | Ver nota de la Fase C más abajo. |
| R-006 | 2026-12-07 | Multiplataforma + Respaldo (Fase D) | Conectores nativos y ligeros de **Kick** (API pública + Pusher WS) y **YouTube Live Chat** (InnerTube polling) alimentando el hub unificado con aislamiento total de fallos, más **Respaldo/Restauración portátil en `.zip`** de toda la configuración, audios y datos del canal. | Alta | Implementado | Ver nota de la Fase D más abajo. |

> Añade nuevas filas debajo de la última. Si una entrada necesita capturas, logs o pasos concretos, se guardan en la columna de notas o en un archivo aparte dentro de `docs/`.

## Nota de la Fase C — Encuestas, Ruleta y Tienda de Canjes (R-005)

**Contratos** (`packages/contracts/src/multichat.ts`, aditivo — `MULTICHAT_PROTOCOL_VERSION` sigue en 1):

- Mensajes WS nuevos: `poll.update` (`PollState` o `null`) y `wheel.spin` (`WheelSpin` con `spinId`, `winnerId`, `winnerIndex`, `angleDeg`, `durationMs`, snapshot de `segments` y `platform?`).
- Esquemas HTTP: `CreatePollRequest` (pregunta 1-200, 2-6 opciones con `key` corta opcional y `label`, `durationSec` 0-3600), `SaveWheelRequest` (≤24 segmentos `label/weight/color` con `id?`, `ruleId?`, `tts?`), `ChannelReward`/`SaveRewardRequest` (título, coste, `command`/`keyword`, `cooldownSec`, `enabled`, `soundboardId?`, `ttsTemplate?`, `spinWheel?`), `RedeemRewardRequest`, `RewardRedemption`, `RewardShopState`.
- `PointsStore` gana `debit(username, userId, amount)`: comprueba saldo y descuenta **atómicamente** bajo el lock del tablero (`debited` / `insufficient` / `unknown-user`); nunca deja puntos negativos ni toca el tablero si no alcanza.

**Servidor** (`packages/server/src/multichat/`):

- `poll.ts` — `PollManager` en memoria: crear/reemplazar encuesta, votación por chat (texto exacto de la clave, `poll X` o `!poll X`, insensible a mayúsculas; un voto por usuario, re-votar cambia el voto), auto-cierre por `durationSec` con reloj/timers inyectables, broadcast con throttle de 250 ms y anuncio del ganador al historial (evento `system` `poll-result` + TTS).
- `wheel.ts` — `WheelStore` persistente en `<dataDir>/multichat/wheel.json` + `WheelManager`: guardado de segmentos (≤24, ids auto), giro **ponderado en el servidor** con ángulo final determinista (`angleDeg` dentro del arco del ganador) para que todas las instancias del overlay sincronicen, y ejecución de la acción del segmento (TTS del segmento y `ruleId` vía motor de reglas unificado) al terminar la animación.
- `rewards.ts` — `RewardStore` persistente en `<dataDir>/multichat/rewards.json` (recompensas + historial de canjes, tope 200) + `RewardManager`: cooldown por recompensa y usuario derivado del historial, match de chat con `!canjear/!redeem/!canje <título|keyword>` o `!<command>`, descuento atómico vía `PointsStore.debit` y efectos opcionales (plantilla TTS con `{nickname}/{title}/{cost}/{points}`, pad de soundboard, giro de ruleta). Sin puntos configurados o tablero ausente, el canje se deniega con aviso en el historial.
- `MultichatHub` emite `onPoll`/`onWheel`; `MultichatService` engancha `handleInteractivity` al flujo de chat de TikTok y Twitch, expone los 12 métodos de poll/wheel/rewards y libera los timers de encuestas y ruleta al cerrar el servicio.
- Rutas REST nuevas en `packages/server/src/http.ts`: `GET/POST/DELETE /api/poll`, `POST /api/poll/close`, `GET/PUT /api/wheel`, `POST /api/wheel/spin`, `GET/POST /api/rewards`, `DELETE /api/rewards/:id`, `POST /api/rewards/:id/redeem` (canje manual/prueba). El WS `/ws/multichat` reenvía `poll.update` y `wheel.spin` a todos los clientes.

**Overlays** (`examples/overlays/overlays/`):

- `poll.html` (nuevo): barras animadas con porcentaje, votos y countdown; se oculta limpio sin encuesta activa; opciones `?demo=1`, `theme`, `accent`, `width`, `hideAfter`.
- `wheel.html` (reescrito server-driven): ruleta canvas con desaceleración (`easeOutQuart` hacia `angleDeg`), banner de resultado y auto-ocultado; segmentos desde `GET /api/wheel` + `wheel.spin` por WS; opciones `?demo=1`, `size`, `turns`, `hold`, `label`.
- `poll` y `wheel` entran en la whitelist de overlays personalizables (`overlayOverrides.ts`), con sus entradas en el catálogo (`overlays.html`), README y sección OBS del dashboard (URL, preview y editor de código igual que Chat/Alertas/Objetivo/Ranking).

**Dashboard** (`examples/overlays/multichat.{html,js,css}`): nueva pestaña **Interactividad** con panel de Encuestas (crear con 2-6 opciones y claves, cerrar, limpiar, estado en vivo), Ruleta (editor de segmentos con peso/color, guardar, girar) y Tienda (CRUD de recompensas con comando/keyword/cooldown/TTS/soundboard/giro, prueba de canje manual e historial).

**Pruebas**: `poll.test.ts` (claves, unicidad y re-voto, throttle, auto-cierre, ganador/empate/anuncio, clear), `wheel.test.ts` (persistencia en disco, tope de segmentos, giro ponderado determinista con generador inyectable, sincronía del broadcast, temporización de la acción, dispose), `rewards.test.ts` (normalización/títulos duplicados, match de chat, descuento atómico y saldo, insufficient/unknown-user/no-board, cooldown persistido entre instancias), extensión de `overlayOverrides.test.ts` (whitelist de 6 overlays) y describe «Fase C interactivity» en `MultichatHttp.test.ts` (ciclo de encuesta REST+WS con votos por chat falso, ruleta persistente entre reinicios con `wheel.spin` por WS, tienda CRUD + canje manual con puntos siembra + canje por chat con cooldown). Verdes en `bun run test` y `bun run test:node`; `bun run typecheck` sin errores.

## Nota de la Fase D — Conectores Kick/YouTube y respaldo `.zip` (R-006)

**Contratos** (`packages/contracts/src/multichat.ts`, aditivo — `MULTICHAT_PROTOCOL_VERSION` sigue en 1):

- `Platform` ahora es `"tiktok" | "twitch" | "kick" | "youtube"`; `MultichatStatus` expone `kick` y `youtube` (`PlatformStatus`) junto a los existentes.
- Secciones de ajustes `KickSettings` (`enabled`, `channel`, `autoConnect`) y `YouTubeSettings` (`enabled`, `source`, `autoConnect`) en `MultichatSettings` + defaults, con merge retrocompatible en `mergeSettings` (un archivo `settings.json` antiguo sigue siendo válido).
- `SaveKickSettingsRequest` / `SaveYouTubeSettingsRequest`. Los metadatos de usuario (`isModerator`, `isSubscriber`, `isBroadcaster`, `isVip`) ya eran comunes; ambos conectores los rellenan.

**Conectores** (`packages/server/src/multichat/connectors/`, solo lectura, sin dependencias ni navegador):

- `KickConnector.ts` — resuelve el canal público vía `https://kick.com/api/v2/channels/<slug>` (User-Agent estándar; 403/429 reportan «Kick bloqueó la búsqueda del canal» y reintentan) y se conecta al WebSocket Pusher de Kick (`wss://ws-us2.pusher.com/app/32cbd69e4b950bf97679…`) suscribiéndose a `chatrooms.<chatroomId>.v2`. Normaliza `App\Events\ChatMessageEvent` (texto con tokens `[emote:id:name]` a fragmentos `emote`, array de partes, badges/roles moderator/subscriber/vip/broadcaster, mensajes de sistema cuando `sender_type != "user"`), `App\Events\SubEvent` → `subscribe` y `App\Events\GiftEvent`/`KicksEvent` → `gift`. Backoff exponencial (1 s → 30 s), `pusher:ping→pong`, desconexión limpia y ciclo de vida idéntico al resto (`connect`/`disconnect`/`dispose`/`status`).
- `YouTubeConnector.ts` — acepta `videoId`, URL de directo (`watch?v=`, `youtu.be/`, `/live/`, `/shorts/`, `live_chat?v=`) o `@handle/live`; extrae `INNERTUBE_API_KEY` y la `continuation` inicial del HTML público de `/live_chat` y hace polling ligero de `/youtubei/v1/live_chat/get_live_chat` respetando el `timeoutMs` que devuelve YouTube (clamp 1–30 s). Normaliza `liveChatTextMessageRenderer` → `chat`, `liveChatPaidMessageRenderer`/`liveChatPaidStickerRenderer` → `gift` (Super Chat/Super Sticker con importe parseado) y `liveChatMembershipItemRenderer` → `subscribe`, con roles por badges (MODERATOR/OWNER/membership), deduplicación de ediciones (`baseId#n`) y detección de chat terminado (`invalidContinuation`, 404/410 reabren la sesión).
- **Aislamiento:** cualquier fallo (red, bloqueo, cambio de esquema, chat expirado) queda solo en el `PlatformStatus` del conector (`error` + `reconnectAttempts` + reintento con backoff); nunca afecta a TikTok, Twitch ni al resto del servidor. `MultichatHub` generaliza los estados a un mapa de las cuatro plataformas y `MultichatService` enruta los eventos de Kick/YouTube por el mismo `connectorEventHandler` (hub → historial → reglas → interactividad) que Twitch.

**Respaldo portátil** (`packages/server/src/multichat/backup.ts`, 100% nativo Bun/Node — `node:zlib`, sin binarios ni dependencias):

- `GET /api/backup/export` → `tiklive-backup-YYYY-MM-DD.zip` (deflate/STORE compatible con el Explorer de Windows y `unzip`) con `manifest.json` (versión de esquema, fecha, conteos por sección) y todo `<dataDir>`: `rules.json`, `multichat/` (settings, rules, counters, soundboard, wheel, rewards), `media/` (index + audios/imágenes subidos), `points/` y `custom-overlays/`, excluyendo temporales `*.tmp`.
- `POST /api/backup/import` (binario `application/zip`, tope 64 MB) — valida `manifest.json` (app/versión), **anti Zip Slip** (rechaza rutas absolutas, con unidad, `..` y extensiones o ubicaciones no permitidas), verifica CRC de cada entrada, crea la copia de seguridad automática en `<dataDir>/.backup-pre-import/` (conserva 3), escribe de forma atómica (tmp+rename) con **rollback** desde esa copia si algo falla, y recarga en caliente los stores vivos (`settings`, `rules`, `counters`, `soundboard`, `wheel`, `rewards`, `points`, `media`; los overlays personalizados se releen por petición).
- Nuevos `reload()` en todos los stores y servicios de datos; `MultichatService.reloadFromDisk` los sincroniza tras importar.

**Rutas HTTP**: `PUT /api/multichat/settings/kick`, `PUT /api/multichat/settings/youtube`, `POST /api/multichat/connectors/:platform/connect|disconnect` (`kick`/`youtube`; 404 para las demás, que mantienen sus rutas propias), `GET /api/backup/export`, `POST /api/backup/import`. `GET /api/multichat/status` ya incluye `kick` y `youtube`.

**Dashboard** (`examples/overlays/multichat.{html,js,css}`): tarjetas de **Kick** (campo Canal/Slug) y **YouTube Live** (campo URL o ID del directo) en Inicio con conectar/desconectar y estado en vivo, píldoras en la cabecera, filtros y simulador con las dos plataformas nuevas, formularios de conexión en «Configuración → Cuentas», y panel **«Respaldo y restauración»** en «Configuración → Almacenamiento» con **Exportar respaldo (.zip)** (descarga directa) e **Importar respaldo (.zip)** (selector de archivo, confirmación explícita y feedback del número de elementos restaurados y de la copia previa).

**Pruebas**: `KickConnector.test.ts` (chatroom wrappers, contenido con emotes, roles/badges, frames Pusher —string JSON, wrapper `pusher.data`, sender no-user, sub/gift— y ciclo completo resolver→suscribir→evento→ping/pong→caída→reintento→desconexión con 403 y canal inexistente), `YouTubeConnector.test.ts` (resolución de id/URL/handle, extracción de key/continuation, mensajes/Super Chat/miembros/ediciones, `timeoutMs`/`invalidContinuation` y ciclo bootstrap→polling→expirado→fin con fetch y timers falsos), `backup.test.ts` (roundtrip zip, detección de CRC corrupto, validación de rutas zip-slip, whitelist de secciones, export con conteos y exclusión de temporales, import con snapshot, límite de 3 copias y recarga en caliente del store de ajustes) y describe «Fase D connectors and backup» en `MultichatHttp.test.ts` (status/settings de kick/youtube, validaciones 400, plataforma desconocida 404, export→import real del `.zip` con hot reload y rechazo de zips maliciosos). Verdes en `bun run test` y `bun run test:node`; `bun run typecheck` sin errores.

## Referencia: variables TTS

Estas variables se sustituyen en el campo **Valor** de una acción **Voz (TTS)**:

| Variable | Contenido |
|---|---|
| `{nickname}` | Nombre visible del usuario. |
| `{username}` | Usuario de la plataforma, sin `@`. |
| `{giftName}` | Nombre del regalo, cuando el evento es un regalo. |
| `{count}` | Cantidad del evento (regalos, bits, raids, etc.). |
| `{coins}` | Monedas o diamonds totales del regalo. |
| `{comment}` | Texto del mensaje de chat, bits, resub o pregunta. |
| `{likes}` | Cantidad de likes del evento. |
| `{months}` | Meses de suscripción. |
| `{followers}` | Reservado para futuras integraciones; en las reglas unificadas de Twitch se sustituye por vacío. |
| `{points}` | Puntos del espectador, cuando la regla los resuelve (integración de puntos). |
| `{args}` | En comandos (`!comando`): todo el texto después del comando. Vacío si el mensaje no es el comando de la regla. |
| `{arg1}` | Primer argumento del comando (primera palabra tras `!comando`). |
| `{arg2}` | Segundo argumento del comando. |
| `{count:clave}` | Valor del contador persistente `clave` (paso **Contador**). Se actualiza en orden: los pasos anteriores al texto ven el valor ya aplicado. |

Notas de la Fase A (motor estilo Streamer.bot):

- Si una regla tiene un paso **Contador** con clave `K`, su `{count}` lee el valor de `K` (sobrescribe el conteo del evento); sin paso contador, `{count}` sigue siendo la cantidad del evento (regalos, bits, raids…) — retrocompatible.
- Los contadores se guardan en `<dataDir>/multichat/counters.json` y comparten espacio entre el motor TikTok y las reglas unificadas. Nunca bajan de 0; `reset` borra la clave.
- `trigger.command` casa la primera palabra del mensaje ignorando mayúsculas y el `!` inicial (campo `misil` = `!` + `misil`).
- `allowedRoles` vacío o con «Todos» = sin filtro; con varios roles basta con que el usuario tenga uno (OR). «Seguidores» solo se puede evaluar cuando la plataforma lo informa (TikTok lo reporta; el chat anónimo de Twitch no siempre).
- Los pasos **Control de OBS** se ejecutan en el servidor contra OBS WebSocket (pestaña OBS conectada). Si OBS está desconectado o rechaza la acción, queda un aviso en el historial y la regla termina normalmente.
- **Fases siguientes:** ninguna — la expansión todo-en-uno quedó completa (A — motor de reglas, B — cola TTS + Soundboard, C — Encuestas, Ruleta y Tienda de Canjes y D — Kick/YouTube + backup `.zip` están implementadas).

Ejemplo para leer cada mensaje de Twitch:

```text
{nickname} dice: {comment}
```

Notas de la versión actual:

- Las reglas unificadas se evalúan sobre eventos de **Twitch, TikTok, Kick y YouTube** (los pasos de comando, roles, contador y OBS de la Fase A funcionan en las cuatro plataformas). Las reglas de TikTok del editor clásico siguen disponibles.
- El formulario de reglas expone selector de **Voz** (navegador/sistema y Piper cuando está disponible), **Velocidad**, **Volumen** y **Tono** para la acción **Voz (TTS)**; los valores se persisten en la regla.
- El reproductor oculto del escritorio debe tener el audio activado y el volumen subido en el panel clásico.
- Los mensajes largos están limitados a 300 caracteres por el contrato del paso de voz.

## Historial del documento

| Fecha | Cambio |
|---|---|
| 2026-12-03 | Creación del documento y registro inicial de R-001 y R-002. |
| 2026-12-06 | R-001 y R-002 marcados como **Implementado**. Refactor visual del panel multichat (bloqueos A/B/C del formulario de reglas, espaciado uniforme en Inicio, Alertas, OBS Studio y Puntos), subida de audio al sonido previo vía `POST /api/media` y panel OBS Studio unificado con vista previa 1920×1080, parámetros por overlay, Copiar URL / Abrir / Personalizar y eventos de prueba. |
| 2026-12-07 | **Fase A del motor de reglas (R-003) implementada**: comandos `!comando` con `{args}/{arg1}/{arg2}`, filtro de roles (`allowedRoles`), contadores persistentes (`CounterStep` + `{count:clave}`, archivo `counters.json`), acciones directas de OBS (`ObsStep`: `set_scene`/`toggle_source`/`set_source_visible`) con aviso no bloqueante si OBS está desconectado, y UI completa en «Alertas y eventos». También estabilizado el test de flush de puntos bajo carga (sondeo con deadline real). Próximas fases: B (cola TTS + Soundboard), C (Encuestas, Ruleta, Tienda de Puntos), D (Kick/YouTube + backup `.zip`). |
| 2026-12-07 | **Fase B de audio (R-004) implementada**: cola TTS FIFO cancelable en el servidor (`TtsQueue` con `maxChars`, `dedupeWindowSec`, `ratePerUserSec` y perfiles de voz por plataforma), controles en tiempo real Saltar/Limpiar/Silenciar (`POST /api/tts/control`, estado en `status.tts`, señal `overlay.control` target `tts` que además interrumpe el overlay `actions.html`), Soundboard persistente (`soundboard.json`, `GET/POST/DELETE /api/soundboard`, `POST /api/soundboard/:id/play` → evento WS `soundboard.play`), subpanel «Audio y TTS» en el dashboard y atajos globales `globalShortcut` en la app de escritorio. Próximas fases: C (Encuestas, Ruleta, Tienda de Puntos), D (Kick/YouTube + backup `.zip`). |
| 2026-12-07 | **Fase C de interactividad (R-005) implementada**: encuestas por chat (`PollManager` en memoria, rutas `/api/poll*`, mensaje WS `poll.update`, overlay `poll.html`), ruleta de premios/castigos server-driven (`WheelManager` + `wheel.json`, giro ponderado con ángulo determinista sincronizado, rutas `/api/wheel*`, mensaje WS `wheel.spin`, overlay `wheel.html` reescrito) y tienda de canjes con descuento atómico de puntos (`RewardManager` + `rewards.json`, `PointsStore.debit`, comandos `!canjear`/`!redeem`/`!<command>`, rutas `/api/rewards*`), pestaña «Interactividad» en el dashboard y `poll`/`wheel` en la whitelist de overlays personalizables (editor de código integrado). Próximas fases: D (Kick/YouTube + backup `.zip`). |
| 2026-12-07 | **Fase D multiplataforma + respaldo (R-006) implementada — expansión todo-en-uno completa**: conectores nativos ligeros de Kick (`KickConnector`: API pública de canales + Pusher WS `chatrooms.<id>.v2`, chat/emotes/suscripciones/regalos, backoff exponencial) y de YouTube Live Chat (`YouTubeConnector`: `videoId`/URL/`@handle/live`, INNERTUBE_API_KEY + polling `get_live_chat` respetando `timeoutMs`, mensajes/Super Chat/miembros) con aislamiento total de fallos en su `PlatformStatus`; `Platform`/`MultichatStatus`/ajustes extendidos a cuatro plataformas; **respaldo portátil `.zip`** (`GET /api/backup/export`, `POST /api/backup/import` con `manifest.json`, anti Zip Slip, verificación CRC, snapshot `.backup-pre-import/` con rollback y recarga en caliente de todos los stores, 100% nativo `node:zlib`); rutas de control `POST /api/multichat/connectors/:platform/connect|disconnect` y `PUT /api/multichat/settings/kick|youtube`; tarjetas Kick/YouTube y panel «Respaldo y restauración» en el dashboard. Pruebas `KickConnector.test.ts`, `YouTubeConnector.test.ts`, `backup.test.ts` y describe «Fase D connectors and backup» en `MultichatHttp.test.ts`; verdes en `bun run test` y `bun run test:node`, `bun run typecheck` sin errores. |
