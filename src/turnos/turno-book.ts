import { bloquearCaja } from './bloqueo-caja';
import { cambiosPosteriores, cobrosDeTurno, efectivoEnCaja, fotoDe } from './libro-turno';
import { EntityManager } from 'typeorm';
import { operationContext, operationNow } from 'src/common/operation-context';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ConflictException } from '@nestjs/common';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';
import { Turno } from './entities/turno.entity';
import { TurnoPayment } from './entities/turno-payment.entity';
import { CashSession } from './entities/cash-session.entity';
import { tenantContext } from 'src/tenancy/tenant-context';
import { exigirCobro } from 'src/tenancy/modalidad';
import { exigirTransferenciaPermitida } from 'src/mercadopago/transferencia-manual';
dayjs.extend(utc);
dayjs.extend(timezone);
export const SHIFT_TZ = 'America/Argentina/Buenos_Aires';
export const externalPayment = new AsyncLocalStorage<{ userId: string | null; at: Date; medio: 'QR' | 'ALIAS' }>();

// Una acreditación tardía conserva el operador y el tramo que inició el cobro.
export async function paymentShift(m: EntityManager, userId?: string) {
  const original = externalPayment.getStore();
  if (!original) return operatorShift(m, userId);
  await rolloverShifts(m);
  if (!original.userId) return null;
  return m.getRepository(Turno).createQueryBuilder('t')
    .where('t.usuarioAperturaId = :user AND t.fechaApertura <= :at AND (t.fechaCierre IS NULL OR t.fechaCierre > :at)', { user: original.userId, at: original.at })
    .orderBy('t.fechaApertura', 'DESC').getOne();
}

export function salaryWithdrawal(available: number, reserve: number, salary: number) {
  return salary > 0 && available - reserve >= salary ? salary : 0;
}

export async function exitCount(m: EntityManager, id: string) {
  const [row] = await m.query(`SELECT ((SELECT COUNT(*) FROM ticket_registrations WHERE "exitTurnoId"=$1)
    + (SELECT COUNT(*) FROM ticket_registration_for_days WHERE "exitTurnoId"=$1 AND retired=true))::int AS total`, [id]);
  return Number(row.total);
}

export async function occupancyAt(m: EntityManager, at: Date) {
  const [row] = await m.query(`SELECT (
    (SELECT COUNT(*) FROM ticket_registrations WHERE
      (("entryDay"::date + COALESCE("entryTime"::time, '00:00'::time)) AT TIME ZONE $2) < $1
      AND ("departureTime" IS NULL OR (("departureDay"::date + "departureTime"::time) AT TIME ZONE $2) >= $1)) +
    (SELECT COUNT(*) FROM ticket_registration_for_days WHERE "createdAt" < $1
      AND ("retiredAt" >= $1 OR ("retiredAt" IS NULL AND COALESCE(retired, false) = false)))
    )::int AS total`, [at, SHIFT_TZ]);
  return Number(row.total);
}

// El saldo del cajón en un momento: el del libro del turno (efectivoEnCaja), hasta esa hora.
export const physicalCash = (m: EntityManager, sessionId: string, at = new Date()) => efectivoEnCaja(m, sessionId, at);

// El tramo que sigue al corte copia las referencias del turno cortado (operador, caja, sesión), que
// ya se validaron al abrirlo. La revisión de referencias de la base las vuelve a mirar con el
// alcance de quien dispara el corte (el cron o cualquier operador de la playa), y el operador que
// abrió puede no ser visible ahí: un super admin que trabajó en la playa no pertenece a la empresa.
// Así el corte fallaba cada minuto desde las 00:00 y con él la caja de toda la playa (12/11/2026).
// Solo esta inserción se hace sin esa revisión, y solo dentro de la playa del alcance.
async function referenciasDelCorte<T>(m: EntityManager, playaId: string | null, insertar: () => Promise<T>): Promise<T> {
  const [{ playa, plataforma }] = await m.query(
    `SELECT current_setting('parking.playa', true) AS playa, current_setting('parking.platform', true) AS plataforma`);
  if (!playa || plataforma === 'yes' || !m.queryRunner?.isTransactionActive) return insertar();
  if (playa !== playaId) throw new ConflictException('El turno a cortar no es de esta playa.');
  await m.query(`SELECT set_config('parking.platform', 'yes', true)`);
  // Si la inserción falla, la transacción se revierte y con ella este ajuste (es local a la
  // transacción): no hace falta restaurarlo, y hacerlo taparía el error real.
  const resultado = await insertar();
  await m.query(`SELECT set_config('parking.platform', $1, true)`, [plataforma ?? 'no']);
  return resultado;
}

