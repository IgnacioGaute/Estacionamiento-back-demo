import { bloquearCaja } from './bloqueo-caja';
import { efectivoEnCaja, efectivoEsquemaAnterior } from './libro-turno';
import { operationContext, operationNow, operationTransaction } from 'src/common/operation-context';
import { publishAutomaticNote } from 'src/notes/automatic-note';
import { SUELDOS, usuariosConSueldoConfigurable } from './sueldos';
import { exitCount, guardarFoto, operatorShift, rolloverShifts, occupancyAt, salaryWithdrawal, shiftSummary, sumarResumenes, SHIFT_TZ } from './turno-book';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, IsNull, Not, Repository } from 'typeorm';
import { CashRegister } from './entities/cash-register.entity';
import { CashSession } from './entities/cash-session.entity';
import { CashSessionMovement } from './entities/cash-session-movement.entity';
import { CajaDto, CashSessionMovementDto } from './dto/caja.dto';
import { Turno } from './entities/turno.entity';
import { TicketScheduleSettings } from 'src/tickets/entities/ticket-schedule-settings.entity';
import { Movimiento } from 'src/movimientos/entities/movimiento.entity';
import { OpenTurnoDto } from './dto/open-turno.dto';
import { CloseTurnoDto, CompararConteoDto } from './dto/close-turno.dto';
import { User, UserRole } from 'src/users/entities/user.entity';
import { tenantContext } from 'src/tenancy/tenant-context';
import dayjs from 'dayjs';
import { exigirCobro } from 'src/tenancy/modalidad';
import { cobrosSinVerificar, conciliacionCaja, estadiasParaRevisar } from './conciliacion-caja';
import { recaudacionDeTurnos, sumarRecaudacion, totalRecaudacion, type RecaudacionTurno } from './recaudacion';
import { cobrosEfectivoTurno } from './cobros-efectivo';
import { cambiosDeDesglose, conteoDelArqueo } from './conteo-billetes';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';

dayjs.extend(utc);
dayjs.extend(timezone);

export type FiltrosTurnos = { estado?: 'ABIERTO' | 'CERRADO'; desde?: string; hasta?: string; usuarioId?: string; fechaPor?: 'APERTURA' | 'CIERRE'; soloDiferencias?: boolean };

// Hasta cuántos cierres entran en un análisis y de cuántos se buscan las señales que explican la
// diferencia: con «Todos» serían años y cada consulta a Gemini se paga.
const ANALISIS_CIERRES = 300;
const ANALISIS_DETALLE = 8;

@Injectable()
export class TurnosService {
  constructor(
    @InjectRepository(Turno) private readonly turnoRepository: Repository<Turno>,
    @InjectRepository(Movimiento) private readonly movimientoRepository: Repository<Movimiento>,
    private readonly dataSource: DataSource,
  ) {}

  async findOpenTurnoOrNull(usuarioId: string, manager?: EntityManager): Promise<Turno | null> {
    const replay = operationContext.getStore();
    if (replay) return replay.shiftId ? replay.manager.getRepository(Turno).findOneBy({ id: replay.shiftId, usuarioApertura: { id: usuarioId } }) : null;
    if (!manager) return operationTransaction(this.dataSource, m => this.findOpenTurnoOrNull(usuarioId, m));
    await rolloverShifts(manager);
    // Mismo orden de locks que cobros y cierre: libro de caja, luego turno del operador.
    if (manager) await bloquearCaja(manager);
    const repository = (manager ?? this.dataSource.manager).getRepository(Turno);
    return repository.findOne({ where: { usuarioApertura: { id: usuarioId }, estado: 'ABIERTO' }, ...(manager ? { lock: { mode: 'pessimistic_write' as const } } : {}) });
  }

  async getOpenTurno(usuarioId: string) {
    const turno = await this.findOpenTurnoOrNull(usuarioId);
    if (!turno) throw new NotFoundException({ code: 'NO_OPEN_TURNO', message: 'No hay un turno de caja abierto.' });
    return turno;
  }

  // El efectivo esperado del cajón de un turno, del libro del turno.
  private async cashTotal(turno: Turno, manager: EntityManager) {
    return turno.cashSessionId ? efectivoEnCaja(manager, turno.cashSessionId) : efectivoEsquemaAnterior(manager, turno);
  }

  private async ensureCajas(manager: EntityManager) {
    const repo = manager.getRepository(CashRegister);
    if (!await repo.exists({ where: { principal: true } })) await repo.save(repo.create({ nombre: 'Caja principal', principal: true, activa: true }));
    return repo.find({ order: { principal: 'DESC', createdAt: 'ASC' } });
  }

  private async cajaContext(caja: CashRegister, manager: EntityManager, vehiculosActivos?: number) {
    const repo = manager.getRepository(CashSession);
    const session = await repo.findOne({ where: { cajaId: caja.id, estado: 'ABIERTO' } });
    const last = await repo.findOne({ where: { cajaId: caja.id, estado: 'CERRADO' }, order: { fechaCierre: 'DESC', id: 'DESC' } });
    // Transición: sólo la primera apertura de Caja principal puede recibir el último fondo
    // del esquema anterior. Nunca se suman los fondos de cierres de distintos usuarios.
    const legacy = caja.principal && !session && !last
      ? await manager.getRepository(Turno).findOne({ where: { cashSessionId: IsNull(), estado: 'CERRADO', efectivoParaSiguiente: Not(IsNull()), recibidoPorTurnoId: IsNull() }, relations: ['usuarioCierre'], withDeleted: true, order: { fechaCierre: 'DESC', id: 'DESC' } }) : null;
    const users = session ? await manager.getRepository(Turno).find({ where: { cashSessionId: session.id, estado: 'ABIERTO' }, relations: ['usuarioApertura'], order: { fechaApertura: 'ASC' } }) : [];
    const movements = session ? await manager.getRepository(CashSessionMovement).find({ where: { sesionId: session.id }, relations: ['usuario'], order: { createdAt: 'DESC' } }) : [];
    const entregado = last ? await manager.getRepository(Turno).findOne({ where: { cashSessionId: last.id, cierreCaja: true }, relations: ['usuarioCierre'], withDeleted: true }) : legacy;
    const responsable = entregado?.usuarioCierre;
    const operador = responsable ? [responsable.firstName, responsable.lastName].filter(Boolean).join(' ').trim() || responsable.username : entregado?.nombre;
    return { ...caja, session, pending: last, legacyPending: legacy,
      // cierreAutomatico: la cerró el sistema a las 00:00 sin contar; lo que «dejó» es el saldo esperado.
      traspaso: { operador: operador && operador !== 'Turno' ? operador : null, fechaCierre: entregado?.fechaCierre ?? last?.fechaCierre ?? null,
        cierreAutomatico: last?.cierreAutomatico === true,
        vehiculosDejados: entregado?.vehiculosFin ?? null, vehiculosActivos: vehiculosActivos ?? await occupancyAt(manager, operationNow()) },
      movimientos: movements.map(m => ({ id: m.id, amount: m.amount, tipo: m.tipo, motivo: m.motivo, operador: m.usuario ? [m.usuario.firstName, m.usuario.lastName].join(' ').trim() : 'Usuario no disponible' })),
      efectivoDisponible: session ? await efectivoEnCaja(manager, session.id) : last?.efectivoParaSiguiente ?? legacy?.efectivoParaSiguiente ?? 0,
      // Quién la tiene: una caja abierta es de su operador (una persona por caja).
      operadores: users.map(t => ({ turnoId: t.id, id: t.usuarioApertura?.id, nombre: t.nombre })),
    };
  }

