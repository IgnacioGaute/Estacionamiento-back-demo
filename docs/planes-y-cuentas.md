# Planes y cuentas de las empresas con la plataforma

Lo que la plataforma le cobra a cada empresa por usar el sistema (`src/saas/`). No es lo que una
playa le cobra a sus clientes: eso es `receipts`, `cuentas` y `movimientos`.

## El ciclo

```
Alta ──(días de prueba gratis, opcionales)──▶ Fin de la prueba ──▶ Primer pago (vence ese día):
     lo que queda de ese mes, proporcional ──▶ desde ahí, el período entero el día 1
     ──▶ días de atraso ──(más de 5)──▶ Suspendida ──(60 días)──▶ Baja
```

- **Alta**: desde qué día es cliente (`suscripciones.alta`, editable). Mientras no pagó nunca, la
  prueba se cuenta desde el alta: cambiar el alta corre la prueba conservando sus días. Con pagos,
  el alta es solo un dato.
- **Prueba gratis**: opcional y sin necesidad de plan. Se da al crear la empresa (casilla «Darle
  prueba gratis», `diasPrueba` en `POST /tenancy/empresas`) o con «Dar de alta» en la solapa Plan
  (`POST /tenancy/empresas/:id/suscripcion/alta` con `{ alta, diasPrueba }`). El alta cuenta como
  primer día: 10 días desde el 13 terminan el 22. Sin alta, la cuenta queda `SIN_ACTIVAR` y no vence.
- **Primer pago** (`primerPeriodo`, `importeProporcional` en `estado-cuenta.ts`): lo que queda del
  mes desde el día siguiente a la prueba, en proporción a los días (del 23 al 31 de octubre son 9/31
  del mensual), con el descuento del período de la cuenta. Si la prueba termina el último día del
  mes, es el mes siguiente entero. Sin prueba, desde el alta. Es un solo tramo (`meses = 1`) aunque
  pague trimestral, y vence el día en que empieza. Llegue cuando llegue (aunque la cuenta esté
  cortada), cubre lo mismo. `proximaFactura` en el resumen lo anticipa («Si seguís, tu primer pago»).
  Este es el cálculo por defecto; el super admin también puede acordar cobrar la mensualidad
  entera para ese primer mes, como se explica abajo.
- **Después, el día 1**: lo pagado termina a fin de mes y `sumarMeses` conserva el fin de mes, así
  que cada período siguiente arranca el 1. Las cuentas que ya pagaban por aniversario lo conservan.
- **Mes completo o proporcional**: antes del primer pago, el super admin elige en la ficha de
  la empresa → Plan → Ajustes de la cuenta → «Cobro del primer mes». Por defecto sigue siendo
  proporcional; con `primerMesCompleto = true` se cobra una mensualidad entera, con el descuento
  del período contratado. El tramo cubierto y el vencimiento no cambian: desde el fin de la prueba
  hasta fin de ese mes, incluso si paga trimestral o anual. Por ejemplo, del 23 al 31 de octubre
  con un mensual de $31.000: proporcional $9.000 o mes completo $31.000. La elección actualiza la
  factura pendiente, la vista de Mi plan y los nuevos links/QR de pago, y queda en el historial.
  Después de pagar no se puede cambiar (`PRIMER_MES_YA_PAGADO`); no se reescriben pagos anteriores.
  API: `PATCH /tenancy/empresas/:id/suscripcion` con `{ primerMesCompleto: boolean }`.
- **Factura**: se emite el día en que vence (al terminar la prueba o lo pagado). Mientras no se
  pague sigue al plan; su fecha no se corre aunque la cuenta se suspenda (dice desde cuándo debe).
- **Atraso y suspensión**: desde el vencimiento se cuentan los días de atraso. Con 5 sigue
  operando; con el sexto la tarea diaria la suspende (`FALTA_DE_PAGO`).
- **Días extra** (`POST …/dias-extra` con `{ hasta, motivo }`): una sola acción. Si nunca pagó,
  alarga la prueba (y corre la primera factura); si ya paga, es una prórroga: corre la suspensión
  sin mover el vencimiento, y el atraso se sigue contando. El panel lo ofrece solo como «Más prueba»,
  para quien nunca pagó: alargar la prueba cambia el importe del primer pago.
