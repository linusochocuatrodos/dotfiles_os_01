#!/usr/bin/env bash
# shellcheck shell=bash
# Gestor portable, interactivo y seguro de dotfiles por distribución.
# Ubicación esperada: Core/dotfiles-manager.sh

set -Eeuo pipefail
IFS=$'\n\t'
OUTPUT_BASE_DIR="${OUTPUT_BASE_DIR:-$HOME}"

command -v readlink >/dev/null 2>&1 || {
    printf 'Error: falta el programa requerido: readlink\n' >&2
    exit 1
}

SCRIPT_NAME="$(basename -- "${BASH_SOURCE[0]}")"
SCRIPT_PATH="$(readlink -f -- "${BASH_SOURCE[0]}")"
CORE_DIR="$(dirname -- "$SCRIPT_PATH")"

load_lib() {
    local lib_path="$CORE_DIR/lib/$1"
    [[ -r "$lib_path" ]] || {
        printf 'Error: falta el módulo requerido: %s\n' "$lib_path" >&2
        exit 1
    }
    # shellcheck disable=SC1090
    source "$lib_path"
}

# shellcheck source=lib/core.sh
load_lib "core.sh"
# shellcheck source=lib/git_security.sh
load_lib "git_security.sh"
# shellcheck source=lib/ops.sh
load_lib "ops.sh"

MENU_SHOULD_EXIT=false

usage() {
    cat <<'EOF'
Uso: ./Core/dotfiles-manager.sh [COMANDO [opciones] [argumentos...]]

Sin argumentos en una terminal interactiva abre el menú principal.
Por defecto detecta automáticamente tu distribución (ej. nobara, kali, ubuntu)
y guarda las copias bajo <distro>/files/ y <distro>/directories/.

Comandos principales:
  menu                        Abre el menú interactivo.
  add [OPCIONES] RUTA...      Registra archivos o directorios bajo $HOME.
    -d, --distro NOMBRE       Distribución destino (por defecto: activa/auto; o common).
        --follow-symlinks     Si es symlink, copia el archivo/carpeta real.
        --allow-sensitive     Permite archivos detectados como sensibles.
        --allow-large         Permite archivos mayores a DOTFILES_MAX_FILE_MB (10 MiB).
    -y, --yes                 Omite confirmación si el destino ya existía.

  sync [OPCIONES] [RUTA...]   Copia cambios desde $HOME hacia el repositorio
                              y actualiza la copia segura de $HOME/.bashrc (hasta '# FIN').
    -d, --distro NOMBRE       Sincroniza esa distribución (o 'auto').
        --all-distros         Sincroniza todas las distribuciones del repositorio.
    -n, --dry-run             Vista previa sin modificar el repositorio.
        --prune-missing       Purga del repo copias cuyo origen desapareció en $HOME.
        --fast                Compara fecha+tamaño en lugar de checksums.
        --allow-sensitive     Omite bloqueo de secretos nuevos/modificados.
        --allow-large         Omite bloqueo por tamaño.
    -v, --verbose             Muestra también entradas sin cambios.
    -y, --yes                 Confirma --prune-missing automáticamente.

  status [OPCIONES]           Vista previa de sync + estado de Git.
  diff [OPCIONES] [RUTA...]   Diff unificado real entre $HOME y el repositorio.
        --to-repo             Sistema -> respaldo (por defecto).
        --to-home             Respaldo -> sistema.
    -d, --distro NOMBRE       Limita a la distribución indicada.
        --all-distros         Compara todas las distribuciones.
        --fast                Usa fecha+tamaño al comparar directorios.
        --exit-code           Devuelve 1 si existen diferencias.

  restore [OPCIONES] [RUTA...] Restaura copias desde el repositorio hacia $HOME.
    -d, --distro NOMBRE       Aplica common (si existe) + esa distro (defecto: activa/auto).
        --safe                Modo seguro: NO sobrescribe archivos ya existentes.
        --mirror              Modo espejo: sobrescribe y borra extras locales.
    -n, --dry-run             Vista previa sin modificar $HOME.
        --no-backup           No crea snapshot previo antes de modificar $HOME.
    -y, --yes                 Omite confirmación interactiva.
                              Nota: restore y rollback NUNCA modifican $HOME/.bashrc;
                              su contenido sólo se copia de forma segura con sync.

  rollback [--list|-y] [ID]   Revierte una restauración desde snapshots locales.
  list [-d NOMBRE|--all-distros]
                              Lista elementos registrados, estado local y destinos.
  remove [OPCIONES] RUTA...   Deja de registrar rutas (--purge borra la copia del repo).
  distro [list|set NOMBRE|reset]
                              Muestra, fija o restablece (auto) la distribución local.
  audit [-d NOMBRE|--all-distros]
                              Escanea el repositorio buscando secretos/tokens/claves.
  excludes [show|init|path|edit]
                              Muestra, inicializa o edita .dotfiles/excludes.
  git-status                  Estado corto, rama y tamaño de .git.
  commit [OPCIONES] MENSAJE   Prepara cambios y crea commit local (sin push).
        --dotfiles-only       Sólo prepara .dotfiles/ y carpetas de distros registradas.
        --allow-sensitive     Omite auditoría previa al commit.
        -m MENSAJE            Acepta sintaxis estándar git commit -m.
  push                        Envía commits existentes usando configuración de Git.
  git-manual                  add + commit (mensaje + fecha/hora) + push (user/token en memoria).
  git-auto                    add + commit aleatorio (palabras+número+fecha/hora) + push automático.
  doctor                      Verifica requisitos, versiones, symlinks e integridad.
  help                        Muestra esta ayuda.

Variables opcionales:
  OUTPUT_BASE_DIR             Base para salidas seguras (defecto: $HOME).
  DOTFILES_SAFE_BASHRC_DEST   Destino alternativo para la copia segura de .bashrc.
  DOTFILES_DISTRO             Fuerza distribución local (sobrescribe /etc/os-release).
  DOTFILES_MAX_FILE_MB        Límite por archivo en MiB (defecto: 10).
  DOTFILES_MAX_BACKUPS        Snapshots locales conservados (defecto: 10).
  NO_COLOR=1                  Desactiva colores ANSI.
EOF
}