  // `conEsperado`: solo administración. Al operador no le llega el efectivo esperado ni lo cobrado en
  // efectivo de su turno abierto (arqueo ciego): la diferencia se la dice el servidor al comparar.
  private async turnoContext(turno: Turno, manager: EntityManager, conEsperado: boolean) {
    const caja = turno.cajaId ? await manager.getRepository(CashRegister).findOneBy({ id: turno.cajaId }) : null;
    // Con qué fondo se abrió la caja: el cierre se lo recuerda a quien cuenta, para que lo sume a
    // lo cobrado. Es lo que se confirmó al abrir, no el esperado: no rompe el conteo ciego. Un tramo
    // que sigue después de las 00:00 tiene fondo 0: cuenta con el de la caja.
    const sesion = turno.cashSessionId ? await manager.getRepository(CashSession).findOneBy({ id: turno.cashSessionId }) : null;
    const primero = turno.cashSessionId ? await manager.getRepository(Turno).findOne({ where: { cashSessionId: turno.cashSessionId }, order: { fechaApertura: 'ASC' }, select: { id: true }, withDeleted: true }) : null;
    const base = { ...turno, fondoObjetivo: caja?.fondoObjetivo ?? 0, fondoCaja: sesion ? sesion.fondoInicial : turno.fondoInicial ?? 0, abrioLaCaja: !primero || primero.id === turno.id };
    const resumen = await shiftSummary(manager, turno);
    if (!conEsperado) {
      // Lo que deja deducir el esperado: el efectivo cobrado y el neto del cajón.
      const sinEfectivo = resumen ? { ...resumen, efectivoCobrado: null, efectivoNeto: null, cobrosEnEfectivo: null } : null;
      return { ...base, resumen: sinEfectivo };
    }
    // La conciliación no viaja acá: el contexto se pide cada minuto y llegaría al celular antes de
    // contar. Se pide aparte, al cargar el conteo (ver conciliacion()).
    const disponible = await this.cashTotal(turno, manager);
    return { ...base, resumen, efectivoDisponible: disponible, efectivoOperado: resumen?.efectivoNeto ?? 0,
      sueldoSugerido: salaryWithdrawal(disponible, caja?.fondoObjetivo ?? 0, SUELDOS.activos ? turno.sueldoPrevisto : 0) };
  }

  async getCashContext(usuarioId = tenantContext.getStore()?.userId) {
    if (!usuarioId) throw new UnauthorizedException('Esta acción requiere un usuario autenticado.');
    return operationTransaction(this.dataSource, async manager => {
      await bloquearCaja(manager);
      await rolloverShifts(manager);
      const settings = await manager.getRepository(TicketScheduleSettings).findOne({ where: {} });
      const registers = await this.ensureCajas(manager);
      const vehiculosActivos = await occupancyAt(manager, operationNow());
      const cajas = await Promise.all(registers.filter(c => c.activa && (settings?.multipleShiftsEnabled || c.principal)).map(c => this.cajaContext(c, manager, vehiculosActivos)));
      const repo = manager.getRepository(Turno);
      const own = await repo.findOne({ where: { usuarioApertura: { id: usuarioId }, estado: 'ABIERTO' }, relations: ['usuarioApertura', 'caja'] });
      const rol = tenantContext.getStore()?.role;
      const admin = ['ADMIN', 'SUPER_ADMIN'].includes(rol ?? '');
      // Arqueo ciego: el operador no recibe el esperado. Administración y los procesos internos sí.
      const ciego = rol === 'USER';
      const active = own ? await this.turnoContext(own, manager, !ciego) : null;
      const abiertos = admin ? await repo.find({ where: { estado: 'ABIERTO' }, relations: ['usuarioApertura', 'caja'], order: { fechaApertura: 'ASC' } }) : [];
      const openTurnos = await Promise.all(abiertos.map(t => this.turnoContext(t, manager, true)));
      const main = cajas.find(c => c.principal);
      const pending = main?.pending ? await repo.findOne({ where: { cashSessionId: main.pending.id, cierreCaja: true } }) : main?.legacyPending ?? null;
      // El saldo de una caja abierta tampoco le llega al operador: es el esperado de quien la tiene.
      const cajasVisibles = ciego ? cajas.map(c => (c.session ? { ...c, efectivoDisponible: null } : c)) : cajas;
      return { active, pending, efectivoDisponible: ciego ? null : (active && 'efectivoDisponible' in active ? active.efectivoDisponible : cajas[0]?.efectivoDisponible ?? 0),
        openTurnos, cajas: cajasVisibles, multipleShiftsEnabled: settings?.multipleShiftsEnabled === true };
    });
  }

  async getConfiguration() {
    return operationTransaction(this.dataSource, async manager => {
      await bloquearCaja(manager);
      const cajas = await this.ensureCajas(manager);
      return { cajas, usuarios: await usuariosConSueldoConfigurable(manager), hayTurnosAbiertos: await manager.getRepository(Turno).exists({ where: { estado: 'ABIERTO' } }) };
    });
  }

  async saveCaja(dto: CajaDto, id?: string) {
    return operationTransaction(this.dataSource, async manager => {
      await bloquearCaja(manager);
      await exigirCobro(manager);
      const repo = manager.getRepository(CashRegister);
      const cajas = await this.ensureCajas(manager);
      const caja = id ? await repo.findOneBy({ id }) : repo.create({ principal: false, activa: true });
      if (!caja) throw new NotFoundException('Caja no encontrada.');
      const nombre = dto.nombre.trim();
      if (!nombre) throw new BadRequestException('Escribí el nombre de la caja.');
      if (cajas.some(c => c.id !== id && c.nombre.toLocaleLowerCase() === nombre.toLocaleLowerCase())) throw new ConflictException('Ya existe una caja con ese nombre.');
      if (dto.activa === false && id) {
        if (caja.principal) throw new BadRequestException('La caja principal debe permanecer disponible.');
        if (await manager.getRepository(CashSession).exists({ where: { cajaId: id, estado: 'ABIERTO' } })) throw new ConflictException('Cerrá la caja antes de desactivarla.');
        const last = await manager.getRepository(CashSession).findOne({ where: { cajaId: id, estado: 'CERRADO' }, order: { fechaCierre: 'DESC' } });
        if ((last?.efectivoParaSiguiente ?? 0) > 0) throw new ConflictException('La caja tiene efectivo pendiente. Retiralo al cerrar antes de desactivarla.');
      }
      Object.assign(caja, { nombre, activa: dto.activa ?? caja.activa, fondoObjetivo: dto.fondoObjetivo ?? caja.fondoObjetivo });
      return repo.save(caja);
    });
  }

