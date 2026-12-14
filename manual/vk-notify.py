#!/usr/bin/env python3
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
# - Для беседы: 2000000000 + id_беседы (например, 2000000014)
PEER_ID = 2000000000 # ← замените на ваш user_id
# ACCESS_TOKEN — это ключ доступа сообщества, который вы уже создали
# в разделе "Работа с API" с правом "messages"
ACCESS_TOKEN = "ВАШ_ACCESS_TOKEN"
# ========================

def main():
    try:
        payload = json.load(sys.stdin)
    except json.JSONDecodeError:
        sys.exit(1)

    level = payload.get("level", "unknown")
    job_name = payload.get("jobName", "Без имени")
    hostname = payload.get("hostname", "unknown")
    message = payload.get("message", "Нет сообщения")
    details = payload.get("text", "")

    # VK Мессенджер не поддерживает HTML, используем plain text
    if len(details) > 3500:
        details = details[:3500] + "\n\n... (лог обрезан)"

    emojis = {"success": "✅", "warning": "⚠️", "error": "❌", "info": "ℹ️"}
    emoji = emojis.get(level, "ℹ️")

    vk_text = (
        f"{emoji} Backup Manager: {job_name}\n"
        f"Хост: {hostname}\n"
        f"Статус: {level}\n\n"
        f"{message}\n\n"
        f"{details}"
    )

    params = {
        "peer_id": PEER_ID,
        "message": vk_text,
        "random_id": "0",  # 0 = отключить антифлуд-защиту для ботов
        "access_token": ACCESS_TOKEN,
        "v": API_VERSION
    }

    data = urllib.parse.urlencode(params).encode("utf-8")
    req = urllib.request.Request(VK_API_URL, data=data, method="POST")

    try:
        with urllib.request.urlopen(req) as response:
            result = json.loads(response.read())
            if "error" in result:
                print(f"VK API Error: {result['error'].get('error_msg')}", file=sys.stderr)
                sys.exit(1)
        sys.exit(0)
    except urllib.error.URLError as e:
        print(f"VK API Network Error: {e}", file=sys.stderr)
        sys.exit(1)

if __name__ == "__main__":
    main()
