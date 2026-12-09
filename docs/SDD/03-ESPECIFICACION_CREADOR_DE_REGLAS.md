# Especificación del creador de reglas unificadas — TikLive Multichat

> **Alcance:** sección **Alertas y eventos** (`examples/overlays/multichat.html`, `examples/overlays/app/multichat.js`, `examples/overlays/app/multichat.css`), contratos en `packages/contracts/src/multichat.ts` y `packages/contracts/src/rules.ts`, persistencia/migración en `packages/server/src/multichat/store.ts` y motor en `packages/server/src/multichat/MultichatService.ts`.

---

## 1. Estructura de la interfaz (UI)

La vista `alertas` (`data-panel="alertas"`) se organiza en dos columnas (`.grid.grid-2.wide-left`):

### 1.1 Columna izquierda: lista y plantillas

- **Cabecera:** título _Reglas unificadas_ y botón `#rule-new` (_Nueva regla_).
- **Nota de alcance:** explica que el catálogo decide las condiciones por plataforma, que «Ambas» solo admite eventos compartidos y que las reglas clásicas de TikTok continúan en su editor independiente (`/actions.html`).
- **Barra de plantillas (`#rule-templates`):** 4 botones rápidos (`tts-chat`, `follow`, `gift`, `bits`), habilitados o deshabilitados dinámicamente según la plataforma seleccionada en `#rule-platform`:
  - `Leer chat con TTS` (`chat`, `shared`) → `{nickname} dice: {message}`
  - `Agradecer follow` (`follow`, `shared`) → `Gracias por seguir, {nickname}`
  - `Alerta de regalo` (`gift`, `tiktok`) → `{nickname} envió {count} {giftName}`
  - `Agradecer bits` (`bits`, `twitch`) → `{nickname} envió {bits} bits`
- **Lista de reglas (`#rule-list`):** cada fila `.rule` incluye:
  - Interruptor de activación (`input[type="checkbox"]`, guarda inmediatamente vía `saveRuleList`).
  - Nombre (`.rule-name`) y resumen generado por `ruleSummary(rule)` (`.rule-meta`) con plataforma, etiqueta del evento, condiciones activas con etiqueta localizada y enfriamiento.
  - Acciones explícitas: `Probar`, `Editar` y `Eliminar` (con confirmación).

### 1.2 Columna derecha: editor, historial y eventos especiales

- **Formulario (`#rule-form`):**
  - `#rule-name`: nombre obligatorio (máx. 100 caracteres).
  - `#rule-platform` (`Twitch`, `TikTok`, `Ambas`) y `#rule-type` (poblado dinámicamente desde `/api/multichat/event-catalog`).
  - `#rule-compat`: aviso contextual de compatibilidad (`data-compat`).
  - `#rule-conditions`: contenedor de campos dinámicos según el evento elegido.
  - `#rule-event-help`: descripción del evento y limitaciones reales del catálogo.
  - `#rule-cooldown` y `#rule-user-cooldown`: enfriamiento global y por usuario en segundos.
  - `#rule-step-kind` y `#rule-step-value`: selector de acción (`sound`, `speak`, `media`, `obsScene`, `webhook`) y campo de valor.
  - `#rule-speak-options` (visible solo cuando `kind === "speak"`): selector `#rule-voice` (poblado con `speechSynthesis.getVoices()` indicando idioma y si es local o en línea), `#rule-rate` (0.5–2), `#rule-pitch` (0–2), `#rule-volume` (0–1) y botón `#rule-preview` (_Escuchar prueba_) con `#rule-preview-status`.
  - `#rule-value-help`: lista de variables disponibles (`{nickname}`, `{username}`, `{message}`, `{comment}`, `{giftName}`, `{count}`, `{coins}`, `{bits}`, `{viewers}`, `{tier}`, `{months}`, `{likes}`).
  - Botón submit (`Guardar regla`), `#rule-test-result` (`aria-live="polite"`) y `.save-state` inline (`saving`, `saved`, `error`).
