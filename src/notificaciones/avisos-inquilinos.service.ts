import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DataSource, EntityManager } from 'typeorm';
import dayjs from 'dayjs';
import { CuentasService } from 'src/cuentas/cuentas.service';
import { hoy, mesLargo, plataTexto } from 'src/cuentas/libro';
import { publishAutomaticNote } from 'src/notes/automatic-note';
import { tenantContext } from 'src/tenancy/tenant-context';
import { NotificacionesService } from './notificaciones.service';

// Quién ya avisó: lo que se notificó se guarda en deudas_vistas como si lo hubiera visto esta
// «persona» (nadie tiene este id), así una deuda se avisa una vez y vuelve a avisarse solo si cambia
// de tramo o es otro atraso. No toca lo que vio cada administrador.
export const SISTEMA = '00000000-0000-0000-0000-000000000000';
// Un inquilino con deuda y sin pagos en este tiempo está inactivo: el resumen semanal lo nombra.
const DIAS_SIN_PAGAR = 30;
// Los abonos del mes sin cargar se avisan recién desde este día, y después una vez por semana.
const DIA_ABONOS = 5;
const MAXIMO_EN_LISTA = 15;

type Deudor = Awaited<ReturnType<CuentasService['deudasParaAvisar']>>['deudores'][number];
type Publicado = { titulo: string; etiqueta: string };

const plural = (n: number, uno: string, varios: string) => `${n} ${n === 1 ? uno : varios}`;
const fechaAR = (f: string) => dayjs(f).format('DD/MM/YYYY');
const nombreDe = (d: Deudor) => [d.nombre, d.apellido].filter(Boolean).join(' ') || 'Sin nombre';
const lista = (renglones: string[]) => [
  ...renglones.slice(0, MAXIMO_EN_LISTA).map((r) => `• ${r}`),
  ...(renglones.length > MAXIMO_EN_LISTA ? [`Y ${renglones.length - MAXIMO_EN_LISTA} más.`] : []),
].join('\n');
const atraso = (d: Deudor) =>
  d.tramo === 'VENCIDO_MAS' ? 'más de 60 días de atraso' : d.tramo === 'VENCIDO_60' ? 'más de 30 días de atraso' : `venció el ${fechaAR(d.vencidoDesde)}`;

/**
 * Los avisos automáticos de inquilinos, solo para la administración: se publican en Avisos y, a quien
 * activó las notificaciones, le llegan al celular.
 *
 * - Cada día, las deudas nuevas y las que pasaron de 30 o de 60 días.
 * - Los lunes, en su lugar, el resumen de todos los que siguen debiendo y desde cuándo no pagan.
 * - Desde el día 5, si faltan cargar abonos del mes (una vez por semana hasta que se carguen).
 *
 * Corre cada hora entre las 9 y las 20 para recuperarse si el servidor estaba caído a las 9: cada aviso
 * tiene su clave por día o por semana, así que repetir la revisión (o tener dos instancias) no publica
 * dos veces.
 */
@Injectable()
export class AvisosInquilinosService {
  private readonly logger = new Logger(AvisosInquilinosService.name);

  constructor(
    private readonly ds: DataSource,
    private readonly cuentas: CuentasService,
    private readonly notificaciones: NotificacionesService,
  ) {}

  @Cron('0 9-20 * * *', { timeZone: 'America/Argentina/Buenos_Aires' })
  async revisar() {
    // Sin tenantContext, con el rol dueño: recorre todas las empresas activas con la sección prendida.
    const playas: { id: string; nombre: string; empresaId: string }[] = await this.ds.query(
      `SELECT p.id, p.nombre, p."empresaId" FROM playas p JOIN empresas e ON e.id = p."empresaId"
       WHERE e.estado = 'ACTIVA' AND p.modalidad <> 'GRATUITO' AND (p.modulos->>'inquilinos')::boolean IS TRUE`,
    );
    for (const playa of playas) {
      try {
        await this.revisarPlaya(playa);
      } catch (error) {
        this.logger.error(`No se pudieron revisar los inquilinos de ${playa.id}: ${error instanceof Error ? error.message : error}`);
      }
    }
  }