- **Días de gracia** (`POST …/dias-gracia` con `{ dias, motivo }`): suman días a la fecha de
  suspensión en cualquier estado, también en el primer pago, sin mover la prueba ni lo pagado: la
  factura conserva su período e importe y el atraso se sigue contando. Se acumulan (tope: 90 días
  desde hoy), reactivan una suspensión por `FALTA_DE_PAGO` y terminan con el próximo pago.
- **Pago**: si venía usando el sistema (al día, prueba o atrasada sin cortar) el período sigue
  desde su vencimiento, aunque pague tarde; si estaba cortada por falta de pago, arranca el día
  del pago. A fin de mes el aniversario se mantiene a fin de mes. Un pago, días extra o un cambio
  de alta reactivan solos una suspensión por `FALTA_DE_PAGO`; una `MANUAL` la levanta únicamente el
  super admin. Anular: solo el último pago; devuelve `pagadoHastaAnterior` exacto.

## Modelo

- `planes`: la lista de precios, igual que la landing: Playa chica (hasta 50 vehículos a la vez),
  mediana (51 a 120) y grande (más de 120), cada una «solo tickets / rotación» o «+ alquileres
  mensuales» (`incluyeCocheras`). Precios en pesos enteros; `activo` retira un plan sin tocar a
  quien lo tiene. Se agrupan por tamaño por el `codigo` (`MEDIANA` / `MEDIANA_COCHERAS`).
- `suscripcion_playas`: el plan de cada playa con su **precio pactado**. Cambiar la lista no lo
  toca. La primera playa con plan paga la lista; cada playa adicional, 30% menos (lo promete la
  landing). La empresa paga la suma.
- `suscripciones`: una fila por empresa con fechas y nada más: `alta`, `pruebaHasta`,
  `pagadoHasta`, `prorrogaHasta` (días extra), `bonificada`, `motivoSuspension`, `suspendidaEl`,
  `notas` (internas).
- `facturas_saas`: un período cobrado. `PENDIENTE` → `PAGADA`; un pago cargado por error o una
  factura recalculada se `ANULADA`, nunca se borra. Una sola pendiente por empresa. No es fiscal.

## Estado de la cuenta

No se guarda: `estado-cuenta.ts` lo deduce de las fechas y lo usan igual el panel, la tarea diaria
y los pagos. `SIN_ACTIVAR`, `PRUEBA`, `AL_DIA`, `VENCIDA` (con `diasDeAtraso`; 0 = vence hoy),
`BONIFICADA`, y `SUSPENDIDA` / `BAJA` (las dice `empresas.estado`, que sigue siendo el único
interruptor de acceso). `proximoVencimiento` es el día de la próxima factura.

## Tarea diaria

`SuscripcionesScheduler` (05:00 Argentina; también «Revisar vencimientos» en `/admin/planes`).
Sin `tenantContext`, con lock asesor e idempotente: primero asienta lo pagado por MercadoPago,
después emite o corrige la factura pendiente de cada cuenta, suspende lo que pasó la gracia y da
de baja lo que lleva 60 días suspendido por falta de pago.

El botón del panel no corre la revisión de un clic: antes pide
`GET /tenancy/suscripciones/revisar/previa`, que hace la misma revisión dentro de una
transacción y la deshace al final (`simular`), y muestra a quién va a suspender, dar de baja y
facturar, con nombres. Los pagos de MercadoPago se consultan recién al aplicar, así que la vista
previa puede anunciar una suspensión que un pago acreditado termine evitando. `POST
/tenancy/suscripciones/revisar` devuelve las mismas listas en `empresas`.

## Empresa suspendida

No es un bloqueo total. JwtStrategy y el login aceptan `SUSPENDIDA` (no `BAJA`) y `TenantGuard`
deja pasar solo `SUSPENDED_ENDPOINTS` (`src/tenancy/endpoint-policy.ts`): contexto, Mi plan,
buscar y cobrar salidas, comprobantes, QR de MercadoPago, turnos y ver la caja. El escáner sigue
para el segundo escaneo; el primero (entrada) lo rechaza `TicketsService.createRegistration`. Todo
lo demás responde `403 { code: 'EMPRESA_SUSPENDIDA' }`. El modo sin conexión queda afuera a
propósito: su sincronización podría colar entradas.

## Límite de activos

Blando: nunca frena una entrada. Solo el super admin ve en la ficha los vehículos adentro, el pico
diario de los últimos 30 días y los días que pasó el límite. La empresa no ve su uso.

## Alquileres mensuales

