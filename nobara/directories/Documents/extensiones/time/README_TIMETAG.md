# TimeTags Omni (v6.1.0)

Userscript minimalista, 100 % local y de ultra bajo consumo para **Violentmonkey** (y gestores compatibles) orientado a guardar marcas de tiempo (*timestamps*), abrir momentos directamente en el VOD correspondiente, recordar automáticamente el último minuto visto y saltar a cualquier instante desde el teclado.

- **Núcleo TimeTags completo:** optimizado exclusivamente para **YouTube, Kick y Twitch**.
- **Atajo `Alt + I` universal:** funciona en **cualquier sitio web con video** (`*://*/*`, sin iframes) manteniendo un consumo de RAM prácticamente nulo cuando estás fuera de YouTube, Kick o Twitch.
- **Sin interacción con directos en vivo:** los clics en marcas o saltos de `Alt + I` durante un stream nunca retroceden ni manipulan el reproductor del directo; resuelven y abren el **VOD** en una pestaña nueva (o en segundo plano con clic central).
- **100 % privado y local:** sin servidores propios, sin telemetría ni dependencias externas.

---

## 1. Alcance por plataforma

| Ámbito | Funciones disponibles |
|---|---|
| **YouTube** (`youtube.com`, excluye Studio y Music) | Marcas en videos, Shorts y directos; lectura bajo demanda de timestamps en comentarios (`COMMENTS`); panel acoplado o flotante (`Alt + U`); apertura de nueva pestaña al marcar/saltar en directos; auto-reanudación en videos normales (incluye `F5`) y VODs terminados. |
| **Kick** (`kick.com`) | Marcas en directos, VODs (`/videos/uuid`) y clips; reloj real del directo; soporte de VODs **UUIDv7**; auto-vinculación Live $\rightarrow$ VOD; auto-reanudación Live $\rightarrow$ VOD y entre VODs. |
| **Twitch** (`twitch.tv`) | Marcas en directos, VODs (`/videos/id`) y clips; reloj real inmune a anuncios *pre-roll*; detección en tiempo real del VOD en grabación (`RECORDING`); auto-vinculación y auto-reanudación Live $\rightarrow$ VOD y entre VODs. |
| **Cualquier otra web** (`*://*/*`) | Modo ultra-ligero: solo activa el cuadro rápido `Alt + I` (+ `Esc`) sobre el video finito en primer plano. **No interactúa** con transmisiones en vivo fuera de YouTube, Kick y Twitch. |

---

## 2. Instalación

1. Instala **Violentmonkey** en tu navegador (Chrome, Edge, Brave, Opera, Firefox, etc.).
2. Crea un nuevo script (`+`) y pega el contenido completo de `timetags-lite.user.js`.
3. Guarda con `Ctrl + S` y recarga las pestañas abiertas.
4. Usa `Alt + T` para abrir/cerrar el panel, `a` para guardar una marca al instante (incluso con el panel cerrado) y `Alt + I` para saltar a un minuto exacto.

> Si vienes de versiones anteriores (`v2.x` en adelante), la migración de marcas antiguas de YouTube y la actualización de estructura se realizan automáticamente.

---

## 3. Cómo funciona el script (arquitectura)

### 3.1 Arranque y optimización de RAM
- **`@run-at document-start` mínimo:** en la fase inicial solo registra el *watchdog* de `Escape` (para cerrar `Alt + I` siempre con **1 sola pulsación**) antes de que carguen los handlers del sitio.
- **Modo mínimo universal (`!IS_TIMETAGS_SITE`):** en cualquier página que no sea YouTube, Kick o Twitch, el script **no** lee almacenamiento, **no** inyecta CSS del panel, **no** crea observadores de ruta ni registra listeners entre pestañas; solo deja activo el atajo `Alt + I`.
- **Carga perezosa de base de datos (`getStore()`):** en YouTube, Kick y Twitch la base principal (`timetags_omni_v1`) permanece sin leerse (`null`) al abrir pestañas, y solo se carga si guardas una marca (`a`), abres el panel (`Alt + T`) o entras a la Biblioteca Completa.
- **Inyección perezosa de CSS:** los estilos de `Alt + I` y del panel `Alt + T` se inyectan únicamente la primera vez que los utilizas.
- **Limpieza y cachés acotadas:** las cachés de metadatos de API están limitadas a 24–30 entradas recientes (`setBounded`), el archivado automático de directos caducados corre como máximo una vez cada 24 horas (`lastArchiveTs`), y al cerrar el panel `Alt + T` se destruye su DOM y se libera de memoria la caché de comentarios escaneados.

