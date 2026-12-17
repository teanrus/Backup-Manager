#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
rollback.py — откат переименований по логу sanitize_for_windows.py.
Читает лог и переименовывает всё обратно (в обратном порядке).

Использование:
  ./rollback.py /tmp/sanitize-*.log          # dry-run
  ./rollback.py /tmp/sanitize-*.log --apply  # реально откатить
"""

import os
import sys
import json
import base64
import argparse


def path_from_log(s):
    """Восстанавливает путь из лога."""
    if s.startswith('b64:'):
        return base64.b64decode(s[4:])
    return s.encode('utf-8')


def main():
    parser = argparse.ArgumentParser(description='Откат переименований по логу')
    parser.add_argument('log', help='Путь к файлу лога')
    parser.add_argument('--apply', action='store_true', help='Реально откатывать (по умолчанию dry-run)')
    args = parser.parse_args()

    if not os.path.isfile(args.log):
        print(f"Ошибка: {args.log} не найден", file=sys.stderr)
        sys.exit(1)

    # Читаем все записи
    entries = []
    with open(args.log, 'r', encoding='utf-8') as f:
        for line in f:
            line = line.strip()
            if line:
                entries.append(json.loads(line))

    print(f"=== Rollback ===")
    print(f"Лог: {args.log}")
    print(f"Записей: {len(entries)}")
    print(f"Режим: {'ОТКАТ' if args.apply else 'DRY-RUN'}")
    print(f"============================\n")

    # Идём в обратном порядке (сначала переименованные последними)
    rolled_back = 0
    skipped = 0
    for entry in reversed(entries):
        if entry.get('op') != 'rename':
            continue
        current_path = path_from_log(entry['new'])
        original_path = path_from_log(entry['old'])

        action = 'ROLLBACK' if args.apply else 'WOULD ROLLBACK'
        print(f"[{action}]")
        print(f"  Текущее:   {entry['new_display']}")
        print(f"  Вернуть в: {entry['old_display']}")

        if args.apply:
            if not os.path.exists(current_path):
                print(f"  ПРОПУСК: текущее имя не существует")
                skipped += 1
                continue
            if os.path.exists(original_path):
                print(f"  ПРОПУСК: оригинальное имя уже существует")
                skipped += 1
                continue
            try:
                os.rename(current_path, original_path)
                rolled_back += 1
            except OSError as e:
                print(f"  ОШИБКА: {e}", file=sys.stderr)
        else:
            rolled_back += 1
        print()

    print(f"============================")
    print(f"Откатано: {rolled_back}")
    print(f"Пропущено: {skipped}")

    if not args.apply and rolled_back > 0:
        print(f"\n⚠ Это был DRY-RUN. Для отката:")
        print(f"  {sys.argv[0]} \"{args.log}\" --apply")


if __name__ == '__main__':
    main()