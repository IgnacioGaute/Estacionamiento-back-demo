// Ejecutar después de pnpm build. PostgreSQL efímero: nunca lee .env ni usa la base del proyecto.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { execFileSync } = require('node:child_process');
require('reflect-metadata');
require('tsconfig-paths').register({
  baseUrl: path.resolve('dist'),
  paths: { 'src/*': ['*'] },
});
const { DataSource } = require('typeorm');
const dayjs = require('dayjs');
const load = (p, name) => require('../dist/' + p)[name];
const Ticket = load('tickets/entities/ticket.entity', 'Ticket');
const TicketPrice = load('tickets/entities/ticket-price.entity', 'TicketPrice');
const Bracket = load(
  'tickets/entities/ticket-price-bracket.entity',
  'TicketPriceBracket',
);
const Registration = load(
  'tickets/entities/ticket-registration.entity',
  'TicketRegistration',
);
const RegistrationDay = load(
  'tickets/entities/ticket-registration-for-day.entity',
  'TicketRegistrationForDay',
);
const Schedule = load(
  'tickets/entities/ticket-schedule-settings.entity',
  'TicketScheduleSettings',
);
const Movimiento = load('movimientos/entities/movimiento.entity', 'Movimiento');
const Turno = load('turnos/entities/turno.entity', 'Turno');
const Box = load('box-lists/entities/box-list.entity', 'BoxList');
const Other = load('box-lists/entities/other-payment.entity', 'OtherPayment');
const User = load('users/entities/user.entity', 'User');
const TicketsService = load('tickets/tickets.service', 'TicketsService');
const TurnosService = load('turnos/turnos.service', 'TurnosService');
const MovimientosService = load(
  'movimientos/movimientos.service',
  'MovimientosService',
);
const BoxListsService = load('box-lists/box-lists.service', 'BoxListsService');
const ScannerService = load('scanner/scanner.service', 'ScannerService');
let ds,
  root,
  pgStarted = false,
  tickets,
  movements,
  shifts,
  boxes,
  user,
  scanner;
let counter = 0;
const bin = process.env.PG_TEST_BIN || 'C:/Program Files/PostgreSQL/18/bin';
const pg = (name, args) => {
  // PostgreSQL hereda stdout en Windows; un pipe mantendría spawnSync esperando aunque pg_ctl termine.
  const output = fs.openSync(path.join(root, 'commands.log'), 'a');
  try {
    return execFileSync(
      path.join(bin, name + (process.platform === 'win32' ? '.exe' : '')),
      args,
      { windowsHide: true, stdio: ['ignore', output, output], timeout: 30000 },
    );
  } finally {
    fs.closeSync(output);
  }
};
const freePort = () =>
  new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tickets-pg-test-'));
  pg('initdb', [
    '-D',
    path.join(root, 'data'),
    '-U',
    'postgres',
    '-A',
    'trust',
    '--encoding=UTF8',
    '--locale=C',
  ]);
  const port = await freePort();
  pgStarted = true;
  pg('pg_ctl', [
    '-D',
    path.join(root, 'data'),
    '-l',
    path.join(root, 'postgres.log'),
    '-o',
    '-h 127.0.0.1 -p ' + port + ' -F',
    '-w',
    'start',
  ]);
  pgStarted = true;
  ds = new DataSource({
    type: 'postgres',
    host: '127.0.0.1',
    port,
    username: 'postgres',
    database: 'postgres',
    entities: [path.resolve('dist/**/*.entity.js')],
    migrations: [
      load(
        'database/migrations/1790000000000-flexible-vehicle-types',
        'FlexibleVehicleTypes1790000000000',
      ),
    ],
    migrationsRun: true,
    synchronize: true,
  });
  await ds.initialize();
  const { Test } = require('@nestjs/testing');
  const { TypeOrmModule } = require('@nestjs/typeorm');
  const { ConfigModule, ConfigService } = require('@nestjs/config');
  const { ValidationPipe } = require('@nestjs/common');
  const {
    installTenantConnections,
  } = require('../dist/tenancy/tenant-context');
  const migrationRunner = ds.createQueryRunner();
  try {
    await new (load(
      'database/migrations/1790000001000-tenant-isolation',
      'TenantIsolation1790000001000',
    ))().up(migrationRunner);
    await new (load('database/migrations/1790000002000-auth-version', 'AuthVersion1790000002000'))().up(migrationRunner);
    await new (load('database/migrations/1790000004000-parking-receipts', 'ParkingReceipts1790000004000'))().up(migrationRunner);
    await new (load('database/migrations/1790000009000-mercadopago-cuentas', 'MercadoPagoCuentas1790000009000'))().up(migrationRunner);
    await new (load('database/migrations/1790000011000-cobros-mercadopago', 'CobrosMercadoPago1790000011000'))().up(migrationRunner);
    await new (load('database/migrations/1790000010000-offline-sessions', 'OfflineSessions1790000010000'))().up(migrationRunner);
    await new (load('database/migrations/1790000013000-offline-multiple-devices', 'OfflineMultipleDevices1790000013000'))().up(migrationRunner);
    // El libro de cuentas con su política y sus permisos para el rol de la playa (lo crea synchronize sin ellos).
    await new (load('database/migrations/1790000015000-cuenta-corriente-inquilinos', 'CuentaCorrienteInquilinos1790000015000'))().up(migrationRunner);
    await new (load('database/migrations/1790000021000-suscripciones', 'Suscripciones1790000021000'))().up(migrationRunner);
    await new (load('database/migrations/1790000022000-cuenta-alta', 'CuentaAlta1790000022000'))().up(migrationRunner);
    await new (load('database/migrations/1790000023000-facturas-anticipadas', 'FacturasAnticipadas1790000023000'))().up(migrationRunner);
    await new (load('database/migrations/1790000024000-debito-automatico', 'DebitoAutomatico1790000024000'))().up(migrationRunner);
    await new (load('database/migrations/1790000025000-periodos-de-pago', 'PeriodosDePago1790000025000'))().up(migrationRunner);
    await new (load('database/migrations/1790000026000-plate-recognizer-cuentas', 'PlateRecognizerCuentas1790000026000'))().up(migrationRunner);
    await new (load('database/migrations/1790000028000-cajas-compartidas', 'CajasCompartidas1790000028000'))().up(migrationRunner);
    await new (load('database/migrations/1790000029000-condiciones-mercadopago', 'CondicionesMercadoPago1790000029000'))().up(migrationRunner);
    await new (load('database/migrations/1790000030000-verificacion-alias', 'VerificacionAlias1790000030000'))().up(migrationRunner);
    await new (load('database/migrations/1790000031000-qr-interoperable', 'QrInteroperable1790000031000'))().up(migrationRunner);
    await new (load('database/migrations/1790000032000-comisiones-caja', 'ComisionesCaja1790000032000'))().up(migrationRunner);
    await new (load('database/migrations/1790000033000-comisiones-medios-mp', 'ComisionesMediosMp1790000033000'))().up(migrationRunner);
    await new (load('database/migrations/1790000034000-alias-abonos', 'AliasAbonos1790000034000'))().up(migrationRunner);
    await new (load('database/migrations/1790000035000-alias-inquilinos', 'AliasInquilinos1790000035000'))().up(migrationRunner);
    await new (load('database/migrations/1790000036000-turnos-diarios', 'TurnosDiarios1790000036000'))().up(migrationRunner);
    await new (load('database/migrations/1790000043000-superadmin-operativo', 'SuperadminOperativo1790000043000'))().up(migrationRunner);
    await new (load('database/migrations/1790000044000-datos-cliente-estadia', 'DatosClienteEstadia1790000044000'))().up(migrationRunner);
    await new (load('database/migrations/1790000045000-qr-plan', 'QrPlan1790000045000'))().up(migrationRunner);
    await new (load('database/migrations/1790000046000-origen-registro', 'OrigenRegistro1790000046000'))().up(migrationRunner);
    await new (load('database/migrations/1790000050000-conteos-caja', 'ConteosCaja1790000050000'))().up(migrationRunner);
    await new (load('database/migrations/1790000051000-tolerancia-sin-cobro', 'ToleranciaSinCobro1790000051000'))().up(migrationRunner);
    await new (load('database/migrations/1790000052000-control-mercadopago-turno', 'ControlMercadoPagoTurno1790000052000'))().up(migrationRunner);
    await new (load('database/migrations/1790000053000-quitar-control-mercadopago-turno', 'QuitarControlMercadoPagoTurno1790000053000'))().up(migrationRunner);
    await new (load('database/migrations/1790000054000-turno-continua-medianoche', 'TurnoContinuaMedianoche1790000054000'))().up(migrationRunner);
    await new (load('database/migrations/1790000055000-avisos-para-revisar', 'AvisosParaRevisar1790000055000'))().up(migrationRunner);
    await new (load('database/migrations/1790000056000-deudas-vistas', 'DeudasVistas1790000056000'))().up(migrationRunner);
    await new (load('database/migrations/1790000057000-efectivo-recibido-y-billetes', 'EfectivoRecibidoYBilletes1790000057000'))().up(migrationRunner);
    await new (load('database/migrations/1790000058000-correcciones', 'Correcciones1790000058000'))().up(migrationRunner);
  } finally {
    await migrationRunner.release();
  }
  installTenantConnections(ds);
  const options = { ...ds.options, synchronize: false, migrationsRun: false };
  const module = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({
        isGlobal: true,
        ignoreEnvFile: true,
        load: [
          () => ({
            NEXTAUTH_SECRET: 'isolated-tenancy-test-secret',
            API_SECRET_TOKEN: 'test-static-secret',
            MERCADOPAGO_PLATAFORMA_WEBHOOK_SECRET: 'test-webhook-secret',
          }),
        ],
      }),
      TypeOrmModule.forRootAsync({
        useFactory: () => options,
        dataSourceFactory: async (opts) => {
          const db = await new DataSource(opts).initialize();
          installTenantConnections(db);
          return db;
        },
      }),
      load('tenancy/tenancy.module', 'TenancyModule'),
      load('tickets/tickets.module', 'TicketsModule'),
      load('customers/customers.module', 'CustomersModule'),
      load('users/users.module', 'UsersModule'),
      load('notes/notes.module', 'NotesModule'),
      load('auth/auth.module', 'AuthModule'),
      load('receipts/receipts.module', 'ReceiptsModule'),
      load('scanner/scanner.module', 'ScannerModule'),
      load('parking/parking.module', 'ParkingModule'),
      load('plate-recognition/plate-recognition.module', 'PlateRecognitionModule'),
    ],
    providers: [
      load('utils/strategies/jwt.strategy', 'JwtStrategy'),
      {
        provide: require('@nestjs/core').APP_GUARD,
        useClass: load('tenancy/tenant-access', 'TenantGuard'),
      },
      {
        provide: require('@nestjs/core').APP_INTERCEPTOR,
        useClass: load('tenancy/tenant-access', 'TenantInterceptor'),
      },
    ],
  }).compile();
  app = module.createNestApplication();
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  await app.listen(0, '127.0.0.1');
  require('./mostrador.cjs').comoMostrador({ tickets: app.get(TicketsService), shifts: app.get(TurnosService) });
  const repo = ds.getRepository(User);
  superUser = await repo.save({
    username: 'root-test',
    email: 'root@example.test',
    firstName: 'Root',
    lastName: 'Test',
    role: 'SUPER_ADMIN',
  });
  adminUser = await repo.save({
    username: 'admin-test',
    email: 'admin@example.test',
    firstName: 'Admin',
    lastName: 'Test',
    role: 'ADMIN',
  });
});

after(async () => {
  if (app) await app.close();
  if (ds?.isInitialized) await ds.destroy();
  if (pgStarted && fs.existsSync(path.join(root, 'data', 'postmaster.pid')))
    pg('pg_ctl', [
      '-D',
      path.join(root, 'data'),
      '-m',
      'immediate',
      '-w',
      'stop',
    ]);
  if (root) {
    const resolved = path.resolve(root);
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('tickets-pg-test-'));
    fs.rmSync(resolved, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    });
  }
});

const request = require('supertest');
const { JwtService } = require('@nestjs/jwt');
const jwt = new JwtService({ secret: 'isolated-tenancy-test-secret' });
let app, superUser, adminUser;
const token = (u) => jwt.sign({ id: u.id, role: u.role, authVersion: u.authVersion ?? 0 }, { expiresIn: '10m' });
const call = (method, route, user = superUser) =>
  request(app.getHttpServer())
    [method]('/tenancy/' + route)
    .set('Authorization', 'Bearer ' + token(user));

const { tenantContext } = require('../dist/tenancy/tenant-context');
const Empresa = load('tenancy/entities/empresa.entity', 'Empresa');
const Playa = load('tenancy/entities/playa.entity', 'Playa');
const Customer = load('customers/entities/customer.entity', 'Customer');
const scoped = (scope, fn) => tenantContext.run(scope, fn);
let a, b, a2, adminA, adminB, customerA, customerB;

test('prepara dos empresas y tres playas independientes', async () => {
  const e1 = await ds.getRepository(Empresa).save({ nombre: 'Empresa A' });
  const e2 = await ds.getRepository(Empresa).save({ nombre: 'Empresa B' });
  const p1 = await ds
    .getRepository(Playa)
    .save({ nombre: 'A1', empresaId: e1.id });
  const p2 = await ds
    .getRepository(Playa)
    .save({ nombre: 'B1', empresaId: e2.id });
  const p3 = await ds
    .getRepository(Playa)
    .save({ nombre: 'A2', empresaId: e1.id });
  adminA = await ds
    .getRepository(User)
    .save({
      username: 'adminA',
      email: 'a@example.test',
      firstName: 'A',
      lastName: 'Admin',
      role: 'ADMIN',
      empresaId: e1.id,
    });
  adminB = await ds
    .getRepository(User)
    .save({
      username: 'adminB',
      email: 'b@example.test',
      firstName: 'B',
      lastName: 'Admin',
      role: 'ADMIN',
      empresaId: e2.id,
    });
  a = { empresaId: e1.id, playaId: p1.id, userId: adminA.id };
  b = { empresaId: e2.id, playaId: p2.id, userId: adminB.id };
  a2 = { ...a, playaId: p3.id };
  customerA = await scoped(a, () =>
    ds
      .getRepository(Customer)
      .save({
        firstName: 'Customer A',
        lastName: 'Test',
        customerType: 'OWNER',
        numberOfVehicles: 1,
      }),
  );
  customerB = await scoped(b, () =>
    ds
      .getRepository(Customer)
      .save({
        firstName: 'Customer B',
        lastName: 'Test',
        customerType: 'OWNER',
        numberOfVehicles: 1,
      }),
  );
  assert.equal(customerA.playaId, a.playaId);
  assert.equal(customerB.playaId, b.playaId);
});

test('el superadministrador opera solo en la playa elegida y conserva su autoría sin bypass de RLS', async () => {
  const access = app.get(load('tenancy/tenant-access', 'TenantAccessService'));
  const scopeA = await access.resolve(superUser.id, a.playaId);
  const scopeB = await access.resolve(superUser.id, b.playaId);
  assert.equal(scopeA.platform, false);
  assert.equal(scopeB.platform, false);
  const usuarios = await request(app.getHttpServer()).get('/users?limit=100')
    .set('Authorization', 'Bearer ' + token(superUser)).set('X-Playa-Id', a.playaId).expect(200);
  assert.deepEqual(usuarios.body.data.map(u => u.id), [adminA.id]);
  assert.equal(usuarios.body.meta.totalItems, 1);
  const busquedaSuper = await request(app.getHttpServer()).get('/users?search=root-test')
    .set('Authorization', 'Bearer ' + token(superUser)).set('X-Playa-Id', a.playaId).expect(200);
  assert.equal(busquedaSuper.body.data.length, 0);
  assert.equal(busquedaSuper.body.meta.totalItems, 0);
  const lookup = await request(app.getHttpServer()).get('/users?filter.email=root@example.test')
    .set('Authorization', 'Bearer test-static-secret').expect(200);
  assert.equal(lookup.body.data[0].id, superUser.id);
  await scoped(scopeA, async () => {
    assert.equal(await ds.getRepository(Customer).count(), 1);
    assert.equal(await ds.getRepository(Customer).findOneBy({ id: customerB.id }), null);
    assert.equal(await ds.getRepository(User).findOneBy({ id: adminB.id }), null);
    assert.ok(await ds.getRepository(User).findOneBy({ id: superUser.id }));
    assert.equal((await ds.getRepository(User).update(superUser.id, { firstName: 'No permitido' })).affected, 0);
    const Note = load('notes/entities/note.entity', 'Note');
    const note = await ds.getRepository(Note).save({ description: 'Acceso operativo', user: superUser, date: '2026-10-21', hours: '10:00:00' });
    assert.equal(note.playaId, a.playaId);
    assert.equal(note.user.id, superUser.id);
    await assert.rejects(ds.getRepository(Note).save({ description: 'Otra playa', user: superUser, playaId: b.playaId, date: '2026-10-21', hours: '10:00:00' }));
    await ds.getRepository(Note).delete(note.id);
  });
  await scoped(scopeB, async () => {
    assert.equal(await ds.getRepository(Customer).count(), 1);
    assert.equal(await ds.getRepository(Customer).findOneBy({ id: customerA.id }), null);
  });
  // Dentro de una playa también prepara el modo sin conexión (antes respondía Forbidden).
  await scoped(scopeA, async () => {
    const offline = app.get(load('tickets/offline.service', 'OfflineService'));
    const copia = await offline.prepare(require('node:crypto').randomUUID());
    assert.equal(copia.playaId, a.playaId);
    assert.equal(copia.userId, superUser.id);
  });
  const [connection] = await ds.query("SELECT current_setting('parking.actor', true) AS actor");
  assert.equal(connection.actor, '');
});