clear_screen() {
    [[ -t 1 ]] || return 0
    clear 2>/dev/null || printf '\033[2J\033[H'
}

pause_menu() {
    local reply=""
    printf '\n%s[Enter / v] Volver al menú  |  [s] Salir:%s ' "$C_DIM" "$C_OFF"
    read -r reply || { MENU_SHOULD_EXIT=true; return 0; }
    case "${reply,,}" in
        s|salir) MENU_SHOULD_EXIT=true ;;
    esac
}

run_menu_safe() {
    local rc=0
    (
        TMP_PATHS=()
        trap cleanup EXIT
        "$@"
    ) || rc=$?
    if ((rc != 0)); then
        warn "La operación terminó con advertencias o código $rc."
    fi
}

menu_header_summary() {
    local branch dirty_count=0 total_reg=0 d c active_d active_src
    branch="$(git -C "$REPO_ROOT" symbolic-ref --short HEAD 2>/dev/null || git -C "$REPO_ROOT" rev-parse --short HEAD 2>/dev/null || printf '?')"
    dirty_count="$(git -C "$REPO_ROOT" status --porcelain 2>/dev/null | wc -l)"
    dirty_count="${dirty_count//[[:space:]]/}"

    while IFS= read -r d; do
        [[ -n "$d" ]] || continue
        c="$(read_distro_entries "$d" | wc -l)"
        c="${c//[[:space:]]/}"
        total_reg=$((total_reg + c))
    done < <(list_existing_distros)

    active_d="$(effective_active_distro)"
    active_src="$(active_distro_source_label)"

    printf '%s=====================================================================%s\n' "$C_INFO" "$C_OFF"
    printf '%s Gestor de Dotfiles%s  |  Repo: %s\n' "$C_BOLD" "$C_OFF" "$REPO_ROOT"
    printf ' Rama: %s (%s cambios)  |  Distro: %s (%s)  |  Registros: %s  |  .git: %s\n' \
        "$branch" "$dirty_count" "$active_d" "$active_src" "$total_reg" "$(git_repo_size)"
    printf '%s=====================================================================%s\n' "$C_INFO" "$C_OFF"
}