- **Historial de ejecuciones (`#rule-history`):** hasta 50 ejecuciones recientes (en memoria de sesión UI), mostrando hora, nombre de regla, badge `PRUEBA` si vino de simulación y tipos de pasos ejecutados, con botón `#rule-history-clear`.
- **Eventos especiales (`#alert-feed`):** últimos 10 eventos no-chat, más accesos directos a `/actions.html` (_Editor clásico de alertas_) y `/media.html` (_Biblioteca de medios_).

---

## 2. Campos dinámicos dirigidos por catálogo

Al cargar la app, `loadEventCatalog()` consulta `GET /api/multichat/event-catalog`.

1. **Filtrado de eventos (`renderRuleTypeOptions`):**
   - Si `#rule-platform` es `"both"`, solo se muestran eventos con `compatibility === "shared"` (`chat`, `chatDelete`, `follow`).
   - Si es `"tiktok"` o `"twitch"`, se muestran eventos con `compatibility === "shared"`, `compatibility === "both-specific"` (con sufijo `· específico por plataforma`) o `compatibility === platform`.
2. **Construcción de condiciones (`renderRuleConditions`):**
   - Limpia `#rule-conditions` y guarda `dataset.eventId = event.id`.
   - Si `event.parameters` está vacío (`chatDelete`, `moderation`, `streamEnd`), muestra el aviso _"Este evento no admite condiciones adicionales. Se ejecutará cada vez que ocurra."_
   - Para cada parámetro en `event.parameters`, toma la definición de `EVENT_CATALOG_PARAMETERS[id]` y la sobreescribe con `EVENT_CATALOG_AMOUNT_LABELS[event.id]` cuando corresponde (`minAmount`, `maxAmount`, `minCount`, `maxCount`), asegurando unidades reales (por ejemplo, `diamantes de TikTok` y `unidades` en `gift`; `bits` en `bits`; `espectadores` en `raid`/`viewers`; `meses` en `subscribe`/`resubscribe`).
   - Al cambiar `#rule-platform`, `syncRuleFields(values)` intenta conservar los valores de condiciones compatibles; al cambiar `#rule-type`, `renderRuleConditions({})` reinicia las condiciones al nuevo evento.
3. **Acciones permitidas (`renderRuleActions` y `syncRuleActionFields`):**
   - Limita `#rule-step-kind` a `event.actions` (`TEXT_ACTIONS` o `EVENT_ACTIONS` sin `speak`).
   - Actualiza placeholder y ayuda de `#rule-step-value` según la acción seleccionada y muestra/oculta `#rule-speak-options`.

---

## 3. Validación (cliente y servidor)

### 3.1 Validación en el cliente (`multichat.js`)

Antes de enviar `PUT /api/multichat/rules`:

- El evento seleccionado debe existir en el catálogo y ser compatible con `#rule-platform` (`platformAllows`).
- `name`: no vacío, máx. 100 caracteres.
- Condiciones numéricas (`readRuleConditions`): deben ser números finitos `>= 0`, respetando `min` y `max` declarados en el parámetro (p. ej. `0..500` para longitud, `0..100` para palabras).
- Consistencia de rangos: verifica que `minLength <= maxLength`, `minWords <= maxWords`, `minAmount <= maxAmount` y `minCount <= maxCount`.
- Paso de acción:
  - `value` obligatorio.
  - Para `sound`, `media` y `webhook`: debe cumplir `/^(https?:\/\/|\/media\/)/`.
  - Para `speak`: longitud máxima de `300` caracteres (`Text(300)` en `SpeakStep`); `rate` se acota a `[0.5, 2]`, `pitch` a `[0, 2]` y `volume` a `[0, 1]`.

### 3.2 Validación y concurrencia en el servidor (`http.ts` y `store.ts`)

