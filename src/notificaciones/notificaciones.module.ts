import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CuentasModule } from 'src/cuentas/cuentas.module';
import { SaasModule } from 'src/saas/saas.module';
import { User } from 'src/users/entities/user.entity';
import { AperturaApp } from './entities/apertura-app.entity';
import { AvisoPlataforma } from './entities/aviso-plataforma.entity';
import { DispositivoPush } from './entities/dispositivo-push.entity';
import { AvisosInquilinosService } from './avisos-inquilinos.service';
import { CajasSinCerrarService } from './cajas-sin-cerrar.service';
import { AvisosPlanService } from './avisos-plan.service';
import { AvisosPlataformaController } from './avisos-plataforma.controller';
import { AvisosPlataformaService } from './avisos-plataforma.service';
import { NotificacionesController } from './notificaciones.controller';
import { NotificacionesService } from './notificaciones.service';

// User está para el SuperAdminGuard. Lo que se notifica se publica siempre en Avisos (src/notes).
@Module({
  imports: [TypeOrmModule.forFeature([DispositivoPush, AperturaApp, AvisoPlataforma, User]), CuentasModule, SaasModule],
  controllers: [NotificacionesController, AvisosPlataformaController],
  providers: [NotificacionesService, AvisosInquilinosService, CajasSinCerrarService, AvisosPlanService, AvisosPlataformaService],
  exports: [NotificacionesService],
})
export class NotificacionesModule {}
