# TikLive Multichat — arquitectura

> Estado: documento de diseño y registro de la auditoría inicial.
> Repositorio base: `talkaboutdesign/tiklive` v0.6.0 (`a290dd4`).
> Producto: **TikLive Multichat** para Windows.

## 1. Resumen ejecutivo

TikLive es un monorepo Bun + TypeScript + Effect que conecta un servidor local al
WebSocket público de TikTok LIVE, normaliza los eventos y los publica por REST y
WebSocket para dashboards y overlays de OBS. La aplicación de escritorio
(shell Tauri v2 en Rust, `apps/tauri-desktop`) arranca ese servidor como
proceso _sidecar_ y muestra el dashboard servido en
`http://127.0.0.1:8090`.

TikLive Multichat conserva ese motor y añade un segundo adaptador de solo lectura
(Twitch EventSub por WebSocket), un motor de eventos común y una nueva interfaz.
La integración con TikTok no se sustituye. Las nuevas rutas y contratos son
aditivos para no romper los clientes existentes.

Decisiones principales:

1. **No se reescribe TikTok.** `packages/core` y las sesiones actuales siguen siendo
   la única vía de conexión con TikTok.
2. **Twitch se implementa en un paquete propio** (`packages/twitch`) con OAuth
   Device Code (cliente público, sin secreto), EventSub WebSocket y Helix.
3. **La normalización es una capa, no un reemplazo.** Los eventos originales se
   conservan completos en `source`; el modelo común añade identidad de plataforma,
   identificadores únicos y campos normalizados.
4. **El servidor sigue siendo el único punto de acceso.** La UI nunca habla con
   Twitch directamente ni recibe tokens. Los secretos viven solo en el
   `SecretStorage` del servidor (en memoria por defecto; el shell Tauri aún no
   aporta cifrado del sistema operativo).
5. **La UI nueva es una página adicional** servida por el mismo servidor. El
   dashboard histórico permanece disponible como `index.html`/`classic.html`.
6. **OBS WebSocket v5 se añade en el servidor** para que la app pueda cambiar
   escenas sin depender de que un navegador esté abierto. Los overlays siguen
   usando `window.obsstudio` como antes.

## 2. Auditoría del repositorio original

### 2.1 Estructura real comprobada

| Ruta                 | Responsabilidad                                                         | Estado                                                   |
| -------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------- |
| `packages/contracts` | Esquemas Effect de eventos, reglas, puntos y protocolo WS               | Existe, estable                                          |
| `packages/core`      | Conector TikTok: `TikTokWeb`, `LiveConnection`, decodificación protobuf | Existe, solo lectura                                     |
| `packages/server`    | Sesiones, reglas, media, puntos, HTTP, WebSocket, bin CLI               | Existe                                                   |
| `packages/client`    | Cliente JS sin dependencias, genera `dist/tiklive.js`                   | Existe                                                   |
| `apps/desktop`       | Electron + electron-builder + updater                                   | Eliminado (2026-12); sustituido por `apps/tauri-desktop` |
| `examples/overlays`  | Dashboard, editor de reglas, overlays OBS                               | Existe, HTML/JS sin build                                |
| `docs/`              | Arquitectura, protocolo y guías                                         | Existe                                                   |

### 2.2 Funcionalidades reales

- Conexión anónima a TikTok LIVE con cookie `ttwid`; sin firma, login ni navegador
  headless. El conector es **de solo lectura**.
- Eventos normalizados: chat, borrado, regalos, likes, follows, shares, joins,
  suscripciones, preguntas, emotes, viewers, fin de stream, batallas, puntuaciones
  de batalla y objetivos.
- Sesiones por streamer con reconexión, backoff, heartbeat, deduplicación y
  estadísticas del stream.
- WebSocket `/ws` con suscripción por usuario, replay, filtros de eventos y
  acciones de reglas.
