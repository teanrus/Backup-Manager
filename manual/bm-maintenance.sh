
#!/usr/bin/env bash
#
# Backup Manager 3.3.0 — обслуживание рабочих станций
#
# Режимы:
#   check   — только диагностика
#   report  — диагностика + сохранение отчёта
#   repair  — безопасное восстановление остановленных служб
#
# Примеры:
#   sudo ./bm-maintenance.sh check
#   sudo ./bm-maintenance.sh report
#   sudo ./bm-maintenance.sh report --mount-point /mnt/backup
#   sudo ./bm-maintenance.sh repair
#
# Код завершения:
#   0 — критических проблем не обнаружено
#   1 — обнаружены проблемы или не все исправления выполнены
#   2 — ошибка использования скрипта

set -uo pipefail

VERSION="1.0.0"
MODE="${1:-}"

API_SERVICE="backup-manager-api.service"
NGINX_SERVICE="nginx.service"

MOUNT_POINT=""
REPORT_HOME="${HOME:-/root}"
REPORT_USER=""
if [[ "$EUID" -eq 0 && -n "${SUDO_USER:-}" ]]; then
    SUDO_HOME="$(getent passwd "$SUDO_USER" 2>/dev/null | cut -d: -f6)"
    if [[ -n "$SUDO_HOME" ]]; then
        REPORT_HOME="$SUDO_HOME"
        REPORT_USER="$SUDO_USER"
    fi
fi
OUTPUT_DIR="${REPORT_HOME%/}/bm-reports"

ERRORS=0
WARNINGS=0
FIXED=0
REPORT_FILE=""

# ------------------------------------------------------------
# Аргументы
# ------------------------------------------------------------

if [[ "$MODE" != "check" && "$MODE" != "report" && "$MODE" != "repair" ]]; then
    echo "Использование:"
    echo "  $0 {check|report|repair} [--mount-point PATH] [--output DIR]"
    exit 2
fi

shift