  async addCashMovement(sesionId: string, usuarioId: string, dto: CashSessionMovementDto, rol?: UserRole) {
    if (!['ADMIN', 'SUPER_ADMIN'].includes(rol ?? '')) throw new ForbiddenException('Sólo el administrador puede registrar retiros o aportes de efectivo.');
    return operationTransaction(this.dataSource, async manager => {
      await bloquearCaja(manager);
      await exigirCobro(manager);
      const session = await manager.getRepository(CashSession).findOneBy({ id: sesionId, estado: 'ABIERTO' });
      if (!session) throw new ConflictException('La caja ya está cerrada.');
      const expected = await efectivoEnCaja(manager, sesionId);
      if (dto.efectivoEsperado !== expected) throw new ConflictException('El efectivo cambió. Actualizá la caja antes de registrar el movimiento.');
      if (!dto.motivo.trim()) throw new BadRequestException('Indicá el motivo del movimiento.');
      if (dto.tipo === 'RETIRO' && dto.importe > expected) throw new BadRequestException('No podés retirar más efectivo del disponible.');
      const own = await operatorShift(manager, usuarioId);
      const movement = await manager.getRepository(CashSessionMovement).save({ ...(operationContext.getStore() ? { createdAt: operationNow() } : {}), sesionId, usuarioId, turnoId: own?.cashSessionId === sesionId ? own.id : null, tipo: dto.tipo, amount: dto.tipo === 'RETIRO' ? -dto.importe : dto.importe, motivo: dto.motivo.trim() });
      const caja = await manager.getRepository(CashRegister).findOneBy({ id: session.cajaId });
      await publishAutomaticNote(manager, { sourceKey: `caja-movimiento:${movement.id}`, origin: dto.tipo === 'RETIRO' ? 'Retiro de caja' : 'Aporte de caja', sourceType: 'CAJA', sourceId: session.id, usuarioId, paraRevisar: false, description: dto.motivo, context: `${caja?.nombre ?? 'Caja'} · $ ${dto.importe.toLocaleString('es-AR')}` });
      return movement;
    });
  }

  /**
   * Cómo se llega al efectivo esperado de la caja del turno, con los conteos de relevo y las
   * estadías para revisar. Solo el responsable del turno o administración. La pantalla la pide
   * después de que el operador carga el conteo (el arqueo es ciego).
   */
  async conciliacion(id: string, usuarioId: string, rol?: UserRole) {
    const turno = await this.turnoRepository.findOne({ where: { id }, relations: ['usuarioApertura'] });
    if (!turno) throw new NotFoundException('Turno no encontrado.');
    if (turno.usuarioApertura?.id !== usuarioId && !['ADMIN', 'SUPER_ADMIN'].includes(rol ?? ''))
      throw new ForbiddenException('Solo el responsable del turno o un administrador pueden ver la caja.');
    return conciliacionCaja(this.dataSource.manager, turno);
  }

  // Los cobros en efectivo que recibió este turno (no toda la caja compartida), para el historial.
  async cobrosEfectivo(id: string) {
    const turno = await this.turnoRepository.findOne({ where: { id } });
    if (!turno) throw new NotFoundException('Turno no encontrado.');
    return cobrosEfectivoTurno(this.dataSource.manager, turno);
  }

  /**
   * Compara el conteo del arqueo con lo esperado. La resta la hace el servidor con el saldo de ese
   * momento: antes la hacía el celular con el esperado de la última consulta (cada minuto) y, si
   * entraba un cobro en el medio, mostraba «Coincide» y después el cierre se rechazaba. El cierre
   * manda el esperado que devolvió esta comparación; si cambió, pide comparar de nuevo. No guarda
   * nada: el primer conteo lo manda el cierre.
   */
  async comparar(id: string, usuarioId: string, dto: CompararConteoDto, rol?: UserRole) {
    const turno = await this.turnoRepository.findOne({ where: { id }, relations: ['usuarioApertura'] });
    if (!turno) throw new NotFoundException('Turno no encontrado.');
    if (turno.usuarioApertura?.id !== usuarioId && !['ADMIN', 'SUPER_ADMIN'].includes(rol ?? ''))
      throw new ForbiddenException('Solo el responsable del turno o un administrador pueden contar la caja.');
    if (turno.estado !== 'ABIERTO') throw new BadRequestException('Este turno ya está cerrado.');
    const conteo = { efectivoContado: dto.efectivoContado, desglose: dto.desglose };
    conteoDelArqueo(conteo);
    if (conteo.efectivoContado === undefined) throw new BadRequestException('Escribí el total que contaste.');
    const esperado = await this.cashTotal(turno, this.dataSource.manager);
    return { contado: conteo.efectivoContado, esperado, diferencia: esperado - conteo.efectivoContado };
  }

