#!/usr/bin/env bash
set -euo pipefail

APP_DIR="/home/desarrollo/proyectos/fogon"
SERVICE_NAME="fogon"
CADDYFILE="/etc/caddy/Caddyfile"
DOMAIN="recetas.apetitop.com"

echo "==> 1. Verificando Node.js 22..."
NODE_BIN="$(command -v node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "ERROR: No se encontró 'node' en PATH." >&2
  exit 1
fi
NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
echo "    Detectado: $NODE_BIN (v$("$NODE_BIN" -p 'process.versions.node'))"
if (( NODE_MAJOR < 22 )); then
  echo "ERROR: Se requiere Node.js 22+ para node:sqlite nativo." >&2
  exit 1
fi

echo "==> 2. Preparando configuración (.env) y directorio de datos..."
cd "$APP_DIR"
mkdir -p "$APP_DIR/data/uploads"
if [[ ! -f "$APP_DIR/.env" ]]; then
  cp "$APP_DIR/.env.example" "$APP_DIR/.env"
  chmod 600 "$APP_DIR/.env"
  echo "    Creado .env desde .env.example (permisos 600)."
else
  echo "    .env ya existe; se conserva sin cambios."
fi

echo "==> 3. Instalando servicio systemd ($SERVICE_NAME)..."
TMP_UNIT="$(mktemp)"
sed "s|^ExecStart=/usr/bin/node |ExecStart=${NODE_BIN} |" "$APP_DIR/deploy/fogon.service" > "$TMP_UNIT"
sudo cp "$TMP_UNIT" "/etc/systemd/system/${SERVICE_NAME}.service"
rm -f "$TMP_UNIT"
sudo systemctl daemon-reload
sudo systemctl enable "$SERVICE_NAME"
sudo systemctl restart "$SERVICE_NAME"

echo "==> 4. Verificando respuesta local en 127.0.0.1:4100..."
sleep 2
if ! HEALTH="$(curl -fsS http://127.0.0.1:4100/api/health)"; then
  echo "ERROR: Fogón no respondió en 127.0.0.1:4100. Últimos logs:" >&2
  sudo journalctl -u "$SERVICE_NAME" -n 20 --no-pager >&2
  exit 1
fi
echo "    Health: $HEALTH"

echo "==> 5. Configurando Caddy para ${DOMAIN}..."
if sudo grep -q "${DOMAIN}" "$CADDYFILE"; then
  echo "    ${DOMAIN} ya está presente en ${CADDYFILE}; no se duplica."
else
  printf '\n' | sudo tee -a "$CADDYFILE" >/dev/null
  cat "$APP_DIR/deploy/Caddyfile.snippet" | sudo tee -a "$CADDYFILE" >/dev/null
  echo "    Bloque añadido a ${CADDYFILE}."
fi

sudo caddy validate --config "$CADDYFILE"
sudo systemctl reload caddy

echo ""
echo "¡Fogón instalado y activo en https://${DOMAIN}!"
echo "Para futuras actualizaciones ejecuta:"
echo "  cd ${APP_DIR} && ./deploy/update.sh"