- Reglas con sonidos, media/GIF, TTS, cambio de escena OBS (cliente) y webhooks.
- Librería de medios, búsqueda/importación de MyInstants, editor de reglas.
- Puntos y rankings por streamer, con cooldowns y ajustes manuales.
- Servidor local con comprobaciones de `Host`/`Origin`, token opcional, CSP y
  límites de payload.
- (Original) Electron con aislamiento de contexto, sandbox, preload mínimo, actualizador y
  ventana oculta para audio. Hoy: el shell Tauri muestra la UI en WebView2, la
  ventana oculta recibe los eventos y el audio (Piper/soundboard) lo reproduce un
  hilo nativo Rust por WASAPI desde `TikLive Multichat.exe`.

### 2.3 Funcionalidades exclusivas de TikTok

- `TikTokWeb` y decodificación de protobuf (`packages/core/src/proto`).
- Campos de usuario como `gifterLevel`, `followStatus` y relaciones
  `follower`/`friend`.
- Regalos con diamantes, combos/streaks, batallas PK y objetivos.
- Estadísticas basadas en `SessionStats` de TikTok.
- El nombre de usuario de streamer y el modelo de sesión actual.
- **No existe envío de chat a TikTok** en el código original. La UI de Multichat no
  debe mostrar esa acción salvo que en el futuro se implemente un transporte
  autorizado; hoy se considera una limitación de plataforma.

### 2.4 Puntos de reutilización

| Componente                                | Reutilización                                                                                       |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `SessionManager`, `Session`               | Sin cambios para TikTok; se suscribe el hub multichat                                               |
| `RulesStore`, `MediaStore`, `PointsStore` | Se conservan; se añaden lecturas agregadas                                                          |
| `RuleEngine`                              | Se conserva para reglas TikTok existentes                                                           |
| `http.ts`                                 | Se añaden rutas; no se cambian las existentes                                                       |
| `PiperTts`                                | Servicio nuevo de TTS local; no sustituye a las voces del sistema                                   |
| `main.ts`                                 | (Electron, retirado) equivalente actual: `server.rs` lanza el sidecar                               |
| `electron-builder.yml`                    | (Electron, retirado) sustituido por `src-tauri/tauri.conf.json` + `scripts/stage-tauri-binaries.ts` |
| Overlays                                  | Sin cambios; siguen funcionando                                                                     |

### 2.5 Arranque y empaquetado originales

> Registro histórico del shell Electron, eliminado en diciembre de 2026. El
> arranque actual es Tauri: `bun run tauri:dev` (dev) y `bun run tauri:sidecars`
>
> - `bun run tauri:build` (instaladores NSIS/MSI en `src-tauri/target/release/bundle/`).

- Desarrollo: `bun run desktop:dev` compila el cliente y lanza Electron.
- Servidor: `NodeServer.layer` en `apps/desktop/src/main.ts`, puerto 8080.
- Instalador: `electron-builder --win --publish never`, salida
  `apps/desktop/release`, NSIS x64, `oneClick: false`.
- Datos: `app.getPath("userData")`; configuración de escritorio en
  `desktop-settings.json`; reglas, medios y puntos bajo ese directorio.
- OBS original: el cambio de escena se ejecuta en el navegador del overlay con
  `window.obsstudio`; no hay cliente OBS WebSocket en el proceso principal.
- Distribución de eventos: `Session` → `PubSub` → WebSocket `/ws`; acciones de
  reglas como mensajes `action`.

### 2.6 Riesgos detectados

