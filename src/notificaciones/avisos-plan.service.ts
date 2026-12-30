import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { createHash } from 'node:crypto';
import { DataSource } from 'typeorm';
import dayjs from 'dayjs';
import { publishAutomaticNote } from 'src/notes/automatic-note';
import { hoyAR, sumarDias, ZONA } from 'src/saas/estado-cuenta';
import { SuscripcionesService } from 'src/saas/suscripciones.service';
import { NotificacionesService } from './notificaciones.service';

// Los mismos días que la franja de arriba de la pantalla (cuentaConAlerta en el front).
const DIAS_ANTES = 3;
// Una cuenta cortada hace más tiempo ya lo sabe: la franja se lo dice en cada pantalla.
const DIAS_SUSPENDIDA = 7;

type Situacion = NonNullable<Awaited<ReturnType<SuscripcionesService['situacion']>>>;
type Cuenta = { empresaId: string; suspendidaEl: Date | null; playas: string[] };
const fecha = (f: string | null) => dayjs(f).format('DD/MM/YYYY');

/**
 * Qué hay que decirle hoy al administrador sobre el plan, o null si no hay nada. El texto lleva fechas
 * y no «en 3 días»: así cambia solo cuando pasa a otra etapa, y un texto igual no vuelve a notificar.
 */
export function avisoDelPlan(c: Situacion, suspendidaEl: Date | null, hoy = hoyAR()): { titulo: string; texto: string } | null {
  const vence = fecha(c.proximoVencimiento);
  const corte = c.suspendeEl ? ` Si no se paga, la cuenta se suspende el ${fecha(c.suspendeEl)}.` : '';
  switch (c.estado) {
    case 'PRUEBA':
      return (c.diasParaVencer ?? 99) <= DIAS_ANTES
        ? { titulo: 'La prueba gratis está por terminar', texto: `Termina el ${fecha(c.venceEl)}. Para seguir usando el sistema, el primer pago vence el ${vence}.` }
        : null;
    case 'AL_DIA':
      // Con débito automático se cobra solo.
      return !c.conDebito && (c.diasParaVencer ?? 99) <= DIAS_ANTES
        ? { titulo: 'El plan está por vencer', texto: `El pago del plan del sistema vence el ${vence}.` }
        : null;
    case 'VENCIDA':
      if (!c.diasDeAtraso)
        // El día del vencimiento MercadoPago todavía está cobrando el débito.
        return c.conDebito ? null : { titulo: 'Hoy vence el plan', texto: `El pago del plan del sistema vence hoy, ${vence}.` };
      if (c.suspendeEl && hoy === sumarDias(c.suspendeEl, -1))
        return { titulo: 'Mañana se suspende la cuenta', texto: `El pago del plan venció el ${vence}. Pagalo hoy para que la cuenta no se suspenda mañana.` };
      return c.conDebito
        ? { titulo: 'No se pudo cobrar el plan', texto: `MercadoPago no pudo cobrar el plan de la tarjeta. Lo vuelve a intentar estos días.${corte}` }
        : { titulo: 'El pago del plan está atrasado', texto: `Venció el ${vence}.${corte}` };
    case 'SUSPENDIDA':
      return c.motivoSuspension === 'FALTA_DE_PAGO' && suspendidaEl && Date.now() - suspendidaEl.getTime() < DIAS_SUSPENDIDA * 86_400_000
        ? { titulo: 'La cuenta se suspendió', texto: 'Por falta de pago del plan. Se pueden registrar salidas y cerrar el turno; al pagar se reactiva sola.' }
        : null;
    default:
      return null;
  }
}

/**
 * El plan que la empresa le paga a la plataforma: le avisa a su administración que está por vencer, que
 * venció o que se suspendió. Las fechas salen de estado-cuenta.ts, igual que en Mi plan.
 *
 * Un aviso por vencimiento en cada playa, que se actualiza al cambiar de etapa, y una sola notificación
 * por administrador. Correr cada hora es para recuperarse de una caída: sin cambios no hace nada.
 */
@Injectable()
export class AvisosPlanService {
  private readonly logger = new Logger(AvisosPlanService.name);

  constructor(
    private readonly ds: DataSource,
    private readonly suscripciones: SuscripcionesService,
    private readonly notificaciones: NotificacionesService,
  ) {}

  @Cron('0 9-20 * * *', { timeZone: ZONA })
  async revisar() {
    // Sin tenantContext, con el rol dueño: recorre las cuentas de todas las empresas.
    const cuentas: Cuenta[] = await this.ds.query(
      `SELECT e.id AS "empresaId", s."suspendidaEl", array_agg(p.id::text ORDER BY p.nombre, p.id) AS playas
       FROM empresas e JOIN suscripciones s ON s."empresaId" = e.id JOIN playas p ON p."empresaId" = e.id
       WHERE e.estado IN ('ACTIVA', 'SUSPENDIDA') GROUP BY e.id, s."suspendidaEl"`,
    );
    for (const cuenta of cuentas) {
      try {
        await this.revisarCuenta(cuenta);
      } catch (error) {
        this.logger.error(`No se pudo avisar del plan de la empresa ${cuenta.empresaId}: ${error instanceof Error ? error.message : error}`);
      }
    }
  }

  private async revisarCuenta({ empresaId, suspendidaEl, playas }: Cuenta) {
    const situacion = await this.suscripciones.situacion(empresaId);
    if (!situacion) return;
    const aviso = avisoDelPlan(situacion, suspendidaEl);
    const clave = `plan:${empresaId}:${situacion.proximoVencimiento}`;
    const publicado = await this.ds.transaction(async (m) => {
      // Lo que ya se pagó (o se corrió) queda en la cartelera, pero no para revisar.
      await m.query(
        `UPDATE notes SET "paraRevisar" = false WHERE "paraRevisar" AND "sourceKey" LIKE $1 AND ($2::text IS NULL OR "sourceKey" NOT LIKE $2)`,
        [`plan:${empresaId}:%`, aviso ? `${clave}:%` : null],
      );
      let cambio = false;
      for (const playaId of aviso ? playas : [])
        cambio = (await publishAutomaticNote(m, {
          sourceKey: `${clave}:${playaId}`, origin: 'Plan del sistema', sourceType: 'PLATAFORMA',
          // El mismo en todas las playas: leerlo en una lo marca en las demás (notes.service).
          sourceId: createHash('md5').update(clave).digest('hex'),
          context: aviso!.titulo, description: aviso!.texto, sinAutor: true, soloAdmin: true,
          destino: { empresaId, playaId, userId: '', role: 'ADMIN' },
        })) || cambio;
      return cambio;
    });
    if (aviso && publicado)
      await this.notificaciones.aLosAdministradores(empresaId, {
        titulo: aviso.titulo, cuerpo: aviso.texto, etiqueta: clave,
        ruta: situacion.estado === 'PRUEBA' ? '/admin/plan' : '/admin/plan/pagar',
      });
  }
}
