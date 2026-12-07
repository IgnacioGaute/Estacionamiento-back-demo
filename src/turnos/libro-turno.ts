import { NotFoundException } from '@nestjs/common';
import { EntityManager } from 'typeorm';

// El libro del turno: la única cuenta de la plata de un turno y de su caja. La usan Mi turno, el
// cierre, el historial, la planilla, la conciliación, la recaudación y el análisis con IA. Antes cada
// pantalla tenía su propia consulta (cuatro para el efectivo esperado, tres para lo cobrado) y la
// lista de cobros traía un aviso por si dos de ellas no coincidían.

/** Lo cobrado por un turno, por medio. Los importes digitales son antes de comisiones. */
export type CobrosTurno = {
  // Cobros en efectivo, con lo devuelto de un anticipo y las correcciones de medio ya descontadas:
  // es el mismo cobro que terminó siendo menor (o que no era efectivo), no un retiro.
  efectivoCobrado: number;
  // Todo lo que entró y salió del cajón por este turno (cobros, devoluciones, gastos e ingresos).
  efectivoNeto: number;
  ingresosVarios: number;
  gastosEfectivo: number;
  // Devoluciones registradas antes de DEVOLUCION_ANTICIPO: cobros negativos, van a lo retirado.
  devolucionesEfectivo: number;
  cobrosEnEfectivo: number;
  mercadoPagoAlias: number;
  mercadoPagoQr: number;
  transferencias: number;
};

type FilaCobros = Record<'id', string> & Record<'neto' | 'cobros' | 'gastos' | 'ingresos' | 'devoluciones' | 'cantidad' | 'alias' | 'qr' | 'transfer', string | number>;

/** Lo cobrado de varios turnos en una consulta. Un turno sin movimientos vuelve en cero. */
export async function cobrosDeTurnos(m: EntityManager, ids: string[]): Promise<Map<string, CobrosTurno>> {
  const resultado = new Map<string, CobrosTurno>();
  if (!ids.length) return resultado;
  const filas: FilaCobros[] = await m.query(`
    SELECT t.id, COALESCE(c.neto, 0) AS neto, COALESCE(c.cobros, 0) AS cobros, COALESCE(c.gastos, 0) AS gastos,
      COALESCE(c.ingresos, 0) AS ingresos, COALESCE(c.devoluciones, 0) AS devoluciones, COALESCE(c.cantidad, 0) AS cantidad,
      COALESCE(d.alias, 0) AS alias, COALESCE(d.qr, 0) AS qr, COALESCE(d.transfer, 0) AS transfer
    FROM unnest($1::uuid[]) AS t(id)
    LEFT JOIN LATERAL (
      SELECT SUM(e.amount) AS neto,
        COALESCE(SUM(GREATEST(e.amount, 0)) FILTER (WHERE e.categoria = 'COBRO'), 0)
          + COALESCE(SUM(e.amount) FILTER (WHERE e.categoria IN ('DEVOLUCION_ANTICIPO', 'CORRECCION')), 0) AS cobros,
        -SUM(e.amount) FILTER (WHERE e.categoria = 'GASTO') AS gastos,
        SUM(e.amount) FILTER (WHERE e.categoria = 'INGRESO') AS ingresos,
        -SUM(e.amount) FILTER (WHERE e.categoria = 'COBRO' AND e.amount < 0) AS devoluciones,
        COUNT(*) FILTER (WHERE e.categoria = 'COBRO' AND e.amount > 0) AS cantidad
      FROM cash_entries e WHERE e."turnoId" = t.id
    ) c ON true
    LEFT JOIN LATERAL (
      SELECT SUM(x.amount) FILTER (WHERE x.medio = 'ALIAS') AS alias, SUM(x.amount) FILTER (WHERE x.medio = 'QR') AS qr,
        SUM(x.amount) FILTER (WHERE x.medio = 'TRANSFER') AS transfer
      FROM (
        -- Los cobros de estadías quedan en movimientos; abonos, inquilinos y varios, en turno_payments.
        SELECT CASE WHEN mv.metodo = 'MERCADOPAGO' THEN 'QR'
          WHEN mv.referencia LIKE 'Transferencia MercadoPago %' THEN 'ALIAS' ELSE mv.metodo::text END AS medio, mv.monto AS amount
        FROM movimientos mv WHERE mv."turnoId" = t.id AND mv.tipo NOT IN ('CORTESIA', 'DESCUENTO') AND mv.metodo <> 'CASH'
        UNION ALL SELECT tp.medio::text, tp.amount FROM turno_payments tp WHERE tp."turnoId" = t.id
      ) x
    ) d ON true`, [ids]);
  for (const f of filas)
    resultado.set(f.id, {
      efectivoCobrado: Number(f.cobros), efectivoNeto: Number(f.neto), ingresosVarios: Number(f.ingresos),
      gastosEfectivo: Number(f.gastos), devolucionesEfectivo: Number(f.devoluciones), cobrosEnEfectivo: Number(f.cantidad),
      mercadoPagoAlias: Number(f.alias), mercadoPagoQr: Number(f.qr), transferencias: Number(f.transfer),
    });
  return resultado;
}