### 3.2 Almacenamiento local (`GM_getValue` / `GM_setValue`)

| Clave | Propósito |
|---|---|
| `timetags_omni_v1` | Marcas activas organizadas en `platforms → channels → videos → tags`. |
| `timetags_omni_history_v1` | Archivo histórico (> 60 días de Kick y Twitch). Solo se lee al abrir `Historial` en la Biblioteca. |
| `timetags_omni_resume_v1` | Progreso automático de reproducción (tope de **100 registros** y **30 días**). Completamente separado de tus marcas manuales. |
| `timetags_omni_config_v1` | Preferencias del usuario (atajos, incluir URL al copiar, modo flotante, auto-reanudar, etc.). |
| `timetags_xtab_cmd_v1` / `_ack_v1` | Coordinación de saltos hacia pestañas con el VOD ya abierto (incluye `senderTabId` y versión de protocolo). |
| `timetags_hub_cmd_v1` / `_ack_v1` | Reutilización de la pestaña de Biblioteca Completa para no abrir duplicados. |

### 3.3 Arquitectura "Cero interacción con directos en vivo" (VOD-first)
- **Bloqueo en reproductores en vivo:** el script no manipula Seekbars, no activa buffers DVR ni modifica `video.currentTime` sobre una pestaña en vivo (`seekToVod()` incluye un bloqueo duro si `detectMediaContext()?.isLive` es `true`, salvo carga inicial explícita con `#tt_seek=` en nueva pestaña).
- **Aislamiento entre pestañas (`CMD_KEY`):** las pestañas en directo ignoran los comandos de salto entre pestañas; solo responden pestañas de VODs/videos ya abiertos.
- **Resolución de VOD al hacer clic (`openMoment`):**
  - **En VODs o videos ya subidos (`isLive: false`):** el clic izquierdo en `MINE` / `COMMENTS` salta en la misma pestaña; desde `MOMENTS` / `Biblioteca` / `Historial` reutiliza una pestaña abierta con ese VOD o abre una nueva.
  - **En directos de Kick y Twitch:** resuelve y vincula el VOD del stream (en Twitch incluso mientras sigue en emisión en estado `RECORDING`, y en Kick mediante **UUIDv7**). Si el VOD existe, abre o reutiliza la pestaña del **VOD** en el minuto exacto; si el canal desactivó archivos o el VOD aún no está disponible, muestra un aviso claro sin abrir el directo ni enviar a un 404.
  - **En directos de YouTube:** al compartir la misma URL (`watch?v=ID`) entre directo y VOD, el clic abre una **nueva pestaña** con `&t=<seg>s#tt_seek=<seg>` dejando intacta la pestaña del directo original.
  - **Clic central (rueda del mouse):** unificado en **todos los menús** (`MINE`, `COMMENTS`, `MOMENTS`, `Biblioteca Completa` e `Historial`); previene el autoscroll en `mousedown` y abre siempre una pestaña nueva en **segundo plano** (`active: false`).
- **Ajuste fino (`-1s` / `+1s`):** en directos solo actualiza el tiempo guardado sin tocar el reproductor.

