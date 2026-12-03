import type { EntityManager } from 'typeorm';
import { recaudacionDeTurnos, totalRecaudacion } from './recaudacion';
import { limpiarAnalisis } from '../assistant/analisis-recaudacion';

const fila = (extra: Record<string, unknown>) => ({ estado: 'CERRADO', detalle: true, cierreCaja: true, diferencia: 0, efectivoContado: 100,
  efectivo: '0', cobrosEfectivo: '0', alias: '0', qr: '0', transfer: '0', ...extra });
const manager = (filas: unknown[]) => ({ query: jest.fn().mockResolvedValue(filas) }) as unknown as EntityManager;

describe('lo recaudado según lo que contó el operador', () => {
  test('el efectivo es lo cobrado menos lo que faltó o más lo que sobró; lo digital va como lo registró el sistema', async () => {
    const r = await recaudacionDeTurnos(manager([
      fila({ id: 'falto', diferencia: 500, efectivo: '174500', cobrosEfectivo: '52', alias: '32000', qr: '8500', transfer: '6000' }),
      fila({ id: 'sobro', diferencia: -28400, efectivo: '158000', alias: '51200' }),
    ]), ['falto', 'sobro']);
    expect(r.get('falto')).toMatchObject({ efectivo: 174000, digital: 46500, recaudado: 220500, recaudadoSistema: 221000, contado: true, sinContar: false, cobrosEfectivo: 52 });
    expect(r.get('sobro')).toMatchObject({ efectivo: 186400, recaudado: 237600, recaudadoSistema: 209200 });
  });

  test('un corte que cerró la caja sin contar usa la cifra del sistema y se marca; uno que deja la caja abierta no', async () => {
    const r = await recaudacionDeTurnos(manager([
      fila({ id: 'corte', diferencia: null, efectivoContado: null, efectivo: '24500', alias: '6000' }),
      fila({ id: 'sigue', diferencia: null, efectivoContado: null, cierreCaja: false, efectivo: '9000' }),
    ]), ['corte', 'sigue']);
    expect(r.get('corte')).toMatchObject({ efectivo: 24500, recaudado: 30500, diferencia: null, contado: false, sinContar: true });
    expect(r.get('sigue')).toMatchObject({ recaudado: 9000, sinContar: false });
  });

  test('sin recaudación para turnos abiertos (arqueo ciego) ni del esquema anterior', async () => {
    const r = await recaudacionDeTurnos(manager([fila({ id: 'abierto', estado: 'ABIERTO', efectivo: '5000' }), fila({ id: 'viejo', detalle: false })]), ['abierto', 'viejo']);
    expect(r.size).toBe(0);
    expect(await recaudacionDeTurnos(manager([]), [])).toEqual(new Map());
  });

  test('el total separa faltantes y sobrantes y lo que se cerró sin contar', async () => {
    const r = await recaudacionDeTurnos(manager([
      fila({ id: 'a', diferencia: 500, efectivo: '174500', alias: '46500' }),
      fila({ id: 'b', diferencia: 17100, efectivo: '238100', transfer: '38400' }),
      fila({ id: 'c', diferencia: -28400, efectivo: '158000', qr: '51200' }),
      fila({ id: 'd', diferencia: null, efectivoContado: null, efectivo: '24500' }),
    ]), ['a', 'b', 'c', 'd']);
    expect(totalRecaudacion(r.values())).toEqual({
      cierres: 4, recaudado: 220500 + 259400 + 237600 + 24500, recaudadoSistema: 221000 + 276500 + 209200 + 24500,
      efectivo: 174000 + 221000 + 186400 + 24500, efectivoSinContar: 24500, mercadoPagoAlias: 46500, mercadoPagoQr: 51200, transferencias: 38400,
      faltantes: { monto: 17600, turnos: 2 }, sobrantes: { monto: 28400, turnos: 1 },
    });
  });
});

describe('texto del análisis', () => {
  test('quita títulos y bloques de código y unifica las viñetas', () => {
    expect(limpiarAnalisis('## Resumen\nSe recaudó **$ 1.000**.\n\n\n* uno\n• dos\n```\n- tres')).toBe('Resumen\nSe recaudó **$ 1.000**.\n\n- uno\n- dos\n- tres');
  });
});