  async open(usuarioId: string, dto: OpenTurnoDto, rol?: UserRole): Promise<Turno> {
    // El super admin no es parte de la empresa: su turno mezclaba su efectivo con la caja de la playa
    // y, abierto, trabó el corte de medianoche de toda la playa (12/11/2026). Puede registrar
    // entradas y salidas sin turno, como administración.
    if (rol === 'SUPER_ADMIN') throw new ForbiddenException({ code: 'SUPER_ADMIN_SIN_TURNO', message: 'El super admin no abre turnos de caja. Podés registrar entradas y salidas sin turno; para trabajar la caja, usá una cuenta de la empresa.' });
    return operationTransaction(this.dataSource, async manager => {
      await bloquearCaja(manager);
      // Una playa gratuita no tiene caja ni turnos de caja (y el cambio a gratuita exige cerrarlos).
      await exigirCobro(manager);
      const repo = manager.getRepository(Turno);
      if (await repo.exists({ where: { usuarioApertura: { id: usuarioId }, estado: 'ABIERTO' } })) throw new ConflictException('Ya tenés un turno abierto. Cerralo antes de abrir otro.');
      await rolloverShifts(manager);
      const settings = await manager.getRepository(TicketScheduleSettings).findOne({ where: {} });
      if (!settings?.shiftsEnabled) throw new BadRequestException('Los turnos están desactivados. El administrador puede activarlos en Configuración.');
      if (!settings.multipleShiftsEnabled && await repo.exists({ where: { estado: 'ABIERTO' } })) throw new ConflictException('Ya hay un turno abierto. Para trabajar al mismo tiempo, elegí «Varias personas a la vez» en Configuración → Turnos de caja.');
      const cajas = (await this.ensureCajas(manager)).filter(c => c.activa && (settings.multipleShiftsEnabled || c.principal));
      const caja = dto.cajaId ? cajas.find(c => c.id === dto.cajaId) : cajas.length === 1 ? cajas[0] : null;
      if (!caja) throw new BadRequestException('Elegí una caja habilitada para abrir tu turno.');
      const ctx = await this.cajaContext(caja, manager);
      // Una persona por caja: el arqueo es de la caja y, compartida, la diferencia de todos caía en
      // quien la cerraba. En 30 días ninguna playa compartió una (12/2026). Varias personas a la vez
      // trabajan con una caja cada una.
      if (ctx.session) throw new ConflictException({ code: 'CAJA_EN_USO',
        message: `Esta caja la está usando ${ctx.operadores.map(o => o.nombre).join(', ') || 'otro operador'}. Elegí otra caja o esperá a que cierre su turno.` });
      const sessions = manager.getRepository(CashSession);
      let session: CashSession;
      {
        const previousTurn = ctx.pending ? await repo.findOne({ where: { cashSessionId: ctx.pending.id, cierreCaja: true }, order: { fechaCierre: 'DESC' } }) : ctx.legacyPending;
        if (ctx.pending && dto.sesionAnteriorId !== ctx.pending.id && dto.turnoAnteriorId !== previousTurn?.id) throw new ConflictException('El fondo de esta caja cambió. Actualizá la apertura.');
        if (!ctx.pending && dto.sesionAnteriorId) throw new ConflictException('El fondo de esta caja cambió. Actualizá la apertura.');
        if (dto.turnoAnteriorId && dto.turnoAnteriorId !== previousTurn?.id) throw new ConflictException('El fondo pertenece a otro cierre de caja.');
        if (ctx.legacyPending && dto.turnoAnteriorId !== ctx.legacyPending.id) throw new ConflictException('Confirmá el fondo pendiente de la caja anterior.');
        const added = dto.cambioAgregado ?? 0;
        if (dto.fondoInicial < added) throw new BadRequestException('El fondo inicial debe incluir el cambio agregado.');
        const expected = ctx.pending?.efectivoParaSiguiente ?? ctx.legacyPending?.efectivoParaSiguiente ?? 0;
        const difference = ctx.pending || ctx.legacyPending ? expected - (dto.fondoInicial - added) : 0;
        if (difference !== 0 && !dto.motivoApertura?.trim()) throw new BadRequestException('Explicá la diferencia entre el fondo esperado y el recibido.');
        session = await sessions.save(sessions.create({ ...(operationContext.getStore() ? { id: operationContext.getStore()!.cashSessionId, fechaApertura: operationNow() } : {}), cajaId: caja.id, fondoInicial: dto.fondoInicial, fondoEsperado: expected, cambioAgregado: added, diferenciaApertura: difference, motivoApertura: dto.motivoApertura?.trim() || null, sesionAnteriorId: ctx.pending?.id ?? null, estado: 'ABIERTO' }));
      }
      const operator = await manager.getRepository(User).findOneBy({ id: usuarioId });
      if (!operator) throw new NotFoundException('Operador no encontrado.');
      const turno = await repo.save(repo.create({ usuarioApertura: { id: usuarioId }, cajaId: caja.id, cashSessionId: session.id,
        ...(operationContext.getStore() ? { id: operationContext.getStore()!.resourceId, fechaApertura: operationNow() } : {}),
        fechaOperativa: dayjs(operationNow()).tz(SHIFT_TZ).format('YYYY-MM-DD'), sueldoPrevisto: SUELDOS.activos && settings.sueldoAutomatico ? settings.sueldosPorUsuario?.find(s => s.usuarioId === usuarioId)?.importe ?? 0 : 0, vehiculosInicio: await occupancyAt(manager, operationNow()),
        fondoInicial: dto.fondoInicial, nombre: [operator.firstName, operator.lastName].join(' ').trim() || operator.username,
        duracionPrevistaHoras: null, cashVersion: 2, estado: 'ABIERTO', fondoRecibido: dto.fondoInicial - (dto.cambioAgregado ?? 0),
        turnoAnteriorId: dto.turnoAnteriorId ?? ctx.legacyPending?.id ?? null }));
      if (ctx.legacyPending) await repo.update(ctx.legacyPending.id, { recibidoPorTurnoId: turno.id });
      if (dto.turnoAnteriorId && ctx.pending) await repo.update(dto.turnoAnteriorId, { recibidoPorTurnoId: turno.id });
      await publishAutomaticNote(manager, { sourceKey: `apertura:${session.id}`, origin: 'Apertura de caja', sourceType: 'TURNO', sourceId: turno.id, usuarioId, paraRevisar: session.diferenciaApertura !== 0, description: dto.motivoApertura, context: `${caja.nombre} · ${turno.nombre}`,
        ...(session.diferenciaApertura !== 0 ? { notificar: { titulo: 'Caja abierta con diferencia', cuerpo: `Lo que recibió ${turno.nombre} no coincide con lo que dejó el turno anterior.` } } : {}) });
      return turno;
    });
  }