menu_action_add() {
    local active_d active_src line trimmed parsed_raw item first=true
    clear_screen

    active_d="$(effective_active_distro)"
    active_src="$(active_distro_source_label)"

    printf '%s=====================================================================%s\n' "$C_INFO" "$C_OFF"
    printf '%s Registrar rutas ($HOME → %s/)%s [%s]\n' "$C_BOLD" "$active_d" "$C_OFF" "$active_src"
    printf '%s=====================================================================%s\n' "$C_INFO" "$C_OFF"
    printf 'Arrastrá o pegá ruta(s) y presioná [Enter] para registrar.\n'
    printf 'Podés agregar todos los archivos o carpetas que quieras sin salir.\n'
    printf '  %sv)%s Volver al menú principal    %ss)%s Salir del gestor\n\n' \
        "$C_BOLD" "$C_OFF" "$C_BOLD" "$C_OFF"

    while true; do
        if [[ "$first" == true ]]; then
            printf 'Ruta(s) > '
            first=false
        else
            printf 'Ruta(s) [v=volver | s=salir] > '
        fi

        read -r line || { MENU_SHOULD_EXIT=true; return 0; }

        trimmed="${line#"${line%%[![:space:]]*}"}"
        trimmed="${trimmed%"${trimmed##*[![:space:]]}"}"

        case "${trimmed,,}" in
            "")
                warn "No ingresaste ninguna ruta. Arrastrá un archivo/carpeta o usá 'v' (volver) / 's' (salir)."
                printf '\n'
                continue ;;
            v|volver)
                return 0 ;;
            s|salir)
                MENU_SHOULD_EXIT=true
                return 0 ;;
        esac

        if ! parsed_raw="$(parse_input_paths "$line")"; then
            printf '\n'
            continue
        fi

        local -a paths=()
        while IFS= read -r item; do
            [[ -n "$item" ]] && paths+=("$item")
        done <<< "$parsed_raw"

        if ((${#paths[@]} == 0)); then
            warn "No se detectaron rutas válidas."
            printf '\n'
            continue
        fi

        run_menu_safe cmd_add --distro "$active_d" "${paths[@]}"
        printf '\n'
    done
}

menu_action_sync() {
    clear_screen
    local active_d
    active_d="$(effective_active_distro)"
    printf '%sSincronizar cambios ($HOME → Repo + copia segura .bashrc)%s [activa: %s]\n\n' "$C_BOLD" "$C_OFF" "$active_d"
    printf '  [1] Sync de %s [Enter]\n' "$active_d"
    printf '  [2] Vista previa (--dry-run)\n'
    printf '  [3] Sync de todas las distros del repo (--all-distros)\n'
    printf '  [4] Sync de ruta(s) específica(s)\n'
    printf '  [5] Sync + purgar orígenes ausentes (--prune-missing)\n'
    printf '  [v] Volver al menú principal\n'
    printf '  [s] Salir del gestor\n\n'
    local opt
    read -r -p "Opción [1]: " opt || { MENU_SHOULD_EXIT=true; return 0; }
    opt="${opt:-1}"
    case "${opt,,}" in
        1) run_menu_safe cmd_sync -d "$active_d"; pause_menu ;;
        2) run_menu_safe cmd_sync -d "$active_d" --dry-run; pause_menu ;;
        3) run_menu_safe cmd_sync --all-distros; pause_menu ;;
        4)
            local line item parsed_raw
            read -r -p "Ruta(s) a sincronizar (vacío para cancelar): " line || return 0
            [[ -n "$line" ]] || return 0
            parsed_raw="$(parse_input_paths "$line")" || { pause_menu; return 0; }
            local -a paths=()
            while IFS= read -r item; do [[ -n "$item" ]] && paths+=("$item"); done <<< "$parsed_raw"
            if ((${#paths[@]})); then
                run_menu_safe cmd_sync -d "$active_d" "${paths[@]}"
                pause_menu
            fi ;;
        5) run_menu_safe cmd_sync -d "$active_d" --prune-missing; pause_menu ;;
        v|volver|0) return 0 ;;
        s|salir) MENU_SHOULD_EXIT=true; return 0 ;;
        *) warn "Opción inválida."; pause_menu ;;
    esac
}

