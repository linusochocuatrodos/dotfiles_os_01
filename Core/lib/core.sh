#!/usr/bin/env bash
# shellcheck shell=bash
# Utilidades base, bloqueo, gestión de distribuciones, rutas y registro .tsv.
# Ubicación esperada: Core/lib/core.sh

OUTPUT_BASE_DIR="${OUTPUT_BASE_DIR:-$HOME}"
MAX_FILE_MB="${DOTFILES_MAX_FILE_MB:-10}"
MAX_BACKUP_SNAPSHOTS="${DOTFILES_MAX_BACKUPS:-10}"
ACTIVE_DISTRO=""

if [[ -t 1 && "${NO_COLOR:-}" != "1" ]]; then
    C_OK=$'\033[32m'
    C_WARN=$'\033[33m'
    C_ERR=$'\033[31m'
    C_INFO=$'\033[36m'
    C_DIM=$'\033[2m'
    C_BOLD=$'\033[1m'
    C_OFF=$'\033[0m'
else
    C_OK="" C_WARN="" C_ERR="" C_INFO="" C_DIM="" C_BOLD="" C_OFF=""
fi

die()  { printf '%sError:%s %s\n' "$C_ERR" "$C_OFF" "$*" >&2; exit 1; }
info() { printf '%s%s%s\n' "$C_INFO" "$*" "$C_OFF"; }
ok()   { printf '%s%s%s\n' "$C_OK" "$*" "$C_OFF"; }
warn() { printf '%sAviso:%s %s\n' "$C_WARN" "$C_OFF" "$*" >&2; }

declare -a TMP_PATHS=()
LOCK_HELD=0
LOCK_KIND=""

cleanup() {
    local p
    for p in "${TMP_PATHS[@]:-}"; do
        [[ -n "$p" && -e "$p" ]] && rm -rf -- "$p" 2>/dev/null || true
    done
}
trap cleanup EXIT

make_temp_dir() {
    local d
    d="$(mktemp -d "${TMPDIR:-/tmp}/dotfiles-manager.XXXXXX")"
    TMP_PATHS+=("$d")
    printf '%s\n' "$d"
}

make_temp_file() {
    local f
    f="$(mktemp "${1:-${TMPDIR:-/tmp}/dotfiles-manager}.XXXXXX")"
    TMP_PATHS+=("$f")
    printf '%s\n' "$f"
}

require() {
    command -v "$1" >/dev/null 2>&1 || die "Falta el programa requerido: $1"
}

check_dependencies() {
    ((BASH_VERSINFO[0] >= 4)) || die "Se requiere Bash 4.0 o superior (actual: ${BASH_VERSION:-desconocida})."
    local tool
    for tool in git rsync readlink awk grep diff flock sort find mktemp date cksum basename dirname mkdir mv rm rmdir wc stat cmp cp chmod; do
        require "$tool"
    done
}

init_environment() {
    check_dependencies
    [[ -n "${HOME:-}" ]] || die "La variable \$HOME no está definida."

    OUTPUT_BASE_DIR="${OUTPUT_BASE_DIR:-$HOME}"

    REPO_ROOT="$(git -C "$CORE_DIR" rev-parse --show-toplevel 2>/dev/null)" || {
        die "Este script debe vivir dentro de un repositorio Git."
    }

    HOME_LOGICAL="${HOME%/}"
    [[ -n "$HOME_LOGICAL" ]] || HOME_LOGICAL="/"
    HOME_REAL="$(readlink -f -- "$HOME")"

    SAFE_BASHRC_SRC="$HOME_LOGICAL/.bashrc"
    SAFE_BASHRC_DEST="${DOTFILES_SAFE_BASHRC_DEST:-$OUTPUT_BASE_DIR/Documents/configuracion/bash/bashrc.txt}"

    STATE_DIR="$REPO_ROOT/.dotfiles"
    DISTROS_STATE_DIR="$STATE_DIR/distros"
    EXCLUDES_FILE="$STATE_DIR/excludes"

    REPO_HASH="$(printf '%s' "$REPO_ROOT" | cksum | awk '{print $1}')"
    RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp}"
    LOCK_FILE="$RUNTIME_DIR/dotfiles-manager-${UID}-${REPO_HASH}.lock"

    USER_CFG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/dotfiles-manager"
    USER_DISTRO_FILE="$USER_CFG_DIR/distro"

    local state_home="${XDG_STATE_HOME:-$HOME/.local/state}"
    APP_STATE_DIR="$state_home/dotfiles-manager"
    BACKUP_ROOT="$APP_STATE_DIR/backups/$REPO_HASH"
    GIT_SIZE_LOG="$APP_STATE_DIR/git-size-${REPO_HASH}.log"
}

