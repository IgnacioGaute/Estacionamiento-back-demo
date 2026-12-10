import { CallHandler, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { lastValueFrom, of } from 'rxjs';
import { EntityManager } from 'typeorm';
import { TenantInterceptor, TenantAccessService } from './tenant-access';
import { tenantContext, TenantScope } from './tenant-context';
import { exigirCobro, modalidadParaIngreso } from './modalidad';
import { FREE_MODE_BLOCKED, SIN_TICKETS_BLOCKED } from './endpoint-policy';

// El corte por modalidad vive en el interceptor (después de resolver la playa) y se repite dentro
// de las transacciones de dinero. Acá se prueba la decisión; la carrera con el cambio de modalidad
// y la RLS se cubren en test/modalidad.integration.cjs.

const scope = (modalidad: 'CON_COBRO' | 'GRATUITO', role = 'USER'): TenantScope => ({ empresaId: 'e', playaId: 'p', userId: 'u', role, modalidad });

function interceptar(controller: string, handler: string, modalidad: 'CON_COBRO' | 'GRATUITO', role = 'USER') {
  const access = { resolve: jest.fn().mockResolvedValue(scope(modalidad, role)) } as unknown as TenantAccessService;
  const interceptor = new TenantInterceptor(access);
  const req = { user: { userId: 'u' }, headers: {} };
  const context = {
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => req }),
    getClass: () => ({ name: controller }),
    getHandler: () => ({ name: handler }),
  } as unknown as ExecutionContext;
  const next: CallHandler = { handle: () => of('ok') };
  return interceptor.intercept(context, next).then((obs) => lastValueFrom(obs));
}

describe('Modalidad gratuita: corte de endpoints', () => {
  test('en una playa gratuita los endpoints financieros responden MODALIDAD_GRATUITA, para cualquier rol', async () => {
    for (const role of ['USER', 'ADMIN', 'SUPER_ADMIN'])
      for (const [controller, handler] of [
        ['TicketsController', 'closeRegistrationByPlate'],
        ['TicketsController', 'addAdvancePayment'],
        ['TicketsController', 'discountRegistration'],
        ['TicketsController', 'previewPrice'],
        ['TicketsController', 'registrarSalidaAnterior'],
        ['TurnosController', 'open'],
        ['BoxListsController', 'createOtherPayment'],
        ['CuentasController', 'registrarPago'],
        ['CobrosMercadoPagoController', 'crearCobro'],
        ['VerificacionAliasController', 'iniciarCobro'],
      ]) {
        const error = await interceptar(controller, handler, 'GRATUITO', role).catch((e) => e);
        expect(error).toBeInstanceOf(ForbiddenException);
        expect(error.getResponse()).toMatchObject({ code: 'MODALIDAD_GRATUITA' });
      }
  });

  test('las operaciones no financieras siguen: ingresos, salida gratuita, búsquedas, planilla e historial', async () => {
    for (const [controller, handler] of [
      ['TicketsController', 'createRegistrationByPlate'],
      ['TicketsController', 'registrarSalida'],
      ['TicketsController', 'getCloseSummary'],
      ['TicketsController', 'searchActiveRegistrations'],
      ['TicketsController', 'planillaVehiculos'],
      ['TicketsController', 'corregirDatos'],
      ['ScannerController', 'startScanner'],
      ['BoxListsController', 'findBoxByDate'],
      ['TurnosController', 'findAll'],
    ])
      await expect(interceptar(controller, handler, 'GRATUITO')).resolves.toBe('ok');
  });

  test('con cobro no cambia nada', async () => {
    for (const [controller, handlers] of Object.entries(FREE_MODE_BLOCKED))
      for (const handler of handlers) await expect(interceptar(controller, handler, 'CON_COBRO', 'ADMIN')).resolves.toBe('ok');
  });

  test('la facturación SaaS no depende de la modalidad', () => {
    expect(FREE_MODE_BLOCKED.MiPlanController).toBeUndefined();
    expect(FREE_MODE_BLOCKED.SuscripcionesController).toBeUndefined();
  });
});

describe('Modalidad dentro de la transacción', () => {
  const manager = (modalidad: string | undefined) => ({ query: jest.fn(async (sql: string) => (sql.startsWith('SELECT modalidad') ? (modalidad ? [{ modalidad }] : []) : [])) });

  test('exigirCobro toma el bloqueo de caja de su playa, exclusivo, y corta si la playa es gratuita', async () => {
    const m = manager('GRATUITO');
    const alcance = scope('CON_COBRO');
    await expect(tenantContext.run(alcance, () => exigirCobro(m as unknown as EntityManager))).rejects.toThrow(ForbiddenException);
    expect(m.query).toHaveBeenNthCalledWith(1, 'SELECT pg_advisory_xact_lock($1::int, hashtext($2::text))', [718904, alcance.playaId]);
  });

  test('exigirCobro deja pasar con cobro, y sin playa en el scope no consulta nada', async () => {
    const m = manager('CON_COBRO');
    await expect(tenantContext.run(scope('GRATUITO'), () => exigirCobro(m as unknown as EntityManager))).resolves.toBeUndefined();
    const sinScope = manager('GRATUITO');
    await expect(exigirCobro(sinScope as unknown as EntityManager)).resolves.toBeUndefined();
    expect(sinScope.query).not.toHaveBeenCalled();
  });

  test('el ingreso lee la modalidad de la base (no la del scope) con el bloqueo de tarifas compartido', async () => {
    const m = manager('GRATUITO');
    await expect(tenantContext.run(scope('CON_COBRO'), () => modalidadParaIngreso(m as unknown as EntityManager))).resolves.toBe('GRATUITO');
    expect(m.query).toHaveBeenNthCalledWith(1, 'SELECT pg_advisory_xact_lock_shared(718903)');
    await expect(tenantContext.run(scope('CON_COBRO'), () => modalidadParaIngreso(manager(undefined) as unknown as EntityManager))).resolves.toBe('CON_COBRO');
  });
});

