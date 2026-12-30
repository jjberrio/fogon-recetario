# Despliegue de Fogón en el VPS de Apetitop (`recetas.apetitop.com`)

Arquitectura limpia y sin dependencias externas:
- **Node.js 22 nativo + SQLite (`node:sqlite`)** — sin `npm install`, sin Docker, ~30 MB de RAM.
- Escucha **solo en `127.0.0.1:4100`** (no colisiona con `3000`, `4000`, `5678`, `8000`, `8080`, `8765`, `18789`, `19119`).
- **Usuario `desarrollo`** (no `root`) gestionado por `systemd`.
- **Caché local de imágenes** en `data/uploads/` para que las fotos de Instagram (Apify) nunca caduquen ni sean bloqueadas por CORS/CORP.
- **Proxy interno a n8n** por `http://127.0.0.1:5678/webhook/extraer-receta-fogon`.

---

## 1. Registro DNS en Cloudflare
En el panel DNS de `apetitop.com` en Cloudflare, crea un registro:
- **Tipo**: `A` (o `CNAME` apuntando a `n8n.apetitop.com`)
- **Nombre**: `recetas`
- **Contenido**: `31.220.84.105`
- **Proxy**: Activado (nube naranja, igual que `n8n.apetitop.com`)

---

## 2. Instalar en el VPS (por Tailscale SSH)
Conéctate como `desarrollo`:

```bash
ssh -o StrictHostKeyChecking=yes desarrollo@100.97.139.78
```

Clona el repo y prepara `.env`:

```bash
mkdir -p /home/desarrollo/proyectos
git clone https://github.com/jjberrio/fogon-recetario.git /home/desarrollo/proyectos/fogon
cd /home/desarrollo/proyectos/fogon
cp .env.example .env
chmod 600 .env
```

*(Comprueba `which node`; si estuviera en otra ruta distinta de `/usr/bin/node`, ajústalo en `deploy/fogon.service`.)*

---

## 3. Activar servicio `systemd`

```bash
sudo cp /home/desarrollo/proyectos/fogon/deploy/fogon.service /etc/systemd/system/fogon.service
sudo systemctl daemon-reload
sudo systemctl enable --now fogon
sudo systemctl status fogon --no-pager
curl -s http://127.0.0.1:4100/api/health
```

Deberías ver: `{"ok":true,"mode":"vps-shared",...}`.

---

## 4. Publicar con Caddy (`recetas.apetitop.com`)
Añade el bloque de `deploy/Caddyfile.snippet` al final de `/etc/caddy/Caddyfile`:

```bash
cat /home/desarrollo/proyectos/fogon/deploy/Caddyfile.snippet | sudo tee -a /etc/caddy/Caddyfile
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

En pocos segundos tendrás **`https://recetas.apetitop.com`** operativo con HTTPS.

---

## 5. Actualizar en el futuro (1 comando)

```bash
cd /home/desarrollo/proyectos/fogon && git pull && sudo systemctl restart fogon
```

## 6. Copia de seguridad
Toda la base de datos y las fotos están autocontenidas en:
`/home/desarrollo/proyectos/fogon/data/` (`fogon.db` + `uploads/`).
