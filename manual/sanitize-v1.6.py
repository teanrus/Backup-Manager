#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
sanitize.py v1.6 — безопасная подготовка имён файлов и каталогов.
Кроссплатформенная версия: Linux (Astra/РЕД ОС) + Windows 10/11.
"""
import argparse
import base64
import json
import os
import re
import sys
import tempfile
from datetime import datetime

VERSION = "1.6"
IS_WINDOWS = sys.platform.startswith('win')

WINDOWS_FORBIDDEN = set('<>:"|?*\\')
STRICT_EXTRA = set("!+&;$`'#")
RESERVED_RE = re.compile(
    r"^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|"
    r"COM[1-9¹²³]|LPT[1-9¹²³])(?:\..*)?$",
    re.IGNORECASE,
)
ORPHAN_LOCK_RE = re.compile(
    r"^(?:~\$.*|~lock\..*#)$",
    re.IGNORECASE,
)


def get_safe_path(path_str):
    # r""" предотвращает интерпретацию \U как Unicode-escape
    r"""
    Для Windows добавляем префикс длинных путей \\?\ (или \\?\UNC\ для сетевых).
    Для Linux возвращаем абсолютный путь как есть.
    """
    abs_path = os.path.abspath(path_str)
    if IS_WINDOWS:
        if abs_path.startswith('\\\\?\\'):
            return abs_path
        if abs_path.startswith('\\\\'):
            return '\\\\?\\UNC\\' + abs_path[2:]
        return '\\\\?\\' + abs_path
    return abs_path


def decode_name(raw):
    """Linux: декодирование bytes в str. Windows: возврат str."""
    if IS_WINDOWS:
        return raw, True
    try:
        return raw.decode("utf-8"), True
    except UnicodeDecodeError:
        pass
    for encoding in ("cp1251", "cp866"):
        try:
            return raw.decode(encoding), False
        except UnicodeDecodeError:
            continue
    return raw.decode("latin-1"), False


def display_name(raw):
    """Экранирование управляющих символов для безопасного вывода в терминал."""
    text, valid_utf8 = decode_name(raw)
    safe_chars = []
    for ch in text:
        code = ord(ch)
        if code < 32 or code == 127:
            safe_chars.append(f"<0x{code:02X}>")
        else:
            safe_chars.append(ch)
    safe_text = "".join(safe_chars)
    if valid_utf8:
        return safe_text
    return f"<не-UTF-8: {safe_text}>"


def path_to_log(path):
    """Однозначное представление пути в журнале."""
    if IS_WINDOWS:
        return "utf8:" + path
    try:
        return "utf8:" + path.decode("utf-8")
    except UnicodeDecodeError:
        return "b64:" + base64.b64encode(path).decode("ascii")


def path_from_log(encoded):
    """Восстановление пути из журнала."""
    if encoded.startswith("utf8:"):
        text = encoded[len("utf8:"):]
        if IS_WINDOWS:
            return text
        return text.encode("utf-8")
    if encoded.startswith("b64:"):
        if IS_WINDOWS:
            raise ValueError("b64-пути не поддерживаются в Windows")
        return base64.b64decode(encoded[len("b64:"):])
    raise ValueError(f"Неизвестный формат пути в журнале: {encoded!r}")


def windows_key(name):
    """Ключ для проверки коллизий имён (case-insensitive)."""
    decoded, _ = decode_name(name)
    return decoded.rstrip(" .").casefold()


def is_orphan_lock(name):
    """Проверка на временный lock-файл Office."""
    decoded, _ = decode_name(name)
    return bool(ORPHAN_LOCK_RE.match(decoded))


