// Ejecutar después de pnpm build. PostgreSQL efímero: nunca lee .env ni usa la base del proyecto.
const { test: nodeTest, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { execFileSync } = require('node:child_process');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: path.resolve('dist'), paths: { 'src/*': ['*'] } });
const { DataSource } = require('typeorm');
const dayjs = require('dayjs');
const load = (p, name) => require('../dist/' + p)[name];
const Ticket = load('tickets/entities/ticket.entity', 'Ticket');
const TicketPrice = load('tickets/entities/ticket-price.entity', 'TicketPrice');
const Bracket = load('tickets/entities/ticket-price-bracket.entity', 'TicketPriceBracket');
const Registration = load('tickets/entities/ticket-registration.entity', 'TicketRegistration');
const RegistrationDay = load('tickets/entities/ticket-registration-for-day.entity', 'TicketRegistrationForDay');
const Schedule = load('tickets/entities/ticket-schedule-settings.entity', 'TicketScheduleSettings');
const Movimiento = load('movimientos/entities/movimiento.entity', 'Movimiento');
const CashEntry = load('turnos/entities/cash-entry.entity', 'CashEntry');
const Turno = load('turnos/entities/turno.entity', 'Turno');
const Box = load('box-lists/entities/box-list.entity', 'BoxList');
const Other = load('box-lists/entities/other-payment.entity', 'OtherPayment');
const User = load('users/entities/user.entity', 'User');
const TicketsService = load('tickets/tickets.service', 'TicketsService');
const TurnosService = load('turnos/turnos.service', 'TurnosService');
const MovimientosService = load('movimientos/movimientos.service', 'MovimientosService');
const BoxListsService = load('box-lists/box-lists.service', 'BoxListsService');
const ScannerService = load('scanner/scanner.service', 'ScannerService');
const { tenantContext } = require('../dist/tenancy/tenant-context');
function test(name, options, fn) {
  if (typeof options === 'function') { fn = options; options = {}; }
  return nodeTest(name, options, (...args) => tenantContext.run({ userId: user.id, role: 'ADMIN' }, () => fn(...args)));
}
let ds, root, pgStarted = false, tickets, movements, shifts, boxes, user, scanner;
let counter = 0;
const bin = process.env.PG_TEST_BIN || 'C:/Program Files/PostgreSQL/18/bin';
const pg = (name, args) => {
  // PostgreSQL hereda stdout en Windows; un pipe mantendría spawnSync esperando aunque pg_ctl termine.
  const output = fs.openSync(path.join(root, 'commands.log'), 'a');
  try { return execFileSync(path.join(bin, name + (process.platform === 'win32' ? '.exe' : '')), args, { windowsHide: true, stdio: ['ignore', output, output], timeout: 30000 }); }
  finally { fs.closeSync(output); }
};
const freePort = () => new Promise(resolve => { const server = net.createServer(); server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); }); });

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tickets-pg-test-'));
  pg('initdb', ['-D', path.join(root, 'data'), '-U', 'postgres', '-A', 'trust', '--encoding=UTF8', '--locale=C']);
  const port = await freePort();
  pgStarted = true;
  pg('pg_ctl', ['-D', path.join(root, 'data'), '-l', path.join(root, 'postgres.log'), '-o', '-h 127.0.0.1 -p ' + port + ' -F', '-w', 'start']);
  pgStarted = true;
  ds = new DataSource({ type: 'postgres', host: '127.0.0.1', port, username: 'postgres', database: 'postgres', entities: [path.resolve('dist/**/*.entity.js')], migrations: [load('database/migrations/1790000000000-flexible-vehicle-types', 'FlexibleVehicleTypes1790000000000')], migrationsRun: true, synchronize: true });
  await ds.initialize();
  // Estas pruebas cubren otras reglas con estadías de pocos minutos: sin cobro dentro de la
  // tolerancia (activo por defecto) se prueba aparte (stay-pricing.spec y tickets.integration).
  await ds.query('ALTER TABLE ticket_schedule_settings ALTER COLUMN "sinCobroEnTolerancia" SET DEFAULT false');
  await ds.query('UPDATE ticket_schedule_settings SET "sinCobroEnTolerancia" = false');
  const repo = entity => ds.getRepository(entity);
  shifts = new TurnosService(repo(Turno), repo(Movimiento), ds);
  movements = new MovimientosService(repo(Movimiento), shifts);
  boxes = new BoxListsService(repo(Box), repo(Other), ds);
  tickets = new TicketsService(repo(Ticket), repo(TicketPrice), repo(Bracket), repo(Registration), repo(RegistrationDay), repo(Schedule), boxes, { emitNewRegistration() {} }, movements, ds);
  require('./mostrador.cjs').comoMostrador({ tickets, shifts });
  scanner = new ScannerService(tickets, { getBarcodeReceipt: async () => null }, ds);
  user = await repo(User).save(repo(User).create({ username: 'test', firstName: 'Test', lastName: 'Operator', email: 'test@example.test', role: 'ADMIN' }));
  await tickets.updateSchedule({ dayStartHour: 8, dayEndHour: 20, graceMinutes: 5, pricingDayTypeBasis: 'ENTRY', barcodeTicketsEnabled: true, shiftsEnabled: true, multipleShiftsEnabled: true });
  await tickets.createPriceBracket({ vehicleType: 'AUTO', label: 'Hora', uptoMinutes: 60, price: 1000 });
  await tickets.createPriceBracket({ vehicleType: 'AUTO', label: 'Extra', price: 1000, recurringUnitMinutes: 60, recurringPriceMode: 'FIXED' });
});