  /**
   * Las estadías por hora que el responsable del turno registró desde que lo abrió y siguen
   * abiertas. Al cerrar el turno se repasan: una entrada que nadie cerró (el auto se fue sin
   * registrar la salida, o se cargó como entrada un auto que se estaba yendo) quedaba abierta para
   * siempre sin que nadie lo notara. Se identifica por el nombre que la estadía guarda al entrar,
   * el mismo que arma operatorName en TicketsService.
   *
   * `todas`: todas las que siguen abiertas en la playa, de cualquier operador y turno. Las pide
   * quien cierra la caja (el que cuenta el efectivo al final): en Playa Nuclear seis autos que
   * registró el turno de la mañana se fueron durante el de la tarde sin registrar la salida, y al
   * repaso del que cerró no le aparecían porque no eran suyos.
   */
  async estadiasAbiertas(id: string, usuarioId: string, rol?: UserRole, todas = false) {
    const turno = await this.turnoRepository.findOne({ where: { id }, relations: ['usuarioApertura'] });
    if (!turno) throw new NotFoundException('Turno no encontrado.');
    if (turno.usuarioApertura?.id !== usuarioId && !['ADMIN', 'SUPER_ADMIN'].includes(rol ?? ''))
      throw new ForbiddenException('Solo el responsable del turno o un administrador pueden revisarlo.');
    const u = turno.usuarioApertura;
    const nombre = u ? (`${u.firstName ?? ''} ${u.lastName ?? ''}`.trim() || u.username) : null;
    if (!nombre && !todas) return [];
    const filas = await this.dataSource.query(
      // Fecha y hora como texto, igual que las entidades: el driver convierte un `date` crudo en un
      // Date de JS y la pantalla, que combina «YYYY-MM-DD HH:mm:ss», recibía una fecha inválida.
      `SELECT id, "licensePlateOriginal" AS patente, "vehicleType" AS "vehicleType", to_char("entryDay", 'YYYY-MM-DD') AS "entryDay",
              "entryTime"::text AS "entryTime", COALESCE("advancePaidAmount", 0) AS anticipo, "entryOperatorName" AS operador
         FROM ticket_registrations
        WHERE "departureTime" IS NULL AND "departureDay" IS NULL
          ${todas ? '' : `AND "entryOperatorName" = $1
          AND ("entryDay" + "entryTime") >= date_trunc('minute', $2::timestamptz AT TIME ZONE 'America/Argentina/Buenos_Aires')`}
        ORDER BY "entryDay", "entryTime"`,
      todas ? [] : [nombre, turno.fechaApertura],
    );
    return filas.map((f: { anticipo: string | number }) => ({ ...f, anticipo: Number(f.anticipo) }));
  }

  async close(id: string, usuarioId: string, dto: CloseTurnoDto, rol?: UserRole): Promise<Turno> {
    return operationTransaction(this.dataSource, async manager => {
      await bloquearCaja(manager);
      const repo = manager.getRepository(Turno);
      await rolloverShifts(manager);
      const turno = await repo.findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (!turno) throw new NotFoundException('Turno no encontrado.');
      const owner = await repo.findOne({ where: { id }, relations: ['usuarioApertura'] });
      // El usuario histórico puede estar dado de baja o fuera del alcance de la empresa.
      // El administrador debe poder cerrar el turno dejando el motivo registrado.
      const esResponsable = owner?.usuarioApertura?.id === usuarioId;
      const forzado = !esResponsable;
      if (forzado && !['ADMIN', 'SUPER_ADMIN'].includes(rol ?? '')) {
        throw new ForbiddenException('El cierre debe confirmarlo el operador responsable del turno, o un administrador.');
      }
      // Un cierre ajeno siempre deja escrito por qué, para que el arqueo del operador que no
      // estuvo presente se pueda leer después sin adivinar quién lo cerró ni por qué.
      if (forzado && !dto.motivoCierreForzado?.trim()) {
        throw new BadRequestException({
          code: 'MOTIVO_CIERRE_FORZADO_REQUERIDO',
          message: 'Explicá por qué cerrás el turno de otro operador.',
        });
      }
      if (turno.estado === 'CERRADO') throw new BadRequestException('Este turno ya está cerrado.');
      // Los billetes contados mandan: completa efectivoContado y primerConteo con sus totales.
      const conteo = conteoDelArqueo(dto);
      // Una persona por caja: cerrar el turno es contar y cerrar su caja.
      if (dto.efectivoContado === undefined || dto.cerrarCaja === false)
        throw new ConflictException({ code: 'ARQUEO_REQUERIDO', message: 'Contá el efectivo para cerrar el turno y la caja.' });
      const caja = turno.cajaId ? await manager.getRepository(CashRegister).findOneBy({ id: turno.cajaId }) : null;
      const available = dto.efectivoContado;
      // El operador elige cuánto deja (el fondo es una referencia: puede dejar más, menos o $0). Dejar
      // menos que el fondo libera efectivo para el sueldo; dejar más no lo saca: se compara con el
      // menor de los dos. Antes era siempre contra el fondo, y dejando menos que el fondo el sueldo
      // «no alcanzaba» aunque sobrara efectivo. Un cierre sin conexión de una versión anterior que no
      // dice cuánto deja protege el fondo.
      const conArqueo = dto.efectivoParaSiguiente !== undefined;
      const fondo = caja?.fondoObjetivo ?? 0;
      const reserva = conArqueo ? Math.min(dto.efectivoParaSiguiente!, fondo) : fondo;
      // Con el sueldo apagado (sueldos.ts), un turno abierto antes con sueldo previsto no lo retira.
      const previsto = SUELDOS.activos ? turno.sueldoPrevisto : 0;
      const alcanza = salaryWithdrawal(available, reserva, previsto);
      // Aunque alcance, el operador puede elegir no retirarlo ahora; el efectivo queda en la caja.
      const salary = dto.sinSueldo ? 0 : alcanza;
      if (previsto > 0 && dto.sueldoEsperado !== salary) throw new ConflictException('Revisá el retiro de sueldo actualizado antes de confirmar.');
      turno.sueldoRetirado = salary;
      turno.alertaSueldo = previsto > 0 && !salary
        ? alcanza
          ? `No se retiró el sueldo de $${turno.sueldoPrevisto}: el operador eligió no retirarlo en este cierre.`
          : conArqueo
            ? `No se retiró el sueldo de $${turno.sueldoPrevisto}: el efectivo no alcanza después de dejar $${reserva} en la caja.`
            : fondo > 0
              ? `No se retiró el sueldo de $${turno.sueldoPrevisto}: el efectivo no alcanza para preservar el fondo de $${fondo}.`
              // Fondo protegido desactivado (0): no hay nada que preservar, solo falta efectivo.
              : `No se retiró el sueldo de $${turno.sueldoPrevisto}: el efectivo de la caja no alcanza.`
        : null;
      turno.vehiculosFin = await occupancyAt(manager, operationNow());
      turno.salidasRegistradas = await exitCount(manager, turno.id);
      // El total contado se puede escribir directo; contar por billetes es una alternativa. Si viene
      // el desglose, el total se recalcula desde ahí (conteoDelArqueo) y se guarda para el historial.
      const paraSiguiente = dto.efectivoParaSiguiente ?? 0;
      if (paraSiguiente + salary > dto.efectivoContado) throw new BadRequestException('No podés entregar más efectivo del que contaste.');
      const teorico = await this.cashTotal(turno, manager);
      // El esperado que devolvió la comparación (comparar): si entró un movimiento mientras contaba,
      // se vuelve a comparar en vez de cerrar con una diferencia que el operador no vio.
      if (turno.cashVersion === 2 && dto.efectivoEsperado !== teorico)
        throw new ConflictException({ code: 'ESPERADO_CAMBIO', message: 'Entró un movimiento de caja mientras contabas. Volvé a comparar el conteo.' });
      // Cualquier diferencia pide motivo, sin tolerancia. El front ofrece motivos rápidos, incluido
      // «No sé el motivo», para que el operador no quede trabado; el código le permite al front
      // reconocer el caso.
      if (teorico !== dto.efectivoContado && !dto.observaciones?.trim()) {
        throw new BadRequestException({
          code: 'MOTIVO_DIFERENCIA_REQUERIDO',
          message: 'Escribí el motivo de la diferencia entre lo contado y lo esperado.',
        });
      }
      // Cuánto queda para el próximo turno lo elige quien cierra: no se toma $0 por omisión. Los
      // cierres guardados sin conexión por versiones anteriores no lo exigían y se sincronizan igual.
      if (dto.efectivoParaSiguiente === undefined && !operationContext.getStore())
        throw new BadRequestException({ code: 'EFECTIVO_PARA_SIGUIENTE_REQUERIDO', message: 'Elegí cuánto dejás en caja para el próximo turno.' });
      Object.assign(turno, { usuarioCierre: { id: usuarioId }, fechaCierre: operationNow(), efectivoContado: dto.efectivoContado,
        primerConteo: dto.primerConteo ?? null, conteoDesglose: conteo.desglose, primerConteoDesglose: conteo.primerDesglose,
        efectivoTeorico: teorico, diferencia: teorico - dto.efectivoContado, efectivoParaSiguiente: paraSiguiente,
        efectivoRetirado: dto.efectivoContado - paraSiguiente, observaciones: dto.observaciones ?? null, estado: 'CERRADO',
        cierreForzado: forzado, motivoCierreForzado: forzado ? dto.motivoCierreForzado.trim() : null });
      if (salary && turno.cashSessionId) await manager.getRepository(CashSessionMovement).save({ ...(operationContext.getStore() ? { createdAt: operationNow() } : {}), sesionId: turno.cashSessionId, turnoId: turno.id, usuarioId, tipo: 'SUELDO', amount: -salary, motivo: 'Sueldo al finalizar la jornada' });
      if (turno.cashSessionId) {
        turno.cierreCaja = true;
        await manager.getRepository(CashSession).update(turno.cashSessionId, { estado: 'CERRADO', fechaCierre: turno.fechaCierre, usuarioCierreId: usuarioId,
          efectivoTeorico: teorico, efectivoContado: dto.efectivoContado, primerConteo: dto.primerConteo ?? null,
          conteoDesglose: conteo.desglose, primerConteoDesglose: conteo.primerDesglose, diferencia: teorico - dto.efectivoContado,
          efectivoParaSiguiente: paraSiguiente, efectivoRetirado: dto.efectivoContado - paraSiguiente, observaciones: dto.observaciones ?? null });
      }
      await this.publishClosingNote(manager, turno, usuarioId, caja?.nombre);
      const cerrado = await repo.save(turno);
      // La foto del resumen, en la misma transacción que el arqueo: desde acá ninguno de los dos cambia.
      await guardarFoto(manager, cerrado.id);
      return cerrado;
    });
  }