El plan define `playas.modulos.inquilinos`: con alquileres la prende, sin ellos la apaga (los
datos quedan). Con plan asignado, el interruptor manual responde `MODULO_DEFINIDO_POR_PLAN`.

## Períodos de pago

Los de la landing: **mensual** (sin descuento), **trimestral** (10% menos) y **anual** (15% menos).
Se paga el período completo: `importeDelPeriodo(mensual, meses, descuento)` =
mensual × meses × (100 − descuento) / 100, redondeado a pesos.

- `periodos_pago` es un catálogo como `planes` (sin RLS; el rol de las empresas solo lo lee). El
  super admin edita el descuento y si se ofrece en `/admin/planes` (`GET/PATCH /tenancy/periodos`).
  Lo mensual es la base: sin descuento y siempre vigente.
- Cada cuenta tiene su período (`suscripciones.periodo`, por defecto MENSUAL) con los meses y el
  descuento **congelados** al asignarlo (`periodoMeses`, `periodoDescuento`), como el precio pactado:
  cambiar el catálogo no le cambia la cuenta a nadie. Se asigna desde la ficha (`PATCH …/suscripcion`
  con `periodo`), queda en el historial y recalcula la factura pendiente si la hay.
- Cada factura cubre un período entero (`meses`, `descuento` y su importe); la tarea diaria la emite
  el día en que vence, como siempre. Un pago de MercadoPago (link o débito) cubre los meses de la
  factura que paga o, si se adelantó, los del período de la cuenta.
- El débito automático cobra cada `meses` meses el importe del período. Cambiarle el período a una
  empresa con débito lo da de baja primero en MercadoPago (si MercadoPago no responde, no se cambia
  nada): la empresa lo vuelve a activar con el período nuevo.
- La empresa ve en Mi plan su período y cuánto pagaría (y ahorraría) en los otros; para cambiarlo
  escribe por WhatsApp, como dice la landing.

## La landing lee la lista de precios

`GET /public/planes` (sin sesión, `PlanesPublicosController`) devuelve los planes y períodos que se
ofrecen (`activo`), con nombre, tamaño (`maxActivos`), precio de lista y descuento. Nada de cuentas.
Esa respuesta, y solo esa, se puede leer desde cualquier origen y se cachea 5 minutos.

La landing (`../estacionamiento-landing`, exportación estática) la lee con
`NEXT_PUBLIC_PLATAFORMA_API_URL` (la dirección del backend): al compilarse y otra vez en el navegador
de cada visitante, así un cambio de precio, tamaño o descuento se ve sin volver a publicarla. Sin la
variable o sin respuesta, usa los valores de `app/catalogo.ts`. Un tamaño retirado («Se ofrece en la
landing» apagado) deja de mostrarse. Lo pactado con cada playa no cambia.

## Pantallas

- Las tarjetas de planes son las de la landing en los colores del panel
  (`src/components/plataforma/planes-landing.tsx`: nombre y tamaño, precio por mes, total del
  período con el ahorro, tres puntos y una acción; selectores «Qué incluye» y «Período de pago»).
- Super admin: `/admin/planes` (ingreso mensual, por cobrar, pagos recibidos por mes, cuentas por
  estado, cuentas ordenadas por urgencia, lista de precios y períodos editables en el lugar con
  vista previa de la landing y «Guardar y publicar», pagos), columna «Plan» y filtro «Deben» en
  `/admin/empresas`, solapa «Plan» en la ficha (estado, ciclo con hoy marcado, plan de cada playa
  con el período de la empresa, uso, ajustes, facturas con días de atraso, historial).
- «Debe» es una sola regla en el front (`cuentaDebe`): `VENCIDA`, o `SUSPENDIDA` por
  `FALTA_DE_PAGO`. La usan el filtro «Deben», «Para cobrar» de Planes, el número de la barra
  lateral y «Requiere atención», que además avisa la prueba o el período que vence en 3 días o
  menos sin débito confirmado y el débito pausado.
- «Pagos recibidos» es lo que las empresas pagan a la plataforma; «Recaudado» (Métricas, Empresas,
  ficha) es lo que las playas cobran a sus clientes.
- «Facturas que vencen en …» (Planes y cobros) sale de `GET /tenancy/suscripciones/facturas?mes=AAAA-MM`:
  las facturas de todas las empresas cuyo período empieza en ese mes, con `diasDeAtraso` en las
  pendientes vencidas. Muestra facturado, cobrado, pendiente sin vencer y vencido (lo que pasó los
  días de gracia, aparte), y cuántas cuentas que pagan tienen débito automático. Las anuladas se
  listan pero no suman. «Pagos recibidos» cuenta por fecha de pago; esta vista, por vencimiento.
