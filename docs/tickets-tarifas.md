# Tickets y tarifas

## Operación

La ficha física y la patente identifican una misma entidad: la estadía. El primer escaneo abre la estadía; el segundo abre el panel de cobro. Confirmar efectivo, transferencia o cortesía es lo que cierra y libera la ficha. Escanear requiere autenticación; registrar dinero requiere un usuario.

Los anticipos se cargan como **total acumulado**. Aumentarlo cobra la diferencia. Reducirlo exige medio de devolución y motivo, y agrega un ajuste negativo. Si el anticipo supera la tarifa final, el cierre exige confirmar cómo se devuelve el excedente. Una cortesía registra el importe bonificado sin sumarlo a lo cobrado ni al efectivo del turno.

El cierre bloquea la estadía y guarda salida, movimientos y caja dentro de una transacción. Un cierre repetido no vuelve a cobrar. Si el precio o lo cobrado cambió desde la vista previa, se actualiza el resumen y se debe confirmar nuevamente.

## Tarifas

Cada entrada nueva guarda una copia de las tarifas y los horarios. Editarlos después no cambia esa estadía, salvo que al aplicar se marque «Aplicar también a los N vehículos que están adentro»: entonces cada estadía activa pasa a la tarifa nueva y se recalcula entera, desde su entrada (la copia conserva `capturedAt`). Lo ya cobrado se sigue descontando y un pago de más se devuelve al cerrar. Una estadía que la tarifa nueva no cubre (vehículo desactivado sin precios) conserva la suya. La Actividad registra cuántas se actualizaron y cuántas no. La configuración permite elegir horario de entrada o salida para determinar día/noche; se conserva EXIT como valor inicial compatible. La franja diurna incluye la hora inicial y excluye la final; admite horarios que cruzan medianoche.

La tarifa específica de día/noche prevalece sobre la general solamente para el mismo límite de minutos. No se permiten duplicados en el mismo vehículo, horario y duración. Se conserva la tolerancia existente y el mecanismo de escalones, limitando una combinación parcial al precio de la franja que la cubre.

En la franja recurrente, FIXED cobra el precio ingresado por cada unidad adicional. DERIVED calcula ese precio a partir de las franjas anteriores, con el precio ingresado como respaldo. Las filas existentes conservan DERIVED y las nuevas usan FIXED por defecto. El simulador administrativo consulta el cálculo del backend.

## Compatibilidad y despliegue

Cambios aditivos de esquema: `ticket_registrations.pricingSnapshot`, `entryMode`, `appliedPricingDayType`, `legacyCollectedOffset`; `ticket_price_brackets.recurringPriceMode`; `ticket_schedule_settings.pricingDayTypeBasis`. No se eliminan columnas históricas. El proyecto mantiene su configuración actual de TypeORM `synchronize: true`; no se ejecutó la aplicación contra la base del proyecto durante estas pruebas.

Las estadías anteriores sin copia de tarifas siguen usando la configuración actual y el panel lo informa. Un anticipo antiguo guardado solamente como escalar se conserva mediante un saldo inicial; no se inventan movimientos ni fechas históricas. No se recalculan turnos ya cerrados.

Actualizar backend y frontend juntos: el escaneo ahora devuelve `requiresClose` y `registrationId`, y el cierre requiere `expectedPrice` y `expectedCollected`, tomados de `close-summary`. El nuevo campo opcional `refundMetodo` confirma una devolución. Los dispositivos con token pueden abrir/consultar, pero el cobro lo confirma el operador autenticado.

Las respuestas de caja incluyen `ticketMovements` del día argentino. La planilla presenta cada anticipo, saldo y ajuste en su fecha real; las cortesías aparecen con importe cero. Conserva la presentación histórica cuando no hay movimientos ni copia de tarifas. Los datos históricos que nunca registraron cuándo se cobró un anticipo no permiten reconstruir esa fecha automáticamente.

## Verificación

Backend:

```powershell
pnpm build
pnpm exec tsc --noEmit --incremental false
pnpm exec jest --runInBand pricing.spec.ts
node --test test/tickets.integration.cjs
```

La integración crea un PostgreSQL temporal, prueba los servicios reales y lo elimina al terminar. No lee `.env`. Por defecto busca PostgreSQL 18 en Windows; `PG_TEST_BIN` permite indicar otra carpeta de binarios. Cubre doble cierre, caja concurrente, rollback, anticipos y devoluciones, cortesía, patentes duplicadas, tarifas congeladas, valores desactualizados, registros anteriores y anticipos en otra fecha.

Frontend, desde su propia carpeta:

```powershell
pnpm exec tsc --noEmit --incremental false
node --test test/ticket-box-rows.test.cjs
pnpm build
```

El build del frontend omite tipos/lint por configuración preexistente, por eso se ejecuta TypeScript por separado. No usar el e2e de ejemplo de Nest para estas comprobaciones: importa AppModule y puede conectarse a la base configurada.


## Configuración unificada de tarifas

Administración → **Tarifas** (/admin/tarifas) reemplaza las pestañas de configuración dispersas. Tiene **Por tiempo** y **Día / semana / mes**. El enlace anterior /admin/tickets redirige a su nueva ubicación; sus pestañas de tarjetas, vehículos y comprobantes redirigen a Configuración.

**Por tiempo** muestra siempre precios vigentes. Editar abre un borrador completo: método único (hora/fracción iniciada, proporcional o lista de precios), importes por vehículo, horarios, tolerancia y un único criterio de cruce de día/noche. Períodos completos se conserva como opción avanzada. Los modos guardados se mantienen; abrir y cancelar no convierte tarifas. El cambio a mismo precio todo el día exige confirmar el reemplazo de precios nocturnos en el borrador. SPLIT se conserva aunque coincidan importes porque cuenta cada tramo por separado.

Las franjas personalizadas generan su nombre desde la duración. Las existentes conservan nombre e importe si no se editan. La regla final se presenta como precio total fijo o adicional por período; DERIVED se mantiene para configuraciones anteriores. El motor de cálculo no cambia. La tolerancia afecta precios por duración y períodos iniciados, no proporcional ni completos. Además, `sinCobroEnTolerancia` (activo por defecto, migración 1790000051000) hace que una estadía más corta que la tolerancia no se cobre, en cualquier método; viaja en la copia de tarifas de cada estadía y las copias anteriores, sin el dato, se cobran como antes. El cálculo sin conexión se regenera con `node scripts/build-offline-pricing.cjs`. Reglas de permanencia continúa retirada: stay.enabled se fuerza a false para nuevas configuraciones/simulaciones; los snapshots históricos no se alteran.

El simulador muestra vigente y borrador para el mismo vehículo, entrada y duración. Incluye precios y horarios todavía sin guardar; no registra estadías ni movimientos. Cambiar campos invalida el resultado anterior. **Aplicar a los próximos ingresos** guarda la configuración entera dentro de una transacción. Una revisión evita pisar cambios de otro administrador y conserva el borrador en caso de conflicto. Las estadías con pricingSnapshot mantienen sus reglas, salvo que se pida pasarlas a la tarifa nueva (`aplicarAActivos`); las antiguas sin copia siguen utilizando tarifas actuales, como antes.

API administrativa: GET /tickets/tariff-plan devuelve revision, schedule y brackets. PATCH recibe expectedRevision, schedule y brackets y devuelve el plan actualizado; un conflicto devuelve TARIFF_PLAN_CHANGED (409). POST /tickets/tariff-plan/simulate recibe vehicleType, entryAt, elapsedMinutes y opcionalmente plan (schedule/brackets); sin plan consulta vigente. No admite cambios a flags de operación ni receiptDelivery. La simulación puede evaluar el vehículo elegido sin exigir precios de otros; el guardado comprueba la cobertura de los vehículos habilitados.

**Día / semana / mes** conserva precios independientes por unidad y alta/edición/eliminación desde sus ventanas. Permanecer 24 horas por tiempo no contrata automáticamente un pase de día.

## Operación simple por defecto

Playas nuevas: Auto disponible, tickets físicos y turnos apagados y ningún precio de ejemplo activo. Primero hay que cargar tarifas; la falta de precios bloquea ingresos y no implica estacionar gratis. Configuración → Operación permite habilitar turnos/tarjetas y administrar vehículos. Configuración → Comprobantes administra WhatsApp, QR e impresión. Caja reúne ingresos/gastos, planilla e historial, accesible aunque los turnos estén apagados.

La migración SimpleOperationDefaults1790000016000 cambia solamente los DEFAULT de las dos columnas; no actualiza las elecciones de playas existentes. La configuración implícita cuando no hay fila también usa false. No se conecta a una base real para realizar pruebas.

## Migración de vehículos configurables

`FlexibleVehicleTypes1790000000000` se ejecuta antes de `synchronize`. Convierte `vehicleType` de enum a varchar(32) mediante cast conservando sus valores y nulos en las cinco tablas de tickets; crea el catálogo con Auto y Camioneta. Los tipos anteriores no se eliminan. La reversión automática se rechaza porque podría perder categorías personalizadas. Nuevas columnas JSONB: `ticket_schedule_settings.pricingOptions` y `ticket_registrations.pricingBreakdown`.

