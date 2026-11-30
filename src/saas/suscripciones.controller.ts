import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { SuperAdminGuard } from 'src/utils/guards/super-admin.guard';
import { AuthenticatedRequest } from 'src/types/request';
import { SuscripcionesService } from './suscripciones.service';
import { CobrosPlataformaService } from './cobros-plataforma.service';
import {
  AnularPagoSaasDto,
  AsignarPlanDto,
  EditarAdicionalDto,
  EditarPeriodoDto,
  EditarPlanDto,
  EditarSuscripcionDto,
  ActivarCuentaDto,
  FacturasMesQueryDto,
  PagosSaasQueryDto,
  DiasDeGraciaDto,
  DiasExtraDto,
  RegistrarPagoSaasDto,
  CajaQrPlataformaDto,
  UbicacionQrPlataformaDto,
} from './dto/suscripciones.dto';

// Planes y cuentas de las empresas con la plataforma: lo que vos les cobrás. Igual que
// TenancyController, exige super admin en todas las rutas, no acepta el token estático (cada
// cambio queda a nombre de una persona) y no pasa por el TenantInterceptor: el super admin no
// tiene empresa y acá se trabaja sobre cualquiera.
@Controller('tenancy')
@UseGuards(SuperAdminGuard)
export class SuscripcionesController {
  constructor(
    private readonly suscripciones: SuscripcionesService,
    private readonly cobros: CobrosPlataformaService,
  ) {}

  private actor(req: AuthenticatedRequest) {
    return req.user?.userId ?? null;
  }

  @Get('planes')
  planes() {
    return this.suscripciones.planes();
  }

  @Patch('planes/:id')
  editarPlan(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: EditarPlanDto,
  ) {
    return this.suscripciones.editarPlan(id, dto);
  }

  // Los períodos de pago (mensual, trimestral, anual) y su descuento.
  @Get('periodos')
  periodos() {
    return this.suscripciones.periodos();
  }

  @Patch('periodos/:codigo')
  editarPeriodo(
    @Param('codigo') codigo: string,
    @Body() dto: EditarPeriodoDto,
  ) {
    return this.suscripciones.editarPeriodo(codigo, dto);
  }

  // Los adicionales de una empresa (verificación de transferencias al alias): habilitarlos y su
  // precio. Administrar la disponibilidad no da acceso a los movimientos de la empresa.
  @Get('empresas/:id/adicionales')
  adicionales(@Param('id', ParseUUIDPipe) id: string) {
    return this.suscripciones.adicionales(id);
  }

  @Put('empresas/:id/adicionales/:codigo')
  editarAdicional(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('codigo') codigo: string,
    @Body() dto: EditarAdicionalDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.suscripciones.editarAdicional(id, codigo, dto, this.actor(req));
  }

  // Pagos de todas las empresas en un rango: lo cobrado en el mes.
  @Get('suscripciones/pagos')
  pagos(@Query() query: PagosSaasQueryDto) {
    return this.suscripciones.pagos(query.desde, query.hasta);
  }

  // Facturas de todas las empresas que vencen en un mes: facturado, cobrado, pendiente y vencido.
  @Get('suscripciones/facturas')
  facturasDelMes(@Query() query: FacturasMesQueryDto) {
    return this.suscripciones.facturasDelMes(query.mes);
  }

  // Lo que haría la revisión ahora, sin guardar nada: la pantalla lo muestra para confirmar.
  // No consulta MercadoPago (eso sí tiene efectos afuera); lo que esté por acreditarse se ve al
  // correrla de verdad.
  @Get('suscripciones/revisar/previa')
  previaRevision() {
    return this.suscripciones.revisarVencimientos(undefined, { simular: true });
  }

  // Corre ahora la misma revisión que la tarea diaria: asentar lo pagado por MercadoPago, emitir
  // facturas y suspender lo que pasó la gracia.
  @Post('suscripciones/revisar')
  async revisar() {
    const { acreditados } = await this.cobros.conciliarTodas();
    return { ...(await this.suscripciones.revisarVencimientos()), acreditados };
  }

  // El QR para pagar el plan: la sucursal y la caja en la cuenta de MercadoPago de la plataforma.
  @Get('plataforma/qr')
  cajaQrPlataforma() {
    return this.cobros.cajaQrPlataforma();
  }