- El listado de empresas (`GET /tenancy/empresas`) trae `pico30` en cada playa (`usoDePlayas`, el
  mismo cálculo de la solapa Plan) y la tabla muestra el de la playa más cargada contra el límite
  de su plan.
- Bonificar una cuenta pide confirmación: anula la factura pendiente.
- Administrador: `/admin/plan` («Mi plan»), con las tarjetas de la landing y su plan resaltado.
  Datos de transferencia y WhatsApp desde `PLATAFORMA_DATOS_PAGO` y `PLATAFORMA_WHATSAPP`.
- Administrador: `/admin/plan/pagar`, a donde lleva el aviso: importe, qué cubre, vencimiento o
  atraso y las formas de pago. Con `PLATAFORMA_ALIAS` (y el token), la transferencia al alias
  verificada es la **única** que se ofrece (un débito ya activo se sigue mostrando para darlo de
  baja); sin alias, débito automático, MercadoPago y QR. Sin MercadoPago configurado, transferencia
  a mano con `PLATAFORMA_DATOS_PAGO`. Con el débito
  activo, la franja no recuerda vencimientos: solo avisa si MercadoPago no pudo cobrar.
- Todos: una franja fina bajo la barra superior, en todas las pantallas, cuando la prueba o el mes
  vencen en 3 días o menos (se puede cerrar por la sesión), cuando terminó la prueba, cuando el
  pago tiene atraso y cuando está suspendida (no se pueden cerrar). Al administrador la franja
  entera lo lleva a pagar; el operador solo ve el aviso. Sale de `cuenta` en `GET /tenant/context`,
  que incluye `aPagar` (la factura pendiente o lo que paga por mes).

## Aislamiento

Las tablas de cuenta tienen RLS forzada por `empresaId`; `parking_scoped` solo tiene `SELECT` (y
`planes`, catálogo sin RLS, también solo lectura). Ninguna ruta de la empresa puede cambiar su plan
ni su vencimiento. Las mutaciones corren con el rol dueño desde `SuscripcionesController` (super
admin, sin token estático, fuera del `TenantInterceptor`) o la tarea diaria.

## Cobro con MercadoPago de la plataforma

Una aplicación de MercadoPago propia de la plataforma (`MERCADOPAGO_PLATAFORMA_ACCESS_TOKEN`), separada
de las cuentas OAuth con que cada empresa cobra sus QR: `src/saas/mercadopago-plataforma.ts` no usa
esas credenciales ni al revés. Sin el token, Mi plan ofrece solo transferencia (`mercadoPago: false`).

- **Pago con MercadoPago.** `POST /mi-plan/pagar` arma una preferencia de Checkout Pro por lo que
  debe (la factura pendiente) o, si está al día, por el mes que viene. `external_reference` =
  `plan:<empresaId>:<desde>`; el link vence a los 3 días.
- **Pago con QR.** Un QR estándar que se paga desde cualquier banco o billetera y cobra en la cuenta
  de la plataforma. MercadoPago exige una sucursal y una caja en esa cuenta: el super admin las crea
  una vez en Planes y cobros («Pago del plan con QR»: con la ubicación del dispositivo o a mano,
  `POST /tenancy/plataforma/qr[/con-ubicacion]`), con identificadores fijos (`PLATAFORMA`,
  `CAJAPLATAFORMA`) que se encuentran en MercadoPago sin guardarlos acá. Mi plan devuelve
  `mercadoPagoQr` y `POST /mi-plan/qr` crea una orden (`/v1/orders`, 15 minutos) por lo mismo que el
  link, con `external_reference` = `plan_<empresaId>_<desde sin guiones>` y la guarda en
  `suscripciones.qrOrdenId` (cancela la anterior sin pagar). `GET /mi-plan/qr/:ordenId` la consulta
  mientras está en pantalla y la revisión periódica revisa la orden abierta. Se asienta con el id de
  pago de la orden; el aviso de pagos no la toma (su referencia no es `plan:`), así el mismo pago no
  entra con dos ids. Solo se consulta una orden con la referencia de la empresa de la sesión.
