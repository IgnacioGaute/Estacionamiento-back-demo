import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { SuscripcionesService } from './suscripciones.service';
import { CobrosPlataformaService } from './cobros-plataforma.service';
import { TransferenciaPlanService } from './transferencia-plan.service';
import { avisarPlataforma } from 'src/notificaciones/avisar-plataforma';

// Las tareas de las cuentas con la plataforma. Corren sin tenantContext a propósito —trabajan
// sobre todas las empresas, con el rol dueño— y son idempotentes, así que reiniciar o tener dos
// instancias no duplica nada.
@Injectable()
export class SuscripcionesScheduler {
  private readonly logger = new Logger(SuscripcionesScheduler.name);

  constructor(
    private readonly suscripciones: SuscripcionesService,
    private readonly cobros: CobrosPlataformaService,
    private readonly transferencias: TransferenciaPlanService,
  ) {}

  /**
   * Una vez por día, de madrugada: primero asienta lo que se pagó por MercadoPago (para no
   * suspender a nadie que ya pagó) y después emite facturas y suspende lo que pasó la gracia.
   */
  @Cron('0 5 * * *', { timeZone: 'America/Argentina/Buenos_Aires' })
  async revisar() {
    await this.buscarPagos();
    try {
      const { suspendidas } = await this.suscripciones.revisarVencimientos();
      if (suspendidas)
        avisarPlataforma({
          titulo: suspendidas === 1 ? 'Se suspendió una cuenta' : `Se suspendieron ${suspendidas} cuentas`,
          cuerpo: 'Por falta de pago. Tocá para ver las empresas.',
          ruta: '/admin/empresas',
          etiqueta: 'cuentas-suspendidas',
        });
    } catch (error) {
      // Mañana se vuelve a intentar; mientras tanto el panel sigue mostrando el estado real,
      // porque se calcula de las fechas y no de lo que haya hecho esta tarea.
      this.logger.error(
        `No se pudo revisar el vencimiento de las cuentas: ${error instanceof Error ? error.message : error}`,
      );
    }
  }

  /**
   * Cada dos horas, los pagos de MercadoPago: el aviso suele llegar al instante, pero si no llega
   * (o el servidor no es público, como en desarrollo) el pago igual aparece en el día.
   */
  @Cron('30 */2 * * *', { timeZone: 'America/Argentina/Buenos_Aires' })
  async buscarPagos() {
    try {
      await this.cobros.conciliarTodas();
    } catch (error) {
      this.logger.error(
        `No se pudieron revisar los pagos de MercadoPago: ${error instanceof Error ? error.message : error}`,
      );
    }
    await this.buscarTransferencias();
  }

  /**
   * Cada 5 minutos, las transferencias al alias de los pedidos abiertos: por si la empresa transfirió
   * y cerró la pantalla. Sin pedidos abiertos no se le pregunta nada a MercadoPago.
   */
  @Cron('*/5 * * * *', { timeZone: 'America/Argentina/Buenos_Aires' })
  async buscarTransferencias() {
    try {
      await this.transferencias.revisarTodos();
    } catch (error) {
      this.logger.error(
        `No se pudieron revisar las transferencias al alias: ${error instanceof Error ? error.message : error}`,
      );
    }
  }
}