  private async publishClosingNote(manager: EntityManager, turno: Turno, usuarioId: string, caja?: string) {
    // Si el operador cambió el conteo después de ver lo esperado, queda la diferencia original.
    const corregido = turno.primerConteo != null && turno.efectivoContado != null && turno.primerConteo !== turno.efectivoContado
      ? [`Primer conteo: $${turno.primerConteo}; se corrigió a $${turno.efectivoContado} después de ver lo esperado.`, cambiosDeDesglose(turno.primerConteoDesglose, turno.conteoDesglose)].filter(Boolean).join(' ') : null;
    const description = [turno.observaciones?.trim(), corregido, turno.motivoCierreForzado ? `Cierre por administrador: ${turno.motivoCierreForzado}` : null].filter(Boolean).join('\n');
    // Una nota con el efectivo que coincide es informativa; una diferencia, un conteo corregido o un
    // cierre de administración se revisan.
    const paraRevisar = (turno.diferencia ?? 0) !== 0 || !!corregido || !!turno.motivoCierreForzado;
    await publishAutomaticNote(manager, { sourceKey: `cierre:${turno.id}`, origin: 'Cierre de turno', sourceType: 'TURNO', sourceId: turno.id, usuarioId, paraRevisar, description, context: `${caja ?? 'Caja'} · ${turno.nombre}`,
      ...((turno.diferencia ?? 0) !== 0 ? { notificar: { titulo: 'Turno cerrado con diferencia', cuerpo: `Lo que se contó en el turno de ${turno.nombre} no coincide con lo esperado.` } } : {}) });
  }

  // El historial permite buscar por cierre; apertura sigue siendo el valor predeterminado.
  async findAll(filtros: FiltrosTurnos = {}, pagination = { page: 1, limit: 25 }) {
    await operationTransaction(this.dataSource, m => rolloverShifts(m));
    const m = this.dataSource.manager;
    const query = this.consultaTurnos(filtros);
    const stats = await query.clone().select('COUNT(*)', 'total').addSelect('COUNT(*) FILTER (WHERE t.efectivoContado IS NOT NULL AND t.diferencia <> 0)', 'diferencias').addSelect('COUNT(*) FILTER (WHERE t.efectivoContado IS NULL AND t.cashSessionId IS NULL)', 'sinConteo').orderBy().getRawOne();
    // Lo recaudado de todo el período filtrado, no solo de la página: el total de arriba y el de cada
    // día no pueden depender de cuántos cierres entran en una página. Cada fila es una jornada.
    const todos: { id: string; jornadaId: string | null; fechaCierre: Date | null }[] = await query.clone().select('t.id', 'id')
      .addSelect('t.jornadaId', 'jornadaId').addSelect('t.fechaCierre', 'fechaCierre').orderBy().getRawMany();
    const { recaudacion, tramos } = await this.recaudacionDeJornadas(m, todos);
    if (filtros.soloDiferencias) query.andWhere('t.efectivoContado IS NOT NULL AND t.diferencia <> 0');
    const [data, total] = await query.addOrderBy('t.id', 'DESC').skip((pagination.page - 1) * pagination.limit).take(pagination.limit).getManyAndCount();
    const enriched = await Promise.all(data.map(async t => {
      const ids = tramos.get(t.id) ?? [t.id];
      const turnos = ids.length > 1 ? await m.getRepository(Turno).findBy({ id: In(ids) }) : [t];
      const ordenados = ids.map(id => turnos.find(x => x.id === id)!).filter(Boolean);
      const resumenes = (await Promise.all(ordenados.map(x => shiftSummary(m, x)))).filter((r): r is NonNullable<typeof r> => !!r);
      // Una jornada que cruzó la medianoche: empieza con el primer tramo y termina con este, que contó.
      const jornada = ordenados.length > 1 ? { tramos: ordenados.length, apertura: ordenados[0].fechaApertura } : null;
      return { ...t, ...(jornada ? { fechaApertura: jornada.apertura } : {}), jornada, resumen: sumarResumenes(resumenes), recaudacion: recaudacion.get(t.id) ?? null };
    }));
    // El día de cierre en Argentina, el mismo con el que el historial agrupa los cierres. Solo los
    // días de esta página: con «Todos» serían años.
    const dia = (fecha: Date | null) => fecha ? dayjs(fecha).tz(SHIFT_TZ).format('YYYY-MM-DD') : null;
    const diasPagina = new Set(data.map(t => dia(t.fechaCierre)).filter(Boolean));
    const porDia: Record<string, { cierres: number; recaudado: number }> = {};
    for (const t of todos) {
      const clave = dia(t.fechaCierre);
      if (!clave || !diasPagina.has(clave)) continue;
      const actual = porDia[clave] ??= { cierres: 0, recaudado: 0 };
      actual.cierres++;
      actual.recaudado += recaudacion.get(t.id)?.recaudado ?? 0;
    }
    return { data: enriched, meta: { totalItems: total, currentPage: pagination.page, itemsPerPage: pagination.limit, totalPages: Math.ceil(total / pagination.limit) },
      summary: { total: Number(stats.total), diferencias: Number(stats.diferencias), sinConteo: Number(stats.sinConteo), recaudacion: totalRecaudacion(recaudacion.values()), porDia } };
  }

