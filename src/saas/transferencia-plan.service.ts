import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';
import {
  PedidoCerrado,
  PedidoGuardado,
  SuscripcionesService,
} from './suscripciones.service';
import { MercadoPagoPlataforma } from './mercadopago-plataforma';
import { loQueHayQuePagar } from './cobros-plataforma.service';
import { ZONA } from './estado-cuenta';
import { avisarPlataforma } from 'src/notificaciones/avisar-plataforma';
import {
  decidirPedido,
  GRACIA_TARDIA_MS,
  HORAS_DEL_PEDIDO,
  importeConCentavos,
  MARGEN_ANTES_MS,
  TransferenciaRecibida,
} from './transferencia-plan';

dayjs.extend(utc);
dayjs.extend(timezone);

// A MercadoPago se le pregunta como mucho una vez cada tantos segundos: la pantalla de cada empresa
// consulta seguido mientras espera, y la revisión periódica también. Todas comparten la respuesta.
const RECORDAR_BUSQUEDA_MS = 5_000;
// Si dos empresas eligen a la vez los mismos centavos, la segunda choca con el índice único y elige
// otros.
const INTENTOS_DE_CENTAVOS = 5;

const PARA_REVISAR = {
  titulo: 'Transferencia para revisar',
  cuerpo: 'Entró una transferencia del plan de una empresa que hay que confirmar a mano.',
  ruta: '/admin/planes',
  etiqueta: 'transferencia-plan',
};

const mismoImporte = (a: number, b: number) => Math.abs(a - b) < 0.005;

export type VistaTransferencia =
  | { estado: 'SIN_PEDIDO' }
  | { estado: 'PAGADA' }
  | {
      estado: 'ESPERANDO' | 'REVISION';
      importe: number;
      base: number;
      desde: string;
      vence: string;
      alias: string;
      cvu: string | null;
      titular: string | null;
    };

// Pagar el plan por transferencia al alias de la plataforma, sin comisión de MercadoPago, y que el
// sistema la reconozca solo. La empresa pide pagar así: se le da un importe con centavos propios
// (ver transferencia-plan.ts). La pantalla consulta mientras espera y una tarea cada 5 minutos revisa
// los pedidos abiertos, por si cerró la pantalla. Lo que identifica el pago es el importe, porque
// MercadoPago no informa quién transfirió: ante cualquier duda, el pedido pasa a revisión y el super
// admin registra el pago a mano (o lo descarta).
//
// Un pedido cerrado (pagado, cancelado, vencido…) queda una semana entre los cerrados: sus centavos
// no se le dan a otro pedido y lo que igual entre por ese importe se marca para el super admin. Así
// una transferencia tardía nunca le paga el plan a otra empresa. Si la misma empresa vuelve a pedir
// lo mismo, retoma sus centavos.
//
// Los datos del alias (que MercadoPago no informa por la API) los define el servidor:
// PLATAFORMA_ALIAS, y opcionales PLATAFORMA_CVU y PLATAFORMA_TITULAR. Sin alias o sin el token de la
// plataforma no se ofrece.
@Injectable()
export class TransferenciaPlanService {
  private readonly logger = new Logger(TransferenciaPlanService.name);

  private ultima: { en: number; desde: number; lista: TransferenciaRecibida[] } | null = null;
  private enCurso: { desde: number; promesa: Promise<TransferenciaRecibida[]> } | null = null;

  constructor(
    private readonly suscripciones: SuscripcionesService,
    private readonly mp: MercadoPagoPlataforma,
    private readonly config: ConfigService,
  ) {}

  private datosAlias() {
    const alias = this.config.get<string>('PLATAFORMA_ALIAS')?.trim();
    if (!alias) return null;
    return {
      alias,
      cvu: this.config.get<string>('PLATAFORMA_CVU')?.trim() || null,
      titular: this.config.get<string>('PLATAFORMA_TITULAR')?.trim() || null,
    };
  }

  disponible() {
    return this.mp.configurado() && !!this.datosAlias();
  }