with_lock() {
    local mode=${1:-exclusive}
    if ((LOCK_HELD)); then
        if [[ "$LOCK_KIND" == "exclusive" || "$mode" == "shared" ]]; then
            return 0
        fi
    fi

    mkdir -p -- "$(dirname -- "$LOCK_FILE")"
    exec 9>"$LOCK_FILE"
    if [[ "$mode" == "shared" ]]; then
        flock -s -n 9 || die "Hay otra operación de escritura en curso sobre este repositorio."
    else
        flock -x -n 9 || die "Ya hay otra operación del gestor en curso sobre este repositorio."
    fi
    LOCK_HELD=1
    LOCK_KIND="$mode"
}

confirm() {
    local prompt=$1 assume_yes=${2:-false} reply
    [[ "$assume_yes" == true ]] && return 0
    [[ -t 0 ]] || die "Se requiere terminal interactiva para confirmar ('$prompt'). Usá --yes si es intencional."
    read -r -p "$prompt [escribir SI para continuar]: " reply
    [[ "$reply" == "SI" ]]
}

# --- Distribuciones, detección y gestor de paquetes -------------------------

is_valid_distro_name() {
    local name=$1
    [[ -n "$name" && "$name" =~ ^[A-Za-z0-9._-]+$ ]] || return 1
    local lower="${name,,}"
    case "$lower" in
        .|..|core|.dotfiles|.git|auto|all|files|directories|profiles|scripts)
            return 1 ;;
    esac
    return 0
}

validate_distro_name() {
    is_valid_distro_name "$1" || {
        die "Nombre de distribución inválido o reservado: '$1' (usá letras, números, '.', '_' o '-')."
    }
}

get_system_distro() {
    if [[ -r /etc/os-release ]]; then
        local id
        id="$(awk -F= '$1 == "ID" { gsub(/["'\''[:space:]]/, "", $2); print tolower($2); exit }' /etc/os-release)"
        if [[ -n "$id" ]] && is_valid_distro_name "$id"; then
            printf '%s\n' "$id"
            return 0
        fi
    fi
    return 0
}

read_user_distro_override() {
    if [[ -r "$USER_DISTRO_FILE" ]]; then
        local val=""
        IFS= read -r val < "$USER_DISTRO_FILE" || true
        val="${val//[[:space:]]/}"
        if [[ -n "$val" ]] && is_valid_distro_name "$val"; then
            printf '%s\n' "$val"
            return 0
        fi
    fi
    return 0
}

save_user_distro_override() {
    local distro=$1
    validate_distro_name "$distro"
    mkdir -p -- "$USER_CFG_DIR"
    printf '%s\n' "$distro" > "$USER_DISTRO_FILE"
}

clear_user_distro_override() {
    rm -f -- "$USER_DISTRO_FILE"
}

resolve_default_distro() {
    local env_d="${DOTFILES_DISTRO:-${DOTFILES_PROFILE:-}}"
    if [[ -n "$env_d" ]] && is_valid_distro_name "$env_d"; then
        printf '%s\n' "$env_d"
        return 0
    fi

    local saved
    saved="$(read_user_distro_override || true)"
    if [[ -n "$saved" ]]; then
        printf '%s\n' "$saved"
        return 0
    fi

    local sys
    sys="$(get_system_distro || true)"
    if [[ -n "$sys" ]]; then
        printf '%s\n' "$sys"
        return 0
    fi

    printf 'linux\n'
}

effective_active_distro() {
    if [[ -n "${ACTIVE_DISTRO:-}" ]]; then
        printf '%s\n' "$ACTIVE_DISTRO"
    else
        resolve_default_distro
    fi
}

active_distro_source_label() {
    if [[ -n "${ACTIVE_DISTRO:-}" ]]; then
        printf 'sesión\n'
    elif [[ -n "${DOTFILES_DISTRO:-${DOTFILES_PROFILE:-}}" ]]; then
        printf 'env\n'
    elif [[ -n "$(read_user_distro_override || true)" ]]; then
        printf 'PC\n'
    else
        printf 'auto\n'
    fi
}

