# Mi Bodega — caja, inventario, fiado y cierre de caja

App instalable (PWA) para bodegas y mini mercados en Venezuela. Usa el mismo proyecto de Firebase que Cuentas de Ventas y Cuentas P2P (`cuentas-de-ventas-60c17`), pero sus datos van aparte, en `bodegaUsers/{uid}/...`.

## Publicar (una sola vez)
1. En GitHub (usuario `dixonfrdez-dev`) crea el repositorio **público** `mi-bodega`.
2. Sube **todos los archivos de la carpeta `mi-bodega-github`** a la raíz del repositorio. En esa carpeta los íconos ya van en la raíz.
3. Ve a Settings → Pages → Deploy from a branch → `main` / `(root)` → Save.
4. En Firebase → Firestore → Reglas, pega el archivo `firestore.rules`. Es el combinado de las 3 apps y está en `cuentas-p2p-pwa/firestore.rules`. Luego toca **Publicar**.
5. `dixonfrdez-dev.github.io` ya está en los dominios autorizados de Firebase Auth, así que no hay que hacer nada más ahí.
6. Abre https://dixonfrdez-dev.github.io/mi-bodega/ y entra con `dixonfrdez@gmail.com`. El dueño queda aprobado solo.
7. En 👑 Admin → «Ajustes de cobro» pon el precio por mes, cómo te pagan y tu WhatsApp. Mientras no pongas precio, al compartir la app no se anuncia ningún precio.

## Qué tiene
- **🧾 Caja**: busca o escanea el código y toca para agregar. Cambias la cantidad con − / +, y los productos por kilo aceptan decimales o «cuánto quiere en $ / Bs».
  - El pago se puede dividir entre Efectivo $, Efectivo Bs, Pago Móvil, Punto, Biopago, Transferencia y Zelle. Lo que falte puede quedar **fiado**.
  - Calcula el vuelto en $, en Bs o por Pago Móvil.
  - Cada venta descuenta del inventario y guarda el costo, para calcular la ganancia.
- **📦 Productos**: categoría, código de barras, costo y precio en $. El precio puede ir en **Bs fijo**. Se vende por unidad, kg o paquete. Lleva stock y stock mínimo, con la lista «⚠️ Por agotarse», y muestra el margen %. También tiene «📈 Subir precios X %» (todos o por categoría) y la reposición.
- **📒 Fiado**: muestra quién debe en $ y en Bs a la tasa de hoy. Registra abonos en cualquier método, guarda el historial y tiene «💬 Cobrar por WhatsApp».
- **📊 Reportes**: ganancia de hoy, la semana o el mes (venta − costo − gastos), cobros por método, lo que más se vende y los productos sin movimiento. Ahí también se anula una venta, y el inventario vuelve.
- **🧮 Cierre de caja**: totales por método, fiado dado, abonos y gastos. Calcula el efectivo esperado en $ y Bs (fondo + efectivo − vuelto − gastos en efectivo) y lo compara con lo contado para dar la diferencia. Se puede guardar como imagen, compartir o mandar por WhatsApp.
- **☰ Más**: nombre del negocio, tasa (BCV $, BCV €, paralelo o manual), compras y proveedores, gastos, respaldo (Excel, JSON y cargar JSON), compartir la app e instalar.
- **👑 Admin**: aprobar o bloquear usuarios, +1 mes, +3 meses, Quitar, 💝 Gratis siempre, 💲 Precio especial y Ajustes de cobro. Son 7 días gratis desde que apruebas a alguien. Si se vence, la persona solo puede ver sus datos y bajar el respaldo.
- Hay 5 estilos: 🏪 Bodega (el de siempre), 🌸 Rosa, 💜 Lila, 🎩 Marino y 🖤 Ejecutivo.

## Actualizar
Edita `~/workspace/mi-bodega-pwa` y copia los cambios a `~/workspace/mi-bodega-github` (ahí los íconos van en la raíz). Sube los archivos cambiados y aumenta `CACHE` en `sw.js` (`mi-bodega-v1` → `v2` …).

## Pruebas
`cd ~/workspace/mi-bodega-pwa && for t in tests/*.test.mjs; do node $t; done`

La prueba de pantalla (`ui.test.mjs`) usa jsdom: `mkdir -p /tmp/mbtest && cd /tmp/mbtest && npm i jsdom@24`.
