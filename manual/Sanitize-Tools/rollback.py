#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""rollback.py — безопасный откат переименований из журнала sanitize.py."""
import argparse
import base64
import json
import os
import sys

VERSION = "1.7"

def path_from_log(value):
    if value.startswith("utf8:"):
        return value[5:].encode("utf-8")
    if value.startswith("b64:"):
        return base64.b64decode(value[4:], validate=True)
    return value.encode("utf-8")

def read_log(log_path, allow_legacy):
    latest = {}
    legacy_entries = []
    meta = {}
    has_legacy = False
    with open(log_path, "r", encoding="utf-8") as handle:
        for line_number, line in enumerate(handle, 1):
            if not line.strip():
                continue
            try:
                entry = json.loads(line)
            except json.JSONDecodeError as exc:
                raise ValueError(f"строка {line_number}: некорректный JSON: {exc}")
            if entry.get("op") == "meta":
                meta = entry
            elif entry.get("op") == "rename":
                if "status" not in entry:
                    has_legacy = True
                    legacy_entries.append((line_number, entry))
                elif "id" in entry:
                    latest[entry["id"]] = entry
                else:
                    raise ValueError(f"строка {line_number}: у записи rename отсутствует id")
    if has_legacy and not allow_legacy:
        raise ValueError("старый журнал не содержит статусов операций; для осознанного отката добавьте --allow-legacy")
    selected = list(latest.values()) + [entry for _, entry in legacy_entries]
    selected.sort(key=lambda item: item.get("id", 0))
    return selected, meta, has_legacy

def is_inside(path, root):
    try:
        return os.path.commonpath((os.path.abspath(path), os.path.abspath(root))) == os.path.abspath(root)
    except ValueError:
        return False

def main():
    parser = argparse.ArgumentParser(description="Откат переименований по журналу sanitize.py")
    parser.add_argument("log", help="JSONL-журнал sanitize.py")
    parser.add_argument("--apply", action="store_true", help="Выполнить откат (по умолчанию DRY-RUN)")
    parser.add_argument("--allow-legacy", action="store_true", help="Разрешить старый журнал без статусов операций")
    parser.add_argument("--recover-planned", action="store_true",
                        help="Проверить незавершённые planned-записи после аварийного прерывания")
    args = parser.parse_args()

    if not os.path.isfile(args.log):
        print(f"Ошибка: файл журнала '{args.log}' не найден", file=sys.stderr)
        return 2
    try:
        entries, meta, legacy = read_log(args.log, args.allow_legacy)
    except (OSError, ValueError, base64.binascii.Error) as exc:
        print(f"Ошибка чтения журнала: {exc}", file=sys.stderr)
        return 2

    if args.recover_planned and meta.get("mode") != "apply":
        print("Ошибка: --recover-planned разрешён только для журнала режима apply.", file=sys.stderr)
        return 2
    root = path_from_log(meta["target"]) if meta.get("target") else None
    if legacy:
        print("ВНИМАНИЕ: старый журнал. Перед применением внимательно проверьте каждый путь.")
    eligible = []
    for entry in entries:
        status = entry.get("status")
        if status == "applied" or (status == "planned" and args.recover_planned) or ("status" not in entry and args.allow_legacy):
            eligible.append(entry)

    print(f"=== Rollback {VERSION} ===")
    print(f"Журнал: {args.log}")
    print(f"Записей для проверки: {len(eligible)}")
    print(f"Режим: {'ОТКАТ' if args.apply else 'DRY-RUN'}")
    print("==========================\n")
    restored = skipped = errors = 0

    for entry in reversed(eligible):
        try:
            current_path = path_from_log(entry["new"])
            original_path = path_from_log(entry["old"])
        except (KeyError, ValueError, base64.binascii.Error) as exc:
            print(f"[ОШИБКА] Некорректная запись журнала: {exc}", file=sys.stderr)
            errors += 1
            continue
        if root is not None and (not is_inside(current_path, root) or not is_inside(original_path, root)):
            print("[ОШИБКА] Путь выходит за пределы исходного каталога; операция заблокирована.", file=sys.stderr)
            errors += 1
            continue

        print("[ROLLBACK]" if args.apply else "[WOULD ROLLBACK]")
        print(f"  Текущее:   {entry.get('new_display', entry['new'])}")
        print(f"  Вернуть в: {entry.get('old_display', entry['old'])}")
        if not os.path.lexists(current_path):
            print("  ПРОПУСК: текущее имя не существует")
            skipped += 1
            print()
            continue
        if os.path.lexists(original_path):
            print("  ПРОПУСК: исходное имя уже существует; перезапись запрещена")
            skipped += 1
            print()
            continue
        if args.apply:
            try:
                os.rename(current_path, original_path)
                restored += 1
            except OSError as exc:
                print(f"  ОШИБКА: {exc}", file=sys.stderr)
                errors += 1
        else:
            restored += 1
        print()

    print("==========================")
    print(f"{'Откатано' if args.apply else 'Будет откачено'}: {restored}")
    print(f"Пропущено: {skipped}")
    print(f"Ошибок: {errors}")
    if not args.apply and restored:
        command = f'"{sys.argv[0]}" "{args.log}" --apply'
        if legacy:
            command += " --allow-legacy"
        if args.recover_planned:
            command += " --recover-planned"
        print("\nЭто был DRY-RUN. Для выполнения отката:")
        print("  " + command)
    return 1 if errors else 0

if __name__ == "__main__":
    sys.exit(main())
