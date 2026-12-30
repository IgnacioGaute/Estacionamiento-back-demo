// Operator permissions are explicit. New handlers default to administrator-only.
// Use controller metadata, not the URL spelling (Express also accepts mixed case/trailing slashes).
export const OPERATOR_ENDPOINTS: Record<string, readonly string[]> = {
  AssistantController: ['chat', 'stream'],
  // Solo anotar desde dónde abrió el sistema: activar notificaciones es de la administración.
  NotificacionesController: ['apertura'],
  TicketsController: [
    'receiptHistory',
    'prepareOffline',
    'syncOffline',
    'finishOffline',
    'issueParkingReceipt',
    'getVehicleTypes',
    'getSchedule',
    'findAll',
    'findAllRegistrationForDay',
    'createRegistrationForDay',
    'retireRegistrationsForDay',
    'updateTicketStatus',
    'addAdvancePayment',
    'findAllTicketPrice',
    'previewPrice',
    'findAllPriceBrackets',
    'findAllRegistrations',
    'createRegistrationByPlate',
    'searchActiveRegistrations',
    'getPlateStatus',
    'getCloseSummary',
    // La entrada que se cargó tarde, desde el mismo panel de cobro (ver corregirEntradaOlvidada).
    'corregirEntrada',
    // La patente o el tipo cargados mal, también desde el cobro (ver corregirDatosEstadia).
    'corregirDatos',
    // Lo mismo en un pase por día, semana o mes, y una estadía por hora que era un pase.
    'corregirPase',
    'pasarAPase',
    'discountRegistration',
    // La parte en efectivo de un pago híbrido con QR o alias (ver cobrarParteEnEfectivo).
    'pagoParcial',
    'closeRegistrationByPlate',
    // «Se fue antes»: las tarifas posibles y la salida con la tarifa elegida (ver registrarSalidaAnterior).
    'opcionesSalidaAnterior',
    'tarifasSinEntrada',
    'registrarSalidaAnterior',
    // La salida de una estadía que ingresó gratis (ver registrarSalidaGratuita).
    'registrarSalida',
    // Cómo se inició la salida, para las métricas (ver marcarOrigenSalida).
    'marcarOrigenSalida',
    'getFrequentCustomers',
    'getPlateHistory',
    'findOne',
  ],
  ScannerController: ['startScanner'],
  // El historial de movimientos y las correcciones de registros: todos los que operan las piden;
  // el servicio decide si se aplican o quedan para revisión. Resolver las pendientes
  // (resolverCorreccion) es de administración.
  OperacionesController: ['historialMovimientos', 'detalleEstadia', 'detallePase', 'transferenciasParaCorreccion', 'previsualizarCorreccion', 'corregir'],
  // detectarTipo: el tipo y el modelo sugeridos para una entrada, a partir de la foto del escaneo.
  PlateRecognitionController: ['scan', 'detectarTipo'],
  CustomersController: [
    'findAll',
    'getCustomerthird',
    'findOne',
    'findInterest',
  ],
  ParkingOwnersController: [
    'getOwnersAvailableForRent',
    'findAllOwnerParkingType',
  ],
  ParkingRentersController: ['findAllRenterParkingType'],
  ReceiptsController: [
    'updateByOwner',
    'findAllPendingReceipts',
    'findReceipts',
  ],
  BoxListsController: [
    'findOne',
    'findBoxByDate',
    'createOtherPayment',
    'findAllOtherPayment',
    'updateOtherPayment',
    'removeOtherPayment',
  ],
  NotesController: [
    'create',
    'findAll',
    'findOne',
    'update',
    'remove',
    'getTodayNotes',
    'unread',
    'markRead',
    'markAllRead',
  ],
  // estadiasAbiertas: el operador repasa, al cerrar su turno, las entradas suyas que siguen abiertas.
  // conciliacion: cómo se llega al esperado, después de cargar el conteo (responsable o admin).
  TurnosController: ['open', 'comparar', 'close', 'getCashContext', 'getMyOpenTurno', 'estadiasAbiertas', 'conciliacion'],
  TenantContextController: ['context'],
  // El operador ve la lista (sin los totales de la playa), lo que debe y lo que pagó cada
  // inquilino, le cobra y le entrega el recibo. El estado de cuenta con sus movimientos, saldo
  // inicial, ajustes, devoluciones, anulaciones y cargar abonos quedan para administración.
  CuentasController: [
    'resumen',
    'mostrador',
    'registrarPago',
    'emitirComprobante',
  ],
  // El cajero genera y consulta el QR de cobro. Conectar o desconectar la cuenta NO está acá:
  // eso es del administrador (MercadoPagoController queda, por omisión, sólo para administradores).
  CobrosMercadoPagoController: [
    'crearCobro',
    'consultarCobro',
    'cancelarCobro',
  ],
  // El cobro por transferencia al alias. Activarlo y cargar el alias (MercadoPagoController) es
  // del administrador; que la empresa lo tenga habilitado lo verifica el servicio en cada pedido.
  VerificacionAliasController: [
    'disponibilidad',
    'iniciarCobro',
    'cobroDeEstadia',
    'consultarCobro',
    'asignarTransferencia',
    'ampliarBusqueda',
    'cancelarCobro',
  ],
};