### 3.4 Captura de marcas (`a`) y precisión en directos
- **Metadatos en vivo:** al detectar un directo en Kick o Twitch, `ensureLiveMeta()` obtiene `livestream.id` / `stream.id`, título y hora de inicio UTC (`streamStartMs`). En Twitch consulta `stream` y `ARCHIVE` VODs en una sola petición GraphQL.
- **Inmunidad a anuncios *pre-roll* / *mid-roll*:** en Kick y Twitch, `captureMarkSeconds()` ignora `video.duration` y `video.currentTime` mientras haya anuncios (`isTwitchOrKickAdPlaying`), calculando el minuto real mediante el reloj visible del directo (`.live-time`, `stream-uptime`, controles) o `Date.now() - streamStartMs`. En YouTube evita guardar marcas accidentales durante `.ad-showing`.
- **Reconciliación automática:** si se guarda una marca antes de recibir `liveStreamId` (bajo clave temporal por fecha), al llegar los metadatos se fusiona automáticamente dentro de la sesión real para no dejar marcas huérfanas.

### 3.5 Auto-Reanudación inteligente (Resume automático)
- **Activada por defecto** (desactivable desde `⚙` $\rightarrow$ *Recordar último minuto*).
- **Cero impacto en reproducción:** no usa temporizadores ni `timeupdate` constantes. Solo guarda el progreso al cerrar/recargar (`pagehide`, `beforeunload`), cambiar de pestaña/minimizar (`visibilitychange`) o navegar dentro de la web (`yt-navigate-start`, `window.navigation`).
- **Reglas de guardado y limpieza:**
  - Requiere un avance mínimo de **15 segundos** (`sec >= 15`).
  - En VODs y videos de YouTube exige duración total $\ge$ **60 segundos** (ignora YouTube Shorts y clips). Si llegas a los **últimos 15 segundos** (habiendo superado `45 s`), elimina el progreso para que el video vuelva a empezar desde `0:00` en el futuro.
  - En directos de Twitch y Kick guarda la marca junto a `liveStreamId` y `streamStartMs` (o ya vinculada al VOD).
- **Comportamiento al abrir:**
  - **Twitch y Kick:** si cierras un directo y luego abres su **VOD** (30 minutos después o al día siguiente, incluso si el stream sigue en emisión en vivo), lo empareja automáticamente y salta al minuto donde lo dejaste. Igual al alternar entre distintos VODs.
  - **YouTube:** reanuda en videos normales (incluyendo tras recargar con `F5`, diferenciando una recarga de abrir un enlace nuevo con `&t=`) y en directos una vez que finalizan y pasan a VOD. Mientras un directo de YouTube siga en vivo, no te saca de la emisión actual.
  - **Prioridad:** cualquier enlace abierto desde TimeTags (`#tt_seek=`) o URL con `?t=` nuevo tiene prioridad absoluta sobre la auto-reanudación.

### 3.6 Panel compacto, Biblioteca Completa e Historial
- **Panel (`Alt + T`):** pestañas `MINE`, `COMMENTS` (solo YouTube) y `MOMENTS` (agrupado por canal y mes actual/anterior); importador masivo de listas pegadas; edición de notas en vivo; exportación e importación de backup JSON (`v2`).
- **Biblioteca Completa (`https://www.youtube.com/robots.txt#timetags`):** pestaña dedicada independiente, búsqueda global (`/`), filtros por plataforma, verificación masiva `✓ Auto-Check`, filtro de pendientes `! (N)` y vista `Historial` bajo demanda (activos + marcas > 60 días de Kick/Twitch archivadas automáticamente).

### 3.7 Salto rápido (`Alt + I`)
Cuadro centrado con reloj actualizado en vivo y validación de rango antes de saltar:

| Entrada | Interpretación | Resultado |
|---|---|---|
| `1 33` | 1 h 33 m | `1:33:00` |
| `1 33 10` | 1 h 33 m 10 s | `1:33:10` |
| `4 44s` | 4 m 44 s | `4:44` |
| `1 4 44s` | 1 h 4 m 44 s | `1:04:44` |
| `25` | 25 m | `25:00` |
| `45s` | 45 s | `0:45` |

- En feeds con múltiples videos (como redes sociales), selecciona automáticamente **un solo video** priorizando reproducción activa, audio, área visible y cercanía al centro de la pantalla.
- En directos de YouTube, Kick y Twitch, confirmar con `Enter` abre el **VOD** en una nueva pestaña en ese minuto sin tocar el directo en vivo.

---

## 4. Atajos de teclado

