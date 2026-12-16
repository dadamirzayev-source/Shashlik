# Topspin — учёт шашлыка

Веб-приложение для шашлычной: виды шашлыка и цены, приём заказов с количеством и комментарием, отметка «Выдан» и отчёт за день. Работает на iPhone, его можно добавить на экран «Домой».

## Установка на сервер (Ubuntu)

```
git clone https://github.com/dadamirzayev-source/shashlik && cd shashlik && sudo bash install.sh
```

Скрипт поставит Node.js, создаст администратора и запустит приложение как службу. Если указать домен, он поставит Caddy с HTTPS. Без домена приложение работает на `http://IP:8080`.

## Обновление

```
cd ~/shashlik && git pull && sudo bash install.sh
```

Обновление ничего не спрашивает. Сбросить пароль администратора: `sudo bash install.sh --admin`, сменить домен: `sudo bash install.sh --domain`.

Заказы и настройки при обновлении сохраняются. Они лежат в `/opt/topspin/data`, там же ежедневные резервные копии за 30 дней.

## Полезное

- Журнал: `journalctl -u topspin -n 50`
- Перезапуск: `systemctl restart topspin`
- Забыли пароль администратора: `sudo bash install.sh --admin`.