menu_action_diff() {
    clear_screen
    local active_d
    active_d="$(effective_active_distro)"
    printf '%sComparar diferencias ($HOME ↔ %s/)%s\n\n' "$C_BOLD" "$active_d" "$C_OFF"
    printf '  [1] Sistema -> Respaldo (qué cambiaría al hacer sync) [Enter]\n'
    printf '  [2] Respaldo -> Sistema (qué cambiaría al hacer restore)\n'
    printf '  [3] Ruta específica\n'
    printf '  [v] Volver al menú principal\n'
    printf '  [s] Salir del gestor\n\n'
    local opt
    read -r -p "Opción [1]: " opt || { MENU_SHOULD_EXIT=true; return 0; }
    opt="${opt:-1}"
    case "${opt,,}" in
        1) run_menu_safe cmd_diff -d "$active_d" --to-repo; pause_menu ;;
        2) run_menu_safe cmd_diff -d "$active_d" --to-home; pause_menu ;;
        3)
            local line item parsed_raw
            read -r -p "Ruta a comparar (vacío para cancelar): " line || return 0
            [[ -n "$line" ]] || return 0
            parsed_raw="$(parse_input_paths "$line")" || { pause_menu; return 0; }
            local -a paths=()
            while IFS= read -r item; do [[ -n "$item" ]] && paths+=("$item"); done <<< "$parsed_raw"
            if ((${#paths[@]})); then
                run_menu_safe cmd_diff -d "$active_d" "${paths[@]}"
                pause_menu
            fi ;;
        v|volver|0) return 0 ;;
        s|salir) MENU_SHOULD_EXIT=true; return 0 ;;
        *) warn "Opción inválida."; pause_menu ;;
    esac
}

menu_action_restore() {
    clear_screen
    local active_d
    active_d="$(effective_active_distro)"
    printf '%sRestaurar desde el repositorio (%s/ → $HOME)%s\n\n' "$C_BOLD" "$active_d" "$C_OFF"
    printf '  [1] Vista previa (--dry-run normal) [Enter]\n'
    printf '  [2] Modo Seguro (--safe: sólo restaura archivos que NO existan)\n'
    printf '  [3] Modo Normal (sobrescribe archivos del respaldo, conserva extras)\n'
    printf '  [4] Modo Mirror (--mirror: copia idéntica, borra extras locales)\n'
    printf '  [5] Restaurar ruta(s) específica(s)\n'
    printf '  [v] Volver al menú principal\n'
    printf '  [s] Salir del gestor\n\n'
    local opt
    read -r -p "Opción [1]: " opt || { MENU_SHOULD_EXIT=true; return 0; }
    opt="${opt:-1}"
    case "${opt,,}" in
        1) run_menu_safe cmd_restore -d "$active_d" --dry-run; pause_menu ;;
        2) run_menu_safe cmd_restore -d "$active_d" --safe; pause_menu ;;
        3) run_menu_safe cmd_restore -d "$active_d"; pause_menu ;;
        4) run_menu_safe cmd_restore -d "$active_d" --mirror; pause_menu ;;
        5)
            local line mode_opt item parsed_raw
            read -r -p "Ruta(s) a restaurar (vacío para cancelar): " line || return 0
            [[ -n "$line" ]] || return 0
            parsed_raw="$(parse_input_paths "$line")" || { pause_menu; return 0; }
            read -r -p "Modo [1=Normal, 2=Seguro, 3=Mirror, 4=Dry-run]: " mode_opt || return 0
            local -a paths=() margs=(-d "$active_d")
            while IFS= read -r item; do [[ -n "$item" ]] && paths+=("$item"); done <<< "$parsed_raw"
            ((${#paths[@]})) || return 0
            case "${mode_opt:-1}" in
                2) margs+=(--safe) ;;
                3) margs+=(--mirror) ;;
                4) margs+=(--dry-run) ;;
            esac
            run_menu_safe cmd_restore "${margs[@]}" "${paths[@]}"
            pause_menu ;;
        v|volver|0) return 0 ;;
        s|salir) MENU_SHOULD_EXIT=true; return 0 ;;
        *) warn "Opción inválida."; pause_menu ;;
    esac
}

