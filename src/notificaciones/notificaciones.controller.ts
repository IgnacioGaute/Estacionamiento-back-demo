import { Body, Controller, Get, Post, Req, UnauthorizedException } from '@nestjs/common';
import { AuthenticatedRequest } from 'src/types/request';
import { AperturaDto, DispositivoPushDto, QuitarDispositivoDto } from './dto/notificaciones.dto';
import { NotificacionesService } from './notificaciones.service';

// Activar las notificaciones en este celular o computadora. Administradores y super admins: en
// OPERATOR_ENDPOINTS está solo `apertura`. No depende de una playa (el super admin entra desde la plataforma), así que
// tampoco pasa por TenantInterceptor; todo se resuelve con el usuario de la sesión.
@Controller('notificaciones')
export class NotificacionesController {
  constructor(private readonly notificaciones: NotificacionesService) {}

  private usuario(req: AuthenticatedRequest) {
    if (!req.user?.userId) throw new UnauthorizedException('Necesitás iniciar sesión.');
    return req.user.userId;
  }

  @Get('estado')
  estado() {
    return { clavePublica: this.notificaciones.clavePublica() };
  }

  @Post('dispositivos')
  registrar(@Req() req: AuthenticatedRequest, @Body() dto: DispositivoPushDto) {
    return this.notificaciones.registrar(this.usuario(req), dto);
  }

  // POST y no DELETE: la dirección del dispositivo es larga y va en el cuerpo, no en la URL.
  @Post('dispositivos/quitar')
  quitar(@Req() req: AuthenticatedRequest, @Body() dto: QuitarDispositivoDto) {
    return this.notificaciones.quitar(this.usuario(req), dto.endpoint);
  }

  /** Desde dónde abrió el sistema quien está en la sesión (cualquier rol). */
  @Post('apertura')
  apertura(@Req() req: AuthenticatedRequest, @Body() dto: AperturaDto) {
    return this.notificaciones.anotarApertura(this.usuario(req), dto);
  }

  @Post('prueba')
  probar(@Req() req: AuthenticatedRequest) {
    return this.notificaciones.probar(this.usuario(req));
  }
}