test('RLS filtra listados, agregados, IDs y modificaciones, incluso dentro de transacciones', async () => {
  await scoped(a, async () => {
    assert.equal(await ds.getRepository(Customer).count(), 1);
    assert.equal(
      await ds.getRepository(Customer).findOneBy({ id: customerB.id }),
      null,
    );
    assert.equal(
      (
        await ds
          .getRepository(Customer)
          .update(customerB.id, { firstName: 'HACK' })
      ).affected,
      0,
    );
    assert.equal(
      (await ds.getRepository(Customer).delete(customerB.id)).affected,
      0,
    );
    await assert.rejects(
      ds
        .getRepository(Customer)
        .save({
          firstName: 'HACK',
          lastName: 'Test',
          customerType: 'OWNER',
          numberOfVehicles: 1,
          playaId: b.playaId,
        }),
    );
    await ds.transaction(async (manager) => {
      assert.equal(await manager.getRepository(Customer).count(), 1);
    });
    await assert.rejects(
      ds
        .getRepository(load('receipts/entities/receipt.entity', 'Receipt'))
        .save({
          customer: { id: customerB.id },
          receiptTypeKey: 'OWNER',
          status: 'PENDING',
        }),
    );
  });
  assert.equal(await scoped(a2, () => ds.getRepository(Customer).count()), 0);
  assert.equal(
    (await ds.getRepository(Customer).findOneBy({ id: customerB.id }))
      .firstName,
    'Customer B',
  );
});

test('editar historial conserva un autor que pasó a ser superadministrador', async () => {
  const Note = load('notes/entities/note.entity', 'Note');
  const note = await ds
    .getRepository(Note)
    .save({
      description: 'Anterior',
      user: superUser,
      playaId: a.playaId,
      date: '2026-09-18',
      hours: '10:00:00',
    });
  await scoped(a, async () => {
    await ds
      .getRepository(Note)
      .update(note.id, { description: 'Historial actualizado' });
    assert.equal(
      (await ds.getRepository(Note).findOneBy({ id: note.id })).description,
      'Historial actualizado',
    );
  });
});

test('toda tabla con playa tiene RLS forzada o carece de permisos para el rol operativo', async () => {
  for (const meta of ds.entityMetadatas.filter(m => m.columns.some(c => c.propertyName === 'playaId'))) {
    const [policy] = await ds.query(`SELECT relrowsecurity, relforcerowsecurity, has_table_privilege('parking_scoped', oid, 'SELECT') AS readable FROM pg_class WHERE oid=$1::regclass`, ['"' + meta.tableName + '"']);
    assert.ok(!policy.readable || (policy.relrowsecurity && policy.relforcerowsecurity), meta.tableName);
    if (policy.readable) {
      const rows = await scoped(a, () => ds.query('SELECT "playaId" FROM "' + meta.tableName + '"'));
      assert.ok(rows.every(row => row.playaId === a.playaId), meta.tableName);
    }
  }
});

test('concurrencia y reutilización del pool no mezclan contexto', async () => {
  await Promise.all(
    Array.from({ length: 40 }, (_, i) =>
      scoped(i % 2 ? a : b, async () => {
        const rows = await ds.getRepository(Customer).find();
        assert.equal(rows.length, 1);
        assert.equal(rows[0].playaId, (i % 2 ? a : b).playaId);
      }),
    ),
  );
  assert.equal(await ds.getRepository(Customer).count(), 2);
});

test('HTTP: rechaza playa ajena, contexto ausente y token estático operativo; lista solo la empresa propia', async () => {
  await call('get', 'empresas', adminA).expect(403);
  await request(app.getHttpServer())
    .get('/customers/customer/OWNER')
    .set('Authorization', 'Bearer test-static-secret')
    .expect(401);
  await request(app.getHttpServer())
    .get('/customers/customer/OWNER')
    .set('Authorization', 'Bearer ' + token(adminA))
    .expect(403);
  await request(app.getHttpServer())
    .get('/customers/customer/OWNER')
    .set('Authorization', 'Bearer ' + token(adminA))
    .set('X-Playa-Id', b.playaId)
    .expect(403);
  const response = await request(app.getHttpServer())
    .get('/users')
    .set('Authorization', 'Bearer ' + token(adminA))
    .set('X-Playa-Id', a.playaId)
    .expect(200);
  assert.equal(response.body.data.length, 1);
  assert.equal(response.body.data[0].id, adminA.id);
  const context = await request(app.getHttpServer())
    .get('/tenant/context')
    .set('Authorization', 'Bearer ' + token(adminA))
    .expect(200);
  assert.deepEqual(
    context.body.playas.map((p) => p.id).sort(),
    [a.playaId, a2.playaId].sort(),
  );
});

test('tipos de vehículo y precios nuevos independientes; alta de usuario asigna empresa y playa actual', async () => {
  const api = (method, path, who, scope) =>
    request(app.getHttpServer())
      [method](path)
      .set('Authorization', 'Bearer ' + token(who))
      .set('X-Playa-Id', scope.playaId);
  await api('post', '/tickets/vehicle-types', adminA, a)
    .send({ code: 'AUTO', name: 'Auto A' })
    .expect(201);
  await api('post', '/tickets/vehicle-types', adminB, b)
    .send({ code: 'AUTO', name: 'Auto B' })
    .expect(201);
  const rows = (
    await api('get', '/tickets/vehicle-types', adminA, a).expect(200)
  ).body;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, 'Auto A');
  const u = (
    await api('post', '/users', adminA, a)
      .send({
        firstName: 'Operador',
        lastName: 'A',
        username: 'opA',
        email: 'opA@example.test',
        password: 'password123',
        role: 'USER',
      })
      .expect(201)
  ).body;
  assert.equal(u.empresaId, a.empresaId);
  assert.equal(u.password, undefined);
  const result = await request(app.getHttpServer())
    .get('/tenant/context')
    .set('Authorization', 'Bearer ' + token(u))
    .expect(200);
  assert.deepEqual(
    result.body.playas.map((p) => p.id),
    [a.playaId],
  );
  await api('get', '/users', u, a).expect(403);
  await api('get', '/tickets/vehicle-types', u, a2).expect(403);
});

test('ADMIN y SUPER_ADMIN asignan una única playa; el operador no puede elegirla', async () => {
  const user = await ds.getRepository(User).findOneBy({ username: 'opA' });
  await request(app.getHttpServer())
    .patch(`/tenant/operators/${user.id}/playa`)
    .set('Authorization', 'Bearer ' + token(user))
    .send({ playaId: a.playaId })
    .expect(403);
  await request(app.getHttpServer())
    .patch(`/tenant/operators/${user.id}/playa`)
    .set('Authorization', 'Bearer ' + token(adminB))
    .send({ playaId: b.playaId })
    .expect(403);
  await request(app.getHttpServer())
    .patch(`/tenant/operators/${user.id}/playa`)
    .set('Authorization', 'Bearer ' + token(adminA))
    .send({ playaId: a2.playaId })
    .expect(200);
  let context = await request(app.getHttpServer())
    .get('/tenant/context')
    .set('Authorization', 'Bearer ' + token(user))
    .expect(200);
  assert.equal(context.body.role, 'USER');
  assert.deepEqual(
    context.body.playas.map((p) => p.id),
    [a2.playaId],
  );
  await request(app.getHttpServer())
    .get('/customers/customer/OWNER')
    .set('Authorization', 'Bearer ' + token(user))
    .set('X-Playa-Id', a.playaId)
    .expect(403);
  await request(app.getHttpServer())
    .patch(`/tenant/operators/${user.id}/playa`)
    .set('Authorization', 'Bearer ' + token(superUser))
    .send({ playaId: a.playaId })
    .expect(200);
  context = await request(app.getHttpServer())
    .get('/tenant/context')
    .set('Authorization', 'Bearer ' + token(user))
    .expect(200);
  assert.deepEqual(
    context.body.playas.map((p) => p.id),
    [a.playaId],
  );
});

test('cambio de rol: permisos, playa del operador fuera del scope, turno abierto, último admin y sesiones', async () => {
  const rol = (who, scope, id, body) =>
    request(app.getHttpServer()).patch(`/users/${id}`).set('Authorization', 'Bearer ' + token(who)).set('X-Playa-Id', scope.playaId).send(body);
  const fresco = (id) => ds.getRepository(User).findOneBy({ id });
  const asignaciones = async (id) =>
    (await ds.query('SELECT "playaId","rolPlaya" FROM usuario_playas WHERE "usuarioId"=$1 ORDER BY "playaId"', [id]));
  let op = await ds.getRepository(User).findOneBy({ username: 'opA' });

  await rol(op, a, op.id, { role: 'ADMIN' }).expect(403);
  assert.equal((await rol(adminA, a, adminA.id, { role: 'USER' }).expect(409)).body.code, 'ROL_PROPIO');
  await rol(adminB, b, op.id, { role: 'ADMIN' }).expect(404);

  // Ascenso: ve todas las playas de la empresa, queda ENCARGADO y su sesión anterior deja de valer.
  await rol(adminA, a, op.id, { role: 'ADMIN' }).expect(200);
  await request(app.getHttpServer()).get('/tenant/context').set('Authorization', 'Bearer ' + token(op)).expect(401);
  op = await fresco(op.id);
  assert.equal(op.role, 'ADMIN');
  assert.deepEqual((await asignaciones(op.id)).map((r) => r.rolPlaya), ['ENCARGADO']);
  const ctx = (await request(app.getHttpServer()).get('/tenant/context').set('Authorization', 'Bearer ' + token(op)).expect(200)).body;
  assert.deepEqual(ctx.playas.map((p) => p.id).sort(), [a.playaId, a2.playaId].sort());

  // Desde A1 se lo baja a operador de A2: la asignación de A1 (que el scope de A1 sí ve) y la nueva
  // de A2 (que no ve) se escriben fuera del scope. Playa ajena y playa ambigua se rechazan.
  await rol(adminA, a, op.id, { role: 'USER', playaId: b.playaId }).expect(403);
  await ds.query('INSERT INTO usuario_playas ("usuarioId","playaId","rolPlaya") VALUES ($1,$2,\'ENCARGADO\')', [op.id, a2.playaId]);
  assert.equal((await rol(adminA, a, op.id, { role: 'USER' }).expect(400)).body.code, 'PLAYA_REQUERIDA');
  const abierto = await ds.getRepository(Turno).save({ playaId: a.playaId, usuarioApertura: { id: op.id }, fondoInicial: 0, estado: 'ABIERTO' });
  assert.equal((await rol(adminA, a, op.id, { role: 'USER', playaId: a2.playaId }).expect(409)).body.code, 'TURNO_ABIERTO');
  assert.equal((await fresco(op.id)).role, 'ADMIN');
  await ds.getRepository(Turno).update(abierto.id, { estado: 'CERRADO', fechaCierre: new Date() });
  await rol(adminA, a, op.id, { role: 'USER', playaId: a2.playaId }).expect(200);
  assert.deepEqual(await asignaciones(op.id), [{ playaId: a2.playaId, rolPlaya: 'OPERADOR' }]);

  // Con una sola playa posible (la única que tenía) no hace falta elegirla.
  await rol(adminA, a, op.id, { role: 'ADMIN' }).expect(200);
  await rol(adminA, a, op.id, { role: 'USER' }).expect(200);
  assert.deepEqual(await asignaciones(op.id), [{ playaId: a2.playaId, rolPlaya: 'OPERADOR' }]);
  // Vuelve a quedar como al principio para las pruebas siguientes.
  await request(app.getHttpServer()).patch(`/tenant/operators/${op.id}/playa`).set('Authorization', 'Bearer ' + token(adminA)).send({ playaId: a.playaId }).expect(200);
  op = await fresco(op.id);
  assert.equal(op.role, 'USER');
  assert.deepEqual((await request(app.getHttpServer()).get('/tenant/context').set('Authorization', 'Bearer ' + token(op)).expect(200)).body.playas.map((p) => p.id), [a.playaId]);

  // Dos administradores que se bajan el rol mutuamente a la vez: gana uno, nunca quedan cero.
  const empresa = await ds.getRepository(Empresa).save({ nombre: 'Empresa roles' });
  const playa = await ds.getRepository(Playa).save({ nombre: 'R1', empresaId: empresa.id });
  const c = { empresaId: empresa.id, playaId: playa.id };
  const [x, y] = await Promise.all(['x', 'y'].map((n) => ds.getRepository(User).save({ username: 'rol-' + n, email: `rol-${n}@example.test`, firstName: n, lastName: 'Admin', role: 'ADMIN', empresaId: empresa.id })));
  const resultados = await Promise.all([rol(x, c, y.id, { role: 'USER' }), rol(y, c, x.id, { role: 'USER' })]);
  assert.deepEqual(resultados.map((r) => r.status).filter((s) => s === 200), [200]);
  assert.ok(resultados.every((r) => [200, 401, 403].includes(r.status)), resultados.map((r) => r.status).join());
  const quedan = await ds.query(`SELECT id FROM users WHERE "empresaId"=$1 AND role='ADMIN'`, [empresa.id]);
  assert.equal(quedan.length, 1);
  // Y el super admin tampoco puede dejarla sin administradores.
  assert.equal((await rol(superUser, c, quedan[0].id, { role: 'USER' }).expect(409)).body.code, 'ULTIMO_ADMIN');
});

test('tickets: misma patente en empresas diferentes, precios y cobros separados', async () => {
  const service = app.get(TicketsService);
  const registrations = [];
  for (const [scope, price] of [
    [a, 1000],
    [b, 2000],
  ]) {
    await scoped(scope, async () => {
      await service.createPriceBracket({
        vehicleType: 'AUTO',
        label: 'Hora',
        uptoMinutes: 60,
        price,
      });
      const registration = await service.createRegistrationByPlate({
        vehicleType: 'AUTO',
        licensePlate: 'ABC123',
      });
      const entry = dayjs()
        .tz('America/Argentina/Buenos_Aires')
        .subtract(30, 'minute');
      await ds
        .getRepository(Registration)
        .update(registration.id, {
          entryDay: entry.format('YYYY-MM-DD'),
          entryTime: entry.format('HH:mm:ss'),
        });
      const summary = await service.getCloseSummary(registration.id);
      assert.equal(summary.previewBracket.price, price);
      registrations.push(registration);
      await service.closeRegistrationByPlate(
        registration.id,
        {
          closeType: 'PAYMENT',
          metodo: 'TRANSFER',
          expectedPrice: price,
          expectedCollected: 0,
        },
        scope.userId,
      );
      const rows = await ds.getRepository(Movimiento).find();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].playaId, scope.playaId);
    });
  }
  await scoped(a, async () => {
    await assert.rejects(service.getCloseSummary(registrations[1].id));
    assert.equal(await ds.getRepository(Registration).count(), 1);
  });
});