def sanitize_name(name, strict=False, no_commas=False):
    """Возвращает новое имя или None, если изменений не требуется."""
    decoded, valid_utf8 = decode_name(name)
    forbidden = WINDOWS_FORBIDDEN.copy()
    if strict:
        forbidden |= STRICT_EXTRA
    if no_commas:
        forbidden.add(",")

    changed = not valid_utf8
    chars = []

    for char in decoded:
        if char in forbidden or ord(char) < 32 or ord(char) == 127:
            chars.append("_")
            changed = True
        else:
            chars.append(char)

    result = "".join(chars)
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

    if IS_WINDOWS:
        return result
    return result.encode("utf-8")


def append_jsonl(handle, entry):
    handle.write(json.dumps(entry, ensure_ascii=False) + "\n")
    handle.flush()
    if not IS_WINDOWS:
        try:
            os.fsync(handle.fileno())
        except OSError:
            pass


def rewrite_journal(log_path, entries):
    """Атомарная перезапись журнала."""
    tmp_path = log_path + ".tmp"
    try:
        with open(tmp_path, "w", encoding="utf-8") as f:
            for entry in entries:
                f.write(json.dumps(entry, ensure_ascii=False) + "\n")
            f.flush()
            if not IS_WINDOWS:
                try:
                    os.fsync(f.fileno())
                except OSError:
                    pass
        os.replace(tmp_path, log_path)
    except OSError:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
        raise


def do_rollback(log_path, auto_yes=False):
    """Логика отката операций."""
    if not os.path.isfile(log_path):
        print(f"[ОШИБКА] Журнал не найден: {log_path}", file=sys.stderr)
        return 2

    try:
        with open(log_path, "r", encoding="utf-8") as f:
            entries = [json.loads(line) for line in f if line.strip()]
    except (OSError, json.JSONDecodeError) as exc:
        print(f"[ОШИБКА] Не удалось прочитать журнал: {exc}", file=sys.stderr)
        return 2

    applied_renames = [(i, e) for i, e in enumerate(entries) if e.get("op") == "rename" and e.get("status") == "applied"]
    applied_deletes = [(i, e) for i, e in enumerate(entries) if e.get("op") == "delete_orphan" and e.get("status") == "applied"]

    if not applied_renames and not applied_deletes:
        print("В журнале нет операций для отката.")
        return 0

    applied_renames.reverse()

    print("=== Sanitize Tools 1.6 — ROLLBACK ===")
    print(f"Журнал: {log_path}")
    print(f"К откату переименований: {len(applied_renames)}")
    print(f"К восстановлению удалённых: {len(applied_deletes)}\n")

    if applied_renames:
        print("Порядок переименований (LIFO):")
        for idx, (_, entry) in enumerate(applied_renames, 1):
            print(f"  {idx}. {entry.get('new_display', '?')} → {entry.get('old_display', '?')}")
        print()

    if not auto_yes:
        answer = input("Выполнить откат? [y/N]: ").strip().lower()
        if answer not in ("y", "yes", "д", "да"):
            print("Откат отменён пользователем.")
            return 0

    rolled_back = 0
    failed = 0
    skipped = 0

    for idx, entry in applied_renames:
        try:
            new_path = path_from_log(entry["new"])
            old_path = path_from_log(entry["old"])
        except (KeyError, ValueError) as exc:
            entry["status"] = "rollback_failed"
            entry["error"] = f"invalid log entry: {exc}"
            failed += 1
            continue

        if not os.path.exists(new_path):
            entry["status"] = "rollback_skipped"
            entry["error"] = "source does not exist"
            skipped += 1
            continue

        if os.path.exists(old_path):
            entry["status"] = "rollback_failed"
            entry["error"] = "target already exists"
            failed += 1
            continue

        try:
            os.rename(new_path, old_path)
            entry["status"] = "rolled_back"
            entry["rolled_back_at"] = datetime.now().astimezone().isoformat()
            rolled_back += 1
            print(f"[ОТКАЧЕНО] #{entry.get('id')}: {display_name(new_path)} → {display_name(old_path)}")
        except OSError as exc:
            entry["status"] = "rollback_failed"
            entry["error"] = str(exc)
            failed += 1

    for idx, entry in applied_deletes:
        try:
            path = path_from_log(entry["path"])
        except (KeyError, ValueError) as exc:
            entry["status"] = "rollback_failed"
            entry["error"] = f"invalid log entry: {exc}"
            failed += 1
            continue

        if os.path.exists(path):
            entry["status"] = "rollback_skipped"
            entry["error"] = "file already exists"
            skipped += 1
            continue

        try:
            with open(path, "wb") as f:
                pass
            entry["status"] = "rolled_back"
            entry["rolled_back_at"] = datetime.now().astimezone().isoformat()
            rolled_back += 1
            print(f"[ВОССТАНОВЛЕНО] #{entry.get('id')}: {display_name(path)} (пустой файл)")
        except OSError as exc:
            entry["status"] = "rollback_failed"
            entry["error"] = str(exc)
            failed += 1

    try:
        rewrite_journal(log_path, entries)
    except OSError as exc:
        print(f"[ПРЕДУПРЕЖДЕНИЕ] Не удалось обновить журнал: {exc}", file=sys.stderr)

    print(f"\n==========================\nОткачено/восстановлено: {rolled_back}\nПропущено: {skipped}\nОшибок: {failed}")
    return 1 if failed else 0


