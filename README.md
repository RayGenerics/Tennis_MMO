# Tennis MMO — Proyecto Netlify Server (Paso 1)

Base de proyecto lista para ejecutar **Tennis MMO** con servidor autoritativo WebSocket en **Netlify Server** (sin Netrosetta ni PeerJS) y preparada para conectar **Netlify Database (PostgreSQL)**.

## Estructura
- `public/index.html` — Cliente Pixi.js v7.4.2 (horizontal, controles PokeMMO, cero bots, `NetAdapter` conectado a `/ws` con reconexión automática).
- `netlify/server/index.mjs` — Servidor autoritativo Node.js + `ws`:
  - Sincronización en tiempo real de jugadores reales en la **Plaza Central** (`plaza_state`).
  - Validación de velocidad máxima y colisiones en el servidor (anti-teletransporte / anti-speedhack).
  - Cola de emparejamiento PvP (`queue` / `leave_queue`) por superficie: `clay`, `grass`, `hard`.
  - Simulación autoritativa 1v1 en servidor (pelota, botes, OUT, marcador y verificación de radio de golpe contra *auto-hit*).
  - Cierre limpio en `onShutdown` con código `1012` para reconexión instantánea en despliegues o *scale-to-zero*.
- `db/schema.sql` — Esquema PostgreSQL listo para **Netlify Database**.
- `netlify.toml` — Configuración de publicación (`public/`) y `NODE_VERSION = "24"`.
- `package.json` — Dependencias (`ws`, `@netlify/server`, `javascript-obfuscator`).

## Requisitos
- **Node.js 24+**
- **Netlify CLI 27.17.0+** (para desarrollo local y deploy)

## Cómo probar en local
```bash
npm install
npm run start
# O con emulación completa de Netlify:
npm run dev
```
En `http://localhost:3000` (o el puerto que imprima `netlify dev`), abre dos pestañas para ver a ambos jugadores reales caminar en la Plaza Central y entrar a la misma superficie (`clay`, `grass` o `hard`) para jugar un partido PvP autoritativo.

## Cómo desplegar en Netlify
> Recuerda: Netlify Server requiere desplegar como proyecto (GitHub o Netlify CLI), no arrastrando el HTML en Netlify Drop.

```bash
npm install -g netlify-cli@latest
netlify login
netlify init
netlify deploy --prod
```

## Próximos pasos (Hoja de ruta)
1. **Hecho:** Estructura Netlify + WebSocket `/ws` + Plaza Central real + PvP autoritativo básico.
2. **Siguiente (Paso 2):** Habilitar **Netlify Database** (`netlify database enable`), aplicar `db/schema.sql` y conectar registro/login con contraseñas cifradas (`bcrypt`/`argon2`) + sesiones firmadas (`HttpOnly`).
3. **Paso 3:** Middleware `requireAdmin` en servidor para proteger los comandos del Admin Panel y persistir ELO/monedas/raquetas en Postgres.
4. **Paso 4:** Ofuscación automática de `public/index.html` con `javascript-obfuscator` en `npm run build`.