test('todos los endpoints rechazan acceso anónimo y el secreto interno no permite escribir usuarios', async (t) => {
  const { ModulesContainer } = require('@nestjs/core');
  const methods = ['get', 'post', 'put', 'delete', 'patch'];
  let checked = 0;
  for (const module of app.get(ModulesContainer).values()) for (const wrapper of module.controllers.values()) {
    const ctor = wrapper.metatype;
    const prefix = Reflect.getMetadata('path', ctor);
    for (const name of Object.getOwnPropertyNames(ctor.prototype)) {
      const handler = ctor.prototype[name];
      if (typeof handler !== 'function') continue;
      const method = methods[Reflect.getMetadata('method', handler)];
      if (!method || (ctor.name === 'AuthController' && name === 'login')) continue;
      if (ctor.name === 'PublicParkingReceiptsController' && name === 'read') continue;
      if (ctor.name === 'AvisoMercadoPagoController' && name === 'aviso') continue;
      if (ctor.name === 'PlanesPublicosController' && name === 'catalogo') continue;
      const suffix = Reflect.getMetadata('path', handler);
      const route = ('/' + prefix + '/' + suffix).replace(/\/+/g, '/').replace(/:[^/]+/g, '11111111-1111-4111-8111-111111111111');
      await request(app.getHttpServer())[method](route).send({}).expect(401);
      checked++;
    }
  }
  assert.ok(checked > 90, `Only ${checked} routes checked`);
  t.diagnostic(`${checked} endpoints protegidos verificados sin credenciales`);
  // La lista de precios de la landing: pública, legible desde cualquier origen y sin datos de cuentas.
  const catalogo = await request(app.getHttpServer()).get('/public/planes').set('Origin', 'https://landing.example.test').expect(200);
  assert.equal(catalogo.headers['access-control-allow-origin'], '*');
  assert.ok(Array.isArray(catalogo.body.planes) && Array.isArray(catalogo.body.periodos));
  assert.deepEqual(Object.keys(catalogo.body).sort(), ['periodos', 'planes']);
  for (const p of catalogo.body.planes)
    assert.deepEqual(Object.keys(p).sort(), ['codigo', 'incluyeCocheras', 'maxActivos', 'nombre', 'precioMensual']);
  // La otra ruta sin sesión: los avisos de MercadoPago. Sin un id reconocible no hace nada; con id,
  // exige la firma de la clave del webhook.
  const { createHmac } = require('node:crypto');
  const aviso = () => request(app.getHttpServer()).post('/mercadopago/plataforma/aviso?type=payment&data.id=123');
  await request(app.getHttpServer()).post('/mercadopago/plataforma/aviso').send({}).expect(200);
  await aviso().send({}).expect(401);
  await aviso().set('x-request-id', 'r-1').set('x-signature', 'ts=1,v1=00').send({}).expect(401);
  const v1 = createHmac('sha256', 'test-webhook-secret').update('id:123;request-id:r-1;ts:1;').digest('hex');
  await aviso().set('x-request-id', 'r-1').set('x-signature', `ts=1,v1=${v1}`).send({}).expect(200);
  for (const method of ['post', 'patch', 'delete']) {
    const path = method === 'post' ? '/users' : `/users/${adminB.id}`;
    await request(app.getHttpServer())[method](path).set('Authorization', 'Bearer test-static-secret').send({ role: 'ADMIN' }).expect(401);
  }
});

test('operador: tarifas, usuarios e historial protegidos incluso con mayúsculas y barra final', async () => {
  const user = await ds.getRepository(User).save({ username: 'limited', email: 'limited@example.test', firstName: 'Limited', lastName: 'Test', role: 'USER', empresaId: b.empresaId });
  await ds.getRepository(load('tenancy/entities/usuario-playa.entity', 'UsuarioPlaya')).save({ usuarioId: user.id, playaId: b.playaId, rolPlaya: 'OPERADOR' });
  for (const [method, route] of [['get', '/USERS/'], ['patch', '/TICKETS/schedule-settings/'], ['post', '/tickets/vehicle-types'], ['get', '/turnos'], ['get', '/turnos/operadores'], ['post', '/customers'], ['post', '/parking/owner-types'], ['post', '/box-lists'], ['delete', '/receipts/' + customerB.id]]) {
    await request(app.getHttpServer())[method](route).set('Authorization', 'Bearer ' + token(user)).send({}).expect(403);
  }
  await request(app.getHttpServer()).get('/tickets/vehicle-types').set('Authorization', 'Bearer ' + token(user)).expect(200);
  await request(app.getHttpServer()).get('/turnos/caja').set('Authorization', 'Bearer ' + token(user)).expect(200);
  await request(app.getHttpServer()).post(`/notes/users/${adminB.id}`).set('Authorization', 'Bearer ' + token(user)).send({ description: 'Spoofed author' }).expect(403);
  await request(app.getHttpServer()).get('/customers/' + customerA.id).set('Authorization', 'Bearer ' + token(user)).expect(404);
  await request(app.getHttpServer()).get('/tickets/vehicle-types').set('Authorization', 'Bearer ' + token(user)).set('X-Playa-Id', a.playaId).expect(403);
});

test('login y recuperación: sin hashes, consumo único del enlace y revocación de JWT anterior', async () => {
  const password = 'safe-test-pass-123';
  const hash = await require('bcryptjs').hash(password, 10);
  const user = await ds.getRepository(User).save({ username: 'login-test', email: 'login@example.test', firstName: 'Login', lastName: 'Test', role: 'ADMIN', empresaId: b.empresaId, password: hash });
  const login = await request(app.getHttpServer()).post('/auth/login').send({ identifier: user.email, password }).expect(201);
  assert.equal(login.body.password, undefined);
  const oldToken = token(user);
  await request(app.getHttpServer()).post('/auth/login').send({ identifier: user.email, password: 'wrong-password' }).expect(401);
  await request(app.getHttpServer()).post('/auth/login').send({ identifier: 'missing@example.test', password }).expect(401);
  const generated = await request(app.getHttpServer()).post('/auth/password-reset-token').set('Authorization', 'Bearer test-static-secret').send({ email: user.email }).expect(201);
  const resets = await Promise.all([1, 2].map(() => request(app.getHttpServer()).post('/auth/reset-password').set('Authorization', 'Bearer test-static-secret').send({ token: generated.body.token, password: 'new-safe-test-pass' })));
  assert.deepEqual(resets.map(r => r.status).sort(), [201, 401]);
  await request(app.getHttpServer()).get('/tenant/context').set('Authorization', 'Bearer ' + oldToken).expect(401);
  const fresh = (await request(app.getHttpServer()).post('/auth/login').send({ identifier: user.email, password: 'new-safe-test-pass' }).expect(201)).body;
  assert.equal(fresh.authVersion, 1);
  const update = await request(app.getHttpServer()).patch(`/users/${user.id}/password`).set('Authorization', 'Bearer ' + token(fresh)).send({ currentPassword: 'new-safe-test-pass', newPassword: password, repeatNewPassword: password }).expect(200);
  assert.equal(update.body.password, undefined);
  const modified = await request(app.getHttpServer()).patch(`/users/${user.id}`).set('Authorization', 'Bearer ' + token(adminB)).send({ password: 'admin-changed-pass' }).expect(200);
  assert.equal(modified.body.password, undefined);
  await request(app.getHttpServer()).get('/tenant/context').set('Authorization', 'Bearer ' + jwt.sign({ id: user.id })).expect(401);
  await request(app.getHttpServer()).get('/tenant/context').set('Authorization', 'Bearer ' + jwt.sign({ id: user.id }, { expiresIn: -1 })).expect(401);
  // Suspendida entra en modo restringido (ver SUSPENDED_ENDPOINTS); de baja no entra.
  await ds.getRepository(Empresa).update(b.empresaId, { estado: 'SUSPENDIDA' });
  await request(app.getHttpServer()).get('/tenant/context').set('Authorization', 'Bearer ' + token(adminB)).expect(200);
  await request(app.getHttpServer()).post('/auth/login').send({ identifier: user.email, password: 'admin-changed-pass' }).expect(201);
  await ds.getRepository(Empresa).update(b.empresaId, { estado: 'BAJA' });
  await request(app.getHttpServer()).get('/tenant/context').set('Authorization', 'Bearer ' + token(adminB)).expect(403);
  await request(app.getHttpServer()).post('/auth/login').send({ identifier: user.email, password: 'admin-changed-pass' }).expect(401);
  await ds.getRepository(Empresa).update(b.empresaId, { estado: 'ACTIVA' });
});

test('comprobantes: permisos, aislamiento, entrega configurable y enlaces inmutables', async () => {
  const http = (method, route, who = adminB, scope = b) => request(app.getHttpServer())[method](route)
    .set('Authorization', 'Bearer ' + token(who)).set('X-Playa-Id', scope.playaId);
  const settings = { whatsapp: true, qr: true, print: true, paperWidth: 58 };
  const reg = await ds.getRepository(Registration).save({ playaId: b.playaId, description: 'Receipt test', price: 0,
    licensePlateOriginal: 'ABC123', vehicleType: 'AUTO', entryDay: '2026-09-23', entryTime: '10:00:00' });
  const path = `/tickets/registrations/${reg.id}/receipt`;
  await http('post', path).send({ kind: 'ENTRY' }).expect(400);
  await http('patch', '/tickets/schedule-settings').send({ receiptDelivery: settings }).expect(200);
  const other = await http('get', '/tickets/schedule-settings', adminA, a).expect(200);
  assert.equal(other.body.receiptDelivery.whatsapp, false);
  await http('patch', '/tickets/schedule-settings').send({ receiptDelivery: { ...settings, qr: 'yes' } }).expect(400);
  await http('patch', '/tickets/schedule-settings').send({ receiptDelivery: { ...settings, paperWidth: 10 } }).expect(400);
  await http('post', path).send({ kind: 'EXIT' }).expect(400);
  const operator = await ds.getRepository(User).save({ username: 'receiptOperator', email: 'receipt@example.test', firstName: 'Receipt', lastName: 'Operator', role: 'USER', empresaId: b.empresaId });
  await ds.getRepository(load('tenancy/entities/usuario-playa.entity', 'UsuarioPlaya')).save({ usuarioId: operator.id, playaId: b.playaId, rolPlaya: 'OPERADOR' });
  await http('patch', '/tickets/schedule-settings', operator).send({ receiptDelivery: settings }).expect(403);
  // El teléfono de contacto que la plataforma cargó en la empresa va en el comprobante; lo lee el operador de la playa.
  await ds.getRepository(Empresa).update(b.empresaId, { contactoTelefono: '341 555-1234' });
  // El texto del pie (el horario, por ejemplo) lo escribe el administrador; se guarda prolijo.
  const horario = 'Lunes a jueves de 8:30 a 0:00\n\nViernes y sábado de 8:30 a 2:30';
  await http('patch', '/tickets/schedule-settings').send({ receiptDelivery: { ...settings, note: '  Lunes a jueves  de 8:30 a 0:00 \r\n\r\n\r\n\tViernes y sábado de 8:30 a 2:30 ' } }).expect(200);
  assert.equal((await http('get', '/tickets/schedule-settings').expect(200)).body.receiptDelivery.note, horario);
  // Guardar solo los medios (una pantalla anterior) no lo borra.
  await http('patch', '/tickets/schedule-settings').send({ receiptDelivery: settings }).expect(200);
  assert.equal((await http('get', '/tickets/schedule-settings').expect(200)).body.receiptDelivery.note, horario);
  const renglones = await http('patch', '/tickets/schedule-settings').send({ receiptDelivery: { ...settings, note: '1\n2\n3\n4\n5\n6\n7' } }).expect(400);
  assert.equal(renglones.body.code, 'TEXTO_COMPROBANTE_LARGO');
  await http('patch', '/tickets/schedule-settings').send({ receiptDelivery: { ...settings, note: 'x'.repeat(301) } }).expect(400);
  await http('patch', '/tickets/schedule-settings').send({ receiptDelivery: { ...settings, note: 15 } }).expect(400);
  assert.equal((await http('get', '/tickets/schedule-settings').expect(200)).body.receiptDelivery.note, horario);
  const issued = await Promise.all([1, 2].map(() => http('post', path, operator).send({ kind: 'ENTRY' }).expect(201)));
  assert.equal(issued[0].body.token, issued[1].body.token);
  assert.match(issued[0].body.token, /^[a-f0-9]{64}$/);
  const entryUrl = '/public/parking-receipts/' + issued[0].body.token;
  const entry = await request(app.getHttpServer()).get(entryUrl).expect(200);
  assert.equal(entry.body.plate, 'ABC123');
  assert.equal(entry.body.contactPhone, '341 555-1234');
  assert.equal(entry.body.note, horario);
  assert.equal(entry.body.total, null);
  assert.equal(entry.body.playaId, undefined);
  assert.equal(entry.body.registrationId, undefined);
  assert.equal(entry.headers['cache-control'], 'no-store');
  await http('patch', '/tickets/schedule-settings', adminA, a).send({ receiptDelivery: settings }).expect(200);
  await http('post', path, adminA, a).send({ kind: 'ENTRY' }).expect(404);
  const Receipt = load('tickets/entities/parking-receipt.entity', 'ParkingReceipt');
  assert.equal(await scoped(a, () => ds.getRepository(Receipt).count()), 0);
  await ds.getRepository(Registration).update(reg.id, { departureDay: '2026-09-23', departureTime: '11:00:00', price: 2500 });
  await ds.getRepository(Movimiento).save([
    { playaId: b.playaId, ticketRegistration: { id: reg.id }, usuario: { id: adminB.id }, monto: 700, tipo: 'ANTICIPO', metodo: 'CASH' },
    { playaId: b.playaId, ticketRegistration: { id: reg.id }, usuario: { id: adminB.id }, monto: 1800, tipo: 'SALDO', metodo: 'TRANSFER' },
    { playaId: b.playaId, ticketRegistration: { id: reg.id }, usuario: { id: adminB.id }, monto: -200, tipo: 'AJUSTE', metodo: 'CASH' },
    { playaId: b.playaId, ticketRegistration: { id: reg.id }, usuario: { id: adminB.id }, monto: 200, tipo: 'CORTESIA', metodo: 'CASH' },
  ]);
  // Sin teléfono cargado no va; el comprobante ya emitido conserva el que tenía (se congela al emitirse).
  await ds.getRepository(Empresa).update(b.empresaId, { contactoTelefono: null });
  // Lo mismo con el texto del pie: vaciarlo no lo saca del comprobante de entrada ya entregado.
  await http('patch', '/tickets/schedule-settings').send({ receiptDelivery: { ...settings, note: ' \n ' } }).expect(200);
  assert.deepEqual((await http('get', '/tickets/schedule-settings').expect(200)).body.receiptDelivery, settings);
  const exit = await http('post', path).send({ kind: 'EXIT' }).expect(201);
  assert.equal(exit.body.snapshot.contactPhone, null);
  assert.equal(exit.body.snapshot.note, null);
  assert.equal((await request(app.getHttpServer()).get(entryUrl).expect(200)).body.contactPhone, '341 555-1234');
  assert.notEqual(exit.body.token, issued[0].body.token);
  assert.equal(exit.body.snapshot.total, 2500);
  assert.equal(exit.body.snapshot.collected, 2300);
  assert.deepEqual((await request(app.getHttpServer()).get(entryUrl).expect(200)).body, entry.body);
  await request(app.getHttpServer()).get('/public/parking-receipts/' + '0'.repeat(64)).expect(404);
  await request(app.getHttpServer()).get('/public/parking-receipts/' + reg.id).expect(404);
  const daily = await ds.getRepository(RegistrationDay).save({ playaId: b.playaId, description: 'Daily receipt', price: 5000, paid: true, vehicleType: 'AUTO', vehiclePlateCustomer: 'DAY123', dateNow: '2026-09-23', ticketTimeType: 'DIA', days: 1, retired: false });
  const dailyPath = `/tickets/registrations/${daily.id}/receipt`;
  const dailyEntry = await http('post', dailyPath).send({ kind: 'ENTRY' }).expect(201);
  assert.equal(dailyEntry.body.snapshot.plate, 'DAY123');
  await http('post', dailyPath).send({ kind: 'EXIT' }).expect(400);
  await ds.getRepository(RegistrationDay).update(daily.id, { retired: true, retiredAt: new Date('2026-09-23T18:00:00Z') });
  const dailyExit = await http('post', dailyPath).send({ kind: 'EXIT' }).expect(201);
  assert.equal(dailyExit.body.snapshot.departureTime, '15:00:00');
  assert.equal(dailyExit.body.snapshot.collected, 5000);
  await http('patch', '/tickets/schedule-settings').send({ receiptDelivery: { ...settings, whatsapp: false, qr: false, print: false } }).expect(200);
  await http('post', path).send({ kind: 'EXIT' }).expect(400);
  await request(app.getHttpServer()).get(entryUrl).expect(200);
});

