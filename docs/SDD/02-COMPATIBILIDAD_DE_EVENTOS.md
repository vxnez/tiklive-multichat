# Matriz de compatibilidad de eventos — TikLive Multichat

> **Fuente única de verdad:** `EVENT_CATALOG`, `EVENT_CATALOG_PARAMETERS` y `EVENT_CATALOG_AMOUNT_LABELS` en `packages/contracts/src/multichat.ts` (servidos en `GET /api/multichat/event-catalog`, versión `1`).

---

## 1. Niveles de compatibilidad en el catálogo

| Nivel | Significado técnico | Comportamiento en UI y motor |
|---|---|---|
| `shared` | Semántica equivalente en TikTok y Twitch. | Disponible en `Twitch`, `TikTok` y `Ambas` (`platforms: []`). |
| `tiktok` | Evento exclusivo de TikTok LIVE. | Solo seleccionable cuando la plataforma es `TikTok`; el motor ignora eventos de Twitch aunque el JSON sea editado manualmente. |
| `twitch` | Evento exclusivo de Twitch EventSub. | Solo seleccionable cuando la plataforma es `Twitch`; el motor ignora eventos de TikTok. |
| `both-specific` | Existe en ambas plataformas con significado distinto (`subscribe`). | Seleccionable en `TikTok` o `Twitch`, **bloqueado** en `Ambas`. El motor exige `rule.platforms.includes(event.platform)`. |

> **Nota sobre `UnifiedEvent` vs `EVENT_CATALOG`:** el tipo de unión `UnifiedEvent` define 17 discriminantes (`UNIFIED_EVENT_TYPES`), incluyendo `system` para eventos internos/no mapeados (`emote`, `battle`, `battleScore`, `goal` en TikTok o suscripciones desconocidas en Twitch). El catálogo configurable de reglas expone **16 eventos** orientados al usuario (`system` no se expone como disparador de regla).

---

## 2. Tabla completa de los 16 eventos del catálogo

| # | ID (`id`) | Etiqueta UI | Compatibilidad (`compatibility`) | Plataformas (`supportedPlatforms`) | Parámetros admitidos (`parameters`) | Unidad de monto/cantidad (`amountLabels`) | Acciones permitidas | Limitaciones documentadas en catálogo |
|---|---|---|---|---|---|---|---|---|
| 1 | `chat` | Mensaje de chat | `shared` | `tiktok`, `twitch` | `keyword`, `username`, `minLength`, `maxLength`, `minWords`, `maxWords`, `moderatorsOnly` | — | `sound`, `speak`, `media`, `obsScene`, `webhook` | TikTok es de solo lectura: la regla reacciona, no responde en el chat. |
| 2 | `chatDelete` | Mensaje eliminado | `shared` | `tiktok`, `twitch` | *(ninguno)* | — | `sound`, `media`, `obsScene`, `webhook` | El evento no identifica de forma fiable el texto original en todas las plataformas. |
| 3 | `follow` | Nuevo seguidor | `shared` | `tiktok`, `twitch` | `username` | — | `sound`, `speak`, `media`, `obsScene`, `webhook` | *(Sin limitaciones de catálogo; en Twitch requiere el scope `moderator:read:followers`.)* |
| 4 | `gift` | Regalo de TikTok | `tiktok` | `tiktok` | `giftName`, `minCount`, `maxCount`, `minAmount`, `maxAmount`, `username` | Monto: `diamantes de TikTok` (`totalCoins`). Cantidad: `unidades` (`gift.count`). | `sound`, `speak`, `media`, `obsScene`, `webhook` | El valor usa los diamantes que informa TikTok. No se convierte a moneda ni se compara con bits. Twitch no tiene un evento de regalo equivalente. |
| 5 | `like` | Likes de TikTok | `tiktok` | `tiktok` | `minAmount`, `maxAmount`, `username` | Monto: `likes` (`count` del evento). | `sound`, `speak`, `media`, `obsScene`, `webhook` | Twitch no expone un evento de likes equivalente. |
| 6 | `share` | Compartido de TikTok | `tiktok` | `tiktok` | `username` | — | `sound`, `speak`, `media`, `obsScene`, `webhook` | Twitch no expone un evento de compartido equivalente. |
| 7 | `join` | Entrada a TikTok LIVE | `tiktok` | `tiktok` | `username` | — | `sound`, `speak`, `media`, `obsScene`, `webhook` | Twitch no expone un evento de entrada equivalente. |
| 8 | `subscribe` | Suscripción | `both-specific` | `tiktok`, `twitch` | `tier`, `minAmount`, `maxAmount`, `username` | Monto: `meses` (`months ?? 1`). | `sound`, `speak`, `media`, `obsScene`, `webhook` | La suscripción de TikTok y la de Twitch no son equivalentes: TikTok informa meses y Twitch informa tier y meses. Por seguridad semántica esta regla nunca se comparte entre ambas plataformas: debes elegir TikTok o Twitch. |
| 9 | `resubscribe` | Resuscripción de Twitch | `twitch` | `twitch` | `tier`, `minAmount`, `maxAmount`, `keyword`, `minLength`, `maxLength`, `minWords`, `maxWords`, `username` | Monto: `meses` (`months` de racha). | `sound`, `speak`, `media`, `obsScene`, `webhook` | TikTok no emite un evento de resuscripción equivalente. |
| 10 | `giftSubscribe` | Suscripciones regaladas | `twitch` | `twitch` | `tier`, `minCount`, `maxCount`, `username` | Cantidad/monto: `suscripciones` (`count`). | `sound`, `speak`, `media`, `obsScene`, `webhook` | TikTok no emite un evento de suscripciones regaladas equivalente. |
| 11 | `bits` | Bits de Twitch | `twitch` | `twitch` | `minAmount`, `maxAmount`, `username` | Monto: `bits` (`bits`). | `sound`, `speak`, `media`, `obsScene`, `webhook` | TikTok no tiene bits; sus regalos usan otra unidad y no se convierten. |
| 12 | `raid` | Raid de Twitch | `twitch` | `twitch` | `minAmount`, `maxAmount`, `username` | Monto: `espectadores` (`viewers`). | `sound`, `speak`, `media`, `obsScene`, `webhook` | TikTok no emite un evento de raid equivalente en el conector actual. |
| 13 | `moderation` | Moderación | `twitch` | `twitch` | *(ninguno)* | — | `sound`, `media`, `obsScene`, `webhook` | El conector actual normaliza moderación, pero no está suscrito a `channel.moderate` de EventSub. |
| 14 | `viewers` | Espectadores | `tiktok` | `tiktok` | `minAmount`, `maxAmount` | Monto: `espectadores` (`viewers`). | `sound`, `media`, `obsScene`, `webhook` | Twitch EventSub no emite un evento de contador de espectadores en esta integración. |
| 15 | `streamEnd` | Fin de transmisión | `tiktok` | `tiktok` | *(ninguno)* | — | `sound`, `media`, `obsScene`, `webhook` | La integración de Twitch no está suscrita a `stream.offline`. |
| 16 | `question` | Pregunta de TikTok | `tiktok` | `tiktok` | `keyword`, `username`, `minLength`, `maxLength`, `minWords`, `maxWords`, `moderatorsOnly` | — | `sound`, `speak`, `media`, `obsScene`, `webhook` | Twitch no emite un evento de pregunta equivalente. |

