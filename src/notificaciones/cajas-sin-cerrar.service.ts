import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DataSource } from 'typeorm';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';
import { publishAutomaticNote } from 'src/notes/automatic-note';

dayjs.extend(utc);
dayjs.extend(timezone);

const ZONA = 'America/Argentina/Buenos_Aires';
const UN_DIA = 24 * 60 * 60 * 1000;
type Abierta = { id: string; playaId: string; empresaId: string; caja: string; operador: string | null; desde: Date };

/**
 * Cajas que nadie cierra: con «Sigue trabajando» el corte de las 00:00 parte el turno en tramos, pero
 * la caja (cash_sessions) sigue siendo la misma y nadie cuenta el efectivo. Desde que lleva un día
 * abierta se le avisa a la administración, una vez por cada día que pasa. La idea es cerrarla y volver a
 * abrirla cada día; al operador se lo recuerda la pantalla de su turno.
 *
 * Es un solo aviso por apertura de caja, que se actualiza («hace 2 días», «hace 3 días») y vuelve a
 * quedar para revisar; repetir la revisión sin que haya pasado otro día no cambia el texto y por eso no
 * notifica de nuevo. No toca la caja: cerrarla exige contar.
 */
@Injectable()
export class CajasSinCerrarService {
  private readonly logger = new Logger(CajasSinCerrarService.name);

  constructor(private readonly ds: DataSource) {}

  @Cron('0 9-20 * * *', { timeZone: ZONA })
  async revisar() {
    const ahora = Date.now();
    // Sin tenantContext, con el rol dueño: recorre las cajas de todas las empresas activas.
    const cajas: Abierta[] = await this.ds.query(
      `SELECT s.id, s."playaId", p."empresaId", c.nombre AS caja, s."fechaApertura" AS desde,
         (SELECT t.nombre FROM turnos t WHERE t."cashSessionId" = s.id AND t.estado = 'ABIERTO' ORDER BY t."fechaApertura" DESC LIMIT 1) AS operador
       FROM cash_sessions s JOIN playas p ON p.id = s."playaId" JOIN empresas e ON e.id = p."empresaId"
       JOIN cash_registers c ON c.id = s."cajaId"
       WHERE s.estado = 'ABIERTO' AND e.estado = 'ACTIVA' AND s."fechaApertura" <= $1`,
      [new Date(ahora - UN_DIA)],
    );
    for (const caja of cajas) {
      try {
        await this.avisar(caja, Math.floor((ahora - caja.desde.getTime()) / UN_DIA));
      } catch (error) {
        this.logger.error(`No se pudo avisar la caja sin cerrar ${caja.id}: ${error instanceof Error ? error.message : error}`);
      }
    }
  }

  private avisar(c: Abierta, dias: number) {
    const hace = dias === 1 ? 'hace 1 día' : `hace ${dias} días`;
    const quien = c.operador ? ` de ${c.operador}` : '';
    return publishAutomaticNote(this.ds.manager, {
      sourceKey: `caja-sin-cerrar:${c.id}`, origin: 'Caja sin cerrar', sourceType: 'CAJA', sourceId: c.id,
      context: [c.caja, c.operador].filter(Boolean).join(' · '),
      description: `Está abierta desde el ${dayjs(c.desde).tz(ZONA).format('DD/MM/YYYY [a las] HH:mm')}, ${hace}. Hay que cerrarla contando el efectivo y volver a abrirla: la idea es hacerlo cada día.`,
      sinAutor: true, soloAdmin: true,
      destino: { empresaId: c.empresaId, playaId: c.playaId, userId: '', role: 'ADMIN' },
      notificar: { titulo: `Caja sin cerrar ${hace}`, cuerpo: `${c.caja}${quien}. Hay que cerrarla contando el efectivo y volver a abrirla.` },
    });
  }
}