test('estadía cargada por error: solo el administrador de su playa la elimina, sin cobros, y su comprobante deja de abrir', async () => {
  const http = (method, route, who = adminB, scope = b) => request(app.getHttpServer())[method](route)
    .set('Authorization', 'Bearer ' + token(who)).set('X-Playa-Id', scope.playaId);
  await http('patch', '/tickets/schedule-settings').send({ receiptDelivery: { whatsapp: true, qr: true, print: true, paperWidth: 58 } }).expect(200);
  const nueva = (patente) => ds.getRepository(Registration).save({ playaId: b.playaId, description: 'Por error', price: 0,
    licensePlateOriginal: patente, vehicleType: 'AUTO', entryDay: '2026-10-13', entryTime: '10:00:00' });
  const porError = await nueva('ERR123');
  const recibo = await http('post', `/tickets/registrations/${porError.id}/receipt`).send({ kind: 'ENTRY' }).expect(201);
  await request(app.getHttpServer()).get('/public/parking-receipts/' + recibo.body.token).expect(200);

  // Entró el 13/10 a las 10:00 (13:00 UTC) y se cargó a las 13:05 UTC. Los turnos guardan cuántos había adentro.
  await ds.query(`UPDATE ticket_registrations SET "createdAt" = '2026-10-13T13:05:00Z' WHERE id = $1`, [porError.id]);
  const Turno = load('turnos/entities/turno.entity', 'Turno');
  const turno = (playaId, usuario, datos) => ds.getRepository(Turno).save({ playaId, usuarioApertura: { id: usuario.id }, fondoInicial: 0, ...datos });
  const antes = await turno(b.playaId, adminB, { fechaApertura: new Date('2026-10-13T12:00:00Z'), vehiculosInicio: 5, fechaCierre: new Date('2026-10-13T20:00:00Z'), vehiculosFin: 7, estado: 'CERRADO' });
  const despues = await turno(b.playaId, adminB, { fechaApertura: new Date('2026-10-13T20:00:00Z'), vehiculosInicio: 7, estado: 'CERRADO' });
  const sinCargar = await turno(b.playaId, adminB, { fechaApertura: new Date('2026-10-13T13:02:00Z'), vehiculosInicio: 4, fechaCierre: new Date('2026-10-13T13:03:00Z'), vehiculosFin: 4, estado: 'CERRADO' });
  const otraPlaya = await turno(a.playaId, adminA, { fechaApertura: new Date('2026-10-13T20:00:00Z'), vehiculosInicio: 3, estado: 'CERRADO' });

  const operador = await ds.getRepository(User).save({ username: 'deleteOperator', email: 'delete-op@example.test', firstName: 'Delete', lastName: 'Operator', role: 'USER', empresaId: b.empresaId });
  await ds.getRepository(load('tenancy/entities/usuario-playa.entity', 'UsuarioPlaya')).save({ usuarioId: operador.id, playaId: b.playaId, rolPlaya: 'OPERADOR' });
  await http('delete', `/tickets/registrations/${porError.id}`, operador).expect(403);
  await http('delete', `/tickets/registrations/${porError.id}`, adminA, a).expect(404);

  const borrada = await http('delete', `/tickets/registrations/${porError.id}`).expect(200);
  assert.equal(borrada.body.patente, 'ERR123');
  assert.equal(await ds.getRepository(Registration).findOneBy({ id: porError.id }), null);
  await request(app.getHttpServer()).get('/public/parking-receipts/' + recibo.body.token).expect(404);
  // Los turnos que la contaban dejan de contarla; los demás no cambian.
  const leer = async (t) => ds.getRepository(Turno).findOneBy({ id: t.id });
  assert.deepEqual([(await leer(antes)).vehiculosInicio, (await leer(antes)).vehiculosFin], [5, 6], 'abrió antes de que entrara: «Recibidos» no cambia, «Quedan dentro» baja');
  assert.equal((await leer(despues)).vehiculosInicio, 6, '«Recibidos» baja de 7 a 6');
  assert.deepEqual([(await leer(sinCargar)).vehiculosInicio, (await leer(sinCargar)).vehiculosFin], [4, 4], 'todavía no estaba cargada: no la contaba');
  assert.equal((await leer(otraPlaya)).vehiculosInicio, 3, 'otra playa no se toca');

  const cobrada = await nueva('COB123');
  await ds.getRepository(Movimiento).save({ playaId: b.playaId, ticketRegistration: { id: cobrada.id }, usuario: { id: adminB.id }, monto: 500, tipo: 'ANTICIPO', metodo: 'CASH' });
  const rechazo = await http('delete', `/tickets/registrations/${cobrada.id}`).expect(400);
  assert.equal(rechazo.body.code, 'ESTADIA_CON_COBROS');
  assert.ok(await ds.getRepository(Registration).findOneBy({ id: cobrada.id }));
});

test('telefono: primera entrada figura en frecuentes, normaliza, recupera contacto y no lo publica', async () => {
  const http = (method, route) => request(app.getHttpServer())[method](route)
    .set('Authorization', 'Bearer ' + token(adminB)).set('X-Playa-Id', b.playaId);
  await http('post', '/tickets/registrations/by-plate').send({ licensePlate: 'PHONE1', vehicleType: 'AUTO', phoneCustomer: 'not a phone' }).expect(400);
  const entry = await http('post', '/tickets/registrations/by-plate').send({ licensePlate: 'PHONE1', vehicleType: 'AUTO', phoneCustomer: '+54 9 (11) 1234-5678' }).expect(201);
  assert.equal(entry.body.phoneCustomer, '5491112345678');
  let customers = (await http('get', '/tickets/registrations/frequent?minVisits=2').expect(200)).body.data;
  const contact = customers.find(row => row.licensePlateNormalized === 'PHONE1');
  assert.ok(contact);
  assert.equal(contact.visits, 1);
  assert.equal(contact.phoneCustomer, '5491112345678');
  assert.equal(contact.medianDurationMinutes, null);
  const other = await scoped(a, () => app.get(TicketsService).getFrequentCustomers({ minVisits: 2 }));
  assert.ok(!other.some(row => row.licensePlateNormalized === 'PHONE1'));
  await http('patch', '/tickets/schedule-settings').send({ receiptDelivery: { whatsapp: true, qr: false, print: false, paperWidth: 80 } }).expect(200);
  const receipt = await http('post', `/tickets/registrations/${entry.body.id}/receipt`).send({ kind: 'ENTRY' }).expect(201);
  assert.equal(receipt.body.phoneCustomer, '5491112345678');
  const publicReceipt = await request(app.getHttpServer()).get('/public/parking-receipts/' + receipt.body.token).expect(200);
  assert.equal(publicReceipt.body.phoneCustomer, undefined);
  assert.ok(!JSON.stringify(publicReceipt.body).includes('5491112345678'));
  await ds.getRepository(Registration).update(entry.body.id, { departureDay: '2026-09-23', departureTime: '15:00:00' });
  await http('post', '/tickets/registrations/by-plate').send({ licensePlate: 'PHONE1', vehicleType: 'AUTO', phoneCustomer: '+54 9 11 1111 1111' }).expect(201);
  customers = (await http('get', '/tickets/registrations/frequent?minVisits=2').expect(200)).body.data;
  assert.equal(customers.find(row => row.licensePlateNormalized === 'PHONE1').phoneCustomer, '5491111111111');
});

test('configuracion: turnos desactivados permiten caja diaria y bloquean aperturas sin afectar otra playa', async () => {
  const service = app.get(TicketsService);
  const shifts = app.get(TurnosService);
  await scoped(a, async () => service.updateSchedule({ shiftsEnabled: true }));
  await scoped(b, async () => {
    await service.updateSchedule({ shiftsEnabled: false });
    assert.equal((await service.getSchedule()).shiftsEnabled, false);
    await assert.rejects(shifts.open(b.userId, { fondoInicial: 0 }), /desactivados/);
    await app.get(BoxListsService).createBox({ date: '2026-09-24', totalPrice: 150 });
    await service.updateSchedule({ shiftsEnabled: true });
    const shift = await shifts.open(b.userId, { fondoInicial: 100 });
    await assert.rejects(service.updateSchedule({ shiftsEnabled: false }), /Cerrá todos los turnos/);
    await shifts.close(shift.id, b.userId, { efectivoContado: 100, efectivoEsperado: 100, efectivoParaSiguiente: 100 }, 'ADMIN');
    await service.updateSchedule({ shiftsEnabled: false });
    // Hay historial v2, pero al desactivar no debe exigirse abrir otro turno.
    await app.get(BoxListsService).createBox({ date: '2026-09-24', totalPrice: 250 });
    const preserved = await ds.getRepository(Turno).findOneByOrFail({ id: shift.id });
    assert.equal(preserved.efectivoParaSiguiente, 100);
    assert.equal(preserved.estado, 'CERRADO');
  });
  await scoped(a, async () => assert.equal((await service.getSchedule()).shiftsEnabled, true));
});

test('offline: múltiples dispositivos, conflictos y cobro idempotente con horario original', async () => {
  const offline = app.get(load('tickets/offline.service', 'OfflineService'));
  const uuid = require('node:crypto').randomUUID;
  const deviceId = uuid();
  let session, entryOp;
  await scoped({ ...b, role: 'ADMIN' }, async () => {
    await app.get(TicketsService).updateSchedule({ shiftsEnabled: false });
    session = await offline.prepare(deviceId);
    const otherDevice = uuid();
    const otherSession = await offline.prepare(otherDevice);
    assert.notEqual(session.sessionId, otherSession.sessionId);
    const unchanged = await offline.prepare(deviceId, true, session.sessionId);
    assert.equal(unchanged.unchanged, true);
    assert.equal(unchanged.sessionId, session.sessionId);
    assert.equal(unchanged.vehicles, undefined);
    const renewDevice = uuid();
    const old = await offline.prepare(renewDevice);
    await ds.getRepository(load('tickets/entities/offline-session.entity', 'OfflineSession')).update(old.sessionId, { expiresAt: new Date(Date.now() + 22 * 3600000) });
    const renewed = await offline.prepare(renewDevice, true, old.sessionId);
    assert.notEqual(renewed.unchanged, true);
    assert.notEqual(renewed.sessionId, old.sessionId);
    const now = Math.floor(Date.now() / 1000) * 1000;
    entryOp = { deviceId, sessionId: session.sessionId, id: uuid(), registrationId: uuid(), kind: 'ENTRY', occurredAt: new Date(now - 60000).toISOString(), plate: 'OFF123', vehicleType: 'AUTO' };
    await offline.synchronize(entryOp);
    await offline.synchronize(entryOp);
    await assert.rejects(offline.synchronize({ ...entryOp, id: uuid(), registrationId: uuid(), deviceId: otherDevice, sessionId: otherSession.sessionId }), /ingreso activo/);
    const refreshed = await offline.prepare(otherDevice, true, otherSession.sessionId);
    assert.notEqual(refreshed.unchanged, true);
    assert.notEqual(refreshed.sessionId, otherSession.sessionId);
    assert.ok(refreshed.vehicles.some(v => v.id === entryOp.registrationId));
    assert.equal((await offline.prepare(otherDevice, true, refreshed.sessionId)).unchanged, true);
    assert.equal(await ds.getRepository(Registration).countBy({ id: entryOp.registrationId }), 1);
    await assert.rejects(offline.synchronize({ ...entryOp, plate: 'DIFFERENT' }), /otros datos/);
    const expected = load('tickets/pricing/stay-pricing', 'calculateStayPrice')(session.pricing, 'AUTO', new Date(entryOp.occurredAt), new Date(now));
    const exit = { deviceId, sessionId: session.sessionId, id: uuid(), registrationId: entryOp.registrationId, kind: 'EXIT', occurredAt: new Date(now).toISOString(), expectedPrice: expected.price, expectedCollected: 0, method: 'CASH' };
    await assert.rejects(offline.synchronize({ ...exit, expectedPrice: expected.price + 1 }), /importe/);
    await Promise.all([offline.synchronize(exit), offline.synchronize(exit)]);
    const rows = await ds.getRepository(Movimiento).find({ where: { ticketRegistration: { id: entryOp.registrationId } } });
    assert.equal(rows.length, expected.price > 0 ? 1 : 0);
    const saved = await ds.getRepository(Registration).findOneByOrFail({ id: entryOp.registrationId });
    assert.equal(saved.departureTime, dayjs(now).tz('America/Argentina/Buenos_Aires').format('HH:mm:ss'));
    await assert.rejects(offline.synchronize({ ...exit, id: uuid() }), /Otro operador/);
    await assert.rejects(offline.synchronize({ ...exit, id: uuid(), deviceId: otherDevice, sessionId: refreshed.sessionId }), /Otro operador/);
    await offline.finish({ sessionId: session.sessionId, deviceId });
  });
  await scoped({ ...a, role: 'ADMIN' }, async () => assert.rejects(offline.synchronize(entryOp), /otro usuario/));
});

test('login limita intentos repetidos', async () => {
  for (let i = 0; i < 15; i++) await request(app.getHttpServer()).post('/auth/login').send({ identifier: 'limit@example.test', password: 'wrong-password' }).expect(401);
  await request(app.getHttpServer()).post('/auth/login').send({ identifier: 'limit@example.test', password: 'wrong-password' }).expect(429);
});

test('sockets autenticados: eventos solo a su playa y revocación de acceso efectiva', async () => {
  const { io } = require('socket.io-client');
  const gateway = app.get(load('tickets/register-gateway', 'TicketGateway'));
  const url = await app.getUrl();
  const connections = [];
  const connect = async (who, scope) => {
    const socket = io(url, {
      transports: ['websocket'],
      auth: { token: token(who), playaId: scope.playaId },
      reconnection: false,
    });
    connections.push(socket);
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('connect_error', reject);
    });
    for (let i = 0; i < 100; i++) {
      if (
        gateway.server.sockets.adapter.rooms
          .get(`playa:${scope.playaId}`)
          ?.has(socket.id)
      )
        return socket;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw Error('Socket did not join its authenticated room');
  };
  try {
    const sa = await connect(adminA, a),
      sb = await connect(adminB, b);
    const receivedA = [],
      receivedB = [];
    sa.on('new-registration', (d) => receivedA.push(d));
    sb.on('new-registration', (d) => receivedB.push(d));
    await scoped(a, () => gateway.emitNewRegistration({ id: 'only-A' }));
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(receivedA, [{ id: 'only-A' }]);
    assert.deepEqual(receivedB, []);
    await ds.getRepository(User).softDelete(adminA.id);
    await scoped(a, () => gateway.emitNewRegistration({ id: 'not-delivered' }));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sa.connected, false);
    assert.equal(receivedA.length, 1);
  } finally {
    connections.forEach((s) => s.disconnect());
  }
});

test('empresa suspendida: entra, ve su plan y saca autos; no registra entradas ni configura. De baja no entra', async () => {
  const empresa = await ds.getRepository(Empresa).save({ nombre: 'Empresa suspendida' });
  const playa = await ds.getRepository(Playa).save({ nombre: 'S1', empresaId: empresa.id });
  const admin = await ds.getRepository(User).save({ username: 'adminSusp', email: 'susp@example.test', firstName: 'S', lastName: 'Admin', role: 'ADMIN', empresaId: empresa.id });
  await ds.query(`INSERT INTO suscripciones ("empresaId", "pruebaHasta", "motivoSuspension", "suspendidaEl") VALUES ($1, CURRENT_DATE - 20, 'FALTA_DE_PAGO', now())`, [empresa.id]);
  await ds.getRepository(Empresa).update(empresa.id, { estado: 'SUSPENDIDA' });
  const http = (method, route) => request(app.getHttpServer())[method](route).set('Authorization', 'Bearer ' + token(admin)).set('X-Playa-Id', playa.id);

  const contexto = await http('get', '/tenant/context').expect(200);
  assert.equal(contexto.body.cuenta.estado, 'SUSPENDIDA');
  assert.equal(contexto.body.cuenta.motivoSuspension, 'FALTA_DE_PAGO');
  // El aviso del menú dice el importe sin abrir Mi plan (acá no tiene plan: 0).
  assert.equal(contexto.body.cuenta.aPagar, 0);
  const plan = await http('get', '/mi-plan').expect(200);
  assert.equal(plan.body.cuenta.estado, 'SUSPENDIDA');
  assert.equal(plan.body.mercadoPago, false, 'sin token de la plataforma no se ofrece MercadoPago');
  // Puede pagar para volver (acá no tiene nada que pagar: no tiene plan), pero no activar el
  // débito automático con deuda.
  const pagar = await http('post', '/mi-plan/pagar').send({}).expect(400);
  assert.match(pagar.body.message, /nada para pagar/);
  await http('post', '/mi-plan/verificar').send({}).expect(201);
  const debito = await http('post', '/mi-plan/debito').send({ email: 'susp@example.test' }).expect(403);
  assert.equal(debito.body.code, 'EMPRESA_SUSPENDIDA');
  await http('get', '/tickets/registrations/active/search?q=AB1').expect(200);
  const entrada = await http('post', '/tickets/registrations/by-plate').send({ licensePlate: 'AB123CD', vehicleType: 'AUTO' }).expect(403);
  assert.equal(entrada.body.code, 'EMPRESA_SUSPENDIDA');
  const config = await http('patch', '/TICKETS/schedule-settings/').send({}).expect(403);
  assert.equal(config.body.code, 'EMPRESA_SUSPENDIDA');
  // El rol de la empresa solo lee su cuenta: no puede cambiar su vencimiento.
  await assert.rejects(
    scoped({ empresaId: empresa.id, playaId: playa.id, userId: admin.id }, () => ds.query(`UPDATE suscripciones SET "pagadoHasta" = CURRENT_DATE + 365`)),
    /permission denied/,
  );

  await ds.getRepository(Empresa).update(empresa.id, { estado: 'BAJA' });
  await http('get', '/tenant/context').expect(403);
});

