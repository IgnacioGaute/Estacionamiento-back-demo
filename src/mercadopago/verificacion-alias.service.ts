import { externalPayment } from 'src/turnos/turno-book';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, MoreThanOrEqual, Repository } from 'typeorm';
import { CuentaMercadoPago } from './entities/cuenta-mercadopago.entity';
import {
  CobroTransferencia,
  ModoAsociacion,
} from './entities/cobro-transferencia.entity';
import { TransferenciaRecibida } from './entities/transferencia-recibida.entity';
import { EmpresaAdicional } from 'src/saas/entities/empresa-adicional.entity';
import { TicketRegistration } from 'src/tickets/entities/ticket-registration.entity';
import { TicketRegistrationForDay } from 'src/tickets/entities/ticket-registration-for-day.entity';
import { CuentasService } from 'src/cuentas/cuentas.service';
import { Customer } from 'src/customers/entities/customer.entity';
import { MercadoPagoService } from './mercadopago.service';
import { TicketsService } from 'src/tickets/tickets.service';
import { VERSION_VERIFICACION_ALIAS, aceptoAlMenos } from './condiciones';
import { esAdministracion } from './transferencia-manual';
import {
  ANTERIORES_MS,
  GRACIA_PAGO_TARDIO_MS,
  compite,
  esAnteriorElegible,
  decidir,
  datosDelPagador,
  esTransferenciaRecibida,
} from './coincidencias';
import { tenantContext } from 'src/tenancy/tenant-context';
import { exigirCobro } from 'src/tenancy/modalidad';

const API = 'https://api.mercadopago.com';
const TIEMPO_LIMITE_MS = 12_000;
// Cuánto se espera la transferencia antes de dar el intento por vencido.
const ESPERA_MS = 15 * 60 * 1000;
// Margen hacia atrás al abrir el intento: el cliente suele transferir antes de que el cajero elija
// el medio. Lo que entró en este rato se asocia solo si es único; lo anterior (hasta
// ANTERIORES_MS) solo se ofrece para elegir a mano. Los intentos viejos de 1 minuto todavía se
// pueden ampliar hasta acá.
const VENTANA_INICIAL_MIN = 5;
const VENTANA_AMPLIADA_MIN = 5;
// Las pantallas preguntan cada pocos segundos; a MercadoPago se le pregunta como mucho una vez en
// este rato por cuenta, aunque haya muchas cajas esperando a la vez.
const REUSO_MS = 4_000;
// La búsqueda trae de a 100; más de esto en el período es una consulta que no se puede completar.
const MAXIMO_PAGOS = 500;
const ABIERTOS = ['ESPERANDO', 'REVISION'] as const;
// Cuánto antes o después del cobro puede haberse hecho la transferencia que lo corrige.
const VENTANA_CORRECCION_MS = 60 * 60 * 1000;

type Lectura =
  | { ok: true; pagos: any[]; consultadoEl: Date }
  | { ok: false; error: string; consultadoEl: Date };

// Una consulta a MercadoPago por cuenta, compartida entre todas las pantallas que esperan una
// transferencia de esa cuenta. Vive en memoria del proceso: con más de una instancia cada una
// consultaría por su lado (mismo criterio que los limitadores del login y del asistente).
const lecturas = new Map<
  string,
  { desde: number; hasta: number; promesa: Promise<Lectura> }
>();

// Nombre y banco de quien pagó, por operación, pedidos al detalle del pago (en memoria, un rato).
const pagadores = new Map<
  string,
  {
    datos: {
      nombre: string | null;
      entidad: string | null;
      documento: string | null;
    };
    hasta: number;
  }
>();

/** Para las pruebas: descarta las consultas compartidas guardadas. */
export const olvidarLecturas = () => {
  lecturas.clear();
  pagadores.clear();
};

/**
 * La verificación de transferencias al alias: el operador elige «Transferencia al alias», el
 * sistema espera el ingreso en la cuenta de MercadoPago de la empresa y, si la coincidencia es
 * única, registra el cobro y la salida. Ver docs/verificacion-transferencias.md.
 *
 * Todo corre en el alcance del pedido (playa del operador). Los intentos y las transferencias se
 * LEEN a nivel empresa para decidir si una coincidencia es única entre todas las playas que
 * cobran con la cuenta, pero cada intento solo lo consulta, confirma o cancela su propia playa.
 */
@Injectable()
export class VerificacionAliasService {
  private readonly logger = new Logger(VerificacionAliasService.name);

  constructor(
    @InjectRepository(CuentaMercadoPago)
    private readonly cuentas: Repository<CuentaMercadoPago>,
    @InjectRepository(CobroTransferencia)
    private readonly intentos: Repository<CobroTransferencia>,
    @InjectRepository(TransferenciaRecibida)
    private readonly transferencias: Repository<TransferenciaRecibida>,
    @InjectRepository(EmpresaAdicional)
    private readonly adicionales: Repository<EmpresaAdicional>,
    private readonly mercadoPago: MercadoPagoService,
    private readonly tickets: TicketsService,
    private readonly dataSource: DataSource,
    private readonly cuentasCorriente: CuentasService,
  ) {}

  private scope() {
    const scope = tenantContext.getStore();
    if (!scope?.empresaId || !scope.playaId || !scope.userId)
      throw new BadRequestException('Elegí una playa para continuar.');
    return scope;
  }

