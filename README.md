# TikLive Multichat

**TikLive Multichat** es un fork Windows de [tiklive](https://github.com/talkaboutdesign/tiklive) que
convierte los chats de **TikTok LIVE, Twitch, Kick y YouTube** en un solo sistema unificado de eventos
JSON tipados para overlays de OBS Studio, con motor de reglas y alertas, localización oficial al español
de México (`es-MX`), síntesis de voz neural **100 % offline** (Piper TTS), interactividad en vivo
(encuestas, ruleta, tienda de canjes, puntos y ranking) y una app de escritorio nativa construida con
**Tauri v2 (Rust)**.

- Licencia MIT. Sin servicios externos de firma, sin login de TikTok y sin navegador headless: el
  conector usa únicamente llamadas HTTPS a tiktok.com con una cookie anónima `ttwid`.
- Solo lectura sobre TikTok: el proyecto observa los streams; los mensajes de chat solo se envían a
  Twitch (y únicamente a la cuenta seleccionada en el compositor).
- Todo el servidor escucha por defecto en `127.0.0.1`; nada sale de tu máquina.

> La shell de escritorio Electron fue eliminada del repositorio. La única app de escritorio soportada
> es `apps/tauri-desktop` (Tauri v2).

---

## Descripción general y arquitectura híbrida

La arquitectura consolidada combina tres planos independientes que se comunican por HTTP/WebSocket local:

1. **Escritorio nativo — Tauri v2 (Rust).** `apps/tauri-desktop` empaqueta la app para Windows: levanta
   el servidor como _sidecar_ (`binaries/tiklive-server`, y el motor nativo `binaries/tiklive-native`)
   en `127.0.0.1:8090` en modo desarrollo, aporta bandeja del sistema (tray) y atajos globales de
   soundboard, y produce instaladores NSIS/MSI.
2. **Servidor — Bun / TypeScript.** `packages/server` (que integra `packages/core` y los esquemas de
   `packages/contracts`) gestiona sesiones, conectores multiplataforma, reglas, alertas, TTS, puntos e
   interactividad, y expone HTTP/WS en `127.0.0.1:8080` (`bun run dev`, `bun run start`, `npx tiklive`).
3. **Overlays web — HTML/CSS/JS sin dependencias.** `examples/overlays` contiene el dashboard y la
   suite de overlays para OBS Studio. El cliente del navegador (`packages/client`, empaquetado en
   `dist/tiklive.js` y servido en `/tiklive.js`) es TypeScript puro: sin Effect y sin dependencias de
   runtime ni de Electron.

```
packages/contracts  <--  packages/core  <--  packages/server  <--  apps/tauri-desktop
        ^                                          ^
        |                                          |
  packages/client                            crates/tiklive-native
```

La dirección de dependencias es estricta: `core` nunca importa de `server`, y `client` nunca importa
Effect. El crate Rust `crates/tiklive-native` (Piper TTS + ZIP) es un acelerador opcional invocado desde
`packages/server/src/native/nativeEngine.ts`; el servidor cae a TypeScript puro si no está presente.

## Estructura del monorepo

| Ruta                    | Contenido                                                                                                                                                                                                                                                 |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/contracts`    | Esquemas de eventos y protocolo (Effect Schema). `PROTOCOL_VERSION` y `sanitizeTtsNickname` viven aquí.                                                                                                                                                   |
| `packages/core`         | Conector TikTok LIVE: `LiveConnection`, `TikTokWeb`, errores, decodificadores protobuf (`proto/`), `demoEvents`, fakes.                                                                                                                                   |
| `packages/server`       | `SessionManager`, `Session`, rutas HTTP/WS, `multichat/` (conectores Kick/YouTube, hub, localización, encuestas, ruleta, tienda, recompensas), `twitch/`, `rules/`, `tts/`, `points/`, `native/`, `platform/` (Bun y Node) y el CLI `tiklive` (`bin.ts`). |
| `packages/client`       | Cliente `TikLive` para navegador/Node/Bun, compilado a `dist/tiklive.js` (servido como `/tiklive.js`).                                                                                                                                                    |
| `apps/tauri-desktop`    | Shell Tauri v2 (Rust): sidecar del servidor, tray y atajos globales de soundboard. Instaladores en `src-tauri/target/release/bundle/`.                                                                                                                    |
| `crates/tiklive-native` | Motor Rust opcional: Piper TTS y ZIP. El servidor funciona sin él.                                                                                                                                                                                        |
| `examples/overlays`     | Dashboard y suite de overlays OBS (HTML plano, sin paso de build).                                                                                                                                                                                        |
| `scripts`               | `release-channel.ts` (canales), `stage-tauri-binaries.ts` (sidecars), `build-binaries.ts`, `release.ts`, `embed-assets.ts`.                                                                                                                               |
| `docs`                  | Índices en `docs/README.md`: `user/`, `operations/release.md`, `PROTOCOL.md`, `MULTICHAT_ARCHITECTURE.md`, `ARCHITECTURE.md`, `SDD/`.                                                                                                                     |

## Características principales

### Multichat unificado en 4 plataformas

- **TikTok LIVE** — conector nativo de tiklive (`packages/core`) sobre el WebSocket LIVE del sitio web.
- **Twitch** — OAuth Device Code, EventSub y Helix con IRC de chat (`packages/server/src/twitch`).
- **Kick** — conector en tiempo real (`packages/server/src/multichat/connectors/KickConnector.ts`).
- **YouTube** — conector en tiempo real (`packages/server/src/multichat/connectors/YouTubeConnector.ts`).

Los mensajes de las cuatro plataformas se normalizan (`MultichatHub`, `normalizeTikTok`) en un solo chat
unificado con insignias oficiales de cada plataforma, visible en el dashboard y en los overlays.

### Motor de reglas, alertas y localización es-MX

- **Reglas multiplataforma** (`packages/server/src/rules`): motor de evaluación (`evaluate.ts`,
  `RuleEngine.ts`) con condiciones sobre eventos de las 4 plataformas y acciones (sonidos, GIFs, video,
  TTS, webhooks) configurables desde el dashboard sin escribir código.
- **Localización `es-MX`** (`packages/server/src/multichat/giftLocalization.ts`): nombres naturales en
  español de México para regalos de TikTok (`ES_MX_GIFTS`) usados en alertas y plantillas de TTS, con
  selector de idioma `es-MX` / `en` en la interfaz.

### Piper TTS — voz neural offline

- **Motor local:** Piper TTS con la voz `es_MX-claude-high.onnx` (`packages/server/src/tts/PiperTts.ts`).
  No hay llamadas a servicios de voz en la nube; funciona sin conexión.
- **Sanitización de nicknames:** `sanitizeTtsNickname` (`packages/contracts/src/tts.ts`) normaliza emojis,
  alfabetos decorativos y caracteres no legibles antes de hablar, con respaldo al nombre de usuario.
- **Variables dinámicas** en plantillas de TTS (nickname, mensaje, regalo, cantidad, plataforma, etc.).
- **Filtro heurístico opcional** (`packages/server/src/tts/languageFilter.ts`): detector determinista
  español/inglés para leer solo los comentarios mayormente en español.
- **Acelerador nativo opcional:** `crates/tiklive-native` ejecuta Piper en Rust; sin él, el servidor usa
  el binario `piper.exe` del vendor o la ruta TypeScript puro.

### Interactividad, estadísticas y puntos/ranking multiplataforma

- **Encuestas en vivo** (`poll.ts`) y **ruleta** (`wheel.ts`) con overlays dedicados y simulador de prueba.
- **Tienda de canjes** (`rewards.ts`): recompensas del canal canjeables con puntos vía chat
  (`!canjear <premio>` / `!redeem <prize>`) e historial de canjes.
- **Puntos y ranking** (`packages/server/src/points/PointsStore.ts`): lealtad por chat, regalos, likes y
  seguimientos, con tablero de puntos y ranking desglosado por plataforma (TikTok, Twitch, Kick, YouTube)
  persistido entre streams.

### Suite de overlays para OBS Studio

Servidos por el servidor estático (`bun run dev` expone `examples/overlays` en `http://127.0.0.1:8080`):

| Overlay     | URL                                                                                |
| ----------- | ---------------------------------------------------------------------------------- |
| Multichat   | `http://127.0.0.1:8080/multichat.html?username=NAME`                               |
| Chat        | `http://127.0.0.1:8080/overlays/chat.html?username=NAME`                           |
| Alertas     | `http://127.0.0.1:8080/overlays/alerts.html?username=NAME`                         |
| Meta        | `http://127.0.0.1:8080/overlays/goal.html?username=NAME&metric=likes&target=10000` |
| Leaderboard | `http://127.0.0.1:8080/overlays/leaderboard.html?username=NAME`                    |
| Encuesta    | `http://127.0.0.1:8080/overlays/poll.html?username=NAME`                           |
| Ruleta      | `http://127.0.0.1:8080/overlays/wheel.html?username=NAME`                          |

Todos aceptan `?demo=1` y `username=demo` para datos falsos sin estar en vivo; el dashboard incluye un
**simulador de eventos** para pruebas continuas (regalos, follows, suscripciones de las 4 plataformas).
Agrega `&token=…` si el servidor corre con `--token`.

## Requisitos previos

| Requisito      | Detalle                                                                                   |
| -------------- | ----------------------------------------------------------------------------------------- |
| **Bun 1.4.3**  | Fijado en `package.json` (`packageManager`). Usa `bun`, no npm/pnpm/yarn.                 |
| **Rust/Cargo** | Necesario para `apps/tauri-desktop` y `crates/tiklive-native` (sidecars, `native:build`). |
| **WebView2**   | Runtime del escritorio Tauri en Windows (incluido en Windows 10/11 actuales).             |
| **Node 22+**   | Opcional: ejecutar el servidor o las pruebas en runtime Node (`bun run test:node`).       |

Instalación base:

```sh
bun install
```

> `bun install` respeta `minimumReleaseAge` (3 días) de `bunfig.toml` como guardia de cadena de
> suministro, y aplica el parche `patches/@effect%2Fvitest@4.0.2.patch`. No los desactives.

### Assets locales de TTS (`packages/server/vendor/` — fuera de Git)

Para empaquetar el TTS offline, el build local espera estos binarios y modelos que **no están
versionados** (excluidos vía `.git/info/exclude` y `.gitignore`) por tamaño:

```
packages/server/vendor/
├── piper/piper/
│   ├── piper.exe                  # motor Piper (con onnxruntime.dll, espeak-ng.dll, etc.)
│   └── espeak-ng-data/
└── voices/
    ├── es_MX-claude-high.onnx     # voz neural es-MX (qualidad high)
    └── es_MX-claude-high.onnx.json
```

Sin estos archivos, `bun run tauri:sidecars` y los releases con `--release` no pueden incluir el payload
de voz. Provee `piper.exe` y el modelo `.onnx` desde la distribución oficial de Piper (rhasspy/piper) y
colócalos en esas rutas exactas. El servidor sigue funcionando sin ellos (TTS deshabilitado o en modo
TypeScript puro).

## Comandos principales

### Desarrollo

```sh
bun run dev                    # compila el cliente y corre el servidor con --watch en http://127.0.0.1:8080
bun run start                  # igual, sin watch
bun run tauri:dev              # app de escritorio Tauri (sidecar de servidor en 127.0.0.1:8090)
bun run build                  # construye los paquetes con script build (cliente -> dist/tiklive.js)
```

### Validación

```sh
bun run typecheck              # tsc --noEmit en todos los paquetes del workspace
bun run test                   # pruebas en runtime Bun (bun --bun vp test run)
bun run test:node              # mismas pruebas en runtime Node
bun run native:test            # cargo test -p tiklive-native (motor Rust)
bun run lint                   # vp lint
bun run fmt                    # vp fmt (print width 110)
bun run check                  # vp check + typecheck
```

Un solo archivo de prueba:

```sh
bun --bun vp test run packages/core/src/LiveConnection.test.ts
```

### Empaquetado de escritorio (Windows)

```sh
bun run tauri:sidecars         # compila sidecars del servidor y nativo a apps/tauri-desktop/src-tauri/binaries/
bun run tauri:build            # construye el bundle Tauri completo (libre + actualizador)
```

Instaladores resultantes (no se versionan; solo viven en GitHub Releases):

```
apps/tauri-desktop/src-tauri/target/release/bundle/nsis/*-setup.exe   # instalador NSIS (~117 MiB con voz)
apps/tauri-desktop/src-tauri/target/release/bundle/msi/*.msi          # instalador MSI (~135 MiB con voz)
```

## Flujo de canales y releases (canary vs main)

El proyecto opera con **doble canal** (detallado en [docs/operations/release.md](docs/operations/release.md)
y [AGENTS.md](AGENTS.md)):

| Canal          | Rama     | Propósito                                                            | Protección                                      |
| -------------- | -------- | -------------------------------------------------------------------- | ----------------------------------------------- |
| **Desarrollo** | `canary` | Rama de trabajo diaria por defecto; todo el desarrollo aterriza aquí | Sin protección — push directo vía `sync:canary` |
| **Estable**    | `main`   | Producción. Solo recibe promociones verificadas desde `canary`       | Protegida — únicamente `promote:stable` fusiona |

**Separación estricta código/binarios:** Git (`canary`/`main`) contiene solo código fuente, pruebas y
configuración (menos de 5 MB). Los instaladores NSIS/MSI **nunca** se commitean; se suben a **GitHub
Releases** únicamente cuando se pide un release explícitamente (`--release`, un tag `v*`/`canary-*`, o un
dispatch manual del workflow `.github/workflows/channels.yml`).

### Comandos de canal

```sh
# Ciclo diario: valida (typecheck -> test -> test:node) y sube canary a origin + local-audit (sin binarios)
bun run sync:canary

# Promocion canary -> main (merge --no-ff, verificacion, regresa a canary). --tag crea v<version>-<fecha>
bun run promote:stable --tag --message "Notas de la version"

# Pre-release canary: sync + instaladores NSIS/MSI + publicacion en GitHub Releases (canary-YYYYMMDD-HHmm)
bun run release:canary

# Release estable oficial: promote + tag + instaladores + publicacion (--latest)
bun run release:stable
```

| Comando                  | Qué hace                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------- |
| `bun run sync:canary`    | Valida y empuja `canary` a `origin` + `local-audit`. Sin binarios.                    |
| `bun run promote:stable` | Promociona `canary` -> `main` con verificación, merge `--no-ff` y regreso a `canary`. |
| `bun run release:canary` | `sync:canary` + instaladores + GitHub **Pre-release** `canary-YYYYMMDD-HHmm`.         |
| `bun run release:stable` | Promoción + tag + instaladores + GitHub Release **oficial** (`--latest`).             |

CI en cada push a `canary` o `main`: `bun install --frozen-lockfile`, `typecheck`, `test`, `test:node`,
`cargo test`. Nada de builds pesados en pushes cotidianos.

### Publicación local (Windows)

Requiere GitHub CLI autenticada: `winget install GitHub.cli` y `gh auth login`. Si `gh` falta o no está
autenticada, el script **omite la publicación sin romper la sincronización** de ramas (el código ya quedó
en `origin` + `local-audit`) y se re-ejecuta solo el paso de release.

### Remotes

| Remote        | URL                                               | Propósito         |
| ------------- | ------------------------------------------------- | ----------------- |
| `origin`      | `https://github.com/vxnez/tiklive-multichat.git`  | GitHub principal  |
| `local-audit` | `C:\Users\vaan.afk\Documents\LIVE\_audit\tiklive` | Respaldo en disco |

## Uso como librería

Los subpaths de `tiklive` (publicados desde `packages/server`) son API pública:

| Import               | Qué es                                                                           |
| -------------------- | -------------------------------------------------------------------------------- |
| `tiklive`            | El servidor: `Server.layer`, `SessionManager`, `Session`, `routes`               |
| `tiklive/bun`        | Servidor sobre el HTTP server de Bun: `layer`, `runMain`                         |
| `tiklive/node`       | Servidor sobre el HTTP server de Node: `layer`, `runMain`                        |
| `tiklive/core`       | Conector TikTok: `LiveConnection`, `TikTokWeb`, errores, `demoEvents`            |
| `tiklive/client`     | Cliente `TikLive` para navegador/Bun/Node. Sin dependencias de runtime           |
| `tiklive/contracts`  | Esquemas y tipos de eventos y protocolo                                          |
| `tiklive/testing`    | Dobles de prueba: socket programable, búsquedas de sala, constructores de frames |
| `tiklive/tiklive.js` | Bundle del cliente, servido en `/tiklive.js`                                     |

```ts
import { LiveConnection } from "tiklive/core";
import { Effect, Stream } from "effect";

LiveConnection.events("someone").pipe(
  Stream.runForEach((e) => Effect.log(e.type, e.timestamp)),
  Effect.provide(LiveConnection.layer()),
  Effect.runPromise,
);
```

```ts
import { TikLive } from "tiklive/client";

const live = new TikLive({ username: "demo", server: "ws://127.0.0.1:8080/ws" });
live.on("gift", (e) => {
  if (!e.streaking) console.log(`${e.user.nickname} envio ${e.repeatCount}x ${e.giftName}`);
});
```

## Documentación

- [Guía Multichat](docs/user/multichat.md) — configuración, credenciales de Twitch, OBS, persistencia,
  migración y limitaciones.
- [Arquitectura Multichat](docs/MULTICHAT_ARCHITECTURE.md) — flujo de datos y diseño del hub.
- [Runbook de releases](docs/operations/release.md) — canales, publicación y resolución de problemas.
- [Servidor](docs/user/server.md), [Overlays](docs/user/overlays.md), [Actions](docs/user/actions.md),
  [Puntos](docs/user/points.md), [Librería](docs/user/library.md), [Escritorio](docs/user/desktop.md).
- [Protocolo de cable](docs/PROTOCOL.md) y [Arquitectura](docs/ARCHITECTURE.md).
- [CONTRIBUTING.md](CONTRIBUTING.md) y [AGENTS.md](AGENTS.md) — mapa del repo y convenciones.

## Notas y limitaciones

- El conector TikTok usa el protocolo web privado de TikTok (no una API oficial); puede cambiar en
  cualquier momento. Revisa los Términos de Servicio de TikTok para tu caso de uso.
- Sin cursor de reanudación: las reconexiones pueden perder eventos. Los duplicados se eliminan por
  `msgId` (conjunto acotado de los últimos 5000).
- Detrás de VPN o IP de datacenter, TikTok puede rechazar la conexión.
- Mantén el servidor en `127.0.0.1` (por defecto) o define `--token` antes de exponerlo. El servidor
  se niega a escuchar fuera de localhost sin token salvo `--allow-no-token`. Los checks de Host y Origin
  aplican a `/api` y `/ws`.
- Las estadísticas se reinician por stream (un `Connected` con nuevo ID de sala); las reconexiones a la
  misma sala conservan los totales acumulados.

## Licencia

[MIT](LICENSE). Basado en tiklive, Copyright 2026 Talkabout Design LLC. Los assets de `vendor/`
(Piper y modelos de voz) se rigen por sus propias licencias.