menu_action_rollback() {
    clear_screen
    printf '%sRevertir restauración (Rollback)%s\n\n' "$C_BOLD" "$C_OFF"
    run_menu_safe cmd_rollback --list
    printf '\n'
    local snap
    read -r -p "ID del snapshot [Enter = el más reciente | v = volver | s = salir]: " snap || { MENU_SHOULD_EXIT=true; return 0; }
    case "${snap,,}" in
        v|volver|0) return 0 ;;
        s|salir) MENU_SHOULD_EXIT=true; return 0 ;;
        "") run_menu_safe cmd_rollback; pause_menu ;;
        *) run_menu_safe cmd_rollback "$snap"; pause_menu ;;
    esac
}

menu_action_remove() {
    clear_screen
    printf '%sQuitar ruta(s) del registro%s\n\n' "$C_BOLD" "$C_OFF"
    local -a indexed_dist=() indexed_rel=()
    local d kind rel idx=1
    while IFS= read -r d; do
        [[ -n "$d" ]] || continue
        while IFS=$'\t' read -r kind rel; do
            printf '  [%2d] (%s) %s\n' "$idx" "$d" "$rel"
            indexed_dist+=("$d")
            indexed_rel+=("$rel")
            ((++idx))
        done < <(read_distro_entries "$d")
    done < <(list_existing_distros)

    if ((${#indexed_rel[@]} == 0)); then
        warn "No hay entradas registradas."
        pause_menu
        return 0
    fi

    printf '\n  [v] Volver al menú principal    [s] Salir del gestor\n\n'
    local sel purge_ans item parsed_raw
    read -r -p "Número o ruta a quitar (v = volver | s = salir): " sel || { MENU_SHOULD_EXIT=true; return 0; }
    case "${sel,,}" in
        ""|v|volver) return 0 ;;
        s|salir) MENU_SHOULD_EXIT=true; return 0 ;;
    esac

    local -a rargs=()
    if [[ "$sel" =~ ^[0-9]+$ ]] && ((sel >= 1 && sel <= ${#indexed_rel[@]})); then
        local chosen_i=$((sel - 1))
        rargs+=(-d "${indexed_dist[$chosen_i]}" "${indexed_rel[$chosen_i]}")
    else
        parsed_raw="$(parse_input_paths "$sel")" || { pause_menu; return 0; }
        while IFS= read -r item; do [[ -n "$item" ]] && rargs+=("$item"); done <<< "$parsed_raw"
        ((${#rargs[@]})) || return 0
    fi

    read -r -p "¿Borrar también su copia del repositorio (--purge)? [s/N]: " purge_ans || return 0
    if [[ "$purge_ans" == "s" || "$purge_ans" == "S" ]]; then
        run_menu_safe cmd_remove --purge "${rargs[@]}"
    else
        run_menu_safe cmd_remove "${rargs[@]}"
    fi
    pause_menu
}

menu_action_distro() {
    clear_screen
    local active_d active_src sys_d
    active_d="$(effective_active_distro)"
    active_src="$(active_distro_source_label)"
    sys_d="$(get_system_distro || true)"

    printf '%sSeleccionar distribución activa%s\n' "$C_BOLD" "$C_OFF"
    printf 'Actual: %s%s%s (%s)\n\n' "$C_OK" "$active_d" "$C_OFF" "$active_src"

    printf '  [1] Auto del sistema (%s)\n' "${sys_d:-linux}"

    local -a existing=()
    local d count idx=2 has_common=false
    while IFS= read -r d; do
        [[ -n "$d" ]] || continue
        [[ "$d" == "common" ]] && has_common=true
        existing+=("$d")
        count="$(read_distro_entries "$d" | wc -l)"
        count="${count//[[:space:]]/}"
        if [[ "$d" == "$active_d" ]]; then
            printf '  [%d] %-16s (%s entradas) %s[ACTIVA]%s\n' "$idx" "$d" "$count" "$C_OK" "$C_OFF"
        else
            printf '  [%d] %-16s (%s entradas)\n' "$idx" "$d" "$count"
        fi
        ((++idx))
    done < <(list_existing_distros)

    local common_idx=0
    if [[ "$has_common" != true ]]; then
        common_idx=$idx
        if [[ "$active_d" == "common" ]]; then
            printf '  [%d] %-16s (compartida para todas las distros) %s[ACTIVA]%s\n' "$idx" "common" "$C_OK" "$C_OFF"
        else
            printf '  [%d] %-16s (compartida para todas las distros)\n' "$idx" "common"
        fi
        ((++idx))
    fi

    local new_idx=$idx
    printf '  [%d] + Agregar / elegir nueva distribución (ej: ubuntu, arch, ...)\n' "$new_idx"
    printf '  [v] Volver al menú principal\n'
    printf '  [s] Salir del gestor\n\n'

    local opt chosen=""
    read -r -p "Opción: " opt || { MENU_SHOULD_EXIT=true; return 0; }
    case "${opt,,}" in
        ""|v|volver|0) return 0 ;;
        s|salir) MENU_SHOULD_EXIT=true; return 0 ;;
    esac

    if [[ "$opt" == "1" ]]; then
        ACTIVE_DISTRO=""
        clear_user_distro_override
        ok "Modo automático restablecido: ${sys_d:-linux} (auto)."
        pause_menu
        return 0
    elif [[ "$common_idx" != "0" && "$opt" == "$common_idx" ]]; then
        chosen="common"
    elif [[ "$opt" == "$new_idx" ]]; then
        read -r -p "Nombre de la nueva distribución (letras/números/._-): " chosen || return 0
        [[ -n "$chosen" ]] || { warn "Cancelado."; pause_menu; return 0; }
        chosen="${chosen,,}"
        if ! is_valid_distro_name "$chosen"; then
            warn "Nombre inválido o reservado: '$chosen' (no uses Core, .dotfiles, .git, auto ni all)."
            pause_menu
            return 0
        fi
        info "La carpeta '${chosen}/' se creará automáticamente en el repo al agregar tu primera ruta."
    elif [[ "$opt" =~ ^[0-9]+$ ]] && ((opt >= 2 && opt < 2 + ${#existing[@]})); then
        chosen="${existing[$((opt - 2))]}"
    else
        warn "Opción inválida."
        pause_menu
        return 0
    fi

    local persist_opt
    printf '\n¿Cómo querés usar "%s"?\n' "$chosen"
    printf '  [1] Sólo durante esta sesión del menú [Enter]\n'
    printf '  [2] Recordar como predeterminada en esta PC (fuera del repo Git)\n'
    read -r -p "Opción [1]: " persist_opt || return 0

    if [[ "$persist_opt" == "2" ]]; then
        ACTIVE_DISTRO=""
        save_user_distro_override "$chosen"
        ok "Distribución fija guardada en esta PC: $chosen"
    else
        ACTIVE_DISTRO="$chosen"
        ok "Distribución activa para esta sesión: $chosen"
    fi
    pause_menu
}

menu_action_excludes() {
    clear_screen
    printf '%sGestión de exclusiones (.dotfiles/excludes)%s\n\n' "$C_BOLD" "$C_OFF"
    printf '  [1] Mostrar reglas actuales [Enter]\n'
    printf '  [2] Editar con editor ($EDITOR / nano)\n'
    printf '  [3] Inicializar reglas por defecto\n'
    printf '  [v] Volver al menú principal\n'
    printf '  [s] Salir del gestor\n\n'
    local opt
    read -r -p "Opción [1]: " opt || { MENU_SHOULD_EXIT=true; return 0; }
    case "${opt:-1}" in
        1) run_menu_safe cmd_excludes show; pause_menu ;;
        2) run_menu_safe cmd_excludes edit; pause_menu ;;
        3) run_menu_safe cmd_excludes init; pause_menu ;;
        v|V|volver|0) return 0 ;;
        s|S|salir) MENU_SHOULD_EXIT=true; return 0 ;;
        *) warn "Opción inválida."; pause_menu ;;
    esac
}

cmd_menu() {
    [[ -t 0 ]] || { usage; return 0; }

    local choice
    MENU_SHOULD_EXIT=false
    while true; do
        clear_screen
        menu_header_summary
        cat <<EOF
 ${C_BOLD}Respaldo (\$HOME → Repo):${C_OFF}
   1) add           Registrar archivo(s) o carpeta(s) (arrastrar directo)
   2) sync          Sincronizar cambios al repositorio (o dry-run) + .bashrc seguro
   3) status        Vista previa de sync + estado de Git
   4) diff          Ver diferencias línea por línea (\$HOME ↔ Repo)

 ${C_BOLD}Restauración (Repo → \$HOME):${C_OFF}
   5) restore       Restaurar (Seguro / Normal / Mirror / Dry-run)
   6) rollback      Revertir una restauración desde snapshots locales

 ${C_BOLD}Gestión y Distribuciones:${C_OFF}
   7) list          Listar rutas registradas de todas las distros
   8) remove        Dejar de registrar / purgar copia del repo
   9) distribucion  Cambiar distribución activa o agregar nueva ($(effective_active_distro))
  10) excludes      Ver o editar reglas de exclusión

 ${C_BOLD}Git y Publicación:${C_OFF}
  11) git manual    add + commit (mensaje + fecha/hora) + push (user/token sin guardar)
  12) git auto      add + commit aleatorio + fecha/hora + push automático (SSH/key)
  13) git-status    Estado detallado de Git y tamaño de .git/

 ${C_BOLD}Seguridad y Diagnóstico:${C_OFF}
  14) audit         Escanear el repo buscando claves, tokens o archivos riesgosos
  15) doctor        Verificar requisitos, versiones, symlinks e integridad
   h) help          Mostrar referencia completa de comandos CLI
   s) salir         Cerrar gestor