  /**
   * Las tres llaves, en cada consulta y en cada confirmación: la plataforma habilitó el adicional,
   * la cuenta está conectada con las condiciones vigentes aceptadas, y la empresa activó la
   * verificación con su alias.
   */
  private async habilitacion(
    empresaId: string,
  ): Promise<
    | { ok: true; cuenta: CuentaMercadoPago }
    | { ok: false; code: string; message: string }
  > {
    const adicional = await this.adicionales.findOneBy({
      empresaId,
      codigo: 'VERIFICACION_ALIAS',
    });
    if (!adicional?.habilitado)
      return {
        ok: false,
        code: 'ADICIONAL_NO_HABILITADO',
        message:
          'La verificación de transferencias al alias no está habilitada para esta empresa.',
      };
    const cuenta = await this.cuentas.findOneBy({ empresaId });
    if (!cuenta || cuenta.estado !== 'ACTIVA' || !cuenta.accessToken)
      return {
        ok: false,
        code: 'MERCADOPAGO_DESCONECTADO',
        message:
          'La cuenta de MercadoPago no está conectada o dejó de funcionar. Avisale al administrador.',
      };
    if (!aceptoAlMenos(cuenta.condicionesVersion, VERSION_VERIFICACION_ALIAS))
      return {
        ok: false,
        code: 'CONDICIONES_SIN_ACEPTAR',
        message:
          'Falta que un administrador acepte las condiciones de uso de MercadoPago.',
      };
    if (!cuenta.verificacionAlias || !cuenta.alias)
      return {
        ok: false,
        code: 'VERIFICACION_ALIAS_INACTIVA',
        message:
          'El administrador no activó la verificación de transferencias al alias.',
      };
    return { ok: true, cuenta };
  }

  private async exigirHabilitacion(empresaId: string) {
    const h = await this.habilitacion(empresaId);
    if (h.ok === false)
      throw new ForbiddenException({ code: h.code, message: h.message });
    return h.cuenta;
  }

  private empresaActual() {
    const empresaId = tenantContext.getStore()?.empresaId;
    if (!empresaId)
      throw new BadRequestException(
        'Esta acción es de una empresa: entrá como administrador de la empresa.',
      );
    return empresaId;
  }

  /** Lo que ve Configuración → MercadoPago sobre la verificación por alias. */
  async configuracion() {
    const empresaId = this.empresaActual();
    const [adicional, cuenta] = await Promise.all([
      this.adicionales.findOneBy({ empresaId, codigo: 'VERIFICACION_ALIAS' }),
      this.cuentas.findOneBy({ empresaId }),
    ]);
    return {
      // La plataforma la habilitó para esta empresa (sin esto, el interruptor no aparece).
      adicionalHabilitado: !!adicional?.habilitado,
      activa: !!cuenta?.verificacionAlias,
      alias: cuenta?.alias ?? null,
      cambiadaEl: cuenta?.verificacionAliasEl ?? null,
    };
  }

  /**
   * El administrador activa o pausa la verificación y carga el alias. Activarla exige el
   * adicional habilitado, la cuenta conectada y las condiciones vigentes aceptadas; pausarla se
   * puede siempre. Queda quién y cuándo.
   */
  async configurar(
    usuarioId: string,
    dto: { activa: boolean; alias?: string },
  ) {
    const empresaId = this.empresaActual();
    const cuenta = await this.cuentas.findOneBy({ empresaId });
    if (!cuenta || cuenta.estado === 'DESCONECTADA')
      throw new BadRequestException(
        'Primero conectá la cuenta de MercadoPago.',
      );
    const alias = dto.alias?.trim() || cuenta.alias;
    if (dto.activa) {
      const adicional = await this.adicionales.findOneBy({
        empresaId,
        codigo: 'VERIFICACION_ALIAS',
      });
      if (!adicional?.habilitado)
        throw new ForbiddenException({
          code: 'ADICIONAL_NO_HABILITADO',
          message:
            'La verificación de transferencias al alias no está habilitada para esta empresa. Pedísela a la plataforma.',
        });
      if (!aceptoAlMenos(cuenta.condicionesVersion, VERSION_VERIFICACION_ALIAS))
        throw new ForbiddenException({
          code: 'CONDICIONES_SIN_ACEPTAR',
          message: 'Primero aceptá las condiciones de uso de la cuenta.',
        });
      if (!alias)
        throw new BadRequestException(
          'Cargá el alias de la cuenta: es el que ven tus clientes para transferir.',
        );
    }
    cuenta.alias = alias ?? null;
    cuenta.verificacionAlias = dto.activa;
    cuenta.verificacionAliasPor = usuarioId;
    cuenta.verificacionAliasEl = new Date();
    await this.cuentas.save(cuenta);
    return this.configuracion();
  }

  /** Para la pantalla de cobro: si se ofrece «Transferencia al alias» y con qué alias. */
  async disponibilidad() {
    const { empresaId, role } = this.scope();
    const [h, cuenta] = await Promise.all([this.habilitacion(empresaId), this.cuentas.findOneBy({ empresaId })]);
    const qrDisponible = !!cuenta && cuenta.estado === 'ACTIVA' && !!cuenta.accessToken && aceptoAlMenos(cuenta.condicionesVersion, VERSION_VERIFICACION_ALIAS);
    // Con el alias activo, «Transferencia» sin verificar queda para la administración (ver
    // transferencia-manual.ts, que lo exige al guardar).
    return h.ok === true
      ? { disponible: true as const, alias: h.cuenta.alias, qrDisponible, transferenciaManual: esAdministracion(role) }
      : { disponible: false as const, code: h.code, motivo: h.message, qrDisponible, transferenciaManual: true };
  }

  /** El intento de esta playa, o 404: los de otras playas se leen, pero no se tocan. */
  private async intentoPropio(id: string, playaId: string) {
    const intento = await this.intentos.findOneBy({ id });
    if (!intento || intento.playaId !== playaId)
      throw new NotFoundException('Cobro no encontrado.');
    return intento;
  }

