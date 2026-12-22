# Removable Media Automount Customization

## Summary
Replaced Ubuntu's default label-based automount (`/media/$USER/<label>`) with a custom
udev/systemd automounter that groups partitions under their parent disk name:
`/media/jadon.brutcher/<disk>/<label>` (e.g., `/media/jadon.brutcher/sdb/rootfs_a`).

Whole-disk filesystems (USB sticks without partitions) continue to use the
default Ubuntu/udiskie behavior.

## Install date
2026-05-06 (original), updated 2026-06-19

---

## Installed system files (all require root/sudo)

| File | Purpose |
|------|---------|
| `/etc/udev/rules.d/99-removable-media-partitions.rules` | Tags removable partition add events for systemd |
| `/etc/systemd/system/removable-media@.service` | Template service that mounts/unmounts one partition |
| `/usr/local/bin/removable-media-mount` | Mount helper script |
| `/usr/local/bin/removable-media-unmount` | Unmount + cleanup helper script |

## Modified user config files

| File | Change |
|------|--------|
| `~/.config/udiskie/config.yml` | Added `device_config` rule: ignore external partition filesystems (so udiskie doesn't double-mount) |
| `~/.config/udiskie/config.yml` | Left `automount: true` so whole-disk external filesystems still work |
| `gsettings org.gnome.desktop.media-handling automount` | Set to `false` (GVFS won't automount) |
| `gsettings org.gnome.desktop.media-handling automount-open` | Set to `false` (GVFS won't open automounts) |

## What was disabled from stock Ubuntu

- **udiskie automount for partitioned removable media**: udiskie still runs and handles whole-disk filesystems, but external partitions are ignored via its `device_config` rule
- **GNOME/GVFS automount**: disabled entirely via gsettings
- **`/media/$USER/<label>` mounts for partitioned media**: replaced by `/media/$USER/<disk>/<label>` via custom automounter

## What still works as stock

- Whole-disk external filesystems (plain USB sticks, etc.) — mounted by udiskie at `/media/$USER/<label>`
- Internal drives — untouched
- `udisks2` daemon — still running for desktop disk utilities
- `udisksctl` — still works for manual mount/unmount

## Backups

| Backup | Location |
|--------|----------|
| Original udiskie config | `~/.config/udiskie/config.yml.bak.20260619-101829` |
| Original GNOME media-handling dconf | `~/.config/gnome-media-handling-dconf-backup.20260619-101829.txt` |
| Older udiskie config | `~/.config/udiskie/config.yml.bak.20260506-140129` |
| Older udiskie service | `~/.config/systemd/user/udiskie.service.bak.20260506-140129` |
| Installer backups (system files) | `~/.c/removable-media-setup/backups-20260506-141208/` |
| Pre-device-name scripts | `~/.c/removable-media-setup/removable-media-mount.pre-device-name-20260506-1416` |
| Pre-label-name scripts | `~/.c/removable-media-setup/removable-media-mount.pre-label-name-20260506-1422` |

## Source directory (staging + docs)

`/home/jadon.brutcher/c/removable-media-setup/`
- Contains the canonical copies of the udev rule, systemd unit, and helper scripts
- `install-removable-media-automount.sh` — run with sudo to install/update system files
- `CHANGES.md` — this file

## Restoring stock behavior

```bash
# Remove custom system files
sudo rm /etc/udev/rules.d/99-removable-media-partitions.rules
sudo rm /etc/systemd/system/removable-media@.service
sudo rm /usr/local/bin/removable-media-mount
sudo rm /usr/local/bin/removable-media-unmount
sudo systemctl daemon-reload
sudo udevadm control --reload-rules

# Restore udiskie config
cp ~/.config/udiskie/config.yml.bak.20260619-101829 ~/.config/udiskie/config.yml
systemctl --user daemon-reload
systemctl --user restart udiskie.service

# Re-enable GNOME automount
gsettings set org.gnome.desktop.media-handling automount true
gsettings set org.gnome.desktop.media-handling automount-open true
```
