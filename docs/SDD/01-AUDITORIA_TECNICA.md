# Auditoría técnica y arquitectura SDD — Creador de reglas y refinamiento visual

> **Rama:** `feature/sdd-rules-and-visual-refinement`  
> **Fecha:** 2026-12-03  
> **Base:** `talkaboutdesign/tiklive` v0.6.0 (`a290dd4`) + integración TikLive Multichat

---

## 1. Estado actual comprobado del sistema

TikLive Multichat es un monorepo Bun + TypeScript 7 + Effect 4.0.2 que extiende `tiklive` de forma aditiva sin alterar el motor original de TikTok LIVE (`packages/core`, `SessionManager`, `RuleEngine`, `PointsStore` ni las rutas `/api/sessions/*` y `/ws`).

### 1.1 Mapa de componentes relevantes

| Capa                    | Ruta principal                                                                                                             | Responsabilidad                                                                                                                                                                                                                  |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contratos               | `packages/contracts/src/multichat.ts`                                                                                      | `UnifiedEvent` (17 variantes de tipo en la unión), `ConnectionState`, protocolos `/ws/multichat`, `UnifiedRuleSet`, `SimulateEventRequest`/`Result`, `EVENT_CATALOG`, `EVENT_CATALOG_PARAMETERS`, `EVENT_CATALOG_AMOUNT_LABELS`. |
| Contratos de pasos      | `packages/contracts/src/rules.ts`                                                                                          | `RuleStep`: `sound`, `media`, `speak` (con `voice`, `rate`, `pitch`, `volume`), `obsScene`, `webhook`.                                                                                                                           |
| Servidor HTTP/WS        | `packages/server/src/http.ts`                                                                                              | Rutas aditivas bajo `/api/multichat/*` y WebSocket `/ws/multichat` protegidas con `guarded()` (Host, Origin y token opcional).                                                                                                   |
| Orquestación            | `packages/server/src/multichat/MultichatService.ts`                                                                        | Observa `SessionManager` (TikTok) y gestiona `TwitchClient`, `ObsClient`, `MultichatHub`, evaluación de reglas unificadas y simulador local.                                                                                     |
| Hub en memoria          | `packages/server/src/multichat/MultichatHub.ts`                                                                            | Historial acotado (50–5000 eventos), deduplicación por `id` compuesto (ventana de 10 000 IDs), rechazo de eventos con más de 5 min de atraso, batching de eventos cada 50 ms y estado independiente por plataforma/OBS.          |
| Almacenamiento          | `packages/server/src/multichat/store.ts`                                                                                   | Persistencia atómica (`writeJson` vía `.tmp` + `rename`) de `multichat/settings.json` y `multichat/rules.json`, con respaldo `.invalid-<ts>` y migración automática de reglas heredadas.                                         |
| Adaptadores             | `packages/server/src/multichat/normalizeTikTok.ts`, `packages/server/src/twitch/*`, `packages/server/src/obs/ObsClient.ts` | Normalización sin pérdida (`source` intacto), OAuth Device Code + EventSub + Helix de Twitch, y OBS WebSocket v5.                                                                                                                |
| Interfaz Multichat      | `examples/overlays/multichat.html`, `examples/overlays/app/multichat.js`, `examples/overlays/app/multichat.css`            | Panel en 7 vistas (`inicio`, `chat`, `alertas`, `obs`, `stats`, `points`, `config`) sin build step ni frameworks externos.                                                                                                       |
| Reproductor de acciones | `examples/overlays/overlays/actions.html`                                                                                  | Consume `/ws` (TikTok clásico) y `/ws/multichat?subscribe=1&platforms=twitch&replay=0` (reglas unificadas de Twitch), ejecutando `pitch`, `rate`, `volume` y `voice`.                                                            |
| Escritorio              | `apps/desktop/src/main.ts`, `apps/desktop/src/migrate.ts`, `apps/desktop/src/secrets.ts`                                   | Cifrado DPAPI/safeStorage, migración única desde `%APPDATA%\tiklive` (`points`, `media`, `rules.json`) y puente `openExternal`.                                                                                                  |

---

## 2. Arquitectura: rutas, contratos y motor

### 2.1 Superficie HTTP y WebSocket de Multichat

Todas las rutas nuevas viven en `packages/server/src/http.ts` y reutilizan la comprobación `guarded(...)`:

| Método y ruta                                        | Contrato / Payload                                     | Comportamiento                                                                                                                                           |
| ---------------------------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/multichat/status`                          | `MultichatStatus`                                      | Devuelve estado de `tiktok`, `twitch`, `obs` y `serverTime`.                                                                                             |
| `GET /api/multichat/event-catalog`                   | `{ version, events, parameters, amountLabels }`        | Fuente única de verdad para los 16 eventos configurables, sus parámetros y etiquetas de unidades.                                                        |
| `GET /api/multichat/settings`                        | `MultichatSettings`                                    | Devuelve configuración actual (`tiktok`, `twitch`, `chat`, `obs`).                                                                                       |
| `PUT /api/multichat/settings/twitch`                 | `SaveTwitchSettingsRequest`                            | Valida `clientId` (≤64), `channel` (≤64), `enabled`, `autoConnect`; reconstruye y reconecta `TwitchClient` si aplica.                                    |
| `PUT /api/multichat/settings/chat`                   | `SaveChatSettingsRequest`                              | Valida `historyLimit` (100–5000) y flags de visualización del chat.                                                                                      |
| `PUT /api/multichat/settings/obs`                    | `SaveObsSettingsRequest`                               | Valida URL `ws://` o `wss://`; guarda o limpia contraseña en `SecretStorage`, nunca en JSON.                                                             |
| `POST /api/multichat/tiktok` / `DELETE`              | `ConnectTikTokRequest`                                 | Inicia o detiene la observación en `SessionManager` sin crear conexión duplicada.                                                                        |
| `POST /api/multichat/twitch` / `DELETE`              | —                                                      | Conecta o desconecta EventSub de Twitch.                                                                                                                 |
| `GET` / `POST` / `DELETE /api/multichat/twitch/auth` | `TwitchAuthState` / `DeviceAuthStart`                  | Estado OAuth, inicio de Device Code Flow o cierre de sesión.                                                                                             |
| `POST /api/multichat/twitch/messages`                | `SendTwitchMessageRequest` → `SendTwitchMessageResult` | Envía mensaje por Helix (1–500 caracteres) únicamente a Twitch.                                                                                          |
| `POST` / `DELETE /api/multichat/obs`                 | `{ ok, status }`                                       | Conecta o desconecta `ObsClient` (WebSocket v5).                                                                                                         |
| `GET` / `POST /api/multichat/obs/scenes`             | `string[]` / `{ scene }` → `{ ok, status }`            | Lista escenas o cambia la escena activa devolviendo el estado actualizado.                                                                               |
| `GET` / `PUT /api/multichat/rules`                   | `UnifiedRuleSet` / `SaveUnifiedRulesRequest`           | Control optimista de concurrencia por `revision` (409 en conflicto) y rechazo de `id` duplicados (400).                                                  |
| `GET /api/multichat/history?limit=N`                 | `{ events, status }`                                   | Historial real en memoria (`limit` de 1 a 1000, por defecto 100).                                                                                        |
| `POST /api/multichat/simulate`                       | `SimulateEventRequest` → `SimulateEventResult`         | Evalúa un evento sintético marcado con `simulated: true` sin escribir en `MultichatHub`, puntos ni estadísticas reales.                                  |
| `WS /ws/multichat`                                   | `MultichatClientMessage` / `MultichatServerMessage`    | Protocolo v1 (`hello`, `snapshot`, `events`, `status` con debounce de 200 ms, `action`, `error`). Soporta `?subscribe=1&types=...&platforms=...&replay=0 | 1`. |

### 2.2 Motor de reglas unificadas (`MultichatService.ts`)

El flujo de evaluación (`evaluateRules`) opera sobre cada evento normalizado en `MultichatService.ts` (líneas 219–308):

1. **Filtrado inicial:** verifica `rule.id` (si `evaluation.ruleId` está presente en pruebas por regla), `rule.enabled`, `rule.platforms` y `trigger.types`.
2. **Guardia de compatibilidad semántica (`EVENT_COMPATIBILITY`):**
   - `compatibility === "tiktok"` → solo permite `event.platform === "tiktok"`.
   - `compatibility === "twitch"` → solo permite `event.platform === "twitch"`.
   - `compatibility === "both-specific"` (caso `subscribe`) → exige `rule.platforms.includes(event.platform)`; una lista vacía `platforms: []` **nunca** se evalúa en ambas plataformas.
3. **Condiciones de usuario y texto:** `moderatorsOnly`, `keyword` (subcadena sin distinción de mayúsculas sobre `chat.message.text`, `bits.message`, `resubscribe.message` o `question.question`), `minLength`/`maxLength` (caracteres) y `minWords`/`maxWords` (palabras separadas por espacios).
4. **Condiciones numéricas y específicas:**
   - `minAmount`/`maxAmount` evalúan `amountOf(event)`: `gift.totalCoins` (diamantes), `giftSubscribe.count`, `bits.bits`, `raid.viewers`, `subscribe.months`, `resubscribe.months`, `like.count` o `viewers.viewers`.
   - `minCount`/`maxCount` evalúan cantidad discreta (`gift.count` o `giftSubscribe.count`).
   - `giftName` (subcadena case-insensitive en `gift.name`), `username` (igualdad case-insensitive ignorando `@` inicial) y `tier` (igualdad exacta en `event.tier`).