  /**
   * Abre la espera de una transferencia para una estadía. No registra cobro ni salida. Si la
   * estadía ya tenía un intento abierto, devuelve ese (reabrir la pantalla no duplica nada).
   */
  async iniciar(registrationId: string, tipo: 'HORA' | 'ABONO' | 'INQUILINO' = 'HORA', datos?: { monto?: number; receiptIds?: string[]; nota?: string; alIngresar?: boolean; anticipoMinutos?: number; anticipoEtiqueta?: string }) {
    const { empresaId, playaId, userId } = this.scope();
    const cuenta = await this.exigirHabilitacion(empresaId);
    // Por hora puede ser el cobro de la salida o un anticipo al entrar (una duración planificada).
    const anticipo = tipo === 'HORA' && datos?.anticipoMinutos ? { minutos: datos.anticipoMinutos, etiqueta: datos.anticipoEtiqueta?.trim() || null } : null;
    if (tipo === 'INQUILINO') {
      if (!datos?.monto || !Number.isInteger(datos.monto) || datos.monto < 1 || datos.monto > 1_000_000_000) throw new BadRequestException('Ingresá el importe a cobrar, en pesos enteros.');
      await this.cuentasCorriente.validarCobroQr(registrationId);
    }
    const abierto = await this.intentos.findOneBy({
      registrationId,
      tipo,
      estado: In([...ABIERTOS]),
    });
    if (abierto) {
      if (abierto.playaId !== playaId)
        throw new NotFoundException('Registro no encontrado.');
      if (tipo === 'INQUILINO' && abierto.importe !== datos?.monto) throw new ConflictException('Este inquilino ya tiene un cobro por alias esperando otro importe. Cancelalo antes de empezar uno nuevo.');
      if (!!abierto.detalle?.anticipo !== !!anticipo) throw new ConflictException(abierto.detalle?.anticipo ? 'Esta estadía tiene un anticipo por alias esperando la transferencia. Cancelalo antes de cobrar la salida.' : 'Esta estadía tiene el cobro de la salida por alias esperando la transferencia. Cancelalo antes de cobrar un anticipo.');
      return this.consultar(abierto.id);
    }
    // El resumen de cierre lee la estadía con el alcance de la playa: la de otra playa no existe.
    const resumen = tipo === 'INQUILINO' ? { saldoACobrar: datos!.monto! } : tipo === 'ABONO'
      ? await this.resumenAbono(registrationId)
      : anticipo
        ? { saldoACobrar: (await this.tickets.montoAnticipo(registrationId, anticipo.minutos)).monto }
        : await this.tickets.getCloseSummary(registrationId);
    if (resumen.saldoACobrar <= 0)
      throw new BadRequestException('No queda saldo por cobrar.');
    const ahora = Date.now();
    try {
      // Con la modalidad vigente y el bloqueo de caja, como el QR (ver CobrosService.crear).
      const nuevo = await this.intentos.manager.transaction(async (m) => {
        await exigirCobro(m);
        return m.save(this.intentos.create({
          empresaId,
          playaId,
          registrationId,
          tipo,
          detalle: tipo === 'INQUILINO' ? { receiptIds: datos?.receiptIds ?? [], nota: datos?.nota?.trim() || null } : tipo === 'ABONO' && datos?.alIngresar ? { alIngresar: true } : anticipo ? { anticipo } : null,
          mpUserId: cuenta.mpUserId,
          importe: resumen.saldoACobrar,
          moneda: 'ARS',
          estado: 'ESPERANDO',
          buscarDesde: new Date(ahora - VENTANA_INICIAL_MIN * 60_000),
          ventanaMinutos: VENTANA_INICIAL_MIN,
          venceEl: new Date(ahora + ESPERA_MS),
          creadoPor: userId,
        }));
      });
      return this.consultar(nuevo.id);
    } catch (error: any) {
      // Dos toques seguidos: el índice único deja uno solo abierto por estadía.
      if (error?.code !== '23505') throw error;
      const otro = await this.intentos.findOneBy({
        registrationId,
        tipo,
        estado: In([...ABIERTOS]),
      });
      if (!otro || otro.playaId !== playaId) throw error;
      if (tipo === 'INQUILINO' && otro.importe !== datos?.monto) throw new ConflictException('Este inquilino ya tiene un cobro por alias esperando otro importe. Cancelalo antes de empezar uno nuevo.');
      return this.consultar(otro.id);
    }
  }

  /** El último intento de una estadía de esta playa, para recuperar la pantalla al volver. */
  async deEstadia(registrationId: string, tipo: string = 'HORA') {
    if (tipo !== 'HORA' && tipo !== 'ABONO' && tipo !== 'INQUILINO') throw new BadRequestException('Tipo de cobro inválido.');
    const { playaId } = this.scope();
    const ultimo = await this.intentos.findOne({
      where: { registrationId, playaId, tipo },
      order: { createdAt: 'DESC' },
    });
    if (!ultimo) return null;
    return (ABIERTOS as readonly string[]).includes(ultimo.estado)
      ? this.consultar(ultimo.id)
      : this.vista(ultimo);
  }

