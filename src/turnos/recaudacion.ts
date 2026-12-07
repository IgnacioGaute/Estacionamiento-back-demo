import { EntityManager } from 'typeorm';
import { cobrosDeTurnos, type CobrosTurno, type ResumenCierre } from './libro-turno';

// Lo recaudado en un turno según lo que contó el operador: para la administración es más confiable
// que lo que registró el sistema. El efectivo es lo cobrado en efectivo según el sistema, menos lo
// que faltó o más lo que sobró en el arqueo (diferencia = esperado − contado). Lo digital (Mercado
// Pago y transferencias) no se cuenta en la caja: va como lo registró el sistema.
//
// Lo cobrado sale del libro del turno (libro-turno.ts): de la foto que se guardó al cerrar o, en los
// cierres anteriores a la foto, del cálculo en vivo. Sin arqueo propio (un corte de las 00:00 que
// cerró la caja sin contar, o un tramo que siguió después de las 00:00) el efectivo es el del sistema.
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
  resumenCierre: ResumenCierre | null };

export async function recaudacionDeTurnos(m: EntityManager, ids: string[]): Promise<Map<string, RecaudacionTurno>> {
  const resultado = new Map<string, RecaudacionTurno>();
  if (!ids.length) return resultado;
  const filas: Fila[] = await m.query(`
    SELECT t.id, t.estado::text AS estado, t."fechaOperativa" IS NOT NULL AS detalle, t."cierreCaja", t.diferencia, t."efectivoContado", t."resumenCierre"
    FROM turnos t WHERE t.id = ANY($1::uuid[])`, [ids]);
  // Un turno abierto todavía no tiene recaudación (y mostrar lo cobrado dejaría adivinar lo esperado
  // antes del arqueo ciego); el esquema anterior no registraba los cobros por turno.
  const cerradas = filas.filter(f => f.estado === 'CERRADO' && f.detalle);
  const enVivo = await cobrosDeTurnos(m, cerradas.filter(f => !f.resumenCierre).map(f => f.id));
  for (const f of cerradas) {
    const cobros: Pick<CobrosTurno, 'efectivoCobrado' | 'mercadoPagoAlias' | 'mercadoPagoQr' | 'transferencias' | 'cobrosEnEfectivo'> =
      f.resumenCierre ? {
        efectivoCobrado: f.resumenCierre.efectivoCobrado ?? 0, mercadoPagoAlias: f.resumenCierre.mercadoPagoAlias ?? 0,
        mercadoPagoQr: f.resumenCierre.mercadoPagoQr ?? 0, transferencias: f.resumenCierre.transferencias ?? 0,
        cobrosEnEfectivo: f.resumenCierre.cobrosEnEfectivo ?? 0,
      } : enVivo.get(f.id)!;
    const efectivoSistema = cobros.efectivoCobrado;
    const digital = cobros.mercadoPagoAlias + cobros.mercadoPagoQr + cobros.transferencias;
    const contado = f.efectivoContado != null && f.diferencia != null;
    const diferencia = contado ? Number(f.diferencia) : null;
    const efectivo = efectivoSistema - (diferencia ?? 0);
    resultado.set(f.id, { efectivoSistema, mercadoPagoAlias: cobros.mercadoPagoAlias, mercadoPagoQr: cobros.mercadoPagoQr,
      transferencias: cobros.transferencias, digital, diferencia, contado, sinContar: !contado && f.cierreCaja, efectivo,
      recaudado: efectivo + digital, recaudadoSistema: efectivoSistema + digital, cobrosEfectivo: cobros.cobrosEnEfectivo });
  }
  return resultado;
}

/** Suma la recaudación de varios turnos (los tramos de una jornada, o todo un período). */
export function sumarRecaudacion(partes: RecaudacionTurno[]): RecaudacionTurno | null {
  if (!partes.length) return null;
  const suma = (k: 'efectivoSistema' | 'mercadoPagoAlias' | 'mercadoPagoQr' | 'transferencias' | 'digital' | 'efectivo' | 'recaudado' | 'recaudadoSistema' | 'cobrosEfectivo') =>
    partes.reduce((s, p) => s + p[k], 0);
  // El arqueo de la jornada es el de su último tramo (el que contó o cerró la caja).
  const ultimo = partes[partes.length - 1];
  return { efectivoSistema: suma('efectivoSistema'), mercadoPagoAlias: suma('mercadoPagoAlias'), mercadoPagoQr: suma('mercadoPagoQr'),
    transferencias: suma('transferencias'), digital: suma('digital'), diferencia: ultimo.diferencia, contado: ultimo.contado,
    sinContar: ultimo.sinContar, efectivo: suma('efectivo'), recaudado: suma('recaudado'), recaudadoSistema: suma('recaudadoSistema'),
    cobrosEfectivo: suma('cobrosEfectivo') };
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