detect_pkg_manager() {
    if command -v dnf >/dev/null 2>&1; then
        printf 'dnf\n'
    elif command -v apt >/dev/null 2>&1; then
        printf 'apt\n'
    elif command -v pacman >/dev/null 2>&1; then
        printf 'pacman\n'
    elif command -v zypper >/dev/null 2>&1; then
        printf 'zypper\n'
    else
        printf 'unknown\n'
    fi
}

install_hint_for_tool() {
    local tool=$1 pm pkg
    pm="$(detect_pkg_manager)"
    case "$tool" in
        flock) pkg="util-linux" ;;
        awk) pkg="gawk" ;;
        readlink|sort|stat|rmdir) pkg="coreutils" ;;
        diff|cmp) pkg="diffutils" ;;
        find) pkg="findutils" ;;
        *) pkg="$tool" ;;
    esac
    case "$pm" in
        dnf) printf 'sudo dnf install %s\n' "$pkg" ;;
        apt) printf 'sudo apt install %s\n' "$pkg" ;;
        pacman) printf 'sudo pacman -S %s\n' "$pkg" ;;
        zypper) printf 'sudo zypper install %s\n' "$pkg" ;;
        *) printf 'Instalá el paquete: %s\n' "$pkg" ;;
    esac
}

registry_for_distro() {
    local distro=$1
    printf '%s\n' "$DISTROS_STATE_DIR/$distro/registry.tsv"
}

destination_for_distro() {
    local distro=$1 kind=$2 rel=$3 sub
    case "$kind" in
        file) sub="files" ;;
        directory) sub="directories" ;;
        *) die "Tipo desconocido en registro: '$kind'" ;;
    esac
    printf '%s/%s/%s/%s\n' "$REPO_ROOT" "$distro" "$sub" "$rel"
}

source_for_rel() {
    printf '%s/%s\n' "$HOME_LOGICAL" "$1"
}

