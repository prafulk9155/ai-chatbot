#!/usr/bin/env bash
# Install / update ai-chatbot on a server that runs Docker Compose in /opt/micro with MariaDB (service "mysql") and Caddy.
# Safe to re-run: keeps existing secrets, pulls the newest image, restarts.
#
#   docker run --rm ghcr.io/prafulk9155/ai-chatbot:latest cat /app/deploy/install.sh | sudo bash
#
set -euo pipefail
IMAGE=${IMAGE:-ghcr.io/prafulk9155/ai-chatbot:latest}
IP=${IP:-$(curl -fsS https://api.ipify.org)}   # public IP of this server; or set CHAT_HOST=chat.your-domain.com
HOST=${CHAT_HOST:-chat.$(echo "$IP" | tr . -).sslip.io}
cd /opt/micro
ENVF=chatbot.env

docker pull -q "$IMAGE" >/dev/null

# 1) database + user (only the first time)
if ! grep -q '^DB_PASSWORD=' "$ENVF" 2>/dev/null; then
  DBPASS=$(openssl rand -hex 18)
  docker compose exec -T mysql sh -c 'mariadb -uroot -p"$MARIADB_ROOT_PASSWORD"' <<SQL
CREATE DATABASE IF NOT EXISTS ai_chatbot CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS 'chatbot'@'%' IDENTIFIED BY '$DBPASS';
ALTER USER 'chatbot'@'%' IDENTIFIED BY '$DBPASS';
GRANT ALL PRIVILEGES ON ai_chatbot.* TO 'chatbot'@'%';
FLUSH PRIVILEGES;
SQL
  umask 077
  cat > "$ENVF" <<EOF
NODE_ENV=production
PORT=8080
PUBLIC_URL=https://$HOST
ADMIN_TOKEN=$(openssl rand -hex 32)
DB_HOST=mysql
DB_PORT=3306
DB_USER=chatbot
DB_PASSWORD=$DBPASS
DB_NAME=ai_chatbot
LLM_PROVIDERS=cerebras
CEREBRAS_API_KEY=
EOF
  umask 022
  echo "Created database ai_chatbot and $ENVF"
fi

# 2) LLM key (asks only if empty; press Enter to skip and add later)
if grep -q '^CEREBRAS_API_KEY=$' "$ENVF"; then
  if [ -t 0 ] || [ -r /dev/tty ]; then
    read -rsp "Paste your Cerebras API key (csk-..., Enter to skip): " KEY < /dev/tty || KEY=""; echo
    [ -n "$KEY" ] && sed -i "s|^CEREBRAS_API_KEY=.*|CEREBRAS_API_KEY=$KEY|" "$ENVF"
  fi
fi

# 3) compose service
cat > docker-compose.chatbot.yml <<YML
services:
  chatbot:
    image: $IMAGE
    restart: unless-stopped
    env_file: ./$ENVF
    depends_on:
      mysql:
        condition: service_healthy
    mem_limit: 128m
YML
grep -q 'docker-compose.chatbot.yml' .env || sed -i 's#^COMPOSE_FILE=\(.*\)#COMPOSE_FILE=\1:docker-compose.chatbot.yml#' .env

# 4) HTTPS site in Caddy (streaming needs flush_interval -1, no gzip)
grep -q "^$HOST " Caddyfile || printf '\n%s {\n  reverse_proxy chatbot:8080 {\n    flush_interval -1\n  }\n}\n' "$HOST" >> Caddyfile

docker compose up -d chatbot
docker compose restart caddy >/dev/null
for i in $(seq 1 40); do curl -fsS "https://$HOST/health" >/dev/null 2>&1 && break; sleep 3; done
echo
echo "Chatbot   : https://$HOST        health: $(curl -fsS https://$HOST/health || echo FAIL)"
echo "Admin page: https://$HOST/admin   (token: sudo grep ADMIN_TOKEN /opt/micro/$ENVF)"
grep -q '^CEREBRAS_API_KEY=$' "$ENVF" && echo "!! No LLM key yet: sudo nano /opt/micro/$ENVF  (CEREBRAS_API_KEY=...) then: cd /opt/micro && sudo docker compose up -d chatbot"
exit 0
