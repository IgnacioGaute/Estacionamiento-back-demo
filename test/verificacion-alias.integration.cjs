// Verificación de transferencias al alias contra PostgreSQL real. Ejecutar después de pnpm build
// (carga desde dist/). PostgreSQL efímero: nunca lee .env ni usa la base del proyecto. MercadoPago
// está simulado: `fetch` devuelve los pagos que arma cada prueba.
const { test, before, after } = require('node:test');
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
const Turno = load('turnos/entities/turno.entity', 'Turno');
const Box = load('box-lists/entities/box-list.entity', 'BoxList');
const Other = load('box-lists/entities/other-payment.entity', 'OtherPayment');
const User = load('users/entities/user.entity', 'User');
const Empresa = load('tenancy/entities/empresa.entity', 'Empresa');
const Playa = load('tenancy/entities/playa.entity', 'Playa');
const Cuenta = load('mercadopago/entities/cuenta-mercadopago.entity', 'CuentaMercadoPago');
const Intento = load('mercadopago/entities/cobro-transferencia.entity', 'CobroTransferencia');
const Transferencia = load('mercadopago/entities/transferencia-recibida.entity', 'TransferenciaRecibida');
const Adicional = load('saas/entities/empresa-adicional.entity', 'EmpresaAdicional');
const TicketsService = load('tickets/tickets.service', 'TicketsService');
const TurnosService = load('turnos/turnos.service', 'TurnosService');
const MovimientosService = load('movimientos/movimientos.service', 'MovimientosService');
const BoxListsService = load('box-lists/box-lists.service', 'BoxListsService');
const { VerificacionAliasService, olvidarLecturas } = require('../dist/mercadopago/verificacion-alias.service');
const { CONDICIONES_VIGENTES } = require('../dist/mercadopago/condiciones');
const { tenantContext } = require('../dist/tenancy/tenant-context');

let ds, root, pgStarted = false, tickets, alias;
let n = 0;
let operacion = 9000;
// Lo que «devuelve MercadoPago» en la próxima consulta, y si falla.
let pagosMp = [];
let mpFalla = false;
// Desde cuándo se le preguntó a MercadoPago en la última búsqueda.
let ultimaBusquedaDesde = null;
const fetchOriginal = global.fetch;

const bin = process.env.PG_TEST_BIN || 'C:/Program Files/PostgreSQL/18/bin';
const pg = (name, args) => {
  const output = fs.openSync(path.join(root, 'commands.log'), 'a');
  try { return execFileSync(path.join(bin, name + (process.platform === 'win32' ? '.exe' : '')), args, { windowsHide: true, stdio: ['ignore', output, output], timeout: 30000 }); }
  finally { fs.closeSync(output); }
};
const freePort = () => new Promise(resolve => { const server = net.createServer(); server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); }); });
const repo = (e) => ds.getRepository(e);

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'alias-pg-test-'));
  pg('initdb', ['-D', path.join(root, 'data'), '-U', 'postgres', '-A', 'trust', '--encoding=UTF8', '--locale=C']);
  const port = await freePort();
  pgStarted = true;
  pg('pg_ctl', ['-D', path.join(root, 'data'), '-l', path.join(root, 'postgres.log'), '-o', '-h 127.0.0.1 -p ' + port + ' -F', '-w', 'start']);
  ds = new DataSource({ type: 'postgres', host: '127.0.0.1', port, username: 'postgres', database: 'postgres', entities: [path.resolve('dist/**/*.entity.js')], migrations: [load('database/migrations/1790000000000-flexible-vehicle-types', 'FlexibleVehicleTypes1790000000000')], migrationsRun: true, synchronize: true });
  await ds.initialize();
  // Lo mismo que hace installTenantConnections con cada alta: estampar la playa del contexto.
  ds.subscribers.push({ beforeInsert(event) {
    const scope = tenantContext.getStore();
    if (scope && event.entity && event.metadata.findColumnWithPropertyName('playaId') && event.entity.playaId == null) event.entity.playaId = scope.playaId;
  } });
  const shifts = new TurnosService(repo(Turno), repo(Movimiento), ds);
  const movements = new MovimientosService(repo(Movimiento), shifts);
  const boxes = new BoxListsService(repo(Box), repo(Other), ds);
  tickets = new TicketsService(repo(Ticket), repo(TicketPrice), repo(Bracket), repo(Registration), repo(RegistrationDay), repo(Schedule), boxes, { emitNewRegistration() {} }, movements, ds);
  require('./mostrador.cjs').comoMostrador({ tickets, shifts });
  alias = new VerificacionAliasService(repo(Cuenta), repo(Intento), repo(Transferencia), repo(Adicional), { tokenDeEmpresa: async () => 'token-de-prueba' }, tickets, ds);
  await tickets.updateSchedule({ dayStartHour: 8, dayEndHour: 20, graceMinutes: 5, pricingDayTypeBasis: 'ENTRY', barcodeTicketsEnabled: false });
  // Hasta una hora $1000, después $1000 por hora.
  await tickets.createPriceBracket({ vehicleType: 'AUTO', label: 'Hora', uptoMinutes: 60, price: 1000 });
  await tickets.createPriceBracket({ vehicleType: 'AUTO', label: 'Extra', price: 1000, recurringUnitMinutes: 60, recurringPriceMode: 'FIXED' });
  global.fetch = async (url) => {
    assert.ok(String(url).startsWith('https://api.mercadopago.com/v1/payments/search?'));
    ultimaBusquedaDesde = new Date(new URL(String(url)).searchParams.get('begin_date'));
    if (mpFalla) return new Response('{}', { status: 500 });
    return new Response(JSON.stringify({ results: pagosMp, paging: { total: pagosMp.length } }), { status: 200 });
  };
});