  /**
   * Lo que pregunta la pantalla cada pocos segundos: busca ingresos y decide. Un error de
   * MercadoPago se devuelve como error de consulta, nunca como «no pagó».
   */
  async consultar(id: string) {
    const { empresaId, playaId, userId } = this.scope();
    const intento = await this.intentoPropio(id, playaId);
    if (!(ABIERTOS as readonly string[]).includes(intento.estado))
      return this.vista(intento);

    if (await this.cobradaPorOtroMedio(intento.registrationId, intento.tipo)) {
      await this.cerrar(intento.id, 'PAGADO_OTRO_MEDIO');
      return this.vista(await this.intentoPropio(id, playaId));
    }

    const h = await this.habilitacion(empresaId);
    if (h.ok === false)
      return this.vista(intento, {
        consulta: { ok: false, code: h.code, error: h.message },
      });
    const cuenta = h.cuenta;
    if (cuenta.mpUserId !== intento.mpUserId)
      return this.vista(intento, {
        consulta: {
          ok: false,
          code: 'CUENTA_CAMBIADA',
          error:
            'La cuenta de MercadoPago cambió desde que empezó este cobro. Cancelalo y empezá de nuevo.',
        },
      });

    const intentosCuenta = await this.intentosDeCuenta(intento.mpUserId);
    // Un cobro abierto que nadie consulta pasada su espera y la gracia (abandonado) ya no reclama
    // nada nuevo (`compite`): no alarga la lectura hasta el día en que se abrió.
    const ahora = Date.now();
    const abiertos = intentosCuenta.filter(
      (i) =>
        i.id === intento.id ||
        ((ABIERTOS as readonly string[]).includes(i.estado) &&
          i.venceEl.getTime() + GRACIA_PAGO_TARDIO_MS > ahora),
    );
    // Se lee desde un rato antes de abrir cada intento: lo que entró antes de su búsqueda puede
    // ofrecerse para elegir a mano (`esAnteriorElegible`).
    const desdeAnteriores = (i: CobroTransferencia) =>
      Math.min(
        i.buscarDesde.getTime(),
        (i.createdAt ?? i.buscarDesde).getTime() - ANTERIORES_MS,
      );
    const desde = new Date(Math.min(...abiertos.map(desdeAnteriores)));
    const lectura = await this.leer(cuenta, desde);
    if (lectura.ok === false)
      return this.vista(intento, {
        consulta: { ok: false, code: 'CONSULTA_FALLIDA', error: lectura.error },
      });

    await this.guardarCandidatas(cuenta, lectura.pagos, intentosCuenta);
    const minimoDesde = new Date(
      Math.min(...intentosCuenta.map(desdeAnteriores)),
    );
    const transferencias = await this.transferencias.find({
      where: {
        mpUserId: intento.mpUserId,
        fechaOperacion: MoreThanOrEqual(minimoDesde),
      },
    });
    const decision = decidir(intento, transferencias, intentosCuenta);
    const consulta = {
      ok: true as const,
      consultadoEl: lectura.consultadoEl,
    };

    if (decision.tipo === 'CONFIRMAR') {
      try {
        await this.confirmar(
          intento.id,
          decision.operacionId,
          userId,
          'AUTOMATICO_COINCIDENCIA_UNICA',
        );
      } catch (error) {
        // Otra caja la tomó un instante antes o la estadía se cerró por otro lado: la próxima
        // consulta ve el estado nuevo. Nada quedó a medias (fue una sola transacción).
        if (!(error instanceof ConflictException)) throw error;
        await this.siYaCobrada(intento, error);
      }
      // Quién transfirió, para la confirmación en pantalla: en el momento, sin guardarlo.
      const pago = lectura.pagos.find(
        (p) => String(p.id) === decision.operacionId,
      );
      let { nombre } = datosDelPagador(pago);
      if (!nombre)
        ({ nombre } = await this.pagador(cuenta, decision.operacionId, null));
      return this.vista(await this.intentoPropio(id, playaId), {
        consulta,
        pagador: { nombre },
      });
    }

    if (decision.tipo === 'REVISION') {
      // Desde acá ni el intento ni esas transferencias se asocian solos: los elige el operador.
      if (intento.estado === 'ESPERANDO')
        await this.intentos.update(
          { id: intento.id, estado: 'ESPERANDO' },
          { estado: 'REVISION' },
        );
      await this.transferencias.update(
        {
          mpUserId: intento.mpUserId,
          operacionId: In(decision.operaciones),
          estado: 'DISPONIBLE',
        },
        { estado: 'REVISION' },
      );
      const opciones = await Promise.all(
        transferencias
          .filter((t) => decision.operaciones.includes(t.operacionId))
          .map((t) => this.opcion(cuenta, t, lectura.pagos)),
      );
      return this.vista(await this.intentoPropio(id, playaId), {
        consulta,
        motivoRevision: decision.motivo,
        opciones,
      });
    }

    if (
      intento.estado === 'ESPERANDO' &&
      Date.now() >= intento.venceEl.getTime()
    ) {
      await this.cerrar(intento.id, 'VENCIDO');
      return this.vista(await this.intentoPropio(id, playaId), { consulta });
    }
    // Nada en su búsqueda: lo que entró un rato antes de abrirlo, para que el operador pregunte
    // el nombre y elija. No cambia el estado de nada: elegirla vuelve a validar todo.
    const anteriores = await Promise.all(
      transferencias
        .filter((t) => esAnteriorElegible(intento, t, intentosCuenta))
        .sort((a, b) => b.fechaOperacion.getTime() - a.fechaOperacion.getTime())
        .map((t) => this.opcion(cuenta, t, lectura.pagos)),
    );
    return this.vista(await this.intentoPropio(id, playaId), {
      consulta,
      anteriores,
    });
  }

  /** Cómo se muestra una transferencia para elegir, con el nombre de quien pagó si se sabe. */
  private async opcion(
    cuenta: CuentaMercadoPago,
    t: TransferenciaRecibida,
    pagos: any[],
  ) {
    const pago = pagos.find((p) => String(p.id) === t.operacionId);
    // Lo que haya de quien pagó, en el momento y sin guardarlo. Si la búsqueda no lo trae, se pide
    // el detalle de ese pago, que puede traer más.
    let { nombre, entidad, documento } = datosDelPagador(pago);
    if (!nombre || !documento) {
      const detalle = await this.pagador(cuenta, t.operacionId, entidad);
      nombre = detalle.nombre ?? nombre;
      entidad = detalle.entidad ?? entidad;
      documento = detalle.documento ?? documento;
    }
    return {
      operacionId: t.operacionId,
      importe: t.importe,
      moneda: t.moneda,
      fechaOperacion: t.fechaOperacion,
      detectadaEl: t.detectadaEl,
      nombre,
      entidad,
      documento,
    };
  }

  /** El operador eligió cuál de las transferencias es la de este cliente. */
  async asignar(id: string, operacionId: string) {
    const { empresaId, playaId, userId } = this.scope();
    const intento = await this.intentoPropio(id, playaId);
    if (!(ABIERTOS as readonly string[]).includes(intento.estado))
      throw new ConflictException({
        code: 'COBRO_CERRADO',
        message: 'Este cobro ya no está esperando una transferencia.',
      });
    const cuenta = await this.exigirHabilitacion(empresaId);
    try {
      await this.confirmar(intento.id, operacionId, userId, 'MANUAL');
    } catch (error) {
      if (error instanceof ConflictException)
        await this.siYaCobrada(intento, error);
      throw error;
    }
    const { nombre } = await this.pagador(cuenta, operacionId, null);
    return this.vista(await this.intentoPropio(id, playaId), {
      pagador: { nombre },
    });
  }

  /** Busca desde cinco minutos antes de abrir el cobro, una sola vez. */
  async ampliar(id: string) {
    const { playaId } = this.scope();
    const intento = await this.intentoPropio(id, playaId);
    if (
      (ABIERTOS as readonly string[]).includes(intento.estado) &&
      intento.ventanaMinutos < VENTANA_AMPLIADA_MIN
    )
      await this.intentos.update(
        { id: intento.id, estado: In([...ABIERTOS]) },
        {
          ventanaMinutos: VENTANA_AMPLIADA_MIN,
          buscarDesde: new Date(
            intento.createdAt.getTime() - VENTANA_AMPLIADA_MIN * 60_000,
          ),
        },
      );
    return this.consultar(id);
  }

