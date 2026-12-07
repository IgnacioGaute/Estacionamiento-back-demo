import type { EntityManager } from 'typeorm';
import { recaudacionDeTurnos, sumarRecaudacion, totalRecaudacion } from './recaudacion';
import { limpiarAnalisis } from '../assistant/analisis-recaudacion';

type FilaPrueba = Record<string, unknown> & { id: string };
const fila = (extra: FilaPrueba): FilaPrueba => ({ estado: 'CERRADO', detalle: true, cierreCaja: true, diferencia: 0, efectivoContado: 100, resumenCierre: null,
  efectivo: '0', cobrosEfectivo: '0', alias: '0', qr: '0', transfer: '0', ...extra });
// La consulta de los turnos y la del libro (cobrosDeTurnos, con unnest), cada una con lo suyo.
const manager = (filas: FilaPrueba[]) => ({ query: jest.fn(async (sql: string, [ids]: [string[]]) => sql.includes('unnest')
  ? filas.filter(f => ids.includes(f.id)).map(f => ({ id: f.id, neto: f.efectivo, cobros: f.efectivo, gastos: 0, ingresos: 0, devoluciones: 0,
    cantidad: f.cobrosEfectivo, alias: f.alias, qr: f.qr, transfer: f.transfer }))
  : filas) }) as unknown as EntityManager;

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

describe('la foto del cierre y las jornadas', () => {
  test('un turno cerrado con foto usa lo cobrado al cerrar, aunque después haya entrado algo más', async () => {
    const foto = { efectivoCobrado: 174500, mercadoPagoAlias: 32000, mercadoPagoQr: 0, transferencias: 0, cobrosEnEfectivo: 50, tomadaEl: '2026-12-04T20:00:00Z' };
    const r = await recaudacionDeTurnos(manager([fila({ id: 'foto', diferencia: 500, resumenCierre: foto, efectivo: '190000', alias: '45000' })]), ['foto']);
    expect(r.get('foto')).toMatchObject({ efectivoSistema: 174500, mercadoPagoAlias: 32000, efectivo: 174000, recaudado: 206000, cobrosEfectivo: 50 });
  });

  test('una jornada partida a las 00:00 suma lo cobrado de sus tramos y toma el arqueo del último', async () => {
    const r = await recaudacionDeTurnos(manager([
      fila({ id: 'noche', cierreCaja: false, diferencia: null, efectivoContado: null, efectivo: '40000', qr: '5000' }),
      fila({ id: 'madrugada', diferencia: 1000, efectivo: '20000' }),
    ]), ['noche', 'madrugada']);
    expect(sumarRecaudacion([r.get('noche')!, r.get('madrugada')!])).toMatchObject({
      efectivoSistema: 60000, efectivo: 59000, digital: 5000, recaudado: 64000, recaudadoSistema: 65000, diferencia: 1000, contado: true, sinContar: false });
    expect(sumarRecaudacion([])).toBeNull();
  });
});

describe('texto del análisis', () => {
  test('quita títulos y bloques de código y unifica las viñetas', () => {
    expect(limpiarAnalisis('## Resumen\nSe recaudó **$ 1.000**.\n\n\n* uno\n• dos\n```\n- tres')).toBe('Resumen\nSe recaudó **$ 1.000**.\n\n- uno\n- dos\n- tres');
  });
});
