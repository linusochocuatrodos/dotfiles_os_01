#!/usr/bin/env bash
# shellcheck shell=bash
# Seguridad (guardia de secretos, audit), extracción segura de .bashrc,
# operaciones Git (manual/auto) y doctor.
# Ubicación esperada: Core/lib/git_security.sh

OUTPUT_BASE_DIR="${OUTPUT_BASE_DIR:-$HOME}"

SENSITIVE_NAME_RE='^(\.env(\..+)?|id_(rsa|dsa|ecdsa|ed25519)|.*\.(pem|key|p12|pfx|kdbx|jks|ovpn)|\.netrc|\.pgpass|\.my\.cnf|credentials\.(json|ya?ml|toml|ini|txt)|.*[-_.]?secrets?\.(json|ya?ml|toml|ini|env|sh)|auth\.json|cookies.*\.sqlite.*|Cookies|Login Data.*|key4\.db|logins\.json|places\.sqlite|\.(bash|zsh|sh|python|psql|mysql|sqlite)_history)$'
SENSITIVE_NAME_ALLOW_RE='^\.env\.(example|sample|template|dist)$'
SENSITIVE_CONTENT_RE='-----BEGIN ([A-Z0-9 ]+ )?PRIVATE KEY-----|AKIA[0-9A-Z]{16}|(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{30,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{35}|xox[baprs]-[0-9A-Za-z-]{10,}|glpat-[0-9A-Za-z_-]{20,}|npm_[A-Za-z0-9]{36}|sk-(proj|live|test|ant-api)[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9]{40,}'

BASHRC_FIN_RE='^[[:space:]]*#[[:space:]]*FIN([[:space:]]*[-_]?BACKUP)?[[:space:]]*$'
BASHRC_SENSITIVE_VAR_RE='^[[:space:]]*(EXPORT[[:space:]]+|DECLARE[[:space:]]+(-[A-Z]+[[:space:]]+)?|TYPESET[[:space:]]+(-[A-Z]+[[:space:]]+)?|LOCAL[[:space:]]+)?([A-Z_][A-Z0-9_]*_)?(API_KEY|ACCESS_KEY|SECRET_KEY|PRIVATE_KEY|AUTH_KEY|CLIENT_SECRET|BEARER_TOKEN|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)[[:space:]]*='
BASHRC_URL_CRED_RE='https?://[^[:space:]:/]+:[^[:space:]@]+@'

# --- Extracción y verificación segura de .bashrc (corte en # FIN) -----------