Los atajos con `Alt` admiten tanto Alt izquierdo como Alt derecho (`AltGr`).

| Atajo | Contexto | Acción |
|---|---|---|
| `Alt + T` | YT / Kick / Twitch | Abre o cierra el panel (al cerrar libera DOM y caché de comentarios) |
| `a` | YT / Kick / Twitch | Guarda marca en el segundo actual (funciona con el panel cerrado) |
| `Alt + [` / `` ` `` | YT / Kick / Twitch | Resta 1 s a la marca seleccionada (`Shift` = −5 s) |
| `Alt + ]` / `+` | YT / Kick / Twitch | Suma 1 s a la marca seleccionada (`Shift` = +5 s) |
| `Alt + I` | **Cualquier sitio** | Abre *Ir al tiempo exacto* (`Esc` 1 sola vez lo cierra siempre) |
| `Alt + U` | YouTube | Alterna panel acoplado a la derecha / flotante |
| `/` | Biblioteca Completa | Enfoca el buscador |

---

## 5. Registro de fallos detectados y correcciones (Historial técnico)

### De `v5.1.0` a `v5.2.0`
- **Fallo en primer salto DVR de Kick:** un bucle fijo corto fallaba antes de que cargara el manifiesto DVR $\rightarrow$ se migró a espera por eventos del `<video>` (luego reemplazada por apertura directa en VOD).
- **Clics en momentos abrían el directo o ignoraban el VOD abierto:** se agregó vinculación perezosa al hacer clic (`resolveLinkedMeta`) y prioridad de respuesta para pestañas con el VOD ya abierto.
- **Doble pulsación de `Esc` en `Alt + I`:** los handlers del sitio interceptaban el primer `Escape` $\rightarrow$ se movió el *watchdog* de `Escape` a `@run-at document-start` en fase de captura sobre `window`.
- **Directos fantasma y descalibración del reloj:** rechazo de marcas en canales offline sin reproducción y filtrado de contadores con prefijo `-`/`+`.

### `v5.3.0` — Abandono de interacción con directos y corrección del primer guardado
- **Eliminación de control sobre streams en vivo:** se removió toda manipulación de seekbars DVR, `ArrowLeft` y saltos sobre pestañas en vivo. Todos los menús (`MINE`, `COMMENTS`, `MOMENTS`, `Biblioteca`, `Historial`) y `Alt + I` se unificaron para abrir/reutilizar el VOD con soporte homogéneo de clic central en segundo plano.
- **Error en primer guardado (`a`) en Twitch por anuncios *pre-roll*:** durante un anuncio de 30 s, `video.duration` finito hacía creer que no era directo y guardaba el segundo del anuncio (`0:08`). Se pasó a usar `currentMedia.isLive`, `streamStartMs` y selectores externos de uptime (`.live-time`).
- **Primera marca huérfana por carrera de API:** al llegar `liveStreamId` después de guardar la primera marca bajo clave por fecha, la marca dejaba de verse en `MINE` $\rightarrow$ se añadió `reconcileTemporaryLiveEntry()` y consulta GQL combinada en Twitch.
- **Falsos "directo terminado":** los timeouts o errores de red marcaban el canal como offline $\rightarrow$ ahora solo se marca offline ante HTTP 200 válido sin transmisión activa.
- **Canal genérico `Twitch VOD`:** migración automática al canal real una vez resuelto el `owner.login`.
- **Crash en YouTube fuera de `/watch` y `/shorts/`:** `sm[1]` sobre `null` lanzaba `TypeError` en inicio/búsquedas/canales $\rightarrow$ protegido con comprobación segura.
- **Pérdida de notas editadas en Biblioteca (`Hub`) y falsos vivos:** flush forzado antes de re-leer `GM_getValue`, filtrado de subpáginas `/videos`, `/clips`, `/about`, `/schedule` como falsos directos y resolución perezosa en `Historial`.

### `v6.0.0` — Enfoque YT/Kick/Twitch, `Alt + I` universal y solución Kick UUIDv7
- **Error `404` al abrir VODs de Kick:** Kick migró las URLs de VODs a **UUIDv7**, mientras endpoints antiguos seguían devolviendo UUIDv4 heredados que daban 404 en la web $\rightarrow$ se añadió `@connect web.kick.com` y consulta a `web.kick.com/api/v1/channels/<id>/videos`, conversión de UUIDv4 $\rightarrow$ `vod_id`, auto-reparación de enlaces UUIDv4 ya guardados y aviso previo si el VOD no está disponible.
- **Primer clic en Twitch movía el stream en vivo tras editar/recargar:** se añadió identificador `senderTabId` + versión de protocolo en `CMD_KEY` y bloqueo duro dentro de `seekToVod()` contra cualquier página en vivo.
- **Reducción de tamaño y RAM:** núcleo de TimeTags restringido a YouTube, Kick y Twitch; `@match *://*/*` en modo mínimo para `Alt + I` con selección inteligente del video más centrado y en reproducción; carga perezosa de `storeCache` y CSS; archivado limitado a 1 vez cada 24 h; liberación de caché de comentarios al cerrar el panel.