- Payload límite de `1 MiB` (`1024 * 1024`) en `PUT /api/multichat/rules`.
- Decodificación estricta con `Schema.decodeUnknownExit(SaveUnifiedRulesRequest)`:
  - `rules` máx. 200 reglas; cada `id` cumple `/^[A-Za-z0-9_-]{1,64}$/`; `steps` máx. 10 pasos por regla.
  - Rechaza con `400` cualquier regla malformada o `id` duplicado (`Duplicate rule id: <id>`).
- Control optimista por `revision`: si `current.revision !== body.revision`, responde `409` (`{ error: "Rules changed elsewhere.", revision }`) y el cliente recarga automáticamente las reglas del servidor.
- Persistencia atómica en `<dataDir>/multichat/rules.json` mediante archivo temporal `.tmp` + `rename`.

---

## 4. Migración de reglas heredadas (`migrateRules`)

En versiones previas de Multichat, las reglas unificadas podían guardarse con `platforms: []` porque el motor únicamente evaluaba eventos de Twitch. Al habilitar la evaluación de TikTok en `MultichatService`, dejar `platforms: []` en eventos exclusivos o en `subscribe` provocaría ambigüedad o evaluaciones incorrectas.

La función `migrateRules()` en `packages/server/src/multichat/store.ts` (líneas 27–41) ejecuta al cargar `UnifiedRulesStore.load()`:

1. Inspecciona cada regla con `rule.platforms.length === 0` y `rule.trigger.types.length === 1`.
2. Busca la definición en `EVENT_CATALOG.events`.
3. Si `compatibility !== "shared"`:
   - Si `compatibility === "tiktok"`, fija `platforms: ["tiktok"]`.
   - Si `compatibility === "twitch"` o `"both-specific"` (como `subscribe`, que antes solo corría en Twitch), fija `platforms: ["twitch"]`.
4. Si hubo al menos un cambio, incrementa `revision` en `+1` y persiste inmediatamente el archivo migrado en disco.
5. Las reglas `shared` con `platforms: []` (como `chat`, `follow` o `chatDelete`) conservan `platforms: []` para seguir ejecutándose en ambas plataformas.

Adicionalmente, el motor en tiempo de ejecución refuerza la regla para `both-specific`: incluso si una regla `subscribe` se guarda con `platforms: []`, `evaluateRules()` la omite hasta que tenga una plataforma explícita.

---

## 5. Comportamiento en evaluación, plantillas y pruebas

- **Instalación de plantillas (`installTemplate`):** crea una nueva regla habilitada sin sobrescribir reglas existentes; si el nombre ya existe, agrega sufijo `(2)`, `(3)`, etc. Usa `platforms: []` para eventos `shared` o `[event.compatibility]` para eventos específicos.
- **Prueba individual (`testRule`):** construye un `SimulateEventRequest` sintético (`ruleTestPayload`) que satisface los umbrales mínimos/máximos, palabras clave, conteos, tier o rol de moderador de la regla y llama a `POST /api/multichat/simulate` con `ruleId`.
  - Si hay coincidencia (`matched > 0`), muestra resultado verde en `#rule-test-result`, inserta el evento con badge `PRUEBA` en el chat y registra la acción en `#rule-history`.
  - En modo simulación, `MultichatService` **no** escribe en `MultichatHub`, **no** altera contadores reales, **no** consume cooldowns y **no** ejecuta cambios reales de escena OBS ni llamadas webhook externas.
- **Despacho real de pasos (`evaluateRules` + `actions.html`):**
  - `obsScene`: ejecutado directamente por el servidor vía `ObsClient.setScene()`.
  - `webhook`: ejecutado por el servidor vía `fetch` (timeout 5 s).
  - `sound`, `media`, `speak`: enviados por `/ws/multichat` como mensaje `action` (`MultichatActionMessage`) y reproducidos por `examples/overlays/overlays/actions.html` (que aplica `voice`, `rate`, `pitch` y `volume`).
