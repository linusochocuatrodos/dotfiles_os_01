Core/dotfiles-manager.md:

# Gestor de copias de configuración (`dotfiles-manager`)

`Core/dotfiles-manager.sh` mantiene copias versionables y seguras de archivos o carpetas de `$HOME` separadas por distribución Linux, sin guardar rutas personales absolutas dentro del repositorio. Está pensado para **Nobara**, **Kali**, **Ubuntu**, **Arch** y cualquier distribución con Bash (4+), Git y rsync, incluyendo repositorios compartidos en GitHub entre varias PCs o usuarios.

## Estructura del repositorio

```text
/home/<usuario>/Git/linux/
├── Core/
│   ├── dotfiles-manager.sh     # Punto de entrada CLI y menú interactivo
│   ├── dotfiles-manager.md     # Documentación
│   └── lib/
│       ├── core.sh             # Base, bloqueo, detección de distro, rutas y registro .tsv
│       ├── ops.sh              # add, sync, status, diff, restore, rollback, list, remove
│       └── git_security.sh     # Guardia de secretos, audit, git-manual, git-auto y doctor
├── .dotfiles/
│   ├── excludes                # Patrones rsync ignorados (cachés, temporales, .git/)
│   └── distros/<distro>/       # Registro registry.tsv de cada distribución
├── nobara/                     # Se crea automáticamente al agregar rutas en Nobara
│   ├── files/
│   └── directories/
├── kali/                       # Se crea automáticamente al agregar rutas en Kali
│   ├── files/
│   └── directories/
└── common/                     # Capa opcional compartida entre todas las distros
    ├── files/
    └── directories/

| Origen local          | Destino en Nobara (`auto`)         | Destino en Kali (`auto`)         |
| --------------------- | ---------------------------------- | -------------------------------- |
| `$HOME/.zshrc`        | `nobara/files/.zshrc`              | `kali/files/.zshrc`              |
| `$HOME/.config/kitty` | `nobara/directories/.config/kitty` | `kali/directories/.config/kitty` |

Detección automática y cambio de distribución

  - Por defecto trabaja en modo auto, leyendo el ID de /etc/os-release (por
    ejemplo nobara, kali, ubuntu).
  - Al usar add, las rutas se guardan directamente en la carpeta de la
    distribución activa sin preguntas intermedias.
  - Desde el menú, la opción 9) distribucion permite:
      - Volver a auto.
      - Elegir entre las distribuciones ya registradas en el repositorio.
      - Seleccionar common si querés guardar archivos compartidos para todas tus
        PCs.
      - Agregar una distribución nueva (por ejemplo ubuntu): su carpeta se crea
        recién al registrar la primera ruta con add, y podés usarla sólo en esa
        sesión o guardarla fija para esa PC en ~/.config/dotfiles-manager/distro
        (fuera del repositorio Git).

Modos de uso

1. Menú interactivo (por defecto)

cd "$HOME/Git/linux"
./Core/dotfiles-manager.sh

Muestra arriba un resumen en vivo (rama, cambios pendientes, distribución
activa, total de registros y tamaño de .git/). Al agregar rutas podés arrastrar
y soltar archivos o carpetas directamente (soporta comillas, espacios escapados,
~/ y URIs file://).

2. Línea de comandos (CLI)

./Core/dotfiles-manager.sh add "$HOME/.config/kitty" "$HOME/.zshrc"
./Core/dotfiles-manager.sh add -d ubuntu "$HOME/.bashrc"
./Core/dotfiles-manager.sh sync
./Core/dotfiles-manager.sh status
./Core/dotfiles-manager.sh diff
./Core/dotfiles-manager.sh restore --dry-run
./Core/dotfiles-manager.sh git-manual

En sync, diff, restore y remove también podés indicar rutas relativas a $HOME
(.config/kitty) o rutas dentro del repo (nobara/directories/.config/kitty).

Comandos principales

  - add [-d NOMBRE] [OPCIONES] RUTA...: registra archivos o carpetas bajo $HOME
    en la distribución activa (o la indicada con -d).
  - sync [-d NOMBRE | --all-distros] [--dry-run] [--prune-missing]: copia
    cambios hacia el repositorio comparando contenido real (--checksum, sin
    falsos positivos tras git clone). Si falta una ruta en $HOME, conserva la
    copia salvo que indiques --prune-missing. Además, exporta de forma segura el
    bloque de $HOME/.bashrc anterior al marcador # FIN hacia
    $HOME/Documents/configuracion/bash/bashrc.txt, normalizando rutas personales
    a $HOME y bloqueando cualquier clave o token accidental (en --dry-run
    muestra el diff sin modificar archivos).
  - status: vista previa de sync + estado de Git y tamaño de .git/.
  - diff [--to-repo | --to-home] [RUTA...]: muestra el diff unificado coloreado
    entre $HOME y el respaldo.
  - restore [-d NOMBRE] [--safe | --mirror] [--dry-run] [RUTA...]: aplica common
    (si existe) y luego la distribución elegida tras confirmar escribiendo SI:
      - --safe: modo seguro, no sobrescribe archivos existentes en $HOME.
      - Normal (sin flag): actualiza archivos del respaldo sin borrar extras
        locales.
      - --mirror: deja cada carpeta registrada idéntica al respaldo (borra
        extras locales).
  - rollback [--list | ID]: revierte una restauración usando los snapshots
    creados automáticamente antes de modificar $HOME en
    $XDG_STATE_HOME/dotfiles-manager/backups/ (fuera del repositorio Git).
  - list [-d NOMBRE | --all-distros]: lista todas las rutas registradas,
    marcando con * la distribución activa.
  - remove [-d NOMBRE] [--purge] [-n] RUTA...: quita una ruta del registro
    (--purge también borra la copia del repo).
  - distro [list | set NOMBRE | reset]: consulta, fija o restablece a auto la
    distribución en esa PC.
  - excludes [show | edit | init | path]: gestiona .dotfiles/excludes (cachés,
    temporales, locks y .git/ anidados).
  - audit: escanea las copias del repositorio en busca de claves privadas,
    tokens o archivos riesgosos.
  - doctor: verifica herramientas, versiones, comando de instalación según
    distro (dnf/apt/pacman), symlinks, solapamientos y tamaño total.

Publicación en GitHub (git-manual y git-auto)

  - git-manual (opción 11): ejecuta git add -A, audita secretos en lo preparado,
    pide el nombre del commit y le agrega fecha y hora (Mensaje [YYYY-MM-DD
    HH:MM:SS]), y al hacer git push solicita usuario de GitHub y Token (PAT) /
    contraseña oculta mediante GIT_ASKPASS en memoria con credential.helper=
    desactivado. No guarda credenciales en ningún archivo.
  - git-auto (opción 12): ejecuta git add -A, audita secretos, genera un mensaje
    aleatorio con palabras, número y fecha/hora (auto: palabra-palabra-1234
    [YYYY-MM-DD HH:MM:SS]) y hace git push automático (pensado para cuando
    tengas clave SSH o credential helper).
  - commit / push / git-status: comandos Git directos para usar desde consola.

Límites y buenas prácticas

  - En git-manual sobre HTTPS, GitHub exige pegar un Personal Access Token (PAT)
    cuando pide contraseña.
  - Evitá usar --allow-sensitive salvo falsos positivos reales: todo lo que
    subas a un repositorio público queda en el historial de Git.
  - Guardá tus claves o API keys en ~/.bashrc.d/99-secrets.sh (con permisos 600,
    fuera de respaldo) y ubicá el marcador # FIN en $HOME/.bashrc antes de
    líneas agregadas por instaladores locales.

Acceso rápido desde la terminal (~/.bashrc)

Para ejecutar el gestor desde cualquier carpeta sin escribir la ruta completa,
agregá esta función al final de ~/.bashrc (o ~/.zshrc):

# Acceso directo a dotfiles-manager
dotfiles() {
    local mgr="$HOME/Git/{NOMBRE_DEL_DIRECTORIO}/Core/dotfiles-manager.sh"
    if [[ ! -x "$mgr" ]]; then
        printf 'No se encontró dotfiles-manager en: %s\n' "$mgr" >&2
        return 1
    fi
    "$mgr" "$@"
}

(Alternativa mínima en una línea como alias: alias
dotfiles='"$HOME/Git/linux/Core/dotfiles-manager.sh"')

Luego recargá la configuración de la terminal:

source ~/.bashrc

Ejemplos de uso desde cualquier ubicación:

dotfiles                  # Abre el menú interactivo
dotfiles status           # Vista previa de cambios y estado de Git
dotfiles sync             # Sincroniza cambios hacia el repositorio
dotfiles add ~/.zshrc     # Registra un archivo en la distro activa