while [[ $# -gt 0 ]]; do
    case "$1" in
        --mount-point)
            [[ $# -ge 2 ]] || { echo "Не указан путь после --mount-point"; exit 2; }
            MOUNT_POINT="$2"
            shift 2
            ;;
        --output)
            [[ $# -ge 2 ]] || { echo "Не указан каталог после --output"; exit 2; }
            OUTPUT_DIR="$2"
            REPORT_USER=""
            shift 2
            ;;
        *)
            echo "Неизвестный параметр: $1"
            exit 2
            ;;
    esac
done

# ------------------------------------------------------------
# Вывод
# ------------------------------------------------------------

log() {
    local level="$1"
    shift
    printf '[%s] %s\n' "$level" "$*"
}

ok() {
    log "OK" "$*"
}

warn() {
    log "WARN" "$*"
    ((WARNINGS+=1))
}

fail() {
    log "ERROR" "$*"
    ((ERRORS+=1))
}

info() {
    log "INFO" "$*"
}

# ------------------------------------------------------------
# Информация о системе
# ------------------------------------------------------------

check_system() {
    echo
    echo "===== СИСТЕМА ====="

    info "Имя компьютера: $(hostname)"
    info "Дата: $(date '+%Y-%m-%d %H:%M:%S')"
    info "ОС: $(. /etc/os-release 2>/dev/null; echo "${PRETTY_NAME:-не определена}")"
    info "Ядро: $(uname -r)"
}

# ------------------------------------------------------------
# Проверка зависимостей
# ------------------------------------------------------------

check_dependencies() {
    echo
    echo "===== ЗАВИСИМОСТИ ====="

    local commands=(
        systemctl
        node
        nginx
        rsync
        tar
        smbclient
        mount.cifs
    )

    local cmd

    for cmd in "${commands[@]}"; do
        if command -v "$cmd" >/dev/null 2>&1; then
            ok "$cmd: $(command -v "$cmd")"
        else
            fail "Не найдена программа: $cmd"
        fi
    done

    if command -v node >/dev/null 2>&1; then
        info "Node.js: $(node --version 2>/dev/null)"
    fi

    if command -v rsync >/dev/null 2>&1; then
        info "rsync: $(rsync --version 2>/dev/null | head -n 1)"
    fi
}

# ------------------------------------------------------------
# Проверка systemd-служб
# ------------------------------------------------------------

service_state() {
    local service="$1"
    systemctl is-active "$service" 2>/dev/null || true
}

check_service() {
    local service="$1"
    local state

    state="$(service_state "$service")"

    if [[ "$state" == "active" ]]; then
        ok "$service работает"
    else
        fail "$service не работает (состояние: ${state:-неизвестно})"
    fi

    if systemctl is-enabled "$service" >/dev/null 2>&1; then
        ok "$service включена в автозапуск"
    else
        warn "$service не включена в автозапуск"
    fi
}

check_services() {
    echo
    echo "===== SYSTEMD ====="

    check_service "$API_SERVICE"
    check_service "$NGINX_SERVICE"
}

# ------------------------------------------------------------
# Проверка конфигурации Nginx
# ------------------------------------------------------------

check_nginx_config() {
    echo
    echo "===== NGINX ====="

    if ! command -v nginx >/dev/null 2>&1; then
        fail "Nginx отсутствует — проверка конфигурации невозможна"
        return
    fi

    if nginx -t 2>&1; then
        ok "Конфигурация Nginx корректна"
    else
        fail "Ошибка конфигурации Nginx"
    fi
}

# ------------------------------------------------------------
# Проверка SMB/CIFS
# ------------------------------------------------------------

check_smb() {
    echo
    echo "===== SMB / CIFS ====="

    if [[ -n "$MOUNT_POINT" ]]; then
        if ! mount_info="$(findmnt -rn -M "$MOUNT_POINT" -o FSTYPE,SOURCE 2>/dev/null)"; then
            fail "Точка $MOUNT_POINT не является отдельной точкой монтирования"
            return
        fi

        local fs_type source
        read -r fs_type source <<< "$mount_info"

        if [[ "$fs_type" == "cifs" ]]; then
            ok "CIFS подключён: $source -> $MOUNT_POINT"
            check_disk "$MOUNT_POINT"
        else
            fail "$MOUNT_POINT подключён, но тип ФС: $fs_type (ожидается cifs)"
        fi
    else
        local cifs_mounts
        cifs_mounts="$(findmnt -rn -t cifs -o TARGET,SOURCE 2>/dev/null || true)"

        if [[ -n "$cifs_mounts" ]]; then
            ok "Обнаружены CIFS-подключения:"
            printf '%s\n' "$cifs_mounts"
        else
            warn "Подключённые CIFS-ресурсы не обнаружены"
        fi
    fi
}

# ------------------------------------------------------------
# Проверка свободного места
# ------------------------------------------------------------

check_disk() {
    local path="$1"

    if [[ ! -e "$path" ]]; then
        warn "Путь не существует: $path"
        return
    fi

    df -hT "$path" 2>/dev/null || warn "Не удалось получить сведения о диске: $path"
}

check_disk_space() {
    echo
    echo "===== ДИСКОВОЕ ПРОСТРАНСТВО ====="

    check_disk "/"
    check_disk "/var"

    if [[ -n "$MOUNT_POINT" ]]; then
        check_disk "$MOUNT_POINT"
    fi
}

# ------------------------------------------------------------
# Безопасное восстановление служб
# ------------------------------------------------------------

repair_service() {
    local service="$1"
    local state

    state="$(service_state "$service")"

    if [[ "$state" == "active" ]]; then
        ok "$service уже работает — вмешательство не требуется"
        return
    fi

    warn "Попытка запуска остановленной службы: $service"

    if systemctl start "$service"; then
        sleep 2

        if [[ "$(service_state "$service")" == "active" ]]; then
            ok "$service успешно запущена"
            ((FIXED+=1))
        else
            fail "$service не перешла в состояние active"
        fi
    else
        fail "Не удалось запустить $service"
    fi
}

repair_services() {
    echo
    echo "===== ВОССТАНОВЛЕНИЕ СЛУЖБ ====="

    if [[ "$EUID" -ne 0 ]]; then
        fail "Для режима repair необходимы права root"
        return
    fi

    # Сначала Backend, затем Nginx.
    repair_service "$API_SERVICE"

    # Nginx запускается только при корректной конфигурации.
    if command -v nginx >/dev/null 2>&1 && nginx -t >/dev/null 2>&1; then
        repair_service "$NGINX_SERVICE"
    else
        fail "Nginx не запускается: отсутствует или некорректна конфигурация"
    fi
}

# ------------------------------------------------------------
# Основная диагностика
# ------------------------------------------------------------

run_checks() {
    check_system
    check_dependencies
    check_services
    check_nginx_config
    check_smb
    check_disk_space
}

# ------------------------------------------------------------
# Выполнение
# ------------------------------------------------------------

echo "Backup Manager Maintenance v$VERSION"
echo "Режим: $MODE"

if [[ "$MODE" == "report" ]]; then
    if [[ -n "$REPORT_USER" ]]; then
        if ! command -v runuser >/dev/null 2>&1; then
            echo "Ошибка: для сохранения отчёта от имени $REPORT_USER необходима команда runuser."
            exit 1
        fi
        runuser -u "$REPORT_USER" -- mkdir -p "$OUTPUT_DIR" || exit 1
    else
        mkdir -p "$OUTPUT_DIR" || exit 1
    fi
    REPORT_FILE="$OUTPUT_DIR/$(hostname)-$(date '+%Y%m%d-%H%M%S').txt"

    # Отчёт сохраняется одновременно на экран и в файл.
    if [[ -n "$REPORT_USER" ]]; then
        exec > >(runuser -u "$REPORT_USER" -- tee "$REPORT_FILE") 2>&1
    else
        exec > >(tee "$REPORT_FILE") 2>&1
    fi
fi

if [[ "$MODE" == "repair" ]]; then
    if [[ "$EUID" -ne 0 ]]; then
        echo "Ошибка: для repair запустите скрипт через sudo."
        exit 1
    fi

    run_checks
    repair_services

    echo
    echo "===== ПОВТОРНАЯ ПРОВЕРКА ====="

    # Сброс счётчиков: итог определяется состоянием после исправлений.
    ERRORS=0
    WARNINGS=0
    run_checks
else
    run_checks
fi

# ------------------------------------------------------------
# Итог
# ------------------------------------------------------------

echo
echo "===== ИТОГ ====="
echo "Ошибок: $ERRORS"
echo "Предупреждений: $WARNINGS"

if [[ "$MODE" == "repair" ]]; then
    echo "Исправлено: $FIXED"
fi

if [[ -n "$REPORT_FILE" ]]; then
    echo "Отчёт: $REPORT_FILE"
fi

if [[ "$ERRORS" -gt 0 ]]; then
    echo "Результат: ОБНАРУЖЕНЫ ПРОБЛЕМЫ"
    exit 1
else
    echo "Результат: КРИТИЧЕСКИХ ОШИБОК НЕ ОБНАРУЖЕНО"
    exit 0
fi