after(async () => {
  global.fetch = fetchOriginal;
  if (ds?.isInitialized) await ds.destroy();
  if (pgStarted && fs.existsSync(path.join(root, 'data', 'postmaster.pid'))) pg('pg_ctl', ['-D', path.join(root, 'data'), '-m', 'immediate', '-w', 'stop']);
  if (root) {
    const resolved = path.resolve(root);
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('alias-pg-test-'));
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// Cada prueba con su propia empresa y su cuenta de MercadoPago: así los intentos de una no
// compiten con los de otra.
async function empresaDePrueba() {
  n++;
  const empresa = await repo(Empresa).save({ nombre: 'Empresa ' + n });
  const playaA = await repo(Playa).save({ empresaId: empresa.id, nombre: 'Playa A ' + n });
  const playaB = await repo(Playa).save({ empresaId: empresa.id, nombre: 'Playa B ' + n });
  const operador = await repo(User).save(repo(User).create({ username: 'op' + n, firstName: 'Op', lastName: String(n), email: `op${n}@example.test`, role: 'USER', empresaId: empresa.id }));
  const mpUserId = String(70000 + n);
  await repo(Cuenta).save({ empresaId: empresa.id, mpUserId, nickname: 'PRUEBA', accessToken: 'x', refreshToken: 'y', expiraEl: new Date(Date.now() + 864e5 * 30), estado: 'ACTIVA', condicionesVersion: CONDICIONES_VIGENTES.version, alias: 'playa.prueba', verificacionAlias: true });
  await repo(Adicional).save({ empresaId: empresa.id, codigo: 'VERIFICACION_ALIAS', habilitado: true, precioMensual: 5000 });
  const en = (playa, fn) => tenantContext.run({ empresaId: empresa.id, playaId: playa.id, userId: operador.id, role: 'USER' }, fn);
  return { empresa, playaA, playaB, operador, mpUserId, en };
}

async function estadia(ctx, playa, minutos = 30) {
  const r = await ctx.en(playa, () => tickets.createRegistrationByPlate({ vehicleType: 'AUTO', licensePlate: 'AL' + n + 'X' + (++operacion) }));
  await envejecer(r, minutos);
  return r;
}
async function envejecer(r, minutos) {
  const entrada = dayjs().tz('America/Argentina/Buenos_Aires').subtract(minutos, 'minute');
  await repo(Registration).update(r.id, { entryDay: entrada.format('YYYY-MM-DD'), entryTime: entrada.format('HH:mm:ss') });
}

// Un pago como los que devuelve /v1/payments/search.
const transferencia = (ctx, importe, extra = {}) => ({
  id: ++operacion, collector_id: Number(ctx.mpUserId), status: 'approved', currency_id: 'ARS', transaction_amount: importe,
  operation_type: 'account_fund', payment_type_id: 'bank_transfer', payment_method_id: 'cvu', point_of_interaction: { type: 'PSP_TRANSFER' },
  date_created: new Date().toISOString(), date_approved: new Date().toISOString(), ...extra,
});

const consultar = (ctx, playa, id) => { olvidarLecturas(); return ctx.en(playa, () => alias.consultar(id)); };
const iniciar = (ctx, playa, registrationId) => { olvidarLecturas(); return ctx.en(playa, () => alias.iniciar(registrationId)); };
const movimientosDe = (registrationId) => repo(Movimiento).find({ where: { ticketRegistration: { id: registrationId } } });
const codigo = (error) => error?.getResponse?.()?.code;

test('una transferencia y un solo cobro esperándola: se confirma una vez y registra cobro y salida', async () => {
  const ctx = await empresaDePrueba();
  const r = await estadia(ctx, ctx.playaA);
  pagosMp = [];
  const inicio = await iniciar(ctx, ctx.playaA, r.id);
  assert.equal(inicio.estado, 'ESPERANDO');
  assert.equal(inicio.importe, 1000);
  assert.equal(inicio.alias, 'playa.prueba');
  assert.equal((await movimientosDe(r.id)).length, 0, 'esperar no registra nada');

  const t = transferencia(ctx, 1000, { payer: { first_name: 'Ignacio', last_name: 'Gaute' } });
  pagosMp = [t];
  const v = await consultar(ctx, ctx.playaA, inicio.id);
  assert.equal(v.estado, 'CONFIRMADO');
  assert.equal(v.modo, 'AUTOMATICO_COINCIDENCIA_UNICA');
  assert.equal(v.salidaRegistrada, true);
  assert.equal(v.transferencia.operacionId, String(t.id));
  assert.equal(v.transferencia.nombre, 'Ignacio Gaute', 'quién transfirió, para la confirmación en pantalla');

  // Consultar de nuevo (otra pantalla, un reintento) no cobra dos veces.
  await consultar(ctx, ctx.playaA, inicio.id);
  const movs = await movimientosDe(r.id);
  assert.equal(movs.length, 1);
  assert.equal(movs[0].metodo, 'TRANSFER');
  assert.equal(movs[0].monto, 1000);
  assert.match(movs[0].referencia, new RegExp(String(t.id)));
  assert.ok((await repo(Registration).findOneBy({ id: r.id })).departureTime, 'la salida quedó registrada');
  const fila = await repo(Transferencia).findOneBy({ mpUserId: ctx.mpUserId, operacionId: String(t.id) });
  assert.equal(fila.estado, 'USADA');
  assert.equal(fila.cobroId, inicio.id);
  assert.equal(fila.importe, 1000);
});

test('dos transferencias del mismo importe: revisión con las dos, el operador asigna una y la otra nunca se asocia sola', async () => {
  const ctx = await empresaDePrueba();
  const r = await estadia(ctx, ctx.playaA);
  const [t1, t2] = [transferencia(ctx, 1000, { payer: { first_name: 'Ana' } }), transferencia(ctx, 1000)];
  pagosMp = [t1, t2];
  const inicio = await iniciar(ctx, ctx.playaA, r.id);
  assert.equal(inicio.estado, 'REVISION');
  assert.equal(inicio.motivoRevision, 'VARIAS_TRANSFERENCIAS');
  assert.deepEqual(inicio.opciones.map((o) => o.operacionId).sort(), [String(t1.id), String(t2.id)].sort());
  assert.equal(inicio.opciones.find((o) => o.operacionId === String(t1.id)).nombre, 'Ana');
  assert.equal((await movimientosDe(r.id)).length, 0, 'con dudas no se registra nada');

  const v = await ctx.en(ctx.playaA, () => alias.asignar(inicio.id, String(t1.id)));
  assert.equal(v.estado, 'CONFIRMADO');
  assert.equal(v.modo, 'MANUAL');
  assert.equal((await repo(Transferencia).findOneBy({ mpUserId: ctx.mpUserId, operacionId: String(t2.id) })).estado, 'REVISION');

  // Un cobro nuevo del mismo importe: la que quedó en revisión no se le asocia sola.
  const r2 = await estadia(ctx, ctx.playaA);
  const segundo = await iniciar(ctx, ctx.playaA, r2.id);
  assert.equal(segundo.estado, 'REVISION');
  assert.deepEqual(segundo.opciones.map((o) => o.operacionId), [String(t2.id)]);
  assert.equal((await movimientosDe(r2.id)).length, 0);
});

test('una transferencia y dos autos del mismo importe en distintas playas: revisión, y si dos cajas la asignan a la vez solo una puede', async () => {
  const ctx = await empresaDePrueba();
  const rA = await estadia(ctx, ctx.playaA);
  const rB = await estadia(ctx, ctx.playaB);
  pagosMp = [];
  const iA = await iniciar(ctx, ctx.playaA, rA.id);
  const iB = await iniciar(ctx, ctx.playaB, rB.id);
  const t = transferencia(ctx, 1000);
  pagosMp = [t];
  const vA = await consultar(ctx, ctx.playaA, iA.id);
  const vB = await consultar(ctx, ctx.playaB, iB.id);
  assert.equal(vA.estado, 'REVISION');
  assert.equal(vA.motivoRevision, 'VARIOS_COBROS');
  assert.equal(vB.estado, 'REVISION');
  assert.deepEqual(vB.opciones.map((o) => o.operacionId), [String(t.id)]);

  const resultados = await Promise.allSettled([
    ctx.en(ctx.playaA, () => alias.asignar(iA.id, String(t.id))),
    ctx.en(ctx.playaB, () => alias.asignar(iB.id, String(t.id))),
  ]);
  const ok = resultados.filter((x) => x.status === 'fulfilled');
  const rechazados = resultados.filter((x) => x.status === 'rejected');
  assert.equal(ok.length, 1, 'una sola caja la usa');
  assert.equal(rechazados.length, 1);
  assert.equal(codigo(rechazados[0].reason), 'TRANSFERENCIA_USADA');
  const movs = [...(await movimientosDe(rA.id)), ...(await movimientosDe(rB.id))];
  assert.equal(movs.length, 1, 'un solo cobro con esa transferencia');

  // La que quedó esperando ya no la ve entre sus opciones, aunque recargue.
  const perdio = ok[0].value.id === iA.id ? { playa: ctx.playaB, id: iB.id } : { playa: ctx.playaA, id: iA.id };
  const despues = await consultar(ctx, perdio.playa, perdio.id);
  assert.equal(despues.estado, 'REVISION');
  assert.deepEqual(despues.opciones, []);
});

test('tarjetas, suscripciones, egresos y pagos generados por el sistema del mismo importe quedan afuera', async () => {
  const ctx = await empresaDePrueba();
  const r = await estadia(ctx, ctx.playaA);
  pagosMp = [
    transferencia(ctx, 1000, { operation_type: 'regular_payment', payment_type_id: 'credit_card', point_of_interaction: { type: 'CHECKOUT' } }),
    transferencia(ctx, 1000, { operation_type: 'recurring_payment', payment_type_id: 'credit_card', point_of_interaction: { type: 'SUBSCRIPTIONS' } }),
    transferencia(ctx, 1000, { collector_id: 1 }),
    transferencia(ctx, 1000, { external_reference: 'cobro-qr' }),
    transferencia(ctx, 1000, { status: 'pending' }),
  ];
  const v = await iniciar(ctx, ctx.playaA, r.id);
  assert.equal(v.estado, 'ESPERANDO');
  assert.equal(await repo(Transferencia).countBy({ mpUserId: ctx.mpUserId }), 0, 'no se guarda nada de eso');
});

test('si MercadoPago falla, el cobro sigue esperando y se informa el error (nunca «no pagó»)', async () => {
  const ctx = await empresaDePrueba();
  const r = await estadia(ctx, ctx.playaA);
  mpFalla = true;
  try {
    const v = await iniciar(ctx, ctx.playaA, r.id);
    assert.equal(v.estado, 'ESPERANDO');
    assert.equal(v.consulta.ok, false);
    assert.match(v.consulta.error, /No se pudo consultar MercadoPago/);
  } finally {
    mpFalla = false;
  }
  pagosMp = [transferencia(ctx, 1000)];
  const intento = await repo(Intento).findOneBy({ registrationId: r.id });
  assert.equal((await consultar(ctx, ctx.playaA, intento.id)).estado, 'CONFIRMADO', 'al volver MercadoPago se confirma');
});

test('cancelado y pago tardío: no registra esa salida, y el cobro siguiente del mismo importe va a revisión', async () => {
  const ctx = await empresaDePrueba();
  const r1 = await estadia(ctx, ctx.playaA);
  pagosMp = [];
  const i1 = await iniciar(ctx, ctx.playaA, r1.id);
  assert.equal((await ctx.en(ctx.playaA, () => alias.cancelar(i1.id))).estado, 'CANCELADO');
  // La plata llega después de cancelar.
  pagosMp = [transferencia(ctx, 1000)];
  const r2 = await estadia(ctx, ctx.playaA);
  const i2 = await iniciar(ctx, ctx.playaA, r2.id);
  assert.equal(i2.estado, 'REVISION', 'puede ser el pago tardío del cancelado');
  assert.equal(i2.motivoRevision, 'VARIOS_COBROS');
  assert.equal((await movimientosDe(r1.id)).length, 0);
  assert.equal((await movimientosDe(r2.id)).length, 0);
  assert.equal((await ctx.en(ctx.playaA, () => alias.consultar(i1.id))).estado, 'CANCELADO', 'el cancelado no se reabre');
});

// Cerrar la pantalla con la X (soloSiEspera): antes de soltarlo mira una última vez.
const soltar = (ctx, playa, id) => { olvidarLecturas(); return ctx.en(playa, () => alias.cancelar(id, true)); };

test('cerrar con la X: si sigue esperando se cancela; si la plata entró entre consultas se cobra; en revisión queda abierto', async () => {
  const ctx = await empresaDePrueba();
  pagosMp = [];
  const r1 = await estadia(ctx, ctx.playaA);
  const i1 = await iniciar(ctx, ctx.playaA, r1.id);
  assert.equal((await soltar(ctx, ctx.playaA, i1.id)).estado, 'CANCELADO');
  assert.equal((await ctx.en(ctx.playaA, () => alias.deEstadia(r1.id))).estado, 'CANCELADO', 'al volver a abrir el auto no se retoma');

  // La transferencia entró después de la última consulta de la pantalla: se cobra, no se pierde.
  const r2 = await estadia(ctx, ctx.playaA, 90);
  pagosMp = [];
  const i2 = await iniciar(ctx, ctx.playaA, r2.id);
  pagosMp = [transferencia(ctx, i2.importe)];
  const v2 = await soltar(ctx, ctx.playaA, i2.id);
  assert.equal(v2.estado, 'CONFIRMADO');
  assert.equal(v2.salidaRegistrada, true);
  assert.equal((await movimientosDe(r2.id)).length, 1);

  // En revisión ya entró plata que puede ser de este cliente: no se cancela sola.
  const r3 = await estadia(ctx, ctx.playaA, 150);
  pagosMp = [];
  const i3 = await iniciar(ctx, ctx.playaA, r3.id);
  pagosMp = [transferencia(ctx, i3.importe), transferencia(ctx, i3.importe)];
  assert.equal((await soltar(ctx, ctx.playaA, i3.id)).estado, 'REVISION');
  assert.equal((await ctx.en(ctx.playaA, () => alias.deEstadia(r3.id))).estado, 'REVISION', 'se retoma al volver');
  assert.equal((await movimientosDe(r3.id)).length, 0);
  // «Cancelar y cobrar de otra forma» sí la cancela.
  assert.equal((await ctx.en(ctx.playaA, () => alias.cancelar(i3.id))).estado, 'CANCELADO');
  pagosMp = [];
});

test('pagada por otro medio mientras esperaba: no genera otro cobro ni otra salida', async () => {
  const ctx = await empresaDePrueba();
  const r = await estadia(ctx, ctx.playaA);
  pagosMp = [];
  const i = await iniciar(ctx, ctx.playaA, r.id);
  await ctx.en(ctx.playaA, async () => {
    const s = await tickets.getCloseSummary(r.id);
    await tickets.closeRegistrationByPlate(r.id, { closeType: 'PAYMENT', metodo: 'CASH', expectedPrice: s.previewBracket.price, expectedCollected: s.totalCollectedSoFar }, ctx.operador.id);
  });
  pagosMp = [transferencia(ctx, 1000)];
  const v = await consultar(ctx, ctx.playaA, i.id);
  assert.equal(v.estado, 'PAGADO_OTRO_MEDIO');
  const movs = await movimientosDe(r.id);
  assert.equal(movs.length, 1);
  assert.equal(movs[0].metodo, 'CASH');
});

// 04/12/2026: un cobro de $ 7.000 abierto a las 13:37, abandonado (el auto se cobró de otra forma
// y nadie volvió a abrirlo), mandaba a revisión todos los $ 7.000 que siguieron y escondía las
// transferencias hechas antes de abrir el cobro: el operador veía «Buscando» y el cliente esperaba.
for (const estadoAbandonado of ['ESPERANDO', 'REVISION']) {
  test(`un cobro abandonado en ${estadoAbandonado} no bloquea los siguientes del mismo importe ni alarga la búsqueda`, async () => {
    const ctx = await empresaDePrueba();
    const r1 = await estadia(ctx, ctx.playaA);
    pagosMp = [];
    const i1 = await iniciar(ctx, ctx.playaA, r1.id);
    await ctx.en(ctx.playaA, async () => {
      const s = await tickets.getCloseSummary(r1.id);
      await tickets.closeRegistrationByPlate(r1.id, { closeType: 'PAYMENT', metodo: 'CASH', expectedPrice: s.previewBracket.price, expectedCollected: s.totalCollectedSoFar }, ctx.operador.id);
    });
    const hace = (min) => new Date(Date.now() - min * 60_000);
    await repo(Intento).update(i1.id, { estado: estadoAbandonado, createdAt: hace(180), buscarDesde: hace(185), venceEl: hace(165) });

    // Transfirió con el cobro ya abierto: se confirma sola (antes: revisión por «varios cobros»).
    const r2 = await estadia(ctx, ctx.playaA);
    const t2 = transferencia(ctx, 1000);
    pagosMp = [t2];
    const i2 = await iniciar(ctx, ctx.playaA, r2.id);
    assert.equal(i2.estado, 'CONFIRMADO');
    assert.ok(ultimaBusquedaDesde > hace(40), 'no se lee desde que se abrió el abandonado');

    // Transfirió antes de que abrieran el cobro: se ofrece para elegir (antes: nunca aparecía).
    const r3 = await estadia(ctx, ctx.playaA);
    const t3 = transferencia(ctx, 1000, { date_created: hace(10).toISOString() });
    pagosMp = [t2, t3];
    const i3 = await iniciar(ctx, ctx.playaA, r3.id);
    assert.equal(i3.estado, 'ESPERANDO');
    assert.deepEqual(i3.anteriores.map((o) => o.operacionId), [String(t3.id)]);

    // Si alguien vuelve a abrir el abandonado, se cierra a la hora en que vencía su espera.
    const v1 = await consultar(ctx, ctx.playaA, i1.id);
    assert.equal(v1.estado, 'PAGADO_OTRO_MEDIO');
    assert.ok((await repo(Intento).findOneBy({ id: i1.id })).cerradoEl <= hace(164));
  });
}

test('pago híbrido: efectivo primero y el resto al alias; al acreditarse registra la salida', async () => {
  const ctx = await empresaDePrueba();
  const r = await estadia(ctx, ctx.playaA);
  pagosMp = [];
  const parcial = (dto) => ctx.en(ctx.playaA, () => tickets.cobrarParteEnEfectivo(r.id, { expectedPrice: 1000, expectedCollected: 0, ...dto }, ctx.operador.id));
  await assert.rejects(parcial({ importe: 1000 }), /menor que lo que falta/);
  await assert.rejects(parcial({ importe: 400, expectedCollected: 100 }), e => codigo(e) === 'TICKET_PRICE_CHANGED');
  const resumen = await parcial({ importe: 400 });
  assert.equal(resumen.saldoACobrar, 600);
  assert.equal(resumen.totalCollectedSoFar, 400);
  assert.equal((await repo(Registration).findOneBy({ id: r.id })).departureTime, null, 'el efectivo solo no registra la salida');
  const inicio = await iniciar(ctx, ctx.playaA, r.id);
  assert.equal(inicio.importe, 600, 'el alias pide el resto');
  // Con el alias esperando no se cobra otra parte en efectivo.
  await assert.rejects(ctx.en(ctx.playaA, () => tickets.cobrarParteEnEfectivo(r.id, { importe: 100, expectedPrice: 1000, expectedCollected: 400 }, ctx.operador.id)), /esperando/);
  pagosMp = [transferencia(ctx, 600)];
  const v = await consultar(ctx, ctx.playaA, inicio.id);
  assert.equal(v.estado, 'CONFIRMADO');
  assert.equal(v.salidaRegistrada, true);
  const movs = (await movimientosDe(r.id)).map(m => [m.metodo, m.monto]).sort();
  assert.deepEqual(movs, [['CASH', 400], ['TRANSFER', 600]]);
});

test('si la transferencia llega después de pasar de escalón, se cobra lo pedido y la salida queda a la hora del pedido', async () => {
  const ctx = await empresaDePrueba();
  const r = await estadia(ctx, ctx.playaA, 30);
  pagosMp = [];
  const i = await iniciar(ctx, ctx.playaA, r.id);
  assert.equal(i.importe, 1000);
  // Pasó una hora entre el pedido y la acreditación: ahora la estadía ya cuesta 2000.
  const pedido = dayjs().subtract(60, 'minute');
  await repo(Intento).update(i.id, { createdAt: pedido.toDate() });
  await envejecer(r, 90);
  pagosMp = [transferencia(ctx, 1000)];
  const v = await consultar(ctx, ctx.playaA, i.id);
  assert.equal(v.estado, 'CONFIRMADO');
  assert.equal(v.salidaRegistrada, true);
  const cerrada = await repo(Registration).findOneBy({ id: r.id });
  assert.equal(Number(cerrada.price), 1000);
  assert.equal(cerrada.departureTime.slice(0, 5), pedido.tz('America/Argentina/Buenos_Aires').format('HH:mm'));
  const movs = await movimientosDe(r.id);
  assert.deepEqual(movs.map((m) => [m.tipo, m.monto]), [['ANTICIPO', 1000]], 'no agrega otro cobro ni deja saldo');
});

test('tarifa anterior: si pagó tarde, el resumen ofrece el escalón anterior y el descuento exacto', async () => {
  const ctx = await empresaDePrueba();
  const primera = await estadia(ctx, ctx.playaA, 30);
  assert.equal((await ctx.en(ctx.playaA, () => tickets.getCloseSummary(primera.id))).tarifaAnterior, null, 'en el primer escalón no hay anterior');
  const r = await estadia(ctx, ctx.playaA, 90);
  const s = await ctx.en(ctx.playaA, () => tickets.getCloseSummary(r.id));
  assert.equal(s.previewBracket.price, 2000);
  assert.deepEqual({ precio: s.tarifaAnterior.precio, descuento: s.tarifaAnterior.descuento }, { precio: 1000, descuento: 1000 });
  assert.ok(s.tarifaAnterior.hastaMinutos <= 65 && s.tarifaAnterior.hastaMinutos >= 60, 'hasta el final del escalón con la tolerancia');
  await ctx.en(ctx.playaA, () => tickets.discountRegistration(r.id, { monto: s.tarifaAnterior.descuento, motivo: 'Tarifa anterior: demoró en pagar', expectedPrice: 2000, expectedCollected: 0 }, ctx.operador.id));
  const despues = await ctx.en(ctx.playaA, () => tickets.getCloseSummary(r.id));
  assert.equal(despues.saldoACobrar, 1000);
});

test('anticipo por alias al entrar: queda pagado con su duración y la estadía sigue adentro', async () => {
  const ctx = await empresaDePrueba();
  const r = await estadia(ctx, ctx.playaA, 5);
  pagosMp = [];
  olvidarLecturas();
  const i = await ctx.en(ctx.playaA, () => alias.iniciar(r.id, 'HORA', { anticipoMinutos: 120, anticipoEtiqueta: '2 horas' }));
  assert.equal(i.importe, 2000, 'el importe lo calcula el servidor para la duración elegida');
  assert.deepEqual(i.anticipo, { minutos: 120, etiqueta: '2 horas' });
  // Con el anticipo esperando, el cobro de la salida no reutiliza ese intento.
  olvidarLecturas();
  await assert.rejects(ctx.en(ctx.playaA, () => alias.iniciar(r.id)), /anticipo por alias esperando/);
  pagosMp = [transferencia(ctx, 2000)];
  const v = await consultar(ctx, ctx.playaA, i.id);
  assert.equal(v.estado, 'CONFIRMADO');
  assert.equal(v.salidaRegistrada, false);
  const guardada = await repo(Registration).findOneBy({ id: r.id });
  assert.equal(guardada.departureTime, null, 'un anticipo nunca registra la salida');
  assert.equal(guardada.expectedUptoMinutes, 120);
  assert.equal(Number(guardada.advancePaidAmount), 2000);
  assert.deepEqual((await movimientosDe(r.id)).map((m) => [m.tipo, m.metodo, m.monto]), [['ANTICIPO', 'TRANSFER', 2000]]);
});

test('abono por alias: cobrado al registrarlo queda pagado en la playa; cobrado al salir, además se retira', async () => {
  const ctx = await empresaDePrueba();
  const abono = (patente) => ctx.en(ctx.playaA, () => repo(RegistrationDay).save({ description: 'Semana', price: 18000, weeks: 1, ticketTimeType: 'SEMANA', vehiclePlateCustomer: patente, vehicleType: 'AUTO', paid: false, retired: false }));
  const alIngresar = await abono('AB' + n + 'ING');
  const alSalir = await abono('AB' + n + 'SAL');

  pagosMp = [];
  olvidarLecturas();
  const i = await ctx.en(ctx.playaA, () => alias.iniciar(alIngresar.id, 'ABONO', { alIngresar: true }));
  assert.equal(i.importe, 18000);
  pagosMp = [transferencia(ctx, 18000)];
  const v = await consultar(ctx, ctx.playaA, i.id);
  assert.equal(v.estado, 'CONFIRMADO');
  assert.equal(v.salidaRegistrada, false, 'al registrarlo no hay salida');
  const pagado = await repo(RegistrationDay).findOneBy({ id: alIngresar.id });
  assert.equal(pagado.paid, true);
  assert.equal(pagado.paymentMetodo, 'TRANSFER');
  assert.equal(pagado.retired, false, 'sigue en la playa');

  olvidarLecturas();
  const s = await ctx.en(ctx.playaA, () => alias.iniciar(alSalir.id, 'ABONO'));
  pagosMp = [transferencia(ctx, 18000)];
  assert.equal((await consultar(ctx, ctx.playaA, s.id)).salidaRegistrada, true);
  assert.equal((await repo(RegistrationDay).findOneBy({ id: alSalir.id })).retired, true);
});

const haceMinutos = (m) => new Date(Date.now() - m * 60_000).toISOString();

test('pagó antes de abrir la espera: hasta 5 minutos se asocia sola; de antes se ofrece para elegir y no se usa dos veces', async () => {
  const ctx = await empresaDePrueba();
  // 3 minutos antes: entra en la búsqueda y es única, se asocia sola.
  const r1 = await estadia(ctx, ctx.playaA);
  pagosMp = [transferencia(ctx, 1000, { date_created: haceMinutos(3) })];
  const i1 = await iniciar(ctx, ctx.playaA, r1.id);
  assert.equal(i1.estado, 'CONFIRMADO');
  assert.equal(i1.modo, 'AUTOMATICO_COINCIDENCIA_UNICA');

  // 12 minutos antes: no se asocia sola, se ofrece con el nombre para que el cajero pregunte.
  const r2 = await estadia(ctx, ctx.playaA);
  const vieja = transferencia(ctx, 1000, { date_created: haceMinutos(12), payer: { first_name: 'María', last_name: 'Gómez' } });
  pagosMp = [...pagosMp, vieja];
  const i2 = await iniciar(ctx, ctx.playaA, r2.id);
  assert.equal(i2.estado, 'ESPERANDO');
  assert.deepEqual(i2.anteriores.map((o) => o.operacionId), [String(vieja.id)], 'la ya usada no se ofrece');
  assert.equal(i2.anteriores[0].nombre, 'María Gómez');
  assert.equal((await movimientosDe(r2.id)).length, 0, 'ofrecerla no registra nada');
  assert.equal((await repo(Transferencia).findOneBy({ mpUserId: ctx.mpUserId, operacionId: String(vieja.id) })).estado, 'DISPONIBLE');

  // El cajero la elige: cobro y salida, una sola vez.
  const elegida = await ctx.en(ctx.playaA, () => alias.asignar(i2.id, String(vieja.id)));
  assert.equal(elegida.estado, 'CONFIRMADO');
  assert.equal(elegida.modo, 'MANUAL');
  assert.equal(elegida.salidaRegistrada, true);
  assert.equal((await movimientosDe(r2.id)).length, 1);

  // Ya usada: no se le ofrece a otro auto ni se puede asignar a mano.
  const r3 = await estadia(ctx, ctx.playaA);
  const i3 = await iniciar(ctx, ctx.playaA, r3.id);
  assert.equal(i3.anteriores.length, 0);
  await assert.rejects(ctx.en(ctx.playaA, () => alias.asignar(i3.id, String(vieja.id))), (e) => codigo(e) === 'TRANSFERENCIA_USADA');
  assert.equal((await movimientosDe(r3.id)).length, 0);
  // Una de hace más de 30 minutos ni se ofrece.
  pagosMp = [transferencia(ctx, 1000, { date_created: haceMinutos(31) })];
  assert.equal((await consultar(ctx, ctx.playaA, i3.id)).anteriores.length, 0);
});

test('una anterior con dos autos del mismo importe esperando: no se le ofrece a ninguno ni se puede asignar', async () => {
  const ctx = await empresaDePrueba();
  const ra = await estadia(ctx, ctx.playaA);
  const rb = await estadia(ctx, ctx.playaB);
  const vieja = transferencia(ctx, 1000, { date_created: haceMinutos(12) });
  pagosMp = [vieja];
  const ia = await iniciar(ctx, ctx.playaA, ra.id);
  assert.equal(ia.anteriores.length, 1, 'mientras hay un solo auto se ofrece');
  const ib = await iniciar(ctx, ctx.playaB, rb.id);
  assert.equal(ib.anteriores.length, 0);
  assert.equal((await consultar(ctx, ctx.playaA, ia.id)).anteriores.length, 0, 'con el segundo auto deja de ofrecerse');
  await assert.rejects(ctx.en(ctx.playaA, () => alias.asignar(ia.id, String(vieja.id))), /reclamar otro cobro/);
  await assert.rejects(ctx.en(ctx.playaB, () => alias.asignar(ib.id, String(vieja.id))), /reclamar otro cobro/);
  assert.equal((await movimientosDe(ra.id)).length + (await movimientosDe(rb.id)).length, 0);
});

test('eliminar una estadía cargada por error: sin cobros se borra; con anticipo, con un cobro esperando o cerrada con cobro, no', async () => {
  const ctx = await empresaDePrueba();
  const eliminar = (id) => ctx.en(ctx.playaA, () => tickets.eliminarEstadiaPorError(id));

  const porError = await estadia(ctx, ctx.playaA);
  const r = await eliminar(porError.id);
  assert.equal(r.patente, porError.licensePlateOriginal);
  assert.ok(r.entrada, 'para la Actividad: cuándo había entrado');
  assert.equal(await repo(Registration).findOneBy({ id: porError.id }), null);
  await assert.rejects(eliminar(porError.id), /no encontrado/);

  const conAnticipo = await estadia(ctx, ctx.playaA);
  await ctx.en(ctx.playaA, () => tickets.addAdvancePayment(conAnticipo.id, { advancePaidAmount: 500, metodo: 'CASH' }, ctx.operador.id));
  await assert.rejects(eliminar(conAnticipo.id), /cobros o anticipos/);
  assert.ok(await repo(Registration).findOneBy({ id: conAnticipo.id }));

  // Con una transferencia al alias esperando no: la plata podría llegar. Cancelada, sí.
  const esperando = await estadia(ctx, ctx.playaA);
  pagosMp = [];
  const i = await iniciar(ctx, ctx.playaA, esperando.id);
  await assert.rejects(eliminar(esperando.id), /esperando el pago/);
  await ctx.en(ctx.playaA, () => alias.cancelar(i.id));
  await eliminar(esperando.id);
  assert.equal(await repo(Registration).findOneBy({ id: esperando.id }), null);

  const cerrada = await estadia(ctx, ctx.playaA);
  const s = await ctx.en(ctx.playaA, () => tickets.getCloseSummary(cerrada.id));
  await ctx.en(ctx.playaA, () => tickets.closeRegistrationByPlate(cerrada.id, { closeType: 'PAYMENT', metodo: 'CASH', expectedPrice: s.previewBracket.price, expectedCollected: s.totalCollectedSoFar }, ctx.operador.id));
  // Salida con cobro: no se borra, se elimina con una corrección que descuenta la plata.
  await assert.rejects(eliminar(cerrada.id), /tuvo cobros: se elimina desde «Corregir registro/);
  assert.ok(await repo(Registration).findOneBy({ id: cerrada.id }));
});

test('reabrir la pantalla recupera el mismo intento y no duplica', async () => {
  const ctx = await empresaDePrueba();
  const r = await estadia(ctx, ctx.playaA);
  pagosMp = [];
  const a = await iniciar(ctx, ctx.playaA, r.id);
  const b = await iniciar(ctx, ctx.playaA, r.id);
  assert.equal(a.id, b.id);
  assert.equal((await ctx.en(ctx.playaA, () => alias.deEstadia(r.id))).id, a.id);
  assert.equal(await repo(Intento).countBy({ registrationId: r.id }), 1);
  // Ampliar la búsqueda corre el inicio cinco minutos para atrás, una sola vez.
  const ampliado = await ctx.en(ctx.playaA, () => alias.ampliar(a.id));
  assert.equal(ampliado.ventanaMinutos, 5);
  assert.equal(ampliado.puedeAmpliar, false);
});

test('sin el adicional habilitado no se ofrece, no se inicia y un intento abierto no confirma', async () => {
  const ctx = await empresaDePrueba();
  const r = await estadia(ctx, ctx.playaA);
  pagosMp = [];
  const i = await iniciar(ctx, ctx.playaA, r.id);
  await repo(Adicional).update({ empresaId: ctx.empresa.id }, { habilitado: false });
  assert.equal((await ctx.en(ctx.playaA, () => alias.disponibilidad())).disponible, false);
  const r2 = await estadia(ctx, ctx.playaA);
  await assert.rejects(iniciar(ctx, ctx.playaA, r2.id), (e) => codigo(e) === 'ADICIONAL_NO_HABILITADO');
  pagosMp = [transferencia(ctx, 1000)];
  const v = await consultar(ctx, ctx.playaA, i.id);
  assert.equal(v.estado, 'ESPERANDO');
  assert.equal(v.consulta.code, 'ADICIONAL_NO_HABILITADO');
  assert.equal((await movimientosDe(r.id)).length, 0);
});

test('otra playa de la empresa no puede consultar, asignar ni cancelar un intento ajeno', async () => {
  const ctx = await empresaDePrueba();
  const r = await estadia(ctx, ctx.playaA);
  pagosMp = [];
  const i = await iniciar(ctx, ctx.playaA, r.id);
  await assert.rejects(ctx.en(ctx.playaB, () => alias.consultar(i.id)), /no encontrado/i);
  await assert.rejects(ctx.en(ctx.playaB, () => alias.cancelar(i.id)), /no encontrado/i);
  await assert.rejects(ctx.en(ctx.playaB, () => alias.asignar(i.id, '1')), /no encontrado/i);
});

test('con el alias activo el operador no carga «Transferencia» a mano; la administración sí, y el cierre lista lo sin verificar', async () => {
  const ctx = await empresaDePrueba();
  const { conciliacionCaja } = require('../dist/turnos/conciliacion-caja');
  const turno = await repo(Turno).save({ playaId: ctx.playaA.id, usuarioApertura: { id: ctx.operador.id }, cashVersion: 2, fondoInicial: 0, estado: 'ABIERTO' });
  await repo(Turno).update(turno.id, { fechaApertura: new Date(Date.now() - 3600e3) });
  const comoAdmin = (fn) => tenantContext.run({ empresaId: ctx.empresa.id, playaId: ctx.playaA.id, userId: ctx.operador.id, role: 'ADMIN' }, fn);
  assert.equal((await ctx.en(ctx.playaA, () => alias.disponibilidad())).transferenciaManual, false);
  assert.equal((await comoAdmin(() => alias.disponibilidad())).transferenciaManual, true);
  const cerrar = async (r, metodo) => {
    const s = await tickets.getCloseSummary(r.id);
    return tickets.closeRegistrationByPlate(r.id, { closeType: 'PAYMENT', metodo, expectedPrice: s.previewBracket.price, expectedCollected: s.totalCollectedSoFar }, ctx.operador.id);
  };
  try {
    const r1 = await estadia(ctx, ctx.playaA);
    await assert.rejects(ctx.en(ctx.playaA, () => cerrar(r1, 'TRANSFER')), (e) => codigo(e) === 'TRANSFERENCIA_CON_ALIAS');
    assert.equal((await movimientosDe(r1.id)).length, 0, 'no queda nada a medias');
    assert.equal((await repo(Registration).findOneBy({ id: r1.id })).departureTime, null);
    // Un anticipo tampoco.
    await assert.rejects(ctx.en(ctx.playaA, () => tickets.addAdvancePayment(r1.id, { advancePaidAmount: 500, metodo: 'TRANSFER' }, ctx.operador.id)),
      (e) => codigo(e) === 'TRANSFERENCIA_CON_ALIAS');
    assert.equal((await movimientosDe(r1.id)).length, 0);
    // La administración sí (un cliente que transfirió a otra cuenta), y el efectivo sigue igual.
    await comoAdmin(() => cerrar(r1, 'TRANSFER'));
    const r2 = await estadia(ctx, ctx.playaA);
    await ctx.en(ctx.playaA, () => cerrar(r2, 'CASH'));

    // Una transferencia al alias detectada sola: no hace falta revisarla.
    const r4 = await estadia(ctx, ctx.playaA);
    pagosMp = [transferencia(ctx, 1000)];
    assert.equal((await iniciar(ctx, ctx.playaA, r4.id)).estado, 'CONFIRMADO');
    // Y una que el operador eligió entre dos posibles.
    const r3 = await estadia(ctx, ctx.playaA);
    const [t1, t2] = [transferencia(ctx, 1000), transferencia(ctx, 1000)];
    pagosMp = [t1, t2];
    const i = await iniciar(ctx, ctx.playaA, r3.id);
    assert.equal(i.estado, 'REVISION');
    await ctx.en(ctx.playaA, () => alias.asignar(i.id, String(t1.id)));

    const detalle = await ctx.en(ctx.playaA, () => conciliacionCaja(ds.manager, turno));
    assert.deepEqual(detalle.sinVerificar.map((c) => [c.tipo, c.importe, c.concepto, c.operador]), [
      ['TRANSFERENCIA', 1000, r1.licensePlateOriginal, 'Op ' + n],
      ['ALIAS_ELEGIDA', 1000, r3.licensePlateOriginal, 'Op ' + n],
    ]);
    assert.match(detalle.sinVerificar[0].hora, /^\d\d:\d\d$/);

    // Con la verificación pausada, el operador vuelve a tener «Transferencia».
    await repo(Cuenta).update({ empresaId: ctx.empresa.id }, { verificacionAlias: false });
    assert.equal((await ctx.en(ctx.playaA, () => alias.disponibilidad())).transferenciaManual, true);
    const r5 = await estadia(ctx, ctx.playaA);
    await ctx.en(ctx.playaA, () => cerrar(r5, 'TRANSFER'));
    assert.equal((await movimientosDe(r5.id))[0].metodo, 'TRANSFER');
  } finally {
    await repo(Turno).update(turno.id, { estado: 'CERRADO', fechaCierre: new Date() });
  }
});
