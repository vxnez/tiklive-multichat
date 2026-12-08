# Auditoría UX/UI y funcional — TikLive Multichat

Fecha: 3 de diciembre de 2026  
Alcance: dashboard multichat, estados de conexión, simulador local, reglas/alertas, OBS, estadísticas, puntos, configuración y TTS.  
Método: lectura del código real, contratos, rutas HTTP/WebSocket, ejecución de typecheck, pruebas automatizadas y comprobación de referencias DOM. No se dispuso de credenciales reales de Twitch ni de una instancia real de OBS, por lo que las integraciones externas se validaron con simulaciones y pruebas de contrato.

## 1. Contexto técnico comprobado

- Escritorio Electron con `contextIsolation`, preload limitado y almacenamiento cifrado de secretos.
- Frontend del dashboard en HTML, CSS y JavaScript sin framework.
- Servidor en TypeScript con Effect; TikTok se conserva mediante el `SessionManager` original.
- Twitch se integra con OAuth Device Code, EventSub WebSocket y envío por Helix.
- OBS se integra mediante WebSocket v5.
- Contratos unificados en `packages/contracts/src/multichat.ts` y reglas en `packages/contracts/src/rules.ts`.
- Dashboard nuevo en `examples/overlays/multichat.html`, `app/multichat.js` y `app/multichat.css`.

## 2. Problemas detectados

### 2.1 Estados de conexión ambiguos

- El contrato solo admitía `disconnected`, `connecting`, `connected`, `reconnecting`, `waiting` y `error`.
- No existían estados explícitos para inicialización, autenticación ni plataforma desactivada.
- La etiqueta `connected` se presentaba como «En vivo», mezclando conexión técnica con transmisión activa.
- Una plataforma desactivada podía seguir mostrando un estado de conexión, sin explicar que estaba apagada.
- Los errores y reintentos no siempre mostraban el número de intento ni una acción de reintento contextual.

### 2.2 OBS con indicadores potencialmente contradictorios

- El dashboard y la sección OBS leían el mismo estado, pero la pantalla de escenas dependía de `loadStatus()` después de cambiar de escena.
- Si la respuesta o el evento de estado se perdía, el selector podía quedar desactualizado hasta remontar la vista.
- No se distinguía con suficiente claridad entre conexión WebSocket y transmisión en vivo.

### 2.3 Simulador local inexistente

- Las pruebas de mensajes dependían de una conexión real.
- No había forma de generar follows, regalos, bits, raids, suscripciones u otros eventos sin plataformas conectadas.
- No existía una marca de procedencia que permitiera separar datos reales de datos de prueba.

### 2.4 Contaminación potencial de datos reales

- Sin una marca `simulated`, los eventos de prueba podían afectar contadores, actividad, estadísticas o rankings.
- El historial del hub no distinguía eventos sintéticos.

### 2.5 Reglas poco explicativas y genéricas

- Todos los eventos compartían campos ambiguos como «Cantidad mínima» o «Valor», sin unidad.
- No había campos de longitud de mensaje, cantidad de regalos, tier ni explicaciones contextuales.
- No existían plantillas predeterminadas.
- No había prueba por regla ni historial de ejecuciones visible.
- Las reglas unificadas se evaluaban solo en Twitch, pero la interfaz no lo explicaba con suficiente claridad.

### 2.6 TTS limitado

- No había selector de voces del sistema, vista previa ni control de tono.
- No se distinguía si una voz era local o remota.
- No existían opciones de voz por regla más allá de un campo de texto opcional.

### 2.7 Ranking de puntos rígido

- Solo se mostraban los primeros 50 usuarios.
- No había búsqueda, expansión progresiva ni indicador de usuarios mostrados.
- No se explicaba que el almacén de puntos actual es de TikTok.

### 2.8 Configuración sin retroalimentación persistente

- Los formularios solo mostraban toasts.
- No se distinguía entre guardando, guardado, aplicando y error.
- Un toast podía desaparecer antes de que el usuario entendiera el resultado.

### 2.9 Accesibilidad y consistencia visual

- Algunos estados dependían principalmente del color.
- Faltaban regiones `aria-live` para simulador, pruebas de reglas y guardado.
- Los espaciados y tamaños de algunos controles no seguían una escala única.
- Había iconos Unicode usados como acciones (editar/eliminar), sin una familia iconográfica consistente.

## 3. Componentes afectados

