#!/usr/bin/env bash
# shellcheck shell=bash
# Copia de forma segura todo el contenido del directorio actual hacia otro destino
# (incluyendo archivos/carpetas ocultas como .dotfiles/) excluyendo .git/.
# Compatible con Nobara, Kali, Ubuntu y cualquier distro con Bash 4+ y rsync.

set -Eeuo pipefail
IFS=$'\n\t'

if [[ -t 1 && "${NO_COLOR:-}" != "1" ]]; then
    C_OK=$'\033[32m'
    C_WARN=$'\033[33m'
    C_ERR=$'\033[31m'
    C_INFO=$'\033[36m'
    C_BOLD=$'\033[1m'
    C_OFF=$'\033[0m'
else
    C_OK="" C_WARN="" C_ERR="" C_INFO="" C_BOLD="" C_OFF=""
fi

die()  { printf '%sError:%s %s\n' "$C_ERR" "$C_OFF" "$*" >&2; exit 1; }
info() { printf '%s%s%s\n' "$C_INFO" "$*" "$C_OFF"; }
ok()   { printf '%s%s%s\n' "$C_OK" "$*" "$C_OFF"; }
warn() { printf '%sAviso:%s %s\n' "$C_WARN" "$C_OFF" "$*" >&2; }

clear_screen() {
    [[ -t 1 ]] || return 0
    clear 2>/dev/null || printf '\033[2J\033[H'
}

usage() {
    cat <<'EOF'
Uso:
  ./new_repo.sh                 Modo interactivo (arrastrar carpeta destino)
  ./new_repo.sh RUTA_DESTINO    Modo directo desde terminal
  ./new_repo.sh -y RUTA_DESTINO Copia sin pedir confirmación

Opciones:
  -y, --yes     Omite la confirmación previa
  -h, --help    Muestra esta ayuda
EOF
}

require_tools() {
    ((BASH_VERSINFO[0] >= 4)) || die "Se requiere Bash 4.0 o superior."
    command -v readlink >/dev/null 2>&1 || die "Falta el programa requerido: readlink"
    if ! command -v rsync >/dev/null 2>&1; then
        if command -v dnf >/dev/null 2>&1; then
            die "Falta 'rsync'. Instalalo con: sudo dnf install rsync"
        elif command -v apt >/dev/null 2>&1; then
            die "Falta 'rsync'. Instalalo con: sudo apt update && sudo apt install rsync"
        elif command -v pacman >/dev/null 2>&1; then
            die "Falta 'rsync'. Instalalo con: sudo pacman -S rsync"
        else
            die "Falta el programa requerido: rsync"
        fi
    fi
}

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