// Llamar dentro de la transacción del cobro/cierre. El cron y las peticiones usan el mismo
// bloqueo: aunque el servidor haya estado apagado, cada operación encuentra el tramo correcto.
export async function rolloverShifts(m: EntityManager, now = new Date()) {
  const alcance = tenantContext.getStore()?.playaId ?? null;
  await bloquearCaja(m, alcance);
  const today = dayjs(now).tz(SHIFT_TZ).startOf('day').toDate();
  const repo = m.getRepository(Turno);
  // Ordenados por playa: sin playa en el alcance (plataforma) se bloquea cada playa que se corta,
  // siempre en el mismo orden, así dos cortes simultáneos no se esperan en círculo.
  const open = await repo.createQueryBuilder('t').leftJoinAndSelect('t.usuarioApertura', 'u')
    .where("t.estado = 'ABIERTO' AND t.cashSessionId IS NOT NULL AND t.fechaApertura < :today", { today })
    .orderBy('t.playaId').addOrderBy('t.fechaApertura').getMany();
  const continua = new Map<string | null, boolean>();
  for (let turno of open) {
    if (turno.playaId !== alcance) await bloquearCaja(m, turno.playaId);
    let boundary = dayjs(turno.fechaApertura).tz(SHIFT_TZ).startOf('day').add(1, 'day');
    while (boundary.toDate() <= now) {
      const end = boundary.toDate();
      const vehicles = await occupancyAt(m, end);
      const balance = await physicalCash(m, turno.cashSessionId, end);
      if (!continua.has(turno.playaId)) continua.set(turno.playaId, await continuaALaMedianoche(m, turno.playaId));
      if (!continua.get(turno.playaId)) { await cerrarALaMedianoche(m, turno, end, vehicles, balance); break; }
      await repo.update(turno.id, { estado: 'CERRADO', fechaCierre: end, cierreAutomatico: true,
        cierreCaja: false, vehiculosFin: vehicles, saldoAlCorte: balance, salidasRegistradas: await exitCount(m, turno.id) });
      await guardarFoto(m, turno.id);
      const anterior = turno;
      turno = await referenciasDelCorte(m, anterior.playaId, () => repo.save(repo.create({ nombre: anterior.nombre, playaId: anterior.playaId,
        usuarioAperturaId: anterior.usuarioAperturaId, cajaId: anterior.cajaId, cashSessionId: anterior.cashSessionId,
        cashVersion: 2, fechaApertura: end, fechaOperativa: boundary.format('YYYY-MM-DD'),
        fondoInicial: 0, fondoRecibido: 0, continuacionDeId: anterior.id, jornadaId: anterior.jornadaId ?? anterior.id,
        sueldoPrevisto: anterior.sueldoPrevisto, vehiculosInicio: vehicles, saldoAlCorte: balance, estado: 'ABIERTO' })));
      boundary = boundary.add(1, 'day');
    }
  }
}

// Se lee por la playa del turno y no por el alcance: el corte también corre con alcance de plataforma.
async function continuaALaMedianoche(m: EntityManager, playaId: string | null) {
  const [fila] = await m.query(`SELECT "continuarTurnoMedianoche" AS continua FROM ticket_schedule_settings
    WHERE "playaId" IS NOT DISTINCT FROM $1 ORDER BY "updatedAt" DESC LIMIT 1`, [playaId]);
  return fila?.continua !== false;
}

