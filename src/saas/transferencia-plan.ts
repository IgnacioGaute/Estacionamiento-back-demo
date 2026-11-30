// Las reglas para reconocer una transferencia al alias de la plataforma como el pago del plan de una
// empresa, sin base ni MercadoPago, para probarlas de a una (transferencia-plan.spec.ts).
//
// MercadoPago no informa quién transfirió ni el concepto. Lo que identifica a la empresa es el
// importe: cada pedido abierto lleva centavos propios ($70.000,37), distintos de los de cualquier
// otro pedido abierto (índice único). Una sola transferencia por ese importe exacto, hecha mientras
// el pedido esperaba, se asienta sola. Cualquier duda (dos transferencias de ese importe, o una del
// importe redondo, sin los centavos) pasa a revisión del super admin: nunca se elige solo.

// Cuánto vale el pedido: lo que tarda alguien en hacer la transferencia aunque la deje para el día
// siguiente. Si la empresa vuelve a la pantalla, se renueva con los mismos centavos.
export const HORAS_DEL_PEDIDO = 72;

// Desde cuánto antes de pedirlo cuenta una transferencia: el reloj de MercadoPago y el nuestro.
export const MARGEN_ANTES_MS = 2 * 60 * 1000;

// Una transferencia que llega hasta un día después de vencer el pedido todavía es de esa empresa
// (los centavos siguen siendo suyos hasta que se borra el pedido).
export const GRACIA_TARDIA_MS = 24 * 60 * 60 * 1000;

export type EstadoPedido = 'ESPERANDO' | 'REVISION';

export interface PedidoTransferencia {
  // Lo que hay que transferir, con los centavos que identifican a la empresa.
  importe: number;
  // Lo que se debe, en pesos enteros (la factura).
  base: number;
  buscarDesde: Date;
  vence: Date;
  estado: EstadoPedido;
}

export interface TransferenciaRecibida {
  operacionId: string;
  importe: number;
  fecha: Date;
}

export type DecisionPedido =
  | { tipo: 'ESPERAR' }
  | { tipo: 'CONFIRMAR'; operacionId: string; fecha: Date }
  | {
      tipo: 'REVISION';
      motivo: 'VARIAS_TRANSFERENCIAS' | 'SIN_CENTAVOS' | 'YA_EN_REVISION';
      operaciones: string[];
    };

const mismoImporte = (a: number, b: number) => Math.abs(a - b) < 0.005;

/** El importe con centavos: un pedido nuevo nunca repite el de otro abierto. */
export function importeConCentavos(
  base: number,
  ocupados: number[],
  azar: () => number = Math.random,
): number {
  const libres: number[] = [];
  for (let c = 1; c <= 99; c++) {
    const importe = Math.round(base * 100 + c) / 100;
    if (!ocupados.some((o) => mismoImporte(o, importe))) libres.push(importe);
  }
  if (!libres.length)
    throw new Error('No quedan centavos libres para ese importe.');
  return libres[Math.min(libres.length - 1, Math.floor(azar() * libres.length))];
}

/** Si una transferencia entró mientras el pedido la esperaba (o en la gracia de un día después). */
export function enVentana(p: PedidoTransferencia, t: TransferenciaRecibida) {
  const hora = t.fecha.getTime();
  return (
    hora >= p.buscarDesde.getTime() - MARGEN_ANTES_MS &&
    hora <= p.vence.getTime() + GRACIA_TARDIA_MS
  );
}

/**
 * Qué hacer con un pedido según las transferencias recibidas que todavía no se usaron para ningún
 * pago. Solo confirma con exactamente una transferencia por el importe exacto, con sus centavos.
 */
export function decidirPedido(
  pedido: PedidoTransferencia,
  transferencias: TransferenciaRecibida[],
): DecisionPedido {
  const enFecha = transferencias.filter((t) => enVentana(pedido, t));
  const exactas = enFecha.filter((t) => mismoImporte(t.importe, pedido.importe));
  // Transfirió lo que debía pero sin los centavos: es probable que sea suya, pero el importe
  // redondo puede ser de cualquiera que deba lo mismo. Lo confirma una persona.
  const redondas = enFecha.filter((t) => mismoImporte(t.importe, pedido.base));
  const operaciones = [...exactas, ...redondas].map((t) => t.operacionId);
  if (!operaciones.length) return { tipo: 'ESPERAR' };
  if (pedido.estado === 'REVISION')
    return { tipo: 'REVISION', motivo: 'YA_EN_REVISION', operaciones };
  if (exactas.length > 1)
    return { tipo: 'REVISION', motivo: 'VARIAS_TRANSFERENCIAS', operaciones };
  if (exactas.length === 1)
    return { tipo: 'CONFIRMAR', operacionId: exactas[0].operacionId, fecha: exactas[0].fecha };
  return { tipo: 'REVISION', motivo: 'SIN_CENTAVOS', operaciones };
}