  async revisarPlaya(playa: { id: string; nombre: string; empresaId: string }) {
    const scope = { playaId: playa.id, empresaId: playa.empresaId, userId: SISTEMA, role: 'ADMIN' };
    const publicados = await tenantContext.run(scope, () =>
      this.ds.transaction(async (m) => {
        await m.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`avisos-inquilinos:${playa.id}`]);
        return [await this.deudas(m, playa.id), await this.abonos(m, playa.id)].filter((p): p is Publicado => !!p);
      }));
    // Recién con el aviso confirmado. Sin nombres ni importes: se ve con el celular bloqueado.
    for (const p of publicados)
      await this.notificaciones.aLosAdministradores(playa.empresaId, {
        titulo: p.titulo,
        cuerpo: `${playa.nombre} · Tocá para ver el detalle en Avisos.`,
        ruta: '/notes',
        playaId: playa.id,
        etiqueta: `${p.etiqueta}:${playa.id}`,
      });
    return publicados;
  }

  private async deudas(m: EntityManager, playaId: string): Promise<Publicado | null> {
    const fecha = hoy();
    const clave = `inquilinos:deudas:${playaId}:${fecha}`;
    // Uno por día: si más tarde se carga una deuda vieja, entra en el de mañana.
    const [ya] = await m.query('SELECT 1 FROM notes WHERE "sourceKey" = $1', [clave]);
    if (ya) return null;
    const { deudores, total } = await this.cuentas.deudasParaAvisar(m);
    const semanal = dayjs(fecha).day() === 1;
    const nuevas = deudores.filter((d) => d.nuevo);
    if (!deudores.length || (!semanal && !nuevas.length)) return null;

    let origin: string, context: string, description: string, titulo: string;
    if (semanal) {
      const limite = dayjs(fecha).subtract(DIAS_SIN_PAGAR, 'day').format('YYYY-MM-DD');
      const inactivos = deudores.filter((d) => !d.ultimoPago || d.ultimoPago < limite).length;
      origin = 'Resumen de inquilinos';
      context = `${plural(deudores.length, 'inquilino', 'inquilinos')} con deuda vencida · ${plataTexto(total)}${inactivos ? ` · ${inactivos} sin pagos hace más de ${DIAS_SIN_PAGAR} días` : ''}`;
      description = lista(deudores.map((d) =>
        `${nombreDe(d)}: ${plataTexto(d.vencido)}, ${atraso(d)}. ${d.ultimoPago ? `Último pago: ${fechaAR(d.ultimoPago)}` : 'Sin pagos registrados'}.`));
      titulo = `${plural(deudores.length, 'inquilino sigue', 'inquilinos siguen')} con deuda vencida`;
    } else {
      origin = 'Deuda vencida de inquilinos';
      context = `${plural(nuevas.length, 'inquilino', 'inquilinos')} · ${plataTexto(nuevas.reduce((t, d) => t + d.vencido, 0))}`;
      description = lista(nuevas.map((d) => `${nombreDe(d)}: ${plataTexto(d.vencido)}, ${atraso(d)}.`));
      titulo = plural(nuevas.length, 'inquilino con deuda vencida', 'inquilinos con deuda vencida');
    }
    await publishAutomaticNote(m, { sourceKey: clave, origin, sourceType: 'INQUILINOS', sourceId: null, context, description, sinAutor: true, soloAdmin: true, unica: true });
    await this.cuentas.darPorAvisadas(m, deudores);
    return { titulo, etiqueta: 'deudas' };
  }

  private async abonos(m: EntityManager, playaId: string): Promise<Publicado | null> {
    const dia = Number(hoy().slice(8, 10));
    if (dia < DIA_ABONOS) return null;
    const mes = hoy().slice(0, 7);
    const clave = `inquilinos:abonos:${playaId}:${mes}:${Math.floor((dia - DIA_ABONOS) / 7)}`;
    const [ya] = await m.query('SELECT 1 FROM notes WHERE "sourceKey" = $1', [clave]);
    if (ya) return null;
    const { cantidad, total } = await this.cuentas.abonosSinCargar(m);
    if (!cantidad) return null;
    await publishAutomaticNote(m, {
      sourceKey: clave, origin: 'Abonos sin cargar', sourceType: 'INQUILINOS', sourceId: null, sinAutor: true, soloAdmin: true, unica: true,
      context: `${mesLargo(mes)} · ${plural(cantidad, 'inquilino', 'inquilinos')} · ${plataTexto(total)}`,
      description: `Todavía no se ${cantidad === 1 ? 'cargó el abono' : 'cargaron los abonos'} de ${mesLargo(mes)} de ${plural(cantidad, 'inquilino', 'inquilinos')}. Hasta que se carguen no figuran como deuda. Se cargan desde Inquilinos → Cargar abonos.`,
    });
    return { titulo: `Faltan cargar abonos de ${mesLargo(mes)}`, etiqueta: 'abonos' };
  }
}