test('reconocimiento de patentes: cada playa con su token, cifrado, cargado solo por el super admin', async () => {
  const VALIDO = 'tokenvalidoA1abcdefghij1234';
  const fetchReal = globalThis.fetch;
  const claveReal = process.env.MERCADOPAGO_TOKEN_KEY;
  const lecturas = [];
  process.env.MERCADOPAGO_TOKEN_KEY = 'b'.repeat(64);
  globalThis.fetch = async (url, init) => {
    const destino = String(url);
    if (!destino.startsWith('https://api.platerecognizer.com/')) return fetchReal(url, init);
    if (init.headers.Authorization !== 'Token ' + VALIDO) return Response.json({ detail: 'Invalid token.' }, { status: 403 });
    if (destino.endsWith('/statistics/')) return Response.json({ total_calls: 2500, usage: { calls: 40, resets_on: '2026-10-24T00:00:00Z' } });
    lecturas.push(init.body.get('regions'));
    return Response.json({ results: [{ plate: 'ab123cd', score: 0.93 }] });
  };
  // adminA ya fue dado de baja por un test anterior: la empresa A necesita un administrador vigente.
  const admin = await ds.getRepository(User).save({ username: 'adminPatentes', email: 'patentes@example.test', firstName: 'P', lastName: 'Admin', role: 'ADMIN', empresaId: a.empresaId });
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(32)]);
  const escanear = (playaId) =>
    request(app.getHttpServer())
      .post('/plate-recognition/scan')
      .set('Authorization', 'Bearer ' + token(admin))
      .set('X-Playa-Id', playaId)
      .attach('image', jpeg, { filename: 'patente.jpg', contentType: 'image/jpeg' });
  const filas = (scope) => scoped(scope, () => ds.query('SELECT "playaId" FROM plate_recognizer_cuentas'));

  try {
    // Sin token no hay reconocimiento: ninguna key de la plataforma lo reemplaza.
    const sinPlan = await escanear(a.playaId).expect(403);
    assert.equal(sinPlan.body.code, 'PATENTES_SIN_PLAN');

    await call('put', `playas/${a.playaId}/patentes`, admin).send({ token: VALIDO }).expect(403);
    const invalido = await call('put', `playas/${a.playaId}/patentes`).send({ token: 'tokenajeno0000000000000' }).expect(400);
    assert.equal(invalido.body.code, 'PLATE_RECOGNIZER_TOKEN_INVALIDO');
    assert.equal((await ds.query('SELECT count(*)::int AS n FROM plate_recognizer_cuentas'))[0].n, 0);

    // Se acepta pegado con el prefijo de la documentación de Plate Recognizer.
    const cargado = await call('put', `playas/${a.playaId}/patentes`).send({ token: 'Token ' + VALIDO }).expect(200);
    assert.deepEqual(cargado.body.uso, { usadas: 40, total: 2500, restantes: 2460, seRenueva: '2026-10-24T00:00:00Z' });
    const [guardado] = await ds.query('SELECT token, "terminaEn" FROM plate_recognizer_cuentas WHERE "playaId" = $1', [a.playaId]);
    assert.ok(!guardado.token.includes(VALIDO));
    assert.equal(guardado.terminaEn, VALIDO.slice(-4));
    const [auditoria] = await ds.query(`SELECT accion FROM audit_log WHERE "playaId" = $1 AND accion LIKE 'PLAYA_PATENTES%'`, [a.playaId]);
    assert.equal(auditoria.accion, 'PLAYA_PATENTES_CONFIGURADA');

    const consumo = await call('get', `empresas/${a.empresaId}/patentes`).expect(200);
    assert.deepEqual(consumo.body.map((p) => [p.nombre, p.configurado, p.uso?.restantes]), [['A1', true, 2460], ['A2', false, undefined]]);
    assert.ok(!JSON.stringify(consumo.body).includes(VALIDO));

    // El rol operativo solo lee la fila de su playa y no puede escribir ninguna.
    assert.deepEqual(await filas(a), [{ playaId: a.playaId }]);
    assert.deepEqual(await filas(a2), []);
    assert.deepEqual(await filas(b), []);
    await assert.rejects(scoped(a, () => ds.query('DELETE FROM plate_recognizer_cuentas')), /permission denied/);

    const contexto = await request(app.getHttpServer()).get('/tenant/context').set('Authorization', 'Bearer ' + token(admin)).expect(200);
    assert.deepEqual(contexto.body.playas.map((p) => [p.nombre, p.reconocimientoPatentes]), [['A1', true], ['A2', false]]);

    const leida = await escanear(a.playaId).expect(201);
    assert.deepEqual(leida.body, { plate: 'AB123CD', score: 0.93 });
    assert.deepEqual(lecturas, ['ar']);
    assert.equal((await escanear(a2.playaId).expect(403)).body.code, 'PATENTES_SIN_PLAN');

    await call('delete', `playas/${a.playaId}/patentes`).expect(200);
    assert.deepEqual(await filas(a), []);
    assert.equal((await escanear(a.playaId).expect(403)).body.code, 'PATENTES_SIN_PLAN');
  } finally {
    globalThis.fetch = fetchReal;
    if (claveReal === undefined) delete process.env.MERCADOPAGO_TOKEN_KEY;
    else process.env.MERCADOPAGO_TOKEN_KEY = claveReal;
  }
});


test('cajas: aislamiento de sesiones, referencias y configuración administrativa', async () => {
  const service = app.get(TurnosService);
  const Register = load('turnos/entities/cash-register.entity', 'CashRegister');
  const Session = load('turnos/entities/cash-session.entity', 'CashSession');
  const cashAdmin = await ds.getRepository(User).save({ username: 'cash-admin', email: 'cash-admin@test.local', firstName: 'Cash', lastName: 'Admin', role: 'ADMIN', empresaId: a.empresaId });
  const contextA = { ...a2, userId: cashAdmin.id, role: 'ADMIN' };
  const cajaA = await scoped(contextA, async () => {
    await app.get(TicketsService).updateSchedule({ shiftsEnabled: true, multipleShiftsEnabled: true });
    return (await service.getConfiguration()).cajas.find(c => c.principal);
  });
  const cajaB = await scoped(b, async () => (await service.getConfiguration()).cajas.find(c => c.principal));
  const shift = await scoped(contextA, () => service.open(cashAdmin.id, { cajaId: cajaA.id, fondoInicial: 1200 }));
  await scoped({ ...b, role: 'ADMIN' }, async () => {
    assert.equal(await ds.getRepository(Register).findOneBy({ id: cajaA.id }), null);
    assert.equal(await ds.getRepository(Session).findOneBy({ id: shift.cashSessionId }), null);
    const ctx = await service.getCashContext();
    assert.ok(ctx.cajas.every(c => c.playaId === b.playaId));
    await assert.rejects(service.saveCaja({ nombre: 'Ajena' }, cajaA.id), /no encontrada/);
    await assert.rejects(service.addCashMovement(shift.cashSessionId, b.userId, { tipo: 'RETIRO', importe: 100, efectivoEsperado: 1200, motivo: 'Ajena' }, 'ADMIN'), /cerrada/);
    await app.get(TicketsService).updateSchedule({ shiftsEnabled: true, multipleShiftsEnabled: true });
    await assert.rejects(service.open(b.userId, { cajaId: cajaA.id, fondoInicial: 0 }), /caja habilitada/);
    await assert.rejects(ds.getRepository(Session).save({ cajaId: cajaA.id, fondoInicial: 0 }), /Referencia fuera/);
    assert.ok((await service.getConfiguration()).cajas.some(c => c.id === cajaB.id));
  });
  const Payment = load('turnos/entities/turno-payment.entity', 'TurnoPayment');
  const payment = await scoped(contextA, () => ds.getRepository(Payment).save({ turnoId: shift.id, medio: 'ALIAS', amount: 2000, referencia: 'Scoped shift' }));
  assert.equal(payment.playaId, contextA.playaId);
  await scoped({ ...b, role: 'ADMIN' }, async () => {
    assert.equal(await ds.getRepository(Payment).findOneBy({ id: payment.id }), null);
    await assert.rejects(ds.getRepository(Payment).save({ turnoId: shift.id, medio: 'QR', amount: 1000, referencia: 'Foreign shift' }), /Referencia fuera/);
    await assert.rejects(ds.getRepository(Registration).save({ description: 'Ajena', entryDay: '2026-10-06', entryTime: '10:00:00', price: 0, exitTurnoId: shift.id }), /Referencia fuera/);
  });
  await scoped(contextA, () => service.close(shift.id, cashAdmin.id, { cerrarCaja: true, efectivoContado: 1200, efectivoEsperado: 1200, efectivoParaSiguiente: 1200 }, 'ADMIN'));
  const operator = await ds.getRepository(User).save({ username: 'cash-policy', email: 'cash-policy@test.local', firstName: 'Cash', lastName: 'Policy', role: 'USER', empresaId: b.empresaId });
  for (const [method, route] of [['get', '/turnos/configuracion'], ['post', '/turnos/cajas'], ['patch', '/turnos/cajas/' + cajaB.id], ['post', '/turnos/sesiones/' + shift.cashSessionId + '/movimientos']]) {
    await request(app.getHttpServer())[method](route).set('Authorization', 'Bearer ' + token(operator)).send({ nombre: 'No permitido' }).expect(403);
  }
  const visible = await request(app.getHttpServer()).get('/turnos/configuracion').set('Authorization', 'Bearer ' + token(adminB)).expect(200);
  assert.ok(visible.body.cajas.every(c => c.playaId === b.playaId));
});

test('verificación por alias: intentos y transferencias se leen en toda la empresa y solo los cambia su playa', async () => {
  const Intento = load('mercadopago/entities/cobro-transferencia.entity', 'CobroTransferencia');
  const Transferencia = load('mercadopago/entities/transferencia-recibida.entity', 'TransferenciaRecibida');
  const Adicional = load('saas/entities/empresa-adicional.entity', 'EmpresaAdicional');
  const estadia = (playaId, patente) => ds.getRepository(Registration).save({ playaId, description: 'Alias', price: 0,
    licensePlateOriginal: patente, vehicleType: 'AUTO', entryDay: '2026-10-06', entryTime: '10:00:00' });
  const regA1 = await estadia(a.playaId, 'ALI001');
  const regA2 = await estadia(a2.playaId, 'ALI002');
  const base = { mpUserId: '555', importe: 1000, moneda: 'ARS', estado: 'ESPERANDO', buscarDesde: new Date(), ventanaMinutos: 1, venceEl: new Date(Date.now() + 9e5) };
  const intentos = () => ds.getRepository(Intento);

  // Cada playa abre su intento con el rol limitado; la playa la pone la base.
  const iA1 = await scoped(a, () => intentos().save({ ...base, empresaId: a.empresaId, registrationId: regA1.id }));
  assert.equal(iA1.playaId, a.playaId);
  const iA2 = await scoped(a2, () => intentos().save({ ...base, empresaId: a.empresaId, registrationId: regA2.id }));
  // No para la estadía de otra playa (una sin intento abierto, para que el rechazo sea el de la
  // referencia y no el del índice único), ni a nombre de otra empresa.
  const regA2libre = await estadia(a2.playaId, 'ALI003');
  await assert.rejects(scoped(a, () => intentos().save({ ...base, empresaId: a.empresaId, registrationId: regA2libre.id })), /Referencia fuera/);
  await assert.rejects(scoped(b, () => intentos().save({ ...base, empresaId: a.empresaId, registrationId: regA1.id })));

  // Leer: la empresa ve los de todas sus playas (para decidir si una coincidencia es única); otra empresa, nada.
  assert.equal(await scoped(a, () => intentos().countBy({ mpUserId: '555' })), 2);
  assert.equal(await scoped(b, () => intentos().countBy({ mpUserId: '555' })), 0);
  // La migración de inquilinos valida el cliente y la playa incluso con escrituras directas.
  const clienteA = await ds.getRepository(Customer).save({ playaId: a.playaId, firstName: 'Alias propio', lastName: 'Fixture', customerType: 'RENTER', numberOfVehicles: 1 });
  const clienteB = await ds.getRepository(Customer).save({ playaId: a2.playaId, firstName: 'Alias ajeno', lastName: 'Fixture', customerType: 'RENTER', numberOfVehicles: 1 });
  const propietario = await ds.getRepository(Customer).save({ playaId: a.playaId, firstName: 'Propietario', lastName: 'Fixture', customerType: 'OWNER', numberOfVehicles: 1 });
  const deCliente = id => ({ ...base, empresaId: a.empresaId, registrationId: id, tipo: 'INQUILINO', detalle: { receiptIds: [], nota: 'Fixture' } });
  const propio = await scoped(a, () => intentos().save(deCliente(clienteA.id)));
  assert.equal(propio.playaId, a.playaId);
  assert.deepEqual(propio.detalle, { receiptIds: [], nota: 'Fixture' });
  await assert.rejects(scoped(a, () => intentos().save(deCliente(clienteB.id))), /Referencia fuera/);
  await assert.rejects(scoped(a, () => intentos().save(deCliente(propietario.id))), /Referencia fuera/);
  // Cambiar: solo su playa.
  assert.equal((await scoped(a, () => intentos().update({ id: iA2.id }, { estado: 'CANCELADO' }))).affected, 0);
  assert.equal((await intentos().findOneBy({ id: iA2.id })).estado, 'ESPERANDO');
  assert.equal((await scoped(a2, () => intentos().update({ id: iA2.id }, { estado: 'CANCELADO' }))).affected, 1);

  // Transferencias: de la cuenta (empresa). Cualquier playa de la empresa las ve; otra empresa no.
  const transferencias = () => ds.getRepository(Transferencia);
  const fila = (operacionId, empresaId = a.empresaId) => ({ empresaId, mpUserId: '555', operacionId, importe: 1000, moneda: 'ARS', estadoMp: 'approved', fechaOperacion: new Date() });
  await scoped(a, () => transferencias().insert(fila('op-1')));
  assert.equal(await scoped(a2, () => transferencias().countBy({ operacionId: 'op-1' })), 1);
  assert.equal(await scoped(b, () => transferencias().countBy({ operacionId: 'op-1' })), 0);
  await assert.rejects(scoped(b, () => transferencias().insert(fila('op-2'))), 'otra empresa no escribe en la cuenta de A');
  // La misma operación una sola vez, aunque la detecte otra playa.
  await assert.rejects(scoped(a2, () => transferencias().insert(fila('op-1'))));

  // Adicionales: la empresa los lee, no los escribe; otra empresa no los ve.
  await ds.getRepository(Adicional).save({ empresaId: a.empresaId, codigo: 'VERIFICACION_ALIAS', habilitado: true, precioMensual: 0 });
  assert.equal(await scoped(a, () => ds.getRepository(Adicional).countBy({ empresaId: a.empresaId })), 1);
  assert.equal(await scoped(b, () => ds.getRepository(Adicional).countBy({ empresaId: a.empresaId })), 0);
  await assert.rejects(scoped(a, () => ds.getRepository(Adicional).update({ empresaId: a.empresaId }, { habilitado: false })));
});

