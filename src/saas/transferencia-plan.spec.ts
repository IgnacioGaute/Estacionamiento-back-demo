import {
  decidirPedido,
  GRACIA_TARDIA_MS,
  importeConCentavos,
  PedidoTransferencia,
  TransferenciaRecibida,
} from './transferencia-plan';

const hora = (min: number) => new Date(Date.UTC(2026, 10, 30, 15, min));
const pedido = (extra: Partial<PedidoTransferencia> = {}): PedidoTransferencia => ({
  importe: 70000.37,
  base: 70000,
  buscarDesde: hora(0),
  vence: hora(30),
  estado: 'ESPERANDO',
  ...extra,
});
const transferencia = (operacionId: string, importe: number, min = 5): TransferenciaRecibida => ({
  operacionId,
  importe,
  fecha: hora(min),
});

describe('transferencia al alias para pagar el plan', () => {
  it('los centavos nunca repiten los de otro pedido abierto', () => {
    expect(importeConCentavos(70000, [], () => 0)).toBe(70000.01);
    expect(importeConCentavos(70000, [70000.01, 70000.02], () => 0)).toBe(70000.03);
    const todos = Array.from({ length: 98 }, (_, i) => 70000 + (i + 1) / 100);
    expect(importeConCentavos(70000, todos, () => 0.99)).toBe(70000.99);
    expect(() => importeConCentavos(70000, [...todos, 70000.99])).toThrow();
    // Otro importe base no ocupa los centavos de este.
    expect(importeConCentavos(70000, [68000.01], () => 0)).toBe(70000.01);
  });

  it('una sola transferencia por el importe exacto se confirma', () => {
    expect(decidirPedido(pedido(), [transferencia('A', 70000.37)])).toEqual({
      tipo: 'CONFIRMAR',
      operacionId: 'A',
      fecha: hora(5),
    });
  });

  it('sin transferencias, o de otros importes, sigue esperando', () => {
    expect(decidirPedido(pedido(), [])).toEqual({ tipo: 'ESPERAR' });
    expect(decidirPedido(pedido(), [transferencia('A', 70000.38), transferencia('B', 500)])).toEqual({ tipo: 'ESPERAR' });
  });

  it('dos transferencias del mismo importe exacto no se eligen solas', () => {
    expect(decidirPedido(pedido(), [transferencia('A', 70000.37), transferencia('B', 70000.37, 6)])).toEqual({
      tipo: 'REVISION',
      motivo: 'VARIAS_TRANSFERENCIAS',
      operaciones: ['A', 'B'],
    });
  });

  it('el importe redondo, sin los centavos, va a revisión: puede ser de otra empresa que debe lo mismo', () => {
    expect(decidirPedido(pedido(), [transferencia('A', 70000)])).toEqual({
      tipo: 'REVISION',
      motivo: 'SIN_CENTAVOS',
      operaciones: ['A'],
    });
    // Si además llegó la exacta, esa es la suya.
    expect(decidirPedido(pedido(), [transferencia('A', 70000), transferencia('B', 70000.37)]).tipo).toBe('CONFIRMAR');
  });

  it('lo de antes de pedirlo no cuenta; lo que llega hasta un día después de vencer, sí', () => {
    expect(decidirPedido(pedido(), [{ operacionId: 'A', importe: 70000.37, fecha: new Date(hora(0).getTime() - 10 * 60_000) }])).toEqual({ tipo: 'ESPERAR' });
    const tarde = new Date(hora(30).getTime() + GRACIA_TARDIA_MS - 60_000);
    expect(decidirPedido(pedido(), [{ operacionId: 'A', importe: 70000.37, fecha: tarde }]).tipo).toBe('CONFIRMAR');
    const muyTarde = new Date(hora(30).getTime() + GRACIA_TARDIA_MS + 60_000);
    expect(decidirPedido(pedido(), [{ operacionId: 'A', importe: 70000.37, fecha: muyTarde }])).toEqual({ tipo: 'ESPERAR' });
  });

  it('un pedido en revisión nunca se confirma solo', () => {
    expect(decidirPedido(pedido({ estado: 'REVISION' }), [transferencia('A', 70000.37)])).toEqual({
      tipo: 'REVISION',
      motivo: 'YA_EN_REVISION',
      operaciones: ['A'],
    });
  });
});