| Riesgo                                            | Impacto                                        | Mitigación                                                                       |
| ------------------------------------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------- |
| Twitch exige Client ID y autorización del usuario | No se puede probar OAuth real sin credenciales | Flujo Device Code, cliente público, pruebas con HTTP/WS simulados                |
| EventSub puede reconectar o revocar suscripciones | Pérdida de mensajes                            | Reanudación, re-suscripción y deduplicación                                      |
| Tokens en disco                                   | Robo de credenciales                           | SecretStorage del servidor (memoria por defecto); nunca se envían a la UI        |
| TikTok no permite escribir chat                   | Función incompleta si se promete               | No mostrar envío TikTok; documentar                                              |
| Reglas TikTok acopladas a `LiveEvent`             | Duplicar acciones al añadir Twitch             | Motor unificado solo para eventos Twitch en esta versión; reglas TikTok intactas |
| Eventos de alta frecuencia                        | UI lenta                                       | Buffer acotado, batching, historial limitado                                     |
| CSP estricta                                      | Fallo al cargar avatares/emotes                | Ampliar solo los orígenes necesarios                                             |
| Icono/instalador sin firma                        | SmartScreen                                    | Documentar firma opcional; no bloquear el instalador                             |
| Almacén de secretos no disponible                 | No se pueden persistir tokens                  | Fallar cerrado y pedir reautenticación                                           |

## 3. Arquitectura propuesta

### 3.1 Principios

- **Aditivo por defecto.** Los contratos y rutas originales siguen vigentes.
- **Aislamiento por plataforma.** Un fallo de Twitch no detiene TikTok y viceversa.
- **Identidad compuesta.** `(platform, userId)` es la identidad; el nombre visible
  nunca es clave.
- **Datos originales preservados.** Cada evento común lleva `source` con el evento
  de plataforma sin pérdidas.
- **Secretos fuera de la UI.** La interfaz solo ve estado, nunca tokens.
- **Backpressure explícito.** Colas acotadas y descarte controlado de eventos
  efímeros (likes/viewers) antes que bloquear el proceso.

### 3.2 Diagrama de componentes

```mermaid
flowchart TB
  subgraph Renderer["WebView2 (shell Tauri)"]
    UI["TikLive Multichat UI\nInicio · Multichat · Alertas · OBS\nEstadísticas · Puntos · Configuración"]
    Classic["Dashboard clásico\nindex.html"]
    Overlays["Overlays OBS\nchat · alerts · goal · leaderboard"]
  end

  subgraph Main["Shell Tauri (Rust)"]
    Server["Servidor sidecar 127.0.0.1:8090\n(tiklive-server.exe)"]
    Secrets["SecretStorage\n(memoria por defecto)"]
    NativeAudio["Reproductor nativo\nWASAPI (rodio)"]
    Opener["Abrir enlaces en el navegador"]
    Tray["Bandeja + atajos globales"]
  end

  subgraph Adapters["Adaptadores"]
    TikTok["TikTok Adapter\npackages/core"]
    Twitch["Twitch Adapter\npackages/twitch"]
  end

  subgraph Core["Núcleo"]
    Hub["Multichat Hub\nnormalización + historial + PubSub"]
    Sessions["SessionManager"]
    LegacyRules["RuleEngine TikTok"]
    UnifiedRules["Unified Rules\nTwitch + OBS"]
    Points["PointsStore"]
    OBS["OBS WebSocket v5"]
  end

  UI -->|REST /ws/multichat| Server
  Classic -->|REST /ws| Server
  Overlays -->|WebSocket /ws| Server
  Server --> Sessions
  Server --> Hub
  Sessions --> TikTok
  Hub --> Twitch
  Twitch -->|EventSub WSS| TwitchCloud[(Twitch)]
  TikTok -->|WebSocket| TikTokCloud[(TikTok)]
  Sessions --> LegacyRules
  Hub --> UnifiedRules
  Sessions --> Points
  UnifiedRules --> OBS
  Server --> Secrets
  UI -->|invoke| Opener
  Main --> Tray
```

### 3.3 Diagrama de comunicación

```mermaid
sequenceDiagram
  participant T as TikTok
  participant W as Twitch
  participant A as Adaptadores
  participant H as Multichat Hub
  participant R as RuleEngine / OBS
  participant S as Servidor local
  participant C as Chat UI

  T->>A: frame protobuf
  W->>A: EventSub notification
  A->>A: normalizar + deduplicar
  A->>H: UnifiedEvent
  H->>H: ordenar, historial, límites
  H-->>S: PubSub
  S-->>C: WS event (batch)
  H->>R: evento normalizado
  R-->>S: acción (sonido, OBS, webhook)
  S-->>C: WS action
  C->>S: POST mensaje Twitch
  S->>W: Helix POST /helix/chat/messages
  W-->>S: message_id / drop_reason
  S-->>C: estado de envío
```