  /**
   * La estadía sigue pendiente de cobro. Si después llega la plata, queda sin asociar.
   *
   * `soloSiEspera` es cerrar la pantalla con la X: antes de soltarlo se mira una última vez (la
   * transferencia pudo entrar entre dos consultas) y se cancela solo si sigue esperando. En
   * revisión ya entró plata que puede ser de este cliente: queda abierto y se retoma al volver.
   */
  async cancelar(id: string, soloSiEspera = false) {
    const { playaId } = this.scope();
    if (soloSiEspera) {
      try {
        await this.consultar(id);
      } catch (error) {
        // Sin esa última mirada se suelta igual: es lo mismo que cancelar a mano.
        this.logger.warn(`Última consulta antes de soltar el cobro ${id}: ${(error as Error)?.message ?? error}`);
      }
    }
    const intento = await this.intentoPropio(id, playaId);
    const cancelables: readonly string[] = soloSiEspera ? ['ESPERANDO'] : ABIERTOS;
    if (cancelables.includes(intento.estado))
      await this.cerrar(intento.id, 'CANCELADO', cancelables);
    return this.vista(await this.intentoPropio(id, playaId));
  }

  /**
   * Asocia la transferencia y registra el cobro (y la salida si no queda saldo) en UNA
   * transacción. Los bloqueos de fila sobre el intento y la transferencia hacen que dos cajas que
   * intentan usar la misma operación a la vez se ordenen: la segunda la encuentra USADA. Los
   * índices únicos (cuenta + operación, en las dos tablas) son la red de la base.
   */
  /**
   * Las transferencias que pueden respaldar la corrección de un cobro registrado como efectivo
   * («era una transferencia»): ingresos reales a la cuenta de MercadoPago de la empresa, por el
   * importe exacto, hechos dentro de la hora alrededor del cobro, que no respaldan ya otro cobro.
   * La cuenta puede ser compartida (otro negocio, movimientos personales), así que no se elige sola
   * ninguna, ni aunque haya una: se muestran con el nombre y el documento de quien pagó y el
   * operador elige la del cliente. Sin la verificación por alias activa no hay de dónde verificar:
   * la corrección queda para revisión de administración.
   */
  async candidatasParaCorreccion(importe: number, cobradoEl: Date) {
    const empresaId = this.empresaActual();
    const h = await this.habilitacion(empresaId);
    if (h.ok === false) return { disponible: false as const, motivo: h.message, opciones: [] };
    const cuenta = h.cuenta;
    const lectura = await this.leer(cuenta, new Date(cobradoEl.getTime() - VENTANA_CORRECCION_MS));
    if (lectura.ok === false) return { disponible: false as const, motivo: lectura.error, opciones: [] };
    const pagos = lectura.pagos.filter((p) => esTransferenciaRecibida(p, cuenta.mpUserId)
      && Math.abs(Number(p.transaction_amount) - importe) < 0.005
      && Math.abs(new Date(p.date_created).getTime() - cobradoEl.getTime()) <= VENTANA_CORRECCION_MS);
    if (pagos.length)
      await this.transferencias.createQueryBuilder().insert().into(TransferenciaRecibida).values(pagos.map((p) => ({
        empresaId: cuenta.empresaId, mpUserId: cuenta.mpUserId, operacionId: String(p.id), importe: Number(p.transaction_amount),
        moneda: String(p.currency_id), estadoMp: String(p.status), paymentTypeId: p.payment_type_id ?? p.payment_method?.type ?? null,
        fechaOperacion: new Date(p.date_created), fechaAcreditacion: p.date_approved ? new Date(p.date_approved) : null,
      }))).orIgnore().execute();
    // Un cobro por alias de ese importe esperando la plata, en cualquier playa de la cuenta: esa
    // transferencia puede ser suya. No se ofrece para corregir hasta que ese cobro se resuelva.
    if (pagos.length && await this.cobroPorAliasAbierto(this.dataSource.manager, cuenta.mpUserId, importe))
      return { disponible: false as const, motivo: 'Hay un cobro por alias esperando una transferencia de ese importe. Esperá a que se resuelva o dejá la corrección para administración.', opciones: [] };
    // Ni las usadas ni las que quedaron en revisión para un cobro por alias.
    const usadas = pagos.length
      ? new Set((await this.transferencias.findBy({ mpUserId: cuenta.mpUserId, operacionId: In(pagos.map((p) => String(p.id))), estado: In(['USADA', 'REVISION']) })).map((t) => t.operacionId))
      : new Set<string>();
    const opciones = [];
    for (const p of pagos.filter((p) => !usadas.has(String(p.id)))) {
      const pagador = await this.pagador(cuenta, String(p.id), null);
      opciones.push({ operacionId: String(p.id), importe: Number(p.transaction_amount), fecha: new Date(p.date_created).toISOString(), ...pagador });
    }
    return { disponible: true as const, motivo: null, opciones };
  }

