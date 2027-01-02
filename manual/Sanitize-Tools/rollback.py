#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""rollback.py — безопасный откат переименований из журнала sanitize.py."""
import argparse
import base64
import json
import os
import shlex
import stat
import sys

VERSION = "1.8"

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
            if not isinstance(entry, dict):
                raise ValueError(f"строка {line_number}: запись журнала должна быть JSON-объектом")
            operation = entry.get("op")
            if operation == "meta":
                target = entry.get("target")
                if target is not None and not isinstance(target, str):
                    raise ValueError(f"строка {line_number}: target должен быть строкой")
                if target is not None:
                    try:
                        target_path = path_from_log(target)
                    except (ValueError, base64.binascii.Error) as exc:
                        raise ValueError(f"строка {line_number}: некорректный target: {exc}") from exc
                    if not os.path.isabs(target_path):
                        raise ValueError(f"строка {line_number}: target должен быть абсолютным путём")
                meta = entry
            elif operation == "rename":
                for field in ("old", "new"):
                    if not isinstance(entry.get(field), str):
                        raise ValueError(f"строка {line_number}: поле {field} должно быть строкой")
                    try:
                        path_from_log(entry[field])
                    except (ValueError, base64.binascii.Error) as exc:
                        raise ValueError(f"строка {line_number}: некорректный путь {field}: {exc}") from exc
                if "status" not in entry:
                    has_legacy = True
                    legacy_entries.append((line_number, entry))
                elif entry.get("status") in ("planned", "applied", "failed"):
                    if type(entry.get("id")) is not int or entry["id"] < 1:
                        raise ValueError(f"строка {line_number}: у записи rename отсутствует корректный id")
                    has_source_dev = "source_dev" in entry
                    has_source_ino = "source_ino" in entry
                    if has_source_dev != has_source_ino:
                        raise ValueError(f"строка {line_number}: неполная информация об исходном объекте")
                    if has_source_dev and (
                        type(entry["source_dev"]) is not int or
                        type(entry["source_ino"]) is not int or
                        entry["source_dev"] < 0 or entry["source_ino"] < 0
                    ):
                        raise ValueError(f"строка {line_number}: некорректная информация об исходном объекте")
                    latest[entry["id"]] = entry
                else:
                    raise ValueError(f"строка {line_number}: неизвестный статус rename")
            else:
                raise ValueError(f"строка {line_number}: неизвестная операция журнала")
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

def has_real_parent_chain(path, root):
    root = os.path.abspath(root)
    path = os.path.abspath(path)
    try:
        relative = os.path.relpath(path, root)
        root_info = os.lstat(root)
    except (OSError, ValueError):
        return False
    separator = b"/" if isinstance(path, bytes) else os.sep
    parent_prefix = b".." + separator if isinstance(path, bytes) else ".." + separator
    if relative in (b".", ".") or relative == (b".." if isinstance(path, bytes) else "..") or relative.startswith(parent_prefix):
        return False
    if not stat.S_ISDIR(root_info.st_mode):
        return False
    components = relative.split(separator)
    parent = root
    try:
        for component in components[:-1]:
            parent = os.path.join(parent, component)
            parent_info = os.lstat(parent)
            if not stat.S_ISDIR(parent_info.st_mode):
                return False
    except OSError:
        return False
    return True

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
        status = entry.get("status")
        try:
            current_path = path_from_log(entry["new"])
            original_path = path_from_log(entry["old"])
        except (KeyError, ValueError, base64.binascii.Error) as exc:
            print(f"[ОШИБКА] Некорректная запись журнала: {exc}", file=sys.stderr)
            errors += 1
            continue
        if root is not None and (
            not is_inside(current_path, root) or
            not is_inside(original_path, root) or
            not has_real_parent_chain(current_path, root) or
            not has_real_parent_chain(original_path, root)
        ):
            print("[ОШИБКА] Путь выходит за пределы исходного каталога или проходит через ссылку; операция заблокирована.", file=sys.stderr)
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
        has_source_identity = "source_dev" in entry and "source_ino" in entry
        if status == "planned" and args.recover_planned and not has_source_identity:
            print("  ОШИБКА: в planned-записи нет идентификатора исходного объекта; восстановление заблокировано.", file=sys.stderr)
            errors += 1
            print()
            continue
        if has_source_identity:
            try:
                current_info = os.lstat(current_path)
            except OSError as exc:
                print(f"  ОШИБКА: не удалось проверить текущий объект: {exc}", file=sys.stderr)
                errors += 1
                print()
                continue
            if current_info.st_dev != entry["source_dev"] or current_info.st_ino != entry["source_ino"]:
                print("  ОШИБКА: текущий объект не совпадает с исходным; операция заблокирована.", file=sys.stderr)
                errors += 1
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
        command = [sys.executable, os.path.abspath(sys.argv[0]), args.log, "--apply"]
        if legacy:
            command.append("--allow-legacy")
        if args.recover_planned:
            command.append("--recover-planned")
        print("\nЭто был DRY-RUN. Для выполнения отката:")
        print("  " + shlex.join(command))
    return 1 if errors else 0

if __name__ == "__main__":
    sys.exit(main())