extract_safe_bashrc_file() {
    local src=$1 dest=$2
    local raw_cut_tmp
    raw_cut_tmp="$(make_temp_file)"
    : > "$raw_cut_tmp"

    # 1) Copiar sólo lo que está por encima del marcador "# FIN"
    local found_fin=false line
    while IFS= read -r line || [[ -n "$line" ]]; do
        line="${line%$'\r'}"
        if [[ "${line^^}" =~ $BASHRC_FIN_RE ]]; then
            found_fin=true
            break
        fi
        printf '%s\n' "$line" >> "$raw_cut_tmp"
    done < "$src"

    if [[ "$found_fin" != true ]]; then
        warn "[safe-bashrc] No se encontró el marcador '# FIN' en $src."
        warn "[safe-bashrc] Agregá '# FIN' al final de tu bloque portable para excluir líneas de instaladores."
        return 1
    fi

    # 2) Reemplazar rutas personales (/home/<usuario>...) por $HOME y limpiar líneas vacías finales
    awk -v p1="$HOME_LOGICAL" -v p2="$HOME_REAL" -v p3="${USER:+/home/$USER}" '
    function replace_home_literal(str, pat,    idx, out, plen, after) {
        if (pat == "" || pat == "/") return str
        plen = length(pat)
        out = ""
        while ((idx = index(str, pat)) > 0) {
            after = substr(str, idx + plen, 1)
            if (after == "" || after ~ /^[\/:"'\'' \t,;)|&]/) {
                out = out substr(str, 1, idx - 1) "$HOME"
                str = substr(str, idx + plen)
            } else {
                out = out substr(str, 1, idx + plen - 1)
                str = substr(str, idx + plen)
            }
        }
        return out str
    }
    {
        line = $0
        line = replace_home_literal(line, p1)
        if (p2 != "" && p2 != p1) line = replace_home_literal(line, p2)
        if (p3 != "" && p3 != p1 && p3 != p2) line = replace_home_literal(line, p3)
        lines[NR] = line
        if (line !~ /^[[:space:]]*$/) last_nonempty = NR
    }
    END {
        for (i = 1; i <= last_nonempty; i++) print lines[i]
    }' "$raw_cut_tmp" > "$dest"

    # 3) Verificar estrictamente que NO haya secretos ni credenciales encima de "# FIN"
    local lineno=0 issues=0 upper_line
    while IFS= read -r line || [[ -n "$line" ]]; do
        ((++lineno))
        upper_line="${line^^}"
        if [[ "$upper_line" =~ $BASHRC_SENSITIVE_VAR_RE ]]; then
            warn "[safe-bashrc] Bloqueado encima de '# FIN' (línea $lineno): variable sensible detectada."
            ((++issues))
        elif [[ "$line" =~ $SENSITIVE_CONTENT_RE ]]; then
            warn "[safe-bashrc] Bloqueado encima de '# FIN' (línea $lineno): patrón de clave/token detectado."
            ((++issues))
        elif [[ "$line" =~ $BASHRC_URL_CRED_RE ]]; then
            warn "[safe-bashrc] Bloqueado encima de '# FIN' (línea $lineno): URL con credenciales embebidas."
            ((++issues))
        elif [[ "$line" =~ (^|[[:space:]\;\|&])sshpass[[:space:]]+-p[[:space:]] ]]; then
            warn "[safe-bashrc] Bloqueado encima de '# FIN' (línea $lineno): contraseña inline en sshpass."
            ((++issues))
        fi
    done < "$dest"

    if ((issues > 0)); then
        warn "[safe-bashrc] Mové esas claves a ~/.bashrc.d/99-secrets.sh o debajo de '# FIN'."
        return 1
    fi
    return 0
}

# --- Guardia de secretos, tamaño y auditoría -------------------------------

file_size_bytes() {
    local f=$1
    stat -c '%s' -- "$f" 2>/dev/null || wc -c < "$f"
}

check_single_file_safety() {
    local file_path=$1 display_rel=$2 allow_sensitive=$3 allow_large=$4
    local issues=0 base
    base="$(basename -- "$file_path")"

    if [[ "$allow_sensitive" != true ]]; then
        if [[ "$base" =~ $SENSITIVE_NAME_RE && ! "$base" =~ $SENSITIVE_NAME_ALLOW_RE ]]; then
            warn "[SECRETO/NOMBRE] Archivo riesgoso para repo público: $display_rel"
            ((++issues))
        fi
    fi

    if [[ -f "$file_path" && ! -L "$file_path" ]]; then
        local size max_bytes
        size="$(file_size_bytes "$file_path")"
        size="${size//[[:space:]]/}"
        max_bytes=$((MAX_FILE_MB * 1024 * 1024))
        if [[ "$allow_large" != true ]] && ((size > max_bytes)); then
            warn "[TAMAÑO] Supera ${MAX_FILE_MB} MiB ($((size / 1048576)) MiB): $display_rel"
            ((++issues))
        fi

        if [[ "$allow_sensitive" != true ]] && ((size > 0 && size <= 2097152)); then
            if LC_ALL=C grep -EIm 1 -- "$SENSITIVE_CONTENT_RE" "$file_path" >/dev/null 2>&1; then
                warn "[SECRETO/CONTENIDO] Posible clave privada o token en: $display_rel"
                ((++issues))
            fi
        fi
    fi

    return "$issues"
}

audit_repo_paths() {
    local distro=${1:-} all_distros=${2:-true}
    local -a distros=()
    local d
    while IFS= read -r d; do
        [[ -n "$d" ]] && distros+=("$d")
    done < <(resolve_target_distros "$distro" "$all_distros" false)

    local issues=0 scanned=0 kind rel dest f
    for d in "${distros[@]}"; do
        while IFS=$'\t' read -r kind rel; do
            dest="$(destination_for_distro "$d" "$kind" "$rel")"
            [[ -e "$dest" || -L "$dest" ]] || continue
            if [[ -d "$dest" && ! -L "$dest" ]]; then
                while IFS= read -r -d '' f; do
                    ((++scanned))
                    if ! check_single_file_safety "$f" "${f#"$REPO_ROOT"/}" false false; then
                        ((++issues))
                    fi
                done < <(find "$dest" -name '.git' -prune -o \( -type f -o -type l \) -print0)
            else
                ((++scanned))
                if ! check_single_file_safety "$dest" "${dest#"$REPO_ROOT"/}" false false; then
                    ((++issues))
                fi
            fi
        done < <(read_distro_entries "$d")
    done

    if ((issues == 0)); then
        ok "Auditoría limpia ($scanned archivo(s) inspeccionado(s))."
        return 0
    else
        warn "Auditoría finalizada: $issues alerta(s) en $scanned archivo(s)."
        return 1
    fi
}

cmd_audit() {
    local distro="" all_distros=true
    while (($#)); do
        case "$1" in
            -d|--distro|-p|--profile)
                shift; (($#)) || die "Falta distribución tras $1."
                distro="$1"; all_distros=false ;;
            --distro=*|--profile=*) distro="${1#*=}"; all_distros=false ;;
            --all-distros|--all-profiles) all_distros=true ;;
            -*) die "Opción desconocida para audit: $1" ;;
            *) die "audit no acepta rutas posicionales: $1" ;;
        esac
        shift
    done
    with_lock shared
    audit_repo_paths "$distro" "$all_distros"
}

