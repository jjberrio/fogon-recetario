#!/usr/bin/env bash
set -euo pipefail

APP_DIR="/home/desarrollo/proyectos/fogon"
SERVICE_NAME="fogon"

cd "$APP_DIR"
echo "==> Descargando últimos cambios desde GitHub (main)..."
git pull --ff-only origin main

echo "==> Reiniciando servicio ${SERVICE_NAME}..."
sudo systemctl restart "$SERVICE_NAME"
sleep 1

echo "==> Comprobando estado..."
curl -fsS http://127.0.0.1:4100/api/health
echo ""
echo "==> Último commit activo: $(git log -1 --oneline)"