describe('Solo cocheras mensuales', () => {
  const soloInquilinos = (controller: string, handler: string, role = 'USER') => {
    const access = { resolve: jest.fn().mockResolvedValue({ ...scope('CON_COBRO', role), modalidad: 'SOLO_INQUILINOS' }) } as unknown as TenantAccessService;
    const req = { user: { userId: 'u' }, headers: {} };
    const context = {
      getType: () => 'http',
      switchToHttp: () => ({ getRequest: () => req }),
      getClass: () => ({ name: controller }),
      getHandler: () => ({ name: handler }),
    } as unknown as ExecutionContext;
    return new TenantInterceptor(access).intercept(context, { handle: () => of('ok') }).then((obs) => lastValueFrom(obs));
  };

  test('entradas, salidas, tarifas, Día/Sem/Mes, escáner y modo sin conexión responden MODALIDAD_SOLO_INQUILINOS, para cualquier rol', async () => {
    for (const role of ['USER', 'ADMIN', 'SUPER_ADMIN'])
      for (const [controller, handler] of [
        ['TicketsController', 'createRegistrationByPlate'],
        ['TicketsController', 'create'],
        ['TicketsController', 'closeRegistrationByPlate'],
        ['TicketsController', 'registrarSalida'],
        ['TicketsController', 'createRegistrationForDay'],
        ['TicketsController', 'updateTariffPlan'],
        ['TicketsController', 'createPriceBracket'],
        ['TicketsController', 'prepareOffline'],
        ['ScannerController', 'startScanner'],
        ['PlateRecognitionController', 'scan'],
      ]) {
        const error = await soloInquilinos(controller, handler, role).catch((e) => e);
        expect(error).toBeInstanceOf(ForbiddenException);
        expect(error.getResponse()).toMatchObject({ code: 'MODALIDAD_SOLO_INQUILINOS' });
      }
  });

  test('inquilinos, caja, turnos, MercadoPago, comprobantes y el historial siguen', async () => {
    for (const [controller, handler] of [
      ['CuentasController', 'registrarPago'],
      ['CuentasController', 'emitirComprobante'],
      ['TurnosController', 'open'],
      ['TurnosController', 'close'],
      ['BoxListsController', 'createOtherPayment'],
      ['CobrosMercadoPagoController', 'crearCobro'],
      ['VerificacionAliasController', 'iniciarCobro'],
      ['TicketsController', 'getSchedule'],
      ['TicketsController', 'updateSchedule'],
      ['TicketsController', 'findAllRegistrations'],
    ])
      await expect(soloInquilinos(controller, handler, 'ADMIN')).resolves.toBe('ok');
  });

  test('con cobro y gratuita no los corta este criterio', async () => {
    for (const [controller, handlers] of Object.entries(SIN_TICKETS_BLOCKED))
      for (const handler of handlers) {
        await expect(interceptar(controller, handler, 'CON_COBRO', 'ADMIN')).resolves.toBe('ok');
        if (!FREE_MODE_BLOCKED[controller]?.includes(handler)) await expect(interceptar(controller, handler, 'GRATUITO', 'ADMIN')).resolves.toBe('ok');
      }
  });

  test('un ingreso que empezó antes del cambio no entra: lo vuelve a comprobar dentro de la transacción', async () => {
    const m = { query: jest.fn(async (sql: string) => (sql.startsWith('SELECT modalidad') ? [{ modalidad: 'SOLO_INQUILINOS' }] : [])) };
    const error = await tenantContext.run(scope('CON_COBRO'), () => modalidadParaIngreso(m as unknown as EntityManager)).catch((e) => e);
    expect(error).toBeInstanceOf(ForbiddenException);
    expect(error.getResponse()).toMatchObject({ code: 'MODALIDAD_SOLO_INQUILINOS' });
  });

  test('cobra: exigirCobro la deja pasar', async () => {
    const m = { query: jest.fn(async (sql: string) => (sql.startsWith('SELECT modalidad') ? [{ modalidad: 'SOLO_INQUILINOS' }] : [])) };
    await expect(tenantContext.run(scope('CON_COBRO'), () => exigirCobro(m as unknown as EntityManager))).resolves.toBeUndefined();
  });
});