# --- Git: tamaño, staging, credenciales efímeras, manual y auto -------------

git_repo_size() {
    du -sh -- "$REPO_ROOT/.git" 2>/dev/null | awk '{print $1}' || printf '?'
}

record_git_size_log() {
    mkdir -p -- "$APP_STATE_DIR"
    printf '%s\t%s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$(git_repo_size)" >> "$GIT_SIZE_LOG"
}

scan_staged_files_for_secrets() {
    local staged_file issues=0
    while IFS= read -r -d '' staged_file; do
        local full="$REPO_ROOT/$staged_file"
        [[ -e "$full" || -L "$full" ]] || continue
        if ! check_single_file_safety "$full" "$staged_file" false false; then
            ((++issues))
        fi
    done < <(git -C "$REPO_ROOT" diff --cached --name-only -z --diff-filter=ACMR)
    ((issues == 0))
}

unstage_all_safely() {
    git -C "$REPO_ROOT" reset -q HEAD >/dev/null 2>&1 || \
        git -C "$REPO_ROOT" rm -r --cached -q -- . >/dev/null 2>&1 || true
}

stage_repo_changes() {
    local dotfiles_only=${1:-false}
    if [[ "$dotfiles_only" == true ]]; then
        local -a managed_paths=()
        local d candidate
        if [[ -e "$STATE_DIR" ]] || git -C "$REPO_ROOT" ls-files --error-unmatch -- ".dotfiles" >/dev/null 2>&1; then
            managed_paths+=(".dotfiles")
        fi
        while IFS= read -r d; do
            [[ -n "$d" ]] || continue
            candidate="$REPO_ROOT/$d"
            if [[ -e "$candidate" ]] || git -C "$REPO_ROOT" ls-files --error-unmatch -- "$d" >/dev/null 2>&1; then
                managed_paths+=("$d")
            fi
        done < <(list_existing_distros)
        ((${#managed_paths[@]})) || { warn "No hay archivos del gestor para preparar."; return 1; }
        git -C "$REPO_ROOT" add -A -- "${managed_paths[@]}"
    else
        git -C "$REPO_ROOT" add -A -- "$REPO_ROOT"
    fi
}

generate_random_commit_message() {
    local -a adj=(alpha amber atlas aurora cobalt crimson delta ember falcon glacier harbor indigo kinetic lunar nexus nova onyx orbit pulse quartz solar titan vector zenith)
    local -a noun=(backup config dotfiles environment mirror snapshot state sync system vault)
    local w1="${adj[$((RANDOM % ${#adj[@]}))]}"
    local w2="${noun[$((RANDOM % ${#noun[@]}))]}"
    local num=$(( (RANDOM % 9000) + 1000 ))
    printf 'auto: %s-%s-%s [%s]\n' "$w1" "$w2" "$num" "$(date '+%Y-%m-%d %H:%M:%S')"
}

resolve_https_push_url() {
    local url=$1
    if [[ "$url" =~ ^git@([^:]+):(.+)$ ]]; then
        printf 'https://%s/%s\n' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"
    elif [[ "$url" =~ ^ssh://git@([^/]+)/(.+)$ ]]; then
        printf 'https://%s/%s\n' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"
    elif [[ "$url" =~ ^https?://[^/@]+@(.+)$ ]]; then
        printf 'https://%s\n' "${BASH_REMATCH[1]}"
    else
        printf '%s\n' "$url"
    fi
}

git_push_with_ephemeral_credentials() {
    local remote=${1:-} branch=${2:-}
    if [[ -z "$remote" ]]; then
        if git -C "$REPO_ROOT" remote get-url origin >/dev/null 2>&1; then
            remote="origin"
        else
            remote="$(git -C "$REPO_ROOT" remote | head -n1 || true)"
        fi
    fi
    [[ -n "$remote" ]] || {
        printf '%sError:%s No hay remoto configurado. Agregalo con: git -C "%s" remote add origin URL\n' \
            "$C_ERR" "$C_OFF" "$REPO_ROOT" >&2
        return 1
    }

    [[ -n "$branch" ]] || branch="$(git -C "$REPO_ROOT" symbolic-ref --short HEAD 2>/dev/null || true)"
    [[ -n "$branch" ]] || {
        printf '%sError:%s Estás en HEAD desacoplado; no se puede determinar la rama.\n' "$C_ERR" "$C_OFF" >&2
        return 1
    }

    local remote_url
    remote_url="$(git -C "$REPO_ROOT" remote get-url "$remote" 2>/dev/null || true)"
    [[ -t 0 ]] || {
        printf '%sError:%s Se requiere terminal interactiva para pedir usuario y Token/contraseña.\n' "$C_ERR" "$C_OFF" >&2
        return 1
    }

    local push_url
    push_url="$(resolve_https_push_url "$remote_url")"
    if [[ "$push_url" != https://* && "$push_url" != http://* ]]; then
        printf '%sError:%s El remoto "%s" (%s) no usa HTTP/HTTPS ni SSH convertible.\n' \
            "$C_ERR" "$C_OFF" "$remote" "$remote_url" >&2
        return 1
    fi
    if [[ "$remote_url" != "$push_url" ]]; then
        info "URL temporal sólo para este push (sin modificar .git/config): $push_url"
    fi

    warn "Las credenciales se usarán sólo en memoria para este paso y NO se guardarán en ningún archivo."
    local gh_user="" gh_pass=""
    read -r -p "Usuario de GitHub: " gh_user
    [[ -n "$gh_user" ]] || { warn "Usuario vacío. Push cancelado."; return 1; }
    read -r -s -p "Token (PAT) / Contraseña de GitHub (oculto): " gh_pass
    printf '\n'
    [[ -n "$gh_pass" ]] || { unset gh_user; warn "Contraseña/Token vacío. Push cancelado."; return 1; }

    local askpass old_umask
    old_umask="$(umask)"
    umask 077
    askpass="$(make_temp_file "$RUNTIME_DIR/dfm-askpass")"
    cat <<'EOF' > "$askpass"
#!/usr/bin/env bash
case "${1:-}" in
    *[Uu]ser*|*[Uu]suario*) printf '%s\n' "${_DFM_GH_USER:-}" ;;
    *[Pp]ass*|*[Tt]oken*|*[Cc]ontra*) printf '%s\n' "${_DFM_GH_PASS:-}" ;;
    *) exit 1 ;;
esac
EOF
    chmod 700 -- "$askpass"
    umask "$old_umask"

    local rc=0
    info "Enviando rama '$branch' hacia '$push_url'..."
    GIT_TERMINAL_PROMPT=0 \
    GIT_ASKPASS="$askpass" \
    SSH_ASKPASS_REQUIRE=never \
    _DFM_GH_USER="$gh_user" \
    _DFM_GH_PASS="$gh_pass" \
    git -c credential.helper= -C "$REPO_ROOT" push "$push_url" "HEAD:refs/heads/$branch" || rc=$?

    unset gh_user gh_pass _DFM_GH_USER _DFM_GH_PASS
    rm -f -- "$askpass"

    if ((rc == 0)); then
        ok "Push completado correctamente (credenciales descartadas de memoria)."
        return 0
    else
        printf '%sError:%s Falló git push (código %s). Verificá usuario, Token PAT (con permiso repo) o conexión.\n' \
            "$C_ERR" "$C_OFF" "$rc" >&2
        return 1
    fi
}

cmd_git_status() {
    info 'Estado de Git en el repositorio:'
    git -C "$REPO_ROOT" status --short --branch
    printf '%sTamaño de .git/:%s %s\n' "$C_DIM" "$C_OFF" "$(git_repo_size)"
}

cmd_commit() {
    local dotfiles_only=false allow_sensitive=false msg=""
    while (($#)); do
        case "$1" in
            --dotfiles-only) dotfiles_only=true ;;
            --allow-sensitive) allow_sensitive=true ;;
            -m)
                shift; (($#)) || die "Falta el mensaje tras -m."
                msg="$1" ;;
            -*) die "Opción desconocida para commit: $1" ;;
            *)
                [[ -z "$msg" ]] || die 'Uso: commit [--dotfiles-only] [--allow-sensitive] "mensaje"'
                msg="$1" ;;
        esac
        shift
    done

    [[ -n "$msg" ]] || die 'Uso: commit "mensaje"'
    with_lock exclusive

    stage_repo_changes "$dotfiles_only" || return 1
    if git -C "$REPO_ROOT" diff --cached --quiet; then
        warn "No hay cambios preparados para commitear."
        return 0
    fi

    if [[ "$allow_sensitive" != true ]]; then
        if ! scan_staged_files_for_secrets; then
            unstage_all_safely
            printf '%sError:%s Commit cancelado por alerta(s) de seguridad. Usá --allow-sensitive si corresponde.\n' \
                "$C_ERR" "$C_OFF" >&2
            return 1
        fi
    fi

    git -C "$REPO_ROOT" commit -m "$msg"
    record_git_size_log
    ok "Commit realizado. Tamaño actual de .git/: $(git_repo_size)"
}

cmd_push() {
    local branch upstream
    branch="$(git -C "$REPO_ROOT" symbolic-ref --short HEAD 2>/dev/null || true)"
    [[ -n "$branch" ]] || {
        printf '%sError:%s Estás en HEAD desacoplado; no se puede hacer push.\n' "$C_ERR" "$C_OFF" >&2
        return 1
    }
    upstream="$(git -C "$REPO_ROOT" rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null || true)"
    if [[ -z "$upstream" ]]; then
        info "La rama '$branch' no tiene upstream; ejecutando 'git push -u origin $branch'..."
        git -C "$REPO_ROOT" push -u origin "$branch"
    else
        git -C "$REPO_ROOT" push
    fi
    record_git_size_log
    ok "Push completado. Tamaño de .git/: $(git_repo_size)"
}

cmd_git_manual() {
    local allow_sensitive=false dotfiles_only=false msg=""
    while (($#)); do
        case "$1" in
            --dotfiles-only) dotfiles_only=true ;;
            --allow-sensitive) allow_sensitive=true ;;
            -m) shift; (($#)) || die "Falta mensaje tras -m."; msg="$1" ;;
            -*) die "Opción desconocida para git-manual: $1" ;;
            *) msg="$1" ;;
        esac
        shift
    done

    with_lock exclusive
    info "=== Git Manual (add → commit con fecha/hora → push con credenciales efímeras) ==="
    git -C "$REPO_ROOT" status --short --branch
    printf '\n'

    stage_repo_changes "$dotfiles_only" || return 1

    if git -C "$REPO_ROOT" diff --cached --quiet; then
        warn "No hay cambios nuevos para commitear."
    else
        if [[ "$allow_sensitive" != true ]]; then
            if ! scan_staged_files_for_secrets; then
                if ! confirm "Se detectaron posibles datos sensibles. ¿Deseás continuar con el commit igualmente?" false; then
                    unstage_all_safely
                    warn "Operación cancelada por seguridad."
                    return 1
                fi
            fi
        fi

        if [[ -z "$msg" ]]; then
            [[ -t 0 ]] || die "Indicá un mensaje para el commit."
            read -r -p "Nombre/mensaje del commit (vacío para cancelar): " msg
            [[ -n "$msg" ]] || { unstage_all_safely; warn "Commit cancelado."; return 0; }
        fi

        local full_msg
        full_msg="$(printf '%s [%s]' "$msg" "$(date '+%Y-%m-%d %H:%M:%S')")"
        git -C "$REPO_ROOT" commit -m "$full_msg"
        ok "Commit creado: $full_msg"
    fi

    local ahead=0 upstream
    upstream="$(git -C "$REPO_ROOT" rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null || true)"
    if [[ -n "$upstream" ]]; then
        ahead="$(git -C "$REPO_ROOT" rev-list --count "${upstream}..HEAD" 2>/dev/null || printf '0')"
        info "Commits locales pendientes de push hacia '$upstream': $ahead"
        if [[ "$ahead" == "0" ]]; then
            ok "Tu rama ya está al día con $upstream. No hace falta ejecutar git push."
            record_git_size_log
            return 0
        fi
    else
        info "Rama actual sin upstream configurado (se enviará HEAD hacia el remoto)."
    fi

    git_push_with_ephemeral_credentials "" || return 1
    record_git_size_log
    printf '%sTamaño actual de .git/:%s %s\n' "$C_DIM" "$C_OFF" "$(git_repo_size)"
}

cmd_git_auto() {
    local allow_sensitive=false dotfiles_only=false
    while (($#)); do
        case "$1" in
            --dotfiles-only) dotfiles_only=true ;;
            --allow-sensitive) allow_sensitive=true ;;
            -*) die "Opción desconocida para git-auto: $1" ;;
            *) die "git-auto no recibe argumentos posicionales: $1" ;;
        esac
        shift
    done

    with_lock exclusive
    info "=== Git Automático (add → commit aleatorio + fecha/hora → push automático) ==="

    stage_repo_changes "$dotfiles_only" || return 1
    if git -C "$REPO_ROOT" diff --cached --quiet; then
        warn "No hay cambios nuevos para commitear."
    else
        if [[ "$allow_sensitive" != true ]]; then
            if ! scan_staged_files_for_secrets; then
                unstage_all_safely
                printf '%sError:%s Git automático abortado por alerta(s) de seguridad.\n' "$C_ERR" "$C_OFF" >&2
                return 1
            fi
        fi

        local auto_msg
        auto_msg="$(generate_random_commit_message)"
        git -C "$REPO_ROOT" commit -m "$auto_msg"
        ok "Commit automático creado: $auto_msg"
    fi

    cmd_push
}

# --- Diagnóstico completo: DOCTOR -------------------------------------------

cmd_doctor() {
    local critical=0 warns=0
    info "=== Diagnóstico de entorno y requisitos ==="
    printf 'Bash:            %s\n' "${BASH_VERSION:-?}"
    printf 'Repositorio:     %s\n' "$REPO_ROOT"
    printf 'Script:          %s\n' "${SCRIPT_PATH#"$REPO_ROOT"/}"
    printf 'HOME lógico:     %s\n' "$HOME_LOGICAL"
    printf 'HOME real:       %s\n' "$HOME_REAL"
    printf 'Distro sistema:  %s\n' "$(get_system_distro || printf 'desconocida')"
    printf 'Distro activa:   %s (%s)\n' "$(effective_active_distro)" "$(active_distro_source_label)"
    printf 'Gestor pqts:     %s\n' "$(detect_pkg_manager)"
    printf 'Exclusiones:     %s\n' "${EXCLUDES_FILE#"$REPO_ROOT"/}"
    printf 'Snapshots:       %s\n' "$BACKUP_ROOT"
    printf 'Bashrc seguro:   %s\n' "$SAFE_BASHRC_DEST"

    local tool ver
    for tool in bash git rsync flock readlink awk grep diff cmp sort find; do
        if command -v "$tool" >/dev/null 2>&1; then
            ver="$("$tool" --version 2>/dev/null | head -n1 || true)"
            ok "  [OK] $tool ${ver:+($ver)}"
        else
            warn "  [FALTA] $tool  →  $(install_hint_for_tool "$tool")"
            ((++critical))
        fi
    done

    if [[ "$HOME_LOGICAL" != "$HOME_REAL" ]]; then
        warn "\$HOME atraviesa un enlace simbólico ($HOME_LOGICAL -> $HOME_REAL). Contemplado automáticamente."
        ((++warns))
    fi

    [[ -f "$EXCLUDES_FILE" ]] && ok "Archivo .dotfiles/excludes presente." || {
        warn "Aún no existe .dotfiles/excludes (se creará en el primer add o con 'excludes init')."
        ((++warns))
    }

    info "=== Integridad de distribuciones y copias ==="
    local -a distros=()
    local d
    while IFS= read -r d; do
        [[ -n "$d" ]] && distros+=("$d")
    done < <(list_existing_distros)

    if ((${#distros[@]} == 0)); then
        warn "Aún no hay registros; es normal antes del primer 'add'."
        printf 'Tamaño de .git/: %s\n' "$(git_repo_size)"
        return 0
    fi

    local kind rel dest src active_d
    active_d="$(effective_active_distro)"
    for d in "${distros[@]}"; do
        if [[ "$d" == "$active_d" ]]; then
            printf 'Distribución [%s] (ACTIVA):\n' "$d"
        else
            printf 'Distribución [%s]:\n' "$d"
        fi
        local -a seen_rels=()
        while IFS=$'\t' read -r kind rel; do
            dest="$(destination_for_distro "$d" "$kind" "$rel")"
            src="$(source_for_rel "$rel")"

            if [[ ! -e "$dest" && ! -L "$dest" ]]; then
                warn "  [CRÍTICO] Falta copia en repo: ${dest#"$REPO_ROOT"/}"
                ((++critical))
            elif [[ "$kind" == "directory" && ! -d "$dest" ]]; then
                warn "  [CRÍTICO] El respaldo debería ser directorio: ${dest#"$REPO_ROOT"/}"
                ((++critical))
            fi

            if [[ "$d" == "$active_d" || "$d" == "common" ]]; then
                if [[ ! -e "$src" && ! -L "$src" ]]; then
                    warn "  [AUSENTE] No existe en \$HOME: $rel"
                    ((++warns))
                elif [[ -L "$src" && ! -e "$src" ]]; then
                    warn "  [ROTO] Enlace simbólico roto en \$HOME: $rel"
                    ((++warns))
                fi
            fi

            local prev
            for prev in "${seen_rels[@]:-}"; do
                if [[ "$prev" == "$rel" ]] || is_within "$rel" "$prev" || is_within "$prev" "$rel"; then
                    warn "  [SOLAPADO] '$rel' se solapa con '$prev' en '$d'"
                    ((++critical))
                fi
            done
            seen_rels+=("$rel")

            if [[ "$kind" == "directory" && -d "$dest" ]]; then
                if find "$dest" -name '.git' -print -quit | grep -q .; then
                    warn "  [GIT ANIDADO] Existe un '.git' dentro de ${dest#"$REPO_ROOT"/}"
                    ((++warns))
                fi
            fi
        done < <(read_distro_entries "$d")
    done

    local -a backup_roots=()
    local total_size="0"
    for d in "${distros[@]}"; do
        [[ -e "$REPO_ROOT/$d" ]] && backup_roots+=("$REPO_ROOT/$d")
    done
    if ((${#backup_roots[@]})); then
        total_size="$(du -shc -- "${backup_roots[@]}" 2>/dev/null | awk 'END {print $1}')" || total_size="?"
    fi
    printf 'Tamaño respaldado en repo: %s | Tamaño de .git/: %s\n' "${total_size:-0}" "$(git_repo_size)"

    if ((critical > 0)); then
        printf '%sError:%s Doctor detectó %d error(es) crítico(s) y %d aviso(s).\n' \
            "$C_ERR" "$C_OFF" "$critical" "$warns" >&2
        return 1
    elif ((warns > 0)); then
        warn "Doctor finalizó con $warns aviso(s) y 0 errores críticos."
    else
        ok "Doctor finalizó sin problemas."
    fi
}