  /**
   * Usa una transferencia para respaldar una corrección, dentro de la transacción de la corrección:
   * la bloquea y la marca USADA para siempre. Vuelve a validar todo con la fila bloqueada: que sea
   * de esta empresa, que nadie la haya usado, el importe y la hora. El índice único de la operación
   * impide que una misma acreditación respalde dos cobros.
   */
  async usarEnCorreccion(m: EntityManager, operacionId: string, datos: { importe: number; cobradoEl: Date; registrationId: string; usuarioId: string }) {
    const empresaId = this.empresaActual();
    const h = await this.habilitacion(empresaId);
    if (h.ok === false) throw new ForbiddenException({ code: h.code, message: h.message });
    const repo = m.getRepository(TransferenciaRecibida);
    const t = await repo.findOne({ where: { mpUserId: h.cuenta.mpUserId, operacionId }, lock: { mode: 'pessimistic_write' } });
    if (!t || t.empresaId !== empresaId)
      throw new NotFoundException({ code: 'TRANSFERENCIA_NO_ENCONTRADA', message: 'No encontramos esa transferencia. Buscá de nuevo.' });
    if (t.estado === 'USADA')
      throw new ConflictException({ code: 'TRANSFERENCIA_USADA', message: 'Esa transferencia ya respalda otro cobro.' });
    if (t.estado === 'REVISION' || await this.cobroPorAliasAbierto(m, h.cuenta.mpUserId, t.importe))
      throw new ConflictException({ code: 'TRANSFERENCIA_RESERVADA', message: 'Esa transferencia puede ser de un cobro por alias que todavía espera la plata. Se resuelve primero ese cobro.' });
    if (Math.abs(t.importe - datos.importe) >= 0.005 || Math.abs(t.fechaOperacion.getTime() - datos.cobradoEl.getTime()) > VENTANA_CORRECCION_MS)
      throw new BadRequestException({ code: 'TRANSFERENCIA_NO_CORRESPONDE', message: 'Esa transferencia no corresponde a este cobro: el importe o la hora no coinciden.' });
    await repo.update({ id: t.id }, { estado: 'USADA', registrationId: datos.registrationId, usadaEnPlayaId: tenantContext.getStore()?.playaId ?? null,
      modo: 'CORRECCION', usadaEl: new Date(), usadaPor: datos.usuarioId });
    return { transferenciaId: t.id, operacionId: t.operacionId, paymentTypeId: t.paymentTypeId };
  }

  // ¿Hay un cobro por alias abierto de ese importe en la cuenta? Los intentos se leen a nivel
  // empresa (todas las playas que cobran con la misma cuenta).
  private async cobroPorAliasAbierto(m: import('typeorm').EntityManager, mpUserId: string, importe: number) {
    return m.getRepository(CobroTransferencia).exists({ where: { mpUserId, importe: Math.round(importe), estado: In([...ABIERTOS]) } });
  }

