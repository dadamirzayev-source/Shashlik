#!/usr/bin/env bash
# Установка и обновление Topspin на Ubuntu. Запуск:  sudo bash install.sh
set -euo pipefail

if [ "$(id -u)" != 0 ]; then echo "Запустите так: sudo bash install.sh"; exit 1; fi

SRC="$(cd "$(dirname "$0")" && pwd)"
DIR=/opt/topspin
PORT=3000

echo "=== Topspin: установка ==="

# 1. Node.js 20, если его нет или он старее 18
NEED_NODE=1
if command -v node >/dev/null 2>&1; then
  [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 18 ] && NEED_NODE=0
fi
if [ "$NEED_NODE" = 1 ]; then
  echo "--- Ставлю Node.js 20"
  apt-get update
  apt-get install -y ca-certificates curl gnupg
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y nodejs
fi
NODE="$(command -v node)"

# 2. Файлы программы (данные в $DIR/data не трогаются)
id topspin >/dev/null 2>&1 || useradd --system --home-dir "$DIR" --shell /usr/sbin/nologin topspin
mkdir -p "$DIR/data" "$DIR/public"
cp "$SRC/server.js" "$DIR/"
cp -r "$SRC"/public/. "$DIR/public/"
chown -R topspin:topspin "$DIR/data"
chmod 700 "$DIR/data"

# 3. Администратор
# повторный запуск — это обновление: ничего не спрашиваем.
# сбросить пароль администратора:  bash install.sh --admin
# сменить домен:                    bash install.sh --domain
CONF="$DIR/data/install.conf"
ASK_ADMIN=0; ASK_DOMAIN=0
for a in "$@"; do
  if [ "$a" = "--admin" ]; then ASK_ADMIN=1; fi
  if [ "$a" = "--domain" ]; then ASK_DOMAIN=1; fi
done
MAKE_ADMIN=n
if [ ! -f "$DIR/data/db.json" ] || [ "$ASK_ADMIN" = 1 ]; then MAKE_ADMIN=y; fi
if [[ "$MAKE_ADMIN" =~ ^[YyДд] ]]; then
  systemctl stop topspin 2>/dev/null || true
  while :; do
    read -rp "Логин администратора (латиницей, например admin): " ALOGIN
    read -rsp "Пароль администратора (минимум 6 символов): " APASS; echo
    if sudo -u topspin env TZ=Asia/Tashkent TOPSPIN_PASS="$APASS" "$NODE" "$DIR/server.js" adduser "$ALOGIN" admin "$ALOGIN"; then break; fi
  done
fi

# 4. Адрес: свой домен с HTTPS (рекомендуется) или просто IP
# старая установка без настроек: домен берём из Caddy, если он там есть
if [ ! -f "$CONF" ] && [ -f "$DIR/data/db.json" ] && [ "$ASK_DOMAIN" = 0 ]; then
  OLD="$(grep -A1 -s '^# topspin' /etc/caddy/Caddyfile | tail -n1 | awk '{print $1}')" || OLD=""
  echo "DOMAIN=$OLD" > "$CONF"; chown topspin:topspin "$CONF" 2>/dev/null || true
fi
if [ -f "$CONF" ] && [ "$ASK_DOMAIN" = 0 ]; then
  DOMAIN="$(grep -s '^DOMAIN=' "$CONF" | cut -d= -f2-)" || DOMAIN=""
else
  echo
  echo "Если у вас есть домен, направленный на этот сервер (A-запись), введите его — будет HTTPS."
  read -rp "Домен (например topspin.mysite.uz), Enter — без домена: " DOMAIN
  echo "DOMAIN=$DOMAIN" > "$CONF"
  chown topspin:topspin "$CONF" 2>/dev/null || true
fi

# свободный порт: если нужный занят другой программой, берём следующий
port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
free_port() {
  local p=$1
  systemctl stop topspin 2>/dev/null || true
  while port_busy "$p"; do p=$((p+1)); done
  echo "$p"
}
if [ -n "$DOMAIN" ]; then
  HOST=127.0.0.1; LPORT=$(free_port 3000); PORT=$LPORT
else
  HOST=0.0.0.0; LPORT=$(free_port 8080)
fi
echo "--- Порт приложения: $LPORT"

cat > /etc/systemd/system/topspin.service <<EOF
[Unit]
Description=Topspin - учёт шашлыка
After=network.target

[Service]
User=topspin
WorkingDirectory=$DIR
Environment=TZ=Asia/Tashkent
Environment=HOST=$HOST
Environment=PORT=$LPORT
ExecStart=$NODE $DIR/server.js
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=$DIR/data
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable topspin >/dev/null
systemctl restart topspin

if [ -n "$DOMAIN" ]; then
  if ! command -v caddy >/dev/null 2>&1; then
    echo "--- Ставлю Caddy (HTTPS-сертификат получит сам)"
    apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl gnupg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
    apt-get update
    apt-get install -y caddy
  fi
  if ! grep -q "# topspin" /etc/caddy/Caddyfile 2>/dev/null; then
    cp /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.bak.$(date +%s)" 2>/dev/null || true
    cat >> /etc/caddy/Caddyfile <<EOF

# topspin
$DOMAIN {
	encode gzip
	reverse_proxy 127.0.0.1:$PORT
}
EOF
  fi
  systemctl reload caddy || systemctl restart caddy
  if command -v ufw >/dev/null && ufw status | grep -q active; then ufw allow 80/tcp; ufw allow 443/tcp; fi
  URL="https://$DOMAIN"
else
  if command -v ufw >/dev/null && ufw status | grep -q active; then ufw allow "$LPORT"/tcp; fi
  IP="$(curl -fsS4 --max-time 5 https://api.ipify.org 2>/dev/null || hostname -I | awk '{print $1}')"
  URL="http://$IP:$LPORT"
fi

sleep 3
if systemctl is-active --quiet topspin; then
  echo
  echo "=== Готово! Откройте на iPhone в Safari: $URL"
  echo "Затем «Поделиться» → «На экран „Домой“» — появится значок Topspin."
else
  echo "Сервис не запустился. Последние строки журнала:"
  journalctl -u topspin -n 25 --no-pager
  exit 1
fi