- **Transferencia al alias (sin comisión).** Lo que cobra MercadoPago (link, QR, débito) lleva su
  comisión y su plazo de liberación; una transferencia directa al alias o CVU de la cuenta de la
  plataforma, no. Con `PLATAFORMA_ALIAS` (y el token), `POST /mi-plan/transferencia` le da a la
  empresa el alias y un importe con **centavos propios** (`$70.000,37`): MercadoPago no informa quién
  transfirió ni el concepto, así que el importe es lo que la identifica. Dos pedidos abiertos nunca
  comparten importe (índice único `suscripciones_transferencia_importe`; el pedido vive en las
  columnas `transferencia*` de `suscripciones`, vale 72 h y se renueva con los mismos centavos si
  vuelve a pedirlo). La pantalla consulta cada 5 s (`POST /mi-plan/transferencia/verificar`) y una
  tarea cada 5 minutos revisa todos los pedidos abiertos; las dos comparten una búsqueda en
  `/v1/payments/search` con el token de la plataforma (como mucho una cada 5 s). Cuenta como
  transferencia lo mismo que en la verificación por alias de las playas
  (`esTransferenciaRecibida`: cobrada por la cuenta, aprobada, en pesos, sin `external_reference`,
  `PSP_TRANSFER` + `bank_transfer` o `money_transfer`). Reglas (`src/saas/transferencia-plan.ts`):
  - **Exactamente una** transferencia por el importe exacto, desde que se pidió (2 minutos de margen)
    hasta un día después de vencer → se asienta sola: factura `TRANSFERENCIA`, `referencia` =
    `mp:<operación>` (índice único `facturas_saas_transferencia_mp`), importe = lo que debía (los
    centavos solo identifican), auditoría `automatico`. Con la cuenta bloqueada se vuelve a mirar que
    el pedido siga abierto y por ese importe; una operación ya usada no paga otra factura.
  - **Dos o más** por el importe exacto, o una por el importe **redondo** (sin los centavos, que puede
    ser de cualquiera que deba lo mismo) → `REVISION`: no se elige sola. La empresa ve «Estamos
    revisando tu transferencia» y no puede cancelarlo; el super admin lo ve en la ficha (Plan →
    «Transferencia para revisar», con las operaciones) y registra el pago a mano.
  - Si entró la exacta pero lo que debe ya no es lo del pedido (otra factura, otro plan), no se
    asienta sola: `REVISION`. También se vuelve a mirar con la cuenta bloqueada.
  - Cualquier pago asentado (por cualquier medio) cierra el pedido abierto. Sin transferencia, el
    pedido se cierra si ya no debe eso (pagó de otra forma, cambió el plan) o un día después de
    vencer; solo si sigue esperando (uno que otra revisión pasó a `REVISION` no se cierra).
  - **Cerrados de la semana** (`suscripciones.transferenciasCerradas`): un pedido cerrado (pagado,
    otro pago, cancelado, vencido, reemplazado, descartado) queda 7 días con su importe. Esos
    centavos no se le dan a otro pedido, así una transferencia tardía nunca le paga el plan a otra
    empresa; si la misma empresa vuelve a pedir lo mismo, retoma sus centavos (y lo que entró desde
    aquel pedido cuenta). Lo que entre por el importe de un cerrado (salvo la operación que lo pagó)
    se marca y el super admin lo ve en la ficha («Entró una transferencia por un pedido ya cerrado»:
    pudo haber pagado dos veces).
  - Los pedidos en `REVISION` no se vuelven a buscar en MercadoPago (la ventana de búsqueda queda
    acotada a los que esperan y a los cerrados de la semana). El super admin registra el pago o, si
    no era de esa empresa, lo descarta (`DELETE /tenancy/empresas/:id/suscripcion/transferencia`,
    queda en el historial).
  - Dos pedidos simultáneos de la misma empresa (dos pestañas): el guardado es condicional y queda
    uno solo.
  - Una transferencia que llega sin ningún pedido abierto ni cerrado que la espere no se ve: queda en
    MercadoPago.
  - «Prefiero pagar de otra forma» (`DELETE /mi-plan/transferencia`) revisa antes por si ya entró.
  Pruebas: `transferencia-plan.spec.ts` (reglas), `mercadopago-plataforma-qr.spec.ts` (búsqueda) y
  `test/suscripciones.integration.cjs` (dos empresas que deben lo mismo, concurrencia, revisión).
