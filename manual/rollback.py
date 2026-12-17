#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
rollback.py — безопасный откат переименований, выполненных sanitize.py.

По умолчанию выполняется только DRY-RUN.
Для реального отката используйте --apply.

Новый журнал Sanitize Tools 1.1 содержит статусы операций.
Старые журналы без статусов требуют явного флага --allow-legacy.
"""

import argparse
import base64
import json
import os
import sys


def path_from_log(value):
    """Поддержка нового формата utf8:/b64: и старого формата журналов."""
    if value.startswith("utf8:"):
        return value[5:].encode("utf-8")
    if value.startswith("b64:"):
        return base64.b64decode(value[4:], validate=True)
    # Совместимость со старыми журналами: обычная строка означала UTF-8.
    return value.encode("utf-8")


def read_log(log_path, allow_legacy):
    """Прочитать журнал и вернуть последние статусы операций по id."""
    entries = []
    legacy = False

    with open(log_path, "r", encoding="utf-8") as handle:
        for line_number, line in enumerate(handle, 1):
            line = line.strip()
            if not line:
                continue
            try:
                entry = json.loads(line)
            except json.JSONDecodeError as exc:
                raise ValueError(f"строка {line_number}: некорректный JSON: {exc}")

            if entry.get("op") == "rename":
                if "status" not in entry:
                    legacy = True
                entries.append(entry)

    if legacy and not allow_legacy:
        raise ValueError(
            "это журнал старого формата: в нём нельзя отличить DRY-RUN "
            "от реально выполненных переименований. Для осознанного "
            "использования добавьте --allow-legacy"
        )

    # В новых журналах одна операция записывается дважды:
    # сначала planned, затем applied/failed. Берём последнюю запись по id.
    latest = {}
    legacy_entries = []
    for index, entry in enumerate(entries):
        if "id" not in entry:
            legacy_entries.append((index, entry))
        else:
            latest[entry["id"]] = entry

    selected = list(latest.values()) + [entry for _, entry in legacy_entries]
    selected.sort(key=lambda item: item.get("id", 0))
    return selected, legacy


def main():
    parser = argparse.ArgumentParser(description="Откат переименований по журналу sanitize.py")
    parser.add_argument("log", help="Путь к одному JSONL-журналу")
    parser.add_argument("--apply", action="store_true",
                        help="Выполнить откат (без флага — только DRY-RUN)")
    parser.add_argument("--allow-legacy", action="store_true",
                        help="Разрешить откат старого журнала без статусов операций")
    args = parser.parse_args()

    if not os.path.isfile(args.log):
        print(f"Ошибка: файл журнала '{args.log}' не найден", file=sys.stderr)
        return 2

    try:
        entries, legacy = read_log(args.log, args.allow_legacy)
    except (OSError, ValueError, base64.binascii.Error) as exc:
        print(f"Ошибка чтения журнала: {exc}", file=sys.stderr)
        return 2

    if legacy:
        print("ВНИМАНИЕ: используется старый журнал. Проверьте каждую операцию!")

    eligible = [
        item for item in entries
        if item.get("op") == "rename"
        and (item.get("status") == "applied"
             or ("status" not in item and args.allow_legacy))
    ]

    print("=== Rollback ===")
    print(f"Журнал: {args.log}")
    print(f"Операций в журнале: {len(entries)}")
    print(f"Кандидатов на откат: {len(eligible)}")
    print(f"Режим: {'ОТКАТ' if args.apply else 'DRY-RUN'}")
    print("================\n")

    restored = 0
    skipped = 0
    errors = 0

    for entry in reversed(eligible):
        try:
            current_path = path_from_log(entry["new"])
            original_path = path_from_log(entry["old"])
        except (KeyError, ValueError, base64.binascii.Error) as exc:
            print(f"[ОШИБКА] Некорректная запись журнала: {exc}", file=sys.stderr)
            errors += 1
            continue

        print("[ROLLBACK]" if args.apply else "[WOULD ROLLBACK]")
        print(f"  Текущее:   {entry.get('new_display', entry['new'])}")
        print(f"  Вернуть в: {entry.get('old_display', entry['old'])}")

        if not args.apply:
            restored += 1
            print()
            continue

        if not os.path.lexists(current_path):
            print("  ПРОПУСК: текущее имя не существует")
            skipped += 1
            print()
            continue

        # lexists учитывает и символические ссылки.
        if os.path.lexists(original_path):
            print("  ПРОПУСК: исходное имя уже существует; перезапись запрещена")
            skipped += 1
            print()
            continue

        try:
            os.rename(current_path, original_path)
            restored += 1
        except OSError as exc:
            print(f"  ОШИБКА: {exc}", file=sys.stderr)
            errors += 1
        print()

    print("================")
    print(f"{'Откатано' if args.apply else 'Будет откачено'}: {restored}")
    print(f"Пропущено: {skipped}")
    print(f"Ошибок: {errors}")

    if not args.apply and restored:
        print("\nЭто был DRY-RUN. Для выполнения отката:")
        command = f'"{sys.argv[0]}" "{args.log}" --apply'
        if legacy:
            command += " --allow-legacy"
        print(f"  {command}")

    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