- `examples/overlays/multichat.html`
- `examples/overlays/app/multichat.js`
- `examples/overlays/app/multichat.css`
- `examples/overlays/overlays/actions.html`
- `packages/contracts/src/multichat.ts`
- `packages/contracts/src/rules.ts`
- `packages/server/src/multichat/MultichatService.ts`
- `packages/server/src/multichat/MultichatHub.ts`
- `packages/server/src/http.ts`
- `packages/server/src/multichat/MultichatHttp.test.ts`

## 4. Mejoras visuales identificadas

- Unificar tokens de color, radios, sombras, tipografía y espaciado.
- Añadir estilos específicos para estados `initializing`, `authenticating` y `disabled`.
- Incorporar una banda visible de «MODO DE PRUEBA» y badges «PRUEBA» en mensajes y alertas simuladas.
- Organizar el simulador en una cuadrícula compacta con campos que aparecen según el evento.
- Añadir notas contextuales en reglas, con unidades y ejemplos.
- Mostrar estados inline de guardado en los formularios.
- Mantener una jerarquía clara entre cabecera, filtros, chat, compositor y herramientas.

## 5. Mejoras funcionales identificadas

- Ampliar la máquina de estados de conexión y derivar un estado efectivo por plataforma.
- Separar conexión de transmisión en vivo en los textos.
- Hacer que el cambio de escena OBS consuma la confirmación real y actualice el estado compartido de inmediato.
- Implementar un simulador local con aislamiento por marca `simulated`.
- Excluir eventos simulados de contadores, actividad y estadísticas reales.
- Añadir plantillas de reglas, campos dinámicos, prueba por regla e historial.
- Añadir selección, vista previa y tono de voz.
- Implementar paginación progresiva y búsqueda en el ranking.
- Añadir retroalimentación inline en todos los formularios.

## 6. Riesgos de regresión

- Cambios en el contrato de estados: cualquier consumidor que asuma solo seis estados debe tolerar los nuevos.
- Cambios en `UnifiedRuleTrigger`: los campos nuevos son opcionales, pero las reglas antiguas deben seguir evaluándose.
- El simulador emite acciones visibles a overlays; debe seguir sin ejecutar OBS, webhooks ni envíos reales.
- La paginación de puntos debe conservar el orden y no mezclar usuarios de plataformas distintas.
- El cambio de escena OBS no debe bloquear la interfaz si la respuesta no incluye estado.
- Los eventos simulados no deben persistir en el historial real ni en rankings.

## 7. Plan de implementación

1. Ampliar contratos de estado, simulación y reglas.
2. Aplicar tokens y estilos de estados, simulador, feedback y pruebas.
3. Reescribir la cabecera de estado y las tarjetas del dashboard.
4. Añadir simulador local y aislamiento de datos simulados.
5. Mejorar reglas: campos dinámicos, plantillas, TTS, prueba e historial.
6. Corregir la sincronización inmediata de OBS.
7. Añadir paginación progresiva y búsqueda de puntos.
8. Añadir feedback inline a configuración.
9. Verificar typecheck, pruebas y referencias DOM.

## 8. Criterios de aceptación

- [x] Existe una máquina de estados explícita y estados efectivos por plataforma.
- [x] TikTok, Twitch y OBS muestran texto, icono/indicador y acción, no solo color.
- [x] Una plataforma desactivada se muestra como desactivada.
- [x] El simulador funciona sin conexiones reales.
- [x] Los eventos simulados se marcan y no alteran estadísticas reales.
- [x] Las reglas tienen campos específicos, unidades, ayuda y plantillas.
- [x] Se puede probar una regla y ver su resultado.
- [x] El cambio de escena OBS actualiza el estado compartido sin remontar la vista.
- [x] El ranking se expande y se puede buscar.
- [x] Los formularios muestran estados de guardado.
- [x] Se pueden listar, seleccionar y probar voces del sistema.
- [x] Typecheck y pruebas automatizadas pasan.

## 9. Limitaciones de la auditoría

- No se verificaron conexiones reales de Twitch, TikTok u OBS por falta de credenciales/instancia.
- No se realizaron capturas visuales de la aplicación empaquetada en esta fase.
- La reconexión de TikTok depende del `SessionManager` existente; la interfaz refleja su estado, pero no se sustituyó ese motor.
- Las reglas unificadas siguen evaluándose solo sobre Twitch para no duplicar el motor de reglas TikTok.
- El almacén de puntos sigue siendo de TikTok; Twitch no acumula puntos en esta versión.
