# TikLive Multichat (Windows)

TikLive Multichat es un fork de escritorio de [tiklive](https://github.com/talkaboutdesign/tiklive)
para Windows. Conserva el motor original de TikTok LIVE y añade Twitch, un chat
unificado, una interfaz nueva y control de OBS por WebSocket. El shell de
escritorio es **Tauri v2** (`apps/tauri-desktop`): un ejecutable Rust que lanza
el servidor como proceso hijo (_sidecar_). El instalador se genera con NSIS y no
necesita Bun ni una terminal para funcionar.

- Instalador: se compila en
  `apps/tauri-desktop/src-tauri/target/release/bundle/nsis/` (ver sección 10).
- Aplicación instalada: acceso directo **TikLive Multichat** en el escritorio y
  en el menú Inicio.
- Servidor local: `http://127.0.0.1:8090/`
- Documento de arquitectura: [../MULTICHAT_ARCHITECTURE.md](../MULTICHAT_ARCHITECTURE.md)

## 1. Requisitos

- Windows 10 u 11, 64 bits.
- Una cuenta de TikTok con un LIVE público para la conexión de TikTok.
- Una aplicación de Twitch (solo el **Client ID**; no se necesita secreto) para
  el chat de Twitch.
- OBS Studio 28 o posterior si se quiere controlar escenas por WebSocket v5.
- No hace falta instalar Node, Bun ni dependencias: el instalador incluye
  el shell Tauri (usa WebView2, ya presente en Windows 10/11) y el servidor
  compilado como ejecutable autónomo.

## 2. Instalación

1. Ejecuta el instalador NSIS (p. ej. `TikLive Multichat_1.0.0_x64-setup.exe`).
2. Elige la carpeta de instalación. El instalador crea los accesos directos y la
   entrada de desinstalación.
3. Si Windows SmartScreen avisa de que el archivo no está firmado, pulsa
   **Más información** y después **Ejecutar de todas formas**. El instalador de
   esta versión no tiene firma de código.
4. Abre **TikLive Multichat**. La app inicia el servidor sidecar en
   `127.0.0.1:8090` y carga el panel nuevo.

La app usa el puerto 8090 (`TIKLIVE_DESKTOP_PORT` para cambiarlo), deliberadamente
distinto del 8080 del servidor de línea de comandos, para que ambos puedan
convivir. Si otro proceso ocupa el puerto, la app muestra un error; libera el
puerto o cambia la variable.

### Datos de una instalación anterior

La app original guardaba sus datos en `%APPDATA%\tiklive`. La versión Tauri usa
`%APPDATA%\app.tiklive.desktop`. No hay migración automática: si vienes de una
instalación anterior, copia a mano `points/` (puntos y rankings de TikTok),
`media/` (sonidos, imágenes y vídeos subidos) y `rules.json` (reglas TikTok
originales) desde la carpeta vieja a la nueva con la app cerrada. Las
credenciales de Twitch no se migran y hay que volver a autorizar la cuenta.

### Actualizar la app desde la app

**Configuración → Actualizaciones** gestiona el ciclo completo sin abrir el navegador:

1. Elige el canal: **Estable** (releases `v*` oficiales) o **Canary** (pre-releases
   `canary-YYYYMMDD-HHmm` que salen de `bun run release:canary`). La elección se
   guarda con el resto de ajustes.
2. Pulsa **Buscar actualizaciones**. El panel muestra si estás al día o, si hay
   novedad, la etiqueta, la fecha y las notas del release de GitHub.
3. Con una actualización disponible, pulsa **Descargar e instalar actualización**:
   el servidor sidecar descarga el instalador de Windows (NSIS `*-setup.exe`, o MSI
   si no hay exe) a la carpeta temporal del sistema, con barra de progreso en
   porcentaje y MB.
4. Al terminar aparece **Instalar y reiniciar**: la app lanza el instalador en modo
   silencioso, se cierra, y el instalador reemplaza los archivos y vuelve a arrancar.

Si abres el panel en un navegador (sin la app de escritorio), la descarga funciona
igual y el panel indica la ruta del instalador para ejecutarlo a mano. El servidor
nunca ejecuta nada por sí solo: solo la app de escritorio lanza el instalador, y
solo acepta archivos `tiklive*` descargados en la carpeta temporal.

## 3. TikTok LIVE

En **Configuración → Cuentas**, escribe el usuario o la URL del LIVE y pulsa
**Conectar TikTok**. La conexión es de solo lectura, igual que en tiklive: se
reciben chat, regalos, likes, follows, shares, entradas, suscripciones,
preguntas, espectadores y fin de stream.

TikTok no ofrece en este proyecto un transporte autorizado para escribir chat,
así que **no se envían mensajes a TikTok**. El compositor del Multichat muestra
TikTok deshabilitado y solo permite enviar cuando el destino es Twitch.

Las reglas TikTok existentes se siguen editando en el editor clásico
(`/actions.html`). El motor original es el único que las ejecuta, de modo que no
se duplican acciones.

## 4. Twitch

### 4.1 Crear la aplicación

1. Entra en <https://dev.twitch.tv/console/apps> y crea una aplicación.
2. En **OAuth Redirect URLs** escribe `https://localhost:8080/callback` y pulsa
   **Agregar**. El flujo Device Code no redirige, pero la consola exige una URL
   HTTPS para guardar la aplicación; puede ser un valor de relleno.
3. Elige una categoría (por ejemplo, **Herramientas de streaming**).
4. Tipo de cliente: **Público** (sin secreto). No uses **Confidencial**: ese tipo
   exige un secreto que esta app no solicita.
5. Copia el **Client ID** en **Configuración → Cuentas → Twitch**.
6. El canal es opcional. Si se deja vacío se usa el canal de la cuenta que
   autoriza la app.
7. Pulsa **Guardar**, después **Autorizar cuenta**.

La autorización usa el flujo **Device Code** de OAuth 2.0: la app muestra un
código, abre Twitch en el navegador y espera a que el usuario confirme. Los
tokens se mantienen en el almacén de secretos del servidor y nunca
se envían al navegador embebido ni se escriben en los logs.

Scopes solicitados:

- `user:read:chat`
- `user:write:chat`
- `user:bot`
- `channel:bot`
- `bits:read`
- `channel:read:subscriptions`
- `moderator:read:followers`

Suscripciones EventSub que usa el cliente:

- `channel.chat.message`
- `channel.follow`
- `channel.subscribe`
- `channel.subscription.gift`
- `channel.subscription.message`
- `channel.cheer`
- `channel.raid`

Los mensajes de Twitch se envían por Helix (`POST /helix/chat/messages`) solo a
la cuenta seleccionada de forma explícita en el compositor. La app **nunca**
envía el mismo mensaje a TikTok y Twitch a la vez.

Si Twitch no está configurado, la sección de estado muestra el error
`Falta el Client ID de Twitch en Configuración.`; TikTok y OBS siguen
funcionando de forma independiente.

## 5. Multichat

La sección **Multichat** mezcla los eventos de TikTok y Twitch en una sola línea
temporal:

- Etiqueta de plataforma, badges, color de usuario, avatar y emotes.
- Filtros por plataforma (Todo/TikTok/Twitch) y por tipo (Todo, Mensajes,
  Regalos, Follows, Subs, Especiales).
- Búsqueda por usuario o texto, borrado de la vista y auto-scroll con pausa.
- Historial en memoria configurable (100–5000 eventos; 1000 por defecto).
- Deduplicación por identificador de plataforma y orden por marca de tiempo.
- Los mensajes eliminados, la moderación y los eventos especiales se muestran
  como eventos del sistema.

La identidad interna es `(platform, source id)`, no el nombre visible. Un mismo
nombre en TikTok y Twitch son dos usuarios distintos.

## 6. Alertas, sonidos y TTS

La sección **Alertas y eventos** permite crear reglas unificadas con:

- Plataforma: Twitch, TikTok o ambas. El motor unificado evalúa eventos de las
  dos plataformas y conserva las reglas TikTok originales.
- Tipo: mensaje, regalo, subs regaladas, bits, follow, suscripción, resub, raid,
  like, share, entrada o pregunta.
- Palabra clave, cantidad mínima, enfriamiento global y por usuario.
- Acción: sonido, TTS, imagen/GIF, cambio de escena OBS o webhook.
- Sonido de entrada opcional por regla, reproducido completo antes de las
  acciones y del TTS.

La app de escritorio abre, junto al panel, un reproductor oculto (WebView2) que
recibe los eventos y las acciones; el panel solo muestra el estado de la cola.
El audio no sale de ese WebView2: un hilo nativo de Rust reproduce el TTS de
Piper y los sonidos del soundboard por WASAPI desde el propio proceso
**TikLive Multichat.exe**. Así Windows Volume Mixer muestra `TikLive Multichat`
(y no `msedgewebview2.exe`) y OBS puede capturarlo de forma aislada. El
reproductor oculto también se conecta a `/ws/multichat` para recibir las
acciones de TikTok, Twitch, Kick y YouTube, además del `/ws` original que sigue
entregando las acciones TikTok. Los overlays de OBS pueden usar el mismo
reproductor o el overlay de alertas. En `bun run dev` el propio panel reproduce
el TTS: usa Piper si la regla tiene una voz `piper:...`, o la voz del sistema si
no la tiene.

En la app de escritorio las voces del sistema no se reproducen: solo se enrutan
al reproductor nativo las voces Piper y el soundboard. Para que una regla suene
dentro de `TikLive Multichat.exe`, elige una voz `piper:...`. El reproductor
nativo acepta WAV, MP3 y OGG; los sonidos del soundboard y el TTS de Piper usan
esos formatos.

Los medios se guardan en la carpeta de datos de la app. Las URLs aceptadas son
`/media/...` o `http(s)://...`.

El TTS ofrece las voces instaladas en Windows y las voces locales de Piper. La
app incluye el modelo `es_MX-claude-high`. Para añadir otra voz Piper, copia su
`.onnx` y `.onnx.json` en la carpeta `voices` de los datos de la app y pulsa
**Actualizar voces** en el constructor. Piper no usa el tono (`pitch`); ese
control solo afecta a las voces del sistema.

En la configuración de alertas puedes elegir el idioma de las mismas
(`es-MX` o `en`); los nombres de regalo se traducen antes de evaluar las reglas.
La opción **Solo comentarios en español** evita que el TTS lea comentarios
mayormente en inglés, pero permite mensajes en español con palabras o expresiones
en inglés. Ambos ajustes se guardan con `PUT /api/multichat/settings/alerts`.

## 7. OBS Studio

Hay **dos rutas oficiales** para meter el audio de las alertas y el TTS en OBS. Las
dos funcionan sin software extra: elige la que te convenga.

### 7.1 Las dos rutas de audio en OBS

#### Ruta A — Browser Source (cero software adicional)

El reproductor de acciones (`/overlays/actions.html?app=1`) es una página normal
que reproduce los sonidos y el TTS de las reglas.

1. En OBS, pulsa **+** en **Fuentes** y elige **Navegador**.
2. En **URL**, pega la URL del **Reproductor de acciones** que aparece en
   **Configuración → Audio** del panel (por ejemplo
   `http://127.0.0.1:8080/overlays/actions.html?app=1&visuals=0&obs=0`).
3. En **Controlar audio mediante OBS**, activa la casilla.
4. Acepta. El audio lo reproduce el propio navegador de OBS y entra en OBS como
   una fuente normal, sin capturar nada de Windows.

Ventajas: no instala nada y el audio ya entra mezclado en OBS. Inconveniente: el
audio sale por el dispositivo de Windows que usa OBS, así que **no** puedes
mandarlo a otra tarjeta o cable virtual.

#### Ruta B — Dispositivo de salida propio en la app nativa (100 % Rust)

El reproductor nativo de **TikLive Multichat.exe** reproduce por WASAPI, y su
dispositivo de salida se elige desde la propia app.

1. Instala [VB-Audio Virtual Cable](https://vb-audio.com/Cable/) (una sola vez) y
   ten sus altavoces o auriculares como salida normal de Windows.
2. En **Configuración → Audio → Dispositivo de salida de audio (App nativa)**,
   elige **CABLE Input** (o cualquier otra salida: auriculares, otro cable, etc.).
3. En OBS, pulsa **+** en **Fuentes** y elige **Captura de audio de aplicación**
   o, mejor, un **Entrada de audio** apuntando a **CABLE Output** (la salida del
   cable virtual).
4. Acepta. Todo lo que suene en la app entra en OBS por esa entrada.

Ventajas: el audio va **directo** a OBS, sin pasar por el mezclador de Windows y
sin capturar la ventana de la app; la ruta es 100 % nativa de Rust. Inconveniente:
requiere el cable virtual (gratuito) y una entrada de audio en OBS.

En ambas rutas la app de escritorio es la que produce el sonido: no hace falta
tener la ventana del panel visible.

### 7.2 Elegir el dispositivo de salida de la app nativa

En **Configuración → Audio → Dispositivo de salida de audio (App nativa)** puedes:

- **Ver la lista de salidas.** La primera entrada es siempre **Predeterminado del
  sistema**; las demás son las salidas de audio que expone Windows (auriculares,
  `CABLE Input`, etc.).
- **Actualizar dispositivos** si conectaste un cable virtual o un auricular
  después de abrir la app.
- **Probar salida**, que reproduce un tono corto por la salida elegida para
  confirmar que suene donde quieres.

El dispositivo se guarda en la configuración de la app, así que
**TikLive Multichat.exe** lo recupera al arrancar. Si el dispositivo desaparece
(lo desconectas o Windows lo renombra), la app **vuelve al predeterminado del
sistema** en lugar de quedarse muda, y te lo indica en el panel.

Esta sección solo aparece en la app de escritorio. En un navegador el audio lo
reproduce el propio navegador, así que no hay dispositivo que elegir: ahí usa la
**Ruta A**.

### 7.3 Integraciones de OBS

Además de las rutas de audio, hay dos integraciones independientes:

1. **Overlays por navegador**: las URLs clásicas de chat, alertas, objetivo,
   ranking y acciones siguen funcionando como Browser Source. Están disponibles
   en **OBS Studio → Overlays en OBS** y en la documentación de overlays. El
   overlay de alertas conecta solo al streamer real que el servidor está
   observando (los eventos falsos del demo solo llegan con `?demo=1` o
   `?username=demo`). Los botones **Saltar alerta** y **Saltar todas**, en la
   vista Alertas y en la barra de la vista previa OBS, envían
   `POST /api/overlays/alerts/control` y el servidor lo transmite por
   `/ws/multichat` a todas las instancias abiertas del overlay, incluida la
   browser source de OBS.

   Además, **Chat**, **Alertas**, **Objetivo** y **Ranking** tienen el
   interruptor **Feed multichat (sin sesión)** (activado por defecto), que hace
   que la URL —vista previa y Browser Source— use el feed unificado
   `/ws/multichat` (`?multichat=1`) en lugar de la sesión de TikTok: reciben en
   vivo los eventos multichat reales y las pruebas, sin necesidad de sesión
   abierta. **Encuesta** y **Ruleta** ya funcionaban siempre sobre
   `/ws/multichat`.

   La tarjeta **Vista previa del overlay** también ofrece **Iniciar prueba
   continua**: envía eventos simulados de TikTok, Twitch, Kick y YouTube con
   usuarios y mensajes realistas, regalos, follows, shares, suscripciones y
   ráfagas de likes. Puedes elegir el ritmo (**Lento ~3s**, **Normal ~1.5s** o
   **Rápido ~0.7s**) y detenerlo en cualquier momento; el indicador **EN VIVO**
   muestra cuántos eventos se han enviado. La prueba se detiene al cerrar o
   recargar el dashboard. Los botones individuales **Enviar evento de prueba**
   y la **prueba continua** recorren ahora el
   **pipeline real** de multichat aunque no haya ninguna sesión ni conexión
   activa: disparan las Reglas Unificadas (sonidos del soundboard, TTS Piper,
   acciones de OBS), suman puntos de ranking, avanzan contadores, votan la
   **encuesta activa** (la rotación envía votos numéricos cada dos pasos de
   chat cuando hay encuesta abierta) y giran la **ruleta real** cada 12
   eventos. Se reflejan en tiempo real en las 6 vistas previas y en cualquier
   Browser Source, porque viajan por `/ws/multichat`. Para un preview aislado
   (sin efectos ni historial) la API acepta `live: false`, y el botón Probar de
   cada regla siempre simula en privado.

   Las pestañas **Encuesta** y **Ruleta** de la vista previa cargan datos de
   demostración con `?demo=1` cuando todavía no existe una encuesta o ruleta
   real, para que puedas ajustar el diseño al instante. En la ruleta demo, el
   botón **Girar de prueba** lanza una animación local sin modificar la
   configuración guardada. Los botones **Copiar URL** y **Abrir en navegador**
   siguen entregando la URL limpia, sin `?demo=1`.

2. **Control por WebSocket v5**: en **OBS Studio → Conexión**, activa el control,
   usa `ws://127.0.0.1:4455` (o la URL configurada en OBS) y la contraseña de
   OBS si existe. La app puede listar escenas y cambiar la escena actual, y las
   reglas unificadas pueden usar `obsScene`.

La contraseña de OBS se guarda cifrada y no se muestra de vuelta. Sin conexión
WebSocket, los overlays y el cambio de escena clásico por `window.obsstudio`
siguen funcionando si el navegador de OBS está abierto.

### 7.4 Capturar solo el audio de la app (sin audio de escritorio)

El TTS de Piper y el soundboard se reproducen desde **TikLive Multichat.exe**
por WASAPI. Para que OBS reciba únicamente esos sonidos y no el audio del
sistema, usa una fuente de **Captura de audio de aplicación**:

1. En OBS, pulsa **+** en **Fuentes** y elige
   **Captura de audio de aplicación (BETA)**.
2. En **Propiedades → Aplicación**, selecciona **TikLive Multichat** (la lista
   muestra el nombre de la ventana; corresponde al ejecutable
   `TikLive Multichat.exe`). No selecciones `msedgewebview2.exe` ni
   **Captura de audio del escritorio**.
3. Acepta. En el **Mezclador de audio** debe aparecer una fuente llamada
   **TikLive Multichat**; sube su volumen y silencia **Escritorio** si lo usas
   para otras cosas.
4. Reproduce una regla de prueba o un pad del soundboard. La barra de la fuente
   **TikLive Multichat** debe moverse aunque el audio de escritorio esté
   silenciado.

Si la app no aparece en la lista, reproduce primero un sonido (o una regla con
voz Piper), vuelve a abrir **Propiedades** y refresca la lista. La sesión de
WASAPI se crea en el primer sonido y se mantiene mientras la app esté abierta.
OBS captura el proceso, así que la ventana del panel puede estar minimizada.

## 8. Puntos, rankings y estadísticas

- **Puntos y rankings** conserva el sistema original de TikTok: puntos por
  mensaje, likes, monedas, follow, share, suscripción y entrada, con cooldowns y
  reinicio por canal. Los datos se guardan en `points/<usuario>.json` dentro de
  la carpeta de datos.
- Twitch todavía **no acumula puntos** en esta versión; no se inventan métricas
  ni se mezclan identidades por nombre.
- **Estadísticas** muestra solo datos reales recibidos durante la sesión actual
  (eventos, picos de espectadores de TikTok, bits de Twitch, monedas/diamantes
  de TikTok). Las métricas sin datos no se muestran.

## 9. Persistencia y seguridad

Carpeta de datos: `%APPDATA%\app.tiklive.desktop`.

- Ajustes de Multichat: `multichat/settings.json` (cuentas, chat, OBS y
  preferencias).
- Reglas unificadas: `multichat/rules.json`.
- Contadores, soundboard, rueda y medios: `multichat/`, `media/`, `points/`,
  `rules.json`.
- Tokens de Twitch y contraseña de OBS: el servidor los guarda en su
  `SecretStorage`; sin almacén cifrado configurado (el caso actual del sidecar)
  viven solo en memoria y hay que re-autorizar tras cada arranque.

El sidecar Rust lanza `tiklive-server.exe` con `--data-dir` apuntando a esa
carpeta. La UI corre en el WebView2 del shell, sin acceso directo al sistema de
archivos. Las rutas `/api` y `/ws` validan Host/Origin y el token opcional. Los
tokens no se registran en logs ni se devuelven por la API.

## 10. Desarrollo, pruebas y compilación

Desde la raíz del repositorio, con Bun instalado:

```sh
bun install
bun run --filter @tiklive/client build
bun run dev                 # servidor + panel clásico en 127.0.0.1:8080
bun run tauri:dev           # app Tauri en modo desarrollo (sidecar en 127.0.0.1:8090)
bun run test                # suite de pruebas
bun run typecheck           # typecheck de todos los paquetes
bun run tauri:sidecars      # prepara los binarios sidecar (servidor + tiklive-native)
bun run tauri:build         # instalador NSIS + MSI
```

El instalador se escribe en
`apps/tauri-desktop/src-tauri/target/release/bundle/nsis/` (y el MSI en
`../bundle/msi/`). La compilación de Windows se puede ejecutar desde Windows; no
requiere firma para probarla. `tauri:sidecars` compila el servidor con
`bun build --compile` y `tiklive-native` con cargo, y los copia a
`apps/tauri-desktop/src-tauri/binaries/` con el sufijo del objetivo.

## 11. Limitaciones conocidas

- **Sin credenciales reales de Twitch en este entorno.** OAuth Device Code,
  EventSub y Helix están implementados y cubiertos con pruebas simuladas, pero
  no se ha podido validar una cuenta real. Hay que probarlo con un Client ID
  propio antes de confiar en el envío de chat en producción.
- **OBS WebSocket** está probado con un servidor simulado; no se ha conectado a
  una instalación real de OBS en este entorno.
- **TikTok es de solo lectura.** No hay envío de chat a TikTok.
- **Las reglas unificadas solo evalúan Twitch** en esta versión. Las reglas
  TikTok siguen en el editor clásico y su motor original.
- **Twitch no acumula puntos** ni se mezcla con el ranking de TikTok.
- El historial del Multichat vive en memoria y se limita al tamaño configurado;
  al cerrar la app se pierde (los puntos y reglas sí persisten).
- El instalador no está firmado; SmartScreen puede avisar.
- TikTok usa un protocolo web privado no oficial y puede cambiar sin aviso.

## 12. Solución de problemas

| Problema                                 | Comprobación                                                                                                                                                                                                                                        |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| La app no abre o muestra error de puerto | Cierra otro proceso en `127.0.0.1:8090` o ajusta `TIKLIVE_DESKTOP_PORT`.                                                                                                                                                                            |
| Twitch no conecta                        | Comprueba el Client ID, que la app sea Public, que el canal exista y que hayas completado la autorización.                                                                                                                                          |
| Twitch no envía mensajes                 | La cuenta debe tener los scopes `user:write:chat` y `user:bot`/`channel:bot`; el destino debe ser Twitch.                                                                                                                                           |
| OBS no conecta                           | Activa WebSocket v5 en OBS, usa el puerto 4455 y la contraseña correcta.                                                                                                                                                                            |
| No se oyen alertas                       | Revisa el volumen del reproductor y que la regla esté activa; la ventana de la app debe estar abierta (o un overlay de OBS reproduciendo). En la app de escritorio usa una voz `piper:...`: las voces del sistema no se reproducen de forma nativa. |
| OBS no captura el audio de la app        | Agrega **Captura de audio de aplicación (BETA)**, elige **TikLive Multichat** y reproduce un sonido para que Windows registre la sesión. No uses **Captura de audio del escritorio** ni `msedgewebview2.exe`.                                       |
| No aparecen los puntos antiguos          | Comprueba que la app usa `%APPDATA%\app.tiklive.desktop`; copia `points/` desde `%APPDATA%\tiklive` si vienes de una versión anterior.                                                                                                              |
| Desinstalar                              | Usa **Configuración de Windows → Aplicaciones** o el desinstalador del menú Inicio. Los datos de `%APPDATA%\TikLive Multichat` se conservan; bórralos manualmente si quieres empezar de cero.                                                       |