  /** El pedido abierto de la empresa, para mostrarlo al volver a la pantalla. */
  async estado(empresaId: string): Promise<VistaTransferencia> {
    const pedido = await this.suscripciones.pedidoTransferencia(empresaId);
    const datos = this.datosAlias();
    if (!pedido || !datos) return { estado: 'SIN_PEDIDO' };
    return {
      estado: pedido.estado,
      importe: pedido.importe,
      base: pedido.base,
      desde: pedido.desde,
      vence: pedido.vence.toISOString(),
      ...datos,
    };
  }

  /**
   * Pide pagar lo que debe por transferencia. Si ya tenía un pedido por lo mismo, se renueva con los
   * mismos centavos (puede haber transferido ya). Si cambió lo que debe, el anterior se revisa (por si
   * entró) y se reemplaza; si no se puede revisar, no se toca.
   */
  async pedir(empresaId: string): Promise<VistaTransferencia> {
    if (!this.disponible())
      throw new BadRequestException(
        'El pago por transferencia no está disponible por ahora. Pagá con MercadoPago o escribinos.',
      );
    const vence = new Date(Date.now() + HORAS_DEL_PEDIDO * 60 * 60 * 1000);

    const actual = await this.suscripciones.pedidoTransferencia(empresaId);
    if (actual) {
      if (actual.estado === 'REVISION') return this.estado(empresaId);
      const antes = loQueHayQuePagar(await this.suscripciones.resumen(empresaId));
      if (antes && actual.desde === antes.desde && actual.base === antes.importe) {
        await this.suscripciones.renovarPedidoTransferencia(empresaId, actual.importe, vence);
        return this.estado(empresaId);
      }
      // Cambió lo que debe: antes de reemplazarlo, por si la transferencia ya entró.
      const { acreditadas } = await this.revisar([actual]);
      if (acreditadas.includes(empresaId)) return { estado: 'PAGADA' };
      const despues = await this.suscripciones.pedidoTransferencia(empresaId);
      if (despues?.estado === 'REVISION') return this.estado(empresaId);
      if (despues)
        await this.suscripciones.cerrarPedidoTransferencia(empresaId, despues.importe, 'REEMPLAZADA');
    }

    // Lo que debe, leído recién (la revisión de recién pudo haber asentado un pago).
    const cuenta = await this.suscripciones.resumen(empresaId);
    if (cuenta.estado === 'BONIFICADA')
      throw new BadRequestException(
        'Tu cuenta está bonificada: no tenés nada para pagar.',
      );
    const a = loQueHayQuePagar(cuenta);
    if (!a?.importe)
      throw new BadRequestException('No tenés nada para pagar por ahora.');

    for (let intento = 0; ; intento++) {
      const [abiertos, cerrados] = await Promise.all([
        this.suscripciones.pedidosTransferenciaAbiertos(),
        this.suscripciones.pedidosTransferenciaCerrados(),
      ]);
      const deOtros = abiertos.filter((p) => p.empresaId !== empresaId).map((p) => p.importe);
      // Si cerró sin pagar un pedido por lo mismo, retoma sus centavos: puede transferir el importe
      // que ya tenía anotado. Lo que entre desde aquel pedido cuenta.
      const propio = cerrados.find(
        (c) =>
          c.empresaId === empresaId &&
          ['CANCELADA', 'VENCIDA', 'REEMPLAZADA'].includes(c.motivo) &&
          c.desde === a.desde &&
          c.base === a.importe &&
          !c.sinPedido.length &&
          !deOtros.some((o) => mismoImporte(o, c.importe)),
      );
      const importe =
        propio?.importe ??
        importeConCentavos(a.importe, [...deOtros, ...cerrados.map((c) => c.importe)]);
      try {
        const guardado = await this.suscripciones.guardarPedidoTransferencia(empresaId, {
          importe,
          base: a.importe,
          desde: a.desde,
          buscarDesde: propio?.buscarDesde ?? new Date(),
          vence,
        });
        // Otra pestaña lo pidió a la vez: queda el suyo.
        if (!guardado) return this.estado(empresaId);
        break;
      } catch (error: any) {
        const repetido = (error?.code ?? error?.driverError?.code) === '23505';
        if (!repetido || intento >= INTENTOS_DE_CENTAVOS) throw error;
      }
    }
    return this.estado(empresaId);
  }