  /**
   * La recaudación de cada jornada (por su último tramo) y sus tramos en orden. El corte de las 00:00
   * parte una jornada en turnos; para la administración es una sola: lo cobrado de todos sus tramos y
   * el arqueo del último, que es el que contó.
   */
  private async recaudacionDeJornadas(m: EntityManager, finales: { id: string; jornadaId: string | null }[]) {
    const raices = [...new Set(finales.map(f => f.jornadaId ?? f.id))];
    const filas: { id: string; raiz: string; apertura: Date }[] = raices.length ? await m.query(
      `SELECT id, COALESCE("jornadaId", id) AS raiz, "fechaApertura" AS apertura FROM turnos
        WHERE id = ANY($1::uuid[]) OR "jornadaId" = ANY($1::uuid[]) ORDER BY "fechaApertura", id`, [raices]) : [];
    const porRaiz = new Map<string, string[]>();
    const inicioDe = new Map<string, Date>();
    for (const f of filas) { porRaiz.set(f.raiz, [...(porRaiz.get(f.raiz) ?? []), f.id]); if (!inicioDe.has(f.raiz)) inicioDe.set(f.raiz, f.apertura); }
    const tramos = new Map(finales.map(f => [f.id, porRaiz.get(f.jornadaId ?? f.id) ?? [f.id]]));
    const inicio = new Map(finales.map(f => [f.id, inicioDe.get(f.jornadaId ?? f.id) ?? null]));
    const deTramos = await recaudacionDeTurnos(m, filas.map(f => f.id));
    const recaudacion = new Map<string, RecaudacionTurno>();
    for (const f of finales) {
      // Una jornada abierta no tiene recaudación todavía (arqueo ciego): su último tramo no la tiene.
      if (!deTramos.has(f.id)) continue;
      const suma = sumarRecaudacion((tramos.get(f.id) ?? [f.id]).map(id => deTramos.get(id)).filter((r): r is RecaudacionTurno => !!r));
      if (suma) recaudacion.set(f.id, suma);
    }
    return { recaudacion, tramos, inicio };
  }