// Con la continuación apagada, a las 00:00 termina la jornada: el turno se cierra como cualquier corte
// (sin contar ni retirar sueldo) y no se abre otro. Cierra la caja (una persona por caja) con el saldo
// esperado como lo que queda para el siguiente; ese operador lo cuenta al abrir y la diferencia queda
// en su apertura.
async function cerrarALaMedianoche(m: EntityManager, turno: Turno, end: Date, vehicles: number, balance: number) {
  await m.getRepository(Turno).update(turno.id, { estado: 'CERRADO', fechaCierre: end, cierreAutomatico: true, cierreCaja: true,
    efectivoTeorico: balance, efectivoParaSiguiente: balance,
    vehiculosFin: vehicles, saldoAlCorte: balance, salidasRegistradas: await exitCount(m, turno.id) });
  await m.getRepository(CashSession).update(turno.cashSessionId, { estado: 'CERRADO', fechaCierre: end, cierreAutomatico: true,
    efectivoTeorico: balance, efectivoParaSiguiente: balance, observaciones: 'Cierre automático a las 00:00: la caja quedó sin contar.' });
  await guardarFoto(m, turno.id);
}

/** Guarda la foto del resumen de un turno recién cerrado (o de un corte que se completó). */
export async function guardarFoto(m: EntityManager, turnoId: string) {
  const turno = await m.getRepository(Turno).findOneByOrFail({ id: turnoId });
  const resumen = await resumenVivo(m, turno);
  if (resumen) await m.getRepository(Turno).update(turnoId, { resumenCierre: fotoDe(resumen) });
}

// Los cortes automáticos no son arqueos: se completan con hechos ocurridos sin conexión.
// Un cierre contado nunca se modifica al sincronizar.
export async function refreshAutomaticCuts(m: EntityManager, occurredAt: Date) {
  const repo = m.getRepository(Turno);
  const cuts = await repo.createQueryBuilder('t')
    .where('t.cierreAutomatico = true AND t.fechaCierre > :at', { at: occurredAt }).getMany();
  for (const cut of cuts) {
    const vehicles = await occupancyAt(m, cut.fechaCierre);
    const balance = await physicalCash(m, cut.cashSessionId, cut.fechaCierre);
    await repo.update(cut.id, { vehiculosFin: vehicles, saldoAlCorte: balance, salidasRegistradas: await exitCount(m, cut.id) });
    // Un corte no es un arqueo: su foto se completa con lo que llega sin conexión.
    await guardarFoto(m, cut.id);
    await repo.update({ continuacionDeId: cut.id }, { vehiculosInicio: vehicles });
    await repo.update({ continuacionDeId: cut.id, estado: 'ABIERTO' }, { saldoAlCorte: balance });
  }
}

export async function offlineShift(m: EntityManager, id: string, userId: string, at: Date) {
  await rolloverShifts(m);
  const initial = await m.getRepository(Turno).findOne({ where: { id, usuarioApertura: { id: userId } } });
  if (!initial) throw new ConflictException('El turno capturado no pertenece al operador.');
  const root = initial.jornadaId ?? initial.id;
  const active = await m.getRepository(Turno).createQueryBuilder('t')
    .where("(t.id=:root OR t.jornadaId=:root) AND t.estado='ABIERTO'", { root }).getOne();
  if (!active) throw new ConflictException('La jornada ya terminó. Conservá el cobro pendiente para revisar el arqueo.');
  const segment = await m.getRepository(Turno).createQueryBuilder('t')
    .where('(t.id=:root OR t.jornadaId=:root) AND t.fechaApertura <= :at AND (t.fechaCierre IS NULL OR t.fechaCierre > :at)', { root, at }).getOne();
  if (!segment) throw new ConflictException('La operación no pertenece al horario de esta jornada.');
  return segment;
}

export async function operatorShift(m: EntityManager, userId = tenantContext.getStore()?.userId) {
  const replay = operationContext.getStore();
  if (replay) return replay.shiftId ? m.getRepository(Turno).findOneBy({ id: replay.shiftId, usuarioApertura: { id: userId } }) : null;
  await rolloverShifts(m);
  if (!userId) return null;
  return m.getRepository(Turno).findOne({ where: { usuarioApertura: { id: userId }, estado: 'ABIERTO' } });
}