### 3.4 Modelo de eventos

Los contratos nuevos viven en `packages/contracts/src/multichat.ts`.

```ts
type Platform = "tiktok" | "twitch";

interface UnifiedEvent {
  id: string; // `${platform}:${sourceId}`
  platform: Platform;
  type: UnifiedEventType;
  timestamp: number; // unix ms
  user?: UnifiedUser;
  message?: { text: string; fragments: MessageFragment[] };
  source: unknown; // evento original, sin pérdida
  metadata: Record<string, unknown>;
}
```

Tipos normalizados:

- `chat`, `chatDelete`, `gift`, `like`, `follow`, `share`, `join`, `subscribe`,
  `giftSubscribe`, `resubscribe`, `bits`, `raid`, `moderation`, `viewers`,
  `streamEnd`, `battle`, `battleScore`, `goal`, `system`, `question`, `emote`.

`UnifiedUser`:

```ts
interface UnifiedUser {
  platform: Platform;
  id: string | null;
  username: string;
  displayName: string;
  avatarUrl?: string;
  color?: string;
  badges: Array<{ setId: string; id: string; label?: string; imageUrl?: string }>;
  isModerator?: boolean;
  isSubscriber?: boolean;
  isBroadcaster?: boolean;
  isVip?: boolean;
}
```

Reglas de identidad:

- TikTok: `platform=tiktok`, `id=user.userId`.
- Twitch: `platform=twitch`, `id=chatter_user_id`.
- Si la plataforma no entrega id, se usa un id sintético estable dentro del
  evento y se conserva el nombre; nunca se fusionan usuarios por nombre.
- La deduplicación usa `platform + message_id` (Twitch) o `msgId` (TikTok).

### 3.5 Twitch Adapter

Paquete de adaptadores dentro de `packages/server/src/twitch`, sin dependencia
del shell de escritorio:

- `oauth.ts`: Device Code Grant. Inicia sesión, devuelve `verification_uri` y
  `user_code`; sondea el token respetando `interval`; refresca tokens; revoca.
- `helix.ts`: `GET /helix/users`, `POST /helix/chat/messages`,
  `POST /helix/eventsub/subscriptions`.
- `eventsub.ts`: WebSocket, `session_welcome`, `session_keepalive`,
  `notification`, `session_reconnect`, `revocation`; deduplicación y
  re-suscripción.
- `normalize.ts`: convierte notificaciones a `UnifiedEvent`.
- `controller.ts`: máquina de estados, reconexión con backoff, estado público.

Scopes solicitados:

- Base: `user:read:chat`, `user:write:chat`.
- Necesarios para enviar como bot/usuario y recibir chat cuando la cuenta no es
  moderadora del canal: `user:bot`, `channel:bot`.
- Opcionales: `moderator:read:followers` para follows; solo se suscribe si el
  token los concede.

Nunca se solicita `channel:read:subscriptions` ni permisos de monetización.

Si faltan scopes, la UI muestra qué suscripciones no están activas en vez de
fingir que funcionan.

### 3.6 Motor unificado

`MultichatHub`:

- Cola acotada por suscriptor (descarte de `like`/`viewers` primero).
- Historial circular de 1.000 eventos (configurable).
- `dedupe` por id con ventana de 5.000 ids.
- Orden por `timestamp` con tolerancia para eventos retrasados; no reordena más
  de 5 s hacia atrás.
- Publicación en lote cada 50 ms para evitar miles de renders.
- Estado de conexión por plataforma independiente.
- Estado de OBS independiente.

Las reglas TikTok existentes siguen ejecutándose en `Session` (sin duplicar).
Las reglas nuevas de Twitch y las acciones OBS del servidor viven en
`UnifiedRules`, que solo recibe eventos Twitch en esta versión para no duplicar
acciones TikTok. La UI etiqueta claramente el alcance.

