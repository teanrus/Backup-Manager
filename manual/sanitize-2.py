#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
sanitize.py — безопасная подготовка имён файлов и каталогов для Windows/SMB.

По умолчанию применяются правила совместимости с Windows.
Профиль --strict дополнительно заменяет символы, опасные для shell-скриптов и SMB.

По умолчанию выполняется только DRY-RUN. Для переименования используйте --apply.
Журнал JSONL создаётся в /tmp, если не указан параметр --log.
"""

import argparse
import base64
import json
import os
import re
import sys
from datetime import datetime

VERSION = "1.2"

# Windows запрещает эти символы в компоненте имени файла.
# Обратный слэш (\) добавлен, так как он разрешён в Linux, но строго запрещён в Windows/SMB 
# и часто становится причиной ошибки "Invalid argument (22)" в rsync.
# Прямой слэш (/) не включён, так как в Linux он является разделителем путей.
WINDOWS_FORBIDDEN = set('<>:"|?*\\')

# Дополнительные символы, которые разрешены в Windows, но потенциально опасны:
# они могут ломать shell-скрипты, параметры монтирования SMB (cifs) или парсинг путей,
# если не экранированы корректно.
STRICT_EXTRA = set("!+&;$`'#")

# Зарезервированные имена устройств Windows. Проверка без учёта регистра.
RESERVED_RE = re.compile(
    r"^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|"
    r"COM[1-9¹²³]|LPT[1-9¹²³])(?:\..*)?$",
    re.IGNORECASE,
)

def decode_name(raw):
    """Вернуть текстовое представление байтового имени."""
    try:
        return raw.decode("utf-8"), True
    except UnicodeDecodeError:
        pass

    for encoding in ("cp1251", "cp866"):
        try:
            return raw.decode(encoding), False
        except UnicodeDecodeError:
            continue

    # Latin-1 отображает любой байт; исходное имя всё равно будет
    # преобразовано в корректную UTF-8-строку.
    return raw.decode("latin-1"), False

def display_name(raw):
    """Человекочитаемое представление имени для терминала."""
    text, valid_utf8 = decode_name(raw)
    if valid_utf8:
        return text
    return f"<не-UTF-8: {text}>"

def path_to_log(path_bytes):
    """Однозначное представление пути в журнале новой версии."""
    try:
        return "utf8:" + path_bytes.decode("utf-8")
    except UnicodeDecodeError:
        return "b64:" + base64.b64encode(path_bytes).decode("ascii")

def windows_key(name_bytes):
    """Ключ для проверки Windows-совместимых коллизий имён."""
    decoded, _ = decode_name(name_bytes)
    return decoded.rstrip(" .").casefold()

def sanitize_name(name_bytes, strict=False):
    """
    Вернуть новое имя в UTF-8 bytes или None, если изменений не требуется.
    Невалидные UTF-8-имена преобразуются в читаемое UTF-8-представление.
    """
    decoded, valid_utf8 = decode_name(name_bytes)
    forbidden = WINDOWS_FORBIDDEN | (STRICT_EXTRA if strict else set())

    changed = not valid_utf8
    chars = []

    # Управляющие символы U+0000–U+001F и DEL (U+007F) запрещены или опасны.
    for char in decoded:
        if char in forbidden or ord(char) < 32 or ord(char) == 127:
            chars.append("_")
            changed = True
        else:
            chars.append(char)

    result = "".join(chars)

    # Windows игнорирует завершающие пробелы и точки, что вызывает рассинхронизацию.
    trimmed = result.strip(" .")
    if trimmed != result:
        result = trimmed
        changed = True

    if not result:
        result = "_"
        changed = True

    if RESERVED_RE.match(result):
        result = "_" + result
        changed = True

    if not changed:
        return None

    return result.encode("utf-8")

def append_jsonl(handle, entry):
    handle.write(json.dumps(entry, ensure_ascii=False) + "\n")
    handle.flush()
    os.fsync(handle.fileno())

def main():
    parser = argparse.ArgumentParser(
        description="Санитизация имён файлов и каталогов для Windows/SMB"
    )
    parser.add_argument("target", help="Каталог, который требуется проверить")
    parser.add_argument(
        "--apply", action="store_true",
        help="Выполнить переименование (без флага — только DRY-RUN)"
    )
    parser.add_argument("--strict", action="store_true",
                        help="Дополнительно заменять !, + и shell-специфичные символы (&;$`'#) на _")
    parser.add_argument("--log", help="Путь к JSONL-журналу")
    args = parser.parse_args()

    target = os.path.abspath(os.fsencode(args.target))
    if not os.path.isdir(target):
        parser.error(f"'{args.target}' не является доступным каталогом")

    timestamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    log_path = args.log or f"/tmp/sanitize-{timestamp}.log"
    mode = "apply" if args.apply else "dry-run"

    print("=== Sanitize Tools 1.2 ===")
    print(f"Цель: {args.target}")
    print(f"Профиль: {'STRICT' if args.strict else 'WINDOWS-SAFE'}")
    print(f"Режим: {'ПРИМЕНЕНИЕ' if args.apply else 'DRY-RUN'}")
    print(f"Журнал: {log_path}")
    print("==========================\n")

    renamed = 0
    skipped = 0
    failed = 0
    operation_id = 0

    try:
        log_handle = open(log_path, "w", encoding="utf-8")
    except OSError as exc:
        print(f"Не удалось создать журнал: {exc}", file=sys.stderr)
        return 2

    with log_handle:
        append_jsonl(log_handle, {
            "op": "meta",
            "version": VERSION,
            "mode": mode,
            "profile": "strict" if args.strict else "windows-safe",
            "target": path_to_log(target),
            "created": datetime.now().astimezone().isoformat(),
        })

        # Снизу вверх: сначала содержимое, затем имена родительских каталогов.
        for dirpath, dirnames, filenames in os.walk(target, topdown=False):
            try:
                occupied = {}
                for existing_name in os.listdir(dirpath):
                    key = windows_key(existing_name)
                    occupied[key] = occupied.get(key, 0) + 1
            except OSError as exc:
                print(f"[ОШИБКА] Не удалось прочитать каталог "
                      f"{display_name(dirpath)}: {exc}", file=sys.stderr)
                failed += 1
                continue

            for name in dirnames + filenames:
                old_path = os.path.join(dirpath, name)
                new_name = sanitize_name(name, strict=args.strict)

                if new_name is None:
                    skipped += 1
                    continue

                old_key = windows_key(name)
                # Уменьшаем счётчик только для текущего элемента: в Linux
                # могут существовать разные имена, совпадающие без учёта регистра.
                occupied[old_key] -= 1
                if occupied[old_key] <= 0:
                    del occupied[old_key]

                candidate = new_name
                counter = 1
                while occupied.get(windows_key(candidate), 0) > 0:
                    candidate = new_name + f"_{counter}".encode("utf-8")
                    counter += 1

                new_path = os.path.join(dirpath, candidate)
                candidate_key = windows_key(candidate)
                occupied[candidate_key] = occupied.get(candidate_key, 0) + 1
                operation_id += 1

                entry = {
                    "op": "rename",
                    "id": operation_id,
                    "old": path_to_log(old_path),
                    "new": path_to_log(new_path),
                    "old_display": display_name(name),
                    "new_display": display_name(candidate),
                    "status": "planned",
                }

                print("[RENAME]" if args.apply else "[WOULD RENAME]")
                print(f"  Старое: {display_name(name)}")
                print(f"  Новое:  {display_name(candidate)}")

                # Сначала фиксируем намерение на диске, затем выполняем rename.
                append_jsonl(log_handle, entry)

                if args.apply:
                    try:
                        os.rename(old_path, new_path)
                        entry["status"] = "applied"
                        renamed += 1
                    except OSError as exc:
                        entry["status"] = "failed"
                        entry["error"] = str(exc)
                        candidate_key = windows_key(candidate)
                        occupied[candidate_key] -= 1
                        if occupied[candidate_key] <= 0:
                            del occupied[candidate_key]
                        occupied[old_key] = occupied.get(old_key, 0) + 1
                        failed += 1
                        print(f"  ОШИБКА: {exc}", file=sys.stderr)
                    append_jsonl(log_handle, entry)
                else:
                    renamed += 1
                print()

    print("==========================")
    print(f"{'Переименовано' if args.apply else 'К переименованию'}: {renamed}")
    print(f"Без изменений: {skipped}")
    print(f"Ошибок: {failed}")
    print(f"Журнал: {log_path}")

    if not args.apply and renamed:
        print("\nЭто был DRY-RUN. Для применения выполните:")
        print(f'  "{sys.argv[0]}" "{args.target}" --apply'
              + (" --strict" if args.strict else "")
              + f' --log "{log_path}"')

    return 1 if failed else 0

if __name__ == "__main__":
    sys.exit(main())