// Lo único que puede hacer una empresa suspendida, cualquiera sea el rol: ver por qué está
// suspendida y cómo regularizar (MiPlanController), y terminar lo que quedó abierto —buscar y
// cobrar la salida de los autos que están adentro, entregar su comprobante, cerrar el turno—. Nada
// que abra una estadía nueva ni que cambie la configuración. Mismo criterio que OPERATOR_ENDPOINTS:
// clase y handler, nunca la URL. El escáner está porque el segundo escaneo prepara una salida; el
// primero (que abriría una estadía) lo rechaza el servicio con el scope `suspendida`.
export const SUSPENDED_ENDPOINTS: Record<string, readonly string[]> = {
  TenantContextController: ['context'],
  MiPlanController: [
    'estado',
    'pagarConMercadoPago',
    'pagarConQr',
    'verificarQr',
    'pedirTransferencia',
    'verificarTransferencia',
    'cancelarTransferencia',
    'verificarPagos',
    'desactivarDebito',
  ],
  UsersController: ['findOne', 'updatePassword'],
  // Leer los avisos (la plataforma le escribe también a una cuenta suspendida) y las notificaciones.
  NotesController: ['findAll', 'unread', 'markRead', 'markAllRead'],
  NotificacionesController: ['estado', 'registrar', 'quitar', 'probar', 'apertura'],
  TicketsController: [
    'getVehicleTypes',
    'getSchedule',
    'findAllRegistrations',
    'searchActiveRegistrations',
    'getPlateStatus',
    'getCloseSummary',
    'corregirEntrada',
    'corregirDatos',
    'pagoParcial',
    'closeRegistrationByPlate',
    'opcionesSalidaAnterior',
    'registrarSalidaAnterior',
    'registrarSalida',
    'marcarOrigenSalida',
    'issueParkingReceipt',
    'findOne',
  ],
  ScannerController: ['startScanner'],
  CobrosMercadoPagoController: [
    'crearCobro',
    'consultarCobro',
    'cancelarCobro',
  ],
  VerificacionAliasController: [
    'disponibilidad',
    'iniciarCobro',
    'cobroDeEstadia',
    'consultarCobro',
    'asignarTransferencia',
    'ampliarBusqueda',
    'cancelarCobro',
  ],
  TurnosController:['open', 'comparar', 'close', 'getCashContext', 'getMyOpenTurno', 'estadiasAbiertas', 'conciliacion'],
  BoxListsController: ['findOne', 'findBoxByDate'],
  // El historial y las correcciones de lo que ya pasó: no abren estadías ni cambian la configuración.
  OperacionesController: ['historialMovimientos', 'detalleEstadia', 'detallePase', 'transferenciasParaCorreccion', 'previsualizarCorreccion', 'corregir', 'resolverCorreccion'],
};

