import { EntityManager } from 'typeorm';

// Lo recaudado en un turno según lo que contó el operador: para la administración es más confiable
// que lo que registró el sistema. El efectivo es lo cobrado en efectivo según el sistema, menos lo
// que faltó o más lo que sobró en el arqueo (diferencia = esperado − contado). Lo digital (Mercado
// Pago y transferencias) no se cuenta en la caja: va como lo registró el sistema.
//
// Sin arqueo propio (un corte de las 00:00 que cerró la caja sin contar, o un turno que dejó la caja
// compartida abierta) el efectivo es el del sistema. En una caja compartida la diferencia es de toda
// la caja y se le imputa a quien la cerró y contó: la suma del período sigue siendo exacta.
export type RecaudacionTurno = {
  efectivoSistema: number;
  mercadoPagoAlias: number;
  mercadoPagoQr: number;
  transferencias: number;
  digital: number;
  diferencia: number | null;
  // Tiene arqueo propio: su efectivo sale de lo contado.
  contado: boolean;
  // Cerró la caja sin contar: su efectivo es solo el del sistema y se avisa.
  sinContar: boolean;
  efectivo: number;
  recaudado: number;
  recaudadoSistema: number;
  cobrosEfectivo: number;
};

export type TotalesRecaudacion = {
  cierres: number;
  recaudado: number;
  recaudadoSistema: number;
  efectivo: number;
  efectivoSinContar: number;
  mercadoPagoAlias: number;
  mercadoPagoQr: number;
  transferencias: number;
  faltantes: { monto: number; turnos: number };
  sobrantes: { monto: number; turnos: number };
};

type Fila = { id: string; estado: string; detalle: boolean; cierreCaja: boolean; diferencia: number | null; efectivoContado: number | null;
  efectivo: string | number; cobrosEfectivo: string | number; alias: string | number; qr: string | number; transfer: string | number };

// Los cobros con el mismo criterio que el resumen del turno (shiftSummary): lo devuelto de un
// anticipo y las correcciones de medio de pago cambian lo cobrado en efectivo.
export async function recaudacionDeTurnos(m: EntityManager, ids: string[]): Promise<Map<string, RecaudacionTurno>> {
  const resultado = new Map<string, RecaudacionTurno>();
  if (!ids.length) return resultado;
  const filas: Fila[] = await m.query(`
    SELECT t.id, t.estado::text AS estado, t."fechaOperativa" IS NOT NULL AS detalle, t."cierreCaja", t.diferencia, t."efectivoContado",
      COALESCE(c.cobros, 0) AS efectivo, COALESCE(c.cantidad, 0) AS "cobrosEfectivo",
      COALESCE(p.alias, 0) AS alias, COALESCE(p.qr, 0) AS qr, COALESCE(p.transfer, 0) AS transfer
    FROM turnos t
    LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(GREATEST(e.amount, 0)) FILTER (WHERE e.categoria = 'COBRO'), 0)
        + COALESCE(SUM(e.amount) FILTER (WHERE e.categoria IN ('DEVOLUCION_ANTICIPO', 'CORRECCION')), 0) AS cobros,
        COUNT(*) FILTER (WHERE e.categoria = 'COBRO' AND e.amount > 0) AS cantidad
      FROM cash_entries e WHERE e."turnoId" = t.id
    ) c ON true
    LEFT JOIN LATERAL (
      SELECT SUM(x.amount) FILTER (WHERE x.medio = 'ALIAS') AS alias, SUM(x.amount) FILTER (WHERE x.medio = 'QR') AS qr,
        SUM(x.amount) FILTER (WHERE x.medio = 'TRANSFER') AS transfer
      FROM (
        SELECT CASE WHEN mv.metodo = 'MERCADOPAGO' THEN 'QR'
          WHEN mv.referencia LIKE 'Transferencia MercadoPago %' THEN 'ALIAS' ELSE mv.metodo::text END AS medio, mv.monto AS amount
        FROM movimientos mv WHERE mv."turnoId" = t.id AND mv.tipo NOT IN ('CORTESIA', 'DESCUENTO') AND mv.metodo <> 'CASH'
        UNION ALL SELECT tp.medio::text, tp.amount FROM turno_payments tp WHERE tp."turnoId" = t.id
      ) x
    ) p ON true
    WHERE t.id = ANY($1::uuid[])`, [ids]);
  for (const f of filas) {
    // Un turno abierto todavía no tiene recaudación (y mostrar lo cobrado dejaría adivinar lo esperado
    // antes del arqueo ciego); el esquema anterior no registraba los cobros por turno.
    if (f.estado !== 'CERRADO' || !f.detalle) continue;
    const efectivoSistema = Number(f.efectivo);
    const mercadoPagoAlias = Number(f.alias);
    const mercadoPagoQr = Number(f.qr);
    const transferencias = Number(f.transfer);
    const digital = mercadoPagoAlias + mercadoPagoQr + transferencias;
    const contado = f.efectivoContado != null && f.diferencia != null;
    const diferencia = contado ? Number(f.diferencia) : null;
    const efectivo = efectivoSistema - (diferencia ?? 0);
    resultado.set(f.id, { efectivoSistema, mercadoPagoAlias, mercadoPagoQr, transferencias, digital, diferencia, contado,
      sinContar: !contado && f.cierreCaja, efectivo, recaudado: efectivo + digital, recaudadoSistema: efectivoSistema + digital,
      cobrosEfectivo: Number(f.cobrosEfectivo) });
  }
  return resultado;
}

export function totalRecaudacion(turnos: Iterable<RecaudacionTurno>): TotalesRecaudacion {
  const total: TotalesRecaudacion = { cierres: 0, recaudado: 0, recaudadoSistema: 0, efectivo: 0, efectivoSinContar: 0, mercadoPagoAlias: 0,
    mercadoPagoQr: 0, transferencias: 0, faltantes: { monto: 0, turnos: 0 }, sobrantes: { monto: 0, turnos: 0 } };
  for (const r of turnos) {
    total.cierres++;
    total.recaudado += r.recaudado;
    total.recaudadoSistema += r.recaudadoSistema;
    total.efectivo += r.efectivo;
    if (r.sinContar) total.efectivoSinContar += r.efectivoSistema;
    total.mercadoPagoAlias += r.mercadoPagoAlias;
    total.mercadoPagoQr += r.mercadoPagoQr;
    total.transferencias += r.transferencias;
    if (r.diferencia != null && r.diferencia > 0) { total.faltantes.monto += r.diferencia; total.faltantes.turnos++; }
    if (r.diferencia != null && r.diferencia < 0) { total.sobrantes.monto -= r.diferencia; total.sobrantes.turnos++; }
  }
  return total;
}