def main():
    parser = argparse.ArgumentParser(description="Санитизация имён файлов и каталогов")
    parser.add_argument("target", nargs="?", help="Каталог для проверки")
    parser.add_argument("--apply", action="store_true", help="Выполнить переименование/удаление")
    parser.add_argument("--strict", action="store_true", help="Заменять !+&;$`'# на _")
    parser.add_argument("--no-commas", action="store_true", help="Заменять запятые на _")
    parser.add_argument("--remove-orphans", action="store_true", help="Удалять lock-файлы Office")
    parser.add_argument("--log", help="Путь к JSONL-журналу")
    parser.add_argument("--rollback", metavar="LOG", help="Откатить переименования по журналу")
    parser.add_argument("--yes", action="store_true", help="Не запрашивать подтверждение при откате")
    args = parser.parse_args()

    if args.rollback:
        return do_rollback(args.rollback, auto_yes=args.yes)

    if not args.target:
        parser.error("Необходимо указать каталог (или --rollback <log>)")

    if IS_WINDOWS:
        target = get_safe_path(args.target)
    else:
        target = os.fsencode(os.path.abspath(args.target))

    if not os.path.isdir(target):
        parser.error(f"'{args.target}' не является доступным каталогом")

    timestamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    log_path = args.log or os.path.join(tempfile.gettempdir(), f"sanitize-{timestamp}.log")
    mode = "apply" if args.apply else "dry-run"

    profile_parts = []
    if args.strict: profile_parts.append("STRICT")
    if args.no_commas: profile_parts.append("NO-COMMAS")
    if args.remove_orphans: profile_parts.append("REMOVE-ORPHANS")
    if not profile_parts: profile_parts.append("WINDOWS-SAFE")
    profile_str = "+".join(profile_parts)

    print(f"=== Sanitize Tools {VERSION} ===")
    print(f"ОС: {'Windows' if IS_WINDOWS else 'Linux'}")
    print(f"Цель: {args.target}")
    print(f"Профиль: {profile_str}")
    print(f"Режим: {'ПРИМЕНЕНИЕ' if args.apply else 'DRY-RUN'}")
    print(f"Журнал: {log_path}\n==========================\n")

    renamed = deleted = skipped = failed = operation_id = 0

    try:
        log_handle = open(log_path, "w", encoding="utf-8")
    except OSError as exc:
        print(f"Не удалось создать журнал: {exc}", file=sys.stderr)
        return 2

    with log_handle:
        append_jsonl(log_handle, {
            "op": "meta", "version": VERSION, "os": "windows" if IS_WINDOWS else "linux",
            "mode": mode, "profile": profile_str.lower(), "strict": args.strict,
            "no_commas": args.no_commas, "remove_orphans": args.remove_orphans,
            "target": path_to_log(target), "created": datetime.now().astimezone().isoformat(),
        })

        for dirpath, dirnames, filenames in os.walk(target, topdown=False):
            try:
                occupied = {}
                for existing_name in os.listdir(dirpath):
                    key = windows_key(existing_name)
                    occupied[key] = occupied.get(key, 0) + 1
            except OSError as exc:
                print(f"[ОШИБКА] Не удалось прочитать каталог {display_name(dirpath)}: {exc}", file=sys.stderr)
                failed += 1
                continue

            for name in dirnames + filenames:
                old_path = os.path.join(dirpath, name)

                if args.remove_orphans and is_orphan_lock(name):
                    operation_id += 1
                    entry = {"op": "delete_orphan", "id": operation_id, "path": path_to_log(old_path), "path_display": display_name(name), "status": "planned"}
                    print("[DELETE ORPHAN]" if args.apply else "[WOULD DELETE ORPHAN]")
                    print(f"  Файл: {display_name(name)}\n")
                    append_jsonl(log_handle, entry)
                    if args.apply:
                        try:
                            os.remove(old_path)
                            entry["status"] = "applied"
                            deleted += 1
                        except OSError as exc:
                            entry["status"] = "failed"
                            entry["error"] = str(exc)
                            failed += 1
                    else:
                        deleted += 1
                    continue

                new_name = sanitize_name(name, strict=args.strict, no_commas=args.no_commas)
                if new_name is None:
                    skipped += 1
                    continue

                old_key = windows_key(name)
                occupied[old_key] -= 1
                if occupied[old_key] <= 0: del occupied[old_key]

                candidate = new_name
                counter = 1
                while occupied.get(windows_key(candidate), 0) > 0:
                    candidate = f"{new_name}_{counter}" if IS_WINDOWS else new_name + f"_{counter}".encode("utf-8")
                    counter += 1

                new_path = os.path.join(dirpath, candidate)
                candidate_key = windows_key(candidate)
                occupied[candidate_key] = occupied.get(candidate_key, 0) + 1

                operation_id += 1
                entry = {"op": "rename", "id": operation_id, "old": path_to_log(old_path), "new": path_to_log(new_path), "old_display": display_name(name), "new_display": display_name(candidate), "status": "planned"}
                
                print("[RENAME]" if args.apply else "[WOULD RENAME]")
                print(f"  Старое: {display_name(name)}\n  Новое:  {display_name(candidate)}\n")
                append_jsonl(log_handle, entry)

                if args.apply:
                    try:
                        os.rename(old_path, new_path)
                        entry["status"] = "applied"
                        renamed += 1
                    except OSError as exc:
                        entry["status"] = "failed"
                        entry["error"] = str(exc)
                        occupied[windows_key(candidate)] -= 1
                        if occupied[windows_key(candidate)] <= 0: del occupied[windows_key(candidate)]
                        occupied[old_key] = occupied.get(old_key, 0) + 1
                        failed += 1
                else:
                    renamed += 1

    print("==========================")
    print(f"{'Переименовано' if args.apply else 'К переименованию'}: {renamed}")
    print(f"{'Удалено orphan' if args.apply else 'К удалению orphan'}: {deleted}")
    print(f"Без изменений: {skipped}\nОшибок: {failed}\nЖурнал: {log_path}")

    if not args.apply and (renamed or deleted):
        flags = ""
        if args.strict: flags += " --strict"
        if args.no_commas: flags += " --no-commas"
        if args.remove_orphans: flags += " --remove-orphans"
        print(f'\nДля применения выполните:\n  python3 "{__file__}" "{args.target}" --apply{flags} --log "{log_path}"')
    elif args.apply and (renamed or deleted):
        print(f'\nДля отката выполните:\n  python3 "{__file__}" --rollback "{log_path}"')

    return 1 if failed else 0

if __name__ == "__main__":
    sys.exit(main())