---

## 3. Parámetros del catálogo (`EVENT_CATALOG_PARAMETERS`)

| ID de parámetro | Etiqueta base | Tipo | Límites / Validación | Regla de evaluación en `MultichatService.ts` |
|---|---|---|---|---|
| `keyword` | Palabra o frase clave | `text` | máx. 100 caracteres | Subcadena sin distinguir mayúsculas en `message.text`, `bits.message`, `resubscribe.message` o `question`. |
| `username` | Usuario específico | `text` | máx. 100 caracteres | Igualdad exacta sin distinguir mayúsculas ni `@` inicial sobre `event.user.username`. |
| `minLength` | Longitud mínima del mensaje | `number` | `0` a `500`, paso `1`, unidad `caracteres` | `text.length >= minLength`. |
| `maxLength` | Longitud máxima del mensaje | `number` | `0` a `500`, paso `1`, unidad `caracteres` | Si `maxLength > 0`, `text.length <= maxLength`. |
| `minWords` | Cantidad mínima de palabras | `number` | `0` a `100`, paso `1`, unidad `palabras` | `words >= minWords` (palabras separadas por `\s+`). |
| `maxWords` | Cantidad máxima de palabras | `number` | `0` a `100`, paso `1`, unidad `palabras` | Si `maxWords > 0`, `words <= maxWords`. |
| `minAmount` | Cantidad mínima *(adaptada por evento)* | `number` | `>= 0`, paso `1` | `amountOf(event) >= minAmount`. |
| `maxAmount` | Cantidad máxima *(adaptada por evento)* | `number` | `>= 0`, paso `1` | Si `maxAmount > 0`, `amountOf(event) <= maxAmount`. |
| `minCount` | Cantidad mínima de regalos *(adaptada por evento)* | `number` | `>= 0`, paso `1`, unidad `unidades` | `gift.count >= minCount` o `giftSubscribe.count >= minCount`. |
| `maxCount` | Cantidad máxima de regalos *(adaptada por evento)* | `number` | `>= 0`, paso `1`, unidad `unidades` | Si `maxCount > 0`, `count <= maxCount`. |
| `tier` | Nivel de suscripción de Twitch | `text` | máx. 50 caracteres | Igualdad exacta contra `event.tier` (nota: `normalizeTwitchNotification` convierte `1000`/`2000`/`3000` a `"Tier 1"`, `"Tier 2"`, `"Tier 3"`, mientras el simulador conserva el valor enviado). |
| `giftName` | Nombre del regalo | `text` | máx. 100 caracteres | Subcadena sin distinguir mayúsculas sobre `event.gift.name`. |
| `moderatorsOnly` | Solo moderadores | `checkbox` | booleano | Requiere `event.user?.isModerator === true`. |

---

## 4. Acciones disponibles y limitaciones de plataforma

- **Eventos sin acción `speak` (`EVENT_ACTIONS`):** `chatDelete`, `moderation`, `viewers` y `streamEnd` excluyen `speak` porque no representan un mensaje ni una interacción directa de un espectador individual en el flujo TTS.
- **Suscripciones EventSub activas en `TwitchClient.ts`:** `channel.chat.message`, `channel.follow` (si hay `moderator:read:followers`), `channel.subscribe`, `channel.subscription.gift`, `channel.subscription.message` (si hay `channel:read:subscriptions`), `channel.cheer` (si hay `bits:read`) y `channel.raid`. Por ello `moderation` y `streamEnd` aparecen como `twitch`/`tiktok` con advertencia explícita de no suscripción en EventSub.
- **TikTok solo lectura:** el conector de TikTok nunca envía mensajes al chat; ninguna regla puede responder en el chat de TikTok.