list_existing_distros() {
    local -a distros=()
    [[ -f "$(registry_for_distro common)" ]] && distros+=("common")
    if [[ -d "$DISTROS_STATE_DIR" ]]; then
        local d name
        while IFS= read -r d; do
            name="$(basename -- "$d")"
            [[ "$name" == "common" ]] && continue
            [[ -f "$d/registry.tsv" ]] && distros+=("$name")
        done < <(find "$DISTROS_STATE_DIR" -mindepth 1 -maxdepth 1 -type d | LC_ALL=C sort)
    fi
    ((${#distros[@]})) && printf '%s\n' "${distros[@]}" || true
}

resolve_target_distros() {
    local requested_distro=${1:-} all_distros=${2:-false} include_common_overlay=${3:-false}

    if [[ "$all_distros" == true ]]; then
        list_existing_distros
        return 0
    fi

    local target=""
    if [[ -n "$requested_distro" ]]; then
        if [[ "$requested_distro" == "auto" ]]; then
            target="$(resolve_default_distro)"
        else
            validate_distro_name "$requested_distro"
            target="$requested_distro"
        fi
    else
        target="$(effective_active_distro)"
    fi

    if [[ "$include_common_overlay" == true && "$target" != "common" && -f "$(registry_for_distro common)" ]]; then
        printf 'common\n'
    fi
    printf '%s\n' "$target"
}

init_excludes_if_missing() {
    mkdir -p -- "$STATE_DIR"
    if [[ ! -e "$EXCLUDES_FILE" ]]; then
        cat <<'EOF' > "$EXCLUDES_FILE"
# Patrones de exclusión para rsync (sintaxis estándar --exclude-from).
# Se aplican relativos a cada directorio registrado.

# Repositorios Git anidados (evita submódulos rotos en el repo de dotfiles)
.git/
.git

# Cachés y archivos temporales comunes de aplicaciones
Cache/
CachedData/
Code Cache/
GPUCache/
ShaderCache/
DawnCache/
GrShaderCache/
Crash Reports/
*.tmp
*.bak
*.swp
*.swo
*~

# Locks y sockets de escritorio/navegadores
SingletonLock
SingletonCookie
SingletonSocket
*.sock
*.pid
EOF
    fi
}

init_registry_for_distro() {
    local distro=$1 reg
    reg="$(registry_for_distro "$distro")"
    mkdir -p -- "$(dirname -- "$reg")"
    init_excludes_if_missing
    if [[ ! -e "$reg" ]]; then
        {
            printf '# Formato: tipo<TAB>ruta_relativa_a_HOME\n'
            printf '# Distribución: %s\n' "$distro"
        } > "$reg"
    fi
}

# --- Normalización, parser de drag&drop y validación ------------------------

decode_file_uri() {
    local input=$1
    if [[ "$input" != file://* ]]; then
        printf '%s\n' "$input"
        return 0
    fi
    local rest="${input#file://}"
    if [[ "$rest" == localhost/* ]]; then
        rest="${rest#localhost}"
    elif [[ "$rest" != /* ]]; then
        die "URI file:// no local no soportada: $input"
    fi

    local out="" ch
    while [[ "$rest" =~ ^([^%]*)%([0-9A-Fa-f]{2})(.*)$ ]]; do
        [[ "${BASH_REMATCH[2]}" != "00" ]] || die "Carácter nulo inválido en URI: $input"
        printf -v ch '%b' "\\x${BASH_REMATCH[2]}"
        out+="${BASH_REMATCH[1]}$ch"
        rest="${BASH_REMATCH[3]}"
    done
    out+="$rest"
    printf '%s\n' "$out"
}

parse_input_paths() {
    local raw=$1
    local -a tokens=()
    local cur="" in_sq=0 in_dq=0 escaped=0 has_token=0
    local i len=${#raw} ch

    for ((i = 0; i < len; i++)); do
        ch="${raw:i:1}"
        if ((escaped)); then
            cur+="$ch"; escaped=0; has_token=1; continue
        fi
        if ((in_sq)); then
            if [[ "$ch" == "'" ]]; then in_sq=0; else cur+="$ch"; fi
            has_token=1; continue
        fi
        if ((in_dq)); then
            if [[ "$ch" == '"' ]]; then
                in_dq=0
            elif [[ "$ch" == '\' ]]; then
                escaped=1
            else
                cur+="$ch"
            fi
            has_token=1; continue
        fi

        case "$ch" in
            '\') escaped=1; has_token=1 ;;
            "'") in_sq=1; has_token=1 ;;
            '"') in_dq=1; has_token=1 ;;
            ' '|$'\t'|$'\n')
                if ((has_token)); then
                    tokens+=("$cur"); cur=""; has_token=0
                fi ;;
            *) cur+="$ch"; has_token=1 ;;
        esac
    done

    if ((in_sq || in_dq || escaped)); then
        warn "Comillas o barra invertida sin cerrar en la entrada."
        return 1
    fi
    ((has_token)) && tokens+=("$cur")

    local t
    for t in "${tokens[@]:-}"; do
        if [[ "$t" == "~" ]]; then
            t="$HOME_LOGICAL"
        elif [[ "$t" == "~/"* ]]; then
            t="$HOME_LOGICAL/${t#\~/}"
        fi
        printf '%s\n' "$t"
    done
}

abspath_logical() {
    local path=$1
    [[ "$path" == /* ]] || path="${PWD%/}/$path"
    local old_ifs=$IFS part
    local -a parts=() resolved=()
    IFS='/'
    read -ra parts <<< "$path"
    IFS=$old_ifs

    for part in "${parts[@]}"; do
        case "$part" in
            ""|".") continue ;;
            "..")
                if ((${#resolved[@]} > 0)); then
                    unset "resolved[$((${#resolved[@]} - 1))]"
                fi ;;
            *) resolved+=("$part") ;;
        esac
    done

    if ((${#resolved[@]} == 0)); then
        printf '/\n'
    else
        local joined=""
        for part in "${resolved[@]}"; do joined+="/$part"; done
        printf '%s\n' "$joined"
    fi
}

is_within() {
    [[ "$1" == "$2" || "$1" == "$2"/* ]]
}

valid_rel_path() {
    local rel=$1
    [[ -n "$rel" ]] || return 1
    [[ "$rel" != /* && "$rel" != */ ]] || return 1
    [[ "$rel" != *$'\t'* && "$rel" != *$'\n'* && "$rel" != *$'\r'* ]] || return 1
    [[ ! "$rel" =~ (^|/)\.\.(/|$) && ! "$rel" =~ (^|/)\.(/|$) ]] || return 1
    return 0
}

extract_rel_under_home() {
    local abs=$1
    if [[ "$abs" == "$HOME_LOGICAL"/* ]]; then
        printf '%s\n' "${abs#"$HOME_LOGICAL"/}"
        return 0
    fi
    if [[ "$abs" == "$HOME_REAL"/* ]]; then
        printf '%s\n' "${abs#"$HOME_REAL"/}"
        return 0
    fi
    return 1
}

validate_source_for_add() {
    local abs=$1
    [[ -e "$abs" || -L "$abs" ]] || die "No existe: $abs"
    [[ "$abs" != *$'\t'* && "$abs" != *$'\n'* ]] || die "La ruta contiene tabulaciones o saltos de línea no compatibles."

    local real_check="$abs"
    [[ -e "$abs" ]] && real_check="$(readlink -f -- "$abs")"

    is_within "$abs" "$REPO_ROOT" && die "No se puede registrar una ruta dentro del repositorio."
    is_within "$real_check" "$REPO_ROOT" && die "El enlace apunta dentro del repositorio."
    is_within "$REPO_ROOT" "$abs" && die "No se puede registrar una carpeta que contiene al repositorio."
    is_within "$REPO_ROOT" "$real_check" && die "La ruta contiene al repositorio."
    return 0
}

# --- Registro atómico y resolución de rutas ---------------------------------

read_distro_entries() {
    local distro=$1 reg
    reg="$(registry_for_distro "$distro")"
    [[ -f "$reg" ]] || return 0

    local kind rel lineno=0
    while IFS=$'\t' read -r kind rel || [[ -n "${kind:-}" || -n "${rel:-}" ]]; do
        ((++lineno))
        kind="${kind%$'\r'}"
        rel="${rel%$'\r'}"
        [[ -z "$kind" || "$kind" == \#* ]] && continue
        [[ "$kind" == "file" || "$kind" == "directory" ]] || {
            die "Registro inválido en $reg (línea $lineno): tipo '$kind'"
        }
        valid_rel_path "$rel" || die "Ruta insegura o inválida en $reg (línea $lineno): '$rel'"
        printf '%s\t%s\n' "$kind" "$rel"
    done < "$reg"
}

write_sorted_registry() {
    local distro=$1
    shift
    local reg tmp
    reg="$(registry_for_distro "$distro")"
    mkdir -p -- "$(dirname -- "$reg")"
    tmp="$(make_temp_file "$STATE_DIR/registry")"

    {
        if [[ -f "$reg" ]]; then
            local line
            while IFS= read -r line || [[ -n "$line" ]]; do
                [[ "$line" == \#* ]] && printf '%s\n' "$line"
            done < "$reg"
        else
            printf '# Formato: tipo<TAB>ruta_relativa_a_HOME\n'
            printf '# Distribución: %s\n' "$distro"
        fi
        if (($#)); then
            printf '%s\n' "$@" | LC_ALL=C sort -u -t $'\t' -k2,2
        fi
    } > "$tmp"

    mv -f -- "$tmp" "$reg"
}

add_entry_to_registry() {
    local distro=$1 new_entry=$2 line
    local -a entries=()
    while IFS= read -r line; do
        [[ -n "$line" ]] && entries+=("$line")
    done < <(read_distro_entries "$distro")
    entries+=("$new_entry")
    write_sorted_registry "$distro" "${entries[@]}"
}

remove_entry_from_registry() {
    local distro=$1 target_kind=$2 target_rel=$3 kind rel
    local -a entries=()
    while IFS=$'\t' read -r kind rel; do
        [[ "$kind" == "$target_kind" && "$rel" == "$target_rel" ]] && continue
        entries+=("$kind"$'\t'"$rel")
    done < <(read_distro_entries "$distro")
    if ((${#entries[@]})); then
        write_sorted_registry "$distro" "${entries[@]}"
    else
        write_sorted_registry "$distro"
    fi
}

check_intra_distro_overlap() {
    local distro=$1 new_kind=$2 new_rel=$3 kind rel
    while IFS=$'\t' read -r kind rel; do
        if [[ "$rel" == "$new_rel" ]]; then
            [[ "$kind" == "$new_kind" ]] && return 10
            die "Conflicto en '$distro': '$new_rel' ya está registrado como '$kind'."
        fi
        if [[ "$kind" == "directory" ]] && is_within "$new_rel" "$rel"; then
            die "Solapamiento en '$distro': '$new_rel' ya está cubierto por el directorio '$rel'."
        fi
        if [[ "$new_kind" == "directory" ]] && is_within "$rel" "$new_rel"; then
            die "Solapamiento en '$distro': '$rel' ya está registrado dentro de '$new_rel'. Removelo primero con: $SCRIPT_NAME remove -d $distro '$rel'"
        fi
    done < <(read_distro_entries "$distro")
    return 0
}

safe_rm_repo_path() {
    local target=$1
    [[ -n "$target" ]] || die "Ruta vacía al intentar borrar."
    [[ "$target" == "$REPO_ROOT"/* ]] || die "Se bloqueó borrado fuera del repositorio: $target"

    local repo_rel="${target#"$REPO_ROOT"/}"
    if [[ "$repo_rel" =~ ^([^/]+)/(files|directories)/(.+)$ ]]; then
        local d_name="${BASH_REMATCH[1]}" sub_rel="${BASH_REMATCH[3]}"
        is_valid_distro_name "$d_name" || die "Se bloqueó borrado en directorio protegido: $d_name"
        valid_rel_path "$sub_rel" || die "Se bloqueó borrado de ruta insegura: $sub_rel"
        rm -rf -- "$target"

        # Limpiar carpetas vacías dentro de <distro>/ sin tocar la raíz del repo
        local parent distro_root="$REPO_ROOT/$d_name"
        parent="$(dirname -- "$target")"
        while [[ "$parent" != "$REPO_ROOT" && "$parent" != "/" ]]; do
            rmdir -- "$parent" 2>/dev/null || break
            [[ "$parent" == "$distro_root" ]] && break
            parent="$(dirname -- "$parent")"
        done
    else
        die "Se bloqueó borrado fuera de <distro>/(files|directories)/: $target"
    fi
}

resolve_registered_argument() {
    local raw_arg=$1
    shift
    local -a search_distros=("$@")
    local decoded
    decoded="$(decode_file_uri "$raw_arg")"
    [[ "$decoded" != "/" ]] && decoded="${decoded%/}"

    local -a matches=()
    local candidate_rel="" forced_distro="" repo_rel="$decoded"
    [[ "$decoded" == "$REPO_ROOT"/* ]] && repo_rel="${decoded#"$REPO_ROOT"/}"

    if [[ "$repo_rel" =~ ^([^/]+)/(files|directories)/(.+)$ ]] && is_valid_distro_name "${BASH_REMATCH[1]}"; then
        forced_distro="${BASH_REMATCH[1]}"
        candidate_rel="${BASH_REMATCH[3]}"
    fi

    local d kind rel
    if [[ -n "$forced_distro" ]]; then
        while IFS=$'\t' read -r kind rel; do
            [[ "$rel" == "$candidate_rel" ]] && matches+=("$forced_distro"$'\t'"$kind"$'\t'"$rel")
        done < <(read_distro_entries "$forced_distro")
        ((${#matches[@]})) && { printf '%s\n' "${matches[@]}"; return 0; }
        die "La ruta del repositorio no figura en el registro de '$forced_distro': $raw_arg"
    fi

    if [[ "$decoded" != /* && "$decoded" != ./* && "$decoded" != ../* ]]; then
        for d in "${search_distros[@]}"; do
            while IFS=$'\t' read -r kind rel; do
                [[ "$rel" == "$decoded" ]] && matches+=("$d"$'\t'"$kind"$'\t'"$rel")
            done < <(read_distro_entries "$d")
        done
        ((${#matches[@]})) && { printf '%s\n' "${matches[@]}"; return 0; }
    fi

    local abs_logical abs_real="" home_rel=""
    abs_logical="$(abspath_logical "$decoded")"
    if extract_rel_under_home "$abs_logical" >/dev/null 2>&1; then
        home_rel="$(extract_rel_under_home "$abs_logical")"
    elif [[ -e "$decoded" ]]; then
        abs_real="$(readlink -f -- "$decoded")"
        home_rel="$(extract_rel_under_home "$abs_real" || true)"
    fi

    if [[ -n "$home_rel" ]]; then
        for d in "${search_distros[@]}"; do
            while IFS=$'\t' read -r kind rel; do
                [[ "$rel" == "$home_rel" ]] && matches+=("$d"$'\t'"$kind"$'\t'"$rel")
            done < <(read_distro_entries "$d")
        done
    fi

    ((${#matches[@]})) || die "La ruta no está registrada en las distribuciones seleccionadas (${search_distros[*]}): $raw_arg"
    printf '%s\n' "${matches[@]}"
}
