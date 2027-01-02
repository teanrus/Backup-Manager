#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
sanitize.py — подготовка имён файлов и каталогов для Windows/SMB.

По умолчанию: только DRY-RUN. Реальное переименование: --apply.
Журнал JSONL создаётся отдельно от проверяемого каталога.
"""
import argparse
import base64
import json
import os
import re
import shlex
import sys
import tempfile
from datetime import datetime
from pathlib import Path

VERSION = "1.8"
WINDOWS_FORBIDDEN = set('<>:"|?*\\')
STRICT_EXTRA = set("!+&;$`'#")
RESERVED_RE = re.compile(
    r"^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])(?:\..*)?$",
    re.IGNORECASE,
)

def decode_name(raw):
    """Декодировать имя; сохранить возможность работать с произвольными байтами Linux."""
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
    value, valid = decode_name(raw)
    return value if valid else f"<не-UTF-8: {value}>"

def path_to_log(path_bytes):
    try:
        return "utf8:" + path_bytes.decode("utf-8")
    except UnicodeDecodeError:
        return "b64:" + base64.b64encode(path_bytes).decode("ascii")

def path_from_log(value):
    if value.startswith("utf8:"):
        return value[5:].encode("utf-8")
    if value.startswith("b64:"):
        return base64.b64decode(value[4:], validate=True)
    return value.encode("utf-8")  # совместимость со старыми журналами

def windows_key(name_bytes):
    decoded, _ = decode_name(name_bytes)
    return decoded.rstrip(" .").casefold()

def sanitize_name(name_bytes, strict=False):
    decoded, valid_utf8 = decode_name(name_bytes)
    forbidden = WINDOWS_FORBIDDEN | (STRICT_EXTRA if strict else set())
    changed = not valid_utf8
    chars = []
    for char in decoded:
        if char in forbidden or ord(char) < 32 or ord(char) == 127:
            chars.append("_")
            changed = True
        else:
            chars.append(char)
    result = "".join(chars)
    trimmed = result.rstrip(" .")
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

def inside(path, root):
    try:
        return os.path.commonpath((os.path.abspath(path), os.path.abspath(root))) == os.path.abspath(root)
    except ValueError:
        return False

def create_log(path_arg, target):
    if path_arg:
        path = os.path.abspath(os.fsencode(path_arg))
        if inside(path, target):
            raise ValueError("журнал нельзя размещать внутри проверяемого каталога")
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        return path, os.fdopen(fd, "w", encoding="utf-8")
    fd, path_text = tempfile.mkstemp(prefix="sanitize-", suffix=".jsonl")
    path = os.fsencode(path_text)
    if inside(path, target):
        os.close(fd)
        os.unlink(path)
        raise ValueError("временный журнал оказался внутри проверяемого каталога")
    return path, os.fdopen(fd, "w", encoding="utf-8")

def scan_directory(dirpath, strict, apply, log_handle, state):
    """Обработать подкаталоги снизу вверх, затем элементы текущего каталога."""
    try:
        with os.scandir(dirpath) as iterator:
            initial = list(iterator)
    except OSError as exc:
        print(f"[ОШИБКА] Не удалось прочитать каталог {display_name(dirpath)}: {exc}", file=sys.stderr)
        state["failed"] += 1
        return

    # Не следуем по символическим ссылкам. Сначала обрабатываем настоящие подкаталоги.
    for entry in initial:
        try:
            if entry.is_dir(follow_symlinks=False):
                scan_directory(entry.path, strict, apply, log_handle, state)
        except OSError as exc:
            print(f"[ОШИБКА] Не удалось проверить {display_name(entry.path)}: {exc}", file=sys.stderr)
            state["failed"] += 1

    try:
        with os.scandir(dirpath) as iterator:
            entries = list(iterator)
    except OSError as exc:
        print(f"[ОШИБКА] Не удалось повторно прочитать каталог {display_name(dirpath)}: {exc}", file=sys.stderr)
        state["failed"] += 1
        return

    # Для каждого элемента рассчитываем предполагаемое конечное имя.
    proposals = []
    for entry in entries:
        name = entry.name
        candidate = sanitize_name(name, strict)
        if candidate is None:
            state["skipped"] += 1
            candidate = name
        proposals.append({"old": name, "new": candidate, "changed": candidate != name})

    # Коллизии проверяются по всему конечному набору имён в каталоге.
    # Конфликтующие переименования блокируются, автоматические _1 не добавляются.
    groups = {}
    for item in proposals:
        groups.setdefault(windows_key(item["new"]), []).append(item)
    blocked = set()
    for group in groups.values():
        changed = [item for item in group if item["changed"]]
        if len(group) > 1 and changed:
            for item in changed:
                blocked.add(item["old"])
            names = ", ".join(display_name(item["old"]) for item in group)
            print(f"[КОЛЛИЗИЯ] Переименование заблокировано: {names}", file=sys.stderr)
            state["collisions"] += len(changed)

    for item in proposals:
        old_name, new_name = item["old"], item["new"]
        if not item["changed"] or old_name in blocked:
            continue
        old_path = os.path.join(dirpath, old_name)
        new_path = os.path.join(dirpath, new_name)
        state["next_id"] += 1
        op_id = state["next_id"]
        record = {
            "op": "rename", "id": op_id,
            "old": path_to_log(old_path), "new": path_to_log(new_path),
            "old_display": display_name(old_name), "new_display": display_name(new_name),
            "status": "planned",
        }
        if apply:
            try:
                source_stat = os.lstat(old_path)
            except OSError as exc:
                record["status"] = "failed"
                record["error"] = str(exc)
                append_jsonl(log_handle, record)
                state["failed"] += 1
                print(f"[ОШИБКА] Исходный путь изменился до переименования: {exc}", file=sys.stderr)
                continue
            record["source_dev"] = source_stat.st_dev
            record["source_ino"] = source_stat.st_ino
        print("[RENAME]" if apply else "[WOULD RENAME]")
        print(f"  Старое: {display_name(old_name)}")
        print(f"  Новое:  {display_name(new_name)}")
        append_jsonl(log_handle, record)
        if apply:
            try:
                # os.rename на Linux может перезаписать цель; проверка и rename
                # выполняются без перезаписи при обычной работе.
                if os.path.lexists(new_path):
                    raise FileExistsError("целевой путь уже существует; перезапись запрещена")
                os.rename(old_path, new_path)
                record["status"] = "applied"
                state["renamed"] += 1
            except OSError as exc:
                record["status"] = "failed"
                record["error"] = str(exc)
                state["failed"] += 1
                print(f"  ОШИБКА: {exc}", file=sys.stderr)
            append_jsonl(log_handle, record)
        else:
            state["renamed"] += 1
        print()

def main():
    parser = argparse.ArgumentParser(description="Подготовка имён файлов и каталогов для Windows/SMB")
    parser.add_argument("target", help="Каталог, который требуется проверить")
    parser.add_argument("--apply", action="store_true", help="Выполнить переименование (по умолчанию DRY-RUN)")
    parser.add_argument("--strict", action="store_true", help="Дополнительно заменять !, +, &, ;, $, обратную кавычку и апостроф")
    parser.add_argument("--log", help="Путь к новому JSONL-журналу (существующий файл не перезаписывается)")
    args = parser.parse_args()

    target = os.path.realpath(os.path.abspath(os.fsencode(args.target)))
    if not os.path.isdir(target):
        parser.error(f"'{args.target}' не является доступным каталогом")

    try:
        log_path, log_handle = create_log(args.log, target)
    except (OSError, ValueError) as exc:
        print(f"Не удалось создать журнал: {exc}", file=sys.stderr)
        return 2

    mode = "apply" if args.apply else "dry-run"
    print(f"=== Sanitize Tools {VERSION} ===")
    print(f"Цель: {args.target}")
    print(f"Профиль: {'STRICT' if args.strict else 'WINDOWS-SAFE'}")
    print(f"Режим: {'ПРИМЕНЕНИЕ' if args.apply else 'DRY-RUN'}")
    print(f"Журнал: {os.fsdecode(log_path)}")
    print("===============================\n")

    state = {"renamed": 0, "skipped": 0, "failed": 0, "collisions": 0, "next_id": 0}
    with log_handle:
        append_jsonl(log_handle, {
            "op": "meta", "version": VERSION, "mode": mode,
            "profile": "strict" if args.strict else "windows-safe",
            "target": path_to_log(target),
            "created": datetime.now().astimezone().isoformat(),
        })
        scan_directory(target, args.strict, args.apply, log_handle, state)

    print("===============================")
    print(f"{'Переименовано' if args.apply else 'К переименованию'}: {state['renamed']}")
    print(f"Без изменений: {state['skipped']}")
    print(f"Коллизий (заблокировано): {state['collisions']}")
    print(f"Ошибок: {state['failed']}")
    print(f"Журнал: {os.fsdecode(log_path)}")
    if not args.apply and state["renamed"]:
        command = [
            sys.executable,
            os.path.abspath(sys.argv[0]),
            os.fsdecode(target),
            "--apply",
        ]
        if args.strict:
            command.append("--strict")
        print("\nЭто был DRY-RUN. Для применения выполните:")
        print("  " + shlex.join(command))
        print("  Будет создан отдельный журнал применения.")
    return 1 if state["failed"] else 0

if __name__ == "__main__":
    sys.exit(main())
