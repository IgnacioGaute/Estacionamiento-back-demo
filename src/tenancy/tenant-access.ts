import { Body, Param, Patch } from '@nestjs/common';
import { IsUUID } from 'class-validator';
import {
  CallHandler,
  CanActivate,
  Controller,
  ExecutionContext,
  ForbiddenException,
  Get,
  Injectable,
  NestInterceptor,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { Observable } from 'rxjs';
import { JwtAuthGuard } from '../utils/guards/auth.guard';
import { tenantContext, TenantScope } from './tenant-context';
import { FREE_MODE_BLOCKED, OPERATOR_ENDPOINTS, SIN_TICKETS_BLOCKED, SUSPENDED_ENDPOINTS } from './endpoint-policy';
import { modalidadGratuita, modalidadSoloInquilinos, normalizarModalidad } from './modalidad';
import { SuscripcionesService } from '../saas/suscripciones.service';
import { limitLogin } from '../auth/login-limiter';
import { alprConfigurado } from '../plate-recognition/alpr';

class AssignOperatorPlayaDto {
  @IsUUID('4') playaId: string;
}

// Si la playa puede escanear patentes: con su cuenta de Plate Recognizer o, cuando la plataforma
// tiene levantado el reconocimiento gratuito (fast-alpr), cualquier playa. El front muestra la
// cámara solo en ese caso. Del token no sale nada. El contexto no pasa por el TenantInterceptor,
// así que lee con el rol dueño.
const reconocimientoPatentes = () =>
  alprConfigurado()
    ? 'true AS "reconocimientoPatentes"'
    : 'EXISTS(SELECT 1 FROM plate_recognizer_cuentas c WHERE c."playaId" = p.id) AS "reconocimientoPatentes"';
// Si la playa todavía no terminó su configuración inicial: el panel lleva a su administrador a los
// pasos antes de entrar (ver configuracion-inicial.ts). Solo el dato, no el avance.
const configuracionPendiente = `NOT (p."configuracionInicial" ? 'terminadaEn') AS "configuracionPendiente"`;

@Injectable()
export class TenantAccessService {
  constructor(private readonly ds: DataSource) {}
  async context(userId: string) {
    const [user] = await this.ds.query(
      'SELECT id, role, "empresaId", "authVersion" FROM users WHERE id=$1 AND "deletedAt" IS NULL',
      [userId],
    );
    if (!user) throw new UnauthorizedException();
    if (user.role === 'SUPER_ADMIN')
      return {
        user,
        empresa: null,
        playas: await this.ds.query(
          `SELECT id, nombre, "empresaId", modulos, modalidad, ${reconocimientoPatentes()}, ${configuracionPendiente} FROM playas p ORDER BY nombre`,
        ),
      };
    // Suspendida sigue resolviendo su playa: TenantGuard ya acotó qué puede hacer.
    const [empresa] = await this.ds.query(
      "SELECT id,nombre,estado FROM empresas WHERE id=$1 AND estado IN ('ACTIVA','SUSPENDIDA')",
      [user.empresaId],
    );
    if (!empresa)
      throw new ForbiddenException('Tu cuenta no tiene una empresa activa.');
    const playas = await this.ds.query(
      `SELECT p.id,p.nombre,p."empresaId",p.modulos,p.modalidad,${reconocimientoPatentes()},${configuracionPendiente} FROM playas p WHERE p."empresaId"=$1 AND ($2='ADMIN' OR EXISTS(SELECT 1 FROM usuario_playas up WHERE up."playaId"=p.id AND up."usuarioId"=$3)) ORDER BY p.nombre,p.id`,
      [empresa.id, user.role, user.id],
    );
    return { user, empresa, playas };
  }
  async operatorAssignment(
    actorId: string,
    operatorId: string,
    playaId?: string,
  ) {
    // This administration endpoint has no operational scope. Always validate both accounts
    // and company ownership before reading or changing assignments.
    return this.ds.transaction(async (manager) => {
      const [actor] = await manager.query(
        'SELECT role,"empresaId" FROM users WHERE id=$1 AND "deletedAt" IS NULL',
        [actorId],
      );
      if (!actor || !['ADMIN', 'SUPER_ADMIN'].includes(actor.role))
        throw new ForbiddenException(
          'Solo un administrador puede asignar playas.',
        );
      const [operator] = await manager.query(
        'SELECT id,role,"empresaId" FROM users WHERE id=$1 AND "deletedAt" IS NULL FOR UPDATE',
        [operatorId],
      );
      if (
        !operator ||
        operator.role !== 'USER' ||
        !operator.empresaId ||
        (actor.role !== 'SUPER_ADMIN' && actor.empresaId !== operator.empresaId)
      )
        throw new ForbiddenException('No podés administrar este operador.');
      const playas = await manager.query(
        'SELECT id,nombre FROM playas WHERE "empresaId"=$1 ORDER BY nombre,id',
        [operator.empresaId],
      );
      if (playaId !== undefined) {
        if (!playas.some((p) => p.id === playaId))
          throw new ForbiddenException(
            'La playa no pertenece a la empresa del operador.',
          );
        await manager.query('DELETE FROM usuario_playas WHERE "usuarioId"=$1', [
          operatorId,
        ]);
        await manager.query(
          `INSERT INTO usuario_playas ("usuarioId","playaId","rolPlaya") VALUES ($1,$2,'OPERADOR')`,
          [operatorId, playaId],
        );
      }
      const assignments = await manager.query(
        'SELECT "playaId" FROM usuario_playas WHERE "usuarioId"=$1',
        [operatorId],
      );
      return {
        playas,
        playaId: assignments.length === 1 ? assignments[0].playaId : null,
      };
    });
  }
  async operatorAssignments(actorId: string) {
    const [actor] = await this.ds.query(
      'SELECT role,"empresaId" FROM users WHERE id=$1 AND "deletedAt" IS NULL',
      [actorId],
    );
    if (!actor || !['ADMIN', 'SUPER_ADMIN'].includes(actor.role))
      throw new ForbiddenException(
        'Solo un administrador puede consultar asignaciones.',
      );
    const rows = await this.ds.query(
      `SELECT u.id AS "usuarioId", p.id AS "playaId", p.nombre AS "playaNombre"
       FROM users u
       LEFT JOIN usuario_playas up ON up."usuarioId"=u.id
       LEFT JOIN playas p ON p.id=up."playaId" AND p."empresaId"=u."empresaId"
       WHERE u.role='USER' AND u."deletedAt" IS NULL
         AND ($1::uuid IS NULL OR u."empresaId"=$1)
       ORDER BY u.id, p.nombre`,
      [actor.role === 'SUPER_ADMIN' ? null : actor.empresaId],
    );
    const assignments: Record<string, { id: string; nombre: string } | null> =
      {};
    for (const row of rows) {
      if (!(row.usuarioId in assignments)) assignments[row.usuarioId] = null;
      if (row.playaId)
        assignments[row.usuarioId] = {
          id: row.playaId,
          nombre: row.playaNombre,
        };
    }
    return assignments;
  }
  async resolve(userId: string, requested?: string): Promise<TenantScope> {
    const context = await this.context(userId);
    if (context.user.role === 'USER' && context.playas.length !== 1)
      throw new ForbiddenException(
        'El administrador debe asignarte una playa.',
      );
    const playa = requested
      ? context.playas.find((p) => p.id === requested)
      : context.playas.length === 1
        ? context.playas[0]
        : undefined;
    if (!playa)
      throw new ForbiddenException(
        requested
          ? 'No tenés acceso a esa playa.'
          : 'Elegí una playa para continuar.',
      );
    return {
      userId,
      role: context.user.role,
      empresaId: playa.empresaId,
      playaId: playa.id,
      // Elegir una playa no habilita el bypass global de RLS de la consola de plataforma.
      platform: false,
      suspendida: context.empresa?.estado === 'SUSPENDIDA',
      modalidad: normalizarModalidad(playa.modalidad),
    };
  }
}

@Injectable()
export class TenantGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}
  async canActivate(context: ExecutionContext) {
    if (context.getType() !== 'http') return true;
    const req = context.switchToHttp().getRequest();
    const controller = context.getClass().name;
    const handler = context.getHandler().name;
    if (controller === 'PublicParkingReceiptsController' && handler === 'read')
      return true;
    // Los avisos de MercadoPago de la plataforma: no hay sesión. El controlador valida la firma y
    // no le cree nada al aviso (solo usa el id para consultar a MercadoPago con el token propio).
    if (controller === 'AvisoMercadoPagoController' && handler === 'aviso')
      return true;
    // La lista de precios que muestra la landing: solo lectura, sin datos de nadie.
    if (controller === 'PlanesPublicosController' && handler === 'catalogo')
      return true;
    // Disponibilidad para el healthcheck y las pruebas de humo: sin datos de nadie.
    if (controller === 'SaludController' && handler === 'estado') return true;
    const serviceSecret = this.config.getOrThrow<string>('API_SECRET_TOKEN');
    if (controller === 'AuthController' && handler === 'login') {
      limitLogin(
        req.ip ?? req.socket?.remoteAddress ?? 'unknown',
        req.body?.identifier,
      );
      return true;
    }
    if (controller === 'AuthController') {
      if (req.headers.authorization !== `Bearer ${serviceSecret}`)
        throw new UnauthorizedException();
      return true;
    }
    // Trusted server-side account lookup used by NextAuth, never by operational APIs.
    const staticToken = req.headers.authorization === `Bearer ${serviceSecret}`;
    if (
      controller === 'UsersController' &&
      staticToken &&
      ['findAll', 'findOne'].includes(handler)
    ) {
      req.platformAccountService = true;
      return true;
    }
    if (!(await new JwtAuthGuard().canActivate(context)))
      throw new UnauthorizedException();
    if (
      req.user.empresaEstado === 'SUSPENDIDA' &&
      !SUSPENDED_ENDPOINTS[controller]?.includes(handler)
    )
      throw new ForbiddenException({
        code: 'EMPRESA_SUSPENDIDA',
        message:
          'La cuenta está suspendida: solo se pueden registrar salidas y cerrar el turno. El administrador puede ver cómo regularizarla en Mi plan.',
      });
    if (controller === 'UsersController') {
      const self =
        req.params.id === req.user.userId &&
        ['findOne', 'updatePassword'].includes(handler);
      if (!self && !['ADMIN', 'SUPER_ADMIN'].includes(req.user.role))
        throw new ForbiddenException(
          'Solo el administrador gestiona usuarios.',
        );
    } else if (
      req.user.role === 'USER' &&
      !OPERATOR_ENDPOINTS[controller]?.includes(handler)
    ) {
      throw new ForbiddenException('Esta acción requiere un administrador.');
    }
    return true;
  }
}

