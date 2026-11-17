#!/usr/bin/env bash
# shellcheck shell=bash
# Operaciones principales: rsync, add, sync, status, diff, restore, rollback,
# list, remove, excludes y distro.
# Ubicación esperada: Core/lib/ops.sh

OUTPUT_BASE_DIR="${OUTPUT_BASE_DIR:-$HOME}"

build_rsync_base_args() {
    local fast=${1:-false} follow_symlinks=${2:-false}
    local -a args=(-rlpt --no-owner --no-group --human-readable --itemize-changes --exclude=.git/ --exclude=.git)
    [[ "$fast" != true ]] && args+=(--checksum)
    [[ "$follow_symlinks" == true ]] && args+=(--copy-links)
    [[ -f "$EXCLUDES_FILE" ]] && args+=(--exclude-from="$EXCLUDES_FILE")
    printf '%s\n' "${args[@]}"
}

collect_overlay_excludes_for_common_dir() {
    local dir_rel=$1
    shift
    local other_d kind rel sub
    for other_d in "$@"; do
        [[ "$other_d" == "common" ]] && continue
        while IFS=$'\t' read -r kind rel; do
            if is_within "$rel" "$dir_rel" && [[ "$rel" != "$dir_rel" ]]; then
                sub="${rel#"$dir_rel"/}"
                if [[ "$kind" == "directory" ]]; then
                    printf '/%s/\n' "$sub"
                else
                    printf '/%s\n' "$sub"
                fi
            fi
        done < <(read_distro_entries "$other_d")
    done
}

is_overridden_in_active_distros() {
    local target_rel=$1
    shift
    local other_d kind rel
    for other_d in "$@"; do
        [[ "$other_d" == "common" ]] && continue
        while IFS=$'\t' read -r kind rel; do
            if [[ "$rel" == "$target_rel" ]]; then
                printf '%s\n' "$other_d"
                return 0
            fi
        done < <(read_distro_entries "$other_d")
    done
    return 1
}

run_rsync_capture() {
    local out_file=$1
    shift
    local rc=0
    # -8: salida sin escapar (si no, rsync muestra "configuraci\#303\#263n" y
    # el escaneo de seguridad no encuentra el archivo y lo omite).
    LC_ALL=C rsync -8 "$@" > "$out_file" || rc=$?
    if ((rc == 24)); then
        # 24 = archivos que desaparecieron durante la copia (cachés, temporales):
        # no es un error real, se avisa y se continúa.
        warn "rsync: algunos archivos desaparecieron durante la copia (se ignora)."
        rc=0
    fi
    return "$rc"
}

# Rutas (relativas a $HOME) que restore/rollback NUNCA deben modificar.
# El .bashrc real sólo se lee: su contenido se copia de forma segura con sync.
PROTECTED_HOME_RELS=(".bashrc")

is_protected_home_rel() {
    local rel=$1 p
    rel="${rel#./}"
    for p in "${PROTECTED_HOME_RELS[@]}"; do
        [[ "$rel" == "$p" ]] && return 0
    done
    return 1
}