test('alias en abonos: coincidencia única cobra y sale; duplicados se eligen y una transferencia se consume una sola vez', async () => {
  const AliasService = load('mercadopago/verificacion-alias.service', 'VerificacionAliasService');
  const Cuenta = load('mercadopago/entities/cuenta-mercadopago.entity', 'CuentaMercadoPago');
  const Intento = load('mercadopago/entities/cobro-transferencia.entity', 'CobroTransferencia');
  const Transferencia = load('mercadopago/entities/transferencia-recibida.entity', 'TransferenciaRecibida');
  const Adicional = load('saas/entities/empresa-adicional.entity', 'EmpresaAdicional');
  const service = new AliasService(ds.getRepository(Cuenta), ds.getRepository(Intento), ds.getRepository(Transferencia), ds.getRepository(Adicional), {}, app.get(TicketsService), ds);
  const playa = await ds.getRepository(Playa).save({ empresaId: a.empresaId, nombre: 'Alias abonos' });
  const scope = { ...a, playaId: playa.id };
  const anterior = await ds.getRepository(Cuenta).findOneBy({ empresaId: a.empresaId });
  const cuenta = await ds.getRepository(Cuenta).save({ ...anterior, empresaId: a.empresaId, mpUserId: 'alias-abono-test', estado: 'ACTIVA', alias: 'alias.test', accessToken: 'fixture', refreshToken: 'fixture', expiraEl: new Date('2030-01-01') });
  const crear = (price, playaId = playa.id) => ds.getRepository(RegistrationDay).save({ playaId, description: 'Abono pendiente', vehicleType: 'AUTO', ticketTimeType: 'SEMANA', weeks: 1, price, paid: false, retired: false, dateNow: '2026-10-08' });
  let pagos = [];
  const originales = { habilitacion: service.habilitacion, leer: service.leer };
  service.habilitacion = async () => ({ ok: true, cuenta });
  service.leer = async () => ({ ok: true, consultadoEl: new Date(), pagos });
  const pago = (id, monto) => ({ id, collector_id: cuenta.mpUserId, transaction_amount: monto, currency_id: 'ARS', status: 'approved', payment_type_id: 'bank_transfer', point_of_interaction: { type: 'PSP_TRANSFER' }, date_created: new Date().toISOString(), payer: { first_name: 'Pagador', last_name: id, identification: { type: 'CUIT', number: '20123456789' } } });
  try {
    const ajeno = await crear(700, a2.playaId);
    await assert.rejects(scoped(scope, () => service.iniciar(ajeno.id, 'ABONO')), /no encontrado/);
    await assert.rejects(scoped(scope, () => ds.getRepository(Intento).save({ empresaId: a.empresaId, registrationId: ajeno.id, tipo: 'ABONO', mpUserId: cuenta.mpUserId, importe: 700, moneda: 'ARS', buscarDesde: new Date(), venceEl: new Date(Date.now() + 9e5) })), /Referencia fuera/);
    const unico = await crear(1100);
    pagos = [pago('abono-unico', 1100)];
    const confirmado = await scoped(scope, () => service.iniciar(unico.id, 'ABONO'));
    assert.equal(confirmado.estado, 'CONFIRMADO');
    assert.equal(confirmado.salidaRegistrada, true);
    assert.equal(confirmado.modo, 'AUTOMATICO_COINCIDENCIA_UNICA');
    const guardado = await ds.getRepository(RegistrationDay).findOne({ where: { id: unico.id }, relations: ['boxList'] });
    assert.equal(guardado.paid, true);
    assert.equal(guardado.retired, true);
    assert.equal(guardado.price, 1100);
    assert.equal(guardado.paymentMetodo, 'TRANSFER');
    assert.equal(guardado.boxList.totalPrice, 0);
    const planilla = await scoped(scope, () => app.get(BoxListsService).findOne(guardado.boxList.id));
    assert.equal(planilla.ticketRegistrationForDays.find(r => r.id === unico.id).medioPagoDetalle, 'Alias MP · transferencia');
    assert.equal(planilla.resumenCaja.efectivo, 0);
    assert.equal(planilla.resumenCaja.totalAntesComisiones, 1100);
    await assert.rejects(scoped(scope, () => service.iniciar(unico.id, 'ABONO')));
    const uno = await crear(2200), dos = await crear(2200);
    pagos = [];
    const i1 = await scoped(scope, () => service.iniciar(uno.id, 'ABONO'));
    const i2 = await scoped(scope, () => service.iniciar(dos.id, 'ABONO'));
    assert.equal((await scoped(scope, () => service.iniciar(uno.id, 'ABONO'))).id, i1.id);
    pagos = [pago('abono-compartido', 2200)];
    const revision = await scoped(scope, () => service.consultar(i1.id));
    assert.equal(revision.estado, 'REVISION');
    assert.equal(revision.motivoRevision, 'VARIOS_COBROS');
    assert.equal(revision.opciones[0].documento, 'CUIT 20123456789');
    await scoped(scope, () => service.consultar(i2.id));
    const resultados = await Promise.allSettled([scoped(scope, () => service.asignar(i1.id, 'abono-compartido')), scoped(scope, () => service.asignar(i2.id, 'abono-compartido'))]);
    assert.equal(resultados.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(await ds.getRepository(RegistrationDay).countBy({ playaId: playa.id, price: 2200, paid: true }), 1);
    assert.equal(await ds.getRepository(Transferencia).countBy({ mpUserId: cuenta.mpUserId, operacionId: 'abono-compartido', estado: 'USADA' }), 1);
    const pendiente = resultados[0].status === 'rejected' ? i1 : i2;
    assert.equal((await scoped(scope, () => service.consultar(pendiente.id))).opciones.length, 0);
    const manual = await crear(3300);
    pagos = [];
    const i3 = await scoped(scope, () => service.iniciar(manual.id, 'ABONO'));
    await scoped(scope, () => app.get(TicketsService).updateTicketStatus(manual.id, { paid: true, paymentMetodo: 'CASH', retired: true, efectivoRecibido: 3300 }, a.userId));
    pagos = [pago('abono-tardio', 3300)];
    assert.equal((await scoped(scope, () => service.consultar(i3.id))).estado, 'PAGADO_OTRO_MEDIO');
    assert.equal(await ds.getRepository(Transferencia).countBy({ operacionId: 'abono-tardio', estado: 'USADA' }), 0);
  } finally {
    Object.assign(service, originales);
    if (anterior) await ds.getRepository(Cuenta).save(anterior);
  }
});

test('cajas de MercadoPago por playa: las ve y las crea su empresa, otra empresa no', async () => {
  const Caja = load('mercadopago/entities/caja-mercadopago.entity', 'CajaMercadoPago');
  const caja = (empresaId, playaId) => ({ empresaId, playaId, mpUserId: '555', storeId: '1', externalStoreId: 'PLAYA1', posId: '2', externalPosId: 'CAJA' + playaId.slice(0, 8) });
  // El administrador crea la caja de cualquier playa de su empresa, aunque tenga otra activa.
  await scoped(a, () => ds.getRepository(Caja).insert(caja(a.empresaId, a2.playaId)));
  assert.equal(await scoped(a, () => ds.getRepository(Caja).countBy({ mpUserId: '555' })), 1);
  assert.equal(await scoped(b, () => ds.getRepository(Caja).countBy({ mpUserId: '555' })), 0);
  // Ni a nombre de otra empresa, ni para una playa que no es suya.
  await assert.rejects(scoped(b, () => ds.getRepository(Caja).insert(caja(a.empresaId, a.playaId))));
  await assert.rejects(scoped(a, () => ds.getRepository(Caja).insert(caja(a.empresaId, b.playaId))), /Referencia fuera/);
});

test('reconocimiento gratuito: sin token, la playa escanea con fast-alpr y nunca con Plate Recognizer', async () => {
  const fetchReal = globalThis.fetch;
  const llamadas = [];
  process.env.ALPR_URL = 'http://alpr.test:8000';
  process.env.ALPR_TOKEN = 'secreto-alpr';
  globalThis.fetch = async (url, init) => {
    const destino = String(url);
    if (destino.startsWith('https://api.platerecognizer.com/')) throw new Error('No debería consultar Plate Recognizer');
    if (!destino.startsWith('http://alpr.test:8000/')) return fetchReal(url, init);
    llamadas.push([destino, init.headers.Authorization]);
    return Response.json({ image_width: 1080, image_height: 1920, results: [{ plate: 'AD054JI', score: 0.99, box: { xmin: 300, ymin: 900, xmax: 780, ymax: 1040 } }] });
  };
  const admin = await ds.getRepository(User).save({ username: 'adminGratuito', email: 'gratuito@example.test', firstName: 'G', lastName: 'Admin', role: 'ADMIN', empresaId: a.empresaId });
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(32)]);
  try {
    const contexto = await request(app.getHttpServer()).get('/tenant/context').set('Authorization', 'Bearer ' + token(admin)).expect(200);
    assert.ok(contexto.body.playas.every((p) => p.reconocimientoPatentes === true));
    const consumo = await call('get', `empresas/${a.empresaId}/patentes`).expect(200);
    assert.ok(consumo.body.every((p) => p.configurado || p.gratuito === true));

    const leida = await request(app.getHttpServer())
      .post('/plate-recognition/scan')
      .set('Authorization', 'Bearer ' + token(admin))
      .set('X-Playa-Id', a2.playaId)
      .attach('image', jpeg, { filename: 'patente.jpg', contentType: 'image/jpeg' })
      .expect(201);
    assert.deepEqual(leida.body, { plate: 'AD054JI', score: 0.99 });
    assert.deepEqual(llamadas, [['http://alpr.test:8000/leer', 'Bearer secreto-alpr']]);
  } finally {
    globalThis.fetch = fetchReal;
    delete process.env.ALPR_URL;
    delete process.env.ALPR_TOKEN;
  }
});


test('cámara: el operador resuelve una patente exacta solo en su playa', async () => {
  const operator = await ds.getRepository(User).save({ username: 'scan-status', email: 'scan-status@test.local', firstName: 'Scan', lastName: 'Operator', role: 'USER', empresaId: b.empresaId });
  await ds.getRepository(load('tenancy/entities/usuario-playa.entity', 'UsuarioPlaya')).save({ usuarioId: operator.id, playaId: b.playaId, rolPlaya: 'OPERADOR' });
  const base = { description: 'Entrada de prueba de cámara', entryMode: 'PLATE', vehicleType: 'AUTO', entryDay: '2026-10-06', entryTime: '08:00:00', price: 0, noPlate: false, licensePlateOriginal: 'SCAN123', licensePlateNormalized: 'SCAN123' };
  await scoped(a, () => ds.getRepository(Registration).save({ ...base }));
  const own = await scoped(b, () => ds.getRepository(Registration).save({ ...base }));
  const route = '/tickets/registrations/plate-status/scan-123';
  const response = await request(app.getHttpServer()).get(route).set('Authorization', 'Bearer ' + token(operator)).set('X-Playa-Id', b.playaId).expect(200);
  assert.equal(response.body.plate, 'SCAN123');
  assert.deepEqual(response.body.hourly.map(r => r.id), [own.id]);
  assert.deepEqual(response.body.daily, []);
  await request(app.getHttpServer()).get(route).set('Authorization', 'Bearer ' + token(operator)).set('X-Playa-Id', a.playaId).expect(403);
});


test('frecuentes: la búsqueda filtra visitas y contactos por coincidencia real', async () => {
  const playa = await ds.getRepository(Playa).save({ nombre: 'Búsqueda de frecuentes', empresaId: b.empresaId });
  const scope = { ...b, playaId: playa.id };
  const save = (plate, name, phone = null, documento = null) => ds.getRepository(Registration).save({
    playaId: scope.playaId, description: 'Frequent search', price: 0, noPlate: false,
    licensePlateOriginal: plate, licensePlateNormalized: plate, vehicleType: 'AUTO',
    lastNameCustomer: name, phoneCustomer: phone, documentoCustomer: documento, entryDay: '2026-10-07', entryTime: '10:00:00',
  });
  await scoped(scope, async () => {
    for (const plate of ['AX246CD', 'ABC246', '246ABC']) {
      await save(plate, 'García');
      await save(plate, 'García');
    }
    await save('A246BCD', 'Pérez', '5491176543210');
    await save('AX999CD', 'Sin contacto'); // Una visita sin teléfono no es frecuente.
    // La playa gratuita pide DNI en vez de teléfono: con una visita ya se lo encuentra por DNI.
    await save('DN135EF', 'Rossi', null, '30123456');
  });
  const search = async (query, limit = 6) => (await request(app.getHttpServer())
    .get('/tickets/registrations/frequent')
    .query({ minVisits: 2, search: query, limit })
    .set('Authorization', 'Bearer ' + token(adminB)).set('X-Playa-Id', scope.playaId)
    .expect(200)).body;
  const plates = result => result.data.map(row => row.licensePlateNormalized).sort();
  assert.deepEqual(plates(await search('ASD')), []);
  assert.deepEqual(plates(await search('AX')), ['AX246CD']);
  assert.deepEqual(plates(await search('ax246cd')), ['AX246CD']);
  assert.deepEqual(plates(await search('abc')), ['246ABC', 'ABC246']);
  assert.deepEqual(plates(await search('a246')), ['A246BCD']);
  assert.deepEqual(plates(await search('garcía')), ['246ABC', 'ABC246', 'AX246CD']);
  assert.deepEqual(plates(await search('pére')), ['A246BCD']);
  assert.deepEqual(plates(await search('765432')), ['A246BCD']);
  const porDni = await search('3012345');
  assert.deepEqual(plates(porDni), ['DN135EF']);
  assert.equal(porDni.data[0].documentoCustomer, '30123456');
  // La planilla de vehículos también encuentra por DNI, escrito con o sin puntos.
  const planilla = async (q) => (await request(app.getHttpServer())
    .get('/tickets/registrations/planilla').query({ desde: '2026-10-07', hasta: '2026-10-07', q })
    .set('Authorization', 'Bearer ' + token(adminB)).set('X-Playa-Id', scope.playaId)
    .expect(200)).body.data.map(row => row.vehiculo);
  assert.deepEqual(await planilla('30.123.456'), ['DN135EF']);
  assert.deepEqual(await planilla('Rossi'), ['DN135EF']);
  assert.deepEqual(plates(await search('%')), []);
  assert.deepEqual(plates(await search('_')), []);
  const page = await search('garcía', 1);
  assert.equal(page.data.length, 1);
  assert.equal(page.meta.totalItems, 3);
  assert.equal((await search('ASD')).meta.totalItems, 0);
});