  /** Mientras la pantalla espera: si la transferencia ya entró, se asienta. */
  async verificar(empresaId: string): Promise<VistaTransferencia> {
    const pedido = await this.suscripciones.pedidoTransferencia(empresaId);
    if (!pedido) return { estado: 'SIN_PEDIDO' };
    if (pedido.estado === 'REVISION') return this.estado(empresaId);
    const { acreditadas } = await this.revisar([pedido]);
    if (acreditadas.includes(empresaId)) return { estado: 'PAGADA' };
    return this.estado(empresaId);
  }

  /**
   * Eligió pagar de otra forma. Antes se revisa por si ya transfirió. Uno en revisión no se cancela:
   * hay una transferencia que podría ser suya y la resuelve el super admin.
   */
  async cancelar(empresaId: string): Promise<VistaTransferencia> {
    const pedido = await this.suscripciones.pedidoTransferencia(empresaId);
    if (!pedido) return { estado: 'SIN_PEDIDO' };
    if (pedido.estado === 'REVISION')
      throw new BadRequestException(
        'Estamos revisando una transferencia que puede ser tuya. Te avisamos apenas la confirmemos.',
      );
    const { acreditadas } = await this.revisar([pedido]);
    if (acreditadas.includes(empresaId)) return { estado: 'PAGADA' };
    // Solo si sigue esperando: si la revisión lo pasó a revisión, se muestra eso.
    await this.suscripciones.cerrarPedidoTransferencia(empresaId, pedido.importe, 'CANCELADA');
    return this.estado(empresaId);
  }

  /**
   * La revisión periódica: los pedidos que esperan, con una sola búsqueda, y las transferencias que
   * entren por el importe de un pedido ya cerrado (se marcan para el super admin).
   */
  async revisarTodos() {
    if (!this.mp.configurado()) return { acreditadas: [] as string[] };
    const [pedidos, cerrados] = await Promise.all([
      this.suscripciones.pedidosTransferenciaAbiertos(),
      this.suscripciones.pedidosTransferenciaCerrados(),
    ]);
    const resultado = await this.revisar(
      pedidos.filter((p) => p.estado === 'ESPERANDO'),
      cerrados,
    );
    if (resultado.acreditadas.length)
      this.logger.log(
        `Se acreditaron ${resultado.acreditadas.length} pagos por transferencia al alias.`,
      );
    return resultado;
  }

