# crossup-shopify-connector

Integrá tu tienda Shopify con [CrossUp](https://crossup.ai) por tu cuenta, sin
la app: esta plantilla trae el conector que carga tu catálogo y tus órdenes, y
el snippet del tema que muestra las recomendaciones y ata cada venta.

| Mitad | Qué hace | Dónde corre |
|---|---|---|
| Conector (`src/`) | Lee colecciones, productos, variantes, stock y órdenes de Shopify y los manda a CrossUp | Vercel, con dos crons y, si querés, webhooks; o cualquier servidor con Bun o Node |
| Snippet (`theme/snippets/`) | Pide la recomendación, la muestra, agrega al carrito y avisa cada señal | Tu tema |

La guía con capturas y el porqué de cada paso:
[docs.crossup.ai · Tu tienda Shopify](https://docs.crossup.ai/es/conectores/tienda-shopify).

## Cómo llega tu catálogo a CrossUp

**Una vez, al conectar: la carga inicial.** El catálogo entero y las órdenes
del último año, en un solo paso ([5 · La carga inicial](#5--la-carga-inicial-una-vez)).
Con las órdenes, CrossUp sabe desde el primer día qué se compra con qué.

**Después, una de tres formas:**

| Forma | Cómo se prende | Cuánto tarda un cambio | Qué corre |
|---|---|---|---|
| A mano | Nada: corrés `bun run snapshot -- --send` y `bun run orders -- --send` cuando quieras | Hasta que lo corras | Nada solo |
| Programada | Desplegar en Vercel ([4](#4--que-corra-solo-en-vercel)) | Hasta una hora | Cada hora, los productos que cambiaron y las órdenes; cada día, el catálogo entero |
| En tiempo real | `SHOPIFY_WEBHOOKS=on` ([7](#7--tiempo-real-con-webhooks-opcional)) | Segundos | Los avisos de Shopify, con las dos corridas programadas de red |

## Lo que vas a necesitar

- Una cuenta en el admin de CrossUp.
- Ser dueño de la organización de Shopify de tu tienda, o tener el rol
  **App developer** en ella.
- [Bun](https://bun.sh) 1.3 o más nuevo, para probar en tu máquina.
- Un team de Vercel **Pro**, si querés que corra solo: en Hobby, Vercel sólo
  deja crons diarios y rechaza el deploy por el de cada hora.

## 1 · CrossUp: tu conexión y tus claves

1. En el admin, **Integración directa**: dá de alta tu tienda. Te queda el
   `connection_id` (`cn_…`).
2. En el paso 3, **Emitir token del conector**: la clave `cct_…` se ve una sola
   vez. Va en `CROSSUP_CONNECTOR_TOKEN`.
3. En **API & agentes → Tu clave pública**, sumá tus dominios (el de tu tienda y
   `tu-tienda.myshopify.com`) y generá la clave de storefront (`spk_…`). Es
   pública: va en el tema.

## 2 · Shopify: la app de tu organización

El conector lee tu tienda con la Admin API, con un token que pide por *client
credentials*. Ese camino sólo funciona si la app y la tienda son de la misma
organización: por eso la app es tuya, no de CrossUp.

1. En el Dev Dashboard de Shopify, creá una app.
2. Scopes: `read_products`, `read_inventory`, `read_locations` y `read_orders`.
   Sumá `read_all_orders` para traer órdenes de hace más de 60 días.
3. Instalala en tu tienda.
4. Copiá el **client ID** y la **clave secreta**: van en `SHOPIFY_CLIENT_ID` y
   `SHOPIFY_CLIENT_SECRET`.

Para los descuentos de las ofertas (opcional, sección 8) sumá `write_discounts`.

Ningún scope es de clientes. Las consultas no piden nombre, mail, teléfono,
dirección, notas ni IP de nadie, y un test lo verifica (`test/queries.test.ts`).

## 3 · Probalo en tu máquina

```bash
bun install
cp .env.example .env                      # completá las variables
bun run inspect                           # token, tienda y totales
bun run initial                           # la carga inicial en seco: lee, mapea y valida
```

Sin `--send` no se manda nada. Lo que se imprime son conteos, nunca una orden.
Para mandar, seguí en [5 · La carga inicial](#5--la-carga-inicial-una-vez).

## 4 · Que corra solo, en Vercel

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2FAppeironGlobalSolutions%2Fcrossup-shopify-connector&project-name=crossup-shopify-connector&repository-name=crossup-shopify-connector&env=SHOPIFY_SHOP,SHOPIFY_CLIENT_ID,SHOPIFY_CLIENT_SECRET,CROSSUP_CONNECTION_ID,CROSSUP_CONNECTOR_TOKEN,CRON_SECRET&envDescription=Tu%20tienda%2C%20tu%20app%20de%20Shopify%20y%20tu%20conexi%C3%B3n%20de%20CrossUp&envLink=https%3A%2F%2Fgithub.com%2FAppeironGlobalSolutions%2Fcrossup-shopify-connector%23variables)

El botón copia este repo a tu GitHub, te pide las seis variables obligatorias y
lo despliega. `CRON_SECRET` es cualquier texto largo al azar, por ejemplo la
salida de `openssl rand -hex 32`.

A mano es lo mismo:

1. Importá este repo en Vercel. `vercel.json` ya dice cómo se instala y se
   arma: no hay que tocar nada más.
2. En **Settings → Environment Variables**, cargá en **Production** las
   [variables](#variables), con `CRON_SECRET` incluida.
3. Deployá. Quedan dos crons:

| Cron | Cuándo | Qué hace |
|---|---|---|
| `/api/cron/sync` | Cada hora, en el minuto 17 | Los productos que cambiaron en las últimas dos horas (con variantes y stock) y las órdenes actualizadas desde ayer |
| `/api/cron/snapshot` | Todos los días a las 06:47 UTC | El catálogo entero; da de baja lo que borraste en Shopify |

El cron de cada hora pide un team **Pro**: en Hobby, Vercel rechaza el deploy
(«Hobby accounts are limited to daily cron jobs»).

Después del deploy falta un paso, una sola vez: la carga inicial. Los crons y
`/api/setup` contestan 401 sin el `Bearer` de `CRON_SECRET`; el receptor de
webhooks, 401 sin la firma de Shopify; cualquier otra ruta da 404.

## 5 · La carga inicial, una vez

El catálogo entero, las órdenes del último año y, si prendiste los webhooks,
los avisos de Shopify. Desde tu máquina, sin tope de tiempo:

```bash
bun run initial -- --send
```

O en el deploy, con la misma `CRON_SECRET` de los crons:

```bash
curl -X POST -H "Authorization: Bearer $CRON_SECRET" \
  https://<tu-proyecto>.vercel.app/api/setup
```

| Parte | Qué hace |
|---|---|
| `catalog` | El catálogo entero por snapshot: categorías, ítems, variantes y stock |
| `orders` | Las órdenes creadas en el último año, por `observe`. Más de 60 días pide `read_all_orders` |
| `webhooks` | Con `SHOPIFY_WEBHOOKS=on`, registra los avisos; si no, no hace nada |

- **Por partes:** `--parts=catalog,orders` o `?parts=orders&since=2026-01-01`.
  La ruta tiene 300 segundos: si tu tienda no entra, corré las partes por
  separado o usá tu máquina.
- **Repetirla no rompe nada:** el snapshot deja el catálogo igual al de
  Shopify, y lo que ya estaba vuelve como «sin cambios».
- **Si una parte falla,** las que siguen no corren: arreglalo y volvé a correr
  esa parte. Los avisos no frenan la carga: si no se registran, lo hace la
  corrida de cada hora.
- **Después, solo:** las corridas programadas mantienen el catálogo al día; con
  webhooks, en segundos.

## 6 · El snippet en tu tema

1. **Tienda online → Temas → Duplicar**: trabajá sobre la copia.
2. **Editar código → Snippets → Agregar un snippet nuevo**
   `crossup-recommendations`, y pegá `theme/snippets/crossup-recommendations.liquid`.
3. En el editor del tema, un bloque **Liquid personalizado** en la plantilla de
   producto y otro en la del carrito:

```liquid
{% render 'crossup-recommendations', surface: 'pdp', key: 'spk_…', connection: 'cn_…' %}
{% render 'crossup-recommendations', surface: 'carousel', key: 'spk_…', connection: 'cn_…' %}
```

Opcionales: `title`, `button`, `limit`, `after_add`, `mode`, `badge`,
`badge_logo` (un logo en lugar del texto de `badge`, para una vista previa),
`base_url` y `sdk_url`. El snippet carga `@crossup/storefront` desde jsDelivr e
inserta los textos como texto, nunca como HTML.

- **Después de agregar** (`after_add`): `drawer`, por defecto, abre el carrito
  lateral del tema si lo conoce (hoy, Hyper) y, si no, va al carrito. También
  `cart`, `reload` o `none`, que sólo dispara el evento `crossup:added`.
- **El carrito:** lo que ya está en el carrito no se recomienda nunca, y lo que
  se agrega sale de las recomendaciones.

- **Los ids:** la API de CrossUp habla en sus propios ids. El snippet traduce
  el producto y las líneas del carrito con el id de Shopify, que es el mismo que
  manda el conector. No hay nada que configurar.
- **Lo que muestra:** sólo productos que se pueden comprar, con su precio y su
  precio de antes si están en oferta.
- **Privacidad:** no lee datos del comprador. Si no aceptó las cookies de
  análisis (la [API de privacidad de Shopify](https://shopify.dev/docs/api/customer-privacy)),
  muestra las recomendaciones pero no manda señales ni guarda nada en su
  navegador.

### Los momentos, con una sola línea

En `theme.liquid`, antes de `</body>`:

```liquid
{% render 'crossup-recommendations', moments: 'pdp,cart,carousel', key: 'spk_…', connection: 'cn_…' %}
```

- **Ficha (`pdp`):** una lista en la caja de compra («¡No te lo pierdas!»), con
  «Ver N más». Si el producto tiene variantes, el «+» deja elegir. Si el producto
  tiene una promo por cantidad, arriba de los botones de compra van sus packs. Ver
  [Promos por cantidad](#promos-por-cantidad).
- **Al agregar (`cart`):** un popup con lo que sumó y tarjetas con variantes y
  cantidad. El carrito lateral del tema espera y se abre al cerrarlo.
- **Carrito (`carousel`):** en el carrito lateral, en el lugar de sus
  recomendaciones, y en la página del carrito, después del formulario.
- **Home (`home`):** los combos de la tienda en una sección propia de la página
  de inicio. Ver [Combos de la home](#combos-de-la-home).
- **Señales:** impresión, click, `add_to_cart` con el token del carrito,
  `dismiss` si cierra el popup sin tomar nada y `checkout_started` al ir a pagar.
- **Otro tema:** los valores por defecto son los de Hyper. Indicá `pdp_anchor`,
  `drawer`, `drawer_anchor`, `cart_anchor` y `added_event`. Los colores, la letra
  y los botones salen del tema.
- **El checkout:** Shopify sólo deja agregar cosas adentro del checkout en Plus.
  La página de gracias necesita una extensión de checkout, que esta plantilla
  todavía no trae.

### Combos

Los combos se ven como en Tiendanube: una imagen de vista previa y, al tocarla,
un popup con los productos. Si la ficha o el popup reciben un combo de CrossUp
(los que la tienda arma en el panel), el snippet lo dibuja en vez de la lista:

- **La imagen:** la que la tienda generó con IA o subió en el panel de CrossUp,
  en el recorte de cada lugar: 4:5 en la tarjeta de la home y en el popup, 16:9
  en el popup en el celular, 2:1 en la ficha y 3:2 en la ficha en el celular. Si
  el combo no tiene imagen, o no carga, van las fotos de sus productos. Un GIF
  se muestra salvo que el comprador haya pedido menos movimiento.
- **Ficha:** una tarjeta en la caja de compra con la imagen, las fotos de los
  productos, «Combo sugerido · N productos», el título del combo y el total.
- **Al agregar:** si CrossUp responde con un combo, el popup del combo se abre
  solo, con lo que acaba de sumar arriba y marcado «En tu carrito». El carrito
  lateral del tema espera y se abre al cerrarlo.
- **El popup:** la imagen a la izquierda (arriba en el celular), el título y la
  bajada del combo, y cada producto con su foto, su precio, un botón para sacarlo
  o volver a sumarlo y, si tiene variantes, «Elegí opciones» con sus atributos
  («Tamaños: 20cm, 24cm»). El de la ficha va primero, con la variante elegida en
  el formulario del tema. Mientras falte elegir una variante, el botón dice
  «Elegí las variantes», y con menos de dos productos no hay combo.
- **El botón** agrega todo lo elegido en un solo pedido al carrito. Lo que ya
  está en el carrito no se vuelve a agregar.
- **El descuento del combo se muestra sólo si Shopify lo aplica.** Con los
  descuentos prendidos (sección 8), la API trae el del combo cuando la tienda
  lo aplica, y el total sale con el tramo que alcanza y el precio de antes
  tachado. Un descuento fijo dice «10% off»; uno escalonado, «Hasta 15% off» y
  sus tramos («5% off con 2 · 15% off con los 3») en la tarjeta, la ficha y el
  popup. En modo `code`, al agregar el combo el snippet pide un código de un
  solo uso para ese carrito y lo suma a los códigos que ya tenga. Si el canje
  falla, lo agregado queda igual, sin descuento. Si la API no trae descuento,
  el total es lo que se suma al carrito, con el precio de cada producto.
- **Señales:** una impresión por combo, un `add_to_cart` por producto (todos en
  el mismo envío) y `dismiss` con «No, gracias». El popup que se abre solo al
  agregar también manda `dismiss` si lo cierran sin tomarlo; en la ficha y en la
  home, cerrarlo no manda nada.
- **Textos:** el título, la bajada y el botón que la tienda escribió en el panel
  tienen prioridad. Si no vienen, `combo_title`, `combo_popup_title` y
  `combo_button`. También `combo_label` («Combo sugerido») y `combo_close`
  («No, gracias»).

### Promos por cantidad

Si la tienda tiene una promo por cantidad en el panel de CrossUp («llevá 3,
pagá 2», «llevá 2 con 10 %») y Shopify la aplica, la ficha de ese producto
muestra sus packs arriba de los botones de compra (ADR 0032):

- **Las filas:** la unidad suelta y un pack por tramo, con el total, el precio de
  antes tachado y cuánto se ahorra. El pack que la tienda marcó como recomendado
  viene elegido.
- **Los montos** salen del precio de la variante elegida en el formulario del
  tema, con la regla del tramo: el porcentaje sobre cada unidad, o las unidades
  que se pagan. Si el comprador cambia la variante, cambian.
- **El botón** dice cuánto se paga por el pack elegido («Agregar al carrito ·
  $29.500») y agrega sus unidades de esa variante. Si el pack tiene
  descuento, el snippet pide un código de un solo uso para ese carrito y ese
  producto y lo suma a los códigos que ya tenga. Si el canje falla, lo agregado
  queda igual, sin descuento.
- **Gana el combo:** si la ficha tiene un combo, la promo no se muestra, como en
  Tiendanube. Sin combo, la promo y la lista de la ficha conviven.
- **Sólo en modo `code`:** una promo que la tienda no aplica no se muestra.
- **Dónde va:** `volume_anchor` (por defecto, el mismo lugar que la lista de la
  ficha) y `volume_position` (`afterbegin`, arriba de todo lo que hay ahí). El
  título y la bajada salen del panel; si no vienen, `volume_title` («Llevá más,
  pagá menos»).
- **Sin señales todavía:** agregar un pack no manda `add_to_cart`.

### Combos de la home

Con `home` en los momentos, la página de inicio muestra los combos que CrossUp
arma para la tienda, en una sección propia:

```liquid
{% render 'crossup-recommendations', moments: 'pdp,cart,carousel,home', key: 'spk_…', connection: 'cn_…' %}
```

- **Dónde:** después de la primera sección con productos de la home
  (`home_anchor`, por defecto `main .shopify-section:has(.product-card)`, y
  `home_position`, por defecto `afterend`). Para un lugar exacto, un bloque
  **Liquid personalizado** en la home con `surface: 'home'` la deja donde está
  el bloque.
- **Las tarjetas:** una por combo, con su imagen 4:5 (o su video, sin sonido, o
  las fotos de sus productos), un botón con la bolsa, el nombre y cuántos
  artículos trae. Si CrossUp los pide en carrusel, van en una tira que se
  desliza (en el celular, dos y un poco de la siguiente); si no, va el primero.
  Cada tarjeta abre el popup del combo.
- **El carrito:** en el popup, lo que ya está en el carrito queda «En tu
  carrito». Un combo que entra entero, por el popup o por otro lado, sale de la
  tira.
- **«No, gracias»** saca ese combo de la tira por el resto de la visita. Si el
  comprador no aceptó las cookies, no se guarda nada y vuelve al recargar.
- **El título y el subtítulo** vienen de CrossUp, como los configura la tienda.
  Si no vienen, `home_title` (por defecto, «Combos para vos») y `home_subtitle`.
- **El diseño:** los bordes y la letra del título se copian de la sección de al
  lado; los colores y los botones, del tema.
- **Cuándo se piden:** cuando el lugar está por verse, así una visita que no
  baja no gasta un pedido. Si la tienda no tiene combos para la home, no se
  dibuja nada.
- **Señales:** una impresión por tarjeta cuando se ve (con su lugar en la tira),
  un click al abrir un producto del popup, un `add_to_cart` por producto y
  `dismiss` con «No, gracias», siempre con la decisión de ese combo.
- **El SDK:** con `@crossup/storefront` 0.3 el pedido sale por `getBundles`.
  Con la 0.2, que es la que carga hoy el snippet, se arma igual, sin el
  contexto del navegador, que es opcional.

### Modo nativo: en el lugar de los relacionados del tema

Con `mode: 'native'`, en la ficha, CrossUp ocupa el bloque de productos
relacionados del tema y usa sus propias tarjetas: precios, cuotas, variantes y
botones salen igual que en una colección. Si CrossUp no tiene qué recomendar,
queda lo del tema.

```liquid
{% render 'crossup-recommendations', surface: 'pdp', mode: 'native', key: 'spk_…', connection: 'cn_…' %}
```

- **Otro tema:** los valores por defecto son los de Hyper. Indicá
  `native_target` (el bloque de relacionados; por defecto,
  `product-recommendations`), `native_card` (la tarjeta; por defecto,
  `.product-card`) y `added_event` (el evento que dispara el tema al agregar
  desde una tarjeta; por defecto, `product-ajax:added`).
- **Las tarjetas** se piden al buscador del tema (`q=id:…`). Si el buscador no
  las devuelve o el tema no tiene ese bloque, el snippet dibuja su bloque propio.
- **La venta:** lo que se agrega desde una tarjeta lo agrega el tema, que abre
  su carrito. El snippet escucha `added_event` para mandar la señal que ata la
  venta. Si el tema no dispara un evento al agregar, la venta no se ata.

## 7 · Tiempo real, con webhooks (opcional)

Con los dos crons, un cambio en Shopify tarda hasta una hora en llegar a
CrossUp. Con webhooks llega en segundos: Shopify avisa y el conector relee el
recurso y lo manda.

1. Shopify manda el aviso a `/api/webhooks/shopify` de tu deploy. El aviso es
   corto: trae el id y la fecha, nunca el documento entero ni datos de
   compradores.
2. El conector verifica la firma con la clave secreta de tu app y contesta 200
   enseguida: Shopify corta a los 5 segundos.
3. En segundo plano relee el recurso por GraphQL, con las mismas consultas de
   la corrida de cada hora, y lo manda por `observe` en una sola llamada.

| Aviso | Qué manda el conector |
|---|---|
| `products/create`, `products/update` | El ítem, sus variantes y su stock |
| `products/delete` | La baja del ítem; CrossUp da de baja sus variantes y su stock |
| `inventory_levels/update` | La disponibilidad de esa variante |
| `collections/create`, `collections/update`, `collections/delete` | La categoría, o su baja |
| `orders/create`, `orders/updated` | La orden, sin datos del comprador |

**Cómo se prende**

1. En Vercel, `SHOPIFY_WEBHOOKS=on` en **Production**, y redeploy.
2. La corrida de cada hora registra los avisos en tu tienda, contra el dominio
   de producción del proyecto. Para no esperarla, la carga inicial los registra
   (`/api/setup?parts=webhooks`), o desde tu máquina:

   ```bash
   export SHOPIFY_WEBHOOK_URL=https://<tu-proyecto>.vercel.app/api/webhooks/shopify
   bun run webhooks                  # qué hay y qué haría, sin tocar nada
   bun run webhooks -- --apply       # lo deja como tiene que estar
   ```

3. En los logs de Vercel queda una línea por aviso, sólo con conteos:
   `webhook products/update 1539…: 3 observaciones · aceptadas 1, sin cambios 2, …`.

Para apagarlo: `SHOPIFY_WEBHOOKS=off` en **Production** y redeploy, y después
`bun run webhooks -- --remove`. Sin el redeploy, la corrida de cada hora los
vuelve a registrar.

**Lo que conviene saber**

- **Los crons siguen siendo la red.** La corrida de cada hora relee lo que
  cambió en las últimas dos horas y la diaria, el catálogo entero: lo que un
  aviso no trajo entra igual. Con webhooks, la de cada hora además revisa que
  los avisos sigan registrados.
- **Shopify borra una suscripción si sus entregas fallan seguidas.** La corrida
  de cada hora la vuelve a crear.
- **Las órdenes por webhook piden acceso a datos protegidos de clientes
  (nivel 1).** Una app de tu organización instalada en tu tienda lo tiene; una
  app creada desde una tienda en plan Basic o Starter, no. Si Shopify rechaza
  esos avisos, el resto queda en tiempo real y las órdenes siguen por la
  corrida de cada hora.
- **CrossUp limita cuántas entregas por minuto acepta de cada conexión.** En
  una edición masiva, lo que no entra en el momento entra en la corrida de
  cada hora.
- **El receptor tiene que ser público.** Con la protección estándar de Vercel
  el dominio de producción lo es.

## 8 · Descuentos de las ofertas (opcional)

En el admin de CrossUp podés darle descuento a una sugerencia manual
(«llevá B con 10% al comprar A») o a un combo. El descuento lo recibe **sólo
quien toma la oferta**, como en Tiendanube (ADR 0031 de SalesPilot):

1. Guardás la oferta en el admin. CrossUp le manda al conector un aviso
   firmado a `/api/crossup/offers` de tu deploy. El conector revisa que la app
   tenga `write_discounts` y que los productos existan, y no crea nada. Si
   algo falta, contesta el motivo y el admin muestra el descuento apagado con
   ese motivo.
2. Un comprador toma la oferta: agrega el combo, o el recomendado de la
   sugerencia. El snippet le pide a CrossUp el descuento para su carrito.
3. CrossUp le vuelve a avisar al conector (`offer_discount.code`). El conector
   crea en Shopify un **código de un solo uso** para ese carrito y lo devuelve.
4. El snippet suma el código al carrito (`/cart/update.js`) y Shopify lo aplica
   en el carrito y en el checkout. Un carrito armado a mano, sin pasar por la
   oferta, no tiene descuento.

| En el admin de CrossUp | El código en Shopify |
|---|---|
| Sugerencia manual con descuento (productos concretos) | «Comprá X y llevate Y»: 1 unidad de un disparador da el % en 1 unidad de un recomendado |
| Combo con descuento fijo | «Monto en productos»: el % sobre los productos del combo, con un mínimo de unidades igual a la cantidad de productos (2 si se puede armar parcial) |
| Combo con descuento progresivo | «Monto en productos» con el tramo que alcanzó el comprador al tomarlo |
| Promo por cantidad, pack con porcentaje (ADR 0032) | «Monto en productos» sobre el producto del pack, desde las unidades del pack |
| Promo por cantidad, «llevá 3, pagá 2» (ADR 0032) | «Comprá X y llevate Y» del mismo producto: comprá 2 y llevate 1 gratis, una vez por pedido |

Una promo por cantidad va siempre en modo `code`, aunque el conector esté en
`automatic`: el código es del producto de la ficha donde el comprador tomó el
pack. El pack combinado entre varios productos y el alcance por categorías no
se pueden encender en una tienda custom.

El código:

- es `CU-` y ocho letras;
- se usa una vez y por un solo comprador;
- vence a las 6 horas, o antes si la oferta termina antes.

Lleva las etiquetas `crossup-code` y `crossup-offer-<tipo>-<id>`. Un carrito
tiene un código por oferta (y por producto, en una promo por cantidad): si lo
vuelve a pedir, CrossUp devuelve el mismo.

**El modo de antes, `automatic`** (`CROSSUP_OFFERS_MODE=automatic`): el
descuento se crea al guardar como un descuento automático de Shopify, con la
etiqueta `crossup`. Lo recibe cualquiera que lleve esos productos, haya tomado
la oferta o no.

**Cómo se prende**

1. En tu app de Shopify, sumá el scope `write_discounts` y aprobalo en tu
   tienda.
2. En Vercel, `CROSSUP_OFFERS_SECRET` en **Production**: entre 32 y 256
   caracteres que elegís vos (`openssl rand -hex 32`). Es secreta. Redeploy.
3. La corrida de cada hora registra en CrossUp a dónde avisarte (el dominio de
   producción del proyecto) y con qué secreto firmarte. Para no esperarla:

   ```bash
   export CROSSUP_OFFERS_SECRET=…   # el mismo de Vercel
   export CROSSUP_OFFERS_URL=https://<tu-proyecto>.vercel.app/api/crossup/offers
   bun run offers                   # qué pide CrossUp y qué hay en Shopify, sin tocar nada
   bun run offers -- --apply        # registra la URL y deja Shopify como tiene que estar
   ```

**Lo que conviene saber**

- **El código se ve en el checkout.** Como es de un solo uso y vence en horas,
  compartirlo sirve para una compra.
- **Shopify admite hasta 5 códigos por pedido.** El snippet suma el de la
  oferta a los que el comprador ya tenga.
- **El código de un combo vale con el combo completo.** Shopify da el
  porcentaje si hay tantas unidades de los productos del combo como pide el
  código, no una de cada uno. Por eso el snippet guarda en el navegador con qué
  productos se tomó cada código y, cuando el carrito cambia:
  - si falta un producto del combo, saca el código (los de otras apps quedan);
  - si el producto vuelve, lo vuelve a aplicar;
  - una unidad de más de un producto del combo, con el combo completo, también
    lleva el porcentaje: es cómo funciona un código de Shopify.
- **La clave `spk_` es pública:** alguien técnico puede pedir un código sin
  pasar por el widget. Lo acotan cuatro cosas:
  - hace falta una decisión real de tu conexión;
  - sale un código por carrito y oferta;
  - el límite de pedidos de la clave;
  - el vencimiento.
- **En modo `automatic`:**
  - el descuento lo recibe cualquiera que lleve esos productos;
  - Shopify permite hasta 25 automáticos activos, contando los de otras apps,
    y un combo progresivo usa uno por tramo. Si no entran, el admin lo dice
    (`provider_limit`).
- **Shopify cuenta unidades, no productos distintos:** en un combo de 3, tres
  unidades del mismo producto también califican.
- **En planes que no son Plus, dos descuentos de producto en la misma línea no
  se suman:** gana el mejor para el comprador.
- **La corrida de cada hora es la red:**
  - termina una baja que no llegó, con sus códigos;
  - borra los códigos vencidos;
  - borra los automáticos con la etiqueta `crossup` que ninguna oferta reclama;
  - en modo `code` no repone automáticos: uno que la oferta tenía de antes lo
    pasa a código;
  - en modo `automatic` repone el que alguien borró a mano en Shopify.
- **La firma vence a los 5 minutos** y se calcula sobre el cuerpo crudo: el
  receptor no lee nada antes de verificarla.

## 9 · El combo como producto de la tienda (opcional)

Un combo puede tener su propio producto en una colección de tu tienda, como
cualquier otro (ADR 0035 de SalesPilot). En el panel de CrossUp, en el paso 5
del combo, prendés «Asignar a una colección» y elegís la colección. Al guardar,
CrossUp le avisa al conector por el mismo canal de los descuentos
(`offer_product.upsert`) y el conector:

- crea o cambia un producto con una sola variante y SKU `CROSSUP-<id del
  combo>`, sin control de stock;
- le pone el precio del combo completo: con el descuento aplicado si el
  descuento ya está en Shopify, y la suma sin descuento como precio de
  comparación;
- lo suma a la colección: por la colección si es manual, o con la etiqueta de
  su regla si es automática por «etiqueta igual a»;
- lo publica en la tienda online, o lo deja como borrador si el combo hoy no se
  puede armar entero (un producto sin stock, por ejemplo);
- le pone las etiquetas `crossup` y `crossup-bundle-<id>`, y el metacampo
  `crossup.bundle` con los productos del combo.

Cuando el comprador lo agrega al carrito, desde la colección, su ficha o donde
sea, el snippet cambia esa línea por los productos del combo, con la señal y el
código de descuento de un combo de la home. Si el combo ya no se puede armar,
la línea sale del carrito con un aviso. Apagar el combo o sacarle la colección
archiva el producto: no se borra, porque puede estar en órdenes viejas.

**Cómo se prende**

1. Los descuentos de las ofertas, prendidos (sección 8).
2. En tu app de Shopify, sumá los scopes `write_products` y
   `write_publications` (cada uno trae su lectura), y aprobalos en tu tienda.
   `write_orders` es opcional: con él, el conector marca las órdenes que se
   pagaron con el producto del combo sin desarmar (ver abajo).
3. Si tu tienda online no se llama «Online Store» o «Tienda online»,
   `SHOPIFY_ONLINE_STORE_PUBLICATION_ID` con el GID de su publicación.

**Lo que conviene saber**

- **No lo edites en Shopify.** El panel de CrossUp es la fuente: la corrida de
  cada hora vuelve a dejar el producto como lo pide CrossUp, y archiva un
  producto con la etiqueta `crossup-bundle-…` que ningún combo reclama.
- **Las imágenes se suben al crearlo.** Si el producto ya tiene imágenes, el
  conector no las cambia.
- **El producto no entra al catálogo de CrossUp:** no se recomienda como un
  producto más.
- **Si el snippet no corre** (el comprador llega al checkout sin pasar por la
  tienda, o el tema no tiene el snippet), la orden sale con el SKU del combo
  sin desarmar. El conector le pone la etiqueta `crossup-combo-sin-desarmar`
  y la tienda despacha los productos del metacampo `crossup.bundle` a mano.

## Cómo se ata la venta

El snippet manda el token del carrito de Shopify como `cartId`, sin la parte
privada (`?key=…`). Cuando entra la orden, el conector manda ese mismo token en
`external_references.cart_id`, y CrossUp cruza la orden con lo que el comprador
sumó desde una recomendación. No hay que configurar nada.

Una venta queda sin atribuir si el comprador no aceptó las cookies de análisis:
sin su permiso no sale la señal que la ata.

## Variables

| Variable | Qué es | Por defecto |
|---|---|---|
| `SHOPIFY_SHOP` | El handle de `tu-tienda.myshopify.com` | obligatoria |
| `SHOPIFY_CLIENT_ID` | El client ID de tu app (secreta) | obligatoria |
| `SHOPIFY_CLIENT_SECRET` | La clave secreta de tu app (secreta) | obligatoria |
| `SHOPIFY_LANGUAGE` | El idioma de tus textos: `es`, `pt` o `en` | `es` |
| `SHOPIFY_CURRENCY` | La moneda de tus precios | la de tu tienda |
| `SHOPIFY_STOREFRONT_DOMAIN` | Tu dominio público, para las URL de producto | el principal de tu tienda |
| `SHOPIFY_API_VERSION` | La versión de la Admin API | `2026-10` |
| `CROSSUP_CONNECTION_ID` | Tu `cn_…` | obligatoria para mandar |
| `CROSSUP_CONNECTOR_TOKEN` | Tu `cct_…` (secreta) | obligatoria para mandar |
| `CROSSUP_BASE_URL` | La URL del conector custom de CrossUp | `https://salespilot.crossup.ai` |
| `CRON_SECRET` | La que Vercel manda como `Bearer` a los crons, y la que pide `/api/setup` (secreta) | obligatoria en Vercel |
| `SHOPIFY_WEBHOOKS` | `on` para que la corrida de cada hora mantenga los avisos de Shopify | apagado |
| `SHOPIFY_WEBHOOK_URL` | La URL del receptor, si no es la de producción de Vercel | `https://<dominio de producción>/api/webhooks/shopify` |
| `CROSSUP_OFFERS_SECRET` | Con qué te firma CrossUp los avisos de descuento: prende los descuentos (secreta) | apagado |
| `CROSSUP_OFFERS_URL` | La URL del receptor de descuentos, si no es la de producción de Vercel | `https://<dominio de producción>/api/crossup/offers` |
| `CROSSUP_OFFERS_MODE` | `code`: un código de un solo uso para quien toma la oferta. `automatic`: un descuento automático para cualquiera | `code` |
| `SHOPIFY_ONLINE_STORE_PUBLICATION_ID` | El GID de la publicación de tu tienda online, para el producto de un combo (sección 9) | se busca por nombre |

## Lo que manda

- **Catálogo:** cada colección como categoría, cada producto como ítem, cada
  variante con su precio y una disponibilidad por variante. Los ids son la
  parte numérica de los GID de Shopify: si un día pasás a la app de CrossUp,
  tus productos conservan sus ids.
- **Órdenes:** líneas, totales, estados y el carrito, sin ningún campo del
  comprador.
- **Si algo falla, no se da de baja nada:** el catálogo se lee entero antes de
  abrir el snapshot, y un snapshot vacío no se cierra.
- **Con webhooks, lo mismo, en segundos:** cada aviso se relee y se manda con
  los mismos mapeos. Lo repetido vuelve como «sin cambios» y no genera trabajo.

## Desarrollo

```bash
bun run check          # Biome, tsc y los tests
bun run build:vercel   # arma .vercel/output: las dos corridas y sus crons, la carga inicial y los receptores de webhooks y de descuentos
```

## In English

A template to connect a Shopify store to CrossUp on your own, without the
CrossUp app. Create an app in your store's own Shopify organization (client
credentials), register the store in the CrossUp admin (`cn_…`, `cct_…`,
`spk_…`), deploy this repo to Vercel with the variables above (the hourly cron
needs a Pro team), load the full catalog and the last year of orders once with
`bun run initial -- --send` or `POST /api/setup`, and add
`theme/snippets/crossup-recommendations.liquid` to your theme. With
`mode: 'native'` it takes the place of the theme's related products and uses
the theme's own cards. Optional: set `SHOPIFY_WEBHOOKS=on` and the hourly run
registers Shopify webhooks, so changes arrive in seconds instead of within the
hour. A bundle can also live as a product in one of your collections (section
9: `write_products` and `write_publications`); the snippet swaps it for the
bundle's products in the cart. Full guide:
[docs.crossup.ai · Your Shopify store](https://docs.crossup.ai/en/conectores/tienda-shopify).

## Licencia

MIT.