export async function recordDigital(m: EntityManager, amount: number, method: string | null | undefined,
  reference: string, userId?: string | null, turnoId?: string | null) {
  if (!amount || !method || method === 'CASH') return;
  // Ingreso digital (o su reversión): en una playa gratuita no hay cobros que registrar.
  await exigirCobro(m);
  await exigirTransferenciaPermitida(m, method, amount, !!externalPayment.getStore());
  const shift = turnoId === undefined ? await paymentShift(m, userId ?? undefined) : null;
  await m.getRepository(TurnoPayment).save({ ...(operationContext.getStore() ? { createdAt: operationNow() } : {}), amount, medio: externalPayment.getStore()?.medio ?? (method === 'MERCADOPAGO' ? 'QR' : method),
    referencia: reference, turnoId: turnoId === undefined ? shift?.id ?? null : turnoId });
}

export async function reverseDigital(m: EntityManager, amount: number, method: string | null | undefined,
  originalReference: string, reference: string, userId?: string) {
  if (!method || method === 'CASH') return;
  const original = await m.getRepository(TurnoPayment).findOne({ where: { referencia: originalReference }, order: { createdAt: 'DESC' } });
  await recordDigital(m, -amount, original?.medio ?? method, reference, userId);
}

/**
 * El resumen de un turno: cobros por medio, lo retirado, vehículos y lo que quedó. Uno abierto se
 * calcula en vivo; uno cerrado muestra la foto que se guardó al cerrarlo (libro-turno.ts) y, aparte,
 * cuánto cambiaron sus cobros después (`cambiosPosteriores`).
 */
export async function shiftSummary(m: EntityManager, turno: Turno) {
  const vivo = await resumenVivo(m, turno);
  if (!vivo) return null;
  const foto = turno.estado === 'CERRADO' ? turno.resumenCierre : null;
  if (!foto) return { ...vivo, cambiosPosteriores: null };
  const { tomadaEl: _tomadaEl, ...cifras } = foto;
  return { ...vivo, ...Object.fromEntries(Object.entries(cifras).filter(([, v]) => v !== null)), cambiosPosteriores: cambiosPosteriores(foto, vivo) };
}

type Resumen = NonNullable<Awaited<ReturnType<typeof shiftSummary>>>;
const SUMABLES = ['efectivoCobrado', 'efectivoNeto', 'ingresosVarios', 'gastosEfectivo', 'devolucionesEfectivo', 'cobrosEnEfectivo', 'mercadoPagoAlias',
  'mercadoPagoQr', 'transferencias', 'sueldoRetirado', 'retirosRecaudacion', 'totalRetirado', 'salidas'] as const;

/**
 * El resumen de una jornada que el corte de las 00:00 partió en tramos: lo cobrado y lo retirado de
 * todos, los vehículos al empezar el primero y al terminar el último, y lo que dejó el último (que
 * es el que contó). Antes el historial los mostraba como turnos separados: el primero «sin contar» y
 * toda la diferencia de la noche en el segundo.
 */
export function sumarResumenes(resumenes: Resumen[]): Resumen | null {
  if (!resumenes.length) return null;
  if (resumenes.length === 1) return resumenes[0];
  const primero = resumenes[0];
  const ultimo = resumenes[resumenes.length - 1];
  const suma = Object.fromEntries(SUMABLES.map(k => [k, resumenes.reduce((s, r) => s + Number(r[k] ?? 0), 0)]));
  const posteriores = resumenes.map(r => r.cambiosPosteriores).filter((c): c is NonNullable<Resumen['cambiosPosteriores']> => !!c);
  const corr = resumenes.map(r => r.correcciones);
  const despues = corr.map(c => c.posterioresAlCierre).filter((p): p is NonNullable<typeof p> => !!p);
  return { ...ultimo, ...suma, vehiculosInicio: primero.vehiculosInicio, movimientos: resumenes.flatMap(r => r.movimientos),
    cambiosPosteriores: posteriores.length ? { efectivo: posteriores.reduce((s, c) => s + c.efectivo, 0), digital: posteriores.reduce((s, c) => s + c.digital, 0) } : null,
    correcciones: { aplicadas: corr.reduce((s, c) => s + c.aplicadas, 0), pendientes: corr.reduce((s, c) => s + c.pendientes, 0),
      posterioresAlCierre: despues.length ? { cantidad: despues.reduce((s, p) => s + p.cantidad, 0), efectivo: despues.reduce((s, p) => s + p.efectivo, 0), digital: despues.reduce((s, p) => s + p.digital, 0) } : null } } as Resumen;
}