  private async revisar(pedidos: PedidoGuardado[], cerrados: PedidoCerrado[] = []) {
    const acreditadas: string[] = [];
    const esperando = pedidos.filter((p) => p.estado === 'ESPERANDO');
    if (!esperando.length && !cerrados.length) return { acreditadas };
    const desde =
      Math.min(
        ...esperando.map((p) => p.buscarDesde.getTime()),
        ...cerrados.map((c) => c.buscarDesde.getTime()),
      ) - MARGEN_ANTES_MS;
    const recibidas = await this.buscar(desde);
    const usadas = await this.suscripciones.transferenciasUsadas(
      recibidas.map((t) => t.operacionId),
    );
    const libres = recibidas.filter((t) => !usadas.has(t.operacionId));

    for (const pedido of esperando) {
      try {
        const decision = decidirPedido(pedido, libres);
        if (decision.tipo === 'CONFIRMAR') {
          // Solo si lo que debe sigue siendo lo del pedido: si cambió (otra factura, otro plan), no
          // se asienta solo un importe que ya no corresponde.
          const a = loQueHayQuePagar(await this.suscripciones.resumen(pedido.empresaId));
          const sigue = !!a && a.desde === pedido.desde && a.importe === pedido.base;
          const resultado = sigue
            ? await this.suscripciones.acreditarTransferencia(pedido.empresaId, {
                operacionId: decision.operacionId,
                importe: pedido.importe,
                fecha: dayjs(decision.fecha).tz(ZONA).format('YYYY-MM-DD'),
              })
            : 'DISTINTO';
          if (resultado === 'ASENTADA') acreditadas.push(pedido.empresaId);
          if (resultado === 'DISTINTO') {
            await this.suscripciones.revisionPedidoTransferencia(
              pedido.empresaId,
              pedido.importe,
              [decision.operacionId],
            );
            this.logger.warn(
              `Transferencia del plan en revisión: entró, pero lo que debe la empresa ${pedido.empresaId} ya no es lo del pedido.`,
            );
            avisarPlataforma(PARA_REVISAR);
          }
          continue;
        }
        if (decision.tipo === 'REVISION') {
          await this.suscripciones.revisionPedidoTransferencia(
            pedido.empresaId,
            pedido.importe,
            decision.operaciones,
          );
          this.logger.warn(
            `Pago del plan por transferencia en revisión (empresa ${pedido.empresaId}, ${decision.operaciones.length} operación/es).`,
          );
          avisarPlataforma(PARA_REVISAR);
          continue;
        }
        // Sin transferencia: si ya no debe eso (pagó por otro medio, cambió el plan) o pasó la gracia
        // después de vencer, el pedido se cierra (solo si sigue esperando).
        const vencido = Date.now() > pedido.vence.getTime() + GRACIA_TARDIA_MS;
        const a = loQueHayQuePagar(await this.suscripciones.resumen(pedido.empresaId));
        const sigue = !!a && a.desde === pedido.desde && a.importe === pedido.base;
        if (vencido || !sigue)
          await this.suscripciones.cerrarPedidoTransferencia(
            pedido.empresaId,
            pedido.importe,
            vencido ? 'VENCIDA' : 'REEMPLAZADA',
          );
      } catch (error) {
        this.logger.error(
          `No se pudo revisar la transferencia de la empresa ${pedido.empresaId}: ${error instanceof Error ? error.message : error}`,
        );
      }
    }

    // Lo que entró por el importe de un pedido ya cerrado no se le asigna a nadie: se marca.
    for (const cerrado of cerrados) {
      const tardias = libres.filter(
        (t) =>
          mismoImporte(t.importe, cerrado.importe) &&
          t.operacionId !== cerrado.operacion &&
          !cerrado.sinPedido.includes(t.operacionId) &&
          t.fecha.getTime() >= cerrado.buscarDesde.getTime() - MARGEN_ANTES_MS,
      );
      for (const t of tardias) {
        await this.suscripciones.marcarTransferenciaSinPedido(
          cerrado.empresaId,
          cerrado.importe,
          t.operacionId,
        );
        this.logger.warn(
          `Entró una transferencia por el importe de un pedido ya cerrado (empresa ${cerrado.empresaId}, operación ${t.operacionId}): revisarla.`,
        );
      }
    }
    return { acreditadas };
  }

  /** Una sola búsqueda en MercadoPago para todos los que preguntan en el mismo momento. */
  private async buscar(desde: number) {
    if (!this.mp.configurado())
      throw new ServiceUnavailableException('MercadoPago no está configurado.');
    const ahora = Date.now();
    if (this.ultima && ahora - this.ultima.en < RECORDAR_BUSQUEDA_MS && this.ultima.desde <= desde)
      return this.ultima.lista;
    if (this.enCurso && this.enCurso.desde <= desde) return this.enCurso.promesa;
    const promesa = this.mp.transferenciasRecibidas(new Date(desde));
    this.enCurso = { desde, promesa };
    try {
      const lista = await promesa;
      this.ultima = { en: Date.now(), desde, lista };
      return lista;
    } finally {
      if (this.enCurso?.promesa === promesa) this.enCurso = null;
    }
  }
}
