# ALUCARD · intermediario de la página

Cloudflare Worker `alucard-publica` (https://alucard-publica.cuevak063.workers.dev). Guarda la llave de GitHub como
secreto y es lo único que escribe en el sitio: `alucard/existencias.js` y las imágenes `alucard/assets/ilus/n<clave>.webp`.
Quien publica (el libro de tienda o la página interna) solo usa la contraseña de la tienda.

| Ruta | Quién la usa | Qué hace |
|---|---|---|
| `GET /` | cualquiera | Responde «activo». |
| `GET /estado` | página interna | Lo publicado y su `sha`. |
| `POST /libro` | libro v21 (botón PUBLICAR EN LA PÁGINA) | Inventario completo en JSON corto; responde texto. `?forzar=1` publica aunque haya precios que cambian más de 30 %, existencias negativas o un libro más viejo que lo publicado. `?formato=json` responde JSON. |
| `POST /pagina` | página interna | Archivo armado por la página (`{x, sha}`); si el `sha` ya no es el publicado, responde 409. |
| `POST /imagen` | página interna | Imagen de producto nuevo (webp, jpg o png) como `n<clave>.webp`. |

Todas, menos `GET /`, piden el encabezado `X-Clave`. Una contraseña equivocada espera 1 segundo.

Secretos: `GITHUB_TOKEN` y `CLAVE_TIENDA` (ver `wrangler.toml`). Plan gratis de Cloudflare: 100,000 llamadas al día y
10 ms de cálculo por llamada; el inventario completo se procesa en unos 4 ms.

Para cambiar el código: Cloudflare › Workers & Pages › alucard-publica › Edit code, pegar `worker.js` y Deploy
(o `npx wrangler deploy` en esta carpeta). Las pruebas (Node, con GitHub simulado) van en el paquete técnico del
intermediario en la carpeta de Kevin.

Regla que hay que conservar en el catálogo: `alucard/index.html` debe seguir trayendo
`<script type="application/json" id="data">` y `const BASE_CORTE = "AAAA-MM-DD hh:mm"`; de ahí lee el intermediario
qué productos existen y sus precios base.