@Injectable()
export class TenantInterceptor implements NestInterceptor {
  constructor(private readonly access: TenantAccessService) {}
  async intercept(context: ExecutionContext, next: CallHandler) {
    if (context.getType() !== 'http') return next.handle();
    const req = context.switchToHttp().getRequest();
    const controller = context.getClass().name;
    if (
      [
        'AuthController',
        'TenancyController',
        'SuscripcionesController',
        'TenantContextController',
        'PublicParkingReceiptsController',
        'AvisoMercadoPagoController',
        'PlanesPublicosController',
        'SaludController',
        'NotificacionesController',
        'AvisosPlataformaController',
      ].includes(controller) ||
      req.platformAccountService
    )
      return next.handle();
    if (!req.user?.userId) throw new UnauthorizedException();
    const raw = req.headers['x-playa-id'];
    if (
      raw !== undefined &&
      (typeof raw !== 'string' || !/^[0-9a-f-]{36}$/i.test(raw))
    )
      throw new ForbiddenException('Playa inválida.');
    const scope = await this.access.resolve(req.user.userId, raw);
    // En una playa gratuita no hay tarifas, cobros ni caja: se corta acá, para todos los roles, con
    // la misma lista por clase y handler. Las lecturas del historial financiero siguen abiertas.
    if (
      scope.modalidad === 'GRATUITO' &&
      FREE_MODE_BLOCKED[controller]?.includes(context.getHandler().name)
    )
      throw modalidadGratuita();
    // Solo cocheras mensuales: sin entradas, salidas ni tarifas por hora.
    if (
      scope.modalidad === 'SOLO_INQUILINOS' &&
      SIN_TICKETS_BLOCKED[controller]?.includes(context.getHandler().name)
    )
      throw modalidadSoloInquilinos();
    return new Observable((subscriber) =>
      tenantContext.run(scope, () => {
        const subscription = next.handle().subscribe(subscriber);
        return () => subscription.unsubscribe();
      }),
    );
  }
}

@Controller('tenant')
export class TenantContextController {
  constructor(
    private readonly access: TenantAccessService,
    private readonly suscripciones: SuscripcionesService,
  ) {}
  @Get('operators/assignments')
  assignments(@Req() req: any) {
    return this.access.operatorAssignments(req.user.userId);
  }
  @Get('operators/:id/playa')
  assignment(@Req() req: any, @Param('id') id: string) {
    return this.access.operatorAssignment(req.user.userId, id);
  }
  @Patch('operators/:id/playa')
  assign(
    @Req() req: any,
    @Param('id') id: string,
    @Body() dto: AssignOperatorPlayaDto,
  ) {
    return this.access.operatorAssignment(req.user.userId, id, dto.playaId);
  }
  @Get('context')
  async context(@Req() req: any) {
    const { user, empresa, playas } = await this.access.context(
      req.user.userId,
    );
    // El estado de la cuenta con la plataforma, para los avisos del menú (prueba por vencer,
    // vencida, suspendida). Lo ven todos los roles; el detalle y los pagos quedan en Mi plan.
    const cuenta = empresa
      ? await this.suscripciones.situacion(empresa.id)
      : null;
    return { role: user.role, empresa, playas, cuenta };
  }
}