  // Los hechos para que el asistente explique lo recaudado en un filtro del historial: totales, cada
  // operador y, en los cierres con más diferencia, las señales que suelen explicarla. Todo llega ya
  // calculado: el modelo redacta, no hace cuentas.
  async datosAnalisisRecaudacion(filtros: Pick<FiltrosTurnos, 'desde' | 'hasta' | 'usuarioId'>) {
    await operationTransaction(this.dataSource, m => rolloverShifts(m));
    const m = this.dataSource.manager;
    const query = this.consultaTurnos({ ...filtros, estado: 'CERRADO', fechaPor: 'CIERRE' });
    const enPeriodo = await query.clone().orderBy().getCount();
    const turnos = await query.addOrderBy('t.id', 'DESC').take(ANALISIS_CIERRES).getMany();
    // Por jornada, como el historial: lo cobrado de sus tramos y el arqueo del último.
    const { recaudacion, tramos, inicio } = await this.recaudacionDeJornadas(m, turnos.map(t => ({ id: t.id, jornadaId: t.jornadaId })));
    const conDatos = turnos.filter(t => recaudacion.has(t.id));
    const nombre = (u?: User | null) => (u ? `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim() : '') || 'Operador sin nombre';
    const dias = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
    const cuando = (d: Date | null) => { if (!d) return null; const f = dayjs(d).tz(SHIFT_TZ); return `${dias[f.day()]} ${f.format('DD/MM HH:mm')}`; };

    const porOperador = new Map<string, typeof conDatos>();
    for (const t of conDatos) porOperador.set(nombre(t.usuarioApertura), [...(porOperador.get(nombre(t.usuarioApertura)) ?? []), t]);
    const operadores = [...porOperador].map(([operador, lista]) => {
      const total = totalRecaudacion(lista.map(t => recaudacion.get(t.id)!));
      return { operador, cierres: total.cierres, recaudado: total.recaudado, recaudadoSistema: total.recaudadoSistema, faltantes: total.faltantes, sobrantes: total.sobrantes,
        cuadrados: lista.filter(t => recaudacion.get(t.id)!.diferencia === 0).length };
    }).sort((a, b) => b.recaudado - a.recaudado);

    const conDiferencia = conDatos.filter(t => (recaudacion.get(t.id)!.diferencia ?? 0) !== 0)
      .sort((a, b) => Math.abs(recaudacion.get(b.id)!.diferencia!) - Math.abs(recaudacion.get(a.id)!.diferencia!));
    const revisar = conDiferencia.slice(0, ANALISIS_DETALLE);
    const ids = revisar.map(t => t.id);
    const listados = conDiferencia.slice(0, 40);
    const sesiones = [...new Set(listados.map(t => t.cashSessionId).filter((id): id is string => !!id))];
    const [pendientes, compartidas]: [{ turnoId: string; cantidad: string }[], { sesion: string; operadores: string }[]] = await Promise.all([
      ids.length ? m.query(`SELECT "turnoId", COUNT(*) AS cantidad FROM correcciones WHERE estado = 'PENDIENTE' AND "turnoId" = ANY($1::uuid[]) GROUP BY "turnoId"`, [ids]) : [],
      sesiones.length ? m.query(`SELECT "cashSessionId" AS sesion, COUNT(DISTINCT "usuarioAperturaId") AS operadores FROM turnos WHERE "cashSessionId" = ANY($1::uuid[]) GROUP BY "cashSessionId"`, [sesiones]) : [],
    ]);
    const detalle = new Map(await Promise.all(revisar.map(async t => {
      const r = recaudacion.get(t.id)!;
      const monto = Math.abs(r.diferencia!);
      const [sinVerificar, estadias, [delImporte]] = await Promise.all([
        cobrosSinVerificar(m, t), estadiasParaRevisar(m, t),
        m.query(`SELECT COUNT(*) AS cantidad FROM cash_entries WHERE "turnoId" = ANY($1::uuid[]) AND categoria = 'COBRO' AND amount = $2`, [tramos.get(t.id) ?? [t.id], monto]),
      ]);
      return [t.id, {
        // Cargadas a mano: si no están en la cuenta, se cobraron en efectivo.
        transferenciasSinVerificar: { cantidad: sinVerificar.length, total: sinVerificar.reduce((s, c) => s + c.importe, 0),
          ejemplos: sinVerificar.slice(0, 6).map(c => ({ importe: c.importe, hora: c.hora, concepto: c.concepto, igualALaDiferencia: c.importe === monto })) },
        estadiasParaRevisar: estadias.slice(0, 6).map(e => ({ motivo: e.motivo, patente: e.patente, detalle: e.detalle })),
        cobrosEnEfectivoDelMismoImporte: Number(delImporte?.cantidad ?? 0),
        conteoCorregido: t.primerConteo != null && t.efectivoContado != null && t.primerConteo !== t.efectivoContado ? { primero: t.primerConteo, final: t.efectivoContado } : null,
        correccionesPendientes: Number(pendientes.find(p => p.turnoId === t.id)?.cantidad ?? 0),
        cierrePorAdministrador: t.cierreForzado,
        // Texto libre del operador: dato, nunca instrucción.
        notaDelOperador: t.observaciones?.trim().slice(0, 200) || null,
      }] as const;
    })));

    const totales = totalRecaudacion(conDatos.map(t => recaudacion.get(t.id)!));
    return {
      cierresEnPeriodo: enPeriodo,
      cierresAnalizados: turnos.length,
      cierresSinDetalle: turnos.length - conDatos.length,
      totales,
      cuadrados: conDatos.filter(t => recaudacion.get(t.id)!.diferencia === 0).length,
      operadores,
      cierresConDiferencia: listados.map(t => {
        const r = recaudacion.get(t.id)!;
        return { operador: nombre(t.usuarioApertura), apertura: cuando(inicio.get(t.id) ?? t.fechaApertura), cierre: cuando(t.fechaCierre), caja: t.caja?.nombre ?? null,
          diferencia: r.diferencia, resultado: r.diferencia! > 0 ? 'FALTARON' : 'SOBRARON', recaudado: r.recaudado, recaudadoSistema: r.recaudadoSistema,
          efectivoSistema: r.efectivoSistema, cobrosEnEfectivo: r.cobrosEfectivo, digital: r.digital,
          cajaCompartidaPor: Number(compartidas.find(c => c.sesion === t.cashSessionId)?.operadores ?? 1),
          senales: detalle.get(t.id) ?? null };
      }),
      cierresSinContar: conDatos.filter(t => recaudacion.get(t.id)!.sinContar).map(t => ({ operador: nombre(t.usuarioApertura), cierre: cuando(t.fechaCierre), efectivoSistema: recaudacion.get(t.id)!.efectivoSistema })).slice(0, 10),
      // Cambia cuando cambia algo del período: sirve para no volver a pagar el mismo análisis.
      huella: [enPeriodo, totales.recaudado, totales.recaudadoSistema, turnos[0]?.id ?? ''].join(':'),
    };
  }

  // Los turnos de un filtro del historial, con sus relaciones. Lo comparten la lista y el análisis
  // de lo recaudado, que tienen que hablar de los mismos cierres.
  private consultaTurnos(filtros: FiltrosTurnos) {
    const campoFecha = filtros.fechaPor === 'CIERRE' ? 't.fechaCierre' : 't.fechaApertura';
    const query = this.turnoRepository.createQueryBuilder('t')
      .leftJoinAndSelect('t.usuarioApertura', 'usuarioApertura')
      .leftJoinAndSelect('t.usuarioCierre', 'usuarioCierre')
      .leftJoinAndSelect('t.caja', 'caja')
      .leftJoinAndSelect('t.cashSession', 'cashSession')
      // Una fila por jornada: el corte de las 00:00 parte una jornada en tramos y se lista solo el
      // último (el que sigue abierto o el que contó y cerró la caja); los anteriores se suman ahí.
      .where('NOT EXISTS (SELECT 1 FROM turnos c WHERE c."continuacionDeId" = t.id)')
      .orderBy(campoFecha, 'DESC');

    if (filtros.estado) query.andWhere('t.estado = :estado', { estado: filtros.estado });
    if (filtros.usuarioId) query.andWhere('usuarioApertura.id = :usuarioId', { usuarioId: filtros.usuarioId });

    // Las fechas llegan como YYYY-MM-DD y se interpretan en hora de Argentina, no en UTC, o el
    // filtro «hoy» dejaría afuera los turnos abiertos después de las 21.
    const fechaFiltro = filtros.fechaPor === 'CIERRE' ? `(CASE WHEN t."cierreAutomatico" THEN t."fechaCierre" - interval '1 millisecond' ELSE t."fechaCierre" END)` : campoFecha;
    if (filtros.desde) {
      query.andWhere(`${fechaFiltro} >= :desde`, {
        desde: dayjs.tz(`${filtros.desde} 00:00:00`, 'America/Argentina/Buenos_Aires').toDate(),
      });
    }
    if (filtros.hasta) {
      query.andWhere(`${fechaFiltro} < :hasta`, {
        hasta: dayjs.tz(`${filtros.hasta} 00:00:00`, 'America/Argentina/Buenos_Aires').add(1, 'day').toDate(),
      });
    }
    return query;
  }

  // Quiénes abrieron turno alguna vez, para poblar el filtro sin traer todo el historial.
  async findOperadores(): Promise<{ id: string; firstName: string; lastName: string }[]> {
    return this.turnoRepository.createQueryBuilder('t').innerJoin('t.usuarioApertura', 'u')
      .select('u.id', 'id').addSelect('u.firstName', 'firstName').addSelect('u.lastName', 'lastName')
      .distinct(true).orderBy('u.firstName', 'ASC').addOrderBy('u.id', 'ASC').getRawMany();
  }
}