  @Get('plataforma/qr/provincias')
  provinciasQr() {
    return this.cobros.provinciasQr();
  }

  @Get('plataforma/qr/provincias/:id/ciudades')
  ciudadesQr(@Param('id') id: string) {
    return this.cobros.ciudadesQr(id);
  }

  @Post('plataforma/qr/con-ubicacion')
  crearCajaQrConUbicacion(@Body() dto: UbicacionQrPlataformaDto) {
    return this.cobros.crearCajaQrConUbicacion(dto.latitud, dto.longitud);
  }

  @Post('plataforma/qr')
  crearCajaQrPlataforma(@Body() dto: CajaQrPlataformaDto) {
    return this.cobros.crearCajaQrPlataforma(dto);
  }

  @Get('empresas/:id/suscripcion')
  detalle(@Param('id', ParseUUIDPipe) id: string) {
    return this.suscripciones.detalle(id);
  }

  @Patch('empresas/:id/suscripcion')
  async editar(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: EditarSuscripcionDto,
  ) {
    // El débito automático de MercadoPago cobra cada tantos meses un importe fijo: con otro
    // período cobraría mal. Se da de baja primero (si MercadoPago no responde, no se cambia nada)
    // y la empresa lo vuelve a activar con el período nuevo.
    if (dto.periodo) {
      const cuenta = await this.suscripciones.resumen(id);
      if (cuenta.periodo.codigo !== dto.periodo && cuenta.debito)
        await this.cobros.desactivarDebito(id, this.actor(req));
    }
    return this.suscripciones.editar(id, dto, this.actor(req));
  }

  @Put('empresas/:id/suscripcion/playas/:playaId')
  async asignarPlan(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('playaId', ParseUUIDPipe) playaId: string,
    @Body() dto: AsignarPlanDto,
  ) {
    const detalle = await this.suscripciones.asignarPlan(
      id,
      playaId,
      dto,
      this.actor(req),
    );
    // Si tiene débito automático, MercadoPago tiene que cobrar el importe nuevo. Si falla, la
    // revisión periódica lo vuelve a intentar: no vale la pena frenar el cambio de plan por eso.
    await this.cobros.sincronizarImporte(id).catch(() => undefined);
    return detalle;
  }

  // Da de alta la cuenta: fecha de alta y días de prueba gratis (aunque todavía no tenga plan).
  @Post('empresas/:id/suscripcion/alta')
  activar(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ActivarCuentaDto,
  ) {
    return this.suscripciones.activar(id, dto, this.actor(req));
  }

  // Más tiempo sin pagar: alarga la prueba si nunca pagó, o es una prórroga si ya paga.
  @Post('empresas/:id/suscripcion/dias-extra')
  diasExtra(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DiasExtraDto,
  ) {
    return this.suscripciones.diasExtra(
      id,
      dto.hasta,
      dto.motivo,
      this.actor(req),
    );
  }

  // Suma días antes de suspender sin cambiar el vencimiento ni lo que debe.
  @Post('empresas/:id/suscripcion/dias-gracia')
  diasDeGracia(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DiasDeGraciaDto,
  ) {
    return this.suscripciones.diasDeGracia(
      id,
      dto.dias,
      dto.motivo,
      this.actor(req),
    );
  }

  @Post('empresas/:id/suscripcion/pagos')
  registrarPago(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RegistrarPagoSaasDto,
  ) {
    return this.suscripciones.registrarPago(id, dto, this.actor(req));
  }

  // Un pedido de transferencia al alias en revisión cuya transferencia no era de esta empresa.
  @Delete('empresas/:id/suscripcion/transferencia')
  descartarTransferencia(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.suscripciones.descartarTransferencia(id, this.actor(req));
  }

  @Post('empresas/:id/suscripcion/pagos/:facturaId/anular')
  anularPago(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('facturaId', ParseUUIDPipe) facturaId: string,
    @Body() dto: AnularPagoSaasDto,
  ) {
    return this.suscripciones.anularPago(
      id,
      facturaId,
      dto.motivo,
      this.actor(req),
    );
  }
}
