# Modalidad de operación: Con cobro / Gratuito / Solo cocheras mensuales

Cada playa opera **Con cobro** (el funcionamiento de siempre) o **Gratuito**: registro y control de
vehículos sin tarifas ni operaciones de dinero. La define solo el super admin, por playa, y no
depende del plan ni de la suscripción: una playa gratuita para sus visitantes igual paga el sistema.
Las playas existentes quedan Con cobro.

## Dónde se configura

Plataforma → Empresas → ficha de la empresa → pestaña Playas → columna **Modalidad**. El botón abre
un diálogo que explica qué se deja de usar y qué se mantiene, consulta los pendientes y, si no hay
bloqueos, confirma el cambio. Queda en la Actividad como `PLAYA_MODALIDAD` y las pantallas abiertas
de la playa recargan solas (evento de socket `playa-modalidad`).

- `GET /tenancy/playas/:id/modalidad` → `{ modalidad, destino, bloqueos[], avisos[] }`.
- `PATCH /tenancy/playas/:id/modalidad` `{ modalidad: 'CON_COBRO' | 'GRATUITO' }` → `{ modalidad, avisos }`
  o `409 { code: 'MODALIDAD_CON_PENDIENTES', message, bloqueos }`.

Ambas rutas están en `TenancyController` (`SuperAdminGuard`, sin token estático). `PATCH /tenancy/playas/:id`
no acepta `modalidad`, y el rol operativo `parking_scoped` solo lee `playas`: ninguna conexión de
empresa puede cambiarla.

## Qué hace cada modalidad

En una playa gratuita se mantienen: ingreso por patente y por tarjeta física, tipos de vehículo,
validación de patentes repetidas, vehículos adentro, búsquedas, historial, fecha y hora de entrada y
salida, permanencia, operador responsable, correcciones de patente/tipo/entrada y eliminación por
error. Se desactivan tarifas y simuladores, cobros, anticipos, medios de pago, descuentos, cortesías,
devoluciones, «Se fue antes», caja, planilla de caja, turnos y cajas, ingresos y gastos, comisiones,
Día/Sem/Mes, Inquilinos y clientes mensuales, cobros QR y por alias, la configuración de MercadoPago,
los comprobantes de entrada y salida (y su configuración). La facturación SaaS
(Mi plan) no cambia.

La salida gratuita (`PATCH /tickets/registrations/:id/salida`, `registrarSalida`) muestra el vehículo y su
permanencia y registra la salida sin importes, medio de pago ni caja. No calcula tarifa ni crea
movimientos, cortesías, `cash_entries` ni `box_lists`; libera la tarjeta física; no exige turno (si el
operador tiene uno abierto, la salida se le atribuye). Reintentar devuelve la misma salida sin repetir
nada. `GET …/close-summary` devuelve `{ registration, modalidad: 'GRATUITO', elapsedMinutes }` para estas
estadías y el resumen de cobro con `modalidad: 'CON_COBRO'` para las demás.

## Cómo se aplica (`src/tenancy/modalidad.ts`)

- `playas.modalidad` y `ticket_registrations.modalidad` (migración `1790000042000`, default `CON_COBRO`,
  CHECK). Cada estadía guarda la modalidad con la que ingresó y sale con esa: un cambio de
  configuración no reinterpreta lo que ya está adentro. Las filas anteriores quedan Con cobro, con
  sus snapshots y movimientos intactos.
- `GET /tenant/context` incluye la modalidad de cada playa; `TenantScope.modalidad` la lleva a cada pedido.
- `FREE_MODE_BLOCKED` (`endpoint-policy.ts`, por clase y handler): el `TenantInterceptor` responde
  `403 MODALIDAD_GRATUITA` a esas escrituras y simuladores en una playa gratuita, para cualquier rol.
  Las lecturas no se bloquean en el backend; la interfaz no muestra caja ni historial de cobros en
  una playa gratuita (la historia se conserva y vuelve a verse si la playa vuelve a cobrar).
- Dentro de la transacción: `exigirCobro` (bloqueo de caja 718904 exclusivo + lectura de la playa) en
  `BoxListsService.applyTicketPayment`, `updateBox`, `removeOtherPayment`, `MovimientosService.create`,
  apertura de turnos, cajas y movimientos de fondo, y en la creación de cobros QR y por alias.
  `modalidadParaIngreso` (718903 compartido) decide con qué nace un ingreso: gratuito no captura
  tarifas, así que entra sin tarifas configuradas.