export async function cobrosDeTurno(m: EntityManager, id: string): Promise<CobrosTurno> {
  return (await cobrosDeTurnos(m, [id])).get(id)!;
}

/**
 * El efectivo que tiene que haber en el cajón: el fondo con que se abrió la caja, más todo lo que
 * entró y salió por sus turnos, más los aportes y retiros de administración. `hasta`: lo que había
 * en ese momento (el corte de las 00:00); sin él, todo lo registrado.
 */
export async function efectivoEnCaja(m: EntityManager, sesionId: string, hasta?: Date): Promise<number> {
  const [fila] = await m.query(`SELECT s."fondoInicial"
    + COALESCE((SELECT SUM(c.amount) FROM cash_entries c JOIN turnos t ON t.id = c."turnoId"
        WHERE t."cashSessionId" = s.id AND ($2::timestamptz IS NULL OR c."createdAt" < $2)), 0)
    + COALESCE((SELECT SUM(v.amount) FROM cash_session_movements v
        WHERE v."sesionId" = s.id AND ($2::timestamptz IS NULL OR v."createdAt" < $2)), 0) AS total
    FROM cash_sessions s WHERE s.id = $1`, [sesionId, hasta ?? null]);
  if (!fila) throw new NotFoundException('Sesión de caja no encontrada.');
  return Number(fila.total);
}

/**
 * El esperado de un turno del esquema anterior, sin caja: su fondo más su propio efectivo. Ya no se
 * abren (12/2026: ninguno abierto en producción); se conserva para cerrar los que queden en una base
 * vieja sin recalcular su historia.
 */
export async function efectivoEsquemaAnterior(m: EntityManager, turno: { id: string; fondoInicial: number; cashVersion: number }) {
  const [fila] = turno.cashVersion === 2
    ? await m.query(`SELECT COALESCE(SUM(amount), 0) AS suma FROM cash_entries WHERE "turnoId" = $1`, [turno.id])
    : await m.query(`SELECT COALESCE(SUM(monto), 0) AS suma FROM movimientos
        WHERE "turnoId" = $1 AND metodo = 'CASH' AND tipo NOT IN ('CORTESIA', 'DESCUENTO')`, [turno.id]);
  return turno.fondoInicial + Number(fila.suma);
}

// La foto del resumen al cerrar. El resumen de un turno abierto se calcula en vivo; el de uno cerrado
// queda como estaba al cerrarlo: un QR o alias que se acredita tarde, una corrección imputada o una
// operación sin conexión que se sincroniza después ya no lo cambian por debajo de su arqueo (contado,
// esperado y diferencia también quedan fijos). Lo que cambió después se informa aparte.
export const CAMPOS_FOTO = ['efectivoCobrado', 'efectivoNeto', 'ingresosVarios', 'gastosEfectivo', 'devolucionesEfectivo', 'cobrosEnEfectivo',
  'mercadoPagoAlias', 'mercadoPagoQr', 'transferencias', 'sueldoRetirado', 'retirosRecaudacion', 'totalRetirado', 'salidas',
  'vehiculosInicio', 'vehiculosFin', 'efectivoParaSiguiente'] as const;
export type ResumenCierre = Record<(typeof CAMPOS_FOTO)[number], number | null> & { tomadaEl: string };

export function fotoDe(resumen: Record<string, unknown>, tomadaEl = new Date()): ResumenCierre {
  const foto = { tomadaEl: tomadaEl.toISOString() } as ResumenCierre;
  for (const campo of CAMPOS_FOTO) {
    const valor = resumen[campo];
    foto[campo] = valor == null ? null : Number(valor);
  }
  return foto;
}

const efectivoDe = (r: Pick<CobrosTurno, 'efectivoCobrado' | 'devolucionesEfectivo'>) => Number(r.efectivoCobrado) - Number(r.devolucionesEfectivo ?? 0);
const digitalDe = (r: Pick<CobrosTurno, 'mercadoPagoAlias' | 'mercadoPagoQr' | 'transferencias'>) =>
  Number(r.mercadoPagoAlias) + Number(r.mercadoPagoQr) + Number(r.transferencias);

/** Lo que cambió en los cobros del turno después de la foto; null si nada. */
export function cambiosPosteriores(foto: ResumenCierre, vivo: CobrosTurno) {
  const efectivo = efectivoDe(vivo) - efectivoDe(foto as unknown as CobrosTurno);
  const digital = digitalDe(vivo) - digitalDe(foto as unknown as CobrosTurno);
  return efectivo || digital ? { efectivo, digital } : null;
}