- **Débito automático.** `POST /mi-plan/debito { email, tarjeta? }` crea una suscripción de
  MercadoPago (`preapproval` sin plan asociado). Con `MERCADOPAGO_PLATAFORMA_PUBLIC_KEY`, el panel
  muestra el formulario de tarjeta de MercadoPago (Card Payment Brick, sus campos en sus marcos) y
  manda solo el token de un solo uso: la suscripción se crea `authorized` con `card_token_id` y
  queda activa en el acto, sin cuenta de MercadoPago (MercadoPago valida la tarjeta con un cobro
  mínimo que devuelve). Sin la clave pública queda `pending` y el cliente la confirma en
  MercadoPago con su cuenta. Acá nunca pasan datos de tarjeta. El primer cobro es el próximo
  vencimiento (el día 1) a las 9 de Argentina y después uno por mes. Solo se activa sin deuda
  (`PAGO_PENDIENTE` si no): lo vencido se paga aparte. Tampoco antes del primer pago
  (`PRIMER_PAGO_PENDIENTE`): el débito cobra siempre lo mismo y el primero es proporcional. Uno pendiente o pausado se cancela al pedir otro. `DELETE /mi-plan/debito`
  lo cancela. Si cambia el plan, `sincronizarImporte` actualiza el monto en MercadoPago.
- **Gracia.** Con el débito confirmado (`debitoEstado = 'authorized'`) son 10 días en vez de 5
  (`DIAS_DE_GRACIA_DEBITO`): MercadoPago reintenta la tarjeta varios días.
- **Cómo se asienta.** Por tres caminos que pueden llegar juntos: el aviso de MercadoPago
  (`POST /mercadopago/plataforma/aviso`), la verificación cuando el cliente vuelve de pagar
  (`POST /mi-plan/verificar`, la pantalla vuelve con `?mp=pago|debito`) y la revisión cada dos
  horas (y a las 05:00, antes de suspender). Ninguno le cree al aviso: se consulta a la API con el
  token propio. `acreditarPagoMercadoPago` asienta lo que MercadoPago dice que entró, como un pago
  de un mes con `medio = MERCADOPAGO` y `referencia` = id del pago, una sola vez por id (lock de la
  cuenta + índice único `facturas_saas_pago_mercadopago`, que incluye las anuladas).
- **El aviso.** Es la única ruta de escritura sin sesión: `TenantGuard` la deja pasar y el
  `TenantInterceptor` no le busca empresa. Con `MERCADOPAGO_PLATAFORMA_WEBHOOK_SECRET` valida la
  firma `x-signature` (HMAC-SHA256 de `id:<data.id>;request-id:<x-request-id>;ts:<ts>;`) y responde
  401 si no coincide. Siempre responde 200 si el error es nuestro: la revisión periódica reintenta.
- **Suspendida.** `pagarConMercadoPago`, `verificarPagos` y `desactivarDebito` están en
  `SUSPENDED_ENDPOINTS`; activar el débito no (con deuda no se puede).
- Las escrituras que pide la empresa corren con `tenantContext.exit` (rol dueño) y siempre sobre la
  empresa de la sesión.

Variables: `MERCADOPAGO_PLATAFORMA_ACCESS_TOKEN` (obligatoria para ofrecer MercadoPago),
`MERCADOPAGO_PLATAFORMA_PUBLIC_KEY` (la «Public Key» de la misma aplicación; habilita cargar la
tarjeta en el panel, viaja al navegador en `GET /mi-plan` porque es pública por diseño),
`MERCADOPAGO_PLATAFORMA_WEBHOOK_SECRET` (la «clave secreta» de Webhooks de la aplicación),
`MERCADOPAGO_PLATAFORMA_WEBHOOK_URL` (opcional, https: se manda como `notification_url` en cada
link) y `PLATAFORMA_URL_FRONT` (a dónde vuelve el cliente; si falta, el origen de
`MERCADOPAGO_REDIRECT_URI` o el primero de `ALLOWED_ORIGINS`). En la aplicación de MercadoPago, el
webhook va a `https://<backend>/mercadopago/plataforma/aviso` con los eventos «Pagos» y «Planes y
suscripciones».

Pruebas: `node --test test/suscripciones.integration.cjs` (incluye MercadoPago en memoria: pago
con link, débito, avisos repetidos, firma y pedidos a la API con `fetch` simulado), el caso de
empresa suspendida y el aviso sin sesión en `test/tenant-isolation.integration.cjs` y el alta
opcional en `test/tenancy.integration.cjs`.
