#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
sanitize_for_windows.py — санитизация имён файлов/папок для совместимости с SMB/CIFS.
Корректно работает с битыми (не-UTF8) именами.

Использование:
  ./sanitize_for_windows.py /путь/к/каталогу          # dry-run
  ./sanitize_for_windows.py /путь/к/каталогу --apply  # реально переименовать
"""

import os
import sys
import re
import json
import base64
import argparse
from datetime import datetime

# Запрещённые символы Windows
FORBIDDEN_CHARS = set('<>:"|?*')
# Зарезервированные имена Windows (без учёта регистра, с любым расширением или без)
RESERVED_RE = re.compile(r'^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$', re.IGNORECASE)


def path_to_log(path_bytes):
    """Путь (bytes) → строка для лога. Битые имена — в base64."""
    try:
        return path_bytes.decode('utf-8')
    except UnicodeDecodeError:
        return 'b64:' + base64.b64encode(path_bytes).decode('ascii')


def path_from_log(s):
    """Обратное преобразование."""
    if s.startswith('b64:'):
        return base64.b64decode(s[4:])
    return s.encode('utf-8')


def display_name(name_bytes):
    """Человекочитаемое представление имени."""
    try:
        return name_bytes.decode('utf-8')
    except UnicodeDecodeError:
        for enc in ('cp1251', 'cp866'):
            try:
                return f"<{enc}: {name_bytes.decode(enc)}>"
            except UnicodeDecodeError:
                continue
        return f"<invalid: {name_bytes.hex()}>"


def decode_name(name_bytes):
    """
    Пытается декодировать имя.
    Возвращает (decoded_str, is_valid_utf8).
    """
    try:
        return name_bytes.decode('utf-8'), True
    except UnicodeDecodeError:
        pass
    for enc in ('cp1251', 'cp866'):
        try:
            return name_bytes.decode(enc), False
        except UnicodeDecodeError:
            continue
    # Крайний случай — latin-1 всегда декодирует любой байт
    return name_bytes.decode('latin-1'), False


def sanitize_name(name_bytes):
    """
    Санитизирует имя файла/папки.
    Возвращает новое имя в байтах, или None, если имя не нужно менять.
    """
    decoded, is_utf8 = decode_name(name_bytes)
    changed = not is_utf8  # Если не UTF-8 — точно меняем

    # 1. Заменяем запрещённые символы
    new_chars = []
    for ch in decoded:
        if ch in FORBIDDEN_CHARS:
            new_chars.append('_')
            changed = True
        else:
            new_chars.append(ch)
    new_name = ''.join(new_chars)

    # 2. Убираем пробелы и точки с концов
    stripped = new_name.rstrip(' .')
    stripped = stripped.lstrip(' .')
    if stripped != new_name:
        changed = True
        new_name = stripped

    # 3. Если имя пустое
    if not new_name:
        new_name = '_'
        changed = True

    # 4. Зарезервированные имена Windows
    if RESERVED_RE.match(new_name):
        new_name = '_' + new_name
        changed = True

    if not changed:
        return None

    return new_name.encode('utf-8')


def get_unique_name(dir_bytes, base_name_bytes):
    """Если имя занято, добавляет суффикс _1, _2, ..."""
    candidate = base_name_bytes
    counter = 1
    while os.path.exists(os.path.join(dir_bytes, candidate)):
        candidate = base_name_bytes + f'_{counter}'.encode('utf-8')
        counter += 1
    return candidate


def main():
    parser = argparse.ArgumentParser(description='Санитизация имён для Windows/SMB')
    parser.add_argument('target', help='Целевой каталог')
    parser.add_argument('--apply', action='store_true', help='Реально переименовывать (по умолчанию dry-run)')
    parser.add_argument('--log', help='Путь к файлу лога')
    args = parser.parse_args()

    # Работаем с байтами — это надёжнее для битых имён
    target = args.target.encode('utf-8') if isinstance(args.target, str) else args.target
    target = os.path.abspath(target).rstrip(b'/')

    if not os.path.isdir(target):
        print(f"Ошибка: {args.target} не является каталогом", file=sys.stderr)
        sys.exit(1)

    log_path = args.log or f"/tmp/sanitize-{datetime.now().strftime('%Y%m%d-%H%M%S')}.log"

    print(f"=== Sanitize for Windows ===")
    print(f"Цель: {args.target}")
    print(f"Режим: {'ПРИМЕНЕНИЕ' if args.apply else 'DRY-RUN'}")
    print(f"Лог: {log_path}")
    print(f"============================\n")

    renamed = 0
    skipped = 0
    log_entries = []

    # topdown=False — идём снизу вверх (сначала дети, потом родители)
    for dirpath, dirnames, filenames in os.walk(target, topdown=False):
        for name in dirnames + filenames:
            old_path = os.path.join(dirpath, name)
            new_name = sanitize_name(name)
            if new_name is None:
                skipped += 1
                continue

            new_name = get_unique_name(dirpath, new_name)
            new_path = os.path.join(dirpath, new_name)

            entry = {
                'op': 'rename',
                'old': path_to_log(old_path),
                'new': path_to_log(new_path),
                'old_display': display_name(name),
                'new_display': display_name(new_name),
            }
            log_entries.append(entry)

            action = 'RENAME' if args.apply else 'WOULD RENAME'
            print(f"[{action}]")
            print(f"  Старое: {display_name(old_path)}")
            print(f"  Новое:  {display_name(new_path)}")
            print()

            if args.apply:
                try:
                    os.rename(old_path, new_path)
                    renamed += 1
                except OSError as e:
                    print(f"  ОШИБКА: {e}", file=sys.stderr)
            else:
                renamed += 1

    # Пишем лог (JSON Lines)
    with open(log_path, 'w', encoding='utf-8') as f:
        for entry in log_entries:
            f.write(json.dumps(entry, ensure_ascii=False) + '\n')

    print(f"============================")
    print(f"К переименованию: {renamed}")
    print(f"Без изменений: {skipped}")
    print(f"Лог сохранён: {log_path}")

    if not args.apply and renamed > 0:
        print(f"\n⚠ Это был DRY-RUN. Для применения:")
        print(f"  {sys.argv[0]} \"{args.target}\" --apply --log \"{log_path}\"")


if __name__ == '__main__':
    main()