// Lo que una playa en modalidad gratuita no puede hacer, cualquiera sea el rol (ver
// src/tenancy/modalidad.ts): tarifas y simuladores, cobros, anticipos, descuentos, cortesías y
// devoluciones, caja, turnos, comisiones, cuentas corrientes, recibos de clientes y cobros con
// MercadoPago, y la entrega de comprobantes. Las lecturas no están: el administrador conserva el historial financiero previo.
// Mismo criterio que las listas de arriba: clase y handler. Los embudos de dinero vuelven a
// comprobarlo dentro de su transacción (exigirCobro), así que esta lista es la primera barrera,
// no la única. La facturación SaaS (MiPlan, Suscripciones) no depende de la modalidad.
export const FREE_MODE_BLOCKED: Record<string, readonly string[]> = {
  TicketsController: [
    'updateTariffPlan',
    'simulateTariffPlan',
    'createTicketPrice',
    'updateTicketPrice',
    'removeTicketPrice',
    'simulatePrice',
    'previewPrice',
    'createPriceBracket',
    'updatePriceBracket',
    'removePriceBracket',
    'previewPlannedPrice',
    'addAdvancePayment',
    'discountRegistration',
    'pagoParcial',
    'closeRegistrationByPlate',
    'opcionesSalidaAnterior',
    'tarifasSinEntrada',
    'registrarSalidaAnterior',
    'createRegistrationForDay',
    'retireRegistrationsForDay',
    'updateTicketStatus',
    'removeRegistrationForDay',
    'corregirPase',
    'pasarAPase',
    // Una playa gratuita no entrega comprobantes de entrada ni de salida.
    'issueParkingReceipt',
  ],
  TurnosController: ['open', 'comparar', 'close', 'createCaja', 'updateCaja', 'addCashMovement', 'conciliacion'],
  // Sin caja no hay recaudación que analizar.
  AssistantController: ['analizarRecaudacion'],
  // Sin cobros no hay medios ni efectivo que corregir ni transferencias que buscar.
  OperacionesController: ['transferenciasParaCorreccion'],
  BoxListsController: [
    'configurarComisiones',
    'createBox',
    'updateBoxByDate',
    'updateBox',
    'createOtherPayment',
    'updateOtherPayment',
    'removeOtherPayment',
  ],
  CuentasController: [
    'previsualizarAbonos',
    'registrarPago',
    'registrarSaldoInicial',
    'registrarAjuste',
    'registrarDevolucion',
    'anular',
    'cargarAbonos',
    'emitirComprobante',
  ],
  // Clientes mensuales: el alta y los cambios generan recibos y precios de cochera.
  CustomersController: ['create', 'update', 'remove', 'softDelete', 'restoredCustomer', 'createInterest'],
  ReceiptsController: ['updateByOwner', 'cancelReceiptByOwner', 'generateReceiptsManual', 'deleteReceipt'],
  ParkingOwnersController: ['createOwnerParkingType', 'updateOwnerParkingType', 'removeOwnerParkingType'],
  ParkingRentersController: ['updateAmount', 'createRenterParkingType', 'updateRenterParkingType', 'removeRenterParkingType'],
  CobrosMercadoPagoController: ['crearCobro'],
  VerificacionAliasController: ['iniciarCobro', 'asignarTransferencia', 'ampliarBusqueda'],
  MercadoPagoController: [
    'crearCajaQrConUbicacion',
    'crearCajaQr',
    'configurarVerificacionAlias',
    'conectar',
    'aceptarCondiciones',
  ],
};

// Lo que una playa «Solo cocheras mensuales» no puede hacer: no tiene vehículos de rotación, así
// que no hay entradas, salidas, tarifas por hora, estadías por día, semana o mes, escáner de
// patentes ni modo sin conexión (que solo registra estadías). Siguen Inquilinos, caja, turnos,
// MercadoPago y comprobantes (los recibos de los inquilinos usan la misma configuración). Las
// lecturas quedan abiertas: la historia de cuando la playa tenía estadías se sigue consultando.
// El ingreso lo vuelve a comprobar dentro de su transacción (modalidadParaIngreso).
export const SIN_TICKETS_BLOCKED: Record<string, readonly string[]> = {
  TicketsController: [
    'updateTariffPlan',
    'simulateTariffPlan',
    'prepareOffline',
    'issueParkingReceipt',
    'create',
    'createVehicleType',
    'updateVehicleType',
    'createRegistrationForDay',
    'retireRegistrationsForDay',
    'updateTicketStatus',
    'update',
    'addAdvancePayment',
    'previewPlannedPrice',
    'remove',
    'removeRegistrationForDay',
    'corregirPase',
    'pasarAPase',
    'createTicketPrice',
    'updateTicketPrice',
    'removeTicketPrice',
    'simulatePrice',
    'previewPrice',
    'createPriceBracket',
    'updatePriceBracket',
    'removePriceBracket',
    'createRegistrationByPlate',
    'marcarOrigenSalida',
    'registrarSalida',
    'tarifasSinEntrada',
    'opcionesSalidaAnterior',
    'discountRegistration',
    'pagoParcial',
    'corregirEntrada',
    'corregirDatos',
    'closeRegistrationByPlate',
    'registrarSalidaAnterior',
    'eliminarEstadia',
    'createRegistrationPrueba',
  ],
  ScannerController: ['startScanner'],
  PlateRecognitionController: ['scan', 'detectarTipo'],
};