### 3.7 OBS Studio

`packages/obs` implementa OBS WebSocket v5:

- Hello/Identify con autenticación SHA-256 + HMAC.
- `GetSceneList`, `GetCurrentProgramScene`, `SetCurrentProgramScene`.
- Reconexión con backoff.
- Estado y errores expuestos por REST.
- Escenas vinculables a reglas de Twitch.

La integración original de overlays con `window.obsstudio` no se toca.

### 3.8 Persistencia

| Dato                    | Ubicación                          | Protección                                         |
| ----------------------- | ---------------------------------- | -------------------------------------------------- |
| Reglas TikTok           | `userData/rules.json`              | Archivo normal, ya existente                       |
| Medios                  | `userData/media/`                  | Archivo normal                                     |
| Puntos                  | `userData/points/`                 | Archivo normal                                     |
| Config multichat        | `userData/multichat/settings.json` | Archivo normal                                     |
| Reglas unificadas       | `userData/multichat/rules.json`    | Archivo normal                                     |
| Tokens Twitch           | No se escriben a disco             | `SecretStorage` del servidor (memoria por defecto) |
| Config OBS              | `userData/multichat/obs.json`      | Archivo normal; contraseña solo en memoria         |
| Voces Piper del usuario | `userData/voices/`                 | Archivo normal; `.onnx` + `.onnx.json`             |

Migraciones: cada archivo lleva `schemaVersion`; si falta, se interpreta como 1.
Una versión desconocida se conserva y se devuelve error, nunca se sobrescribe.
Los tokens no se incluyen en los JSON ordinarios.

### 3.9 Seguridad

- WebView2 habla con el servidor por HTTP/WS; el puente Tauri solo expone
  actualizaciones y comandos de audio.
- Superficie IPC de Tauri mínima: el reproductor nativo acepta únicamente URLs
  `http(s)` o rutas `/…` del sidecar, con límite de tamaño; sin acceso a sistema
  de archivos ni rutas arbitrarias desde la UI.
- Servidor escucha solo loopback; mantiene Host/Origin/token.
- Nuevas rutas bajo `/api/multichat/*` y `/ws/multichat` usan las mismas
  comprobaciones.
- Los tokens nunca se escriben en logs ni se serializan en respuestas.
- Límite de tamaño de mensajes Twitch y de historial.
- Cierre ordenado de WebSockets, timers, AbortControllers y listeners.

## 4. Dependencias

### Existentes

- Bun 1.4.3, TypeScript 7.0.2, Effect 4.0.2, Tauri v2 (Rust) + WebView2, crate
  `tiklive-native` (Piper TTS + ZIP) en `crates/tiklive-native`.
- Node HTTP/WebSocket, `node:crypto`.

### Nuevas

- Ninguna dependencia externa obligatoria. Se usan `fetch`, `WebSocket` global y
  `node:crypto` en el servidor, y el crate Rust nativo en el shell. Esto evita
  supply-chain y mantiene el instalador pequeño.
- `packages/twitch` y `packages/obs` dependen solo de `@tiklive/contracts` y de
  APIs estándar.

## 5. Plan de migración

1. Auditar y congelar línea base (este documento).
2. Añadir contratos multichat sin modificar los existentes.
3. Añadir `packages/twitch` y sus pruebas con fetch/WebSocket simulados.
4. Añadir `packages/obs` y pruebas de protocolo.
5. Añadir `MultichatHub` y rutas `/api/multichat`, `/ws/multichat`.
6. Integrar en `Server.layer`; TikTok sigue usando `SessionManager`.
7. Crear UI nueva (`multichat.html`) y conservar `index.html`.
8. Añadir almacén de secretos (interfaz `SecretStorage`) y configuración de Twitch.
9. Empaquetar con Tauri (`tauri:sidecars` + `tauri:build`); verificar instalación limpia.
10. Ejecutar pruebas Bun/Node y prueba manual del instalador.

Cada paso debe dejar `bun run typecheck`, `bun test` y `bun run build` en verde.