# ¿El argumento de sync (ruta relativa a $HOME, absoluta o del repo) abarca la
# carpeta/archivo donde se guarda la copia segura (bashrc.txt)?
arg_covers_safe_bashrc_dest() {
    local arg=$1 dest_rel
    dest_rel="$(extract_rel_under_home "$SAFE_BASHRC_DEST" 2>/dev/null)" || return 1
    [[ -n "$arg" && "$arg" != "/" ]] && arg="${arg%/}"
    arg="${arg#"$REPO_ROOT"/}"
    if [[ "$arg" =~ ^[^/]+/(files|directories)/(.+)$ ]]; then
        arg="${BASH_REMATCH[2]}"
    fi
    arg="${arg#"$HOME_LOGICAL"/}"
    arg="${arg#\~/}"
    [[ -n "$arg" ]] || return 1
    [[ "$dest_rel" == "$arg" || "$dest_rel" == "$arg"/* ]]
}

filter_meaningful_itemize() {
    local out_file=$1 line
    while IFS= read -r line || [[ -n "$line" ]]; do
        [[ -z "$line" ]] && continue
        [[ "$line" =~ ^\.d\.\.t\.+\ \./$ ]] && continue
        printf '%s\n' "$line"
    done < "$out_file"
}

preflight_scan_sync_changes() {
    local kind=$1 source=$2 destination=$3 rel=$4 fast=$5 follow_symlinks=$6 allow_sensitive=$7 allow_large=$8
    shift 8
    local -a extra_excludes=("$@")

    if [[ "$allow_sensitive" == true && "$allow_large" == true ]]; then
        return 0
    fi

    if [[ "$kind" == "file" ]]; then
        check_single_file_safety "$source" "$rel" "$allow_sensitive" "$allow_large" || return 1
        return 0
    fi

    local -a args=()
    local arg ex
    while IFS= read -r arg; do args+=("$arg"); done < <(build_rsync_base_args "$fast" "$follow_symlinks")
    if ((${#extra_excludes[@]})); then
        for ex in "${extra_excludes[@]}"; do
            [[ -n "$ex" ]] && args+=(--exclude="$ex")
        done
    fi
    args+=(--dry-run)

    local compare_dest="$destination"
    [[ -d "$destination" ]] || compare_dest="$(make_temp_dir)"

    local scan_out
    scan_out="$(make_temp_file)"
    run_rsync_capture "$scan_out" "${args[@]}" -- "$source/" "$compare_dest/" || {
        warn "No se pudo analizar '$rel' con rsync; se omite por seguridad."
        return 1
    }

    local total_issues=0 line code subpath
    while IFS= read -r line; do
        [[ "$line" =~ ^([<>ch.*][f].{9})\ (.+)$ ]] || continue
        code="${BASH_REMATCH[1]}"
        subpath="${BASH_REMATCH[2]}"
        if [[ "$code" == ">f"* || "$code" == "<f"* || "$code" == "cf"* ]]; then
            local full_src="$source/$subpath"
            [[ -e "$full_src" || -L "$full_src" ]] || continue
            if ! check_single_file_safety "$full_src" "$rel/$subpath" "$allow_sensitive" "$allow_large"; then
                ((++total_issues))
            fi
        fi
    done < "$scan_out"

    ((total_issues == 0))
}

# --- Copia segura de .bashrc (corte en # FIN) -------------------------------

sync_safe_bashrc_export() {
    local dry=${1:-false} verbose=${2:-false}
    local src="${SAFE_BASHRC_SRC:-$HOME_LOGICAL/.bashrc}"
    local dest="${SAFE_BASHRC_DEST:-$OUTPUT_BASE_DIR/Documents/configuracion/bash/bashrc.txt}"
    local display_dest="${dest/#"$HOME_LOGICAL"/\$HOME}"

    if [[ ! -r "$src" ]]; then
        [[ "$verbose" == true ]] && info "[safe-bashrc] No se encontró $src; se omite copia segura."
        return 0
    fi

    local tmp_safe
    tmp_safe="$(make_temp_file)"
    extract_safe_bashrc_file "$src" "$tmp_safe" || return 1

    if ! check_single_file_safety "$tmp_safe" "$display_dest" false false; then
        warn "[safe-bashrc] Bloqueado por guardia de seguridad: $display_dest"
        return 1
    fi

    if [[ -f "$dest" ]] && cmp -s -- "$tmp_safe" "$dest"; then
        [[ "$verbose" == true ]] && printf '%s[safe-bashrc] Sin cambios: %s%s\n' "$C_DIM" "$display_dest" "$C_OFF"
        return 0
    fi

    if [[ "$dry" == true ]]; then
        info "[safe-bashrc] Cambios pendientes en copia segura: $display_dest"
        if [[ -f "$dest" ]]; then
            diff_two_files "$display_dest (actual)" "$dest" "$display_dest (nuevo)" "$tmp_safe" || true
        else
            printf '  %s+ [se crearía]%s %s\n' "$C_OK" "$C_OFF" "$display_dest"
        fi
        return 0
    fi

    local dest_dir
    dest_dir="$(dirname -- "$dest")"
    mkdir -p -- "$dest_dir"
    local tmp_dest
    tmp_dest="$(make_temp_file "$dest_dir/.bashrc.tmp")"
    cp -- "$tmp_safe" "$tmp_dest"
    chmod 644 -- "$tmp_dest"
    mv -f -- "$tmp_dest" "$dest"
    ok "[safe-bashrc] Copia segura actualizada: $display_dest"
    return 0
}

# --- Comando: ADD -----------------------------------------------------------

cmd_add() {
    local distro="" follow_symlinks=false allow_sensitive=false allow_large=false assume_yes=false
    local -a raw_items=()

    while (($#)); do
        case "$1" in
            -d|--distro|-p|--profile)
                shift; (($#)) || die "Falta el nombre de distribución tras $1."
                distro="$1" ;;
            --distro=*|--profile=*) distro="${1#*=}" ;;
            --follow-symlinks) follow_symlinks=true ;;
            --allow-sensitive) allow_sensitive=true ;;
            --allow-large) allow_large=true ;;
            -y|--yes) assume_yes=true ;;
            --) shift; raw_items+=("$@"); break ;;
            -*) die "Opción desconocida para add: $1" ;;
            *) raw_items+=("$1") ;;
        esac
        shift
    done

    ((${#raw_items[@]})) || die "Indicá al menos una ruta para registrar."

    if [[ -z "$distro" ]]; then
        distro="$(effective_active_distro)"
    elif [[ "$distro" == "auto" ]]; then
        distro="$(resolve_default_distro)"
    else
        validate_distro_name "$distro"
    fi

    with_lock exclusive
    init_registry_for_distro "$distro"

    local item decoded abs rel kind dest registered=0 blocked=0 failed=0
    for item in "${raw_items[@]}"; do
        decoded="$(decode_file_uri "$item")"
        [[ "$decoded" != "/" ]] && decoded="${decoded%/}"
        abs="$(abspath_logical "$decoded")"

        [[ -e "$abs" || -L "$abs" ]] || die "No existe: $decoded"
        [[ -L "$abs" && ! -e "$abs" ]] && die "El enlace simbólico está roto: $abs"

        validate_source_for_add "$abs"

        if ! rel="$(extract_rel_under_home "$abs")"; then
            local real_abs
            real_abs="$(readlink -f -- "$abs")"
            rel="$(extract_rel_under_home "$real_abs")" || {
                die "Sólo se admiten rutas dentro de \$HOME ($HOME_LOGICAL): $abs"
            }
            abs="$real_abs"
        fi
        valid_rel_path "$rel" || die "Ruta relativa inválida: $rel"

        if [[ -L "$abs" ]]; then
            local link_target
            link_target="$(readlink -- "$abs")"
            if [[ -d "$abs" && "$follow_symlinks" == true ]]; then
                kind="directory"
                info "Siguiendo enlace simbólico de directorio: $rel -> $link_target"
            elif [[ -d "$abs" ]]; then
                kind="file"
                warn "'$rel' es un enlace simbólico a directorio (-> $link_target). Se guardará como enlace; usá --follow-symlinks para copiar su contenido."
            else
                kind="file"
                [[ "$follow_symlinks" == true ]] || warn "'$rel' es un enlace simbólico (-> $link_target). Se guardará como enlace; usá --follow-symlinks para copiar el destino."
            fi
        elif [[ -d "$abs" ]]; then
            kind="directory"
        else
            kind="file"
        fi

        local ov_rc=0
        check_intra_distro_overlap "$distro" "$kind" "$rel" || ov_rc=$?
        if ((ov_rc == 10)); then
            warn "Ya está registrado en '$distro': $rel"
            continue
        fi

        dest="$(destination_for_distro "$distro" "$kind" "$rel")"
        printf '[%s] %s → %s\n' "$distro" "\$HOME/$rel" "${dest#"$REPO_ROOT"/}"

        if [[ -e "$dest" || -L "$dest" ]]; then
            confirm "Ese destino ya existe en el repositorio y se actualizará" "$assume_yes" || {
                warn "Omitido: $rel"
                continue
            }
        fi

        if ! preflight_scan_sync_changes "$kind" "$abs" "$dest" "$rel" false "$follow_symlinks" "$allow_sensitive" "$allow_large"; then
            warn "Bloqueado por seguridad/tamaño: $rel (usá --allow-sensitive o --allow-large si corresponde)."
            ((++blocked))
            continue
        fi

        local -a rargs=()
        local arg
        while IFS= read -r arg; do rargs+=("$arg"); done < <(build_rsync_base_args false "$follow_symlinks")

        mkdir -p -- "$(dirname -- "$dest")"
        local out_tmp add_rc=0
        out_tmp="$(make_temp_file)"
        if [[ "$kind" == "directory" ]]; then
            run_rsync_capture "$out_tmp" "${rargs[@]}" --delete -- "$abs/" "$dest/" || add_rc=$?
        else
            run_rsync_capture "$out_tmp" "${rargs[@]}" -- "$abs" "$dest" || add_rc=$?
        fi
        if ((add_rc != 0)); then
            warn "rsync falló (código $add_rc) al copiar '$rel'; no se registró."
            ((++failed))
            continue
        fi

        add_entry_to_registry "$distro" "$kind"$'\t'"$rel"
        ok "Registrado ($distro): $rel"
        ((++registered))
    done

    ((blocked)) && warn "$blocked ruta(s) bloqueada(s) por la guardia de seguridad."
    ((failed)) && warn "$failed ruta(s) no se pudieron copiar con rsync."
    ((registered)) && ok "Listo ($registered registro(s) nuevo(s))."
    if ((blocked + failed > 0 && registered == 0)); then
        return 1
    fi
}

# --- Comandos: SYNC y STATUS ------------------------------------------------

run_sync_internal() {
    local requested_distro=$1 all_distros=$2 dry=$3 prune_missing=$4 fast=$5
    local allow_sensitive=$6 allow_large=$7 verbose=$8 assume_yes=$9
    shift 9
    local -a requested_args=("$@")

    local should_sync_bashrc=false
    local -a repo_requested_args=()
    if ((${#requested_args[@]} == 0)); then
        should_sync_bashrc=true
    else
        local rarg
        for rarg in "${requested_args[@]}"; do
            if [[ "$rarg" == ".bashrc" || "$rarg" == */.bashrc || "$rarg" == "$SAFE_BASHRC_DEST" ]]; then
                should_sync_bashrc=true
                if [[ "$rarg" == "$SAFE_BASHRC_DEST" ]]; then
                    continue
                fi
            fi
            if arg_covers_safe_bashrc_dest "$rarg"; then
                should_sync_bashrc=true
            fi
            repo_requested_args+=("$rarg")
        done
    fi

    local include_common=false
    [[ -z "$requested_distro" && -z "${ACTIVE_DISTRO:-}" ]] && include_common=true

    local -a active_distros=()
    local d
    while IFS= read -r d; do
        [[ -n "$d" ]] && active_distros+=("$d")
    done < <(resolve_target_distros "$requested_distro" "$all_distros" "$include_common")

    local skip_repo_sync=false
    local -a work_items=()
    local entry kind rel

    if ((${#active_distros[@]} == 0)); then
        warn "Aún no hay elementos registrados. Usá: $SCRIPT_NAME add RUTA"
        skip_repo_sync=true
    elif ((${#repo_requested_args[@]})); then
        local arg match line_m
        for arg in "${repo_requested_args[@]}"; do
            if [[ "$arg" == ".bashrc" || "$arg" == */.bashrc ]]; then
                if match="$(resolve_registered_argument "$arg" "${active_distros[@]}" 2>/dev/null)"; then
                    while IFS= read -r line_m; do
                        [[ -n "$line_m" ]] && work_items+=("$line_m")
                    done <<< "$match"
                fi
            else
                while IFS= read -r match; do
                    [[ -n "$match" ]] && work_items+=("$match")
                done < <(resolve_registered_argument "$arg" "${active_distros[@]}")
            fi
        done
        ((${#work_items[@]})) || skip_repo_sync=true
    else
        for d in "${active_distros[@]}"; do
            while IFS=$'\t' read -r kind rel; do
                work_items+=("$d"$'\t'"$kind"$'\t'"$rel")
            done < <(read_distro_entries "$d")
        done
        if ((${#work_items[@]} == 0)); then
            warn "No hay entradas registradas en (${active_distros[*]}). Agregá rutas con 'add'."
            skip_repo_sync=true
        fi
    fi

    local changed_items=0 unchanged_items=0 missing_items=0 pruned_items=0 blocked_items=0 skipped_override=0
    local src dest tmp_out meaning_line

    # La copia segura de .bashrc va ANTES del rsync hacia el repo: si
    # $HOME/Documents/configuracion está registrado, así rsync ya ve el
    # bashrc.txt actualizado y alcanza con un solo sync.
    if [[ "$should_sync_bashrc" == true ]]; then
        sync_safe_bashrc_export "$dry" "$verbose" || ((++blocked_items))
    fi

    if [[ "$skip_repo_sync" != true ]]; then
        for entry in "${work_items[@]}"; do
            IFS=$'\t' read -r d kind rel <<< "$entry"
            src="$(source_for_rel "$rel")"
            dest="$(destination_for_distro "$d" "$kind" "$rel")"

            if [[ "$d" == "common" && "$all_distros" != true ]]; then
                local overriding_d=""
                if overriding_d="$(is_overridden_in_active_distros "$rel" "${active_distros[@]}")"; then
                    [[ "$verbose" == true ]] && info "[$d] Omitido '$rel' (gestionado por distro '$overriding_d')."
                    ((++skipped_override))
                    continue
                fi
            fi

            if [[ ! -e "$src" && ! -L "$src" ]]; then
                ((++missing_items))
                if [[ "$prune_missing" == true ]]; then
                    if [[ "$dry" == true ]]; then
                        printf '%s[%s] *prune-missing   %s%s\n' "$C_WARN" "$d" "${dest#"$REPO_ROOT"/}" "$C_OFF"
                    else
                        if confirm "[$d] El origen '$rel' no existe en \$HOME. ¿Borrar copia del repo y desregistrar?" "$assume_yes"; then
                            [[ -e "$dest" || -L "$dest" ]] && safe_rm_repo_path "$dest"
                            remove_entry_from_registry "$d" "$kind" "$rel"
                            ok "[$d] Purgado del repositorio: $rel"
                            ((++pruned_items))
                        else
                            warn "[$d] Conservado: $rel"
                        fi
                    fi
                else
                    warn "[$d] Ausente en \$HOME (copia conservada): $rel"
                fi
                continue
            fi

            if [[ "$kind" == "directory" && ! -d "$src" ]]; then
                warn "[$d] Conflicto de tipo: '$rel' está como directory, pero en \$HOME ya no es directorio."
                ((++blocked_items))
                continue
            fi
            if [[ "$kind" == "file" && -d "$src" && ! -L "$src" ]]; then
                warn "[$d] Conflicto de tipo: '$rel' está como file, pero en \$HOME ahora es directorio."
                ((++blocked_items))
                continue
            fi

            local -a extra_excludes=()
            if [[ "$d" == "common" && "$kind" == "directory" && "$all_distros" != true ]]; then
                local ex
                while IFS= read -r ex; do
                    [[ -n "$ex" ]] && extra_excludes+=("$ex")
                done < <(collect_overlay_excludes_for_common_dir "$rel" "${active_distros[@]}")
            fi

            if ! preflight_scan_sync_changes "$kind" "$src" "$dest" "$rel" "$fast" false "$allow_sensitive" "$allow_large" "${extra_excludes[@]+"${extra_excludes[@]}"}"; then
                warn "[$d] Bloqueado por seguridad/tamaño: $rel (se omite)."
                ((++blocked_items))
                continue
            fi

            local -a rargs=()
            local arg ex
            while IFS= read -r arg; do rargs+=("$arg"); done < <(build_rsync_base_args "$fast" false)
            if ((${#extra_excludes[@]})); then
                for ex in "${extra_excludes[@]}"; do
                    [[ -n "$ex" ]] && rargs+=(--exclude="$ex")
                done
            fi
            [[ "$dry" == true ]] && rargs+=(--dry-run)

            local sync_rc=0
            tmp_out="$(make_temp_file)"
            if [[ "$kind" == "directory" ]]; then
                local target_dest="$dest"
                if [[ "$dry" == true ]]; then
                    [[ -d "$dest" ]] || target_dest="$(make_temp_dir)"
                else
                    mkdir -p -- "$dest"
                fi
                run_rsync_capture "$tmp_out" "${rargs[@]}" --delete -- "$src/" "$target_dest/" || sync_rc=$?
            else
                local target_dest="$dest"
                if [[ "$dry" == true ]]; then
                    if [[ ! -d "$(dirname -- "$dest")" ]]; then
                        local tmp_dir
                        tmp_dir="$(make_temp_dir)"
                        target_dest="$tmp_dir/$(basename -- "$dest")"
                    fi
                else
                    mkdir -p -- "$(dirname -- "$dest")"
                fi
                run_rsync_capture "$tmp_out" "${rargs[@]}" -- "$src" "$target_dest" || sync_rc=$?
            fi

            if ((sync_rc != 0)); then
                warn "[$d] rsync falló (código $sync_rc) en: $rel (se omite)."
                ((++blocked_items))
                continue
            fi

            local -a lines=()
            while IFS= read -r meaning_line; do
                [[ -n "$meaning_line" ]] && lines+=("$meaning_line")
            done < <(filter_meaningful_itemize "$tmp_out")

            if ((${#lines[@]})); then
                ((++changed_items))
                info "[$d] Cambios en: $rel"
                printf '  %s\n' "${lines[@]}"
            else
                ((++unchanged_items))
                [[ "$verbose" == true ]] && printf '%s[%s] Sin cambios: %s%s\n' "$C_DIM" "$d" "$rel" "$C_OFF"
            fi
        done

        local label="Sincronización"
        [[ "$dry" == true ]] && label="Vista previa"
        printf '\n%s (%s): %d con cambios, %d sin cambios, %d ausentes' \
            "$label" "${active_distros[*]}" "$changed_items" "$unchanged_items" "$missing_items"
        ((pruned_items)) && printf ', %d purgados' "$pruned_items"
        ((blocked_items)) && printf ', %d bloqueados' "$blocked_items"
        ((skipped_override)) && printf ', %d delegados' "$skipped_override"
        printf '.\n'

        if ((missing_items > 0)) && [[ "$prune_missing" != true ]]; then
            warn "Hay $missing_items ruta(s) ausente(s) en \$HOME. Usá --prune-missing o '$SCRIPT_NAME remove --purge RUTA' para quitarlas."
        fi
    fi

    ((blocked_items == 0))
}

cmd_sync() {
    local distro="" all_distros=false dry=false prune_missing=false fast=false
    local allow_sensitive=false allow_large=false verbose=false assume_yes=false
    local -a requested=()

    while (($#)); do
        case "$1" in
            -d|--distro|-p|--profile)
                shift; (($#)) || die "Falta distribución tras $1."
                distro="$1" ;;
            --distro=*|--profile=*) distro="${1#*=}" ;;
            --all-distros|--all-profiles) all_distros=true ;;
            -n|--dry-run) dry=true ;;
            --prune-missing) prune_missing=true ;;
            --fast) fast=true ;;
            --allow-sensitive) allow_sensitive=true ;;
            --allow-large) allow_large=true ;;
            -v|--verbose) verbose=true ;;
            -y|--yes) assume_yes=true ;;
            --) shift; requested+=("$@"); break ;;
            -*) die "Opción desconocida para sync: $1" ;;
            *) requested+=("$1") ;;
        esac
        shift
    done

    if [[ "$dry" == true ]]; then with_lock shared; else with_lock exclusive; fi
    run_sync_internal "$distro" "$all_distros" "$dry" "$prune_missing" "$fast" \
        "$allow_sensitive" "$allow_large" "$verbose" "$assume_yes" "${requested[@]+"${requested[@]}"}"
}

cmd_status() {
    local distro="" all_distros=false fast=false verbose=false
    while (($#)); do
        case "$1" in
            -d|--distro|-p|--profile)
                shift; (($#)) || die "Falta distribución tras $1."
                distro="$1" ;;
            --distro=*|--profile=*) distro="${1#*=}" ;;
            --all-distros|--all-profiles) all_distros=true ;;
            --fast) fast=true ;;
            -v|--verbose) verbose=true ;;
            -*) die "Opción desconocida para status: $1" ;;
            *) die "status no recibe rutas posicionales: $1" ;;
        esac
        shift
    done

    with_lock shared
    printf '%sDistribución activa:%s %s (%s)\n' "$C_BOLD" "$C_OFF" "$(effective_active_distro)" "$(active_distro_source_label)"
    info 'Cambios entre sistema y respaldo (vista previa):'
    run_sync_internal "$distro" "$all_distros" true false "$fast" false false "$verbose" false || true

    printf '\n'
    cmd_git_status
}

# --- Comando: DIFF ----------------------------------------------------------

print_colored_unified_diff() {
    local line
    while IFS= read -r line; do
        if [[ "$line" == "--- "* || "$line" == "+++ "* ]]; then
            printf '%s%s%s\n' "$C_BOLD" "$line" "$C_OFF"
        elif [[ "$line" == "@@ "* ]]; then
            printf '%s%s%s\n' "$C_INFO" "$line" "$C_OFF"
        elif [[ "$line" == "+"* ]]; then
            printf '%s%s%s\n' "$C_OK" "$line" "$C_OFF"
        elif [[ "$line" == "-"* ]]; then
            printf '%s%s%s\n' "$C_ERR" "$line" "$C_OFF"
        else
            printf '%s\n' "$line"
        fi
    done
}

diff_two_files() {
    local label_a=$1 file_a=$2 label_b=$3 file_b=$4
    if [[ -L "$file_a" || -L "$file_b" ]]; then
        local ta="" tb="" is_la=0 is_lb=0
        [[ -L "$file_a" ]] && { is_la=1; ta="$(readlink -- "$file_a")"; }
        [[ -L "$file_b" ]] && { is_lb=1; tb="$(readlink -- "$file_b")"; }
        if ((is_la != is_lb)) || [[ "$ta" != "$tb" ]]; then
            printf '%sSymlink distinto:%s %s (%s) vs %s (%s)\n' \
                "$C_INFO" "$C_OFF" "$label_a" "${ta:-archivo}" "$label_b" "${tb:-archivo}"
            return 1
        fi
        return 0
    fi

    local rc=0 out
    out="$(LC_ALL=C diff -u --label "$label_a" --label "$label_b" -- "$file_a" "$file_b" 2>&1)" || rc=$?
    case "$rc" in
        0) return 0 ;;
        1) printf '%s\n' "$out" | print_colored_unified_diff; return 1 ;;
        *) printf '%s\n' "$out"; return 1 ;;
    esac
}

cmd_diff() {
    local distro="" all_distros=false direction="to-repo" fast=false exit_code=false
    local -a requested=()

    while (($#)); do
        case "$1" in
            -d|--distro|-p|--profile)
                shift; (($#)) || die "Falta distribución tras $1."
                distro="$1" ;;
            --distro=*|--profile=*) distro="${1#*=}" ;;
            --all-distros|--all-profiles) all_distros=true ;;
            --to-repo) direction="to-repo" ;;
            --to-home) direction="to-home" ;;
            --fast) fast=true ;;
            --exit-code) exit_code=true ;;
            --) shift; requested+=("$@"); break ;;
            -*) die "Opción desconocida para diff: $1" ;;
            *) requested+=("$1") ;;
        esac
        shift
    done

    with_lock shared

    local include_common=false
    [[ -z "$distro" && -z "${ACTIVE_DISTRO:-}" ]] && include_common=true

    local -a active_distros=()
    local d
    while IFS= read -r d; do
        [[ -n "$d" ]] && active_distros+=("$d")
    done < <(resolve_target_distros "$distro" "$all_distros" "$include_common")

    ((${#active_distros[@]})) || { warn "No hay distribuciones registradas."; return 0; }

    local -a work_items=()
    local entry kind rel
    if ((${#requested[@]})); then
        local arg match
        for arg in "${requested[@]}"; do
            while IFS= read -r match; do
                [[ -n "$match" ]] && work_items+=("$match")
            done < <(resolve_registered_argument "$arg" "${active_distros[@]}")
        done
    else
        for d in "${active_distros[@]}"; do
            while IFS=$'\t' read -r kind rel; do
                work_items+=("$d"$'\t'"$kind"$'\t'"$rel")
            done < <(read_distro_entries "$d")
        done
    fi

    if ((${#work_items[@]} == 0)); then
        warn "No hay entradas registradas para comparar en (${active_distros[*]})."
        return 0
    fi

    local has_diff=0 src dest
    for entry in "${work_items[@]}"; do
        IFS=$'\t' read -r d kind rel <<< "$entry"
        src="$(source_for_rel "$rel")"
        dest="$(destination_for_distro "$d" "$kind" "$rel")"

        if [[ "$d" == "common" && "$all_distros" != true ]]; then
            is_overridden_in_active_distros "$rel" "${active_distros[@]}" >/dev/null && continue
        fi

        if [[ ! -e "$src" && ! -L "$src" ]]; then
            printf '%s[%s] Sólo en respaldo (ausente en $HOME): %s%s\n' "$C_WARN" "$d" "$rel" "$C_OFF"
            has_diff=1
            continue
        fi
        if [[ ! -e "$dest" && ! -L "$dest" ]]; then
            printf '%s[%s] Sólo en $HOME (falta copia en repo): %s%s\n' "$C_WARN" "$d" "$rel" "$C_OFF"
            has_diff=1
            continue
        fi

        if [[ "$kind" == "file" ]]; then
            if [[ "$direction" == "to-repo" ]]; then
                diff_two_files "$d/$rel" "$dest" "home/$rel" "$src" || has_diff=1
            else
                diff_two_files "home/$rel" "$src" "$d/$rel" "$dest" || has_diff=1
            fi
        else
            local -a rargs=() extra_excludes=()
            local arg ex
            while IFS= read -r arg; do rargs+=("$arg"); done < <(build_rsync_base_args "$fast" false)
            if [[ "$d" == "common" && "$all_distros" != true ]]; then
                while IFS= read -r ex; do
                    [[ -n "$ex" ]] && extra_excludes+=("$ex")
                done < <(collect_overlay_excludes_for_common_dir "$rel" "${active_distros[@]}")
            fi
            if ((${#extra_excludes[@]})); then
                for ex in "${extra_excludes[@]}"; do
                    [[ -n "$ex" ]] && rargs+=(--exclude="$ex")
                done
            fi
            rargs+=(--dry-run --delete)

            local out_tmp
            out_tmp="$(make_temp_file)"
            if [[ "$direction" == "to-repo" ]]; then
                run_rsync_capture "$out_tmp" "${rargs[@]}" -- "$src/" "$dest/"
            else
                run_rsync_capture "$out_tmp" "${rargs[@]}" -- "$dest/" "$src/"
            fi

            local line code subpath
            while IFS= read -r line; do
                if [[ "$line" == "*deleting   "* ]]; then
                    subpath="${line#\*deleting   }"
                    printf '%s[%s] - [se borraría] %s/%s%s\n' "$C_ERR" "$d" "$rel" "$subpath" "$C_OFF"
                    has_diff=1
                elif [[ "$line" =~ ^([<>ch.*][fdLDS].{9})\ (.+)$ ]]; then
                    code="${BASH_REMATCH[1]}"
                    subpath="${BASH_REMATCH[2]}"
                    [[ "$code" == ".d"* && "$subpath" == "./" ]] && continue
                    if [[ "$code" == ">f+++++++++" || "$code" == "<f+++++++++" ]]; then
                        printf '%s[%s] + [nuevo] %s/%s%s\n' "$C_OK" "$d" "$rel" "$subpath" "$C_OFF"
                        has_diff=1
                    elif [[ "${code:1:1}" == "f" ]]; then
                        printf '%s[%s] ~ [modificado] %s/%s%s\n' "$C_INFO" "$d" "$rel" "$subpath" "$C_OFF"
                        if [[ "$direction" == "to-repo" ]]; then
                            diff_two_files "$d/$rel/$subpath" "$dest/$subpath" "home/$rel/$subpath" "$src/$subpath" || true
                        else
                            diff_two_files "home/$rel/$subpath" "$src/$subpath" "$d/$rel/$subpath" "$dest/$subpath" || true
                        fi
                        has_diff=1
                    elif [[ "${code:1:1}" == "L" ]]; then
                        printf '%s[%s] ~ [symlink] %s/%s%s\n' "$C_INFO" "$d" "$rel" "$subpath" "$C_OFF"
                        has_diff=1
                    fi
                fi
            done < <(filter_meaningful_itemize "$out_tmp")
        fi
    done

    if ((has_diff == 0)); then
        ok "Sin diferencias."
    elif [[ "$exit_code" == true ]]; then
        return 1
    fi
}

# --- Snapshots locales + RESTORE + ROLLBACK ---------------------------------

prune_old_backups() {
    [[ -d "$BACKUP_ROOT" ]] || return 0
    local -a snaps=()
    local s
    while IFS= read -r s; do
        [[ -n "$s" ]] && snaps+=("$s")
    done < <(find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d | LC_ALL=C sort -r)

    local i
    for ((i = MAX_BACKUP_SNAPSHOTS; i < ${#snaps[@]}; i++)); do
        rm -rf -- "${snaps[$i]}"
    done
}

create_restore_backup() {
    local mode=$1
    shift
    local -a entries=("$@")

    local stamp
    stamp="$(date '+%Y%m%d_%H%M%S')_$$"
    local bdir="$BACKUP_ROOT/$stamp"
    mkdir -p -- "$bdir/data"

    local manifest="$bdir/manifest.tsv"
    : > "$manifest"

    local entry d kind rel local_src backup_dst existed
    for entry in "${entries[@]}"; do
        IFS=$'\t' read -r d kind rel <<< "$entry"
        local_src="$(source_for_rel "$rel")"
        backup_dst="$bdir/data/$rel"
        if [[ -e "$local_src" || -L "$local_src" ]]; then
            existed=1
            if [[ -d "$local_src" && ! -L "$local_src" ]]; then
                mkdir -p -- "$backup_dst"
                LC_ALL=C rsync -rlpt --no-owner --no-group -- "$local_src/" "$backup_dst/"
            else
                mkdir -p -- "$(dirname -- "$backup_dst")"
                LC_ALL=C rsync -rlpt --no-owner --no-group -- "$local_src" "$backup_dst"
            fi
        else
            existed=0
        fi
        printf '%s\t%s\t%s\t%s\t%s\n' "$d" "$kind" "$rel" "$existed" "$mode" >> "$manifest"
    done

    prune_old_backups
    printf '%s\n' "$stamp"
}

cmd_restore() {
    local distro="" mode="normal" dry=false no_backup=false assume_yes=false fast=false
    local -a requested=()

    while (($#)); do
        case "$1" in
            -d|--distro|-p|--profile)
                shift; (($#)) || die "Falta distribución tras $1."
                distro="$1" ;;
            --distro=*|--profile=*) distro="${1#*=}" ;;
            --safe)
                [[ "$mode" != "mirror" ]] || die "No podés combinar --safe y --mirror."
                mode="safe" ;;
            --mirror)
                [[ "$mode" != "safe" ]] || die "No podés combinar --safe y --mirror."
                mode="mirror" ;;
            -n|--dry-run) dry=true ;;
            --no-backup) no_backup=true ;;
            --fast) fast=true ;;
            -y|--yes) assume_yes=true ;;
            --) shift; requested+=("$@"); break ;;
            -*) die "Opción desconocida para restore: $1" ;;
            *) requested+=("$1") ;;
        esac
        shift
    done

    with_lock exclusive

    local -a active_distros=()
    local d
    while IFS= read -r d; do
        [[ -n "$d" ]] && active_distros+=("$d")
    done < <(resolve_target_distros "$distro" false true)

    ((${#active_distros[@]})) || die "No hay elementos registrados para restaurar."

    local -a entries=()
    local entry kind rel dest src
    if ((${#requested[@]})); then
        local arg match
        for arg in "${requested[@]}"; do
            while IFS= read -r match; do
                [[ -n "$match" ]] && entries+=("$match")
            done < <(resolve_registered_argument "$arg" "${active_distros[@]}")
        done
    else
        for d in "${active_distros[@]}"; do
            while IFS=$'\t' read -r kind rel; do
                entries+=("$d"$'\t'"$kind"$'\t'"$rel")
            done < <(read_distro_entries "$d")
        done
    fi

    local -a safe_entries=()
    local p_d p_rel
    for entry in "${entries[@]}"; do
        IFS=$'\t' read -r p_d _ p_rel <<< "$entry"
        if is_protected_home_rel "$p_rel"; then
            warn "[$p_d] Protegido, no se restaura: \$HOME/$p_rel (el .bashrc nunca se modifica; su contenido sólo se copia de forma segura con sync)."
            continue
        fi
        safe_entries+=("$entry")
    done
    entries=("${safe_entries[@]+"${safe_entries[@]}"}")

    ((${#entries[@]})) || die "No hay elementos para restaurar en (${active_distros[*]}) (el .bashrc está protegido)."

    printf '%sDistribuciones a aplicar (en orden):%s %s\n' "$C_BOLD" "$C_OFF" "${active_distros[*]}"
    printf '%sModo:%s %s\n' "$C_BOLD" "$C_OFF" "$mode"
    printf 'Se evaluarán %d elemento(s):\n' "${#entries[@]}"
    for entry in "${entries[@]}"; do
        IFS=$'\t' read -r d kind rel <<< "$entry"
        dest="$(destination_for_distro "$d" "$kind" "$rel")"
        [[ -e "$dest" || -L "$dest" ]] || die "Falta la copia en el repositorio: ${dest#"$REPO_ROOT"/}"
        printf '  [%s] %s → %s\n' "$d" "${dest#"$REPO_ROOT"/}" "$HOME_LOGICAL/$rel"
    done

    case "$mode" in
        safe)   info 'Modo seguro (--safe): sólo restaurará archivos que no existan aún en $HOME.' ;;
        normal) warn 'Modo normal: actualizará archivos en $HOME (sin borrar archivos locales extra).' ;;
        mirror) warn 'Modo espejo (--mirror): sobrescribirá y eliminará en $HOME archivos ausentes en directorios del respaldo.' ;;
    esac

    if [[ "$dry" != true ]]; then
        confirm 'Esta operación modificará tu sistema' "$assume_yes" || {
            warn 'Restauración cancelada.'
            return 0
        }
        if [[ "$no_backup" != true ]]; then
            local snap_id
            snap_id="$(create_restore_backup "$mode" "${entries[@]}")"
            ok "Snapshot previo guardado: $snap_id (para revertir: $SCRIPT_NAME rollback $snap_id)"
        fi
    fi

    local -a base_rargs=()
    local arg_r
    while IFS= read -r arg_r; do base_rargs+=("$arg_r"); done < <(build_rsync_base_args "$fast" false)

    for entry in "${entries[@]}"; do
        IFS=$'\t' read -r d kind rel <<< "$entry"
        src="$(source_for_rel "$rel")"
        dest="$(destination_for_distro "$d" "$kind" "$rel")"

        local -a rargs=("${base_rargs[@]}")
        [[ "$dry" == true ]] && rargs+=(--dry-run)
        [[ "$mode" == "safe" ]] && rargs+=(--ignore-existing)

        local tmp_out
        tmp_out="$(make_temp_file)"

        if [[ "$kind" == "directory" ]]; then
            [[ "$mode" == "mirror" ]] && rargs+=(--delete)
            local target_src="$src"
            if [[ "$dry" == true ]]; then
                [[ -d "$src" ]] || target_src="$(make_temp_dir)"
            else
                if [[ -L "$src" || ( -e "$src" && ! -d "$src" ) ]]; then
                    die "Conflicto en \$HOME: '$src' existe como archivo/enlace y no como directorio."
                fi
                mkdir -p -- "$src"
            fi
            run_rsync_capture "$tmp_out" "${rargs[@]}" -- "$dest/" "$target_src/"
        else
            local target_src="$src"
            if [[ "$dry" == true ]]; then
                if [[ ! -d "$(dirname -- "$src")" ]]; then
                    local tmp_d
                    tmp_d="$(make_temp_dir)"
                    target_src="$tmp_d/$(basename -- "$src")"
                fi
            else
                if [[ -d "$src" && ! -L "$src" ]]; then
                    die "Conflicto en \$HOME: '$src' es un directorio y el respaldo es un archivo."
                fi
                mkdir -p -- "$(dirname -- "$src")"
            fi
            run_rsync_capture "$tmp_out" "${rargs[@]}" -- "$dest" "$target_src"
        fi

        local -a changes=()
        local cline
        while IFS= read -r cline; do
            [[ -n "$cline" ]] && changes+=("$cline")
        done < <(filter_meaningful_itemize "$tmp_out")

        if ((${#changes[@]})); then
            info "[$d] $rel"
            printf '  %s\n' "${changes[@]}"
        fi
    done

    if [[ "$dry" == true ]]; then
        ok 'Vista previa de restauración finalizada (no se modificó $HOME).'
    else
        ok 'Restauración completada.'
    fi
}

cmd_rollback() {
    local list_only=false assume_yes=false target_id=""
    while (($#)); do
        case "$1" in
            --list) list_only=true ;;
            -y|--yes) assume_yes=true ;;
            -*) die "Opción desconocida para rollback: $1" ;;
            *) [[ -z "$target_id" ]] || die "Sólo podés indicar un ID de snapshot."; target_id="$1" ;;
        esac
        shift
    done

    with_lock exclusive

    if [[ ! -d "$BACKUP_ROOT" ]]; then
        warn "No existen snapshots de respaldo en $BACKUP_ROOT."
        return 0
    fi

    local -a snaps=()
    local s
    while IFS= read -r s; do
        [[ -n "$s" ]] && snaps+=("$(basename -- "$s")")
    done < <(find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d | LC_ALL=C sort -r)

    ((${#snaps[@]})) || { warn "No hay snapshots disponibles."; return 0; }

    if [[ "$list_only" == true ]]; then
        printf '%-24s %s\n' "SNAPSHOT" "ELEMENTOS"
        for s in "${snaps[@]}"; do
            local m="$BACKUP_ROOT/$s/manifest.tsv"
            local count=0
            [[ -f "$m" ]] && count="$(wc -l < "$m")"
            count="${count//[[:space:]]/}"
            printf '%-24s %s\n' "$s" "$count"
        done
        return 0
    fi

    [[ -n "$target_id" ]] || target_id="${snaps[0]}"
    [[ "$target_id" =~ ^[A-Za-z0-9._-]+$ ]] || die "ID de snapshot inválido: $target_id"

    local bdir="$BACKUP_ROOT/$target_id"
    local manifest="$bdir/manifest.tsv"
    [[ -f "$manifest" ]] || die "Snapshot no encontrado o inválido: $target_id"

    printf 'Se revertirá desde el snapshot %s:\n' "$target_id"
    local d kind rel existed mode_flag
    while IFS=$'\t' read -r d kind rel existed mode_flag; do
        if is_protected_home_rel "$rel"; then
            warn "Protegido, se omite en el rollback: \$HOME/$rel"
            continue
        fi
        valid_rel_path "$rel" || die "Ruta inválida en snapshot: $rel"
        if [[ "$existed" == "1" ]]; then
            printf '  [restaurar estado previo] %s/%s\n' "$HOME_LOGICAL" "$rel"
        else
            printf '  [eliminar creado por restore] %s/%s\n' "$HOME_LOGICAL" "$rel"
        fi
    done < "$manifest"

    confirm "Se revertirán estos cambios en \$HOME" "$assume_yes" || {
        warn "Rollback cancelado."
        return 0
    }

    while IFS=$'\t' read -r d kind rel existed mode_flag; do
        is_protected_home_rel "$rel" && continue
        local home_target="$HOME_LOGICAL/$rel"
        local snap_src="$bdir/data/$rel"
        is_within "$home_target" "$HOME_LOGICAL" && [[ "$home_target" != "$HOME_LOGICAL" ]] || {
            die "Ruta insegura al hacer rollback: $home_target"
        }
        if [[ "$existed" == "1" ]]; then
            if [[ "$kind" == "directory" ]]; then
                mkdir -p -- "$home_target"
                LC_ALL=C rsync -rlpt --no-owner --no-group --delete -- "$snap_src/" "$home_target/"
            else
                mkdir -p -- "$(dirname -- "$home_target")"
                LC_ALL=C rsync -rlpt --no-owner --no-group -- "$snap_src" "$home_target"
            fi
        else
            rm -rf -- "$home_target"
        fi
    done < "$manifest"

    ok "Rollback completado desde snapshot $target_id."
}

# --- Comandos: LIST, REMOVE, EXCLUDES, DISTRO -------------------------------

cmd_list() {
    local distro="" all_distros=true
    while (($#)); do
        case "$1" in
            -d|--distro|-p|--profile)
                shift; (($#)) || die "Falta distribución tras $1."
                distro="$1"; all_distros=false ;;
            --distro=*|--profile=*) distro="${1#*=}"; all_distros=false ;;
            --all-distros|--all-profiles) all_distros=true ;;
            -*) die "Opción desconocida para list: $1" ;;
            *) die "list no recibe argumentos posicionales: $1" ;;
        esac
        shift
    done

    local -a distros=()
    local d active_d
    while IFS= read -r d; do
        [[ -n "$d" ]] && distros+=("$d")
    done < <(resolve_target_distros "$distro" "$all_distros" false)

    if ((${#distros[@]} == 0)); then
        printf 'No hay elementos registrados.\n'
        return 0
    fi

    active_d="$(effective_active_distro)"
    local total=0 kind rel dest src state marker
    printf '%-14s %-10s %-8s %-36s %s\n' "DISTRO" "TIPO" "LOCAL" "ORIGEN" "DESTINO"
    for d in "${distros[@]}"; do
        marker=" "
        [[ "$d" == "$active_d" ]] && marker="*"
        while IFS=$'\t' read -r kind rel; do
            src="$(source_for_rel "$rel")"
            dest="$(destination_for_distro "$d" "$kind" "$rel")"
            if [[ -e "$src" || -L "$src" ]]; then state="OK"; else state="AUSENTE"; fi
            printf '%s %-12s %-10s %-8s %-36s %s\n' "$marker" "$d" "$kind" "$state" "\$HOME/$rel" "${dest#"$REPO_ROOT"/}"
            ((++total))
        done < <(read_distro_entries "$d")
    done

    ((total == 0)) && printf '(Sin entradas en el registro)\n' || true
}

cmd_remove() {
    local distro="" purge=false dry=false assume_yes=false
    local -a requested=()

    while (($#)); do
        case "$1" in
            -d|--distro|-p|--profile)
                shift; (($#)) || die "Falta distribución tras $1."
                distro="$1" ;;
            --distro=*|--profile=*) distro="${1#*=}" ;;
            --purge) purge=true ;;
            -n|--dry-run) dry=true ;;
            -y|--yes) assume_yes=true ;;
            --) shift; requested+=("$@"); break ;;
            -*) die "Opción desconocida para remove: $1" ;;
            *) requested+=("$1") ;;
        esac
        shift
    done

    ((${#requested[@]})) || die "Indicá al menos una ruta registrada."
    with_lock exclusive

    local -a search_distros=()
    local d
    if [[ -n "$distro" ]]; then
        if [[ "$distro" == "auto" ]]; then
            search_distros+=("$(resolve_default_distro)")
        else
            validate_distro_name "$distro"
            search_distros+=("$distro")
        fi
    else
        while IFS= read -r d; do
            [[ -n "$d" ]] && search_distros+=("$d")
        done < <(list_existing_distros)
    fi

    ((${#search_distros[@]})) || die "No hay elementos registrados."

    local req match kind rel dest
    for req in "${requested[@]}"; do
        local -a found=()
        while IFS= read -r match; do
            [[ -n "$match" ]] && found+=("$match")
        done < <(resolve_registered_argument "$req" "${search_distros[@]}")

        if ((${#found[@]} > 1)); then
            local dlist="" m_d m_k m_r
            for match in "${found[@]}"; do
                IFS=$'\t' read -r m_d m_k m_r <<< "$match"
                dlist+="$m_d "
            done
            die "La ruta '$req' existe en múltiples distros ($dlist). Indicá cuál con: -d NOMBRE"
        fi

        IFS=$'\t' read -r d kind rel <<< "${found[0]}"
        dest="$(destination_for_distro "$d" "$kind" "$rel")"

        if [[ "$dry" == true ]]; then
            info "[dry-run] Dejaría de registrar ($d): $rel"
            [[ "$purge" == true ]] && printf '  Borraría copia: %s\n' "${dest#"$REPO_ROOT"/}"
            continue
        fi

        if [[ "$purge" == true ]]; then
            confirm "[$d] Se borrará del respaldo '${dest#"$REPO_ROOT"/}' y se dejará de registrar" "$assume_yes" || {
                warn "Omitido: $rel"
                continue
            }
            [[ -e "$dest" || -L "$dest" ]] && safe_rm_repo_path "$dest"
        fi

        remove_entry_from_registry "$d" "$kind" "$rel"
        if [[ "$purge" == true ]]; then
            local remaining
            remaining="$(read_distro_entries "$d" | wc -l)"
            remaining="${remaining//[[:space:]]/}"
            if [[ "$remaining" == "0" ]]; then
                rm -f -- "$(registry_for_distro "$d")"
                rmdir -- "$DISTROS_STATE_DIR/$d" 2>/dev/null || true
            fi
        fi
        ok "Dejó de registrarse ($d): $rel"
    done
}

cmd_excludes() {
    local action=${1:-show}
    case "$action" in
        path) printf '%s\n' "$EXCLUDES_FILE" ;;
        init)
            init_excludes_if_missing
            ok "Exclusiones listas en: ${EXCLUDES_FILE#"$REPO_ROOT"/}" ;;
        edit)
            init_excludes_if_missing
            local editor="${EDITOR:-${VISUAL:-nano}}"
            command -v "$editor" >/dev/null 2>&1 || editor="vi"
            "$editor" "$EXCLUDES_FILE" ;;
        show)
            if [[ -f "$EXCLUDES_FILE" ]]; then
                cat -- "$EXCLUDES_FILE"
            else
                warn "Aún no existe ${EXCLUDES_FILE#"$REPO_ROOT"/}. Ejecutá: $SCRIPT_NAME excludes init"
            fi ;;
        *) die "Subcomando desconocido para excludes: $action (usá: show | init | edit | path)" ;;
    esac
}

cmd_distros() {
    local action=${1:-list}
    shift || true
    case "$action" in
        set)
            (($# == 1)) || die "Uso: $SCRIPT_NAME distro set NOMBRE"
            save_user_distro_override "$1"
            ok "Distribución fija guardada para esta PC: $1" ;;
        reset|auto)
            clear_user_distro_override
            ok "Distribución restablecida a auto ($(get_system_distro || printf 'linux'))." ;;
        list)
            local sys active src saved
            sys="$(get_system_distro || printf 'desconocida')"
            active="$(effective_active_distro)"
            src="$(active_distro_source_label)"
            saved="$(read_user_distro_override || true)"

            printf '%sDistribución del sistema:%s %s\n' "$C_BOLD" "$C_OFF" "$sys"
            printf '%sDistribución activa:%s      %s (%s)\n' "$C_BOLD" "$C_OFF" "$active" "$src"
            [[ -n "$saved" ]] && printf '%sFija en esta PC:%s          %s\n' "$C_BOLD" "$C_OFF" "$saved"
            printf '\n%sDistribuciones con registros en el repo:%s\n' "$C_BOLD" "$C_OFF"

            local -a existing=()
            local d count
            while IFS= read -r d; do
                [[ -n "$d" ]] && existing+=("$d")
            done < <(list_existing_distros)

            if ((${#existing[@]} == 0)); then
                printf '  (ninguna aún; se creará "%s/" al hacer tu primer add)\n' "$active"
                return 0
            fi
            for d in "${existing[@]}"; do
                count="$(read_distro_entries "$d" | wc -l)"
                count="${count//[[:space:]]/}"
                if [[ "$d" == "$active" ]]; then
                    printf '  * %-14s (%s entradas) [ACTIVA]\n' "$d" "$count"
                else
                    printf '    %-14s (%s entradas)\n' "$d" "$count"
                fi
            done ;;
        *) die "Subcomando desconocido para distro: $action (usá: list | set NOMBRE | reset)" ;;
    esac
}