EOF
        read -r -p "Elegí una opción: " choice || break
        case "$choice" in
            1|add)                         menu_action_add ;;
            2|sync)                        menu_action_sync ;;
            3|status)                      clear_screen; run_menu_safe cmd_status -d "$(effective_active_distro)"; pause_menu ;;
            4|diff)                        menu_action_diff ;;
            5|restore)                     menu_action_restore ;;
            6|rollback)                    menu_action_rollback ;;
            7|list)                        clear_screen; run_menu_safe cmd_list; pause_menu ;;
            8|remove)                      menu_action_remove ;;
            9|distro|distros|distribucion) menu_action_distro ;;
            10|excludes)                   menu_action_excludes ;;
            11|git-manual)                 clear_screen; run_menu_safe cmd_git_manual; pause_menu ;;
            12|git-auto)                   clear_screen; run_menu_safe cmd_git_auto; pause_menu ;;
            13|git-status)                 clear_screen; run_menu_safe cmd_git_status; pause_menu ;;
            14|audit)                      clear_screen; run_menu_safe cmd_audit; pause_menu ;;
            15|doctor)                     clear_screen; run_menu_safe cmd_doctor; pause_menu ;;
            h|H|help)                      clear_screen; usage; pause_menu ;;
            s|S|salir|exit|q|Q)            ok "Hasta luego."; break ;;
            *)                             warn "Opción no reconocida: '$choice'"; sleep 0.7 ;;
        esac

        if [[ "$MENU_SHOULD_EXIT" == true ]]; then
            ok "Hasta luego."
            break
        fi
    done
}

main() {
    if (($# == 0)); then
        init_environment
        cmd_menu
        return 0
    fi

    local command="$1"
    case "$command" in
        help|-h|--help)
            usage
            exit 0 ;;
    esac
    shift || true

    init_environment

    case "$command" in
        menu)                  cmd_menu ;;
        add)                   cmd_add "$@" ;;
        sync)                  cmd_sync "$@" ;;
        status)                cmd_status "$@" ;;
        diff)                  cmd_diff "$@" ;;
        restore)               cmd_restore "$@" ;;
        rollback)              cmd_rollback "$@" ;;
        list)                  cmd_list "$@" ;;
        remove)                cmd_remove "$@" ;;
        distro|distros|profiles) cmd_distros "$@" ;;
        audit)                 cmd_audit "$@" ;;
        excludes)              cmd_excludes "$@" ;;
        git-status)            cmd_git_status ;;
        commit)                cmd_commit "$@" ;;
        push)                  cmd_push ;;
        git-manual)            cmd_git_manual "$@" ;;
        git-auto)              cmd_git_auto "$@" ;;
        doctor)                cmd_doctor ;;
        *)                     die "Comando desconocido: $command. Usá '$SCRIPT_NAME help'." ;;
    esac
}

main "$@"
