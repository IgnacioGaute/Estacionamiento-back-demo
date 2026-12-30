import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { AuthenticatedRequest } from 'src/types/request';
import { SuperAdminGuard } from 'src/utils/guards/super-admin.guard';
import { AvisosPlataformaService } from './avisos-plataforma.service';
import { AvisoPlataformaDto } from './dto/notificaciones.dto';
import { NotificacionesService } from './notificaciones.service';

// Los mensajes del super admin a las empresas (Plataforma → Avisos).
@Controller('tenancy/avisos')
@UseGuards(SuperAdminGuard)
export class AvisosPlataformaController {
  constructor(
    private readonly avisos: AvisosPlataformaService,
    private readonly notificaciones: NotificacionesService,
  ) {}

  @Get()
  listar(@Query('page') page?: string) {
    return this.avisos.listar(Number(page ?? 1));
  }

  /** A quién le llegan y quién usa la app instalada: la solapa Usuarios de la ficha de la empresa. */
  @Get('dispositivos/:empresaId')
  dispositivos(@Param('empresaId', ParseUUIDPipe) empresaId: string) {
    return this.notificaciones.dispositivosDeEmpresa(empresaId);
  }

  @Post()
  enviar(@Req() req: AuthenticatedRequest, @Body() dto: AvisoPlataformaDto) {
    return this.avisos.enviar(dto, req.user.userId!);
  }
}
