// Notificaciones: avisos de inquilinos, avisos de la plataforma y dispositivos. Ejecutar después de
// pnpm build. PostgreSQL efímero: nunca lee .env ni usa la base del proyecto. Nada sale a la red.
const { test, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: path.resolve('dist'), paths: { 'src/*': ['*'] } });
const { DataSource } = require('typeorm');
const request = require('supertest');
const webpush = require('web-push');
const { JwtService } = require('@nestjs/jwt');
const load = (p, name) => require('../dist/' + p)[name];
const { tenantContext, installTenantConnections } = require('../dist/tenancy/tenant-context');
const Empresa = load('tenancy/entities/empresa.entity', 'Empresa');
const Playa = load('tenancy/entities/playa.entity', 'Playa');
const User = load('users/entities/user.entity', 'User');
const Customer = load('customers/entities/customer.entity', 'Customer');
const Receipt = load('receipts/entities/receipt.entity', 'Receipt');
const NotificacionesService = load('notificaciones/notificaciones.service', 'NotificacionesService');
const AvisosInquilinosService = load('notificaciones/avisos-inquilinos.service', 'AvisosInquilinosService');
const { avisarPlataforma } = require('../dist/notificaciones/avisar-plataforma');

let ds, app, root, pgStarted = false, inquilinos, enviadas = [], falla = null;
let raiz, a, b;
const jwt = new JwtService({ secret: 'secreto-de-prueba' });
const token = (u) => jwt.sign({ id: u.id, role: u.role, authVersion: u.authVersion ?? 0 }, { expiresIn: '10m' });
const pedir = (metodo, ruta, quien, playaId) => {
  const r = request(app.getHttpServer())[metodo](ruta).set('Authorization', 'Bearer ' + token(quien));
  return playaId ? r.set('X-Playa-Id', playaId) : r;
};
const bin = process.env.PG_TEST_BIN || 'C:/Program Files/PostgreSQL/18/bin';
const pg = (name, args) => {
  const output = fs.openSync(path.join(root, 'commands.log'), 'a');
  try { return execFileSync(path.join(bin, name + (process.platform === 'win32' ? '.exe' : '')), args, { windowsHide: true, stdio: ['ignore', output, output], timeout: 30000 }); }
  finally { fs.closeSync(output); }
};
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
// Las tareas miran el día en Buenos Aires: se fija para no depender de cuándo corre la prueba.
const enFecha = async (dia, fn) => {
  mock.timers.enable({ apis: ['Date'], now: new Date(dia + 'T15:00:00Z') });
  try { return await fn(); } finally { mock.timers.reset(); }
};
const dispositivo = (n) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/${n}`, keys: { p256dh: 'B' + 'a'.repeat(86), auth: 'c'.repeat(22) } });

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'notificaciones-pg-test-'));
  pg('initdb', ['-D', path.join(root, 'data'), '-U', 'postgres', '-A', 'trust', '--encoding=UTF8', '--locale=C']);
  const port = await freePort();
  pgStarted = true;
  pg('pg_ctl', ['-D', path.join(root, 'data'), '-l', path.join(root, 'postgres.log'), '-o', '-h 127.0.0.1 -p ' + port + ' -F', '-w', 'start']);
  ds = new DataSource({ type: 'postgres', host: '127.0.0.1', port, username: 'postgres', database: 'postgres', entities: [path.resolve('dist/**/*.entity.js')], synchronize: true });
  await ds.initialize();
  const runner = ds.createQueryRunner();
  try {
    for (const [archivo, clase] of [
      ['1790000001000-tenant-isolation', 'TenantIsolation1790000001000'],
      ['1790000015000-cuenta-corriente-inquilinos', 'CuentaCorrienteInquilinos1790000015000'],
      ['1790000021000-suscripciones', 'Suscripciones1790000021000'],
      ['1790000026000-plate-recognizer-cuentas', 'PlateRecognizerCuentas1790000026000'],
      ['1790000028000-cajas-compartidas', 'CajasCompartidas1790000028000'],
      ['1790000036000-turnos-diarios', 'TurnosDiarios1790000036000'],
      ['1790000043000-superadmin-operativo', 'SuperadminOperativo1790000043000'],
      ['1790000050000-conteos-caja', 'ConteosCaja1790000050000'],
      ['1790000056000-deudas-vistas', 'DeudasVistas1790000056000'],
      ['1790000058000-correcciones', 'Correcciones1790000058000'],
      ['1790000064000-notificaciones', 'Notificaciones1790000064000'],
      ['1790000065000-aperturas-app', 'AperturasApp1790000065000'],
    ]) await new (load('database/migrations/' + archivo, clase))().up(runner);
  } finally { await runner.release(); }
  const { Test } = require('@nestjs/testing');
  const { TypeOrmModule } = require('@nestjs/typeorm');
  const { ConfigModule } = require('@nestjs/config');
  const { ValidationPipe } = require('@nestjs/common');
  const { APP_GUARD, APP_INTERCEPTOR } = require('@nestjs/core');
  const claves = webpush.generateVAPIDKeys();
  const module = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => ({
        NEXTAUTH_SECRET: 'secreto-de-prueba', API_SECRET_TOKEN: 'estatico',
        VAPID_PUBLIC_KEY: claves.publicKey, VAPID_PRIVATE_KEY: claves.privateKey, VAPID_SUBJECT: 'https://ejemplo.test',
      })] }),
      TypeOrmModule.forRootAsync({
        useFactory: () => ({ ...ds.options, synchronize: false }),
        dataSourceFactory: async (o) => { const db = await new DataSource(o).initialize(); installTenantConnections(db); return db; },
      }),
      load('tenancy/tenancy.module', 'TenancyModule'),
      load('notes/notes.module', 'NotesModule'),
      load('notificaciones/notificaciones.module', 'NotificacionesModule'),
    ],
    providers: [
      load('utils/strategies/jwt.strategy', 'JwtStrategy'),
      { provide: APP_GUARD, useClass: load('tenancy/tenant-access', 'TenantGuard') },
      { provide: APP_INTERCEPTOR, useClass: load('tenancy/tenant-access', 'TenantInterceptor') },
    ],
  }).compile();
  app = module.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  await app.listen(0, '127.0.0.1');
  app.get(NotificacionesService).transporte = async (s, cuerpo) => {
    if (falla) throw Object.assign(new Error('rechazada'), { statusCode: falla });
    enviadas.push({ a: s.endpoint.split('/').pop(), ...JSON.parse(cuerpo) });
  };
  inquilinos = app.get(AvisosInquilinosService);
  raiz = await ds.getRepository(User).save({ username: 'raiz', email: 'raiz@example.test', firstName: 'Raíz', lastName: 'Super', role: 'SUPER_ADMIN' });
  const armar = async (n, playas) => {
    const empresa = await ds.getRepository(Empresa).save({ nombre: 'Empresa ' + n });
    const usuario = (rol, extra) => ds.getRepository(User).save({ username: n + rol + extra, email: `${n}${rol}${extra}@example.test`, firstName: n, lastName: rol, role: rol, empresaId: empresa.id });
    const lista = [];
    for (const p of playas) lista.push(await ds.getRepository(Playa).save({ nombre: p, empresaId: empresa.id, modulos: { inquilinos: true } }));
    const op = await usuario('USER', '');
    await ds.query(`INSERT INTO usuario_playas ("usuarioId","playaId","rolPlaya") VALUES ($1,$2,'OPERADOR')`, [op.id, lista[0].id]);
    return { empresa, playas: lista, admin: await usuario('ADMIN', ''), op };
  };
  a = await armar('A', ['A1', 'A2']);
  b = await armar('B', ['B1']);
});

after(async () => {
  mock.timers.reset();
  if (app) await app.close();
  if (ds?.isInitialized) await ds.destroy();
  if (pgStarted && fs.existsSync(path.join(root, 'data', 'postmaster.pid'))) pg('pg_ctl', ['-D', path.join(root, 'data'), '-m', 'immediate', '-w', 'stop']);
  if (root) {
    const resuelto = path.resolve(root);
    assert.equal(path.dirname(resuelto), path.resolve(os.tmpdir()));
    assert.ok(path.basename(resuelto).startsWith('notificaciones-pg-test-'));
    fs.rmSync(resuelto, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

let numero = 0;
const deuda = async (x, playa, nombre, precio, vencimiento) => {
  const repo = (e) => ds.getRepository(e);
  const c = await repo(Customer).save({ firstName: nombre, lastName: 'Prueba', customerType: 'RENTER', numberOfVehicles: 1, playaId: playa.id });
  const r = await repo(Receipt).save({ customer: c, status: 'PENDING', price: precio, startAmount: precio, startDate: vencimiento, dateNow: vencimiento, vencimiento, receiptTypeKey: 'X', receiptNumber: 'N-' + ++numero, playaId: playa.id });
  return { c, r };
};
const revisar = (x, dia, playa = x.playas[0]) => enFecha(dia, () => inquilinos.revisarPlaya({ id: playa.id, nombre: playa.nombre, empresaId: x.empresa.id }));
const cartelera = async (quien, playa, extra = '') => (await pedir('get', '/notes?limit=50' + extra, quien, playa.id).expect(200)).body;

test('solo administradores y super admins activan las notificaciones, y solo con un servicio de navegador', async () => {
  assert.ok((await pedir('get', '/notificaciones/estado', a.admin).expect(200)).body.clavePublica);
  await pedir('get', '/notificaciones/estado', a.op).expect(403);
  await pedir('post', '/notificaciones/dispositivos', a.op).send(dispositivo('operador')).expect(403);
  // El servidor le haría un pedido a esa dirección: nunca una interna ni una cualquiera.
  for (const endpoint of ['http://fcm.googleapis.com/x', 'https://localhost/x', 'https://169.254.169.254/x', 'https://fcm.googleapis.com.malo.test/x', 'https://fcm.googleapis.com:8443/x'])
    assert.equal((await pedir('post', '/notificaciones/dispositivos', a.admin).send({ ...dispositivo('x'), endpoint }).expect(400)).body.code, 'DISPOSITIVO_INVALIDO', endpoint);
  await pedir('post', '/notificaciones/dispositivos', a.admin).send(dispositivo('admin-a')).expect(201);
  await pedir('post', '/notificaciones/dispositivos', a.admin).send(dispositivo('admin-a')).expect(201);
  await pedir('post', '/notificaciones/dispositivos', b.admin).send(dispositivo('admin-b')).expect(201);
  // El super admin entra desde la plataforma, sin playa.
  await pedir('post', '/notificaciones/dispositivos', raiz).send(dispositivo('raiz')).expect(201);
  assert.equal((await ds.query('SELECT count(*)::int AS n FROM dispositivos_push'))[0].n, 3);
  await pedir('post', '/notificaciones/prueba', a.admin).expect(201);
  assert.deepEqual(enviadas.map((e) => e.a), ['admin-a']);
  // El rol de una playa no llega a la tabla ni con SQL.
  await assert.rejects(tenantContext.run({ empresaId: a.empresa.id, playaId: a.playas[0].id, userId: a.admin.id }, () => app.get(DataSource).query('SELECT * FROM dispositivos_push')), /permission denied/);
  await assert.rejects(tenantContext.run({ empresaId: a.empresa.id, playaId: a.playas[0].id, userId: a.admin.id }, () => app.get(DataSource).query('SELECT * FROM avisos_plataforma')), /permission denied/);
});

test('el super admin ve quién tiene las notificaciones y quién abre el sistema desde el ícono', async () => {
  const abrir = (quien, sistema, instalada) => pedir('post', '/notificaciones/apertura', quien).send({ sistema, instalada });
  await abrir(a.op, 'android', true).expect(201);
  await abrir(a.op, 'android', true).expect(201);
  await abrir(a.admin, 'ios', false).expect(201);
  await abrir(a.admin, 'ios', true).expect(201);
  await abrir(b.admin, 'computadora', false).expect(201);
  await abrir(a.op, 'heladera', true).expect(400);
  const ruta = '/tenancy/avisos/dispositivos/' + a.empresa.id;
  const { body } = await pedir('get', ruta, raiz).expect(200);
  const de = (u) => body.find((f) => f.usuarioId === u.id);
  assert.equal(body.length, 2, 'solo los usuarios de esa empresa');
  assert.equal(de(a.admin).notificaciones, 1);
  assert.deepEqual(de(a.admin).aperturas.map((x) => [x.sistema, x.instalada]), [['ios', true], ['ios', false]], 'la última primero');
  assert.equal(de(a.op).notificaciones, 0);
  assert.deepEqual(de(a.op).aperturas.map((x) => [x.sistema, x.instalada]), [['android', true]], 'abrirla de nuevo no duplica');
  assert.ok(!JSON.stringify(body).includes('googleapis'), 'la dirección del equipo no sale del servidor');
  await pedir('get', ruta, a.admin, a.playas[0].id).expect(403);
  await pedir('get', ruta, a.op, a.playas[0].id).expect(403);
  await assert.rejects(tenantContext.run({ empresaId: a.empresa.id, playaId: a.playas[0].id, userId: a.admin.id }, () => app.get(DataSource).query('SELECT * FROM aperturas_app')), /permission denied/);
});

test('una deuda nueva se publica y se notifica una vez; vuelve a avisar al cambiar de tramo', async () => {
  enviadas = [];
  const [playa] = a.playas;
  const { c, r } = await deuda(a, playa, 'Ana', 50000, '2026-12-10');
  await deuda(b, b.playas[0], 'Ajena', 99000, '2026-12-10');
  // Miércoles. Dos revisiones a la vez (o dos instancias) publican una.
  const dos = await Promise.all([1, 2].map(() => 0)).then(() => enFecha('2026-12-23', () => Promise.all([1, 2].map(() => inquilinos.revisarPlaya({ id: playa.id, nombre: playa.nombre, empresaId: a.empresa.id })))));
  assert.equal(dos.flat().length, 1);
  assert.equal(enviadas.length, 1);
  assert.equal(enviadas[0].a, 'admin-a');
  assert.equal(enviadas[0].titulo, '1 inquilino con deuda vencida');
  assert.equal(enviadas[0].playaId, playa.id);
  assert.ok(!JSON.stringify(enviadas[0]).includes('Ana') && !JSON.stringify(enviadas[0]).includes('50.000'), 'sin nombres ni importes: se ve con el celular bloqueado');

  const vista = await cartelera(a.admin, playa);
  assert.equal(vista.data.length, 1);
  assert.equal(vista.data[0].origin, 'Deuda vencida de inquilinos');
  assert.match(vista.data[0].description, /Ana Prueba: \$ 50\.000, venció el 10\/12\/2026/);
  assert.equal(vista.data[0].user, null);
  assert.deepEqual(vista.pendientes, [vista.data[0].id]);
  assert.equal((await cartelera(a.admin, playa, '&origen=CLIENTES')).data.length, 1);

  // El operador no la ve de ninguna forma ni le suma al número.
  const id = vista.data[0].id;
  const delOperador = await cartelera(a.op, playa);
  assert.equal(delOperador.data.length, 0);
  assert.deepEqual(delOperador.resumen, { total: 0, sinLeer: 0, hoy: 0 });
  assert.deepEqual(delOperador.conteos, { todos: 0, sinLeer: 0, leidos: 0 });
  assert.deepEqual((await pedir('get', '/notes/unread', a.op, playa.id).expect(200)).body, []);
  await pedir('get', '/notes/' + id, a.op, playa.id).expect(404);
  await pedir('post', `/notes/${id}/read`, a.op, playa.id).expect(404);
  // Otra empresa tampoco.
  await pedir('get', '/notes/' + id, b.admin, b.playas[0].id).expect(404);

  enviadas = [];
  assert.deepEqual(await revisar(a, '2026-12-24'), [], 'al día siguiente la misma deuda no se repite');
  // 32 días de atraso, martes: pasó los 30.
  assert.equal((await revisar(a, '2027-01-12')).length, 1);
  assert.match((await cartelera(a.admin, playa)).data[0].description, /más de 30 días de atraso/);
  assert.equal(enviadas.length, 1);
  // Lo que avisó el sistema no cuenta como visto por la persona.
  assert.equal((await ds.query('SELECT count(*)::int AS n FROM deudas_vistas WHERE "usuarioId" = $1', [a.admin.id]))[0].n, 0);
  // Pagada, no hay más nada que avisar.
  await ds.query('UPDATE receipts SET status = $2, price = 0 WHERE id = $1', [r.id, 'PAID']);
  assert.deepEqual(await revisar(a, '2027-02-16'), []);
  assert.ok(c.id);
});

test('los lunes va el resumen de los que siguen sin pagar, con su último pago', async () => {
  enviadas = [];
  const [playa] = b.playas;
  await revisar(b, '2026-12-23');
  const { c } = await deuda(b, playa, 'Beto', 30000, '2026-12-01');
  for (const [importe, fecha, tipo] of [[80000, '2026-12-01', 'CARGO'], [-50000, '2026-12-15', 'PAGO']])
    await ds.query(`INSERT INTO cuenta_movimientos ("playaId", "customerId", fecha, tipo, importe, concepto) VALUES ($1,$2,$3,$4,$5,'Prueba')`, [playa.id, c.id, fecha, tipo, importe]);
  enviadas = [];
  assert.equal((await revisar(b, '2026-12-28')).length, 1);
  const nota = (await cartelera(b.admin, playa)).data.find((n) => n.origin === 'Resumen de inquilinos');
  assert.match(nota.context, /2 inquilinos con deuda vencida · \$ 129\.000 · 1 sin pagos hace más de 30 días/);
  assert.match(nota.description, /Beto Prueba: \$ 30\.000.*Último pago: 15\/12\/2026/);
  assert.match(nota.description, /Ajena Prueba: \$ 99\.000.*Sin pagos registrados/);
  assert.deepEqual(enviadas.map((e) => [e.a, e.titulo]), [['admin-b', '2 inquilinos siguen con deuda vencida']]);
  assert.deepEqual(await revisar(b, '2026-12-28'), [], 'uno por día');
  assert.deepEqual(await revisar(b, '2026-12-29'), [], 'el martes no se repite lo del lunes');
});

test('abonos del mes sin cargar: desde el día 5 y una vez por semana', async () => {
  const [, playa] = a.playas;
  const c = await ds.getRepository(Customer).save({ firstName: 'Caro', lastName: 'Prueba', customerType: 'RENTER', numberOfVehicles: 1, playaId: playa.id });
  await ds.query(`INSERT INTO vehicle_renters ("playaId", "customerId", amount, "garageNumber") VALUES ($1, $2, 40000, 'C-1')`, [playa.id, c.id]);
  assert.deepEqual(await revisar(a, '2027-03-04', playa), []);
  assert.equal((await revisar(a, '2027-03-05', playa)).length, 1);
  assert.deepEqual(await revisar(a, '2027-03-09', playa), []);
  assert.equal((await revisar(a, '2027-03-12', playa)).length, 1);
  assert.match((await cartelera(a.admin, playa)).data[0].context, /marzo 2027 · 1 inquilino · \$ 40\.000/);
  // Cargado, no avisa más.
  await ds.query(`INSERT INTO receipts ("playaId", "customerId", status, price, "startAmount", periodo, "receiptTypeKey", "receiptNumber", "startDate", "dateNow", vencimiento) VALUES ($1,$2,'PENDING',40000,40000,'2027-03','X','N-abono','2027-03-02','2027-03-02','2027-03-28')`, [playa.id, c.id]);
  assert.deepEqual(await revisar(a, '2027-03-19', playa), []);
});

test('la revisión recorre solo empresas activas, con inquilinos y con cobro', async () => {
  const vistas = [];
  const original = inquilinos.revisarPlaya;
  inquilinos.revisarPlaya = async (p) => { vistas.push(p.nombre); if (p.nombre === 'A1') throw new Error('una falla no frena a las demás'); };
  try {
    await ds.query(`UPDATE playas SET modulos = '{}' WHERE id = $1`, [a.playas[1].id]);
    await inquilinos.revisar();
    assert.deepEqual(vistas.sort(), ['A1', 'B1']);
    await ds.query(`UPDATE playas SET modalidad = 'GRATUITO' WHERE id = $1`, [a.playas[0].id]);
    await ds.query(`UPDATE empresas SET estado = 'SUSPENDIDA' WHERE id = $1`, [b.empresa.id]);
    vistas.length = 0;
    await inquilinos.revisar();
    assert.deepEqual(vistas, []);
  } finally {
    inquilinos.revisarPlaya = original;
    await ds.query(`UPDATE playas SET modulos = '{"inquilinos": true}', modalidad = 'CON_COBRO'`);
    await ds.query(`UPDATE empresas SET estado = 'ACTIVA'`);
  }
});

test('la plataforma le escribe a una empresa: queda en Avisos de sus playas y notifica una vez a su administrador', async () => {
  enviadas = [];
  const id = randomUUID();
  const cuerpo = { id, titulo: '  Mantenimiento  ', mensaje: 'El sábado a las 3 no va a haber sistema.', empresaIds: [a.empresa.id] };
  await pedir('post', '/tenancy/avisos', a.admin).send(cuerpo).expect(403);
  await pedir('post', '/tenancy/avisos', a.op).send(cuerpo).expect(403);
  for (const malo of [{ empresaIds: undefined }, { paraTodas: true }, { titulo: ' ' }, { mensaje: '' }, { mensaje: 'x'.repeat(1001) }])
    await pedir('post', '/tenancy/avisos', raiz).send({ ...cuerpo, ...malo }).expect(400);
  assert.deepEqual((await pedir('post', '/tenancy/avisos', raiz).send(cuerpo).expect(201)).body, { id, repetido: false, empresas: 1, sinPlaya: [] });
  assert.deepEqual(enviadas.map((e) => [e.a, e.titulo, e.cuerpo]), [['admin-a', 'Mantenimiento', cuerpo.mensaje]], 'dos playas, una sola notificación');
  assert.equal((await pedir('post', '/tenancy/avisos', raiz).send(cuerpo).expect(201)).body.repetido, true);
  assert.equal(enviadas.length, 1, 'reintentar no lo manda de nuevo');

  const enPlataforma = async (quien, playa) => (await cartelera(quien, playa, '&origen=PLATAFORMA'));
  for (const playa of a.playas) {
    const v = await enPlataforma(a.admin, playa);
    assert.deepEqual(v.data.map((n) => [n.origin, n.context, n.description]), [['Aviso de la plataforma', 'Mantenimiento', cuerpo.mensaje]]);
    assert.equal(v.pendientes.length, 1);
  }
  assert.equal((await enPlataforma(a.op, a.playas[0])).data.length, 0);
  assert.equal((await enPlataforma(b.admin, b.playas[0])).data.length, 0);
  assert.equal((await cartelera(a.admin, a.playas[0], '&origen=CLIENTES')).data.some((n) => n.sourceType === 'PLATAFORMA'), false);

  let [enviado] = (await pedir('get', '/tenancy/avisos', raiz).expect(200)).body.data;
  assert.deepEqual(enviado.empresas, [{ id: a.empresa.id, nombre: 'Empresa A', administradores: 1, leyeron: 0 }]);
  // Leerlo en una playa alcanza para las dos, y la plataforma lo ve leído.
  const [nota] = (await enPlataforma(a.admin, a.playas[0])).data;
  await pedir('post', `/notes/${nota.id}/read`, a.admin, a.playas[0].id).expect(201);
  assert.equal((await enPlataforma(a.admin, a.playas[1])).pendientes.length, 0);
  [enviado] = (await pedir('get', '/tenancy/avisos', raiz).expect(200)).body.data;
  assert.equal(enviado.empresas[0].leyeron, 1);
  // No se edita ni se borra desde la playa.
  await pedir('delete', '/notes/' + nota.id, a.admin, a.playas[0].id).expect(400);
  await pedir('get', '/tenancy/avisos', a.admin).expect(403);
});

test('a todas: incluye a las suspendidas, que lo pueden leer, y dice cuáles no tienen playa', async () => {
  enviadas = [];
  await ds.getRepository(Empresa).save({ nombre: 'Vacía' });
  const baja = await ds.getRepository(Empresa).save({ nombre: 'De baja', estado: 'BAJA' });
  await ds.getRepository(Playa).save({ nombre: 'X1', empresaId: baja.id });
  await ds.query(`UPDATE empresas SET estado = 'SUSPENDIDA' WHERE id = $1`, [b.empresa.id]);
  const r = (await pedir('post', '/tenancy/avisos', raiz).send({ id: randomUUID(), titulo: 'Novedades', mensaje: 'Hola', paraTodas: true }).expect(201)).body;
  assert.equal(r.empresas, 2);
  assert.deepEqual(r.sinPlaya, ['Vacía']);
  assert.deepEqual(enviadas.map((e) => e.a).sort(), ['admin-a', 'admin-b']);
  assert.equal((await cartelera(b.admin, b.playas[0], '&origen=PLATAFORMA')).data.length, 1);
  await pedir('post', '/notes/read-all', b.admin, b.playas[0].id).expect(201);
  await pedir('post', `/notes/users/${b.admin.id}`, b.admin, b.playas[0].id).send({ description: 'No puede' }).expect(403);
  await ds.query(`UPDATE empresas SET estado = 'ACTIVA' WHERE id = $1`, [b.empresa.id]);
});

const esperarEnvios = async (n) => { for (let i = 0; i < 100 && enviadas.length < n; i++) await new Promise((r) => setTimeout(r, 20)); await new Promise((r) => setTimeout(r, 60)); };

test('lo que escribe el equipo le suena a la administración, menos a quien lo escribió', async () => {
  const [playa] = a.playas;
  enviadas = [];
  await pedir('post', `/notes/users/${a.op.id}`, a.op, playa.id).send({ description: 'Se rompió la barrera' }).expect(201);
  await esperarEnvios(1);
  assert.deepEqual(enviadas.map((e) => [e.a, e.titulo, e.cuerpo, e.playaId, e.ruta]), [['admin-a', 'Aviso de A USER', 'A1 · Se rompió la barrera', playa.id, '/notes']]);
  enviadas = [];
  await pedir('post', `/notes/users/${a.admin.id}`, a.admin, playa.id).send({ description: 'Lo vemos mañana' }).expect(201);
  await esperarEnvios(1);
  assert.deepEqual(enviadas, []);
});

test('un turno con diferencia notifica recién con el cierre confirmado, sin importes; uno que coincide no', async () => {
  const [playa] = a.playas;
  const db = app.get(DataSource);
  await ds.getRepository(load('tickets/entities/ticket-schedule-settings.entity', 'TicketScheduleSettings')).save({ playaId: playa.id, dayStartHour: 7, dayEndHour: 20, shiftsEnabled: true });
  const turnos = new (load('turnos/turnos.service', 'TurnosService'))(db.getRepository(load('turnos/entities/turno.entity', 'Turno')), db.getRepository(load('movimientos/entities/movimiento.entity', 'Movimiento')), db);
  const comoOperador = (fn) => tenantContext.run({ empresaId: a.empresa.id, playaId: playa.id, userId: a.op.id, role: 'USER' }, fn);
  const cerrar = (turno, efectivoContado, efectivoEsperado, observaciones) => comoOperador(() => turnos.close(turno.id, a.op.id, { efectivoContado, efectivoEsperado, efectivoParaSiguiente: efectivoContado, observaciones }, 'USER'));
  enviadas = [];
  let turno = await comoOperador(() => turnos.open(a.op.id, { fondoInicial: 1000 }));
  await assert.rejects(cerrar(turno, 700, 1000), (e) => e.response.code === 'MOTIVO_DIFERENCIA_REQUERIDO');
  await esperarEnvios(1);
  assert.deepEqual(enviadas, [], 'un cierre rechazado no notifica');
  await cerrar(turno, 700, 1000, 'No sé el motivo');
  await esperarEnvios(1);
  assert.deepEqual(enviadas.map((e) => [e.a, e.titulo]), [['admin-a', 'Turno cerrado con diferencia']]);
  assert.ok(!/300|700/.test(enviadas[0].cuerpo) && enviadas[0].cuerpo.startsWith('A1 · '));
  assert.equal((await cartelera(a.admin, playa, '&origen=CAJA')).data[0].origin, 'Cierre de turno');

  enviadas = [];
  const [{ id: anterior }] = await ds.query(`SELECT id FROM turnos WHERE "playaId" = $1 ORDER BY "fechaCierre" DESC LIMIT 1`, [playa.id]);
  turno = await comoOperador(() => turnos.open(a.op.id, { fondoInicial: 500, turnoAnteriorId: anterior, motivoApertura: 'Faltaban billetes' }));
  await esperarEnvios(1);
  assert.deepEqual(enviadas.map((e) => e.titulo), ['Caja abierta con diferencia']);
  enviadas = [];
  await cerrar(turno, 500, 500, 'Todo bien');
  await esperarEnvios(1);
  assert.deepEqual(enviadas, []);
});

test('una caja que nadie cierra se avisa desde el primer día y una vez por cada día que pasa', async () => {
  const [playa] = a.playas;
  const cajas = app.get(load('notificaciones/cajas-sin-cerrar.service', 'CajasSinCerrarService'));
  const [{ id: cajaId }] = await ds.query('SELECT id FROM cash_registers WHERE "playaId" = $1', [playa.id]);
  const [{ id: sesion }] = await ds.query(`INSERT INTO cash_sessions ("playaId","cajaId",estado,"fechaApertura","fondoInicial") VALUES ($1,$2,'ABIERTO','2026-12-20T12:00:00Z',0) RETURNING id`, [playa.id, cajaId]);
  const enHora = async (momento) => { enviadas = []; mock.timers.enable({ apis: ['Date'], now: new Date(momento) }); try { await Promise.all([cajas.revisar(), cajas.revisar()]); } finally { mock.timers.reset(); } await esperarEnvios(1); return enviadas.map((e) => [e.a, e.titulo]); };
  assert.deepEqual(await enHora('2026-12-21T11:00:00Z'), [], 'un turno largo no alcanza');
  assert.deepEqual(await enHora('2026-12-21T13:00:00Z'), [['admin-a', 'Caja sin cerrar hace 1 día']]);
  assert.deepEqual(await enHora('2026-12-21T20:00:00Z'), [], 'el mismo día no se repite');
  assert.deepEqual(await enHora('2026-12-23T13:00:00Z'), [['admin-a', 'Caja sin cerrar hace 3 días']]);
  const propias = (await cartelera(a.admin, playa, '&origen=CAJA')).data.filter((n) => n.origin === 'Caja sin cerrar');
  assert.equal(propias.length, 1, 'un solo aviso, que se actualiza');
  assert.match(propias[0].description, /desde el 20\/12\/2026 a las 09:00, hace 3 días/);
  assert.equal((await cartelera(a.op, playa, '&origen=CAJA')).data.some((n) => n.origin === 'Caja sin cerrar'), false);
  await ds.query(`UPDATE cash_sessions SET estado = 'CERRADO', "fechaCierre" = now() WHERE id = $1`, [sesion]);
  assert.deepEqual(await enHora('2026-12-25T13:00:00Z'), [], 'cerrada, no avisa más');
});

test('el plan de la empresa: avisa al cambiar de etapa, una vez por administrador aunque tenga dos playas', async () => {
  const [a1, a2] = a.playas;
  const plan = app.get(load('notificaciones/avisos-plan.service', 'AvisosPlanService'));
  // Pagado hasta el 31/12: vence el 01/01, y con más de 5 días de atraso se suspende el 07/01.
  const fijar = (campos) => ds.query(`INSERT INTO suscripciones ("empresaId", alta, "pagadoHasta") VALUES ($1, '2026-10-01', $2)
    ON CONFLICT ("empresaId") DO UPDATE SET "pagadoHasta" = $2, "debitoEstado" = $3, "motivoSuspension" = $4, "suspendidaEl" = $5`,
    [a.empresa.id, campos.pagadoHasta ?? '2026-12-31', campos.debitoEstado ?? null, campos.motivo ?? null, campos.suspendidaEl ?? null]);
  const el = async (dia) => { enviadas = []; await enFecha(dia, () => Promise.all([plan.revisar(), plan.revisar()])); await esperarEnvios(1); return enviadas.map((e) => [e.a, e.titulo]); };
  const avisos = async (quien, playa) => (await cartelera(quien, playa, '&origen=PLATAFORMA')).data.filter((n) => n.origin === 'Plan del sistema');
  await fijar({});
  assert.deepEqual(await el('2026-12-28'), []);
  assert.deepEqual(await el('2026-12-29'), [['admin-a', 'El plan está por vencer']]);
  assert.equal(enviadas[0].ruta, '/admin/plan/pagar');
  assert.deepEqual(await el('2026-12-30'), [], 'la misma etapa no se repite');
  assert.deepEqual(await el('2027-01-01'), [['admin-a', 'Hoy vence el plan']]);
  assert.deepEqual(await el('2027-01-02'), [['admin-a', 'El pago del plan está atrasado']]);
  assert.match(enviadas[0].cuerpo, /Venció el 01\/01\/2027.*se suspende el 07\/01\/2027/);
  assert.deepEqual(await el('2027-01-04'), []);
  assert.deepEqual(await el('2027-01-06'), [['admin-a', 'Mañana se suspende la cuenta']]);

  // Un solo aviso por playa, que se actualiza; el operador no lo ve y leerlo en una alcanza.
  const enA1 = await avisos(a.admin, a1);
  assert.deepEqual(enA1.map((n) => n.context), ['Mañana se suspende la cuenta']);
  assert.deepEqual(await avisos(a.op, a1), []);
  await pedir('post', `/notes/${enA1[0].id}/read`, a.admin, a1.id).expect(201);
  const [copia] = await avisos(a.admin, a2);
  assert.deepEqual((await ds.query('SELECT "readBy" FROM notes WHERE id = $1', [copia.id]))[0].readBy, [a.admin.id]);
  assert.deepEqual(await avisos(b.admin, b.playas[0]), [], 'cada empresa ve solo lo suyo');

  // Suspendida por falta de pago avisa; a mano no.
  await ds.query(`UPDATE empresas SET estado = 'SUSPENDIDA' WHERE id = $1`, [a.empresa.id]);
  await fijar({ motivo: 'MANUAL', suspendidaEl: '2027-01-07T08:00:00Z' });
  assert.deepEqual(await el('2027-01-07'), []);
  await fijar({ motivo: 'FALTA_DE_PAGO', suspendidaEl: '2027-01-07T08:00:00Z' });
  assert.deepEqual(await el('2027-01-07'), [['admin-a', 'La cuenta se suspendió']]);
  // Pagó: deja de estar para revisar, sin borrarse.
  await ds.query(`UPDATE empresas SET estado = 'ACTIVA' WHERE id = $1`, [a.empresa.id]);
  await fijar({ pagadoHasta: '2027-01-31' });
  assert.deepEqual(await el('2027-01-08'), []);
  assert.deepEqual((await avisos(a.admin, a1)).map((n) => n.paraRevisar), [false]);
  // Con débito automático se cobra solo: avisa únicamente si no se pudo cobrar.
  await fijar({ pagadoHasta: '2027-01-31', debitoEstado: 'authorized' });
  assert.deepEqual(await el('2027-01-30'), []);
  assert.deepEqual(await el('2027-02-01'), []);
  assert.deepEqual(await el('2027-02-02'), [['admin-a', 'No se pudo cobrar el plan']]);
  await ds.query('DELETE FROM suscripciones WHERE "empresaId" = $1', [a.empresa.id]);
});

test('deja de recibir quien dejó de ser administrador, cambió la contraseña o sacó el permiso', async () => {
  const servicio = app.get(NotificacionesService);
  const aviso = { titulo: 't', cuerpo: 'c', ruta: '/notes', etiqueta: 'e' };
  await ds.query('UPDATE users SET "authVersion" = "authVersion" + 1 WHERE id = $1', [a.admin.id]);
  assert.equal(await servicio.aLosAdministradores(a.empresa.id, aviso), 0, 'la sesión que lo activó ya no vale');
  a.admin.authVersion = 1;
  await pedir('post', '/notificaciones/dispositivos', a.admin).send(dispositivo('admin-a')).expect(201);
  assert.equal(await servicio.aLosAdministradores(a.empresa.id, aviso), 1);
  await ds.query(`UPDATE users SET role = 'USER' WHERE id = $1`, [a.admin.id]);
  assert.equal(await servicio.aLosAdministradores(a.empresa.id, aviso), 0);
  await ds.query(`UPDATE users SET role = 'ADMIN' WHERE id = $1`, [a.admin.id]);
  // Una falla pasajera conserva el dispositivo; un 410 (permiso retirado) lo borra.
  falla = 503;
  assert.equal(await servicio.aLosAdministradores(a.empresa.id, aviso), 0);
  falla = 410;
  assert.equal(await servicio.aLosAdministradores(a.empresa.id, aviso), 0);
  falla = null;
  assert.equal(await servicio.aLosAdministradores(a.empresa.id, aviso), 0);
  assert.equal(await servicio.aLosAdministradores(b.empresa.id, aviso), 1);
  // Cada uno desactiva solo lo suyo.
  await pedir('post', '/notificaciones/dispositivos/quitar', a.admin).send({ endpoint: dispositivo('admin-b').endpoint }).expect(201);
  assert.equal(await servicio.aLosAdministradores(b.empresa.id, aviso), 1);
  await pedir('post', '/notificaciones/dispositivos/quitar', b.admin).send({ endpoint: dispositivo('admin-b').endpoint }).expect(201);
  assert.equal(await servicio.aLosAdministradores(b.empresa.id, aviso), 0);
});

test('lo que pasa con las cuentas le llega solo al super admin', async () => {
  enviadas = [];
  avisarPlataforma({ titulo: 'Transferencia para revisar', cuerpo: 'c', ruta: '/admin/planes', etiqueta: 'x' });
  for (let i = 0; i < 50 && !enviadas.length; i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(enviadas.map((e) => e.a), ['raiz']);
});
