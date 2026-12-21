# SpiderMonkey TV

Reproductor de escritorio para Windows (Electron) con TV en vivo, **Deportivos** (marcadores ESPN en tiempo real + canales HD verificados), Películas y Series en una interfaz **Obsidian Electric Blue**.

## Características principales
- **Interfaz Obsidian Electric Blue** con todos los popups, modales y confirmaciones de cierre unificados al mismo tema.
- **Splash animado de inicio:** el mono araña baja por un hilo de seda luminoso, teje sus telarañas en el televisor y se acomoda para ver TV.
- **Sección `DEPORTIVOS`:** marcadores en vivo (Fútbol, NBA, NFL, MLB, NHL, Tenis, UFC, F1) vía ESPN, filtros por deporte/estado, búsqueda instantánea y canales deportivos verificados en vivo (portal HD + streams directos verificados). Al salir de un canal deportivo vuelves directamente a `DEPORTIVOS` conservando tus filtros.
- **Controles de escritorio optimizados:**
  - Control de volumen y *mute* siempre visible en TV en vivo/Deportivos y en VOD (con soporte de rueda del ratón y persistencia).
  - Salto instantáneo en buffer (`0 ms` sin reiniciar FFmpeg) y barra de tiempo sin demoras.
  - Reparación automática H.264 cuando un códec no muestra imagen (`error.code 3/4` o sin fotogramas tras pocos segundos).
  - Parada automática del audio de TV de fondo al cambiar de apartado o abrir Películas / Deportivos / Catálogo.
  - Pantalla completa limpia con ocultado automático de barras y cursor.
- **Transmisión DLNA / UPnP** integrada para enviar contenido a tu Smart TV.

## Descarga (Windows x64)
En la pestaña **Releases** del repositorio:
- **`SpiderMonkeyTV-Setup-3.1.7.exe`** — Versión instalable (asistente NSIS con accesos directos y desinstalador).
- **`SpiderMonkeyTV-Portable-3.1.7.exe`** — Versión portable en un solo ejecutable.
- **`SpiderMonkeyTV-Portable-3.1.7-win-x64.zip`** — Versión portable comprimida lista para descomprimir y ejecutar.

## Pruebas QA
```powershell
node --test tests\qa.test.js
```

## Compilar Portable e Instalable
```powershell
node scripts\build-releases.js
```
> Requiere `electron-builder` y `rcedit` disponibles en `BUILDER_TOOLS_DIR` o instalados en un directorio de herramientas externo para mantener ligero `data\resources\app\node_modules`.

## Estructura
- `data/resources/app/` — Código fuente de la aplicación Electron (proceso principal, servicios locales, proxy HLS/MPEG-TS, relay FFmpeg, interfaz y assets).
- `tests/qa.test.js` — Suite automatizada de QA (sintaxis, seeks reales de FFmpeg, verificación en vivo de canales deportivos, pruebas VM de controles y validaciones de branding/iconos).
- `scripts/build-releases.js` — Script para incrustar el icono en el `.exe` y generar las compilaciones Portable e Instalable.