parse_single_path() {
    local raw="${1//$'\r'/}"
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
        warn "Comillas o barra invertida sin cerrar."
        return 1
    fi
    ((has_token)) && tokens+=("$cur")

    if ((${#tokens[@]} == 0)); then
        return 2
    fi
    if ((${#tokens[@]} > 1)); then
        warn "Ingresá una sola carpeta destino."
        return 1
    fi

    local p="${tokens[0]}"
    p="$(decode_file_uri "$p")"
    if [[ "$p" == "~" ]]; then
        p="$HOME"
    elif [[ "$p" == "~/"* ]]; then
        p="$HOME/${p#\~/}"
    fi
    [[ "$p" != "/" ]] && p="${p%/}"
    printf '%s\n' "$p"
}

validate_destination() {
    local origen_real=$1 dest_input=$2
    local dest_real
    dest_real="$(readlink -m -- "$dest_input")"

    if [[ "$dest_real" == "$origen_real" ]]; then
        warn "El destino no puede ser la misma carpeta que el origen ($dest_real)."
        return 1
    fi
    if [[ "$dest_real" == "$origen_real"/* ]]; then
        warn "El destino no puede estar dentro de la carpeta origen ($dest_real)."
        return 1
    fi
    if [[ -e "$dest_real" && ! -d "$dest_real" ]]; then
        warn "El destino existe y es un archivo, no una carpeta: $dest_real"
        return 1
    fi

    printf '%s\n' "$dest_real"
}

perform_copy() {
    local origen=$1 destino=$2 assume_yes=$3

    clear_screen
    printf '%s=====================================================================%s\n' "$C_INFO" "$C_OFF"
    printf '%s Copiar carpeta de forma segura (sin .git/)%s\n' "$C_BOLD" "$C_OFF"
    printf '%s=====================================================================%s\n' "$C_INFO" "$C_OFF"
    printf '  %sOrigen :%s %s\n' "$C_BOLD" "$C_OFF" "$origen"
    printf '  %sDestino:%s %s\n' "$C_BOLD" "$C_OFF" "$destino"
    printf '  %sAcción :%s Copiar todo (incl. ocultos como .dotfiles/) excluyendo .git/\n' "$C_BOLD" "$C_OFF"

    if [[ -d "$destino" ]] && [[ -n "$(ls -A -- "$destino" 2>/dev/null)" ]]; then
        printf '\n'
        warn "La carpeta destino ya existe y contiene archivos (no se borrarán archivos extra del destino)."
    fi

    if [[ "$assume_yes" != true ]]; then
        local reply=""
        printf '\n%sPresioná [Enter] para aplicar  |  [s] para salir:%s ' "$C_BOLD" "$C_OFF"
        read -r reply || { ok "Cancelado."; return 0; }
        case "${reply,,}" in
            "") ;;
            s|salir|q)
                ok "Saliendo sin realizar cambios."
                return 0 ;;
            *)
                warn "Opción no reconocida ('$reply'). Saliendo sin realizar cambios."
                return 1 ;;
        esac
    fi

    printf '\n'
    info "Copiando archivos..."
    mkdir -p -- "$destino"
    rsync -av --no-owner --no-group --exclude='.git/' -- "$origen/" "$destino/"

    if [[ -f "$destino/Core/dotfiles-manager.sh" ]]; then
        chmod +x -- "$destino/Core/dotfiles-manager.sh"
    fi

    printf '\n'
    ok "Copia segura completada en: $destino"
}

main() {
    require_tools

    local assume_yes=false
    local -a pos_args=()

    while (($#)); do
        case "$1" in
            -h|--help) usage; exit 0 ;;
            -y|--yes) assume_yes=true ;;
            --) shift; pos_args+=("$@"); break ;;
            -*) die "Opción desconocida: $1. Usá --help." ;;
            *) pos_args+=("$1") ;;
        esac
        shift
    done

    local origen origen_real
    origen="$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")"
    origen_real="$(readlink -f -- "$origen")"

    if ((${#pos_args[@]} > 1)); then
        die "Indicá una sola carpeta destino. Usá --help."
    fi

    local destino=""
    if ((${#pos_args[@]} == 1)); then
        local parsed
        parsed="$(parse_single_path "${pos_args[0]}")" || exit 1
        destino="$(validate_destination "$origen_real" "$parsed")" || exit 1
        perform_copy "$origen" "$destino" "$assume_yes"
        return 0
    fi

    [[ -t 0 ]] || die "En modo no interactivo debés indicar la carpeta destino."

    clear_screen
    printf '%s=====================================================================%s\n' "$C_INFO" "$C_OFF"
    printf '%s Copiar carpeta de forma segura (sin .git/)%s\n' "$C_BOLD" "$C_OFF"
    printf '%s=====================================================================%s\n' "$C_INFO" "$C_OFF"
    printf '  %sOrigen detectado:%s %s\n\n' "$C_BOLD" "$C_OFF" "$origen"
    printf 'Arrastrá o escribí la carpeta destino y presioná [Enter].\n'
    printf '  %ss)%s Salir\n\n' "$C_BOLD" "$C_OFF"

    local raw_line parsed_path rc
    while true; do
        printf 'Destino [s=salir] > '
        read -r raw_line || { ok "Saliendo."; exit 0; }

        case "${raw_line,,}" in
            s|salir|q)
                ok "Saliendo."
                exit 0 ;;
        esac

        rc=0
        parsed_path="$(parse_single_path "$raw_line")" || rc=$?
        if ((rc == 2)); then
            warn "No ingresaste ninguna ruta. Arrastrá una carpeta o escribí 's' para salir."
            continue
        elif ((rc != 0)); then
            continue
        fi

        if [[ "${parsed_path,,}" == "s" || "${parsed_path,,}" == "salir" ]]; then
            ok "Saliendo."
            exit 0
        fi

        if destino="$(validate_destination "$origen_real" "$parsed_path")"; then
            break
        fi
    done

    perform_copy "$origen" "$destino" "$assume_yes"
}

main "$@"