## 6. Estrategia de pruebas

### Unitarias

- Normalización TikTok → UnifiedEvent (todos los tipos existentes).
- Normalización Twitch: chat con fragments/emotes/badges, delete, subscribe,
  gift, resub, bits, raid, follow.
- Deduplicación, orden, límites de historial y descarte bajo ráfaga.
- OAuth: device flow, polling `authorization_pending`, `slow_down`, expiración,
  refresh y revocación.
- EventSub: welcome, keepalive, notification, reconnect, revocation, backoff.
- OBS: hello sin auth, auth challenge, getSceneList, setCurrentProgramScene.
- Reglas unificadas: condición de plataforma, bits, raid, keyword; no doble
  ejecución.

### Integración

- Servidor con TikTok falso (`tiklive/testing`) y Twitch HTTP/WS falsos.
- REST + `/ws/multichat` con ambos flujos.
- Envío Twitch con respuesta `is_sent=false` y error 401/403.
- Desconexión de Twitch sin afectar a TikTok.
- Reinicio del servidor y persistencia.

### Manuales (requieren credenciales)

- OAuth real con Client ID de Twitch.
- Chat real con cuenta autorizada.
- OBS real con OBS WebSocket habilitado.
- Instalador en Windows limpio.

Las pruebas simuladas y reales se marcarán por separado en el informe final.

## 7. Estrategia de empaquetado

- `bun run tauri:sidecars` (`scripts/stage-tauri-binaries.ts`): compila
  `tiklive-native` con cargo y `tiklive-server` con `bun build --compile`
  (incluye los overlays embebidos vía `scripts/embed-assets.ts`), y los copia a
  `apps/tauri-desktop/src-tauri/binaries/` con el sufijo del target
  (p. ej. `tiklive-server-x86_64-pc-windows-msvc.exe`).
- `bun run tauri:build`: `tauri build` produce NSIS + MSI en
  `apps/tauri-desktop/src-tauri/target/release/bundle/`.
- `productName: TikLive Multichat`, `identifier: app.tiklive.desktop`
  (`src-tauri/tauri.conf.json`); iconos en `src-tauri/icons`.
- `bundle.resources` incluye `packages/server/vendor` (piper.exe y la voz
  `es_MX-claude-high.onnx`) como `vendor/`, junto a los sidecars
  (`bundle.externalBin`: `tiklive-server`, `tiklive-native`).
- Firma opcional; sin firma el instalador funciona pero SmartScreen puede avisar.
- El sidecar es un ejecutable autónomo (Bun compilado) y WebView2 viene con
  Windows; el usuario final no necesita Bun ni Node.
- No hay actualizador integrado: las mejoras de versión se instalan descargando
  el nuevo instalador.

## 8. Limitaciones conocidas y decisiones

- **TikTok es solo lectura.** No se implementa envío de chat TikTok.
- Twitch necesita un Client ID propio. El repositorio no incluye credenciales.
- La recepción de follows de Twitch requiere scope y permisos de moderador; si no
  se conceden, el evento no se suscribe y se informa.
- La UI nueva no sustituye al editor histórico de reglas TikTok; enlaza a él para
  no perder funciones.
- El motor de reglas unificado evalúa eventos de TikTok y Twitch; el overlay
  escucha ambas plataformas y no se descartan las reglas TikTok unificadas.
- Piper se empaqueta para Windows x64. Otras plataformas necesitan su propio
  binario; sin él, quedan disponibles las voces del sistema.

## 9. Criterios de aceptación técnicos

- `bun run typecheck` sin errores.
- `bun test` con pruebas de ambos adaptadores y del hub.
- `bun run build` produce cliente y paquetes.
- `bun run tauri:sidecars` y `bun run tauri:build` producen NSIS/MSI en
  `apps/tauri-desktop/src-tauri/target/release/bundle/`.
- La app instalada arranca sin terminal y sirve la UI nueva.
- TikTok sigue conectando y los overlays originales siguen recibiendo eventos.
