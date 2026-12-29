import { Body, Controller, Get, Post, Query, Req, UseGuards } from '@nestjs/common';
import { AuthenticatedRequest } from 'src/types/request';
import { SuperAdminGuard } from 'src/utils/guards/super-admin.guard';
import { AvisosPlataformaService } from './avisos-plataforma.service';
import { AvisoPlataformaDto } from './dto/notificaciones.dto';

// Los mensajes del super admin a las empresas (Plataforma → Avisos).
@Controller('tenancy/avisos')
@UseGuards(SuperAdminGuard)
export class AvisosPlataformaController {
  constructor(private readonly avisos: AvisosPlataformaService) {}

  @Get()
  listar(@Query('page') page?: string) {
    return this.avisos.listar(Number(page ?? 1));
  }

  @Post()
  enviar(@Req() req: AuthenticatedRequest, @Body() dto: AvisoPlataformaDto) {
    return this.avisos.enviar(dto, req.user.userId!);
  }
}