- Por estadía: `priceRegistration` y `plannedPriceForRegistration` rechazan las gratuitas con
  `ESTADIA_GRATUITA` (cubre cierre con cobro, descuentos, pago parcial, anticipos, QR, alias y «Se fue
  antes»); la salida gratuita rechaza las con cobro con `ESTADIA_CON_COBRO`.
- `updateSchedule` en una playa gratuita solo acepta `barcodeTicketsEnabled`; `getSchedule` devuelve la
  entrega de comprobantes apagada (lo guardado se conserva para cuando vuelva a cobrar).

## Transiciones

`TenancyService.cambiarModalidad` toma exclusivos 718903 y 718904 (el mismo orden que configuración y
contingencia) y bloquea la fila de la playa. Los ingresos y toda operación de dinero leen la modalidad
con esos mismos bloqueos: terminan antes del cambio (y el cambio los ve) o empiezan después (y ven la
modalidad nueva). Así no se cuela un turno, un cobro o un ingreso con cobro después de verificar.

**Pasar a Gratuito se bloquea** mientras haya algo que después no podría cerrarse ni acreditarse:
turnos abiertos, cajas físicas abiertas, estadías por hora con cobro adentro, Día/Sem/Mes sin retirar,
cobros QR `PENDIENTE` o transferencias al alias `ESPERANDO`/`REVISION`. Cada bloqueo trae cantidad y la
acción que lo resuelve; el sistema no cierra turnos, no borra historia ni crea ajustes.

**Avisos que no bloquean**: saldos de inquilinos y recibos de clientes pendientes (quedan registrados,
consultables, y se pueden cobrar volviendo a Con cobro) y equipos con contingencia preparada.

**Volver a Con cobro** no tiene bloqueos. Avisa las estadías gratuitas que siguen adentro (salen sin
cargo, con Registrar salida) y los tipos de vehículo sin tarifas (sus ingresos se rechazan hasta
cargarlas). Turnos, sueldos y tarifas guardados vuelven tal como estaban.

## Offline, comprobantes y asistente

- El modo sin conexión se prepara automáticamente en ambas modalidades. En gratuito permite entradas
  por patente y salidas sin tarifas, importes, medio de pago, movimientos ni caja. Incluye los vehículos
  que ya estaban adentro, incluso por tarjeta física; la salida libera su tarjeta. No emite comprobantes.
  El snapshot conserva la modalidad de la playa y de cada estadía. Una estadía gratuita también puede
  salir sin cobro desde una contingencia preparada después de volver a Con cobro.
  Si la modalidad cambia durante la contingencia, sincronizar responde `409 MODALIDAD_CAMBIADA` en
  ambos sentidos; los pendientes se conservan para revisión y requieren restaurar la modalidad
  original para sincronizar. Los reintentos siguen siendo atómicos e idempotentes.
  El servidor no conoce operaciones sin sincronizar: las contingencias preparadas no bloquean el
  cambio de modalidad y el diálogo avisa cuántos equipos tienen una preparada.
- Una playa gratuita no emite comprobantes: `issueParkingReceipt` y el recibo de pagos de inquilinos
  (`emitirComprobante`) están en `FREE_MODE_BLOCKED`, y el frontend no ofrece la entrega. Si una estadía
  entró gratis y sale cuando la playa ya volvió a cobrar, su constancia lleva `modalidad: 'GRATUITO'` y
  `total`/`collected` en `null`; comprobantes y el frontend no dibujan el bloque de importes ni la
  leyenda fiscal.
- El asistente recibe la modalidad; en una playa gratuita no ofrece caja, importes ni cierres de turno.

## Clientes frecuentes y panel

La entrada de una playa gratuita pide apellido, DNI y modelo en vez de WhatsApp. `GET
/tickets/registrations/frequent` busca también por DNI, devuelve `documentoCustomer` (el último
cargado) y cuenta como identificado a quien dejó su DNI, igual que a quien dejó su teléfono; el
diálogo de entrada lo precarga en el campo DNI. El Panel de una playa gratuita es el mismo panel con el
movimiento en lugar de lo cobrado (ver docs/panel.md). Mientras la playa sea gratuita, la interfaz no
muestra importes tampoco de estadías anteriores al cambio (Últimos movimientos, la última salida y el
historial de movimientos, con su detalle: sin precio, cobros ni ajustes).

«Corregir registro» ofrece solo Patente, Tipo de vehículo y Eliminar, sin el importe en el
encabezado ni en las ayudas. Del lado del servidor, una estadía gratuita (o de una playa que hoy es
gratuita) arma el resumen de la corrección sin hablar de importes, cobros ni comprobantes
(`CorreccionesService.sinPlata`). Sin conexión, la entrada lleva apellido, DNI y modelo, escritos a
mano y opcionales (sin patente, el apellido es obligatorio); la copia local trae esos datos de los
vehículos que ya estaban adentro.