Pruebas adicionales: `pnpm exec jest --runInBand pricing` cubre el motor anterior y las opciones nuevas. La integración verifica además migración con datos existentes, simulación sin efectos y cierre de patentes/tickets de una categoría desactivada con sus reglas originales. Las pruebas de base usan exclusivamente PostgreSQL temporal.


### Cámara para entrada o salida

En la pantalla de tickets, Escanear patente abre la cámara y consulta GET /tickets/registrations/plate-status/:plate.
La consulta se limita a la playa actual, normaliza mayúsculas/separadores y compara la patente exacta:
sin activos abre Registrar entrada; con un activo abre el cobro por hora o el detalle del abono por día/semana/mes.
Con varios activos muestra una elección. No usa las equivalencias de la búsqueda aproximada (O/0, I/1) para decidir
qué vehículo cobrar, ni interpreta una consulta fallida como una entrada nueva. La lectura no cobra ni registra sola.
Sin coincidencia exacta devuelve `similares`: los activos a 1 o 2 caracteres (`patentesParecidas`), que las pantallas ofrecen antes de registrar una entrada.

El buscador de Cobrar salida (GET /tickets/registrations/active/search?q=) devuelve primero las que coinciden por patente,
casillero, apellido o ficha y, si el texto tiene al menos 5 caracteres de patente, hasta 5 activas parecidas marcadas
`parecida: true`, sin repetir. En el celular tiene la cámara al lado del campo: la patente leída se escribe en el buscador.
El operador elige; nunca se cobra una parecida sola.

Registrar entrada reúne patente y búsqueda de clientes frecuentes en un campo. Las sugerencias aparecen debajo,
con consultas demoradas 250 ms y descarte de respuestas obsoletas. La coincidencia exacta carga los datos guardados;
apellido, teléfono y vehículo siguen editables antes de confirmar. Los botones de vehículo usan la configuración
de la playa y solo ofrecen tipos habilitados.

## Pago híbrido al salir

El cierre con `closeType: 'PAYMENT'` acepta, en lugar de `metodo`, `pagos` con dos partes de medios distintos (`[{ metodo: 'CASH', importe }, { metodo: 'TRANSFER', importe }]`), como el cobro de la cuenta de un inquilino. Tienen que sumar exactamente el saldo; si no, se rechaza sin registrar nada. Se crea un movimiento `SALDO` por parte y solo la parte en efectivo suma a la caja del turno. Sin `pagos` el cierre funciona como siempre con un solo medio.

Con QR o alias el resto no se puede cerrar junto con el efectivo: esos cobros se acreditan después. Para eso está `POST /tickets/registrations/:id/pago-parcial` (`cobrarParteEnEfectivo`, operador incluido): registra la parte en efectivo como `SALDO` y la suma a la caja, sin registrar la salida, con el mismo control de importe que el cierre (`TICKET_PRICE_CHANGED`). Tiene que ser menor que el saldo y no puede haber un QR o alias esperando. Después el front pide el QR o la espera del alias, que cobran el saldo restante y, al acreditarse, registran la salida como siempre. Si no se pagan, el efectivo queda cobrado y el resto se cobra con otro medio.

## Corregir patente o tipo al cobrar

En Cobrar salida, «Corregir» patente o tipo (`PATCH /tickets/registrations/:id/datos`, operador incluido) corrige una estadía abierta que se cargó mal. La patente se guarda en sus tres columnas (`normalizePlate`/`toSearchKey`) y no puede quedar igual a otra estadía adentro (`DUPLICATE_ACTIVE_PLATE`). Con otro tipo de vehículo la copia de tarifas de la estadía pasa a las franjas actuales de ese tipo, conservando el horario y las opciones que tenía al entrar (la copia es de un solo tipo); se exige que el tipo esté habilitado y tenga precio con la misma regla que al entrar. Lo cobrado y los descuentos se conservan y el saldo se recalcula. No se permite con un QR o alias esperando el pago ni en estadías de tarjeta (solo el tipo). Queda en la Actividad como `ESTADIA_DATOS_CORREGIDOS`.

## Corregir un pase por día, semana o mes

