# Fogón — Recetario, Planificación, Lista de la Compra y Thermomix TM5

Aplicación web completa en un único archivo (`index.html`) para guardar recetas extraídas de Instagram, YouTube y la web, planificar comidas, generar automáticamente la lista de la compra agrupada por tiendas en sistema métrico (`g`, `ml`, `ud`) y cocinar paso a paso (en modo tradicional o **Thermomix TM5**).

## Archivos del proyecto

- **`index.html`**: Aplicación web autocontenida (HTML5 + CSS + JavaScript vanilla + Tailwind CSS vía CDN). Ábrela directamente en cualquier navegador de móvil u ordenador. Todos los datos se guardan en `localStorage` (`fogon_recetario_v3`) con exportación/importación de copias de seguridad `.json`.
- **`n8n-extraer-receta-fogon.json`**: Flujo de n8n listo para importar (*Menú `...` → Import from File*). Usa **Google Gemini (`models/gemini-3.5-flash-lite`)** + *Structured Output Parser* con *Auto-Fix* para extraer recetas desde URLs o texto pegado y generar automáticamente su adaptación a **Thermomix TM5**.

## Webhook configurado

- URL de producción preconfigurada en `index.html`:
  `https://n8n.apetitop.com/webhook/extraer-receta-fogon`
- Soporta tres modos en el mismo endpoint:
  1. `{"ping": true}` → comprobación de conexión desde **Ajustes (⚙)**.
  2. `{"url": "...", "texto_opcional": "..."}` → extracción completa + adaptación TM5.
  3. `{"modo": "adaptar_tm5", "receta": {...}}` → adaptación bajo demanda de una receta ya guardada.

## Funcionalidades principales

- **Galería fotográfica `4:5`** + portada destacada (*Próxima en el fogón*) y selector de vista (*Galería / Fichas*).
- **Escalado dinámico de raciones** y aviso automático de capacidad del vaso (`2,2 L`) en **Thermomix TM5**.
- **Modo Cocina (*hands-free*)** con diales gigantes TM5 (`Tiempo`, `Temp.`, `Velocidad / ↺ Giro izq.`), temporizadores múltiples con aviso sonoro y bloqueo de apagado de pantalla (*Wake Lock*).
- **Lista de la compra agregada**: suma automáticamente ingredientes comunes entre recetas planificadas, agrupa por 7 categorías de tienda, cruza con tu **Despensa** y permite copiar para WhatsApp o Notas.