after(async () => {
  if (ds?.isInitialized) await ds.destroy();
  if (pgStarted && fs.existsSync(path.join(root, 'data', 'postmaster.pid'))) pg('pg_ctl', ['-D', path.join(root, 'data'), '-m', 'immediate', '-w', 'stop']);
  if (root) {
    const resolved = path.resolve(root);
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('tickets-pg-test-'));
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

async function age(registration, minutes = 30) {
  const entry = dayjs().tz('America/Argentina/Buenos_Aires').subtract(minutes, 'minute');
  await ds.getRepository(Registration).update(registration.id, { entryDay: entry.format('YYYY-MM-DD'), entryTime: entry.format('HH:mm:ss') });
  return registration;
}
async function openPlate() { return age(await tickets.createRegistrationByPlate({ vehicleType: 'AUTO', licensePlate: 'TEST' + (++counter) })); }
async function payload(id, extra = {}) {
  const summary = await tickets.getCloseSummary(id);
  return { closeType: 'PAYMENT', metodo: 'CASH', expectedPrice: summary.previewBracket.price, expectedCollected: summary.totalCollectedSoFar, ...extra };
}
async function totalBox() { return Number((await ds.getRepository(Box).createQueryBuilder('b').select('COALESCE(SUM(b.totalPrice),0)', 'sum').getRawOne()).sum); }

test('recibo real: crea la primera caja sin bloquearse y separa efectivo, transferencia y cheque', { timeout: 15000 }, async () => {
  const Customer = load('customers/entities/customer.entity', 'Customer');
  const Receipt = load('receipts/entities/receipt.entity', 'Receipt');
  const ReceiptPayment = load('receipts/entities/receipt-payment.entity', 'ReceiptPayment');
  const History = load('receipts/entities/payment-history-on-account.entity', 'PaymentHistoryOnAccount');
  const ReceiptsService = load('receipts/receipts.service', 'ReceiptsService');
  const service = new ReceiptsService(ds.getRepository(Receipt), ds.getRepository(Customer), ds.getRepository(ReceiptPayment), ds.getRepository(History), ds.getRepository(Movimiento), boxes, ds);
  const customer = await ds.getRepository(Customer).save({ firstName: 'Cash', lastName: 'Test', customerType: 'OWNER', numberOfVehicles: 1 });
  const today = dayjs().tz('America/Argentina/Buenos_Aires').format('YYYY-MM-DD');
  const receipt = await ds.getRepository(Receipt).save({ customer, status: 'PENDING', price: 1500, startAmount: 1500, startDate: today, dateNow: today, receiptTypeKey: 'OWNER' });
  const before = await totalBox();
  await service.updateReceipt(receipt.id, customer.id, { onAccount: false, payments: [
    { paymentType: 'CASH', price: 500 }, { paymentType: 'TRANSFER', price: 600 }, { paymentType: 'CHECK', price: 400 },
  ] });
  assert.equal(await totalBox(), before + 500);
  assert.equal(await ds.getRepository(ReceiptPayment).count({ where: { receipt: { id: receipt.id } } }), 3);
  assert.equal((await ds.getRepository(Receipt).findOneBy({ id: receipt.id })).status, 'PAID');
});

test('tarjeta física: segundo escaneo prepara el cobro y usa el mismo libro que patente', async () => {
  const ticket = await tickets.create({ codeBar: '12345678901', vehicleType: 'AUTO' });
  const first = await scanner.start({ barCode: ticket.codeBar });
  assert.equal(first.requiresClose, false);
  await age({ id: first.registrationId });
  const second = await scanner.start({ barCode: ticket.codeBar });
  assert.equal(second.requiresClose, true);
  assert.equal(second.registrationId, first.registrationId);
  const before = await totalBox();
  await tickets.closeRegistrationByPlate(first.registrationId, await payload(first.registrationId), user.id);
  assert.equal(await movements.sumByRegistration(first.registrationId), 1000);
  assert.equal(await totalBox(), before + 1000);
  const registration = await ds.getRepository(Registration).findOne({ where: { id: first.registrationId }, relations: ['ticket'] });
  assert.equal(registration.ticket, null);
  assert.equal(registration.entryMode, 'BARCODE');
  assert.equal(registration.origenEntrada, 'TARJETA', 'la tarjeta física se marca sola');
  assert.equal(registration.vehicleType, 'AUTO');
  assert.equal(registration.codeBarTicket, ticket.codeBar);
});

test('origen: la entrada guarda si fue con escáner, corregida o a mano; la salida, cómo se abrió su cobro', async () => {
  const escaneada = await tickets.createRegistrationByPlate({ vehicleType: 'AUTO', licensePlate: 'ESC' + (++counter), origen: 'ESCANER' });
  const corregida = await tickets.createRegistrationByPlate({ vehicleType: 'AUTO', licensePlate: 'COR' + (++counter), origen: 'CORREGIDA' });
  const sinDato = await tickets.createRegistrationByPlate({ vehicleType: 'AUTO', licensePlate: 'OLD' + (++counter) });
  assert.equal(escaneada.origenEntrada, 'ESCANER');
  assert.equal(corregida.origenEntrada, 'CORREGIDA');
  assert.equal(sinDato.origenEntrada, null, 'un panel anterior no inventa el dato');

  // Se abre el cobro desde la lista y después desde el escáner: vale el último.
  await age(escaneada);
  await tickets.marcarOrigenSalida(escaneada.id, 'MANUAL');
  await tickets.marcarOrigenSalida(escaneada.id, 'ESCANER');
  await tickets.closeRegistrationByPlate(escaneada.id, await payload(escaneada.id), user.id);
  const cerrada = await ds.getRepository(Registration).findOneBy({ id: escaneada.id });
  assert.equal(cerrada.origenSalida, 'ESCANER');
  // Una estadía ya cerrada no cambia.
  await tickets.marcarOrigenSalida(escaneada.id, 'MANUAL');
  assert.equal((await ds.getRepository(Registration).findOneBy({ id: escaneada.id })).origenSalida, 'ESCANER');

  // Las métricas de la plataforma las cuentan por playa (entradas por su día, salidas por el de salida).
  const Empresa = load('tenancy/entities/empresa.entity', 'Empresa');
  const Playa = load('tenancy/entities/playa.entity', 'Playa');
  const UsuarioPlaya = load('tenancy/entities/usuario-playa.entity', 'UsuarioPlaya');
  const TenancyService = load('tenancy/tenancy.service', 'TenancyService');
  const empresa = await ds.getRepository(Empresa).save({ nombre: 'Métricas de origen' });
  const playa = await ds.getRepository(Playa).save({ empresaId: empresa.id, nombre: 'Playa con escáner' });
  await ds.query('UPDATE ticket_registrations SET "playaId" = $1 WHERE id = ANY($2)', [playa.id, [escaneada.id, corregida.id, sinDato.id]]);
  // Las métricas leen también las preguntas al asistente: la tabla (de una migración que además da
  // permisos a roles que esta base no tiene), con las columnas que se consultan.
  await ds.query(`CREATE TABLE IF NOT EXISTS assistant_preguntas (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), "playaId" uuid NOT NULL,
    pregunta varchar(300) NOT NULL, clave varchar(300) NOT NULL, tema varchar(24) NOT NULL, respondida boolean NOT NULL DEFAULT false, "createdAt" timestamptz NOT NULL DEFAULT now())`);
  const tenancy = new TenancyService(ds.getRepository(Empresa), ds.getRepository(Playa), ds.getRepository(UsuarioPlaya), ds.getRepository(User), ds, null);
  const { origenes } = await tenancy.metricsDetalle(30, empresa.id);
  assert.deepEqual(origenes, [{
    playaId: playa.id, playa: 'Playa con escáner', empresaId: empresa.id,
    entradas: { ESCANER: 1, CORREGIDA: 1, MANUAL: 0, TARJETA: 0, SIN_DATO: 1 },
    salidas: { ESCANER: 1, CORREGIDA: 0, MANUAL: 0, TARJETA: 0, SIN_DATO: 0 },
  }]);
});

test('dos cierres simultáneos cobran una sola vez', async () => {
  const registration = await openPlate();
  const dto = await payload(registration.id);
  const before = await totalBox();
  await Promise.all([tickets.closeRegistrationByPlate(registration.id, dto, user.id), tickets.closeRegistrationByPlate(registration.id, dto, user.id)]);
  assert.equal(await ds.getRepository(Movimiento).count({ where: { ticketRegistration: { id: registration.id } } }), 1);
  assert.equal(await totalBox(), before + 1000);
});

test('cierres de tickets diferentes no pierden incrementos de caja', async () => {
  const registrations = await Promise.all([openPlate(), openPlate(), openPlate()]);
  const before = await totalBox();
  const dtos = await Promise.all(registrations.map(r => payload(r.id)));
  await Promise.all(registrations.map((r, i) => tickets.closeRegistrationByPlate(r.id, dtos[i], user.id)));
  assert.equal(await totalBox(), before + 3000);
});

test('un fallo de caja revierte el movimiento y mantiene el ticket abierto', async () => {
  const registration = await openPlate();
  const dto = await payload(registration.id);
  const original = boxes.applyTicketPayment;
  boxes.applyTicketPayment = async () => { throw new Error('Fallo simulado'); };
  try { await assert.rejects(tickets.closeRegistrationByPlate(registration.id, dto, user.id), /Fallo simulado/); }
  finally { boxes.applyTicketPayment = original; }
  assert.equal(await movements.sumByRegistration(registration.id), 0);
  assert.equal((await ds.getRepository(Registration).findOneBy({ id: registration.id })).departureTime, null);
});

test('anticipo absoluto repetido es idempotente y su reducción registra devolución con motivo', async () => {
  const registration = await openPlate();
  const before = await totalBox();
  await Promise.all([1, 2].map(() => tickets.addAdvancePayment(registration.id, { advancePaidAmount: 800, metodo: 'CASH' }, user.id)));
  assert.equal(await movements.sumByRegistration(registration.id), 800);
  await assert.rejects(tickets.addAdvancePayment(registration.id, { advancePaidAmount: 500, metodo: 'CASH' }, user.id));
  await tickets.addAdvancePayment(registration.id, { advancePaidAmount: 500, metodo: 'CASH', adjustmentReason: 'Corrección acordada' }, user.id);
  assert.equal(await movements.sumByRegistration(registration.id), 500);
  await tickets.closeRegistrationByPlate(registration.id, await payload(registration.id), user.id);
  assert.equal(await movements.sumByRegistration(registration.id), 1000);
  assert.equal(await totalBox(), before + 1000);
});

test('excedente: no cierra sin confirmar devolución y registra ajuste negativo', async () => {
  const registration = await openPlate();
  await tickets.addAdvancePayment(registration.id, { advancePaidAmount: 1500, metodo: 'TRANSFER' }, user.id);
  const dto = await payload(registration.id, { closeType: 'NO_CHARGE' });
  await assert.rejects(tickets.closeRegistrationByPlate(registration.id, dto, user.id));
  await tickets.closeRegistrationByPlate(registration.id, { ...dto, refundMetodo: 'TRANSFER' }, user.id);
  assert.equal(await movements.sumByRegistration(registration.id), 1000);
});

test('cortesía no suma efectivo ni cobros del ticket', async () => {
  const shift = await shifts.open(user.id, { fondoInicial: 200 });
  const registration = await openPlate();
  const before = await totalBox();
  await tickets.closeRegistrationByPlate(registration.id, await payload(registration.id, { closeType: 'COURTESY', motivo: 'Invitado' }), user.id);
  assert.equal(await movements.sumByRegistration(registration.id), 0);
  assert.equal(await totalBox(), before);
  const closed = await shifts.close(shift.id, user.id, { efectivoContado: 200, efectivoEsperado: 200 });
  assert.equal(closed.efectivoTeorico, 200);
  assert.equal(closed.diferencia, 0);
  await shifts.open(user.id, { fondoInicial: 0, turnoAnteriorId: closed.id });
});

test('control de patente simultánea admite una sola entrada salvo excepción explícita', async () => {
  const dto = { vehicleType: 'AUTO', licensePlate: 'DUP123' };
  const results = await Promise.allSettled([tickets.createRegistrationByPlate(dto), tickets.createRegistrationByPlate(dto)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  await tickets.createRegistrationByPlate({ ...dto, duplicateOverride: true, duplicateOverrideReason: 'Patente provisoria compartida' });
});

test('cambio de tarifas no altera una estadía abierta', async () => {
  const registration = await openPlate();
  const bracket = await ds.getRepository(Bracket).findOneBy({ label: 'Hora' });
  await tickets.updatePriceBracket(bracket.id, { price: 1800 });
  assert.equal((await tickets.getCloseSummary(registration.id)).previewBracket.price, 1000);
  const newRegistration = await openPlate();
  assert.equal((await tickets.getCloseSummary(newRegistration.id)).previewBracket.price, 1800);
  await tickets.updatePriceBracket(bracket.id, { price: 1000 });
});

test('importe desactualizado exige volver a confirmar sin cobrar', async () => {
  const registration = await openPlate();
  const dto = await payload(registration.id);
  await age(registration, 80);
  await assert.rejects(tickets.closeRegistrationByPlate(registration.id, dto, user.id));
  assert.equal(await movements.sumByRegistration(registration.id), 0);
});

// Lo recibido es opcional («Calcular vuelto» es una ayuda): sin el dato, el cobro se confirma y
// queda sin informar.
const codigo = (code) => (e) => e.response?.code === code;

test('efectivo recibido: opcional (sin el dato queda sin informar), no admite lo que no alcanza, calcula el vuelto y un reintento no duplica', async () => {
  // Sin «Calcular vuelto»: se cobra igual y no se asume que pagó justo.
  const sinDato = await openPlate();
  const confirmado = await tickets.closeRegistrationByPlate(sinDato.id, await payload(sinDato.id), user.id);
  assert.deepEqual(confirmado.cobroEfectivo, { importe: 1000, efectivoRecibido: null, vuelto: null });
  const [movSinDato] = await ds.getRepository(Movimiento).find({ where: { ticketRegistration: { id: sinDato.id } } });
  assert.deepEqual([movSinDato.monto, movSinDato.efectivoRecibido, movSinDato.vuelto], [1000, null, null]);

  const r = await openPlate();
  const base = await payload(r.id);
  const antes = await totalBox();
  await assert.rejects(tickets.closeRegistrationByPlate(r.id, { ...base, efectivoRecibido: 500 }, user.id), codigo('EFECTIVO_INSUFICIENTE'));
  assert.equal(await totalBox(), antes, 'un intento rechazado no toca la caja');
  assert.equal(await movements.sumByRegistration(r.id), 0);
  assert.equal((await ds.getRepository(Registration).findOneBy({ id: r.id })).departureTime, null);
  const cerrado = await tickets.closeRegistrationByPlate(r.id, { ...base, efectivoRecibido: 2000 }, user.id);
  assert.deepEqual(cerrado.cobroEfectivo, { importe: 1000, efectivoRecibido: 2000, vuelto: 1000 });
  // La respuesta se perdió y la pantalla reintenta: no cobra de nuevo y devuelve el mismo vuelto.
  const reintento = await tickets.closeRegistrationByPlate(r.id, { ...base, efectivoRecibido: 2000 }, user.id);
  assert.deepEqual(reintento.cobroEfectivo, { importe: 1000, efectivoRecibido: 2000, vuelto: 1000 });
  // Lo recibido y el vuelto explican el cobro: a la caja y al libro entra solo lo cobrado.
  assert.equal(await totalBox(), antes + 1000);
  assert.equal(await movements.sumByRegistration(r.id), 1000);
  const movs = await ds.getRepository(Movimiento).find({ where: { ticketRegistration: { id: r.id } } });
  assert.deepEqual(movs.map(m => [m.metodo, m.monto, m.efectivoRecibido, m.vuelto]), [['CASH', 1000, 2000, 1000]]);

  // «Justo»: lo recibido es el importe, sin vuelto.
  const justo = await openPlate();
  const cobrado = await tickets.closeRegistrationByPlate(justo.id, await payload(justo.id, { efectivoRecibido: 1000 }), user.id);
  assert.deepEqual(cobrado.cobroEfectivo, { importe: 1000, efectivoRecibido: 1000, vuelto: 0 });

  // Transferencia: no hay billetes que declarar.
  const transferencia = await openPlate();
  await assert.rejects(tickets.closeRegistrationByPlate(transferencia.id, await payload(transferencia.id, { metodo: 'TRANSFER', efectivoRecibido: 1000 }), user.id), codigo('EFECTIVO_RECIBIDO_SIN_EFECTIVO'));
  const porTransferencia = await tickets.closeRegistrationByPlate(transferencia.id, await payload(transferencia.id, { metodo: 'TRANSFER' }), user.id);
  assert.equal(porTransferencia.cobroEfectivo, null);
});

test('pago mixto: el vuelto es contra la parte en efectivo y a la caja entra solo esa parte', async () => {
  const r = await age(await openPlate(), 90);
  const base = await payload(r.id, { metodo: undefined, pagos: [{ metodo: 'CASH', importe: 500 }, { metodo: 'TRANSFER', importe: 1500 }] });
  assert.equal(base.expectedPrice, 2000);
  const antes = await totalBox();
  // Entregó $400 para $500 en efectivo: se corrige el importe o se cambia el reparto, no se descuenta.
  await assert.rejects(tickets.closeRegistrationByPlate(r.id, { ...base, efectivoRecibido: 400 }, user.id), codigo('EFECTIVO_INSUFICIENTE'));
  const cerrado = await tickets.closeRegistrationByPlate(r.id, { ...base, efectivoRecibido: 2000 }, user.id);
  assert.deepEqual(cerrado.cobroEfectivo, { importe: 500, efectivoRecibido: 2000, vuelto: 1500 });
  assert.equal(await totalBox(), antes + 500);
  const movs = await ds.getRepository(Movimiento).find({ where: { ticketRegistration: { id: r.id } }, order: { sequence: 'ASC' } });
  assert.deepEqual(movs.map(m => [m.metodo, m.monto, m.efectivoRecibido, m.vuelto]), [['CASH', 500, 2000, 1500], ['TRANSFER', 1500, null, null]]);
});

test('parte en efectivo antes del QR o el alias: lo recibido es opcional y, si se indica, devuelve el vuelto confirmado', async () => {
  const r = await openPlate();
  const s = await tickets.getCloseSummary(r.id);
  const dto = { importe: 300, expectedPrice: s.previewBracket.price, expectedCollected: 0 };
  await assert.rejects(tickets.cobrarParteEnEfectivo(r.id, { ...dto, efectivoRecibido: 200 }, user.id), codigo('EFECTIVO_INSUFICIENTE'));
  const parcial = await tickets.cobrarParteEnEfectivo(r.id, { ...dto, efectivoRecibido: 1000 }, user.id);
  assert.deepEqual(parcial.cobroEfectivo, { importe: 300, efectivoRecibido: 1000, vuelto: 700 });
  assert.equal(parcial.saldoACobrar, 700);
  const otra = await openPlate();
  const sOtra = await tickets.getCloseSummary(otra.id);
  const sinDato = await tickets.cobrarParteEnEfectivo(otra.id, { importe: 300, expectedPrice: sOtra.previewBracket.price, expectedCollected: 0 }, user.id);
  assert.deepEqual(sinDato.cobroEfectivo, { importe: 300, efectivoRecibido: null, vuelto: null });
});

test('«Se fue antes» y pases por día: la misma regla de lo recibido', async () => {
  const r = await age(await tickets.createRegistrationByPlate({ vehicleType: 'AUTO', licensePlate: 'ANTES' + (++counter) }), 3 * 60);
  const [primera] = (await tickets.opcionesSalidaAnterior(r.id)).opciones;
  const dto = { closeType: 'PAYMENT', metodo: 'CASH', expectedPrice: primera.precio, expectedCollected: 0, salidaEn: primera.salidaEn };
  await assert.rejects(tickets.registrarSalidaAnterior(r.id, { ...dto, efectivoRecibido: primera.precio - 1 }, user.id), codigo('EFECTIVO_INSUFICIENTE'));
  const salida = await tickets.registrarSalidaAnterior(r.id, { ...dto, efectivoRecibido: 5000 }, user.id);
  assert.deepEqual(salida.cobroEfectivo, { importe: primera.precio, efectivoRecibido: 5000, vuelto: 5000 - primera.precio });

  // Una tarifa por día propia de esta prueba (otra prueba carga la suya más adelante).
  const tarifaDia = await ds.getRepository(TicketPrice).save({ ticketTimeType: 'DIA', vehicleType: 'AUTO', ticketTimePrice: 2000 });
  const precioDia = tarifaDia.ticketTimePrice;
  try {
  const alta = { ticketTimeType: 'DIA', vehicleType: 'AUTO', days: 1, vehiclePlateCustomer: 'PASE' + (++counter), paid: true, paymentMetodo: 'CASH' };
  await assert.rejects(tickets.createRegistrationForDay({ ...alta, efectivoRecibido: precioDia - 1 }, user.id), codigo('EFECTIVO_INSUFICIENTE'));
  // Sin el dato se registra igual, sin informar.
  const sinDato = await tickets.createRegistrationForDay({ ...alta, vehiclePlateCustomer: 'PASE' + (++counter) }, user.id);
  assert.deepEqual([sinDato.paid, sinDato.efectivoRecibido, sinDato.vuelto], [true, null, null]);
  const pase = await tickets.createRegistrationForDay({ ...alta, efectivoRecibido: precioDia + 500 }, user.id);
  assert.deepEqual([pase.efectivoRecibido, pase.vuelto], [precioDia + 500, 500]);
  // Pendiente y cobrado después: lo recibido, si se indica, se valida igual.
  const pendiente = await tickets.createRegistrationForDay({ ...alta, vehiclePlateCustomer: 'PASE' + (++counter), paid: false, paymentMetodo: undefined }, user.id);
  assert.deepEqual([pendiente.efectivoRecibido, pendiente.vuelto], [null, null]);
  await assert.rejects(tickets.updateTicketStatus(pendiente.id, { paid: true, paymentMetodo: 'CASH', efectivoRecibido: precioDia - 1 }, user.id), codigo('EFECTIVO_INSUFICIENTE'));
  const cobrado = await tickets.updateTicketStatus(pendiente.id, { paid: true, paymentMetodo: 'CASH', efectivoRecibido: precioDia }, user.id);
  assert.deepEqual([cobrado.efectivoRecibido, cobrado.vuelto], [precioDia, 0]);
  } finally {
    await ds.getRepository(TicketPrice).delete({ id: tarifaDia.id });
  }
});

test('comprobantes: filtra las que siguen en la playa o salieron, con sus cantidades y horas', async () => {
  const hoy = dayjs().tz('America/Argentina/Buenos_Aires').format('YYYY-MM-DD');
  const adentro = await openPlate();
  const salio = await openPlate();
  await tickets.closeRegistrationByPlate(salio.id, await payload(salio.id), user.id);
  const todas = await tickets.receiptHistory({ page: 1, limit: 100 }, hoy, '');
  assert.equal(todas.conteo.todas, todas.conteo.adentro + todas.conteo.salieron);
  assert.equal(todas.meta.totalItems, todas.conteo.todas);
  const enLaPlaya = await tickets.receiptHistory({ page: 1, limit: 100 }, hoy, '', 'ADENTRO');
  assert.equal(enLaPlaya.meta.totalItems, todas.conteo.adentro);
  assert.ok(enLaPlaya.data.every(r => !r.departed));
  assert.ok(enLaPlaya.data.some(r => r.id === adentro.id));
  const salieron = await tickets.receiptHistory({ page: 1, limit: 100 }, hoy, '', 'SALIO');
  const fila = salieron.data.find(r => r.id === salio.id);
  assert.ok(fila && fila.departed);
  assert.match(fila.entryTime, /^\d{2}:\d{2}$/);
  assert.match(fila.exitTime, /^\d{2}:\d{2}$/);
  assert.equal(fila.patente, salio.licensePlateOriginal);
  // La búsqueda acota también las cantidades.
  const buscada = await tickets.receiptHistory({ page: 1, limit: 100 }, hoy, salio.licensePlateOriginal);
  assert.deepEqual(buscada.conteo, { todas: 1, adentro: 0, salieron: 1 });
  await assert.rejects(tickets.receiptHistory({ page: 1, limit: 10 }, hoy, '', 'OTRO'), /Estado inválido/);
});

test('se fue antes: ofrece las tarifas que ya pasó y registra la salida con la elegida', async () => {
  const registration = await age(await tickets.createRegistrationByPlate({ vehicleType: 'AUTO', licensePlate: 'ANTES' + (++counter) }), 5 * 60);
  // Lleva cinco horas ($ 5.000): la primera hora y cada hora extra que ya pasó, con su importe.
  const { ahora, cobrado, opciones } = await tickets.opcionesSalidaAnterior(registration.id);
  assert.equal(ahora, 5000);
  assert.equal(cobrado, 0);
  assert.deepEqual(opciones.map(o => [o.etiqueta, o.precio]), [['Hora', 1000], ['Hora + 1 × Extra', 2000], ['Hora + 2 × Extra', 3000], ['Hora + 3 × Extra', 4000]]);
  // Las que repiten la franja abierta dicen cuántas veces, para mostrarlas como contador.
  assert.deepEqual(opciones.map(o => o.repeticiones ?? 0), [0, 1, 2, 3]);
  const [primera] = opciones;
  const salida = dayjs(primera.salidaEn).tz('America/Argentina/Buenos_Aires');
  const dto = { closeType: 'PAYMENT', metodo: 'CASH', expectedPrice: primera.precio, expectedCollected: 0, salidaEn: primera.salidaEn };
  await assert.rejects(tickets.registrarSalidaAnterior(registration.id, { ...dto, salidaEn: dayjs().add(10, 'minute').toISOString() }, user.id), /posterior a ahora/);
  await assert.rejects(tickets.registrarSalidaAnterior(registration.id, { ...dto, salidaEn: dayjs().subtract(6, 'hour').toISOString() }, user.id), /posterior a la entrada/);
  // Con el importe de ahora no cierra: se cobra el de la tarifa elegida.
  await assert.rejects(tickets.registrarSalidaAnterior(registration.id, { ...dto, expectedPrice: 5000 }, user.id), /importe cambió/);
  const before = await totalBox();
  const result = await tickets.registrarSalidaAnterior(registration.id, dto, user.id);
  assert.equal(result.importe, 1000);
  assert.equal(result.importeAhora, 5000);
  assert.equal(await totalBox(), before + 1000);
  assert.equal(await movements.sumByRegistration(registration.id), 1000);
  const saved = await ds.getRepository(Registration).findOneBy({ id: registration.id });
  assert.equal(saved.departureDay, salida.format('YYYY-MM-DD'));
  assert.equal(saved.departureTime, salida.format('HH:mm:ss'));
  assert.equal(saved.price, 1000);
  await assert.rejects(tickets.registrarSalidaAnterior(registration.id, dto, user.id), /ya tiene la salida/);
  assert.equal(await movements.sumByRegistration(registration.id), 1000);
});

test('sin entrada: tarifas del vehículo con su importe y la que se repite con 1 a 12 veces', async () => {
  const { opciones, repeticion } = await tickets.tarifasSinEntrada('AUTO');
  assert.deepEqual(opciones.map(o => [o.etiqueta, o.minutos, o.precio]), [['Hora', 60, 1000]]);
  assert.equal(repeticion.etiqueta, 'Extra');
  assert.equal(repeticion.unidadMinutos, 60);
  assert.equal(repeticion.base, 60);
  assert.equal(repeticion.precios.length, 12);
  // Hora + 1 × Extra y Hora + 3 × Extra: el mismo importe que cobraría el cierre.
  assert.equal(repeticion.precios[0], 2000);
  assert.equal(repeticion.precios[2], 4000);
  await assert.rejects(tickets.tarifasSinEntrada('NO_EXISTE'), /no existe o está desactivado/);
});

test('saldo histórico se conserva sin inventar movimientos y admite ajustes posteriores', async () => {
  const registration = await openPlate();
  await ds.getRepository(Registration).update(registration.id, { pricingSnapshot: null, advancePaidAmount: 800 });
  assert.equal((await tickets.getCloseSummary(registration.id)).totalCollectedSoFar, 800);
  await tickets.addAdvancePayment(registration.id, { advancePaidAmount: 600, metodo: 'CASH', adjustmentReason: 'Devolución histórica' }, user.id);
  assert.equal((await tickets.getCloseSummary(registration.id)).totalCollectedSoFar, 600);
  await tickets.addAdvancePayment(registration.id, { advancePaidAmount: 700, metodo: 'CASH' }, user.id);
  assert.equal((await tickets.getCloseSummary(registration.id)).totalCollectedSoFar, 700);
});

test('horario de entrada y salida son explícitos y se conservan en la estadía', async () => {
  const registration = await openPlate();
  const saved = await ds.getRepository(Registration).findOneBy({ id: registration.id });
  const snapshot = saved.pricingSnapshot;
  const nowHour = dayjs().tz('America/Argentina/Buenos_Aires').hour();
  snapshot.schedule.dayStartHour = nowHour;
  snapshot.schedule.dayEndHour = (nowHour + 1) % 24;
  snapshot.schedule.pricingDayTypeBasis = 'ENTRY';
  await ds.getRepository(Registration).update(saved.id, { pricingSnapshot: snapshot, entryDay: dayjs().subtract(1, 'day').format('YYYY-MM-DD'), entryTime: ((nowHour + 12) % 24).toString().padStart(2, '0') + ':00:00' });
  assert.equal((await tickets.getCloseSummary(saved.id)).pricingDayType, 'NIGHT');
  snapshot.schedule.pricingDayTypeBasis = 'EXIT';
  await ds.getRepository(Registration).update(saved.id, { pricingSnapshot: snapshot });
  assert.equal((await tickets.getCloseSummary(saved.id)).pricingDayType, 'DAY');
});


test('la planilla conserva el anticipo en su día aunque la estadía se cierre después', async () => {
  const registration = await openPlate();
  await tickets.addAdvancePayment(registration.id, { advancePaidAmount: 800, metodo: 'CASH' }, user.id);
  const yesterday = dayjs().tz('America/Argentina/Buenos_Aires').subtract(1, 'day').startOf('day').add(12, 'hour');
  await ds.getRepository(Movimiento).update({ ticketRegistration: { id: registration.id } }, { fechaHora: yesterday.toDate() });
  await boxes.createBox({ date: yesterday.format('YYYY-MM-DD'), totalPrice: 800 });
  await tickets.closeRegistrationByPlate(registration.id, await payload(registration.id), user.id);
  const prior = await boxes.findBoxByDate(yesterday.format('YYYY-MM-DD'));
  const today = await boxes.findBoxByDate(dayjs().tz('America/Argentina/Buenos_Aires').format('YYYY-MM-DD'));
  assert.equal(prior.ticketMovements.filter(m => m.ticketRegistration.id === registration.id).reduce((n, m) => n + m.monto, 0), 800);
  assert.equal(today.ticketMovements.filter(m => m.ticketRegistration.id === registration.id).reduce((n, m) => n + m.monto, 0), 200);
});

test('anticipo de ficha física conserva la relación del ticket en la respuesta', async () => {
  const ticket = await tickets.create({ codeBar: 'ADVANCE-CARD', vehicleType: 'AUTO' });
  const opened = await scanner.start({ barCode: ticket.codeBar });
  const updated = await tickets.addAdvancePayment(opened.registrationId, { advancePaidAmount: 100, metodo: 'CASH' }, user.id);
  assert.equal(updated.ticket.id, ticket.id);
});

test('pago por QR de MercadoPago: si cubre el saldo registra la salida en la misma operación; si no, la deja abierta', async () => {
  const caja = await totalBox();
  const pagada = await openPlate();
  assert.deepEqual(await tickets.registrarPagoExterno(pagada.id, 1000, 'MERCADOPAGO', 'MercadoPago QR-1', user.id), { cerrada: true, saldoPendiente: 0 });
  assert.ok((await ds.getRepository(Registration).findOneBy({ id: pagada.id })).departureTime, 'la salida quedó registrada');
  const movs = await ds.getRepository(Movimiento).find({ where: { ticketRegistration: { id: pagada.id } } });
  assert.deepEqual(movs.map(m => [m.metodo, m.monto]), [['MERCADOPAGO', 1000]], 'el cierre no agrega otro cobro');
  assert.equal(await totalBox(), caja, 'MercadoPago no suma al efectivo');
  await assert.rejects(tickets.registrarPagoExterno(pagada.id, 1000, 'MERCADOPAGO', 'MercadoPago QR-2', user.id), /salida registrada/);

  // Se pagó menos de lo que cuesta: queda el pago y el saldo, y la salida la registra el cajero.
  const parcial = await openPlate();
  assert.deepEqual(await tickets.registrarPagoExterno(parcial.id, 600, 'MERCADOPAGO', 'MercadoPago QR-3', user.id), { cerrada: false, saldoPendiente: 400 });
  assert.equal((await ds.getRepository(Registration).findOneBy({ id: parcial.id })).departureTime, null);

  // Anticipo por QR al entrar: el importe sale de la duración elegida y no registra la salida,
  // aunque cubra lo que cuesta la estadía hasta ese momento.
  const anticipada = await openPlate();
  const { monto } = await tickets.montoAnticipo(anticipada.id, 60);
  assert.ok(monto > 0);
  assert.deepEqual(await tickets.registrarAnticipoExterno(anticipada.id, monto, 'MERCADOPAGO', 'MercadoPago QR-A', user.id, { minutos: 60, etiqueta: '1 hora' }), { cerrada: false, saldoPendiente: 0 });
  const guardada = await ds.getRepository(Registration).findOneBy({ id: anticipada.id });
  assert.equal(guardada.departureTime, null);
  assert.equal(guardada.expectedUptoMinutes, 60);
  await assert.rejects(tickets.montoAnticipo(anticipada.id, 60), /cubre esta duración/);
});


async function closeCurrent(carry = 0, operator = user.id) {
  const ctx = await shifts.getCashContext(operator);
  return shifts.close(ctx.active.id, operator, { efectivoContado: ctx.efectivoDisponible, efectivoEsperado: ctx.efectivoDisponible, efectivoParaSiguiente: carry });
}

test('turno por usuario: medianoche crea una continuación y conserva el efectivo de la caja', async () => {
  const prior = await closeCurrent();
  const shift = await shifts.open(user.id, { fondoInicial: 100, cambioAgregado: 100, turnoAnteriorId: prior.id, nombre: 'Diario', duracionPrevistaHoras: 24 });
  await ds.getRepository(Turno).update(shift.id, { fechaApertura: dayjs().tz('America/Argentina/Buenos_Aires').startOf('day').subtract(4, 'hour').toDate(), fechaOperativa: dayjs().tz('America/Argentina/Buenos_Aires').subtract(1, 'day').format('YYYY-MM-DD') });
  const cash = await openPlate();
  const transfer = await openPlate();
  const before = await totalBox();
  await tickets.closeRegistrationByPlate(cash.id, await payload(cash.id), user.id);
  await tickets.closeRegistrationByPlate(transfer.id, await payload(transfer.id, { metodo: 'TRANSFER' }), user.id);
  await boxes.createOtherPayment({ description: 'Gasto', type: 'EGRESOS', paymentMethod: 'CASH', price: 200 });
  await boxes.createOtherPayment({ description: 'Banco', type: 'INGRESOS', paymentMethod: 'TRANSFER', price: 900 });
  assert.equal(await totalBox(), before + 800);
  const ctx = await shifts.getCashContext();
  assert.notEqual(ctx.active.id, shift.id);
  assert.equal(ctx.active.continuacionDeId, shift.id);
  assert.equal(ctx.active.cashSessionId, shift.cashSessionId);
  assert.equal((await ds.getRepository(Turno).findOneBy({ id: shift.id })).cierreAutomatico, true);
  assert.equal(ctx.efectivoDisponible, 900);
});

test('abonos: transferencia no entra al efectivo y cambiar de medio registra sólo la diferencia', async () => {
  await ds.getRepository(TicketPrice).save({ vehicleType: 'AUTO', ticketTimeType: 'DIA', ticketTimePrice: 500 });
  const before = (await shifts.getCashContext()).efectivoDisponible;
  const dto = { vehicleType: 'AUTO', ticketTimeType: 'DIA', days: 1, lastNameCustomer: 'Test', paid: true };
  const abono = await tickets.createRegistrationForDay({ ...dto, paymentMetodo: 'TRANSFER' });
  assert.equal((await shifts.getCashContext()).efectivoDisponible, before);
  await tickets.updateTicketStatus(abono.id, { paymentMetodo: 'CASH' });
  assert.equal((await shifts.getCashContext()).efectivoDisponible, before + 500);
  await tickets.updateTicketStatus(abono.id, { retired: true });
  assert.equal((await shifts.getCashContext()).efectivoDisponible, before + 500);
  await tickets.removeRegistrationForDay(abono.id);
  assert.equal((await shifts.getCashContext()).efectivoDisponible, before);
});

test('una persona por caja: dos aperturas simultáneas en una caja ocupada se rechazan, y un admin cierra contando', async () => {
  const other = await ds.getRepository(User).save({ username: 'second', firstName: 'Second', lastName: 'Operator', email: 'second@example.test', role: 'USER' });
  const ctx = await shifts.getCashContext();
  const caja = ctx.cajas[0];
  await assert.rejects(shifts.close(ctx.active.id, other.id, {}), /responsable/);
  const results = await Promise.allSettled([1, 2].map(() => shifts.open(other.id, { fondoInicial: 0, cajaId: caja.id })));
  assert.ok(results.every(r => r.status === 'rejected' && r.reason.response?.code === 'CAJA_EN_USO'));
  const registration = await openPlate();
  const dto = await payload(registration.id);
  await tickets.closeRegistrationByPlate(registration.id, dto, user.id);
  const expected = 900 + dto.expectedPrice;
  assert.equal((await shifts.getCashContext(user.id)).efectivoDisponible, expected);
  const movement = await ds.getRepository(Movimiento).findOne({ where: { ticketRegistration: { id: registration.id } }, relations: ['turno'] });
  assert.equal(movement.turno.id, ctx.active.id);
  // Cerrar es contar la caja: no hay cierre «solo del turno».
  await assert.rejects(shifts.close(ctx.active.id, user.id, { cerrarCaja: false }), (e) => e.response?.code === 'ARQUEO_REQUERIDO');
  await assert.rejects(shifts.close(ctx.active.id, other.id, { efectivoContado: expected, efectivoEsperado: expected }, 'ADMIN'), /por qué/);
  const last = await shifts.close(ctx.active.id, other.id, { efectivoContado: expected, efectivoEsperado: expected, efectivoParaSiguiente: 300, motivoCierreForzado: 'Fin de jornada' }, 'ADMIN');
  assert.deepEqual([last.cierreCaja, last.cierreForzado], [true, true]);
  const principal = (await shifts.getCashContext()).cajas[0];
  await assert.rejects(shifts.open(user.id, { fondoInicial: 200, sesionAnteriorId: principal.pending.id }), /diferencia/);
  const next = await shifts.open(user.id, { fondoInicial: 300, sesionAnteriorId: principal.pending.id });
  assert.equal(next.fondoRecibido, 300);
  const nextClosed = await closeCurrent();
  await shifts.open(user.id, { fondoInicial: 0, turnoAnteriorId: nextClosed.id });
});

test('cierre detecta cobros nuevos, exige motivo por diferencias y bloquea efectivo entre relevos', async () => {
  const ctx = await shifts.getCashContext();
  const registration = await openPlate();
  await tickets.addAdvancePayment(registration.id, { advancePaidAmount: 100, metodo: 'CASH' }, user.id);
  await assert.rejects(shifts.close(ctx.active.id, user.id, { efectivoContado: 0, efectivoEsperado: 0 }), (e) => e.response?.code === 'ESPERADO_CAMBIO');
  await assert.rejects(shifts.close(ctx.active.id, user.id, { efectivoContado: 90, efectivoEsperado: 100 }), /diferencia/);
  const closed = await shifts.close(ctx.active.id, user.id, { efectivoContado: 90, efectivoEsperado: 100, efectivoParaSiguiente: 20, observaciones: 'Faltante contado' });
  assert.equal(closed.diferencia, 10);
  assert.equal(closed.efectivoRetirado, 70);
  const before = await totalBox();
  await assert.rejects(tickets.addAdvancePayment(registration.id, { advancePaidAmount: 200, metodo: 'CASH' }, user.id), /tu turno/);
  assert.equal(await movements.sumByRegistration(registration.id), 100);
  assert.equal(await totalBox(), before);
  await assert.rejects(shifts.close(closed.id, user.id, { efectivoContado: 90, efectivoEsperado: 100 }), /cerrado/);
  await shifts.open(user.id, { fondoInicial: 20, turnoAnteriorId: closed.id });
});

test('recibos y ajustes centrales participan del arqueo y revierten junto con su transacción', async () => {
  const date = dayjs().tz('America/Argentina/Buenos_Aires').format('YYYY-MM-DD');
  const before = (await shifts.getCashContext()).efectivoDisponible;
  await ds.transaction(async manager => {
    const box = await boxes.findBoxByDate(date, manager);
    await boxes.updateBox(box.id, { totalPrice: box.totalPrice + 700 }, manager);
  });
  assert.equal((await shifts.getCashContext()).efectivoDisponible, before + 700);
  await assert.rejects(ds.transaction(async manager => {
    await boxes.createBox({ date, totalPrice: 800 }, manager);
    throw new Error('Fallo del recibo');
  }), /Fallo/);
  assert.equal((await shifts.getCashContext()).efectivoDisponible, before + 700);
});


test('un cierre anterior al modelo compartido puede entregar fondo sin recalcular su historia', async () => {
  const prior = await closeCurrent(0);
  // Consumir el relevo pendiente y cerrar su sucesor deja una cadena completa.
  await shifts.open(user.id, { fondoInicial: 0, turnoAnteriorId: prior.id });
  const zero = await closeCurrent(0);
  const legacy = await ds.getRepository(Turno).save({ usuarioApertura: user, fondoInicial: 50, estado: 'ABIERTO', cashVersion: 1, turnoAnteriorId: zero.id });
  await ds.getRepository(Turno).update(zero.id, { recibidoPorTurnoId: legacy.id });
  const closed = await shifts.close(legacy.id, user.id, { efectivoContado: 50, efectivoParaSiguiente: 20 });
  assert.equal(closed.efectivoTeorico, 50);
  const ctx = await shifts.getCashContext();
  assert.equal(ctx.cajas[0].efectivoDisponible, 0);
  const received = await shifts.open(user.id, { fondoInicial: 0, sesionAnteriorId: ctx.cajas[0].pending.id });
  assert.equal(received.fondoRecibido, 0);
});

test('un admin cierra el turno de otro operador y queda registrado el motivo', async () => {
  const ausente = await ds.getRepository(User).save({ username: 'ausente', firstName: 'Ope', lastName: 'Ausente', email: 'ausente@example.test', role: 'USER' });
  const previo = await closeCurrent(0);
  const abandonado = await shifts.open(ausente.id, { fondoInicial: 0, turnoAnteriorId: previo.id, nombre: 'Tarde' });
  const ctx = await shifts.getCashContext(ausente.id);
  const arqueo = { efectivoContado: ctx.efectivoDisponible, efectivoEsperado: ctx.efectivoDisponible };
  // Sin rol de admin sigue valiendo la regla anterior: sólo cierra su responsable.
  await assert.rejects(shifts.close(abandonado.id, user.id, arqueo), /responsable/);
  // Un admin tampoco puede cerrarlo en silencio: el motivo es obligatorio.
  await assert.rejects(shifts.close(abandonado.id, user.id, arqueo, 'ADMIN'), /otro operador/);
  const forzado = await shifts.close(abandonado.id, user.id, { ...arqueo, motivoCierreForzado: 'Se retiró sin cerrar la caja' }, 'ADMIN');
  assert.equal(forzado.cierreForzado, true);
  assert.equal(forzado.motivoCierreForzado, 'Se retiró sin cerrar la caja');
  assert.equal(forzado.usuarioCierre.id, user.id);
  assert.equal(forzado.efectivoTeorico, ctx.efectivoDisponible);
  // Cerrar el propio turno no cuenta como forzado, aunque quien cierre sea admin.
  const propio = await shifts.open(user.id, { fondoInicial: 0, turnoAnteriorId: forzado.id });
  const normal = await shifts.close(propio.id, user.id, { efectivoContado: 0, efectivoEsperado: 0 }, 'ADMIN');
  assert.equal(normal.cierreForzado, false);
  assert.equal(normal.motivoCierreForzado, null);
});

test('los tramos diarios figuran en su planilla y comparten el mismo saldo físico', async () => {
  const today = dayjs().tz('America/Argentina/Buenos_Aires').startOf('day');
  const ayer = today.subtract(1, 'day').format('YYYY-MM-DD');
  const hoy = today.format('YYYY-MM-DD');
  const previo = await shifts.getCashContext();
  const turno = await shifts.open(user.id, { fondoInicial: 0, turnoAnteriorId: previo.pending?.id });
  await ds.transaction(m => boxes.createBox({ date: ayer, totalPrice: 500 }, m));
  await ds.getRepository(CashEntry).update({ turnoId: turno.id }, { createdAt: today.subtract(1, 'hour').toDate() });
  await ds.getRepository(Turno).update(turno.id, { fechaApertura: today.subtract(4, 'hour').toDate(), fechaOperativa: ayer });
  const siguiente = (await shifts.getCashContext()).active;
  await ds.transaction(m => boxes.createBox({ date: hoy, totalPrice: 900 }, m));
  const boxAyer = await boxes.findBoxByDate(ayer);
  const boxHoy = await boxes.findBoxByDate(hoy);
  const oldRow = boxAyer.turnosDelDia.find(t => t.turnoId === turno.id);
  const newRow = boxHoy.turnosDelDia.find(t => t.turnoId === siguiente.id);
  assert.ok(oldRow);
  assert.ok(newRow);
  assert.equal(oldRow.efectivoDelDia, 500);
  assert.equal(newRow.efectivoDelDia, 900);
  assert.equal(oldRow.turno.cierreAutomatico, true);
  assert.equal(newRow.turno.continuacionDeId, turno.id);
  assert.equal(newRow.abarcaOtrosDias, false);
  assert.equal((await shifts.getCashContext()).efectivoDisponible, 1400);
  assert.ok(boxHoy.turnosDelDia.every(t => t.turnoId !== undefined));
});


test('migración conserva valores anteriores y permite vehículos nuevos en las cinco tablas', async () => {
  const runner = ds.createQueryRunner();
  await runner.connect();
  await runner.startTransaction();
  try {
    await runner.query('CREATE SCHEMA vehicle_migration_test');
    await runner.query('SET LOCAL search_path TO vehicle_migration_test');
    await runner.query("CREATE TYPE legacy_vehicle AS ENUM ('AUTO', 'CAMIONETA')");
    const tables = ['tickets', 'tickets-price', 'ticket_price_brackets', 'ticket_registrations', 'ticket_registration_for_days'];
    for (const table of tables) {
      await runner.query(`CREATE TABLE "${table}" (id integer, "vehicleType" legacy_vehicle)`);
      await runner.query(`INSERT INTO "${table}" VALUES (1, 'AUTO'), (2, 'CAMIONETA'), (3, NULL)`);
    }
    const Migration = load('database/migrations/1790000000000-flexible-vehicle-types', 'FlexibleVehicleTypes1790000000000');
    await new Migration().up(runner);
    for (const table of tables) {
      assert.deepEqual((await runner.query(`SELECT "vehicleType" FROM "${table}" ORDER BY id`)).map(r => r.vehicleType), ['AUTO', 'CAMIONETA', null]);
      await runner.query(`INSERT INTO "${table}" VALUES (4, 'MOTO')`);
    }
    assert.equal((await runner.query('SELECT * FROM ticket_vehicle_types')).length, 2);
  } finally { await runner.rollbackTransaction(); await runner.release(); }
});

test('simular opciones sin guardar no cambia tarifas, registros ni caja', async () => {
  const before = await tickets.getSchedule();
  const count = await ds.getRepository(Registration).count();
  const cash = await totalBox();
  const options = load('tickets/pricing/pricing.types', 'defaultPricingOptions')();
  options.charging = { enabled: true, mode: 'PROPORTIONAL', unitMinutes: 60, rates: [{ vehicleType: 'AUTO', dayPrice: 600, nightPrice: 1200 }] };
  options.crossing = { enabled: true, mode: 'SPLIT' };
  const result = await tickets.previewPrice('AUTO', 'DAY', 137, '2026-09-18T19:30:00-03:00', options);
  assert.equal(result.price, 2440);
  assert.equal(result.breakdown.reduce((n, line) => n + line.amount, 0), result.price);
  assert.deepEqual((await tickets.getSchedule()).pricingOptions, before.pricingOptions);
  assert.equal(await ds.getRepository(Registration).count(), count);
  assert.equal(await totalBox(), cash);
});

test('vehículo nuevo: patente y ticket físico conservan sus reglas al cambiar precios o desactivarlo', async () => {
  const before = await tickets.getSchedule();
  await tickets.createVehicleType({ code: 'MOTO', name: 'Moto' });
  const options = load('tickets/pricing/pricing.types', 'defaultPricingOptions')();
  options.charging = { enabled: true, mode: 'STARTED', unitMinutes: 60, rates: ['AUTO', 'CAMIONETA', 'MOTO'].map(vehicleType => ({ vehicleType, dayPrice: 700, nightPrice: 700 })) };
  await tickets.updateSchedule({ pricingOptions: options });
  const plate = await age(await tickets.createRegistrationByPlate({ vehicleType: 'MOTO', licensePlate: 'MOTO123' }));
  const physical = await tickets.create({ codeBar: '98765432101', vehicleType: 'MOTO' });
  const first = await scanner.start({ barCode: physical.codeBar });
  await age({ id: first.registrationId });
  options.charging.rates.forEach(rate => { rate.dayPrice = 900; rate.nightPrice = 900; });
  await tickets.updateSchedule({ pricingOptions: options });
  await tickets.updateVehicleType('MOTO', { name: 'Motocicleta', enabled: false });
  await assert.rejects(tickets.createRegistrationByPlate({ vehicleType: 'MOTO', licensePlate: 'MOTO456' }), /desactivado/);
  const second = await scanner.start({ barCode: physical.codeBar });
  assert.equal(second.requiresClose, true);
  for (const id of [plate.id, first.registrationId]) {
    const dto = await payload(id);
    assert.equal(dto.expectedPrice, 700);
    await tickets.closeRegistrationByPlate(id, dto, user.id);
    const saved = await ds.getRepository(Registration).findOneBy({ id });
    assert.equal(saved.vehicleType, 'MOTO');
    assert.equal(saved.pricingBreakdown.reduce((n, line) => n + line.amount, 0), 700);
  }
  await tickets.updateSchedule({ pricingOptions: before.pricingOptions });
});


test('un administrador puede cerrar con motivo el turno de un operador dado de baja', async () => {
  const operator = await ds.getRepository(User).save({ username: 'retired', firstName: 'Retired', lastName: 'Operator', email: 'retired@example.test', role: 'USER' });
  const turno = await ds.getRepository(Turno).save({ usuarioApertura: { id: operator.id }, fondoInicial: 500, cashVersion: 2, estado: 'ABIERTO' });
  await ds.getRepository(User).softDelete(operator.id);
  const dto = { efectivoContado: 500, efectivoEsperado: 500, efectivoParaSiguiente: 200 };
  await assert.rejects(shifts.close(turno.id, user.id, dto, 'USER'), /operador responsable/);
  await assert.rejects(shifts.close(turno.id, user.id, dto, 'ADMIN'), /por qué/);
  const closed = await shifts.close(turno.id, user.id, { ...dto, motivoCierreForzado: 'El operador fue dado de baja' }, 'ADMIN');
  assert.equal(closed.estado, 'CERRADO');
  assert.equal(closed.cierreForzado, true);
  assert.equal(closed.efectivoRetirado, 300);
  assert.equal(closed.efectivoParaSiguiente, 200);
});

test('permanencia retirada: se desactiva para nuevas entradas y respeta copias anteriores', async () => {
  const options = load('tickets/pricing/pricing.types', 'defaultPricingOptions')();
  options.stay.enabled = true;
  options.stay.freeMinutes = 40;
  const before = await tickets.previewPrice('AUTO', 'DAY', 30, '2026-09-18T10:00:00-03:00');
  await tickets.updateSchedule({ pricingOptions: options });
  assert.equal((await tickets.getSchedule()).pricingOptions.stay.enabled, false);
  const [stored] = await ds.getRepository(Schedule).find({ order: { updatedAt: 'DESC' }, take: 1 });
  assert.equal(stored.pricingOptions.stay.enabled, false);
  const current = await tickets.previewPrice('AUTO', 'DAY', 30, '2026-09-18T10:00:00-03:00', options);
  assert.equal(current.price, before.price);
  const fresh = await openPlate();
  assert.equal(fresh.pricingSnapshot.schedule.pricingOptions.stay.enabled, false);
  const historical = JSON.parse(JSON.stringify(fresh.pricingSnapshot));
  historical.schedule.pricingOptions.stay.enabled = true;
  historical.schedule.pricingOptions.stay.freeMinutes = 40;
  await ds.getRepository(Registration).update(fresh.id, { pricingSnapshot: historical });
  const summary = await tickets.getCloseSummary(fresh.id);
  assert.equal(summary.previewBracket.price, 0);
});


test('migración de turnos: un abierto por usuario y playa, con cierres históricos conservados', async () => {
  const Migration = load('database/migrations/1790000027000-turnos-por-usuario', 'TurnosPorUsuario1790000027000');
  const runner = ds.createQueryRunner();
  await runner.connect();
  await runner.startTransaction();
  try {
    await runner.query('CREATE SCHEMA turnos_index_test');
    await runner.query('SET LOCAL search_path TO turnos_index_test');
    await runner.query('CREATE TABLE turnos ("playaId" uuid, "usuarioAperturaId" uuid, estado varchar)');
    const migration = new Migration();
    await migration.up(runner);
    await migration.up(runner);
    await migration.down(runner);
    await migration.up(runner);
    const { randomUUID } = require('node:crypto');
    const playa = randomUUID(), operator = randomUUID(), other = randomUUID();
    const insert = (p, u, state) => runner.query('INSERT INTO turnos VALUES ($1, $2, $3)', [p, u, state]);
    await insert(playa, operator, 'ABIERTO');
    await insert(playa, other, 'ABIERTO');
    await insert(randomUUID(), operator, 'ABIERTO');
    await insert(playa, operator, 'CERRADO');
    await insert(playa, operator, 'CERRADO');
    await assert.rejects(insert(playa, operator, 'ABIERTO'), error => error.code === '23505');
  } finally { await runner.rollbackTransaction(); await runner.release(); }
});


test('escaneo: busca solo patentes exactas activas y conserva duplicados para elegir', async () => {
  const repo = ds.getRepository(Registration);
  const base = { description: 'Entrada de prueba de cámara', entryMode: 'PLATE', vehicleType: 'AUTO', entryDay: '2026-10-06', entryTime: '08:00:00', price: 0, noPlate: false };
  const first = await repo.save({ ...base, licensePlateOriginal: 'SO123AA', licensePlateNormalized: 'SO123AA', licensePlateSearch: '50123AA' });
  const second = await repo.save({ ...base, entryTime: '09:00:00', licensePlateOriginal: 'SO123AA', licensePlateNormalized: 'SO123AA', licensePlateSearch: '50123AA' });
  await repo.save({ ...base, licensePlateOriginal: 'S0123AA', licensePlateNormalized: 'S0123AA', licensePlateSearch: '50123AA' });
  await repo.save({ ...base, licensePlateOriginal: 'SO123AA', licensePlateNormalized: 'SO123AA', departureDay: '2026-10-06', departureTime: '10:00:00' });
  const found = await tickets.getPlateStatus('so 123 aa');
  assert.equal(found.plate, 'SO123AA');
  assert.deepEqual(found.hourly.map(r => r.id), [first.id, second.id]);
  assert.deepEqual(found.daily, []);
  const legacy = await repo.save({ ...base, entryMode: 'BARCODE', vehiclePlateCustomer: 'leg-123', licensePlateNormalized: null });
  assert.deepEqual((await tickets.getPlateStatus('LEG123')).hourly.map(r => r.id), [legacy.id]);
  assert.deepEqual(await tickets.getPlateStatus('NEW123'), { plate: 'NEW123', hourly: [], daily: [], similares: [], salidaReciente: null });
  await assert.rejects(tickets.getPlateStatus('---'), /patente no es válida/);
  // Un carácter mal leído no encuentra nada exacto, pero ofrece los de adentro parecidos (y nunca
  // uno con salida); con coincidencia exacta no se ofrecen.
  const malLeida = await tickets.getPlateStatus('SO128AA');
  assert.deepEqual(malLeida.hourly, []);
  const parecidas = malLeida.similares.map(r => r.licensePlateNormalized);
  assert.ok(parecidas.includes('SO123AA') && parecidas.includes('S0123AA'));
  assert.ok(malLeida.similares.every(r => r.departureTime === null));
  assert.deepEqual(found.similares, []);
  // Cobrar salida: la búsqueda trae las que coinciden y, después, las parecidas marcadas, sin repetir.
  const busqueda = await tickets.searchActiveRegistrations('SO128AA');
  assert.ok(busqueda.some(r => r.id === first.id));
  assert.ok(busqueda.every(r => r.parecida === true && r.departureTime === null));
  const exacta = await tickets.searchActiveRegistrations('SO123AA');
  assert.ok(exacta.some(r => r.id === first.id && !r.parecida));
  assert.equal(new Set(exacta.map(r => r.id)).size, exacta.length);
  assert.ok((await tickets.searchActiveRegistrations('SO1')).every(r => !r.parecida), 'con poco texto no hay parecidas');
});

test('escaneo: encuentra abonos activos con formatos históricos sin incluir retirados', async () => {
  const repo = ds.getRepository(RegistrationDay);
  const base = { description: 'Abono de prueba', vehicleType: 'AUTO', price: 0, dateNow: '2026-10-06', ticketTimeType: 'DIA', days: 1, paid: false };
  const daily = await repo.save({ ...base, vehiclePlateCustomer: 'xx 123-yy', retired: false });
  await repo.save({ ...base, vehiclePlateCustomer: 'XX123YY', retired: true });
  const found = await tickets.getPlateStatus('XX123YY');
  assert.deepEqual(found.daily.map(r => r.id), [daily.id]);
  assert.deepEqual(found.hourly, []);
});


test('descuento parcial: reduce el saldo, cobra solo el resto y conserva autores separados en la planilla', async () => {
  const registration = await openPlate();
  const actor = await ds.getRepository(User).save({ username: 'discount-exit', firstName: 'Ana', lastName: 'Salida', email: 'discount-exit@example.test', role: 'ADMIN' });
  let ctx = await shifts.getCashContext(user.id);
  const cash = ctx.cajas.find(c => c.id === ctx.active?.cajaId) || ctx.cajas.find(c => c.principal);
  if (!ctx.active) await shifts.open(user.id, { cajaId: cash.id, fondoInicial: cash.efectivoDisponible, sesionAnteriorId: cash.pending?.id, turnoAnteriorId: cash.legacyPending?.id });
  // Quien registra la salida trabaja con su propia caja (una persona por caja).
  const cajaSalida = await shifts.saveCaja({ nombre: 'Caja de salida', fondoObjetivo: 0 });
  await shifts.open(actor.id, { cajaId: cajaSalida.id, fondoInicial: 0, cambioAgregado: 0 });
  const before = await totalBox();
  const summary = await tickets.discountRegistration(registration.id, { monto: 300, motivo: 'Promoción acordada', expectedPrice: 1000, expectedCollected: 0 }, user.id);
  assert.equal(summary.previewBracket.price, 700);
  assert.equal(summary.saldoACobrar, 700);
  assert.equal(summary.totalCollectedSoFar, 0);
  assert.equal(await totalBox(), before);
  assert.equal(await movements.sumByRegistration(registration.id), 0);
  await tickets.closeRegistrationByPlate(registration.id, await payload(registration.id), actor.id);
  assert.equal(await totalBox(), before + 700);
  assert.equal(await movements.sumByRegistration(registration.id), 700);
  const saved = await ds.getRepository(Registration).findOneBy({ id: registration.id });
  assert.equal(saved.price, 700);
  assert.equal(saved.exitOperatorName, 'Ana Salida');
  const box = await boxes.findBoxByDate(saved.departureDay);
  const discount = box.ticketMovements.find(m => m.tipo === 'DESCUENTO' && m.ticketRegistration.id === registration.id);
  assert.equal(discount.monto, 300);
  assert.equal(discount.motivo, 'Promoción acordada');
  assert.equal(discount.operador, 'Test Operator');
  assert.equal(discount.usuario, undefined);
  assert.equal(box.ticketMovements.find(m => m.tipo === 'SALDO' && m.ticketRegistration.id === registration.id).operador, 'Ana Salida');
  assert.equal(box.salidasDelDia.find(s => s.id === registration.id).operador, 'Ana Salida');
});

test('descuento de todo el saldo: respeta el anticipo y permite una salida sin otro cobro', async () => {
  const registration = await openPlate();
  const before = await totalBox();
  await tickets.addAdvancePayment(registration.id, { advancePaidAmount: 400, metodo: 'CASH' }, user.id);
  const summary = await tickets.discountRegistration(registration.id, { monto: 600, motivo: 'Descuento total del saldo', expectedPrice: 1000, expectedCollected: 400 }, user.id);
  assert.equal(summary.previewBracket.price, 400);
  assert.equal(summary.saldoACobrar, 0);
  assert.equal(summary.cambioARetornar, 0);
  await tickets.closeRegistrationByPlate(registration.id, await payload(registration.id, { closeType: 'NO_CHARGE', metodo: undefined }), user.id);
  assert.equal(await movements.sumByRegistration(registration.id), 400);
  assert.equal(await totalBox(), before + 400);
  assert.ok((await ds.getRepository(Registration).findOneBy({ id: registration.id })).departureTime);
});

test('descuento sin pagos: salida gratuita y acreditación digital usan el importe descontado', async () => {
  const free = await openPlate();
  const before = await totalBox();
  await tickets.discountRegistration(free.id, { monto: 1000, motivo: 'Bonificación', expectedPrice: 1000, expectedCollected: 0 }, user.id);
  await tickets.closeRegistrationByPlate(free.id, await payload(free.id, { closeType: 'NO_CHARGE', metodo: undefined }), user.id);
  assert.equal(await totalBox(), before);
  assert.equal(await movements.sumByRegistration(free.id), 0);
  const digital = await openPlate();
  await tickets.discountRegistration(digital.id, { monto: 250, motivo: 'Promoción', expectedPrice: 1000, expectedCollected: 0 }, user.id);
  await ds.transaction(m => tickets.acreditarTransferenciaEn(m, digital.id, 750, 'alias-descuento-test', user.id));
  assert.ok((await ds.getRepository(Registration).findOneBy({ id: digital.id })).departureTime);
  assert.equal(await movements.sumByRegistration(digital.id), 750);
  assert.equal(await totalBox(), before);
});

test('descuento: valida límites, motivo y presupuesto, y dos solicitudes simultáneas no duplican el descuento', async () => {
  const r = await openPlate();
  const dto = { monto: 300, motivo: 'Promoción', expectedPrice: 1000, expectedCollected: 0 };
  for (const bad of [{ monto: 0 }, { monto: -1 }, { monto: 1001 }, { monto: 0.5 }, { motivo: '  ' }, { expectedPrice: 900 }, { expectedCollected: 10 }]) {
    await assert.rejects(tickets.discountRegistration(r.id, { ...dto, ...bad }, user.id));
  }
  assert.equal(await ds.getRepository(Movimiento).count({ where: { ticketRegistration: { id: r.id } } }), 0);
  const results = await Promise.allSettled([1, 2].map(() => tickets.discountRegistration(r.id, dto, user.id)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal((await tickets.getCloseSummary(r.id)).previewBracket.price, 700);
  assert.equal(await ds.getRepository(Movimiento).count({ where: { ticketRegistration: { id: r.id } } }), 1);
  await tickets.closeRegistrationByPlate(r.id, await payload(r.id), user.id);
  await assert.rejects(tickets.discountRegistration(r.id, dto, user.id), /salida registrada/);
});

test('descuento: uno solo por estadía; cambiarlo lo reemplaza con un movimiento por la diferencia', async () => {
  const r = await openPlate();
  const dto = (monto, motivo, expectedPrice) => ({ monto, total: true, motivo, expectedPrice, expectedCollected: 0 });
  let s = await tickets.discountRegistration(r.id, dto(300, 'Cliente frecuente', 1000), user.id);
  assert.deepEqual(s.descuento, { monto: 300, motivo: 'Cliente frecuente' });
  assert.equal(s.saldoACobrar, 700);
  // El segundo reemplaza al primero: 200 de descuento, no 500.
  s = await tickets.discountRegistration(r.id, dto(200, 'Lo corrigió el encargado', 700), user.id);
  assert.deepEqual(s.descuento, { monto: 200, motivo: 'Lo corrigió el encargado' });
  assert.equal(s.saldoACobrar, 800);
  // El libro no se reescribe: el primero sigue y el segundo es la diferencia.
  const libro = await ds.getRepository(Movimiento).find({ where: { ticketRegistration: { id: r.id } }, order: { sequence: 'ASC' } });
  assert.deepEqual(libro.map(m => [m.tipo, m.monto]), [['DESCUENTO', 300], ['DESCUENTO', -100]]);
  // Una sola nota, con el descuento que quedó.
  const notas = await ds.query(`SELECT context FROM notes WHERE "sourceKey" = $1`, [`descuento:${r.id}`]);
  assert.equal(notas.length, 1);
  assert.match(notas[0].context, /descuento de \$ 200/);
  await assert.rejects(tickets.discountRegistration(r.id, dto(200, 'Igual', 800), user.id), /ya tiene ese descuento/);
  await assert.rejects(tickets.discountRegistration(r.id, dto(1001, 'Demasiado', 800), user.id), /superar/);
  // La lista muestra la estadía con su descuento.
  const lista = await tickets.findAllRegistrations(undefined, true);
  assert.equal(lista.find(x => x.id === r.id).descuento, 200);
  // Y se puede quitar.
  s = await tickets.discountRegistration(r.id, dto(0, 'No correspondía', 800), user.id);
  assert.equal(s.descuento, null);
  assert.equal(s.saldoACobrar, 1000);
});

test('descuento: bloquea un cobro digital pendiente y guarda el autor de gastos y recibos nuevos', async () => {
  const r = await openPlate();
  const QR = load('mercadopago/entities/cobro-mercadopago.entity', 'CobroMercadoPago');
  const qr = await ds.getRepository(QR).save({ registrationId: r.id, tipo: 'HORA', monto: 1000, preferenceId: 'test', initPoint: 'https://example.test', expiraEl: new Date(Date.now() + 60000) });
  await assert.rejects(tickets.discountRegistration(r.id, { monto: 100, motivo: 'Promoción', expectedPrice: 1000, expectedCollected: 0 }, user.id), /pendiente/);
  assert.equal(await ds.getRepository(Movimiento).count({ where: { ticketRegistration: { id: r.id } } }), 0);
  await ds.getRepository(QR).update(qr.id, { estado: 'CANCELADO' });
  await tickets.discountRegistration(r.id, { monto: 100, motivo: 'Promoción', expectedPrice: 1000, expectedCollected: 0 }, user.id);
  const expense = await boxes.createOtherPayment({ description: 'Compra de insumos', price: 50, type: 'EGRESOS', paymentMethod: 'CASH' });
  assert.equal(expense.operatorName, 'Test Operator');
  const ReceiptPayment = load('receipts/entities/receipt-payment.entity', 'ReceiptPayment');
  const payments = await ds.getRepository(ReceiptPayment).find();
  assert.ok(payments.length > 0);
  assert.ok(payments.every(p => p.operatorName === 'Test Operator'));
});


test('operador aplica descuentos parciales y totales y queda identificado en la planilla', async () => {
  const operator = await ds.getRepository(User).save({ username: 'operator-discount', firstName: 'Operador', lastName: 'Descuento', email: 'operator-discount@example.test', role: 'USER' });
  const registration = await openPlate();
  const before = await totalBox();
  await tenantContext.run({ userId: operator.id, role: 'USER' }, async () => {
    const partial = await tickets.discountRegistration(registration.id, { monto: 300, motivo: 'Cliente frecuente', expectedPrice: 1000, expectedCollected: 0 }, operator.id);
    assert.equal(partial.saldoACobrar, 700);
    const total = await tickets.discountRegistration(registration.id, { monto: 700, motivo: 'Descuento del saldo restante', expectedPrice: 700, expectedCollected: 0 }, operator.id);
    assert.equal(total.saldoACobrar, 0);
    await tickets.closeRegistrationByPlate(registration.id, await payload(registration.id, { closeType: 'NO_CHARGE', metodo: undefined }), operator.id);
    const saved = await ds.getRepository(Registration).findOneBy({ id: registration.id });
    assert.equal(saved.exitOperatorName, 'Operador Descuento');
    const box = await boxes.findBoxByDate(saved.departureDay);
    const rows = box.ticketMovements.filter(m => m.ticketRegistration.id === registration.id);
    assert.equal(rows.length, 2);
    assert.ok(rows.every(m => m.tipo === 'DESCUENTO' && m.operador === 'Operador Descuento'));
    assert.equal(box.salidasDelDia.find(s => s.id === registration.id).operador, 'Operador Descuento');
  });
  assert.equal(await totalBox(), before);
});


test('avisos de operador: descuento y entrada duplicada conservan autor, patente y motivo', async () => {
  const Note = load('notes/entities/note.entity', 'Note');
  const operator = await ds.getRepository(User).save({ username: 'avisos-operator', firstName: 'Eva', lastName: 'Operadora', email: 'avisos-operator@example.test', role: 'USER' });
  await tenantContext.run({ userId: operator.id, role: 'USER' }, async () => {
    const original = await openPlate();
    const duplicate = await tickets.createRegistrationByPlate({ vehicleType: 'AUTO', licensePlate: original.licensePlateOriginal, duplicateOverride: true, duplicateOverrideReason: 'Entró con un segundo vehículo' }, operator.id);
    const entrance = await ds.getRepository(Note).findOne({ where: { sourceKey: `entrada:${duplicate.id}` }, relations: ['user'] });
    assert.equal(entrance.user.id, operator.id);
    assert.equal(entrance.context, original.licensePlateOriginal);
    assert.equal(entrance.description, duplicate.duplicatePlateOverrideReason);
    const request = { monto: 200, motivo: 'Promoción del día', expectedPrice: 1000, expectedCollected: 0 };
    await tickets.discountRegistration(original.id, request, operator.id);
    // Una nota por estadía, no por movimiento: corregir el descuento la actualiza.
    const discount = await ds.getRepository(Note).findOne({ where: { sourceKey: `descuento:${original.id}` }, relations: ['user'] });
    assert.equal(discount.description, request.motivo);
    assert.equal(discount.user.id, operator.id);
    assert.ok(discount.context.includes(original.licensePlateOriginal));
    await assert.rejects(tickets.discountRegistration(original.id, request, operator.id), /cambi/);
    assert.equal(await ds.getRepository(Note).count({ where: { sourceType: 'TICKET', sourceId: original.id } }), 1);
  });
});

// La entrada que se cargó tarde (el operador creyó haberla registrado y la cargó al cobrar): el
// panel de cobro permite poner la hora real, solo hacia atrás y solo recién cargada.
const TZ_AR = 'America/Argentina/Buenos_Aires';
test('tolerancia: el auto que se va antes no paga si la playa lo tiene activo; las estadías anteriores, como entraron', async () => {
  const repo = ds.getRepository(Schedule);
  const settings = await repo.findOneOrFail({ where: {} });
  const anterior = await age(await tickets.createRegistrationByPlate({ vehicleType: 'AUTO', licensePlate: 'TOLANT1' }), 2);
  await repo.update(settings.id, { sinCobroEnTolerancia: true, graceMinutes: 5 });
  try {
    const nueva = await age(await tickets.createRegistrationByPlate({ vehicleType: 'AUTO', licensePlate: 'TOLNUE1' }), 2);
    const gratis = await tickets.getCloseSummary(nueva.id);
    assert.equal(gratis.previewBracket.price, 0);
    assert.equal(gratis.saldoACobrar, 0);
    // La que entró con la opción apagada conserva su copia de tarifas: se cobra.
    assert.ok((await tickets.getCloseSummary(anterior.id)).previewBracket.price > 0);
    // Desde la tolerancia en adelante se cobra como siempre.
    await age(nueva, 6);
    assert.ok((await tickets.getCloseSummary(nueva.id)).previewBracket.price > 0);
  } finally {
    await repo.update(settings.id, { sinCobroEnTolerancia: false });
    // No quedan adentro para las pruebas que cuentan ocupación.
    await ds.query(`DELETE FROM ticket_registrations WHERE "licensePlateOriginal" IN ('TOLANT1', 'TOLNUE1')`);
  }
});

test('entrada olvidada: corrige la hora hacia atrás una sola vez y recalcula el cobro', async () => {
  const registration = await tickets.createRegistrationByPlate({ vehicleType: 'AUTO', licensePlate: 'OLV' + (++counter) });
  assert.equal((await tickets.getCloseSummary(registration.id)).previewBracket.price, 1000);
  const real = dayjs().tz(TZ_AR).subtract(2, 'hour');
  const result = await tickets.corregirEntradaOlvidada(registration.id, real.toISOString(), user.id);
  assert.equal(result.summary.registration.entryTime, real.format('HH:mm:00'));
  assert.ok(result.summary.elapsedMinutes >= 119);
  assert.equal(result.summary.previewBracket.price, 2000);
  assert.equal(result.entrada, real.format('DD/MM HH:mm'));
  assert.equal(result.patente, registration.licensePlateOriginal);
  // Ya corregida deja de ser «recién cargada»: no se puede seguir moviendo.
  await assert.rejects(
    tickets.corregirEntradaOlvidada(registration.id, real.subtract(1, 'hour').toISOString(), user.id),
    error => error.getResponse().code === 'ENTRADA_NO_CORREGIBLE',
  );
});

test('entrada olvidada: no adelanta, no pasa de 24 h, no toca estadías viejas ni pisa otra de la misma patente', async () => {
  const fresca = await tickets.createRegistrationByPlate({ vehicleType: 'AUTO', licensePlate: 'OLV' + (++counter) });
  await assert.rejects(tickets.corregirEntradaOlvidada(fresca.id, dayjs().add(1, 'minute').toISOString(), user.id), /anterior/);
  await assert.rejects(tickets.corregirEntradaOlvidada(fresca.id, dayjs().subtract(25, 'hour').toISOString(), user.id), /24 horas/);
  const vieja = await openPlate();
  await assert.rejects(
    tickets.corregirEntradaOlvidada(vieja.id, dayjs().subtract(2, 'hour').toISOString(), user.id),
    error => error.getResponse().code === 'ENTRADA_NO_CORREGIBLE',
  );
  // La misma patente salió hace 30 minutos: correr la entrada nueva antes de esa salida cobraría
  // dos veces el mismo tiempo; después de la salida, sí se puede.
  const plate = 'OLV' + (++counter);
  const previa = await age(await tickets.createRegistrationByPlate({ vehicleType: 'AUTO', licensePlate: plate }), 180);
  const salida = dayjs().tz(TZ_AR).subtract(30, 'minute');
  await ds.getRepository(Registration).update(previa.id, { departureDay: salida.format('YYYY-MM-DD'), departureTime: salida.format('HH:mm:ss') });
  const otra = await tickets.createRegistrationByPlate({ vehicleType: 'AUTO', licensePlate: plate });
  await assert.rejects(
    tickets.corregirEntradaOlvidada(otra.id, dayjs().subtract(2, 'hour').toISOString(), user.id),
    error => error.getResponse().code === 'ENTRADA_SOLAPADA',
  );
  const bien = await tickets.corregirEntradaOlvidada(otra.id, dayjs().subtract(20, 'minute').toISOString(), user.id);
  assert.ok(bien.summary.elapsedMinutes >= 19);
});

test('corregir datos al cobrar: otro tipo pasa a sus tarifas y la patente se normaliza', async () => {
  if (!(await tickets.getVehicleTypes()).some(t => t.code === 'CAMIONETA')) await tickets.createVehicleType({ code: 'CAMIONETA', name: 'Camioneta' });
  await tickets.createPriceBracket({ vehicleType: 'CAMIONETA', label: 'Hora camioneta', uptoMinutes: 60, price: 2500 });
  await tickets.createPriceBracket({ vehicleType: 'CAMIONETA', label: 'Extra camioneta', price: 2500, recurringUnitMinutes: 60, recurringPriceMode: 'FIXED' });
  const r = await openPlate();
  const otra = await openPlate();
  try {
    assert.equal((await tickets.getCloseSummary(r.id)).previewBracket.price, 1000);
    const res = await tickets.corregirDatosEstadia(r.id, { vehicleType: 'CAMIONETA', licensePlate: 'cz 123 zz' }, user.id);
    assert.equal(res.summary.previewBracket.price, 2500, 'se cobra con la tarifa de camioneta');
    assert.deepEqual([res.tipoAnterior, res.tipo, res.patente], ['AUTO', 'CAMIONETA', 'CZ 123 ZZ']);
    const guardada = await ds.getRepository(Registration).findOneBy({ id: r.id });
    assert.deepEqual([guardada.licensePlateNormalized, guardada.vehicleType], ['CZ123ZZ', 'CAMIONETA']);
    assert.ok(guardada.pricingSnapshot.brackets.every(b => b.vehicleType === 'CAMIONETA'), 'la copia de tarifas es la del tipo nuevo');
    await assert.rejects(tickets.corregirDatosEstadia(otra.id, { licensePlate: 'CZ123ZZ' }, user.id), /ya está adentro/);
    await assert.rejects(tickets.corregirDatosEstadia(r.id, { vehicleType: 'NOEXISTE' }, user.id), /no existe o está desactivado/);
  } finally {
    await tickets.closeRegistrationByPlate(r.id, await payload(r.id), user.id);
    await tickets.closeRegistrationByPlate(otra.id, await payload(otra.id), user.id);
  }
  await assert.rejects(tickets.corregirDatosEstadia(r.id, { vehicleType: 'AUTO' }, user.id), /salida registrada/);
});

test('corregir datos al cobrar: apellido, WhatsApp, DNI y modelo, sin tocar lo que se cobra', async () => {
  const r = await age(await tickets.createRegistrationByPlate({ vehicleType: 'AUTO', licensePlate: 'DATO' + (++counter), lastNameCustomer: 'Perez', phoneCustomer: '5491112345678', modeloVehiculo: 'Fiat Uno' }));
  const sinPatente = await age(await tickets.createRegistrationByPlate({ vehicleType: 'AUTO', noPlate: true, lastNameCustomer: 'Gomez' }));
  try {
    const precio = (await tickets.getCloseSummary(r.id)).previewBracket.price;
    // null es «se borra» (lo que llega del DTO cuando el campo viene vacío); sin enviar, no cambia.
    const res = await tickets.corregirDatosEstadia(r.id, { lastNameCustomer: 'Pérez', phoneCustomer: null, documentoCustomer: '30123456', modeloVehiculo: 'Fiat Palio' }, user.id);
    assert.equal(res.summary.previewBracket.price, precio, 'los datos del cliente no cambian el importe');
    // A la Actividad va qué se corrigió, no el teléfono ni el DNI.
    assert.equal(res.datosCorregidos, 'apellido, WhatsApp, DNI, modelo');
    const guardada = await ds.getRepository(Registration).findOneBy({ id: r.id });
    assert.deepEqual([guardada.lastNameCustomer, guardada.phoneCustomer, guardada.documentoCustomer, guardada.modeloVehiculo], ['Pérez', null, '30123456', 'Fiat Palio']);
    assert.equal((await tickets.corregirDatosEstadia(r.id, { lastNameCustomer: 'Pérez' }, user.id)).datosCorregidos, null, 'lo mismo que figura no es un cambio');
    // Sin patente, el apellido la identifica: se corrige, pero no se borra.
    await assert.rejects(tickets.corregirDatosEstadia(sinPatente.id, { lastNameCustomer: null }, user.id), /necesita el apellido/);
    await tickets.corregirDatosEstadia(sinPatente.id, { lastNameCustomer: 'Gómez' }, user.id);
    assert.equal((await ds.getRepository(Registration).findOneBy({ id: sinPatente.id })).lastNameCustomer, 'Gómez');
  } finally {
    await tickets.closeRegistrationByPlate(r.id, await payload(r.id), user.id);
    await tickets.closeRegistrationByPlate(sinPatente.id, await payload(sinPatente.id), user.id);
  }
});

test('pase: corrige patente, tipo (solo sin cobrar) y desde cuándo está, sin mover la fecha de alta', async () => {
  if (!(await tickets.getVehicleTypes()).some(t => t.code === 'CAMIONETA')) await tickets.createVehicleType({ code: 'CAMIONETA', name: 'Camioneta' });
  // Usa las tarifas por día que haya (otra prueba deja la de auto) y carga las que falten.
  const tarifas = ds.getRepository(TicketPrice);
  const propias = [];
  const tarifaDia = async (vehicleType, precio) => {
    const existente = await tarifas.findOneBy({ ticketTimeType: 'DIA', vehicleType });
    if (existente) return existente.ticketTimePrice;
    propias.push((await tarifas.save({ ticketTimeType: 'DIA', vehicleType, ticketTimePrice: precio })).id);
    return precio;
  };
  const auto = await tarifaDia('AUTO', 2000);
  const camioneta = await tarifaDia('CAMIONETA', 3000);
  try {
    const pase = await tickets.createRegistrationForDay({ ticketTimeType: 'DIA', vehicleType: 'AUTO', days: 1, vehiclePlateCustomer: 'PASE' + (++counter), paid: false }, user.id);
    const ayer = dayjs().tz(TZ_AR).subtract(1, 'day').hour(15).minute(0);
    const res = await tickets.corregirPase(pase.id, { licensePlate: ' ab 123 cd ', vehicleType: 'CAMIONETA', desde: ayer.toISOString() });
    assert.deepEqual([res.patente, res.tipoAnterior, res.tipo, res.importeAnterior, res.importe], ['AB 123 CD', 'AUTO', 'CAMIONETA', auto, camioneta]);
    assert.equal(res.desde, ayer.format('DD/MM HH:mm'));
    const guardado = await ds.getRepository(RegistrationDay).findOneBy({ id: pase.id });
    assert.equal(dayjs(guardado.desde).valueOf(), ayer.second(0).millisecond(0).valueOf());
    assert.equal(guardado.dateNow, pase.dateNow, 'la fecha de alta de la caja no cambia');
    assert.match(guardado.description, /CAMIONETA/);
    // Solo hacia atrás de cuando se cargó, y no más de 90 días: otro mes sí.
    await assert.rejects(tickets.corregirPase(pase.id, { desde: dayjs().add(1, 'minute').toISOString() }), codigo('DESDE_POSTERIOR'));
    await assert.rejects(tickets.corregirPase(pase.id, { desde: dayjs().subtract(91, 'day').toISOString() }), codigo('DESDE_MUY_ANTERIOR'));
    const otroMes = dayjs().tz(TZ_AR).subtract(40, 'day').hour(9).minute(30);
    assert.equal((await tickets.corregirPase(pase.id, { desde: otroMes.toISOString() })).desde, otroMes.format('DD/MM HH:mm'));
    // Cobrado, el tipo ya no se cambia (cambiaría el precio); la patente sí.
    await tickets.updateTicketStatus(pase.id, { paid: true, paymentMetodo: 'CASH' }, user.id);
    await assert.rejects(tickets.corregirPase(pase.id, { vehicleType: 'AUTO' }), codigo('PASE_PAGADO'));
    assert.equal((await tickets.corregirPase(pase.id, { licensePlate: 'AB123CE' })).importe, camioneta);
    await tickets.updateTicketStatus(pase.id, { retired: true }, user.id);
    await assert.rejects(tickets.corregirPase(pase.id, { licensePlate: 'AB123CF' }), codigo('PASE_RETIRADO'));
  } finally {
    if (propias.length) await tarifas.delete(propias);
  }
});

test('estadía por hora que era por día: pasa a un pase desde la entrada y la estadía por hora se quita', async () => {
  const existente = await ds.getRepository(TicketPrice).findOneBy({ ticketTimeType: 'DIA', vehicleType: 'AUTO' });
  const tarifa = existente ?? await ds.getRepository(TicketPrice).save({ ticketTimeType: 'DIA', vehicleType: 'AUTO', ticketTimePrice: 2000 });
  const precioDia = tarifa.ticketTimePrice;
  let semana = null;
  try {
    const r = await age(await tickets.createRegistrationByPlate({ vehicleType: 'AUTO', licensePlate: 'HORA' + (++counter) }), 20 * 60);
    const entrada = await ds.getRepository(Registration).findOneBy({ id: r.id });
    const res = await tickets.pasarAPase(r.id, { ticketTimeType: 'DIA', days: 1 }, user.id);
    assert.equal(await ds.getRepository(Registration).countBy({ id: r.id }), 0, 'la estadía por hora ya no está');
    const pase = await ds.getRepository(RegistrationDay).findOneBy({ id: res.pase.id });
    assert.deepEqual([pase.vehiclePlateCustomer, pase.vehicleType, pase.price, pase.paid, pase.retired, pase.days], [r.licensePlateOriginal, 'AUTO', precioDia, false, false, 1]);
    assert.equal(dayjs(pase.desde).tz(TZ_AR).format('YYYY-MM-DD HH:mm:ss'), `${entrada.entryDay} ${entrada.entryTime}`, 'cuenta desde que entró');
    assert.equal(pase.dateNow, dayjs().tz(TZ_AR).format('YYYY-MM-DD'));
    assert.ok(res.importePorHora > 0);
    assert.equal(res.importe, precioDia);

    // Sin tarifa por semana no pasa nada: la estadía por hora sigue.
    const sinTarifa = await openPlate();
    await assert.rejects(tickets.pasarAPase(sinTarifa.id, { ticketTimeType: 'SEMANA', weeks: 1 }, user.id), codigo('TICKET_PRICE_NOT_FOUND'));
    assert.equal(await ds.getRepository(Registration).countBy({ id: sinTarifa.id }), 1);
    // Semanas con días sueltos, como en el alta de un pase: semana + días × tarifa por día.
    semana = await ds.getRepository(TicketPrice).save({ ticketTimeType: 'SEMANA', vehicleType: 'AUTO', ticketTimePrice: 9000 });
    const conDias = await tickets.pasarAPase(sinTarifa.id, { ticketTimeType: 'SEMANA_Y_DIA', weeks: 1, days: 2 }, user.id);
    assert.equal(conDias.importe, 9000 + 2 * precioDia);
    assert.match(conDias.detalle, /1 semana\/s y 2 día\/s/);
    assert.deepEqual([conDias.pase.weeks, conDias.pase.days], [1, 2]);
    // Con cobros no: se registra la salida y se corrige con un ajuste.
    const conAnticipo = await openPlate();
    await ds.query(`UPDATE ticket_registrations SET "advancePaidAmount" = 500 WHERE id = $1`, [conAnticipo.id]);
    await assert.rejects(tickets.pasarAPase(conAnticipo.id, { ticketTimeType: 'DIA', days: 1 }, user.id), codigo('ESTADIA_CON_COBROS'));
    assert.equal(await ds.getRepository(RegistrationDay).countBy({ vehiclePlateCustomer: conAnticipo.licensePlateOriginal }), 0);
    await ds.query(`UPDATE ticket_registrations SET "advancePaidAmount" = 0 WHERE id = $1`, [conAnticipo.id]);
    await tickets.eliminarEstadiaPorError(conAnticipo.id);
  } finally {
    if (!existente) await ds.getRepository(TicketPrice).delete({ id: tarifa.id });
    if (semana) await ds.getRepository(TicketPrice).delete({ id: semana.id });
  }
});
