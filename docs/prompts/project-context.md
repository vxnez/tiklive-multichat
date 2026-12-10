# Prompt maestro: contexto consolidado del proyecto

Prompt reutilizable para que un agente o analizador local resuma este repositorio en **un único
archivo Markdown** listo para cargarse en un chat. El insumo se genera con `bun run context:report`
(ver `scripts/context-report.ts`).

---

## Prompt

```text
Eres un analista de arquitectura de software. Trabaja en MODO DIRECTO: sin subagentes, sin
delegar y sin ejecutar tareas en paralelo.

OBJETIVO
Produce UN único archivo Markdown que consolide el contexto completo del proyecto para que otro
modelo pueda entenderlo sin acceso al repositorio.

FUENTE
- Ejecuta `bun run context:report` para generar `dist/context/PROJECT_CONTEXT.md` (solo lectura).
- Usa ese archivo y, si hace falta precisión, lee directamente los archivos del repositorio.
- No modifiques código, configuración, rutas ni dependencias. El único archivo que puedes escribir
  es el Markdown de salida.

EXCLUSIONES
- Omite node_modules, .git, target, dist, build, .repos, cobertura, artefactos y binarios.
- Omite .env, claves, certificados, cookies, HAR, logs y credenciales.
- Nunca incluyas valores de variables de entorno, tokens, contraseñas ni rutas absolutas del
  sistema. De las variables de entorno lista únicamente sus NOMBRES.

FORMATO DE SALIDA (secciones fijas, en este orden)
1. Resumen del proyecto: qué es, qué problema resuelve, quién lo usa.
2. Stack y versiones: runtimes, lenguajes, frameworks, gestores y versiones declaradas.
3. Árbol de archivos relevantes: estructura sin dependencias ni artefactos.
4. Módulos/archivos clave: propósito de cada paquete, puntos de entrada y flujos críticos.
5. Configuración y variables de entorno (solo nombres, nunca valores).
6. Estado/riesgos técnicos: deuda, acoplamientos, partes frágiles y supuestos.
7. Reglas/restricciones del repo: convenciones obligatorias que un cambio no puede romper.

REGLAS DE CALIDAD
- Sé concreto y verificable: cita rutas relativas y nombres de símbolos reales.
- Si algo no se puede confirmar desde el código, márcalo como supuesto, no lo inventes.
- Prioriza señal sobre volumen; evita repetir el mismo dato en varias secciones.
- Respeta el idioma del proyecto (español para la prosa, inglés para identificadores).
- Garantiza cero corrupción: no apliques formato masivo ni reescribas archivos existentes.
```

---

## Uso rápido

```bash
# 1. Generar el contexto consolidado (no contiene secretos)
bun run context:report

# 2. Opcional: revisar el Markdown antes de cargarlo
bun run context:report --out -

# 3. Cargar dist/context/PROJECT_CONTEXT.md en el chat junto con este prompt
```

## Garantías del generador

- **Solo lectura** sobre el repositorio: únicamente escribe el Markdown de salida.
- Excluye dependencias, artefactos de build, binarios y archivos sensibles.
- Redacta asignaciones con apariencia de secreto antes de embeber contenido.
- De `.env*` solo extrae nombres de variables; los valores se descartan.
- No se importa desde el runtime de la aplicación: no afecta builds ni pruebas.