test('comisiones de caja: configuración aislada, vinculación y medios verificados', async () => {
  const adminA = await ds.getRepository(User).save({ username: 'fee-admin-a', email: 'fee-a@example.test', firstName: 'A', lastName: 'Admin', role: 'ADMIN', empresaId: a.empresaId });
  const adminB = await ds.getRepository(User).save({ username: 'fee-admin-b', email: 'fee-b@example.test', firstName: 'B', lastName: 'Admin', role: 'ADMIN', empresaId: b.empresaId });
  const api = (method, user, playaId) => request(app.getHttpServer())[method]('/box-lists/comisiones').set('Authorization', 'Bearer ' + token(user)).set('X-Playa-Id', playaId);
  // Las referencias se ofrecen para cargar; no se aplican sin configuración.
  const defaults = { qrSaldo: 0, qrDebito: 0, qrCredito: 0, aliasSaldo: 0, aliasDebito: 0, aliasCredito: 0 };
  const tasas = { ...defaults, qrSaldo: 0.968, qrDebito: 1.6335, qrCredito: 5.25, aliasCredito: 1 };
  const CuentaMp = load('mercadopago/entities/cuenta-mercadopago.entity', 'CuentaMercadoPago');
  const CobroMp = load('mercadopago/entities/cobro-mercadopago.entity', 'CobroMercadoPago');
  const Transferencia = load('mercadopago/entities/transferencia-recibida.entity', 'TransferenciaRecibida');
  // La suite anterior puede haber vinculado otra cuenta; el estado es propio de esta prueba.
  await ds.getRepository(CuentaMp).update({ empresaId: a.empresaId }, { estado: 'DESCONECTADA' });
  assert.equal((await api('get', adminA, a.playaId).expect(200)).body.conectada, false);
  await api('patch', adminA, a.playaId).send(tasas).expect(400);
  let cuenta = await ds.getRepository(CuentaMp).findOneBy({ empresaId: a.empresaId });
  cuenta = await ds.getRepository(CuentaMp).save({ ...cuenta, empresaId: a.empresaId, mpUserId: 'fees-test', estado: 'ACTIVA', accessToken: 'fixture', refreshToken: 'fixture', expiraEl: new Date('2030-01-01') });
  assert.deepEqual((await api('get', adminA, a.playaId).expect(200)).body.tasas, defaults);
  await api('patch', adminA, a.playaId).send(tasas).expect(200);
  assert.deepEqual((await api('get', adminA, a2.playaId).expect(200)).body.tasas, tasas);
  assert.deepEqual((await api('get', adminB, b.playaId).expect(200)).body.tasas, defaults);
  await api('patch', adminA, a.playaId).send({ ...tasas, qrDebito: 101 }).expect(400);
  await api('patch', adminA, a.playaId).send({ ...tasas, empresaId: b.empresaId }).expect(400);
  await api('patch', adminA, b.playaId).send(tasas).expect(403);
  const operator = await ds.getRepository(User).save({ username: 'fee-operator', email: 'fees@example.test', firstName: 'Fee', lastName: 'Operator', role: 'USER', empresaId: a.empresaId });
  await ds.getRepository(load('tenancy/entities/usuario-playa.entity', 'UsuarioPlaya')).save({ usuarioId: operator.id, playaId: a.playaId, rolPlaya: 'OPERADOR' });
  await api('patch', operator, a.playaId).send(tasas).expect(403);
  const date = '2026-10-07';
  const playa = await ds.getRepository(Playa).save({ nombre: 'Caja comisiones', empresaId: a.empresaId });
  const scope = { ...a, playaId: playa.id };
  let registration;
  await scoped(scope, async () => {
    const box = await ds.getRepository(Box).save({ date, boxNumber: 1, totalPrice: 3000 });
    registration = await ds.getRepository(Registration).save({ description: 'Comisiones', entryMode: 'PLATE', vehicleType: 'AUTO', entryDay: date, entryTime: '08:00:00', price: 10000, noPlate: false, licensePlateOriginal: 'COM123', licensePlateNormalized: 'COM123', boxList: { id: box.id } });
    await ds.getRepository(CobroMp).save({ registrationId: registration.id, tipo: 'HORA', monto: 10000, estado: 'ACREDITADO', mpPaymentId: 'fee-qr', paymentTypeId: 'credit_card', preferenceId: '', initPoint: '', expiraEl: new Date(), acreditadoEl: new Date() });
    await ds.getRepository(Transferencia).save({ empresaId: a.empresaId, mpUserId: cuenta.mpUserId, operacionId: 'fee-alias', registrationId: registration.id, usadaEnPlayaId: playa.id, importe: 2000, moneda: 'ARS', estadoMp: 'approved', estado: 'USADA', fechaOperacion: new Date(), paymentTypeId: 'credit_card' });
    for (const [metodo, monto, referencia] of [['MERCADOPAGO', 10000, 'MercadoPago fee-qr'], ['TRANSFER', 2000, 'Transferencia MercadoPago fee-alias'], ['TRANSFER', 5000, 'manual']]) {
      await ds.getRepository(Movimiento).save({ ticketRegistration: { id: registration.id }, monto, metodo, tipo: 'ANTICIPO', referencia, usuario: { id: adminA.id }, fechaHora: new Date(date + 'T12:00:00-03:00') });
    }
  });
  const leer = () => request(app.getHttpServer()).get('/box-lists/date/' + date).set('Authorization', 'Bearer ' + token(adminA)).set('X-Playa-Id', playa.id).expect(200);
  const result = (await leer()).body.data;
  assert.equal(result.totalPrice, 3000);
  assert.equal(result.resumenCaja.totalAntesComisiones, 20000);
  assert.equal(result.resumenCaja.comisionEstimada, 545);
  assert.equal(result.resumenCaja.totalNetoEstimado, 19455);
  assert.equal(result.resumenCaja.importePendienteComision, 0);
  assert.equal(result.resumenCaja.medios.find(m => m.metodo === 'TRANSFER').comision, 0);
  assert.equal(result.ticketMovements.find(m => m.referencia === 'MercadoPago fee-qr').medioPagoDetalle, 'QR · crédito');
  assert.deepEqual(result.ticketMovements.find(m => m.referencia === 'MercadoPago fee-qr').comisionPagoEstimada, { bruto: 10000, porcentaje: 5.25, comision: 525, neto: 9475, pendiente: false });
  assert.equal(result.ticketMovements.find(m => m.referencia === 'Transferencia MercadoPago fee-alias').medioPagoDetalle, 'Alias MP · crédito');
  assert.equal(result.ticketMovements.find(m => m.referencia === 'manual').medioPagoDetalle, undefined);
  assert.equal(result.ticketMovements.find(m => m.referencia === 'manual').comisionPagoEstimada, undefined);
  assert.equal((await scoped(scope, () => ds.getRepository(Registration).findOneBy({ id: registration.id }))).price, 10000);
  await ds.getRepository(CuentaMp).update(cuenta.id, { estado: 'DESCONECTADA' });
  assert.equal((await leer()).body.data.resumenCaja, undefined);
});


test('avisos automáticos: creación, búsqueda y lectura quedan aisladas por playa', async () => {
  const Note = load('notes/entities/note.entity', 'Note');
  const { publishAutomaticNote } = require('../dist/notes/automatic-note');
  const { NotesService } = require('../dist/notes/notes.service');
  const id = require('node:crypto').randomUUID();
  await scoped(a, () => ds.transaction(m => publishAutomaticNote(m, { sourceKey: `aislamiento:${id}`, origin: 'Cierre de turno', sourceType: 'TURNO', sourceId: id, description: 'Nota exclusiva de esta playa' })));
  const note = await scoped(a, () => ds.getRepository(Note).findOneBy({ sourceKey: `aislamiento:${id}` }));
  assert.equal(note.playaId, a.playaId);
  await scoped(b, async () => {
    assert.equal(await ds.getRepository(Note).findOneBy({ id: note.id }), null);
    const service = new NotesService(ds.getRepository(Note), ds.getRepository(User), { sendNotification: async () => {} });
    await assert.rejects(service.markRead(note.id, b.userId), /not found/);
    assert.ok(!(await service.unread(b.userId)).includes(note.id));
  });
});

test('correcciones: cada playa ve y corrige solo lo suyo, y no referencia estadías de otra', async () => {
  const Correccion = load('operaciones/entities/correccion.entity', 'Correccion');
  const { HistorialService } = require('../dist/operaciones/historial.service');
  const estadia = await scoped(a, () => ds.getRepository(Registration).save({ description: 'Corregida', price: 0,
    licensePlateOriginal: 'COR123', vehicleType: 'AUTO', entryDay: '2026-11-23', entryTime: '10:00:00' }));
  const fila = (extra) => ({ solicitudId: require('node:crypto').randomUUID(), tipo: 'OTRO', estado: 'PENDIENTE', registrationId: estadia.id,
    usuarioId: adminA.id, motivo: 'Otro error', detalle: 'Tarifa equivocada', ...extra });
  const propia = await scoped(a, () => ds.getRepository(Correccion).save(fila({})));
  const hoy = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Argentina/Buenos_Aires' });
  assert.equal(propia.playaId, a.playaId);
  await scoped(b, async () => {
    assert.equal(await ds.getRepository(Correccion).findOneBy({ id: propia.id }), null);
    assert.equal((await ds.query('SELECT count(*)::int AS n FROM correcciones WHERE id = $1', [propia.id]))[0].n, 0);
    // No puede colgar una corrección de una estadía de otra empresa ni tocar la ajena.
    await assert.rejects(ds.getRepository(Correccion).save(fila({ usuarioId: adminB.id })));
    const r = await ds.getRepository(Correccion).update(propia.id, { estado: 'RECHAZADA' });
    assert.equal(r.affected, 0);
    // El historial de la otra empresa no la muestra.
    const historial = await new HistorialService(ds).listar({ desde: hoy, tipo: 'CORRECCION' }, { page: 1, limit: 50 }, { usuarioId: adminB.id, rol: 'ADMIN' });
    assert.equal(historial.data.length, 0);
  });
  const suyo = await scoped(a, () => new HistorialService(ds).listar({ desde: hoy, tipo: 'CORRECCION' }, { page: 1, limit: 50 }, { usuarioId: adminA.id, rol: 'ADMIN' }));
  assert.deepEqual(suyo.data.map((x) => x.id), ['C:' + propia.id]);
  // Sin permiso para borrar: una corrección es constancia.
  await assert.rejects(scoped(a, () => ds.query('DELETE FROM correcciones WHERE id = $1', [propia.id])), /permission denied/);
});

test('avisos: filtros por estado, origen, período y autor, con conteos por estado', async () => {
  const Note = load('notes/entities/note.entity', 'Note');
  const { publishAutomaticNote } = require('../dist/notes/automatic-note');
  // Empresa propia: las pruebas anteriores dan de baja cuentas compartidas (adminA, en sockets).
  const empresa = await ds.getRepository(Empresa).save({ nombre: 'Empresa avisos' });
  const playa = await ds.getRepository(Playa).save({ nombre: 'N1', empresaId: empresa.id });
  const adminA = await ds.getRepository(User).save({ username: 'avisos-admin', email: 'avisos-admin@example.test', firstName: 'Ana', lastName: 'Admin', role: 'ADMIN', empresaId: empresa.id });
  const op = await ds.getRepository(User).save({ username: 'avisos-op', email: 'avisos-op@example.test', firstName: 'Omar', lastName: 'Operador', role: 'USER', empresaId: empresa.id });
  await ds.query(`INSERT INTO usuario_playas ("usuarioId","playaId","rolPlaya") VALUES ($1,$2,'OPERADOR')`, [op.id, playa.id]);
  const a = { empresaId: empresa.id, playaId: playa.id, userId: adminA.id };
  const marca = 'filtro' + require('node:crypto').randomUUID().slice(0, 8);
  const listar = (who, params = '') => request(app.getHttpServer()).get(`/notes?search=${marca}${params}`)
    .set('Authorization', 'Bearer ' + token(who)).set('X-Playa-Id', a.playaId);
  await request(app.getHttpServer()).post(`/notes/users/${op.id}`).set('Authorization', 'Bearer ' + token(op)).set('X-Playa-Id', a.playaId)
    .send({ description: `${marca} equipo` }).expect(201);
  const opScope = { ...a, userId: op.id };
  await scoped(opScope, () => ds.transaction(m => publishAutomaticNote(m, { sourceKey: `${marca}:t`, origin: 'Descuento de vehículo', sourceType: 'TICKET', sourceId: op.id, description: `${marca} ticket` })));
  await scoped(a, () => ds.transaction(m => publishAutomaticNote(m, { sourceKey: `${marca}:c`, origin: 'Retiro de caja', sourceType: 'CAJA', sourceId: op.id, description: `${marca} caja` })));
  await scoped(opScope, () => ds.getRepository(Note).save({ description: `${marca} viejo`, user: { id: op.id }, date: '2026-01-05', hours: '10:00:00' }));

  // Para el admin: dos pendientes del operador; el de enero ya no cuenta (más de 7 días) y el propio
  // nunca queda pendiente.
  let r = (await listar(adminA).expect(200)).body;
  assert.deepEqual(r.conteos, { todos: 4, sinLeer: 2, leidos: 2 });
  assert.equal(r.data.length, 4);
  assert.ok(['total', 'sinLeer', 'hoy'].every((k) => typeof r.resumen[k] === 'number'));
  assert.ok(r.autores.some((u) => u.id === op.id) && r.autores.some((u) => u.id === adminA.id));
  const cuenta = async (params) => (await listar(adminA, params).expect(200)).body.data.map((n) => n.description.replace(marca + ' ', '')).sort();
  assert.deepEqual(await cuenta('&estado=SIN_LEER'), ['equipo', 'ticket']);
  assert.deepEqual(await cuenta('&estado=LEIDOS'), ['caja', 'viejo']);
  assert.deepEqual(await cuenta('&origen=EQUIPO'), ['equipo', 'viejo']);
  assert.deepEqual(await cuenta('&origen=VEHICULOS'), ['ticket']);
  assert.deepEqual(await cuenta('&origen=CAJA'), ['caja']);
  assert.deepEqual(await cuenta('&origen=CLIENTES'), []);
  assert.deepEqual(await cuenta('&desde=2026-01-01&hasta=2026-01-31'), ['viejo']);
  assert.deepEqual(await cuenta(`&autor=${adminA.id}`), ['caja']);

  // Leer uno lo pasa de estado; los conteos lo siguen.
  const ticket = r.data.find((n) => n.description.endsWith('ticket'));
  await request(app.getHttpServer()).post(`/notes/${ticket.id}/read`).set('Authorization', 'Bearer ' + token(adminA)).set('X-Playa-Id', a.playaId).expect(201);
  r = (await listar(adminA, '&origen=VEHICULOS').expect(200)).body;
  assert.deepEqual(r.conteos, { todos: 1, sinLeer: 0, leidos: 1 });
  // El operador ve pendiente solo el aviso del admin, y la página dice cuál es.
  r = (await listar(op).expect(200)).body;
  assert.deepEqual(r.conteos, { todos: 4, sinLeer: 1, leidos: 3 });
  assert.deepEqual(r.pendientes, [r.data.find((n) => n.description.endsWith('caja')).id]);
  // Marcar todo: deja al día a quien lo pide y a nadie más.
  await request(app.getHttpServer()).post('/notes/read-all').set('Authorization', 'Bearer ' + token(op)).set('X-Playa-Id', a.playaId).expect(201);
  assert.deepEqual((await listar(op).expect(200)).body.conteos, { todos: 4, sinLeer: 0, leidos: 4 });
  assert.equal((await listar(adminA).expect(200)).body.conteos.sinLeer, 1);
  // Con el rol de la playa, un informativo no queda pendiente para nadie.
  await scoped(opScope, () => ds.transaction(m => publishAutomaticNote(m, { sourceKey: `${marca}:info`, origin: 'Comentario de inquilino', sourceType: 'RENTER', sourceId: op.id, description: `${marca} informativo`, paraRevisar: false })));
  r = (await listar(adminA).expect(200)).body;
  assert.deepEqual(r.conteos, { todos: 5, sinLeer: 1, leidos: 4 });
  const unread = (await request(app.getHttpServer()).get('/notes/unread').set('Authorization', 'Bearer ' + token(adminA)).set('X-Playa-Id', a.playaId).expect(200)).body;
  assert.ok(!unread.includes(r.data.find((n) => n.description.endsWith('informativo')).id));
  assert.ok(!unread.includes(r.data.find((n) => n.description.endsWith('viejo')).id));

  for (const malo of ['&estado=NUEVO', '&origen=OTRO', '&desde=2026-13-01', '&desde=2026-02-01&hasta=2026-01-01', '&autor=yo'])
    assert.equal((await listar(adminA, malo).expect(400)).body.code, 'FILTRO_INVALIDO', malo);
});

test('el rol operativo guarda DNI y modelo de la estadía, y otra empresa no los ve', async () => {
  const service = app.get(TicketsService);
  let id;
  await scoped(a, async () => {
    const registration = await service.createRegistrationByPlate({ vehicleType: 'AUTO', licensePlate: 'DNI' + Date.now().toString().slice(-4), documentoCustomer: '30.123.456', modeloVehiculo: '  Toyota   Etios ' });
    id = registration.id;
    const guardada = await ds.getRepository(Registration).findOneBy({ id });
    assert.equal(guardada.documentoCustomer, '30123456');
    assert.equal(guardada.modeloVehiculo, 'Toyota Etios');
  });
  await scoped(b, async () => assert.equal(await ds.getRepository(Registration).findOneBy({ id }), null));
});

test('datos fiscales, capacidad y último acceso: el rol operativo los lee de su empresa, no los de otra, y no los cambia', async () => {
  await ds.getRepository(Empresa).update(a.empresaId, { cuit: '20123456786', contactoTelefono: '+54 9 11 5555-0000' });
  await ds.getRepository(Empresa).update(b.empresaId, { cuit: '20000000060' });
  await ds.getRepository(Playa).update(a.playaId, { capacidad: 40 });
  await scoped(a, async () => {
    const [propia] = await ds.query('SELECT cuit, "contactoTelefono" FROM empresas WHERE id = $1', [a.empresaId]);
    assert.deepEqual(propia, { cuit: '20123456786', contactoTelefono: '+54 9 11 5555-0000' });
    assert.deepEqual(await ds.query('SELECT cuit FROM empresas WHERE id = $1', [b.empresaId]), []);
    const [playa] = await ds.query('SELECT capacidad FROM playas WHERE id = $1', [a.playaId]);
    assert.equal(playa.capacidad, 40);
    await assert.rejects(
      ds.query('UPDATE empresas SET cuit = $2 WHERE id = $1', [a.empresaId, '20000000060']),
      /permission denied/,
    );
    await assert.rejects(ds.query('UPDATE playas SET capacidad = 1 WHERE id = $1', [a.playaId]), /permission denied/);
  });
  const [otra] = await ds.query('SELECT cuit FROM empresas WHERE id = $1', [b.empresaId]);
  assert.equal(otra.cuit, '20000000060');
});