Un pase que sigue adentro se corrige como una estadía por hora, desde su detalle («Estadía activa» → «Corregir»): `PATCH /tickets/registrationForDays/:id/datos` (`corregirPase`, operador incluido; no en modalidad gratuita ni «Solo cocheras mensuales»). Admite la patente, el tipo de vehículo y `desde`, el momento real en que entró (se olvidaron de cargarlo y lo cargaron después). El tipo recalcula el precio con la tarifa vigente de ese tipo y solo mientras el pase no está cobrado (`PASE_PAGADO`: pagado, el precio ya entró a la caja y se corrige con Corregir registro). `desde` solo va hacia atrás de cuando se cargó (`DESDE_POSTERIOR`), hasta 90 días, así que puede ser de otro mes (`DESDE_MUY_ANTERIOR`, `DESDE_MAX_DIAS`): adelanta el vencimiento y nunca lo estira más allá de lo cobrado. Se guarda en la columna `desde` (migración `InicioPases1790000062000`; null = desde `createdAt`) y no cambia `dateNow`, la fecha de alta que usan la planilla de caja, los resúmenes y el corte de planillas. El vencimiento estimado se cuenta desde `desde`, y el comprobante de entrada emitido después lo usa como hora de entrada. No se corrige con un QR o alias esperando el pago ni con la salida registrada (`PASE_RETIRADO`). Queda en la Actividad como `PASE_CORREGIDO` con lo que tenía y lo nuevo. El detalle del pase muestra la fecha y hora de inicio y de vencimiento.

Una estadía por hora que era un pase (el cliente contrató 24 horas y se cargó «Por hora») pasa a Día/Sem/Mes desde su cobro, con «Era por día»: `POST /tickets/registrations/:id/pase` (`pasarAPase`, operador incluido, mismas exclusiones de modalidad) con el tipo y las cantidades del pase, como en el alta. En una transacción crea el pase sin cobrar con la misma patente, tipo y cliente, `desde` = la entrada de la estadía y `dateNow` = hoy, y quita la estadía por hora con las reglas de `eliminarEstadiaPorError` (abierta, sin cobros ni anticipos, sin QR o alias esperando; no de tarjeta). Si falta la tarifa del pase no cambia nada. Queda en la Actividad como `ESTADIA_PASADA_A_PASE`, con la entrada, el pase, su precio y lo que hubiera cobrado por hora (`importePorHora`). Borrar un pase (`removeRegistrationForDay`, solo administración) queda como `PASE_ELIMINADO`.

«Se fue antes» es para el auto que se fue sin que nadie registrara la salida: el sistema siguió contando y ahora cobraría de más. `GET /tickets/registrations/:id/salida-anterior` (`opcionesSalidaAnterior`) arma las tarifas que pudo haber pagado: cada franja del vehículo que la estadía ya pasó y, después de la última, una por cada repetición de la franja recurrente («Hora + 2 × Extra», hasta 12); con cobro por unidad, una por unidad. Cada opción lleva la hora en que esa tarifa terminaba (`salidaEn`) y su importe sale del mismo `priceRegistration` del cobro a esa hora (copia de tarifas de la estadía, descuentos); solo quedan las que cuestan menos que ahora. `POST` a la misma ruta (`registrarSalidaAnterior`, operador incluido y empresa suspendida también) recibe el cuerpo del cierre (`expectedPrice`, `expectedCollected`, `closeType`, `metodo`/`refundMetodo`) más `salidaEn`, que tiene que caer entre la entrada y ahora (`SALIDA_ANTES_DE_ENTRADA`, `SALIDA_FUTURA`), y cobra y registra la salida con esa hora en la misma transacción (`cerrarEnTransaccion` con `salidaEn`, como los pagos externos). No se permite con un QR o alias esperando el pago (`COBRO_EN_CURSO`). El pago entra ahora, en el turno y la caja del día de quien lo registra: suele ser el efectivo que ya estaba en el cajón y daba sobrante al contar. Queda en la Actividad como `SALIDA_CON_HORA_ANTERIOR`, con la salida, lo cobrado y lo que se hubiera cobrado ahora. Las opciones que repiten la franja abierta traen `repeticiones` (1, 2, …): el mostrador las muestra como un contador sobre la última tarifa. El cierre acepta también `pagos` (efectivo + transferencia); con QR o alias el mostrador cobra la tarifa como anticipo (`anticipoMinutos` = los minutos de la opción) y, acreditado, registra la salida sin cobro.

Un auto que se va sin entrada registrada se cobra igual, también sin la hora exacta: `GET /tickets/tarifas-sin-entrada?vehicleType=` (`tarifasSinEntrada`, operador incluido; no con la empresa suspendida, porque abre una estadía, ni en modalidad gratuita) devuelve cada franja del vehículo con su importe y, si hay una que se repite, `repeticion` con el total para 1 a 12 repeticiones después de la última (`base` minutos). Los importes salen de `calculateStayPrice` con entrada = ahora menos la duración. El mostrador crea la entrada, la corrige a esa antigüedad menos dos minutos (para quedar adentro de la tarifa, no en el borde) y abre el cobro normal.
