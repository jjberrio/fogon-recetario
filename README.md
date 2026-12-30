# Fogón — Recetario Compartido, Planificación, Lista de la Compra y Thermomix TM5

Aplicación web moderna, visual (estilo revista gastronómica / Pinterest) y *mobile-first* para recopilar recetas de Instagram, YouTube y la web, compartirlas con familia y amigos desde tu propio VPS, planificar comidas personales, generar la lista de la compra en sistema métrico (`g`, `ml`, `ud`) y cocinar paso a paso (tradicional o **Thermomix TM5**).

## Arquitectura compartida (VPS + Offline/GitHub Pages)

El mismo `index.html` se adapta automáticamente al entorno donde se abre:

- **En tu VPS (`https://recetas.apetitop.com`)**:
  - **Recetas compartidas** en una base de datos **SQLite** (`data/fogon.db`) mediante un servidor **Node.js 22 nativo sin dependencias externas** (`server.mjs`, ~30 MB de RAM).
  - **Caché local de fotos (`/uploads/`)**: al guardar o importar una receta (por ejemplo desde Instagram vía Apify), el servidor descarga y almacena la imagen localmente para que nunca caduque ni la bloquee la política `CORP` de Instagram. También permite subir fotos directamente desde la cámara del móvil.
  - **Planificación, lista de la compra y despensa personales**: cada persona mantiene su propio plan mensual, lista de la compra y despensa en su navegador (`localStorage`), sin pisar los del resto de la familia.
  - **Proxy interno a n8n**: conecta por `127.0.0.1:5678` sin problemas de CORS.
  - **PIN de edición opcional**: por defecto acceso abierto mediante enlace (`FOGON_EDIT_PIN=` vacío en `.env`).
- **En estático / GitHub Pages**: funciona igualmente al 100% en modo local con `localStorage`.

## Archivos del proyecto

- **`index.html`**: Frontend completo en un único archivo (HTML5 + CSS + JS vanilla + Tailwind CDN). Diseño fotográfico tipo muro Pinterest (*masonry*), Hero Spotlight, búsqueda/filtros minimalistas y etiquetas desplegables.
- **`server.mjs`** + **`package.json`** + **`.env.example`**: Servidor backend Node.js 22 puro (`node:http` + `node:sqlite`) con API REST (`/api/recipes`, `/api/upload-image`, `/api/extract`, `/api/ping-n8n`, `/api/health`).
- **`deploy/`**: Archivos listos para el VPS de Apetitop:
  - `deploy/DEPLOY_VPS.md`: Guía paso a paso (Cloudflare DNS, Tailscale SSH, `systemd`, Caddy).
  - `deploy/fogon.service`: Unidad `systemd` endurecida bajo usuario `desarrollo` en `127.0.0.1:4100`.
  - `deploy/Caddyfile.snippet`: Bloque reverse proxy para `recetas.apetitop.com`.
- **`n8n-extraer-receta-fogon.json`**: Flujo de n8n v3.0 listo para importar (*Menú `...` → Import from File*). Usa **Apify (`apify/instagram-scraper`)** para Reels/posts de Instagram + **Google Gemini (`models/gemini-3.5-flash-lite`)** con *Structured Output Parser* y *Auto-Fix*, devolviendo la receta en sistema métrico y su adaptación a **Thermomix TM5**.

## Despliegue rápido en VPS

Consulta la guía completa en [`deploy/DEPLOY_VPS.md`](deploy/DEPLOY_VPS.md). Resumen:

```bash
git clone https://github.com/jjberrio/fogon-recetario.git /home/desarrollo/proyectos/fogon
cd /home/desarrollo/proyectos/fogon
cp .env.example .env && chmod 600 .env
sudo cp deploy/fogon.service /etc/systemd/system/fogon.service
sudo systemctl daemon-reload && sudo systemctl enable --now fogon
cat deploy/Caddyfile.snippet | sudo tee -a /etc/caddy/Caddyfile
sudo caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy
```

## Atajo de iPhone (Compartir desde Instagram)

En la app **Atajos** de iOS, crea un atajo con *Mostrar en la hoja para compartir* (URLs y Texto):
1. **Codificar URL** → Entrada del atajo
2. **Abrir URL** → `https://recetas.apetitop.com/?importar=[URL codificada]`

Al pulsar *Compartir → Fogón* en un Reel de Instagram, la app se abre, extrae la receta automáticamente con Apify + Gemini + TM5 y la deja lista para guardar en el recetario compartido.