test('corte de medianoche: un turno que abrió el super admin en la playa se corta con el alcance de la playa', async () => {
  // Incidente del 12/11/2026: el super admin no es visible para la empresa y la revisión de
  // referencias rechazaba el tramo nuevo; el corte fallaba cada minuto y la caja de la playa también.
  const Turno = load('turnos/entities/turno.entity', 'Turno');
  const CashRegister = load('turnos/entities/cash-register.entity', 'CashRegister');
  const CashSession = load('turnos/entities/cash-session.entity', 'CashSession');
  const { rolloverShifts } = require('../dist/turnos/turno-book');
  const caja = await ds.getRepository(CashRegister).save({ playaId: b.playaId, nombre: 'Caja del corte', principal: false, activa: true });
  const sesion = await ds.getRepository(CashSession).save({ playaId: b.playaId, cajaId: caja.id, fondoInicial: 0, estado: 'ABIERTO' });
  const ayer = dayjs().tz('America/Argentina/Buenos_Aires').startOf('day').subtract(4, 'hour');
  const abierto = await ds.getRepository(Turno).save({ playaId: b.playaId, usuarioApertura: { id: superUser.id }, cajaId: caja.id,
    cashSessionId: sesion.id, cashVersion: 2, fondoInicial: 0, estado: 'ABIERTO', fechaOperativa: ayer.format('YYYY-MM-DD') });
  await ds.getRepository(Turno).update(abierto.id, { fechaApertura: ayer.toDate() });
  try {
    // El cron corre con el alcance de la playa (rol parking_scoped), igual que la caja de un operador.
    await scoped({ playaId: b.playaId, empresaId: b.empresaId, userId: '', role: 'ADMIN' }, () => ds.transaction((m) => rolloverShifts(m)));
    const cortado = await ds.getRepository(Turno).findOneByOrFail({ id: abierto.id });
    assert.equal(cortado.estado, 'CERRADO');
    assert.equal(cortado.cierreAutomatico, true);
    const sigue = await ds.getRepository(Turno).findOneByOrFail({ continuacionDeId: abierto.id });
    assert.equal(sigue.estado, 'ABIERTO');
    assert.equal(sigue.usuarioAperturaId, superUser.id);
    assert.equal(sigue.playaId, b.playaId);
    assert.equal(sigue.cashSessionId, sesion.id);
    // El ajuste es solo para esa inserción: la referencia ajena sigue rechazándose después.
    await assert.rejects(
      scoped({ playaId: b.playaId, empresaId: b.empresaId, userId: '', role: 'ADMIN' }, () => ds.transaction(async (m) => {
        await rolloverShifts(m);
        await m.getRepository(Turno).save({ playaId: b.playaId, usuarioApertura: { id: adminA.id }, fondoInicial: 0, estado: 'CERRADO' });
      })),
      /Referencia fuera/,
    );
  } finally {
    await ds.query(`UPDATE turnos SET estado = 'CERRADO' WHERE "cashSessionId" = $1`, [sesion.id]);
    await ds.getRepository(CashSession).update(sesion.id, { estado: 'CERRADO' });
  }
});

test('medianoche sin continuación: con el rol de la playa cierra turno y caja según la configuración de esa playa', async () => {
  const Turno = load('turnos/entities/turno.entity', 'Turno');
  const CashRegister = load('turnos/entities/cash-register.entity', 'CashRegister');
  const CashSession = load('turnos/entities/cash-session.entity', 'CashSession');
  const { rolloverShifts } = require('../dist/turnos/turno-book');
  const ayer = dayjs().tz('America/Argentina/Buenos_Aires').startOf('day').subtract(4, 'hour');
  const abrir = async (tenant, usuario) => {
    const caja = await ds.getRepository(CashRegister).save({ playaId: tenant.playaId, nombre: 'Caja medianoche', principal: false, activa: true });
    const sesion = await ds.getRepository(CashSession).save({ playaId: tenant.playaId, cajaId: caja.id, fondoInicial: 500, estado: 'ABIERTO' });
    const turno = await ds.getRepository(Turno).save({ playaId: tenant.playaId, usuarioApertura: { id: usuario.id }, cajaId: caja.id,
      cashSessionId: sesion.id, cashVersion: 2, fondoInicial: 500, estado: 'ABIERTO', fechaOperativa: ayer.format('YYYY-MM-DD') });
    await ds.getRepository(Turno).update(turno.id, { fechaApertura: ayer.toDate() });
    await ds.getRepository(CashSession).update(sesion.id, { fechaApertura: ayer.toDate() });
    return turno;
  };
  // Solo la playa B apaga la continuación; la A la conserva.
  const previas = await ds.query('SELECT "playaId", "continuarTurnoMedianoche" AS continua FROM ticket_schedule_settings WHERE "playaId" = ANY($1)', [[a.playaId, b.playaId]]);
  const [nueva] = previas.some(p => p.playaId === b.playaId) ? [] : await ds.query(`INSERT INTO ticket_schedule_settings ("playaId", "dayStartHour", "dayEndHour")
    VALUES ($1, 8, 20) RETURNING id`, [b.playaId]);
  await ds.query('UPDATE ticket_schedule_settings SET "continuarTurnoMedianoche" = ("playaId" = $1) WHERE "playaId" = ANY($2)', [a.playaId, [a.playaId, b.playaId]]);
  const enA = await abrir(a, adminA);
  const enB = await abrir(b, superUser);
  try {
    await scoped({ playaId: b.playaId, empresaId: b.empresaId, userId: '', role: 'ADMIN' }, () => ds.transaction((m) => rolloverShifts(m)));
    const cerradoB = await ds.getRepository(Turno).findOneByOrFail({ id: enB.id });
    assert.equal(cerradoB.estado, 'CERRADO');
    assert.equal(cerradoB.cierreCaja, true);
    assert.equal(cerradoB.efectivoParaSiguiente, 500);
    assert.equal(await ds.getRepository(Turno).count({ where: { continuacionDeId: enB.id } }), 0);
    const sesionB = await ds.getRepository(CashSession).findOneByOrFail({ id: enB.cashSessionId });
    assert.equal(sesionB.estado, 'CERRADO');
    assert.equal(sesionB.cierreAutomatico, true);
    // El alcance de B no ve ni corta el turno de A.
    assert.equal((await ds.getRepository(Turno).findOneByOrFail({ id: enA.id })).estado, 'ABIERTO');
    await scoped({ playaId: a.playaId, empresaId: a.empresaId, userId: '', role: 'ADMIN' }, () => ds.transaction((m) => rolloverShifts(m)));
    assert.equal((await ds.getRepository(Turno).findOneByOrFail({ id: enA.id })).cierreCaja, false);
    assert.equal((await ds.getRepository(Turno).findOneByOrFail({ continuacionDeId: enA.id })).estado, 'ABIERTO');
    assert.equal((await ds.getRepository(CashSession).findOneByOrFail({ id: enA.cashSessionId })).estado, 'ABIERTO');
  } finally {
    await ds.query(`UPDATE turnos SET estado = 'CERRADO' WHERE "cashSessionId" = ANY($1)`, [[enA.cashSessionId, enB.cashSessionId]]);
    await ds.query(`UPDATE cash_sessions SET estado = 'CERRADO' WHERE id = ANY($1)`, [[enA.cashSessionId, enB.cashSessionId]]);
    if (nueva) await ds.query('DELETE FROM ticket_schedule_settings WHERE id = $1', [nueva.id]);
    for (const p of previas) await ds.query('UPDATE ticket_schedule_settings SET "continuarTurnoMedianoche" = $2 WHERE "playaId" = $1', [p.playaId, p.continua]);
  }
});

test('cobros en efectivo de un turno: con el rol de la playa se ven los propios y un turno de otra playa no existe', async () => {
  const Turno = load('turnos/entities/turno.entity', 'Turno');
  const CashEntry = load('turnos/entities/cash-entry.entity', 'CashEntry');
  const service = app.get(TurnosService);
  const caja = await ds.getRepository(Box).save({ playaId: a.playaId, date: '2026-11-19', boxNumber: 9001, totalPrice: 0 });
  const turno = await ds.getRepository(Turno).save({ playaId: a.playaId, usuarioApertura: { id: adminA.id }, fondoInicial: 0, estado: 'CERRADO', cashVersion: 2 });
  await ds.getRepository(CashEntry).save({ playaId: a.playaId, boxId: caja.id, turnoId: turno.id, amount: 1500, description: 'Movimiento de efectivo', categoria: 'COBRO' });
  try {
    const propio = await scoped(a, () => service.cobrosEfectivo(turno.id));
    assert.deepEqual(propio.cobros.map((c) => [c.importe, c.sinDetalle]), [[1500, true]]);
    assert.equal(propio.total, 1500);
    // Otra playa de la misma empresa y otra empresa: el turno no existe para ellas.
    await assert.rejects(scoped(a2, () => service.cobrosEfectivo(turno.id)), /Turno no encontrado/);
    await assert.rejects(scoped(b, () => service.cobrosEfectivo(turno.id)), /Turno no encontrado/);
  } finally {
    await ds.query('DELETE FROM cash_entries WHERE "turnoId" = $1', [turno.id]);
    await ds.query('DELETE FROM turnos WHERE id = $1', [turno.id]);
    await ds.query('DELETE FROM box_lists WHERE id = $1', [caja.id]);
  }
});

test('deudores: con el rol de la playa cuenta solo los inquilinos de esa playa', async () => {
  const cuentas = app.get(load('cuentas/cuentas.service', 'CuentasService'));
  const mesViejo = dayjs().tz('America/Argentina/Buenos_Aires').subtract(2, 'month').format('YYYY-MM');
  const playas = [a, a2].map((t) => t.playaId);
  const previos = await ds.query('SELECT id, modulos FROM playas WHERE id = ANY($1)', [playas]);
  await ds.query(`UPDATE playas SET modulos = COALESCE(modulos, '{}'::jsonb) || '{"inquilinos": true}'::jsonb WHERE id = ANY($1)`, [playas]);
  try {
    const base = { a: await scoped(a, () => cuentas.deudores()), a2: await scoped(a2, () => cuentas.deudores()) };
    const deudor = async (tenant, nombre, importe) => {
      const c = await ds.getRepository(Customer).save({ playaId: tenant.playaId, firstName: nombre, lastName: 'Deudor', customerType: 'RENTER', numberOfVehicles: 1 });
      await scoped(tenant, () => cuentas.registrarSaldoInicial(c.id, { tipo: 'DEUDA', modo: 'POR_MES', meses: [{ mes: mesViejo, importe }] }, adminA.id));
    };
    await deudor(a, 'Uno', 1000);
    await deudor(a2, 'Dos', 300);
    await deudor(a2, 'Tres', 200);
    const enA = await scoped(a, () => cuentas.deudores());
    const enA2 = await scoped(a2, () => cuentas.deudores());
    assert.deepEqual([enA.cantidad - base.a.cantidad, enA.total - base.a.total], [1, 1000]);
    assert.deepEqual([enA2.cantidad - base.a2.cantidad, enA2.total - base.a2.total], [2, 500]);
    assert.ok(!enA.deudores.some((d) => d.nombre === 'Dos' || d.nombre === 'Tres'));
    // Con el rol de la playa, verlas guarda la marca en esa playa y no toca la otra.
    const visto = await scoped(a, () => cuentas.marcarDeudasVistas());
    assert.equal(visto.nuevos, 0);
    assert.equal((await scoped(a, () => cuentas.deudores())).nuevos, 0);
    assert.equal((await scoped(a2, () => cuentas.deudores())).nuevos, enA2.nuevos);
    const marcas = await ds.query('SELECT DISTINCT "playaId" FROM deudas_vistas WHERE "usuarioId" = $1', [adminA.id]);
    assert.deepEqual(marcas.map((x) => x.playaId), [a.playaId]);
  } finally {
    for (const p of previos) await ds.query('UPDATE playas SET modulos = $2 WHERE id = $1', [p.id, p.modulos]);
  }
});

test('transferencia manual con el alias activo: con el rol de la playa la decide la empresa propia, y el cierre lista lo sin verificar', async () => {
  const Turno = load('turnos/entities/turno.entity', 'Turno');
  const TurnoPayment = load('turnos/entities/turno-payment.entity', 'TurnoPayment');
  const CuentaMp = load('mercadopago/entities/cuenta-mercadopago.entity', 'CuentaMercadoPago');
  const Adicional = load('saas/entities/empresa-adicional.entity', 'EmpresaAdicional');
  const { transferenciaManualPermitida, exigirTransferenciaPermitida } = require('../dist/mercadopago/transferencia-manual');
  const { conciliacionCaja } = require('../dist/turnos/conciliacion-caja');
  const { CONDICIONES_VIGENTES } = require('../dist/mercadopago/condiciones');
  const operadorA = { ...a, userId: adminA.id, role: 'USER' };
  const permitida = (scope) => scoped(scope, () => ds.transaction((m) => transferenciaManualPermitida(m)));
  // La empresa A ya tiene una cuenta conectada y el adicional de otra prueba: se activa el alias y se deja como estaba.
  const previa = await ds.getRepository(CuentaMp).findOneBy({ empresaId: a.empresaId });
  const fila = previa
    ? await ds.getRepository(CuentaMp).save({ ...previa, estado: 'ACTIVA', accessToken: previa.accessToken ?? 'x', condicionesVersion: CONDICIONES_VIGENTES.version, alias: 'playa.a', verificacionAlias: true })
    : await ds.getRepository(CuentaMp).save({ empresaId: a.empresaId, mpUserId: '111', accessToken: 'x', refreshToken: 'y', expiraEl: new Date('2030-01-01'), estado: 'ACTIVA', condicionesVersion: CONDICIONES_VIGENTES.version, alias: 'playa.a', verificacionAlias: true });
  const adicional = await ds.getRepository(Adicional).findOneBy({ empresaId: a.empresaId, codigo: 'VERIFICACION_ALIAS' });
  if (adicional) await ds.getRepository(Adicional).update(adicional.id, { habilitado: true });
  else await ds.getRepository(Adicional).save({ empresaId: a.empresaId, codigo: 'VERIFICACION_ALIAS', habilitado: true, precioMensual: 0 });
  try {
    assert.equal(await permitida(operadorA), false, 'el operador de A no carga transferencias sin verificar');
    assert.equal(await permitida({ ...a, userId: adminA.id, role: 'ADMIN' }), true, 'la administración sí');
    assert.equal(await permitida({ ...b, userId: adminB.id, role: 'USER' }), true, 'la cuenta de A no decide por B');
    await assert.rejects(
      scoped(operadorA, () => ds.transaction((m) => exigirTransferenciaPermitida(m, 'TRANSFER', 3500, false))),
      (e) => e.response?.code === 'TRANSFERENCIA_CON_ALIAS',
    );
    // Lo confirmado por Mercado Pago y las devoluciones pasan.
    await scoped(operadorA, () => ds.transaction((m) => exigirTransferenciaPermitida(m, 'TRANSFER', 3500, true)));
    await scoped(operadorA, () => ds.transaction((m) => exigirTransferenciaPermitida(m, 'TRANSFER', -3500, false)));
  } finally {
    if (previa) await ds.getRepository(CuentaMp).save(previa);
    else await ds.getRepository(CuentaMp).delete(fila.id);
    if (adicional) await ds.getRepository(Adicional).save(adicional);
    else await ds.getRepository(Adicional).delete({ empresaId: a.empresaId, codigo: 'VERIFICACION_ALIAS' });
  }

  // «Para revisar» con el rol de la playa: la transferencia a mano de un abono de su turno.
  const turno = await ds.getRepository(Turno).save({ playaId: a.playaId, usuarioApertura: { id: adminA.id }, cashVersion: 2, fondoInicial: 0, estado: 'CERRADO', fechaCierre: new Date() });
  await ds.getRepository(TurnoPayment).save([
    { playaId: a.playaId, turnoId: turno.id, medio: 'TRANSFER', amount: 4500, referencia: 'Abono prueba' },
    { playaId: a.playaId, turnoId: turno.id, medio: 'ALIAS', amount: 3000, referencia: 'Abono verificado' },
  ]);
  const detalle = await scoped(operadorA, () => conciliacionCaja(ds.manager, turno));
  assert.deepEqual(detalle.sinVerificar.map((c) => [c.tipo, c.importe, c.concepto]), [['TRANSFERENCIA', 4500, 'Abono']]);
});