  private async confirmar(
    intentoId: string,
    operacionId: string,
    usuarioId: string,
    modo: ModoAsociacion,
  ) {
    const registro = await this.dataSource.transaction(async (m) => {
      const repoI = m.getRepository(CobroTransferencia);
      const repoT = m.getRepository(TransferenciaRecibida);
      const intento = await repoI.findOne({
        where: { id: intentoId },
        lock: { mode: 'pessimistic_write' },
      });
      if (
        !intento ||
        !(ABIERTOS as readonly string[]).includes(intento.estado) ||
        (modo === 'AUTOMATICO_COINCIDENCIA_UNICA' &&
          intento.estado !== 'ESPERANDO')
      )
        throw new ConflictException({
          code: 'COBRO_CERRADO',
          message: 'Este cobro ya no está esperando una transferencia.',
        });
      const t = await repoT.findOne({
        where: { mpUserId: intento.mpUserId, operacionId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!t)
        throw new NotFoundException(
          'Esa transferencia no está entre las opciones de este cobro.',
        );
      if (t.estado === 'USADA')
        throw new ConflictException({
          code: 'TRANSFERENCIA_USADA',
          message: 'Esta transferencia ya fue utilizada.',
        });
      if (modo === 'AUTOMATICO_COINCIDENCIA_UNICA' && t.estado !== 'DISPONIBLE')
        throw new ConflictException({
          code: 'TRANSFERENCIA_EN_REVISION',
          message: 'Esta transferencia quedó en revisión.',
        });
      // La de su búsqueda, o, elegida a mano, una anterior que ningún otro cobro pueda reclamar
      // (se vuelve a mirar acá, con el intento y la transferencia bloqueados).
      const valida =
        compite({ ...intento, cerradoEl: null }, t) ||
        (modo === 'MANUAL' &&
          esAnteriorElegible(
            intento,
            t,
            await this.intentosDeCuenta(intento.mpUserId, m),
          ));
      if (!valida)
        throw new BadRequestException(
          'Esa transferencia no corresponde a este cobro: el importe o la hora no coinciden, o la puede reclamar otro cobro.',
        );

      // Un abono cobrado al registrarlo queda pagado sin retirarse: el vehículo recién entra.
      // Un anticipo al entrar queda como pago de la estadía, sin registrar la salida.
      const anticipo = intento.detalle?.anticipo;
      const acreditar = intento.tipo === 'ABONO'
        ? (mm: import('typeorm').EntityManager, id: string, importe: number, ref: string, usuario: string) =>
            this.tickets.acreditarTransferenciaAbonoEn(mm, id, importe, ref, usuario, !intento.detalle?.alIngresar)
        : anticipo
          ? (mm: import('typeorm').EntityManager, id: string, importe: number, ref: string, usuario: string) =>
              this.tickets.acreditarAnticipoEn(mm, id, importe, 'TRANSFER', ref, usuario, anticipo)
          : this.tickets.acreditarTransferenciaEn.bind(this.tickets);
      const r = await externalPayment.run({ userId: intento.creadoPor, at: intento.createdAt, medio: 'ALIAS' }, async () => intento.tipo === 'INQUILINO' ? await this.acreditarInquilino(m, intento, usuarioId) : await acreditar(
        m,
        intento.registrationId,
        intento.importe,
        `Transferencia MercadoPago ${operacionId}`,
        usuarioId,
      ));
      if (r.yaCerrada)
        throw new ConflictException({
          code: 'ESTADIA_YA_COBRADA',
          message: 'La estadía ya se cobró por otro medio.',
        });

      const ahora = new Date();
      await repoT.update(
        { id: t.id },
        {
          estado: 'USADA',
          cobroId: intento.id,
          registrationId: intento.registrationId,
          usadaEnPlayaId: intento.playaId,
          modo,
          usadaEl: ahora,
          usadaPor: usuarioId,
        },
      );
      await repoI.update(
        { id: intento.id },
        {
          estado: 'CONFIRMADO',
          operacionId,
          modo,
          confirmadoPor: usuarioId,
          cerradoEl: ahora,
          salidaRegistrada: r.cerrada,
          saldoPendiente: r.saldoPendiente || null,
        },
      );
      return intento.tipo === 'HORA' ? r.registration as TicketRegistration : null;
    });
    if (registro) this.tickets.emitirRegistro(registro);
    this.logger.log(
      `Cobro por transferencia ${intentoId} confirmado con la operación ${operacionId} (${modo}).`,
    );
  }

  // Si la confirmación falló porque la estadía ya estaba cobrada, el intento termina ahí.
  private async siYaCobrada(intento: CobroTransferencia, error: unknown) {
    const code = (error as any)?.getResponse?.()?.code;
    if (code === 'ESTADIA_YA_COBRADA')
      await this.cerrar(intento.id, 'PAGADO_OTRO_MEDIO');
  }

  // Se cierra a la hora de su vencimiento si ya pasó: un cobro abandonado que alguien vuelve a abrir
  // (o cancela) horas después no vuelve a reclamar las transferencias de su importe por otra gracia.
  private async cerrar(
    id: string,
    estado: 'CANCELADO' | 'VENCIDO' | 'PAGADO_OTRO_MEDIO',
    // Desde qué estados: si otra consulta lo pasó a revisión en el medio, soltarlo no lo cancela.
    desde: readonly string[] = ABIERTOS,
  ) {
    await this.intentos.update(
      { id, estado: In([...desde]) },
      { estado, cerradoEl: () => 'LEAST(now(), "venceEl")' },
    );
  }

  private async resumenAbono(id: string) {
    const registro = await this.tickets.getRegistrationForDay(id);
    if (!registro || registro.playaId !== this.scope().playaId) throw new NotFoundException('Abono no encontrado.');
    if (registro.retired) throw new BadRequestException('Este abono ya está cerrado.');
    return { saldoACobrar: registro.paid ? 0 : registro.price };
  }

  private async acreditarInquilino(m: import('typeorm').EntityManager, intento: CobroTransferencia, usuarioId: string) {
    await this.cuentasCorriente.registrarTransferenciaAliasEn(m, intento.registrationId, {
      importe: intento.importe, receiptIds: intento.detalle?.receiptIds, nota: intento.detalle?.nota, cobroId: intento.id,
    }, usuarioId);
    return { yaCerrada: false as const, cerrada: false, saldoPendiente: 0, registration: null };
  }

  private async cobradaPorOtroMedio(registrationId: string, tipo: 'HORA' | 'ABONO' | 'INQUILINO' = 'HORA') {
    if (tipo === 'INQUILINO') {
      const cliente = await this.dataSource.getRepository(Customer).findOne({ where: { id: registrationId }, withDeleted: true });
      // Pagar otro cargo del mismo inquilino no cancela este cobro: puede dejar saldo a favor.
      return !cliente || cliente.playaId !== this.scope().playaId || cliente.customerType !== 'RENTER';
    }
    if (tipo === 'ABONO') {
      const registro = await this.dataSource.getRepository(TicketRegistrationForDay).findOneBy({ id: registrationId });
      return !registro || !!registro.retired || !!registro.paid;
    }
    const registro = await this.dataSource
      .getRepository(TicketRegistration)
      .findOneBy({ id: registrationId });
    if (!registro || registro.departureTime) return true;
    const resumen = await this.tickets.getCloseSummary(registrationId);
    return resumen.saldoACobrar <= 0;
  }

  /**
   * Los intentos de TODAS las playas que cobran con esta cuenta y que importan para decidir: los
   * abiertos, y los cerrados hace poco (un pago tardío puede ser de ellos).
   */
  private async intentosDeCuenta(mpUserId: string, m?: EntityManager) {
    const limite = new Date(Date.now() - GRACIA_PAGO_TARDIO_MS - ESPERA_MS);
    return (m ? m.getRepository(CobroTransferencia) : this.intentos)
      .createQueryBuilder('i')
      .where('i.mpUserId = :mpUserId', { mpUserId })
      .andWhere('(i.estado IN (:...abiertos) OR i.cerradoEl >= :limite)', {
        abiertos: [...ABIERTOS],
        limite,
      })
      .getMany();
  }

  /**
   * Guarda las transferencias recibidas que coinciden en importe con algún intento que importa. Las
   * demás (otros importes, pagos que no son transferencias) no se guardan. Repetir la consulta no
   * duplica nada: la operación es única por cuenta.
   */
  private async guardarCandidatas(
    cuenta: CuentaMercadoPago,
    pagos: any[],
    intentosCuenta: CobroTransferencia[],
  ) {
    const importes = intentosCuenta
      .filter((i) => i.estado !== 'CONFIRMADO')
      .map((i) => i.importe);
    const filas = pagos
      .filter((p) => esTransferenciaRecibida(p, cuenta.mpUserId))
      .filter((p) =>
        importes.some(
          (importe) => Math.abs(Number(p.transaction_amount) - importe) < 0.005,
        ),
      )
      .map((p) => ({
        empresaId: cuenta.empresaId,
        mpUserId: cuenta.mpUserId,
        operacionId: String(p.id),
        importe: Number(p.transaction_amount),
        moneda: String(p.currency_id),
        estadoMp: String(p.status),
        paymentTypeId: p.payment_type_id ?? p.payment_method?.type ?? null,
        fechaOperacion: new Date(p.date_created),
        fechaAcreditacion: p.date_approved ? new Date(p.date_approved) : null,
      }));
    if (!filas.length) return;
    await this.transferencias
      .createQueryBuilder()
      .insert()
      .into(TransferenciaRecibida)
      .values(filas)
      .orIgnore()
      .execute();
  }

  /**
   * Nombre y banco de quien pagó una operación, desde el detalle del pago (`GET /v1/payments/:id`).
   * Solo para las opciones en revisión que la búsqueda trajo sin nombre; queda unos minutos en
   * memoria para no pedirlo en cada consulta de la pantalla. Si falla, no hay nombre: no es error.
   */
  private async pagador(
    cuenta: CuentaMercadoPago,
    operacionId: string,
    entidad: string | null,
  ): Promise<{
    nombre: string | null;
    entidad: string | null;
    documento: string | null;
  }> {
    const clave = `${cuenta.mpUserId}:${operacionId}`;
    const guardado = pagadores.get(clave);
    if (guardado && guardado.hasta > Date.now()) return guardado.datos;
    let datos = {
      nombre: null as string | null,
      entidad,
      documento: null as string | null,
    };
    try {
      const token = await this.mercadoPago.tokenDeEmpresa(cuenta.empresaId);
      const respuesta = await fetch(`${API}/v1/payments/${operacionId}`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(TIEMPO_LIMITE_MS),
      });
      if (respuesta.ok) {
        const pago = await respuesta.json();
        if (String(pago?.collector_id) === String(cuenta.mpUserId)) {
          const d = datosDelPagador(pago);
          datos = {
            nombre: d.nombre,
            entidad: d.entidad ?? entidad,
            documento: d.documento,
          };
        }
      } else await respuesta.body?.cancel();
    } catch {
      // Sin detalle se muestra sin nombre; la elección sigue siendo del operador.
    }
    pagadores.set(clave, { datos, hasta: Date.now() + 5 * 60_000 });
    return datos;
  }

  /**
   * Los pagos de la cuenta desde `desde`, de a 100 y hasta MAXIMO_PAGOS. Si la búsqueda no se
   * puede completar, es un error: no se decide con una lista parcial.
   */
  private leer(cuenta: CuentaMercadoPago, desde: Date): Promise<Lectura> {
    const ahora = Date.now();
    const previa = lecturas.get(cuenta.mpUserId);
    if (previa && previa.hasta > ahora && previa.desde <= desde.getTime())
      return previa.promesa;
    const promesa = this.buscar(cuenta, desde);
    lecturas.set(cuenta.mpUserId, {
      desde: desde.getTime(),
      hasta: ahora + REUSO_MS,
      promesa,
    });
    return promesa;
  }

  private async buscar(
    cuenta: CuentaMercadoPago,
    desde: Date,
  ): Promise<Lectura> {
    const consultadoEl = new Date();
    let token: string;
    try {
      token = await this.mercadoPago.tokenDeEmpresa(cuenta.empresaId);
    } catch (error) {
      return {
        ok: false,
        consultadoEl,
        error:
          error instanceof Error
            ? error.message
            : 'No se pudo usar la cuenta de MercadoPago.',
      };
    }
    const pagos: any[] = [];
    for (let offset = 0; offset < MAXIMO_PAGOS; offset += 100) {
      const busqueda = new URLSearchParams({
        sort: 'date_created',
        criteria: 'desc',
        range: 'date_created',
        // Un minuto de margen para los relojes de MercadoPago y del servidor.
        begin_date: new Date(desde.getTime() - 60_000).toISOString(),
        end_date: new Date(Date.now() + 60_000).toISOString(),
        limit: '100',
        offset: String(offset),
      });
      let respuesta: Response;
      try {
        respuesta = await fetch(`${API}/v1/payments/search?${busqueda}`, {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(TIEMPO_LIMITE_MS),
        });
      } catch {
        return {
          ok: false,
          consultadoEl,
          error: 'No se pudo consultar MercadoPago. Reintentá en un momento.',
        };
      }
      if (!respuesta.ok) {
        // El cuerpo no se loguea: puede traer datos de pagos.
        await respuesta.body?.cancel();
        this.logger.warn(
          `MercadoPago respondió ${respuesta.status} a la búsqueda de pagos de la cuenta ${cuenta.mpUserId}.`,
        );
        return {
          ok: false,
          consultadoEl,
          error: `No se pudo consultar MercadoPago (respondió ${respuesta.status}). Reintentá en un momento.`,
        };
      }
      const datos = (await respuesta.json()) as {
        results?: any[];
        paging?: { total?: number };
      };
      const pagina = datos.results ?? [];
      pagos.push(...pagina);
      const total = datos.paging?.total ?? pagos.length;
      if (pagos.length >= total || pagina.length === 0)
        return { ok: true, pagos, consultadoEl };
    }
    return {
      ok: false,
      consultadoEl,
      error:
        'Entraron demasiados pagos en el período para revisarlos todos. Cancelá y cobrá de otra forma.',
    };
  }

  /** Lo que ve la pantalla de cobro. Sin tokens ni respuestas de MercadoPago. */
  private async vista(
    intento: CobroTransferencia,
    extra: {
      consulta?:
        | { ok: true; consultadoEl: Date }
        | { ok: false; code: string; error: string };
      motivoRevision?: string;
      opciones?: unknown[];
      // Mientras espera: las del mismo importe que entraron un rato antes de abrirlo, para elegir.
      anteriores?: unknown[];
      // Quién pagó la transferencia recién asociada; solo en la respuesta que la confirma.
      pagador?: { nombre: string | null };
    } = {},
  ) {
    const cuenta = await this.cuentas.findOneBy({
      empresaId: intento.empresaId,
    });
    const usada =
      intento.estado === 'CONFIRMADO' && intento.operacionId
        ? await this.transferencias.findOneBy({
            mpUserId: intento.mpUserId,
            operacionId: intento.operacionId,
          })
        : null;
    return {
      id: intento.id,
      registrationId: intento.registrationId,
      tipo: intento.tipo,
      estado: intento.estado,
      importe: intento.importe,
      moneda: intento.moneda,
      alias: cuenta?.alias ?? null,
      creadoEl: intento.createdAt,
      buscarDesde: intento.buscarDesde,
      ventanaMinutos: intento.ventanaMinutos,
      puedeAmpliar: intento.ventanaMinutos < VENTANA_AMPLIADA_MIN,
      venceEl: intento.venceEl,
      cerradoEl: intento.cerradoEl,
      modo: intento.modo,
      salidaRegistrada: intento.salidaRegistrada,
      saldoPendiente: intento.saldoPendiente,
      anticipo: intento.detalle?.anticipo ?? null,
      transferencia: usada
        ? {
            operacionId: usada.operacionId,
            importe: usada.importe,
            fechaOperacion: usada.fechaOperacion,
            detectadaEl: usada.detectadaEl,
            nombre: extra.pagador?.nombre ?? null,
          }
        : null,
      consulta: extra.consulta ?? null,
      motivoRevision: extra.motivoRevision ?? null,
      opciones: extra.opciones ?? [],
      anteriores: extra.anteriores ?? [],
      ...(intento.tipo === 'INQUILINO' && intento.estado === 'CONFIRMADO'
        ? { recibo: await this.cuentasCorriente.reciboDeCobro(intento.id) }
        : {}),
    };
  }
}