5. **Enfriamientos (`cooldown` global y `userCooldown`):** solo se leen y actualizan cuando `simulate === false`. En simulación no se consumen ni bloquean cooldowns reales.
6. **Renderizado y despacho:** sustituye variables (`{nickname}`, `{username}`, `{giftName}`, `{count}`, `{coins}`, `{comment}`, `{message}`, `{bits}`, `{viewers}`, `{tier}`, `{likes}`, `{months}`, `{followers}`, `{points}`). Si `simulate === false`:
   - `obsScene` llama a `obs.setScene(...)` en el servidor.
   - `webhook` ejecuta `fetch` con timeout de 5 segundos.
   - El resto de pasos (`sound`, `media`, `speak`) se emiten por `hub.emitAction(...)` hacia `/ws/multichat`.

---

## 3. Problemas detectados en la línea base

Durante la auditoría técnica previa a esta rama se identificaron los siguientes fallos y carencias:

1. **Reglas genéricas y semánticamente ambiguas:** la interfaz mostraba filtros planos («Cantidad mínima», «Palabra clave») sin indicar si el evento pertenecía a TikTok, Twitch o ambas plataformas, ni qué unidad aplicaba (diamantes vs bits vs espectadores vs meses).
2. **Riesgo de doble o falsa evaluación en `platforms: []`:** reglas antiguas con `platforms: []` creadas cuando solo se evaluaba Twitch podían dispararse inesperadamente en TikTok (especialmente `subscribe`, donde TikTok solo reporta `months` y Twitch reporta `tier` y `months`).
3. **Ausencia de catálogo centralizado:** el cliente duplicaba listas parciales de eventos y etiquetas sin sincronía garantizada con el servidor.
4. **Falta de filtros avanzados en contratos y motor:** faltaban `minLength`, `maxLength`, `minWords`, `maxWords`, `minCount`, `maxCount`, `tier`, `giftName` y la propiedad `pitch` en `SpeakStep`.
5. **Sin simulador ni prueba individual de reglas:** no existía `POST /api/multichat/simulate` ni un modo aislado para probar reglas y eventos en local sin afectar historial real, estadísticas ni cooldowns.
6. **Estados de conexión incompletos y TTS limitado:** faltaban estados `initializing`, `authenticating` y `disabled`, selector de voces del sistema, control de tono (`pitch`) y vista previa de voz.
7. **Desincronización de OBS y ranking rígido:** el cambio de escena dependía de una recarga secundaria y el ranking estaba acotado a 50 filas sin búsqueda ni expansión progresiva.

---

## 4. Cambios realizados en esta rama

1. **Catálogo único en contratos (`packages/contracts/src/multichat.ts`):** se incorporaron `EVENT_CATALOG` (16 eventos), `EVENT_CATALOG_PARAMETERS` (13 parámetros tipados) y `EVENT_CATALOG_AMOUNT_LABELS` (etiquetas y unidades por evento), expuestos mediante `GET /api/multichat/event-catalog`.
2. **Extensión de contratos de reglas y estado:**
   - `UnifiedRuleTrigger` ampliado con `minLength`, `maxLength`, `minWords`, `maxWords`, `minAmount`, `maxAmount`, `minCount`, `maxCount`, `tier` y `giftName`.
   - `SpeakStep` (`packages/contracts/src/rules.ts`) ampliado con `pitch` (0–2) y soportado en `examples/overlays/overlays/actions.html`.
   - `ConnectionState` ampliado con `initializing`, `authenticating` y `disabled`.
   - Contratos del simulador (`SimulateEventRequest`, `SimulatedAction`, `SimulateEventResult`) y marca `simulated?: boolean` en `UnifiedEvent`.
3. **Migración y evaluación segura (`store.ts` y `MultichatService.ts`):**
   - `migrateRules()` en `UnifiedRulesStore` fija automáticamente la plataforma de reglas heredadas de un solo tipo con `platforms: []` cuando no son `shared` (incluyendo `subscribe` → `["twitch"]`) y aumenta la `revision`.
   - `evaluateRules()` evalúa ahora eventos de TikTok y Twitch respetando `EVENT_COMPATIBILITY` y aislando las simulaciones.
4. **Creador de reglas dinámico, simulador y refinamiento visual (`multichat.html`, `multichat.js`, `multichat.css`):**
   - Formulario dinámico conducido por `/api/multichat/event-catalog` con avisos de compatibilidad, unidades explícitas, plantillas instalables, prueba por regla, historial de ejecuciones con badge `PRUEBA`, selector/vista previa de voz TTS, banner «MODO DE PRUEBA» y controles inline de guardado.
5. **Nota sobre alcance de evaluación TikTok en producción:** `MultichatService.ts` evalúa `evaluateRules(normalized)` tanto para eventos de Twitch como para eventos de TikTok recibidos desde `SessionManager`, mientras que las reglas clásicas de `/actions.html` siguen ejecutándose en `RuleEngine` (`packages/server/src/rules/RuleEngine.ts`) sobre un almacén separado (`rules.json` vs `multichat/rules.json`). Para no duplicar alertas de TikTok, las reglas antiguas de TikTok no deben recrearse en ambos editores a la vez.
