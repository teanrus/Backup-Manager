# Backup Manager

Local web application for scheduled directory backups on Linux to SMB/CIFS shares, remote SSH hosts, and USB drives.

[![License](https://img.shields.io/badge/License-MIT-blue?style=for-the-badge)](LICENSE)
[![Version](https://img.shields.io/badge/version-3.4.2-FF6600?style=for-the-badge)](package.json)
[![Download DEB / RPM](https://img.shields.io/badge/Download-DEB%20%2F%20RPM-2ea44f?style=for-the-badge&logo=github&logoColor=white)](https://github.com/teanrus/Backup-Manager/releases/tag/dist)
[![Documentation](https://img.shields.io/badge/Documentation-Russian-8A2BE2?style=for-the-badge)](manual/README.md)

**Languages:** [Русский](README.md) · English

![Backup Manager dashboard](assets/screenshots/001.png)

## Overview

Backup Manager is a self-contained backup tool for a single Linux workstation. It provides a web interface, a local API, a scheduler, job queue, diagnostics, and notifications in one DEB or RPM package. No external management server, database, or cloud service is required.

It is designed for selective directory and user-data backups, not for full disk images, virtual machines, or hypervisor-level backups.

## Key features

- **Backup modes:** directory synchronization, synchronization with versioned history snapshots, and standalone `.tar.gz` archives.
- **Destinations:** SMB/CIFS shares, remote Linux hosts over SSH, and USB drives (NTFS, ext4, exFAT).
- **Integrity checks:** post-copy verification with rsync checksums; archives are checked with `tar -tzf` and `tar --compare` before a new version is published.
- **Safety controls:** dry-run preview, confirmation for mass deletion above a 20% threshold, delayed deletion, automatic cancellation of scheduled runs with unsafe deletion plans, and explicit destruction confirmation before USB formatting.
- **Default exclusions:** hidden files and directories (`.config`, `.ssh`, `.local`) are skipped by the default `.*` mask; a “Home directory with dotfiles” preset in Settings removes that mask while keeping the other exclusions.
- **Recovery:** browse backup storage, download individual files, restore into an empty directory, and test-restore a selected backup.
- **Scheduling and monitoring:** manual, hourly, daily, and weekly schedules; progress reporting; stop; logs; environment diagnostics; settings export/import.
- **Notifications:** SMTP email, HTTP(S) webhooks, and a local hook script.
- **Standard formats:** synchronized files are plain files on the share; archives are standard `.tar.gz` files readable with `tar`.
- **Russian OS support:** tested on Astra Linux SE 1.8 and RED OS 7.3 / 8+; DEB and RPM packages are provided.

## Download and quick start

Ready-to-install packages are published in the [dist release](https://github.com/teanrus/Backup-Manager/releases/tag/dist), together with checksums and the signature for `SHA256SUMS`.

**Debian / Ubuntu / Astra Linux:**

```bash
sudo apt install ./backup-manager_<version>_all.deb
sudo /usr/share/backup-manager/scripts/setup.sh
```

**RED OS / RHEL / CentOS:**

```bash
sudo dnf install ./backup-manager-<version>.noarch.rpm
sudo /usr/share/backup-manager/scripts/setup.sh
```

`setup.sh` prints the web interface username and password. Then open `http://localhost:8080`.

Building from source:

```bash
bash ./deb-build/build-deb.sh   # DEB
bash ./rpm-build/build-rpm.sh   # RPM
```

## Supported platforms

- **Tested:** Astra Linux SE 1.8 (1.8.4–1.8.7), RED OS 7.3 and 8+.
- **Additional compatibility:** Debian/Ubuntu (DEB); ALT, ROSA, CentOS, RHEL, and other RPM-based distributions (RPM). Additional platforms require their own testing.

## Security notes

- The backend API listens on loopback (`127.0.0.1`) and is accessed through local Nginx with Basic authentication. The API token grants administrative access to the service.
- The systemd service runs as `root` to perform CIFS mounts and other privileged operations.
- Local configuration storage is not encrypted at the application level; use OS-level protection.
- `--delete` is disabled by default and requires explicit confirmation.
- Do not use `/`, `/etc`, `/lib`, or `/var/lib/backup-manager` as backup sources unless really required: system paths may contain application secrets. The application adds built-in exclusions and warnings, but they are not a substitute for access control.
- Stop databases and active application profiles before backing them up to obtain a consistent snapshot. Nested mount points should be backed up by separate jobs.

## Documentation

The full documentation is currently available in Russian:

- [Documentation index](manual/README.md)
- [System Administrator's Guide](manual/System-Administrator’s-Guide.md) — installation, architecture, security, diagnostics.
- [User Manual](manual/User-Manual.md) — web interface walkthrough.
- [Maintenance script](manual/bm-maintenance.md) — workstation checks and service recovery.
- [Notification examples](manual/telegram-notify.md) — Telegram, VK Messenger, and local hooks.

## Technology stack

- **Frontend:** React, TypeScript, Vite
- **Backend:** Node.js (local API, state storage, scheduler, job queue)
- **System utilities:** `rsync`, `tar`, `smbclient`, `mount.cifs`, `systemd`, `nginx`

## License

MIT — see [LICENSE](LICENSE).
