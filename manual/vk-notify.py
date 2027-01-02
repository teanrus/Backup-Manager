#!/usr/bin/env python3
# -*- coding: utf-8 -*-

import sys
import json
import urllib.request
import urllib.error
import urllib.parse

# === НАСТРОЙКИ VK API ===

VK_API_URL = "https://api.vk.com/method/messages.send"
API_VERSION = "5.199"

# PEER_ID:
# - Для ЛС: ваш user_id (например, 123456789)
# - Для беседы: 2000000000 + id_беседы
PEER_ID = 200000000  # Замените на нужный ID

# ACCESS_TOKEN — ключ доступа сообщества
ACCESS_TOKEN = "ВАШ_ACCESS_TOKEN"

# Максимальная длина сообщения
MAX_MESSAGE_LENGTH = 3500

# ========================

def main():
    # Получаем JSON от Backup Manager
    try:
        payload = json.load(sys.stdin)
    except json.JSONDecodeError as e:
        print(f"Ошибка JSON: {e}", file=sys.stderr)
        sys.exit(1)

    level = payload.get("level", payload.get("status", "unknown"))

    # Эмодзи в зависимости от результата операции
    emojis = {
        "success": "✅",
        "warning": "⚠️",
        "error": "❌",
        "info": "ℹ️"
    }

    emoji = emojis.get(level, "ℹ️")

    # статус и запись журнала.
    details = payload.get("text", "")

    if details:
        # Используем готовый текст Backend.
        vk_text = (
            f"{emoji} Backup Manager\n\n"
            f"{details}"
        )
    else:
        # Совместимость со старым форматом уведомлений.
        job_name = payload.get("jobName", "Без имени")
        hostname = payload.get("hostname", "unknown")
        message = payload.get("message", "Нет сообщения")

        vk_text = (
            f"{emoji} Backup Manager: {job_name}\n"
            f"Компьютер: {hostname}\n"
            f"Статус: {level}\n\n"
            f"{message}"
        )

    # Ограничиваем длину сообщения
    if len(vk_text) > MAX_MESSAGE_LENGTH:
        marker = "\n\n... (лог обрезан)"
        vk_text = vk_text[:MAX_MESSAGE_LENGTH - len(marker)] + marker

    # Подготовка запроса VK API
    params = {
        "peer_id": PEER_ID,
        "message": vk_text,
        "random_id": 0,
        "access_token": ACCESS_TOKEN,
        "v": API_VERSION
    }

    data = urllib.parse.urlencode(params).encode("utf-8")

    req = urllib.request.Request(
        VK_API_URL,
        data=data,
        method="POST"
    )

    # Отправка уведомления
    try:
        with urllib.request.urlopen(req, timeout=15) as response:
            result = json.loads(response.read())

            if "error" in result:
                error = result["error"]
                print(
                    f"VK API Error: {error.get('error_msg')}",
                    file=sys.stderr
                )
                sys.exit(1)

        sys.exit(0)

    except urllib.error.URLError as e:
        print(f"VK API Network Error: {e}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()