### `v6.1.0` — Auto-Reanudación automática sin impacto en RAM
- **Implementación de `timetags_omni_resume_v1`:** guardado automático al salir/ocultar/recargar/navegar SPA sin listeners continuos ni mezcla con las marcas manuales, cubriendo Directo $\rightarrow$ VOD (Twitch y Kick incluso con el directo aún en emisión), VOD $\leftrightarrow$ VOD y videos/recargas `F5` en YouTube (excluyendo Shorts y clips).

---

## 6. Limitaciones conocidas

- **VODs en Kick durante el directo o desactivados:** si el streamer desactivó los archivos VOD o Kick aún no publicó el registro accesible en `web.kick.com`, el script mostrará el aviso correspondiente en lugar de abrir una pestaña con error 404.
- **YouTube Live compartiendo URL:** al no existir una página VOD separada mientras dura la emisión, la auto-reanudación solo actúa cuando el directo finaliza y pasa a VOD (aunque tus marcas guardadas sí abren una pestaña nueva en el minuto elegido en cualquier momento).
- **Bloqueos temporales de API / Cloudflare:** si `kick.com`, `web.kick.com` o `gql.twitch.tv` bloquean o limitan peticiones desde tu red, la auto-vinculación automática puede fallar; en ese caso sigue disponible la vinculación manual `[+]` al abrir el VOD.
- **Navegación SPA sin `window.navigation`:** en navegadores que no implementan la *Navigation API* (como Firefox), la transición interna entre dos VODs dentro de Kick/Twitch sin recargar ni cambiar de pestaña puede depender de los eventos de visibilidad o cierre de pestaña.

---

## 7. Permisos declarados

| Permiso | Uso |
|---|---|
| `GM_getValue` / `GM_setValue` | Almacenamiento local de marcas, historial, progreso de reanudación, configuración y mensajería entre pestañas. |
| `GM_addStyle` | Inyección perezosa de estilos del panel y del cuadro `Alt + I`. |
| `GM_setClipboard` | Copiado de listas de marcas (con respaldo `navigator.clipboard`). |
| `GM_openInTab` | Apertura en primer o segundo plano de VODs, pestañas nuevas y Biblioteca Completa. |
| `GM_addValueChangeListener` | Sincronización entre pestañas y salto en VODs ya abiertos. |
| `GM_xmlhttpRequest` (`@connect kick.com`, `web.kick.com`, `gql.twitch.tv`) | Consulta de metadatos de directos y resolución de VODs (incluyendo UUIDv7 en Kick). |
| `window.focus` | Traer al frente la pestaña del VOD al reutilizarla con clic izquierdo. |
| `@noframes` | Evita ejecutar el script dentro de iframes (anuncios, chats o embeds), manteniendo el consumo de RAM al mínimo. |
| `@run-at document-start` | Registra el cierre rápido con `Esc` antes que los listeners del sitio. |

---

## 8. Licencia

Uso libre y modificable. Puedes adaptarlo, corregir errores o redistribuirlo citando el repositorio original.
