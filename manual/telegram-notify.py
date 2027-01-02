#!/usr/bin/env python3
# -*- coding: utf-8 -*-

"""
Telegram-уведомления для Backup Manager.

Входные данные:
    Скрипт читает JSON из stdin. Ожидаются те же поля, что и в vk-notify.py:
      level, jobName, hostname, message, text

Настройки можно задать ниже или через переменные окружения:
    TELEGRAM_BOT_TOKEN
    TELEGRAM_CHAT_ID
"""

import json
import os
import sys
import urllib.error
import urllib.request


# === НАСТРОЙКИ TELEGRAM BOT API ===

# Токен выдаёт BotFather при создании Telegram-бота.
# Лучше хранить его в переменной окружения TELEGRAM_BOT_TOKEN,
# а не непосредственно в этом файле.
BOT_TOKEN = os.environ.get("TELEGRAM_BOT_TOKEN", "ВАШ_BOT_TOKEN")

# ID личного чата, группы или канала.
# Для группы ID обычно отрицательный. Для публичного канала
# можно указать @имя_канала, если у бота есть необходимые права.
CHAT_ID = os.environ.get("TELEGRAM_CHAT_ID", "ВАШ_CHAT_ID")

# Тайм-аут ожидания ответа Telegram API, в секундах.
REQUEST_TIMEOUT = 15

# Максимальная длина текста сообщения Telegram Bot API.
MAX_MESSAGE_LENGTH = 4096

# Отправлять ли уведомление без звукового оповещения.
DISABLE_NOTIFICATION = False

# ==================================


def read_payload():
    """Читает JSON, переданный приложением через стандартный ввод."""
    try:
        payload = json.load(sys.stdin)
    except json.JSONDecodeError as error:
        print(f"Ошибка: входные данные не являются корректным JSON: {error}",
              file=sys.stderr)
        sys.exit(1)

    if not isinstance(payload, dict):
        print("Ошибка: корневой элемент JSON должен быть объектом.",
              file=sys.stderr)
        sys.exit(1)

    return payload



def build_message(payload):
    """
    Формирует Telegram-сообщение на основе готовых данных
    Backup Manager.

    Backend уже подготовил subject и text, поэтому не
    дублируем message и не формируем повторно журнал.
    """

    level = str(payload.get("level", "unknown"))
    subject = str(payload.get("subject", "Backup Manager"))
    details = str(payload.get("text", "") or "")

    # Эмодзи для разных статусов.
    emojis = {
        "success": "✅",
        "warning": "⚠",
        "error": "❌",
        "info": "ℹ",
    }

    emoji = emojis.get(level, "ℹ")

    # Если Backend передал готовую тему, используем её.
    header = f"{emoji} {subject}"

    if details:
        result = f"{header}\n\n{details}"
    else:
        result = header

    # Ограничение Telegram Bot API.
    if len(result) > MAX_MESSAGE_LENGTH:
        result = result[:MAX_MESSAGE_LENGTH - 1] + "…"

    return result



def send_telegram_message(text):
    """Отправляет сообщение методом sendMessage Telegram Bot API."""

    if not BOT_TOKEN or BOT_TOKEN == "ВАШ_BOT_TOKEN":
        print("Ошибка: укажите BOT_TOKEN в настройках или "
              "переменную TELEGRAM_BOT_TOKEN.", file=sys.stderr)
        sys.exit(1)

    if not CHAT_ID or CHAT_ID == "ВАШ_CHAT_ID":
        print("Ошибка: укажите CHAT_ID в настройках или "
              "переменную TELEGRAM_CHAT_ID.", file=sys.stderr)
        sys.exit(1)

    api_url = f"https://api.telegram.org/bot{BOT_TOKEN}/sendMessage"

    request_data = {
        "chat_id": CHAT_ID,
        "text": text,
        "disable_notification": DISABLE_NOTIFICATION,
    }

    encoded_data = json.dumps(request_data, ensure_ascii=False).encode("utf-8")

    request = urllib.request.Request(
        api_url,
        data=encoded_data,
        headers={"Content-Type": "application/json; charset=utf-8"},
        method="POST",
    )

    try:
        with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT) as response:
            result = json.loads(response.read().decode("utf-8"))

        # Telegram может вернуть HTTP 200, но сообщить об ошибке в JSON.
        if not result.get("ok"):
            description = result.get("description", "неизвестная ошибка API")
            error_code = result.get("error_code", "не указан")
            print(
                f"Ошибка Telegram API ({error_code}): {description}",
                file=sys.stderr,
            )
            sys.exit(1)

        # Успешная отправка — код возврата 0.
        return

    except urllib.error.HTTPError as error:
        # HTTPError содержит ответ сервера; пробуем вывести пояснение Telegram.
        response_text = error.read().decode("utf-8", errors="replace")
        try:
            error_data = json.loads(response_text)
            description = error_data.get("description", response_text)
        except json.JSONDecodeError:
            description = response_text or str(error)

        print(
            f"HTTP-ошибка Telegram API ({error.code}): {description}",
            file=sys.stderr,
        )
        sys.exit(1)

    except urllib.error.URLError as error:
        print(f"Сетевая ошибка при обращении к Telegram API: {error}",
              file=sys.stderr)
        sys.exit(1)

    except TimeoutError:
        print("Ошибка: истекло время ожидания ответа Telegram API.",
              file=sys.stderr)
        sys.exit(1)

    except json.JSONDecodeError as error:
        print(f"Ошибка: Telegram вернул некорректный JSON: {error}",
              file=sys.stderr)
        sys.exit(1)


def main():
    payload = read_payload()
    telegram_text = build_message(payload)
    send_telegram_message(telegram_text)


if __name__ == "__main__":
    main()
