import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { CajaDto, CashSessionMovementDto } from './dto/caja.dto';
import { TurnosService } from './turnos.service';
import { OpenTurnoDto } from './dto/open-turno.dto';
import { CloseTurnoDto, CompararConteoDto } from './dto/close-turno.dto';
import { AuthOrTokenAuthGuard } from 'src/utils/guards/auth-or-token.guard';
import { AuthenticatedRequest } from 'src/types/request';
import { UnauthorizedException } from '@nestjs/common';
import { listPagination } from 'src/utils/list-pagination';

function requireUserId(req: AuthenticatedRequest): string {
  if (!req.user?.userId) {
    throw new UnauthorizedException('Esta acción requiere un usuario autenticado.');
  }
  return req.user.userId;
}

@Controller('turnos')
@UseGuards(AuthOrTokenAuthGuard)
export class TurnosController {
  constructor(private readonly turnosService: TurnosService) {}

  @Post('open')
  open(@Req() req: AuthenticatedRequest, @Body() dto: OpenTurnoDto) {
    return this.turnosService.open(requireUserId(req), dto, req.user?.role);
  }

  // Cómo se llega al efectivo esperado, con conteos de relevo y estadías para revisar. La pide el
  // cierre después de que el operador carga el conteo.
  @Get(':id/conciliacion')
  conciliacion(@Req() req: AuthenticatedRequest, @Param('id') id: string) {
    return this.turnosService.conciliacion(id, requireUserId(req), req.user?.role);
  }

  // El detalle de los cobros en efectivo de un turno, para el historial. Solo administración (no
  // está en OPERATOR_ENDPOINTS): muestra lo que el operador cuenta a ciegas.
  @Get(':id/cobros-efectivo')
  cobrosEfectivo(@Param('id', ParseUUIDPipe) id: string) {
    return this.turnosService.cobrosEfectivo(id);
  }

  // «Comparar con lo esperado» del arqueo: la diferencia la calcula el servidor con el saldo actual.
  @Post(':id/comparar')
  @HttpCode(200)
  comparar(@Req() req: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CompararConteoDto) {
    return this.turnosService.comparar(id, requireUserId(req), dto, req.user?.role);
  }

  @Patch(':id/close')
  close(@Req() req: AuthenticatedRequest, @Param('id') id: string, @Body() dto: CloseTurnoDto) {
    return this.turnosService.close(id, requireUserId(req), dto, req.user?.role);
  }

  // Las estadías que el operador registró en este turno y siguen abiertas: se repasan al cerrarlo.
  @Get(':id/estadias-abiertas')
  estadiasAbiertas(@Req() req: AuthenticatedRequest, @Param('id') id: string, @Query('todas') todas?: string) {
    // ?todas=true: las de toda la playa, para quien cierra la caja.
    return this.turnosService.estadiasAbiertas(id, requireUserId(req), req.user?.role, todas === 'true');
  }

  @Get('configuracion')
  getConfiguration() { return this.turnosService.getConfiguration(); }

  @Post('cajas')
  createCaja(@Body() dto: CajaDto) { return this.turnosService.saveCaja(dto); }

  @Patch('cajas/:id')
  updateCaja(@Param('id') id: string, @Body() dto: CajaDto) { return this.turnosService.saveCaja(dto, id); }

  @Post('sesiones/:id/movimientos')
  addCashMovement(@Req() req: AuthenticatedRequest, @Param('id') id: string, @Body() dto: CashSessionMovementDto) {
    return this.turnosService.addCashMovement(id, requireUserId(req), dto, req.user?.role);
  }

  @Get('caja')
  getCashContext(@Req() req: AuthenticatedRequest) { return this.turnosService.getCashContext(requireUserId(req)); }

  @Get()
  findAll(
    @Query('estado') estado?: 'ABIERTO' | 'CERRADO',
    @Query('desde') desde?: string,
    @Query('hasta') hasta?: string,
    @Query('usuarioId') usuarioId?: string,
    @Query('fechaPor') fechaPor?: 'APERTURA' | 'CIERRE',
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('soloDiferencias') soloDiferencias?: string,
  ) {
    return this.turnosService.findAll({ estado, desde, hasta, usuarioId, fechaPor, soloDiferencias: soloDiferencias === 'true' }, listPagination(page, limit));
  }

  @Get('operadores')
  findOperadores() {
    return this.turnosService.findOperadores();
  }

  @Get('mine/open')
  getMyOpenTurno(@Req() req: AuthenticatedRequest) {
    return this.turnosService.findOpenTurnoOrNull(requireUserId(req));
  }
}