async function resumenVivo(m: EntityManager, turno: Turno) {
  // No inventar detalles de retiros o vehículos que el esquema anterior no registraba.
  if (!turno.fechaOperativa) return null;
  // Lo cobrado sale del libro del turno, el mismo que usan el historial, la recaudación y el cierre.
  const cobros = await cobrosDeTurno(m, turno.id);
  const exits = turno.salidasRegistradas ?? await exitCount(m, turno.id);
  const movements = await m.query(`SELECT v.id, v.tipo, v.amount, v.motivo, v."createdAt", v."usuarioId",
    trim(concat(u."firstName", ' ', u."lastName")) AS operador
    FROM cash_session_movements v LEFT JOIN users u ON u.id=v."usuarioId"
    WHERE v."turnoId"=$1 OR (v."turnoId" IS NULL AND v."sesionId"=$2 AND $3)
    ORDER BY v."createdAt"`, [turno.id, turno.cashSessionId, turno.cierreCaja]);
  const withdrawals = movements.filter(v => v.tipo === 'RETIRO').reduce((n, v) => n - v.amount, 0);
  // Correcciones de este turno: las aplicadas dentro de su caja ya están en los totales de arriba;
  // las aplicadas después de contar y cerrar la caja no tocan su arqueo (contado, esperado y
  // diferencia quedan como estaban) y se informan aparte, vinculadas a este cierre.
  const [corr] = await m.query(`SELECT COUNT(*) FILTER (WHERE estado = 'APLICADA')::int AS aplicadas,
      COUNT(*) FILTER (WHERE estado = 'PENDIENTE')::int AS pendientes,
      COUNT(*) FILTER (WHERE estado = 'APLICADA' AND "posteriorAlCierre")::int AS posteriores,
      COALESCE(SUM((efecto->>'efectivo')::int) FILTER (WHERE estado = 'APLICADA' AND "posteriorAlCierre"), 0)::int AS efectivo,
      COALESCE(SUM((efecto->>'digital')::int) FILTER (WHERE estado = 'APLICADA' AND "posteriorAlCierre"), 0)::int AS digital
    FROM correcciones WHERE "turnoId" = $1 OR "imputadaTurnoId" = $1`, [turno.id]);
  const endWithdrawal = turno.cierreCaja ? Math.max(0, (turno.efectivoRetirado ?? 0) - turno.sueldoRetirado) : 0;
  return { ...cobros,
    sueldoRetirado: turno.sueldoRetirado, retirosRecaudacion: withdrawals + endWithdrawal,
    totalRetirado: cobros.gastosEfectivo + cobros.devolucionesEfectivo + turno.sueldoRetirado + withdrawals + endWithdrawal,
    salidas: exits,
    vehiculosInicio: turno.vehiculosInicio, vehiculosFin: turno.vehiculosFin,
    efectivoParaSiguiente: turno.efectivoParaSiguiente, movimientos: movements,
    correcciones: { aplicadas: corr.aplicadas, pendientes: corr.pendientes,
      posterioresAlCierre: corr.posteriores ? { cantidad: corr.posteriores, efectivo: corr.efectivo, digital: corr.digital } : null },
    alcanceCaja: turno.cierreCaja ? (turno.cierreAutomatico ? 'Caja cerrada a las 00:00 sin contar' : 'Arqueo de la caja') : null };
}
