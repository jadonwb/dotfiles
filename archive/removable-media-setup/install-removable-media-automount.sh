#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
BACKUP_DIR="${SCRIPT_DIR}/backups-$(date +%Y%m%d-%H%M%S)"
USERNAME="jadon.brutcher"

require_root() {
    if [[ "${EUID}" -ne 0 ]]; then
        printf 'Run this installer with sudo.\n' >&2
        exit 1
    fi
}

backup_if_exists() {
    local path="$1"
    if [[ -e "$path" ]]; then
        mkdir -p "${BACKUP_DIR}$(dirname "$path")"
        cp -a "$path" "${BACKUP_DIR}${path}"
    fi
}

install_file() {
    local source="$1"
    local target="$2"
    local mode="$3"

    backup_if_exists "$target"
    install -D -m "$mode" "$source" "$target"
}

main() {
    require_root

    mkdir -p "$BACKUP_DIR"
    install_file "${SCRIPT_DIR}/removable-media-mount" "/usr/local/bin/removable-media-mount" 0755
    install_file "${SCRIPT_DIR}/removable-media-unmount" "/usr/local/bin/removable-media-unmount" 0755
    install_file "${SCRIPT_DIR}/removable-media@.service" "/etc/systemd/system/removable-media@.service" 0644
    install_file "${SCRIPT_DIR}/99-removable-media-partitions.rules" "/etc/udev/rules.d/99-removable-media-partitions.rules" 0644

    systemctl daemon-reload
    udevadm control --reload

    cat <<EOF
Installed custom removable-media automount files.
Backups saved under:
  ${BACKUP_DIR}

Next steps:
  1. Unplug and reinsert a partitioned removable device to test
  2. Check: systemctl status removable-media@<device>.service
  3. Check: findmnt /media/jadon.brutcher/<disk>/<label>
EOF
}

main "$@"