## Planilla de vehículos

`GET /tickets/registrations/planilla?desde&hasta&estado=TODAS|ENTRADAS|SALIDAS|PRESENTES&operador&tipo&q&page&limit`
(solo administración, `/admin/vehiculos` en el frontend): entradas, salidas y vehículos adentro con
permanencia (hasta ahora para los que siguen adentro) y operador de cada movimiento, sin importes,
con exportación a Excel. El `resumen` trae entradas, salidas, presentes y `permanenciaMediana`
(mediana en minutos de las salidas del rango, `null` si no hubo). Sirve en ambas modalidades. `q`
busca por patente, código de tarjeta, apellido y DNI (con o sin puntos); la pantalla dice «Patente o
apellido», y «Patente, apellido o DNI» en la playa gratuita (las tarjetas ya no se ofrecen).
La pantalla comparte sus piezas visuales con Frecuentes (`src/components/planilla/planilla-ui.tsx`
del frontend) para que las dos planillas se vean igual.

## Solo cocheras mensuales (SOLO_INQUILINOS)

Una tercera modalidad para playas que trabajan únicamente con inquilinos. Se elige en el mismo diálogo
de la plataforma, que ahora ofrece las otras dos modalidades y consulta los pendientes del destino
elegido (`GET /tenancy/playas/:id/modalidad?destino=SOLO_INQUILINOS`; sin `destino`, el de siempre).
Migración `1790000061000-solo-inquilinos`: amplía el CHECK de `playas.modalidad`. Las estadías siguen
siendo `CON_COBRO` o `GRATUITO`: en esta modalidad no entra ninguna.

- **Se mantiene**: Inquilinos (cuentas, cargos, pagos, recibos y deudas), caja, turnos, gastos e
  ingresos, cobros QR y por alias, comprobantes (los recibos de inquilinos usan la misma configuración
  de entrega), usuarios, MercadoPago y Mi plan. `exigirCobro` la deja pasar.
- **Se corta** (`SIN_TICKETS_BLOCKED`, `403 MODALIDAD_SOLO_INQUILINOS`): entradas por patente y tarjeta,
  salidas, cierres, descuentos, anticipos, correcciones de estadías, tarifas y simuladores, tipos de
  vehículo, Día/Sem/Mes, escáner, reconocimiento de patentes y la preparación del modo sin conexión.
  `modalidadParaIngreso` lo vuelve a comprobar dentro de la transacción del ingreso. Las lecturas
  siguen abiertas: la historia de cuando la playa recibía vehículos se conserva.
- **Bloqueos para pasar**: Inquilinos desactivado (`INQUILINOS_DESACTIVADOS`), cualquier estadía
  adentro (`ESTADIAS_ADENTRO`), Día/Sem/Mes sin retirar y cobros de estadías por QR o alias esperando.
  Aviso: equipos con contingencia preparada (sincronizar después responde `MODALIDAD_CAMBIADA`).
- Mientras la playa sea solo de cocheras mensuales no se puede apagar Inquilinos
  (`INQUILINOS_REQUERIDOS`) ni asignarle un plan sin cocheras (`PLAN_SIN_COCHERAS`).
- Configuración inicial: `pasosDe(modalidad)` saca tipos de vehículo, tarifas y pases; el estado los
  devuelve en `pasos` y terminar no los exige.
- Frontend: `useTenant().ticketsHabilitados` es `false`. Sin Entradas y salidas, Panel (se arma con
  estadías), Tarifas, Vehículos, Frecuentes, Tipos de vehículo, avisos de vehículos ni modo sin
  conexión; esas páginas redirigen a Inquilinos (`exigirTickets`), que es su mostrador.
- El asistente recibe la modalidad y no ofrece las consultas de vehículos activos ni de importes.

## Pruebas

- `src/tenancy/modalidad.spec.ts`, `src/tickets/salida-gratuita.spec.ts`, `endpoint-policy.spec.ts`.
- `test/modalidad.integration.cjs` (PostgreSQL temporal, RLS, guard e interceptor): ingresos gratuitos
  por patente y tarjeta sin tarifas, salida sin caja ni movimientos, reintentos y salidas simultáneas,
  liberación de tarjeta, permisos del cambio, aislamiento entre empresas y playas, endpoints
  financieros bloqueados, transiciones con pendientes, historia intacta, estadía gratuita después de
  volver a cobrar, carrera ingreso/cambio, contingencia y planilla.
