import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { AuditLog } from 'src/tenancy/entities/audit-log.entity';
import type { EmpresaEstado } from 'src/tenancy/entities/empresa.entity';
import { Plan } from './entities/plan.entity';
import { PlanDePlaya } from './entities/plan-de-playa.entity';
import { DebitoEstado, Suscripcion } from './entities/suscripcion.entity';
import { FacturaSaas, LineaFactura } from './entities/factura-saas.entity';
import { PeriodoPago } from './entities/periodo-pago.entity';
import {
  ADICIONALES,
  CodigoAdicional,
  EmpresaAdicional,
} from './entities/empresa-adicional.entity';
import {
  ActivarCuentaDto,
  AsignarPlanDto,
  EditarAdicionalDto,
  EditarPeriodoDto,
  EditarPlanDto,
  EditarSuscripcionDto,
  RegistrarPagoSaasDto,
} from './dto/suscripciones.dto';
import {
  DIAS_HASTA_BAJA,
  DatosCuenta,
  SituacionCuenta,
  ZONA,
  correspondeFactura,
  cortadaPorFaltaDePago,
  diasEntre,
  finDePrueba,
  hoyAR,
  importeDelPeriodo,
  periodoDelPago,
  importeDeFactura,
  proximoPeriodo,
  situacionDeCuenta,
  sumarDias,
} from './estado-cuenta';

// La landing lo promete: cada playa además de la primera paga 30% menos que su plan.
export const DESCUENTO_PLAYA_ADICIONAL = 0.3;

// El alta de una cuenta que todavía no tiene fila (empresa anterior a los planes): el día en que se
// creó la empresa, en Argentina. `createdAt` se guarda en UTC sin zona.
const ALTA = `COALESCE(s.alta, ((e."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE '${ZONA}')::date)::text AS alta`;
const CAMPOS_CUENTA = `e.estado AS "empresaEstado", ${ALTA},
  s."pruebaHasta"::text AS "pruebaHasta", s."pagadoHasta"::text AS "pagadoHasta",
  COALESCE(s."primerMesCompleto", false) AS "primerMesCompleto",
  s."prorrogaHasta"::text AS "prorrogaHasta", COALESCE(s.bonificada, false) AS bonificada,
  s."motivoSuspension", s."suspendidaEl", s.notas,
  COALESCE(s."debitoEstado" = 'authorized', false) AS "conDebito",
  s."debitoId", s."debitoEstado", s."debitoEmail", s."debitoUrl", s."debitoImporte",
  COALESCE(s.periodo, 'MENSUAL') AS periodo, COALESCE(s."periodoMeses", 1) AS "periodoMeses",
  COALESCE(s."periodoDescuento", 0) AS "periodoDescuento"`;

// Corta la transacción de una revisión simulada para que nada de lo que hizo quede guardado.
class SimulacionTerminada extends Error {}

type FilaCuenta = DatosCuenta & {
  empresaId: string;
  suspendidaEl: Date | null;
  notas: string | null;
  debitoId: string | null;
  debitoEstado: DebitoEstado | null;
  debitoEmail: string | null;
  debitoUrl: string | null;
  debitoImporte: number | null;
  periodo: string;
  periodoMeses: number;
  periodoDescuento: number;
};

/** Lo que paga una cuenta por cada período, con su descuento. */
const importeDeCuenta = (
  cuenta: Pick<FilaCuenta, 'periodoMeses' | 'periodoDescuento'>,
  mensual: number,
) =>
  importeDelPeriodo(
    mensual,
    Number(cuenta.periodoMeses),
    Number(cuenta.periodoDescuento),
  );

/** La próxima factura de una cuenta con lo que paga por mes: el primer pago o un período entero. */
const proximaFactura = (
  cuenta: Pick<
    FilaCuenta,
    'alta' | 'pruebaHasta' | 'pagadoHasta' | 'primerMesCompleto' | 'periodoMeses' | 'periodoDescuento'
  >,
  mensual: number,
) => {
  const meses = Number(cuenta.periodoMeses ?? 1);
  const periodo = proximoPeriodo(cuenta, meses);
  if (!periodo) return null;
  return {
    ...periodo,
    importe: importeDeFactura(
      periodo,
      mensual,
      !cuenta.pagadoHasta && cuenta.pruebaHasta ? 1 : meses,
      Number(cuenta.periodoDescuento ?? 0),
    ),
  };
};

type LineaPlan = {
  playaId: string;
  playa: string;
  planId: string;
  plan: string;
  codigo: string;
  maxActivos: number | null;
  incluyeCocheras: boolean;
  precio: number;
  precioLista: number;
  desde: string;
};

export type ResumenCuenta = SituacionCuenta & {
  alta: string;
  pruebaHasta: string | null;
  primerMesCompleto: boolean;
  pagadoHasta: string | null;
  prorrogaHasta: string | null;
  bonificada: boolean;
  motivoSuspension: DatosCuenta['motivoSuspension'];
  suspendidaEl: string | null;
  // Lo que paga por mes: la suma de los planes de sus playas.
  mensual: number;
  // Cada cuánto paga, con los meses y el descuento que tiene congelados.
  periodo: { codigo: string; nombre: string; meses: number; descuento: number };
  // Lo que paga cada período: lo mensual por los meses, con el descuento.
  importePeriodo: number;
  // La próxima factura, emitida o no: en prueba es el primer pago hasta fin de mes, proporcional
  // o mensualidad entera, lo que la empresa ve como «si seguís, tu primer pago».
  proximaFactura: {
    desde: string;
    hasta: string;
    importe: number;
    proporcional: boolean;
  } | null;
  planes: LineaPlan[];
  facturaPendiente: {
    id: string;
    importe: number;
    desde: string;
    hasta: string;
    meses: number;
    descuento: number;
  } | null;
  ultimoPago: { fecha: string; importe: number; medio: string | null } | null;
  // Débito automático con MercadoPago. `url` solo mientras falta confirmarlo.
  debito: {
    estado: DebitoEstado;
    email: string | null;
    url: string | null;
  } | null;
};

const ACCIONES_DE_CUENTA = [
  'SUSCRIPCION_%',
  'EMPRESA_SUSPENDIDA',
  'EMPRESA_ACTIVA',
  'EMPRESA_BAJA',
  'EMPRESA_REACTIVADA',
  'EMPRESA_CREADA',
];

// La cuenta de cada empresa con la plataforma: qué plan tiene cada playa, desde cuándo es cliente,
// hasta cuándo pagó y qué pasa cuando vence. El estado se deduce siempre de las fechas
// (estado-cuenta.ts); lo único que se escribe es lo que pasó: el alta, un pago, días extra, un
// cambio de plan, una suspensión.
//
// Las mutaciones son del super admin (TenancyController y SuscripcionesController no pasan por el
// TenantInterceptor, así que corren con el rol dueño) o de la tarea diaria, que tampoco tiene
// scope. La empresa solo lee lo suyo (MiPlanController), con RLS de por medio.
@Injectable()
export class SuscripcionesService {
  private readonly logger = new Logger(SuscripcionesService.name);

  constructor(private readonly dataSource: DataSource) {}

  // ─── Lectura ────────────────────────────────────────────────────────────

  async resumenes(
    empresaIds: string[],
    hoy = hoyAR(),
  ): Promise<Map<string, ResumenCuenta>> {
    const resultado = new Map<string, ResumenCuenta>();
    if (!empresaIds.length) return resultado;
    const q = (sql: string) => this.dataSource.query(sql, [empresaIds]);
    // Una empresa sin fila (creada antes de los planes y todavía sin migrar) se lee SIN_ACTIVAR.
    const [cuentas, lineas, pendientes, ultimos, periodos] = await Promise.all([
      q(`SELECT e.id AS "empresaId", ${CAMPOS_CUENTA}
         FROM empresas e LEFT JOIN suscripciones s ON s."empresaId" = e.id
         WHERE e.id = ANY($1)`),
      q(`SELECT sp."empresaId", sp."playaId", pl.nombre AS playa, sp."planId", p.nombre AS plan,
                p.codigo, p."maxActivos", p."incluyeCocheras", sp.precio,
                p."precioMensual" AS "precioLista", sp.desde::text AS desde
         FROM suscripcion_playas sp
         JOIN planes p ON p.id = sp."planId"
         JOIN playas pl ON pl.id = sp."playaId"
         WHERE sp."empresaId" = ANY($1)
         ORDER BY pl.nombre, pl.id`),
      q(`SELECT id, "empresaId", importe, desde::text AS desde, hasta::text AS hasta, meses, descuento
         FROM facturas_saas WHERE estado = 'PENDIENTE' AND "empresaId" = ANY($1)`),
      q(`SELECT DISTINCT ON ("empresaId") "empresaId", importe, "pagadaEl"::text AS fecha, medio
         FROM facturas_saas WHERE estado = 'PAGADA' AND "empresaId" = ANY($1)
         ORDER BY "empresaId", "pagadaEl" DESC, "createdAt" DESC`),
      this.dataSource.query('SELECT codigo, nombre FROM periodos_pago'),
    ]);
    for (const fila of cuentas as FilaCuenta[]) {
      const planes: LineaPlan[] = lineas
        .filter((l: any) => l.empresaId === fila.empresaId)
        .map((l: any) => ({
          playaId: l.playaId,
          playa: l.playa,
          planId: l.planId,
          plan: l.plan,
          codigo: l.codigo,
          maxActivos: l.maxActivos === null ? null : Number(l.maxActivos),
          incluyeCocheras: !!l.incluyeCocheras,
          precio: Number(l.precio),
          precioLista: Number(l.precioLista),
          desde: l.desde,
        }));
      const pendiente = pendientes.find(
        (p: any) => p.empresaId === fila.empresaId,
      );
      const ultimo = ultimos.find((p: any) => p.empresaId === fila.empresaId);
      const mensual = planes.reduce((n, l) => n + l.precio, 0);
      resultado.set(fila.empresaId, {
        ...situacionDeCuenta(fila, hoy),
        alta: fila.alta,
        pruebaHasta: fila.pruebaHasta,
        primerMesCompleto: !!fila.primerMesCompleto,
        pagadoHasta: fila.pagadoHasta,
        prorrogaHasta: fila.prorrogaHasta,
        bonificada: !!fila.bonificada,
        motivoSuspension: fila.motivoSuspension,
        suspendidaEl: fila.suspendidaEl
          ? new Date(fila.suspendidaEl).toISOString()
          : null,
        mensual,
        periodo: {
          codigo: fila.periodo,
          nombre:
            periodos.find((p: any) => p.codigo === fila.periodo)?.nombre ??
            fila.periodo,
          meses: Number(fila.periodoMeses),
          descuento: Number(fila.periodoDescuento),
        },
        importePeriodo: importeDeCuenta(fila, mensual),
        proximaFactura: proximaFactura(fila, mensual),
        planes,
        facturaPendiente: pendiente
          ? {
              id: pendiente.id,
              importe: Number(pendiente.importe),
              desde: pendiente.desde,
              hasta: pendiente.hasta,
              meses: Number(pendiente.meses),
              descuento: Number(pendiente.descuento),
            }
          : null,
        ultimoPago: ultimo
          ? {
              fecha: ultimo.fecha,
              importe: Number(ultimo.importe),
              medio: ultimo.medio,
            }
          : null,
        debito:
          fila.debitoEstado && fila.debitoEstado !== 'cancelled'
            ? {
                estado: fila.debitoEstado,
                email: fila.debitoEmail,
                url: fila.debitoEstado === 'pending' ? fila.debitoUrl : null,
              }
            : null,
      });
    }
    return resultado;
  }

  async resumen(empresaId: string) {
    const resumen = (await this.resumenes([empresaId])).get(empresaId);
    if (!resumen) throw new NotFoundException('Empresa no encontrada.');
    return resumen;
  }

  /** Lo justo para los avisos del menú: corre en cada carga del contexto. */
  async situacion(empresaId: string) {
    // Lo que debe (la factura pendiente) o, si todavía no se emitió, la próxima (en prueba, el
    // primer pago proporcional): el aviso del menú dice el importe sin tener que abrir Mi plan.
    const [fila] = await this.dataSource.query(
      `SELECT ${CAMPOS_CUENTA},
              (SELECT f.importe FROM facturas_saas f
               WHERE f."empresaId" = e.id AND f.estado = 'PENDIENTE') AS pendiente,
              (SELECT COALESCE(SUM(sp.precio), 0) FROM suscripcion_playas sp
               WHERE sp."empresaId" = e.id) AS mensual
       FROM empresas e LEFT JOIN suscripciones s ON s."empresaId" = e.id
       WHERE e.id = $1`,
      [empresaId],
    );
    if (!fila) return null;
    return {
      ...situacionDeCuenta(fila),
      motivoSuspension: fila.motivoSuspension ?? null,
      aPagar: Number(
        fila.pendiente ??
          proximaFactura(fila, Number(fila.mensual ?? 0))?.importe ??
          importeDeCuenta(fila, Number(fila.mensual ?? 0)),
      ),
      // Para decir «por mes» o «cada 3 meses».
      periodoMeses: Number(fila.periodoMeses),
      // Con débito automático el aviso de «vence en unos días» sobra: se cobra solo.
      conDebito: !!fila.conDebito,
    };
  }

  /** La ficha del super admin: cuenta, plan y uso de cada playa, facturas e historial. */
  async detalle(empresaId: string) {
    const resumen = await this.resumen(empresaId);
    const [playas, facturas, historial, principal] = await Promise.all([
      this.dataSource.query(
        `SELECT id, nombre, modulos FROM playas WHERE "empresaId" = $1 ORDER BY nombre, id`,
        [empresaId],
      ),
      this.facturas(empresaId, 60),
      this.dataSource.query(
        `SELECT a.accion, a.entidad, a.detalle, a.fecha, u."firstName", u."lastName"
         FROM audit_log a LEFT JOIN users u ON u.id = a."usuarioId"
         WHERE a."empresaId" = $1 AND a.accion LIKE ANY($2)
         ORDER BY a.fecha DESC LIMIT 60`,
        [empresaId, ACCIONES_DE_CUENTA],
      ),
      this.playaPrincipal(this.dataSource.manager, empresaId),
    ]);
    const uso = await this.usoDePlayas(playas.map((p: any) => p.id));
    const [fila] = await this.dataSource.query(
      'SELECT notas FROM suscripciones WHERE "empresaId" = $1',
      [empresaId],
    );
    return {
      cuenta: resumen,
      notas: fila?.notas ?? null,
      // Un pago por transferencia al alias que la empresa pidió y todavía no entró (en revisión, con
      // las operaciones de MercadoPago que podrían ser el pago, para registrarlo a mano).
      transferencia: await this.pedidoTransferencia(empresaId),
      // Transferencias por el importe de un pedido ya cerrado (pagó por otro medio, canceló o venció):
      // la empresa pudo haber pagado dos veces. Se revisan en MercadoPago.
      transferenciasSinPedido: (await this.pedidosTransferenciaCerrados(empresaId))
        .filter((c) => c.sinPedido.length)
        .map((c) => ({
          importe: c.importe,
          motivo: c.motivo,
          cerradoEl: c.cerradoEl.toISOString(),
          operaciones: c.sinPedido,
        })),
      playas: playas.map((p: any) => {
        const linea = resumen.planes.find((l) => l.playaId === p.id) ?? null;
        const u = uso.get(p.id);
        return {
          playaId: p.id,
          nombre: p.nombre,
          inquilinos: !!p.modulos?.inquilinos,
          plan: linea,
          // Paga con el descuento de playa adicional: hay otra que tuvo plan antes.
          adicional: !!principal && principal !== p.id,
          activos: u?.activos ?? 0,
          pico: u?.pico ?? 0,
          diasExcedidos:
            linea?.maxActivos == null
              ? 0
              : (u?.serie ?? []).filter((d) => d.pico > (linea.maxActivos ?? 0))
                  .length,
          serie: u?.serie ?? [],
        };
      }),
      facturas,
      historial: historial.map((h: any) => ({
        accion: h.accion,
        entidad: h.entidad,
        detalle: h.detalle ?? null,
        fecha: new Date(h.fecha).toISOString(),
        usuario:
          h.firstName || h.lastName
            ? `${h.firstName ?? ''} ${h.lastName ?? ''}`.trim()
            : null,
      })),
    };
  }

  /**
   * Lo que ve el administrador de la empresa: su cuenta, el plan de cada playa, la lista de
   * planes para mostrarle dónde está parado, y sus pagos. Sin notas internas, sin quién registró
   * cada pago y sin el uso de la playa contra el límite: eso es del super admin.
   */
  async miPlan(empresaId: string) {
    const cuenta = await this.resumen(empresaId);
    const [playas, facturas, catalogo, periodos] = await Promise.all([
      this.dataSource.query(
        `SELECT id, nombre FROM playas WHERE "empresaId" = $1 ORDER BY nombre, id`,
        [empresaId],
      ),
      this.facturas(empresaId, 24),
      this.dataSource.query(
        `SELECT id, codigo, nombre, "maxActivos", "incluyeCocheras", "precioMensual", orden
         FROM planes WHERE activo OR id = ANY($1) ORDER BY orden, "precioMensual"`,
        [cuenta.planes.map((l) => l.planId)],
      ),
      // Los períodos que se ofrecen hoy (y el suyo, aunque se haya retirado), para mostrarle
      // cuánto ahorraría pagando por más tiempo.
      this.dataSource.query(
        `SELECT codigo, nombre, meses, descuento FROM periodos_pago
         WHERE activo OR codigo = $1 ORDER BY orden, meses`,
        [cuenta.periodo.codigo],
      ),
    ]);
    return {
      cuenta,
      playas: playas.map((p: any) => ({
        playaId: p.id,
        nombre: p.nombre,
        plan: cuenta.planes.find((l) => l.playaId === p.id) ?? null,
      })),
      catalogo: catalogo.map((p: any) => ({
        id: p.id,
        codigo: p.codigo,
        nombre: p.nombre,
        maxActivos: p.maxActivos === null ? null : Number(p.maxActivos),
        incluyeCocheras: !!p.incluyeCocheras,
        precioMensual: Number(p.precioMensual),
      })),
      periodos: periodos.map((p: any) => ({
        codigo: p.codigo,
        nombre: p.nombre,
        meses: Number(p.meses),
        descuento: Number(p.descuento),
      })),
      // Una factura anulada sin haberse pagado es un recálculo interno (cambio de plan, días
      // extra): a la empresa no le dice nada. Un pago anulado sí se muestra.
      facturas: facturas
        .filter((f) => f.estado !== 'ANULADA' || f.pagadaEl)
        .map((f) => ({
          id: f.id,
          desde: f.desde,
          hasta: f.hasta,
          meses: f.meses,
          descuento: f.descuento,
          importe: f.importe,
          detalle: f.detalle,
          estado: f.estado,
          pagadaEl: f.pagadaEl,
          medio: f.medio,
          referencia: f.referencia,
        })),
    };
  }

  private async facturas(empresaId: string, limite: number) {
    const filas = await this.dataSource.query(
      `SELECT f.id, f.desde::text AS desde, f.hasta::text AS hasta, f.meses, f.importe, f.descuento,
              f.detalle, f.estado, f."pagadaEl"::text AS "pagadaEl", f.medio, f.referencia, f.nota,
              f."motivoAnulacion", f."anuladaEl", f."createdAt",
              NULLIF(TRIM(CONCAT(u."firstName", ' ', u."lastName")), '') AS "registradaPor"
       FROM facturas_saas f LEFT JOIN users u ON u.id = f."registradaPor"
       WHERE f."empresaId" = $1
       ORDER BY f.desde DESC, f."createdAt" DESC
       LIMIT $2`,
      [empresaId, limite],
    );
    return filas.map((f: any) => ({
      id: f.id as string,
      desde: f.desde as string,
      hasta: f.hasta as string,
      meses: Number(f.meses),
      importe: Number(f.importe),
      descuento: Number(f.descuento ?? 0),
      detalle: (f.detalle ?? []) as LineaFactura[],
      estado: f.estado as string,
      pagadaEl: f.pagadaEl as string | null,
      medio: f.medio as string | null,
      referencia: f.referencia as string | null,
      nota: f.nota as string | null,
      motivoAnulacion: f.motivoAnulacion as string | null,
      anuladaEl: f.anuladaEl ? new Date(f.anuladaEl).toISOString() : null,
      registradaPor: f.registradaPor as string | null,
    }));
  }

  /**
   * Estadías abiertas ahora y el pico de estadías abiertas a la vez de cada día de los últimos
   * `dias`. El pico sale de recorrer entradas (+1) y salidas (−1) en orden: a la misma hora la
   * salida va primero, para no inventar un pico con el auto que sale y el que entra.
   */
  async usoDePlayas(playaIds: string[], dias = 30) {
    const uso = new Map<
      string,
      { activos: number; pico: number; serie: { dia: string; pico: number }[] }
    >();
    if (!playaIds.length) return uso;
    const desde = new Date(Date.now() - dias * 24 * 60 * 60 * 1000);
    const [abiertas, picos] = await Promise.all([
      this.dataSource.query(
        `SELECT "playaId", COUNT(*)::int AS activos FROM ticket_registrations
         WHERE "departureDay" IS NULL AND "playaId" = ANY($1) GROUP BY "playaId"`,
        [playaIds],
      ),
      this.dataSource.query(
        `WITH estadias AS (
           SELECT "playaId",
                  GREATEST(("entryDay" + COALESCE("entryTime", '00:00'::time)) AT TIME ZONE $3, $2::timestamptz) AS entra,
                  CASE WHEN "departureDay" IS NULL THEN NULL
                       ELSE ("departureDay" + COALESCE("departureTime", '00:00'::time)) AT TIME ZONE $3
                  END AS sale
           FROM ticket_registrations
           WHERE "playaId" = ANY($1) AND "entryDay" IS NOT NULL
             AND ("departureDay" IS NULL OR "departureDay" >= ($2::timestamptz AT TIME ZONE $3)::date - 1)
         ),
         validas AS (
           SELECT * FROM estadias WHERE sale IS NULL OR (sale > $2::timestamptz AND sale >= entra)
         ),
         eventos AS (
           SELECT "playaId", entra AS t, 1 AS d FROM validas
           UNION ALL
           SELECT "playaId", sale AS t, -1 AS d FROM validas WHERE sale IS NOT NULL
         ),
         corrida AS (
           SELECT "playaId", t,
                  SUM(d) OVER (PARTITION BY "playaId" ORDER BY t, d ROWS UNBOUNDED PRECEDING) AS abiertas
           FROM eventos
         )
         SELECT "playaId", (t AT TIME ZONE $3)::date::text AS dia, MAX(abiertas)::int AS pico
         FROM corrida GROUP BY "playaId", dia ORDER BY dia`,
        [playaIds, desde, ZONA],
      ),
    ]);
    for (const id of playaIds) {
      const serie = picos
        .filter((p: any) => p.playaId === id)
        .map((p: any) => ({ dia: p.dia as string, pico: Number(p.pico) }));
      uso.set(id, {
        activos: Number(
          abiertas.find((a: any) => a.playaId === id)?.activos ?? 0,
        ),
        pico: serie.reduce(
          (n: number, d: { pico: number }) => Math.max(n, d.pico),
          0,
        ),
        serie,
      });
    }
    return uso;
  }

  async planes() {
    const filas = await this.dataSource.query(
      `SELECT p.id, p.codigo, p.nombre, p."maxActivos", p."incluyeCocheras", p."precioMensual",
              p.activo, p.orden,
              COUNT(sp.id)::int AS playas, COUNT(DISTINCT sp."empresaId")::int AS empresas
       FROM planes p LEFT JOIN suscripcion_playas sp ON sp."planId" = p.id
       GROUP BY p.id ORDER BY p.orden, p."precioMensual"`,
    );
    return filas.map((p: any) => ({
      ...p,
      maxActivos: p.maxActivos === null ? null : Number(p.maxActivos),
      precioMensual: Number(p.precioMensual),
    }));
  }

  /**
   * Lo que publica la landing: los planes y los períodos que se ofrecen hoy, con su precio de
   * lista. Nada de empresas, playas ni uso: es la misma información que la landing ya muestra.
   */
  async catalogoPublico() {
    const [planes, periodos] = await Promise.all([
      this.dataSource.query(
        `SELECT codigo, nombre, "maxActivos", "incluyeCocheras", "precioMensual", orden
         FROM planes WHERE activo ORDER BY orden, "precioMensual"`,
      ),
      this.dataSource.query(
        `SELECT codigo, nombre, meses, descuento, orden
         FROM periodos_pago WHERE activo ORDER BY orden, meses`,
      ),
    ]);
    return {
      planes: planes.map((p: any) => ({
        codigo: p.codigo as string,
        nombre: p.nombre as string,
        maxActivos: p.maxActivos === null ? null : Number(p.maxActivos),
        incluyeCocheras: !!p.incluyeCocheras,
        precioMensual: Number(p.precioMensual),
      })),
      periodos: periodos.map((p: any) => ({
        codigo: p.codigo as string,
        nombre: p.nombre as string,
        meses: Number(p.meses),
        descuento: Number(p.descuento),
      })),
    };
  }

  /** El catálogo de períodos de pago, con cuántas empresas tiene cada uno. */
  async periodos() {
    const filas = await this.dataSource.query(
      `SELECT p.codigo, p.nombre, p.meses, p.descuento, p.activo, p.orden,
              COUNT(s.id)::int AS empresas
       FROM periodos_pago p LEFT JOIN suscripciones s ON s.periodo = p.codigo
       GROUP BY p.id ORDER BY p.orden, p.meses`,
    );
    return filas.map((p: any) => ({
      ...p,
      meses: Number(p.meses),
      descuento: Number(p.descuento),
    }));
  }

  /**
   * El descuento y si se ofrece. Lo mensual es la base: no lleva descuento ni se puede retirar.
   * Las empresas que ya tienen el período conservan el descuento con que se les asignó.
   */
  async editarPeriodo(codigo: string, dto: EditarPeriodoDto) {
    const repo = this.dataSource.getRepository(PeriodoPago);
    const periodo = await repo.findOneBy({ codigo });
    if (!periodo) throw new NotFoundException('Período no encontrado.');
    if (
      periodo.meses === 1 &&
      ((dto.descuento !== undefined && dto.descuento !== 0) ||
        dto.activo === false)
    )
      throw new BadRequestException(
        'El pago mensual es la base: no lleva descuento y siempre se ofrece.',
      );
    await repo.save(repo.merge(periodo, dto));
    return this.periodos();
  }

  /**
   * Los adicionales de una empresa: todos los que existen, habilitados o no, con su precio
   * pactado. El precio todavía no entra en facturas ni débitos (ver
   * docs/verificacion-transferencias.md): se guarda para decidir después cómo se cobra.
   */
  async adicionales(empresaId: string) {
    const filas = await this.dataSource
      .getRepository(EmpresaAdicional)
      .findBy({ empresaId });
    return ADICIONALES.map((codigo) => {
      const fila = filas.find((f) => f.codigo === codigo);
      return {
        codigo,
        habilitado: !!fila?.habilitado,
        precioMensual: fila?.precioMensual ?? 0,
        habilitadoEl: fila?.habilitadoEl ?? null,
        deshabilitadoEl: fila?.deshabilitadoEl ?? null,
      };
    });
  }

  /**
   * Habilita o deshabilita un adicional y fija su precio. Deshabilitarlo corta la función en el
   * acto (el backend lo verifica en cada uso); la activación que hizo la empresa se conserva para
   * cuando se vuelva a habilitar.
   */
  async editarAdicional(
    empresaId: string,
    codigo: string,
    dto: EditarAdicionalDto,
    actor: string | null,
  ) {
    if (!(ADICIONALES as readonly string[]).includes(codigo))
      throw new NotFoundException('Adicional desconocido.');
    await this.dataSource.transaction(async (m) => {
      const [empresa] = await m.query('SELECT 1 FROM empresas WHERE id = $1', [
        empresaId,
      ]);
      if (!empresa) throw new NotFoundException('Empresa no encontrada.');
      const repo = m.getRepository(EmpresaAdicional);
      const fila =
        (await repo.findOneBy({ empresaId, codigo: codigo as CodigoAdicional })) ??
        repo.create({
          empresaId,
          codigo: codigo as CodigoAdicional,
          habilitado: false,
          precioMensual: 0,
        });
      const antes = {
        habilitado: fila.habilitado,
        precioMensual: fila.precioMensual,
      };
      if (dto.habilitado !== undefined && dto.habilitado !== fila.habilitado) {
        fila.habilitado = dto.habilitado;
        if (dto.habilitado) fila.habilitadoEl = new Date();
        else fila.deshabilitadoEl = new Date();
      }
      if (dto.precioMensual !== undefined) fila.precioMensual = dto.precioMensual;
      fila.cambiadoPor = actor;
      await repo.save(fila);
      await this.auditar(m, empresaId, actor, 'ADICIONAL_EDITADO', {
        codigo,
        antes,
        despues: {
          habilitado: fila.habilitado,
          precioMensual: fila.precioMensual,
        },
      });
    });
    return this.adicionales(empresaId);
  }

  /** Pagos registrados en un rango de fechas, de todas las empresas. */
  async pagos(desde: string, hasta: string) {
    const filas = await this.dataSource.query(
      `SELECT f.id, f."empresaId", e.nombre AS empresa, f.importe, f.meses, f.medio, f.referencia,
              f."pagadaEl"::text AS "pagadaEl", f.desde::text AS desde, f.hasta::text AS hasta, f.estado
       FROM facturas_saas f JOIN empresas e ON e.id = f."empresaId"
       WHERE f.estado IN ('PAGADA', 'ANULADA') AND f."pagadaEl" BETWEEN $1 AND $2
       ORDER BY f."pagadaEl" DESC, f."createdAt" DESC`,
      [desde, hasta],
    );
    return filas.map((f: any) => ({
      ...f,
      importe: Number(f.importe),
      meses: Number(f.meses),
    }));
  }

  /**
   * Las facturas de todas las empresas que vencen en `mes` (AAAA-MM): la factura vence el día en
   * que empieza su período (`desde`). Para la vista de cobros del mes: cuánto se facturó, cuánto
   * se cobró, qué falta y qué está vencido. `diasDeAtraso` solo en las pendientes ya vencidas.
   */
  async facturasDelMes(mes: string, hoy = hoyAR()) {
    const filas = await this.dataSource.query(
      `SELECT f.id, f."empresaId", e.nombre AS empresa, f.importe, f.meses, f.estado, f.medio,
              f.desde::text AS desde, f.hasta::text AS hasta, f."pagadaEl"::text AS "pagadaEl"
       FROM facturas_saas f JOIN empresas e ON e.id = f."empresaId"
       WHERE f.desde >= $1::date AND f.desde < ($1::date + interval '1 month')
       ORDER BY f.desde, e.nombre, f.id`,
      [`${mes}-01`],
    );
    return filas.map((f: any) => ({
      ...f,
      importe: Number(f.importe),
      meses: Number(f.meses),
      diasDeAtraso: f.estado === 'PENDIENTE' && f.desde < hoy ? diasEntre(f.desde, hoy) : 0,
    }));
  }

  // ─── Escritura ──────────────────────────────────────────────────────────

  /**
   * Da de alta la cuenta: desde qué día es cliente y cuántos días de prueba gratis tiene. Al
   * terminar la prueba se emite el primer pago (lo que queda de ese mes, proporcional). No hace
   * falta tener plan: se elige
   * antes de que termine. Se puede volver a hacer mientras no haya pagado nunca.
   */
  async activar(
    empresaId: string,
    dto: ActivarCuentaDto,
    actor: string | null,
  ) {
    const hoy = hoyAR();
    if (diasEntre(hoy, dto.alta) > 60)
      throw new BadRequestException(
        'El alta no puede ser más de 60 días en el futuro.',
      );
    await this.enCuenta(empresaId, async (m, cuenta) => {
      if (cuenta.pagadoHasta)
        throw new BadRequestException({
          code: 'YA_PAGO',
          message:
            'Esta empresa ya tiene pagos: para darle más tiempo usá «Días extra».',
        });
      const pruebaHasta = finDePrueba(dto.alta, dto.diasPrueba);
      await m
        .getRepository(Suscripcion)
        .update({ empresaId }, { alta: dto.alta, pruebaHasta });
      const nueva = { ...cuenta, alta: dto.alta, pruebaHasta };
      await this.reactivarSiCorresponde(m, nueva, actor);
      await this.sincronizarPendiente(m, nueva);
      await this.auditar(m, empresaId, actor, 'SUSCRIPCION_ALTA', {
        alta: dto.alta,
        diasPrueba: dto.diasPrueba,
        pruebaHasta,
      });
    });
    return this.detalle(empresaId);
  }

  async asignarPlan(
    empresaId: string,
    playaId: string,
    dto: AsignarPlanDto,
    actor: string | null,
  ) {
    await this.enCuenta(empresaId, async (m, cuenta) => {
      const [playa] = await m.query(
        'SELECT id, nombre, modulos, modalidad FROM playas WHERE id = $1 AND "empresaId" = $2',
        [playaId, empresaId],
      );
      if (!playa)
        throw new NotFoundException('La playa no es de esta empresa.');
      const plan = await m.getRepository(Plan).findOneBy({ id: dto.planId });
      if (!plan) throw new NotFoundException('Plan no encontrado.');
      // Sin cocheras el plan apagaría Inquilinos, lo único que usa una playa así.
      if (playa.modalidad === 'SOLO_INQUILINOS' && !plan.incluyeCocheras)
        throw new BadRequestException({
          code: 'PLAN_SIN_COCHERAS',
          message: 'Esta playa trabaja solo con cocheras mensuales: elegí un plan con cocheras o cambiale primero la modalidad.',
        });
      const repo = m.getRepository(PlanDePlaya);
      const actual = await repo.findOne({
        where: { playaId },
        relations: ['plan'],
      });
      if (!plan.activo && actual?.planId !== plan.id)
        throw new BadRequestException({
          code: 'PLAN_RETIRADO',
          message: 'Ese plan ya no se ofrece. Elegí uno de los vigentes.',
        });
      // La primera playa con plan paga la lista; las demás, con el descuento de playa adicional.
      const principal = await this.playaPrincipal(m, empresaId);
      const adicional = !!principal && principal !== playaId;
      const precio =
        dto.precio ??
        (adicional
          ? Math.round(plan.precioMensual * (1 - DESCUENTO_PLAYA_ADICIONAL))
          : plan.precioMensual);
      await repo.save(
        repo.create({
          ...(actual ?? {}),
          empresaId,
          playaId,
          planId: plan.id,
          precio,
          // Corregir el precio no es cambiar de plan: la fecha queda la de cuando lo eligió.
          desde: actual?.planId === plan.id ? actual.desde : hoyAR(),
          plan,
        }),
      );
      // Los alquileres mensuales los define el plan: prende o apaga la sección Inquilinos.
      // Apagarla no borra nada, solo la oculta.
      if (!!playa.modulos?.inquilinos !== plan.incluyeCocheras)
        await m.query(
          `UPDATE playas SET modulos = COALESCE(modulos, '{}'::jsonb) || jsonb_build_object('inquilinos', $2::boolean),
                  "updatedAt" = now()
           WHERE id = $1`,
          [playaId, plan.incluyeCocheras],
        );
      await this.sincronizarPendiente(m, cuenta);
      await this.auditar(
        m,
        empresaId,
        actor,
        'SUSCRIPCION_PLAN',
        {
          playa: playa.nombre,
          plan: plan.nombre,
          precio,
          ...(actual
            ? {
                anterior: actual.plan?.nombre ?? null,
                precioAnterior: actual.precio,
              }
            : {}),
        },
        playaId,
      );
    });
    return this.detalle(empresaId);
  }

  async editar(
    empresaId: string,
    dto: EditarSuscripcionDto,
    actor: string | null,
  ) {
    await this.enCuenta(empresaId, async (m, cuenta) => {
      const cambios: Record<string, unknown> = {};
      const set: Partial<Suscripcion> = {};
      if (
        dto.primerMesCompleto !== undefined &&
        dto.primerMesCompleto !== cuenta.primerMesCompleto
      ) {
        if (cuenta.pagadoHasta)
          throw new BadRequestException({
            code: 'PRIMER_MES_YA_PAGADO',
            message: 'El primer mes ya está pago: no se puede cambiar cómo se cobró.',
          });
        set.primerMesCompleto = dto.primerMesCompleto;
        cambios.primerMesCompleto = dto.primerMesCompleto;
        cambios.primerMesCompletoAnterior = cuenta.primerMesCompleto;
      }
      if (dto.alta !== undefined && dto.alta !== cuenta.alta) {
        if (diasEntre(hoyAR(), dto.alta) > 60)
          throw new BadRequestException(
            'El alta no puede ser más de 60 días en el futuro.',
          );
        set.alta = dto.alta;
        cambios.alta = dto.alta;
        cambios.altaAnterior = cuenta.alta;
        // Mientras no pagó, la prueba se cuenta desde el alta: se corre con ella y conserva sus
        // días. Con pagos, el alta es solo un dato: no reescribe períodos ya cobrados.
        if (!cuenta.pagadoHasta && cuenta.pruebaHasta) {
          set.pruebaHasta = sumarDias(
            cuenta.pruebaHasta,
            diasEntre(cuenta.alta, dto.alta),
          );
          cambios.pruebaHasta = set.pruebaHasta;
        }
      }
      if (
        dto.pagadoHasta !== undefined &&
        dto.pagadoHasta !== cuenta.pagadoHasta
      ) {
        set.pagadoHasta = dto.pagadoHasta;
        cambios.pagadoHasta = dto.pagadoHasta;
        cambios.pagadoHastaAnterior = cuenta.pagadoHasta;
      }
      if (
        dto.bonificada !== undefined &&
        dto.bonificada !== cuenta.bonificada
      ) {
        set.bonificada = dto.bonificada;
        cambios.bonificada = dto.bonificada;
      }
      if (dto.periodo !== undefined && dto.periodo !== cuenta.periodo) {
        const periodo = await m
          .getRepository(PeriodoPago)
          .findOneBy({ codigo: dto.periodo });
        if (!periodo) throw new NotFoundException('Período no encontrado.');
        if (!periodo.activo)
          throw new BadRequestException({
            code: 'PERIODO_RETIRADO',
            message: 'Ese período ya no se ofrece. Elegí uno de los vigentes.',
          });
        // Se congelan los meses y el descuento de hoy, como el precio pactado de un plan. La
        // factura pendiente, si la hay, se recalcula con el período nuevo (sincronizarPendiente).
        set.periodo = periodo.codigo;
        set.periodoMeses = periodo.meses;
        set.periodoDescuento = periodo.descuento;
        cambios.periodo = periodo.codigo;
        cambios.periodoAnterior = cuenta.periodo;
        cambios.descuento = periodo.descuento;
      }
      if (dto.notas !== undefined) set.notas = dto.notas || null;
      if (!Object.keys(set).length) return;
      await m.getRepository(Suscripcion).update({ empresaId }, set);
      const nueva = { ...cuenta, ...set } as FilaCuenta;
      await this.reactivarSiCorresponde(m, nueva, actor);
      await this.sincronizarPendiente(m, nueva);
      // La nota interna se guarda sin dejar rastro de su texto: es del super admin para sí mismo.
      if (Object.keys(cambios).length)
        await this.auditar(m, empresaId, actor, 'SUSCRIPCION_EDITADA', cambios);
    });
    return this.detalle(empresaId);
  }

  /**
   * Más tiempo sin pagar, hasta `hasta`. Es una sola acción para el super admin, pero hace lo que
   * corresponde: si nunca pagó, alarga la prueba (y corre la primera factura); si ya paga, es una
   * prórroga: corre la suspensión sin mover el vencimiento, y los días de atraso se siguen
   * contando para la próxima factura.
   */
  async diasExtra(
    empresaId: string,
    hasta: string,
    motivo: string,
    actor: string | null,
  ) {
    const hoy = hoyAR();
    if (hasta < hoy)
      throw new BadRequestException(
        'Los días extra tienen que llegar por lo menos hasta hoy.',
      );
    if (diasEntre(hoy, hasta) > 90)
      throw new BadRequestException('No se pueden dar más de 90 días extra.');
    await this.enCuenta(empresaId, async (m, cuenta) => {
      if (!cuenta.pruebaHasta && !cuenta.pagadoHasta)
        throw new BadRequestException({
          code: 'SIN_ACTIVAR',
          message: 'Primero dale el alta a la cuenta.',
        });
      const set: Partial<Suscripcion> = cuenta.pagadoHasta
        ? { prorrogaHasta: hasta }
        : { pruebaHasta: hasta };
      if (
        !cuenta.pagadoHasta &&
        cuenta.pruebaHasta &&
        hasta <= cuenta.pruebaHasta
      )
        throw new BadRequestException(
          'La prueba ya llega hasta esa fecha: elegí una posterior.',
        );
      await m.getRepository(Suscripcion).update({ empresaId }, set);
      const nueva = { ...cuenta, ...set } as FilaCuenta;
      await this.reactivarSiCorresponde(m, nueva, actor);
      await this.sincronizarPendiente(m, nueva);
      await this.auditar(m, empresaId, actor, 'SUSCRIPCION_DIAS_EXTRA', {
        hasta,
        motivo,
        como: cuenta.pagadoHasta ? 'PRORROGA' : 'PRUEBA',
      });
    });
    return this.detalle(empresaId);
  }

  /**
   * Suma días antes de suspender, sin tocar lo que debe: ni la prueba ni lo pagado se mueven, así
   * que la factura conserva su período y su importe (también el primer pago, que es proporcional
   * al fin de la prueba). Se suman a lo que ya tenía y duran hasta que pague.
   */
  async diasDeGracia(
    empresaId: string,
    dias: number,
    motivo: string,
    actor: string | null,
  ) {
    const hoy = hoyAR();
    await this.enCuenta(empresaId, async (m, cuenta) => {
      if (!cuenta.pruebaHasta && !cuenta.pagadoHasta)
        throw new BadRequestException({
          code: 'SIN_ACTIVAR',
          message: 'Primero dale el alta a la cuenta.',
        });
      if (cuenta.bonificada)
        throw new BadRequestException({
          code: 'CUENTA_BONIFICADA',
          message: 'Está bonificada: no se le factura ni se suspende.',
        });
      // Una suspendida también tiene su corte, ya pasado: entonces se cuenta desde hoy.
      const { suspendeEl } = situacionDeCuenta(
        { ...cuenta, empresaEstado: 'ACTIVA' },
        hoy,
      );
      const ultimoConAcceso = sumarDias(suspendeEl as string, -1);
      const hasta = sumarDias(
        ultimoConAcceso > hoy ? ultimoConAcceso : hoy,
        dias,
      );
      if (diasEntre(hoy, hasta) > 90)
        throw new BadRequestException({
          code: 'GRACIA_EXCEDIDA',
          message: 'La gracia no puede llegar a más de 90 días desde hoy.',
        });
      await m
        .getRepository(Suscripcion)
        .update({ empresaId }, { prorrogaHasta: hasta });
      await this.reactivarSiCorresponde(
        m,
        { ...cuenta, prorrogaHasta: hasta },
        actor,
      );
      await this.auditar(m, empresaId, actor, 'SUSCRIPCION_DIAS_GRACIA', {
        dias,
        hasta,
        motivo,
      });
    });
    return this.detalle(empresaId);
  }

  async registrarPago(
    empresaId: string,
    dto: RegistrarPagoSaasDto,
    actor: string | null,
  ) {
    const hoy = hoyAR();
    if (dto.fecha > hoy)
      throw new BadRequestException('La fecha del pago no puede ser futura.');
    await this.enCuenta(empresaId, (m, cuenta) =>
      this.asentarPago(m, cuenta, dto, actor),
    );
    return this.detalle(empresaId);
  }

  /**
   * Un pago que MercadoPago confirmó (débito automático o pago con MercadoPago). Llega por el
   * aviso, por la verificación al volver de pagar o por la revisión diaria, a veces más de uno a
   * la vez: se asienta una sola vez por id de pago (y el índice único es la última red). Se
   * registra lo que MercadoPago dice que entró, no lo que se pidió. Devuelve si lo asentó.
   */
  async acreditarPagoMercadoPago(
    empresaId: string,
    pago: { id: string; monto: number; fecha: string; debito: boolean },
  ) {
    let asentado = false;
    await this.enCuenta(empresaId, async (m, cuenta) => {
      const ya = await m
        .getRepository(FacturaSaas)
        .existsBy({ medio: 'MERCADOPAGO', referencia: pago.id });
      if (ya) return;
      const hoy = hoyAR();
      // Un pago de MercadoPago cubre un período: el de la factura que debía o, si se adelantó, el
      // de su cuenta (un débito trimestral cobra 3 meses).
      const pendiente = await m
        .getRepository(FacturaSaas)
        .findOneBy({ empresaId, estado: 'PENDIENTE' });
      await this.asentarPago(
        m,
        cuenta,
        {
          meses: pendiente?.meses ?? Number(cuenta.periodoMeses),
          importe: pago.monto,
          medio: 'MERCADOPAGO',
          fecha: pago.fecha > hoy ? hoy : pago.fecha,
          referencia: pago.id,
          nota: pago.debito ? 'Débito automático' : 'Pago con MercadoPago',
        },
        null,
      );
      asentado = true;
    });
    return asentado;
  }

  /** El débito automático de una empresa, tal como lo conoce la plataforma. */
  async datosDebito(empresaId: string) {
    const [fila] = await this.dataSource.query(
      `SELECT "debitoId", "debitoEstado", "debitoEmail", "debitoUrl", "debitoImporte"
       FROM suscripciones WHERE "empresaId" = $1`,
      [empresaId],
    );
    return {
      debitoId: (fila?.debitoId as string | null) ?? null,
      debitoEstado: (fila?.debitoEstado as DebitoEstado | null) ?? null,
      debitoEmail: (fila?.debitoEmail as string | null) ?? null,
      debitoUrl: (fila?.debitoUrl as string | null) ?? null,
      debitoImporte:
        fila?.debitoImporte == null ? null : Number(fila.debitoImporte),
    };
  }

  /** La orden del QR para pagar el plan que la empresa tiene abierta, si hay. */
  async ordenQr(empresaId: string) {
    const [fila] = await this.dataSource.query(
      'SELECT "qrOrdenId" FROM suscripciones WHERE "empresaId" = $1',
      [empresaId],
    );
    return (fila?.qrOrdenId as string | null) ?? null;
  }

  async guardarOrdenQr(empresaId: string, ordenId: string) {
    await this.dataSource.query(
      'UPDATE suscripciones SET "qrOrdenId" = $2 WHERE "empresaId" = $1',
      [empresaId, ordenId],
    );
  }

  /** Solo si sigue siendo esa: un QR nuevo pedido mientras tanto no se pierde. */
  async olvidarOrdenQr(empresaId: string, ordenId: string) {
    await this.dataSource.query(
      'UPDATE suscripciones SET "qrOrdenId" = NULL WHERE "empresaId" = $1 AND "qrOrdenId" = $2',
      [empresaId, ordenId],
    );
  }

  // ── Transferencia al alias de la plataforma (ver transferencia-plan.ts) ──────────────────────

  /** El pedido de transferencia abierto de la empresa, si hay. */
  async pedidoTransferencia(empresaId: string): Promise<PedidoGuardado | null> {
    const [fila] = await this.dataSource.query(
      `SELECT "empresaId", ${CAMPOS_PEDIDO} FROM suscripciones
       WHERE "empresaId" = $1 AND "transferenciaImporte" IS NOT NULL`,
      [empresaId],
    );
    return fila ? aPedido(fila) : null;
  }

  /** Todos los pedidos abiertos (para buscar en MercadoPago una sola vez por todos). */
  async pedidosTransferenciaAbiertos(): Promise<PedidoGuardado[]> {
    const filas = await this.dataSource.query(
      `SELECT "empresaId", ${CAMPOS_PEDIDO} FROM suscripciones
       WHERE "transferenciaImporte" IS NOT NULL ORDER BY "transferenciaBuscarDesde"`,
    );
    return filas.map(aPedido);
  }

  /**
   * Los pedidos cerrados en la última semana (de una empresa o de todas). Sus importes no se le dan a
   * otro pedido (una transferencia tardía no puede pagarle el plan a otra empresa) y lo que entre por
   * ese importe se marca para que el super admin lo vea.
   */
  async pedidosTransferenciaCerrados(empresaId?: string): Promise<PedidoCerrado[]> {
    const filas = await this.dataSource.query(
      `SELECT s."empresaId", x AS pedido
       FROM suscripciones s, jsonb_array_elements(s."transferenciasCerradas") x
       WHERE (x->>'cerradoEl')::timestamptz > now() - interval '${DIAS_CERRADOS} days'
         AND ($1::uuid IS NULL OR s."empresaId" = $1)`,
      [empresaId ?? null],
    );
    return filas.map((f: any) => aCerrado(f.empresaId, f.pedido));
  }

  /**
   * Guarda un pedido nuevo si la empresa no tiene uno abierto (dos pestañas a la vez: queda el
   * primero y la segunda lo ve). Si retoma un pedido suyo cerrado, sale de los cerrados. El índice
   * único rechaza un importe que otra empresa acaba de tomar: quien llama elige otros centavos.
   * Devuelve si lo guardó.
   */
  async guardarPedidoTransferencia(
    empresaId: string,
    pedido: Omit<PedidoGuardado, 'empresaId' | 'estado' | 'operaciones'>,
  ) {
    const resultado = await this.dataSource.query(
      `UPDATE suscripciones SET "transferenciaImporte" = $2, "transferenciaBase" = $3,
         "transferenciaDesde" = $4, "transferenciaBuscarDesde" = $5, "transferenciaVence" = $6,
         "transferenciaEstado" = 'ESPERANDO', "transferenciaOperaciones" = NULL,
         "transferenciasCerradas" = (
           SELECT COALESCE(jsonb_agg(x), '[]'::jsonb) FROM jsonb_array_elements("transferenciasCerradas") x
           WHERE (x->>'importe')::numeric <> $2::numeric
         )
       WHERE "empresaId" = $1 AND "transferenciaImporte" IS NULL
       RETURNING "empresaId"`,
      [empresaId, pedido.importe.toFixed(2), pedido.base, pedido.desde, pedido.buscarDesde, pedido.vence],
    );
    return filasAfectadas(resultado) > 0;
  }

  /** Renueva el vencimiento de un pedido que sigue esperando (mismos centavos). */
  async renovarPedidoTransferencia(empresaId: string, importe: number, vence: Date) {
    await this.dataSource.query(
      `UPDATE suscripciones SET "transferenciaVence" = $3
       WHERE "empresaId" = $1 AND "transferenciaImporte" = $2 AND "transferenciaEstado" = 'ESPERANDO'`,
      [empresaId, importe.toFixed(2), vence],
    );
  }

  /** Solo si sigue siendo ese pedido: uno nuevo pedido mientras tanto no se toca. */
  async revisionPedidoTransferencia(empresaId: string, importe: number, operaciones: string[]) {
    await this.dataSource.query(
      `UPDATE suscripciones SET "transferenciaEstado" = 'REVISION', "transferenciaOperaciones" = $3::jsonb
       WHERE "empresaId" = $1 AND "transferenciaImporte" = $2`,
      [empresaId, importe.toFixed(2), JSON.stringify(operaciones)],
    );
  }

  /**
   * Cierra el pedido (queda en los cerrados de la semana). Solo si sigue siendo ese importe y, salvo
   * `incluyeRevision`, si sigue esperando: uno que otra revisión acaba de pasar a REVISION no se
   * borra. Devuelve si lo cerró.
   */
  async cerrarPedidoTransferencia(
    empresaId: string,
    importe: number,
    motivo: MotivoCierrePedido,
    incluyeRevision = false,
  ) {
    const resultado = await this.dataSource.query(
      `${CERRAR_PEDIDO} AND "transferenciaImporte" = $4
         AND ($5::boolean OR "transferenciaEstado" = 'ESPERANDO')
       RETURNING "empresaId"`,
      [empresaId, motivo, null, importe.toFixed(2), incluyeRevision],
    );
    return filasAfectadas(resultado) > 0;
  }

  /** Una transferencia que entró por el importe de un pedido ya cerrado: la ve el super admin. */
  async marcarTransferenciaSinPedido(empresaId: string, importe: number, operacion: string) {
    await this.dataSource.query(
      `UPDATE suscripciones SET "transferenciasCerradas" = (
         SELECT COALESCE(jsonb_agg(
           CASE WHEN (x->>'importe')::numeric = $2::numeric AND NOT (COALESCE(x->'sinPedido', '[]'::jsonb) ? $3)
             THEN jsonb_set(x, '{sinPedido}', COALESCE(x->'sinPedido', '[]'::jsonb) || to_jsonb($3::text))
             ELSE x END), '[]'::jsonb)
         FROM jsonb_array_elements("transferenciasCerradas") x)
       WHERE "empresaId" = $1`,
      [empresaId, importe.toFixed(2), operacion],
    );
  }

  /** El super admin descarta un pedido (en revisión, la transferencia no era de esta empresa). */
  async descartarTransferencia(empresaId: string, actor: string | null) {
    await this.enCuenta(empresaId, async (m) => {
      const resultado = await m.query(`${CERRAR_PEDIDO} RETURNING "empresaId"`, [
        empresaId,
        'DESCARTADA',
        null,
      ]);
      if (filasAfectadas(resultado) > 0)
        await this.auditar(m, empresaId, actor, 'SUSCRIPCION_TRANSFERENCIA_DESCARTADA', {});
    });
    return this.detalle(empresaId);
  }

  /** De estas operaciones de MercadoPago, las que ya pagaron una factura. */
  async transferenciasUsadas(operaciones: string[]) {
    if (!operaciones.length) return new Set<string>();
    const filas = await this.dataSource.query(
      `SELECT referencia FROM facturas_saas WHERE medio = 'TRANSFERENCIA' AND referencia = ANY($1)`,
      [operaciones.map((o) => `mp:${o}`)],
    );
    return new Set<string>(filas.map((f: any) => String(f.referencia).slice(3)));
  }

  /**
   * La transferencia que coincidió con el pedido: se asienta una sola vez por operación (y el índice
   * único es la última red). Con la cuenta bloqueada se vuelve a mirar que el pedido siga abierto,
   * esperando, por ese importe, y que lo que debe siga siendo lo del pedido: si cambió (otra factura,
   * otro plan), no se asienta y devuelve 'DISTINTO' para que pase a revisión.
   */
  async acreditarTransferencia(
    empresaId: string,
    pago: { operacionId: string; importe: number; fecha: string },
  ): Promise<'ASENTADA' | 'DISTINTO' | 'NADA'> {
    let resultado: 'ASENTADA' | 'DISTINTO' | 'NADA' = 'NADA';
    const referencia = `mp:${pago.operacionId}`;
    await this.enCuenta(empresaId, async (m, cuenta) => {
      const [fila] = await m.query(
        `SELECT "empresaId", ${CAMPOS_PEDIDO} FROM suscripciones WHERE "empresaId" = $1`,
        [empresaId],
      );
      const pedido = fila?.importe != null ? aPedido(fila) : null;
      if (
        !pedido ||
        pedido.estado !== 'ESPERANDO' ||
        Math.abs(pedido.importe - pago.importe) >= 0.005
      )
        return;
      const ya = await m
        .getRepository(FacturaSaas)
        .existsBy({ medio: 'TRANSFERENCIA', referencia });
      if (ya) return;
      const pendiente = await m
        .getRepository(FacturaSaas)
        .findOneBy({ empresaId, estado: 'PENDIENTE' });
      if (
        pendiente &&
        (pendiente.desde !== pedido.desde || Number(pendiente.importe) !== pedido.base)
      ) {
        resultado = 'DISTINTO';
        return;
      }
      const hoy = hoyAR();
      await this.asentarPago(
        m,
        cuenta,
        {
          meses: pendiente?.meses ?? Number(cuenta.periodoMeses),
          // Lo que debía: los centavos solo identifican la transferencia.
          importe: pedido.base,
          medio: 'TRANSFERENCIA',
          fecha: pago.fecha > hoy ? hoy : pago.fecha,
          referencia,
          nota: `Transferencia al alias verificada en MercadoPago (${pesos(pedido.importe)})`,
        },
        null,
      );
      resultado = 'ASENTADA';
    });
    return resultado;
  }

  /** De qué empresa es una suscripción de MercadoPago (para los avisos). */
  async empresaDeDebito(debitoId: string) {
    const [fila] = await this.dataSource.query(
      'SELECT "empresaId" FROM suscripciones WHERE "debitoId" = $1',
      [debitoId],
    );
    return (fila?.empresaId as string | undefined) ?? null;
  }

  /**
   * Guarda lo que cambió del débito automático. Activarlo o darlo de baja queda en el historial;
   * los cambios de estado que informa MercadoPago, también.
   */
  async guardarDebito(
    empresaId: string,
    cambios: Partial<
      Pick<
        Suscripcion,
        | 'debitoId'
        | 'debitoEstado'
        | 'debitoEmail'
        | 'debitoUrl'
        | 'debitoImporte'
      >
    >,
    actor: string | null,
  ) {
    await this.enCuenta(empresaId, async (m, cuenta) => {
      await m.getRepository(Suscripcion).update({ empresaId }, cambios);
      if (
        cambios.debitoEstado &&
        cambios.debitoEstado !== cuenta.debitoEstado
      ) {
        await this.auditar(m, empresaId, actor, 'SUSCRIPCION_DEBITO', {
          estado: cambios.debitoEstado,
          email: cambios.debitoEmail ?? cuenta.debitoEmail,
        });
        // Con el débito autorizado la gracia es más larga: si la cuenta estaba cortada y ahora
        // entra en la gracia nueva, vuelve.
        await this.reactivarSiCorresponde(
          m,
          { ...cuenta, conDebito: cambios.debitoEstado === 'authorized' },
          actor,
        );
      }
    });
  }

  /** Las cuentas a las que vale la pena preguntarle a MercadoPago por pagos. */
  async cuentasParaConciliar() {
    const filas = await this.dataSource.query(
      `SELECT s."empresaId" FROM suscripciones s JOIN empresas e ON e.id = s."empresaId"
       WHERE e.estado <> 'BAJA' AND (
         s."debitoEstado" IN ('pending', 'authorized')
         OR s."qrOrdenId" IS NOT NULL
         OR EXISTS (SELECT 1 FROM facturas_saas f WHERE f."empresaId" = s."empresaId" AND f.estado = 'PENDIENTE')
       )`,
    );
    return filas.map((f: any) => f.empresaId as string);
  }

  /**
   * Asienta un pago: paga la factura pendiente si la hay (es la que la empresa vio en su panel)
   * o crea una, corre el vencimiento y reactiva una cuenta cortada por falta de pago.
   */
  private async asentarPago(
    m: EntityManager,
    cuenta: FilaCuenta,
    dto: RegistrarPagoSaasDto,
    actor: string | null,
  ) {
    const empresaId = cuenta.empresaId;
    const periodo = periodoDelPago(cuenta, dto.meses, hoyAR());
    // El primer pago es un solo tramo hasta fin de mes, con importe proporcional o mensualidad
    // entera, aunque pague trimestral: los períodos enteros arrancan el día 1.
    const primerPago = !cuenta.pagadoHasta && !!cuenta.pruebaHasta;
    const meses = primerPago ? 1 : dto.meses;
    const repo = m.getRepository(FacturaSaas);
    const pendiente = await repo.findOneBy({
      empresaId,
      estado: 'PENDIENTE',
    });
    const factura = repo.create({
      ...(pendiente ?? {}),
      empresaId,
      desde: periodo.desde,
      hasta: periodo.hasta,
      meses,
      importe: dto.importe,
      // El de la factura que paga o, si paga su período, el de su cuenta. Es informativo: lo que
      // vale es el importe que entró.
      descuento:
        pendiente?.descuento ??
        (primerPago || dto.meses === Number(cuenta.periodoMeses)
          ? Number(cuenta.periodoDescuento)
          : 0),
      detalle: await this.lineasDeFactura(m, empresaId),
      estado: 'PAGADA' as const,
      pagadaEl: dto.fecha,
      medio: dto.medio,
      referencia: dto.referencia || null,
      nota: dto.nota || null,
      registradaPor: actor,
      pagadoHastaAnterior: cuenta.pagadoHasta,
    });
    await repo.save(factura);
    // Los días de gracia duran hasta que paga: no quedan de margen para el período siguiente.
    await m
      .getRepository(Suscripcion)
      .update(
        { empresaId },
        { pagadoHasta: periodo.hasta, prorrogaHasta: null },
      );
    // Cualquier pago cierra el pedido de transferencia que estuviera abierto: ya no debe ese
    // importe. Queda en los cerrados de la semana: si igual llega una transferencia por ese importe,
    // la revisión la marca para el super admin (la empresa pudo haber pagado dos veces).
    const porTransferencia =
      dto.medio === 'TRANSFERENCIA' && !!dto.referencia?.startsWith('mp:');
    await m.query(CERRAR_PEDIDO, [
      empresaId,
      porTransferencia ? 'PAGADA' : 'OTRO_PAGO',
      porTransferencia ? dto.referencia!.slice(3) : null,
    ]);
    await this.reactivarSiCorresponde(
      m,
      { ...cuenta, pagadoHasta: periodo.hasta, prorrogaHasta: null },
      actor,
    );
    await this.auditar(m, empresaId, actor, 'SUSCRIPCION_PAGO', {
      importe: dto.importe,
      medio: dto.medio,
      meses,
      desde: periodo.desde,
      hasta: periodo.hasta,
      ...(!actor &&
      (dto.medio === 'MERCADOPAGO' || dto.referencia?.startsWith('mp:'))
        ? { automatico: true }
        : {}),
    });
  }

  /**
   * Solo el último pago: es el único cuyo efecto se puede deshacer limpio (el vencimiento vuelve
   * a donde estaba). Si la cuenta queda vencida, la tarea diaria la suspende como a cualquiera.
   */
  async anularPago(
    empresaId: string,
    facturaId: string,
    motivo: string,
    actor: string | null,
  ) {
    await this.enCuenta(empresaId, async (m, cuenta) => {
      const repo = m.getRepository(FacturaSaas);
      const factura = await repo.findOneBy({ id: facturaId, empresaId });
      if (!factura) throw new NotFoundException('Pago no encontrado.');
      if (factura.estado !== 'PAGADA')
        throw new BadRequestException(
          'Solo se puede anular un pago registrado.',
        );
      if (factura.hasta !== cuenta.pagadoHasta)
        throw new BadRequestException({
          code: 'SOLO_ULTIMO_PAGO',
          message:
            'Solo se puede anular el último pago registrado. Anulá primero los posteriores.',
        });
      await repo.update(
        { id: factura.id },
        {
          estado: 'ANULADA',
          motivoAnulacion: motivo,
          anuladaEl: new Date(),
          anuladaPor: actor,
        },
      );
      await m
        .getRepository(Suscripcion)
        .update({ empresaId }, { pagadoHasta: factura.pagadoHastaAnterior });
      await this.sincronizarPendiente(m, {
        ...cuenta,
        pagadoHasta: factura.pagadoHastaAnterior,
      });
      await this.auditar(m, empresaId, actor, 'SUSCRIPCION_PAGO_ANULADO', {
        importe: factura.importe,
        desde: factura.desde,
        hasta: factura.hasta,
        motivo,
      });
    });
    return this.detalle(empresaId);
  }

  /** Lo llama el panel después de suspender, reactivar o dar de baja a mano. */
  async cambioManualDeEstado(empresaId: string, estado: EmpresaEstado) {
    await this.dataSource.query(
      `INSERT INTO suscripciones ("empresaId") VALUES ($1) ON CONFLICT ("empresaId") DO NOTHING`,
      [empresaId],
    );
    await this.dataSource
      .getRepository(Suscripcion)
      .update(
        { empresaId },
        estado === 'ACTIVA'
          ? { motivoSuspension: null, suspendidaEl: null }
          : { motivoSuspension: 'MANUAL', suspendidaEl: new Date() },
      );
  }

  async editarPlan(id: string, dto: EditarPlanDto) {
    const repo = this.dataSource.getRepository(Plan);
    const plan = await repo.findOneBy({ id });
    if (!plan) throw new NotFoundException('Plan no encontrado.');
    await repo.save(repo.merge(plan, dto));
    return this.planes();
  }

  // ─── Tarea diaria ───────────────────────────────────────────────────────

  /**
   * Emite la factura del período que empieza (el día en que vence), suspende lo que lleva más de
   * DIAS_DE_GRACIA de atraso y da de baja lo que lleva mucho suspendido por falta de pago. Es
   * idempotente: correrla dos veces el mismo día no hace nada la segunda, y dos instancias a la
   * vez se ordenan por el lock.
   */
  async revisarVencimientos(hoy = hoyAR(), opciones: { simular?: boolean } = {}) {
    // Con `simular` corre exactamente lo mismo dentro de la transacción y la deshace al final: así
    // el super admin ve qué va a suspender, dar de baja y facturar con las mismas reglas, antes
    // de confirmar. Las empresas van con su nombre para mostrarlo.
    const resultado = {
      suspendidas: 0,
      bajas: 0,
      facturas: 0,
      empresas: { suspende: [] as string[], baja: [] as string[], factura: [] as string[] },
    };
    try {
    await this.dataSource.transaction(async (m) => {
      const [{ tomado }] = await m.query(
        `SELECT pg_try_advisory_xact_lock(hashtext('suscripciones:revision')) AS tomado`,
      );
      if (!tomado) return;
      await m.query(
        `INSERT INTO suscripciones ("empresaId") SELECT id FROM empresas ON CONFLICT ("empresaId") DO NOTHING`,
      );
      const cuentas: (FilaCuenta & { empresaNombre: string })[] = await m.query(
        `SELECT s."empresaId", e.nombre AS "empresaNombre", ${CAMPOS_CUENTA}
         FROM suscripciones s JOIN empresas e ON e.id = s."empresaId"
         FOR UPDATE OF s`,
      );
      const limiteBaja = Date.now() - DIAS_HASTA_BAJA * 24 * 60 * 60 * 1000;
      for (const cuenta of cuentas) {
        if (await this.sincronizarPendiente(m, cuenta, hoy)) {
          resultado.facturas++;
          resultado.empresas.factura.push(cuenta.empresaNombre);
        }
        const situacion = situacionDeCuenta(cuenta, hoy);
        if (cuenta.empresaEstado === 'ACTIVA' && situacion.debeSuspenderse) {
          await m.query(
            `UPDATE empresas SET estado = 'SUSPENDIDA', "updatedAt" = now() WHERE id = $1`,
            [cuenta.empresaId],
          );
          await m
            .getRepository(Suscripcion)
            .update(
              { empresaId: cuenta.empresaId },
              { motivoSuspension: 'FALTA_DE_PAGO', suspendidaEl: new Date() },
            );
          await this.auditar(m, cuenta.empresaId, null, 'EMPRESA_SUSPENDIDA', {
            motivo: 'FALTA_DE_PAGO',
            vencio: situacion.proximoVencimiento,
            diasDeAtraso: situacion.diasDeAtraso,
          });
          resultado.suspendidas++;
          resultado.empresas.suspende.push(cuenta.empresaNombre);
        } else if (
          cuenta.empresaEstado === 'SUSPENDIDA' &&
          cuenta.motivoSuspension === 'FALTA_DE_PAGO' &&
          cuenta.suspendidaEl &&
          new Date(cuenta.suspendidaEl).getTime() < limiteBaja
        ) {
          await m.query(
            `UPDATE empresas SET estado = 'BAJA', "updatedAt" = now() WHERE id = $1`,
            [cuenta.empresaId],
          );
          await this.auditar(m, cuenta.empresaId, null, 'EMPRESA_BAJA', {
            motivo: 'FALTA_DE_PAGO',
            dias: DIAS_HASTA_BAJA,
          });
          resultado.bajas++;
          resultado.empresas.baja.push(cuenta.empresaNombre);
        }
      }
      if (opciones.simular) throw new SimulacionTerminada();
    });
    } catch (error) {
      if (!(error instanceof SimulacionTerminada)) throw error;
      return resultado;
    }
    if (resultado.suspendidas || resultado.bajas || resultado.facturas)
      this.logger.log(
        `Revisión de cuentas: ${resultado.suspendidas} suspendidas, ${resultado.bajas} bajas, ${resultado.facturas} facturas emitidas.`,
      );
    return resultado;
  }

  // ─── Internos ───────────────────────────────────────────────────────────

  /** Bloquea la cuenta de la empresa (creándola si falta) y corre `fn` en esa transacción. */
  private async enCuenta(
    empresaId: string,
    fn: (m: EntityManager, cuenta: FilaCuenta) => Promise<void>,
  ) {
    await this.dataSource.transaction(async (m) => {
      const [empresa] = await m.query('SELECT id FROM empresas WHERE id = $1', [
        empresaId,
      ]);
      if (!empresa) throw new NotFoundException('Empresa no encontrada.');
      await m.query(
        `INSERT INTO suscripciones ("empresaId", alta)
         SELECT id, ((e."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE '${ZONA}')::date
         FROM empresas e WHERE e.id = $1
         ON CONFLICT ("empresaId") DO NOTHING`,
        [empresaId],
      );
      const [cuenta] = await m.query(
        `SELECT s."empresaId", ${CAMPOS_CUENTA}
         FROM suscripciones s JOIN empresas e ON e.id = s."empresaId"
         WHERE s."empresaId" = $1
         FOR UPDATE OF s`,
        [empresaId],
      );
      await fn(m, cuenta);
    });
  }

  /** La primera playa de la empresa que tuvo plan: la única que paga precio de lista. */
  private async playaPrincipal(m: EntityManager, empresaId: string) {
    const [fila] = await m.query(
      `SELECT "playaId" FROM suscripcion_playas WHERE "empresaId" = $1
       ORDER BY "createdAt", id LIMIT 1`,
      [empresaId],
    );
    return (fila?.playaId as string | undefined) ?? null;
  }

  /**
   * Una cuenta cortada por falta de pago vuelve sola cuando deja de estar vencida (pagó, se le
   * dieron días extra, se le corrió el alta). Una suspensión manual no: esa la levanta una persona.
   */
  private async reactivarSiCorresponde(
    m: EntityManager,
    cuenta: FilaCuenta,
    actor: string | null,
  ) {
    if (!cortadaPorFaltaDePago(cuenta)) return;
    const situacion = situacionDeCuenta({ ...cuenta, empresaEstado: 'ACTIVA' });
    if (situacion.debeSuspenderse) return;
    await m.query(
      `UPDATE empresas SET estado = 'ACTIVA', "updatedAt" = now() WHERE id = $1`,
      [cuenta.empresaId],
    );
    await m
      .getRepository(Suscripcion)
      .update(
        { empresaId: cuenta.empresaId },
        { motivoSuspension: null, suspendidaEl: null },
      );
    await this.auditar(m, cuenta.empresaId, actor, 'EMPRESA_REACTIVADA', {
      motivo: 'REGULARIZADA',
    });
  }

  private async lineasDeFactura(
    m: EntityManager,
    empresaId: string,
  ): Promise<LineaFactura[]> {
    const filas = await m.query(
      `SELECT sp."playaId", pl.nombre AS playa, sp."planId", p.nombre AS plan, sp.precio
       FROM suscripcion_playas sp
       JOIN planes p ON p.id = sp."planId"
       JOIN playas pl ON pl.id = sp."playaId"
       WHERE sp."empresaId" = $1 ORDER BY pl.nombre, pl.id`,
      [empresaId],
    );
    return filas.map((f: any) => ({ ...f, precio: Number(f.precio) }));
  }

  /**
   * Mantiene la factura pendiente igual a la cuenta. Se emite el día en que empieza el período
   * (al terminar la prueba o lo pagado), con ese día como vencimiento; mientras no se pague, su
   * importe sigue al plan y su período a las fechas de la cuenta. Si ya no corresponde
   * (bonificada, sin plan, se le dieron días de prueba) se anula con el motivo.
   *
   * El período no se corre aunque la cuenta esté cortada: la factura tiene que seguir diciendo
   * desde cuándo debe. Recién al pagar se decide desde qué día cubre (periodoDelPago).
   *
   * Devuelve si emitió una factura nueva.
   */
  private async sincronizarPendiente(
    m: EntityManager,
    cuenta: FilaCuenta,
    hoy = hoyAR(),
  ) {
    const repo = m.getRepository(FacturaSaas);
    const pendiente = await repo.findOneBy({
      empresaId: cuenta.empresaId,
      estado: 'PENDIENTE',
    });
    const detalle = await this.lineasDeFactura(m, cuenta.empresaId);
    // Un período entero por factura (tres meses con su descuento si paga trimestral), salvo el
    // primer pago: hasta fin de mes, proporcional o mensualidad entera, como un solo tramo.
    const descuento = Number(cuenta.periodoDescuento ?? 0);
    const periodo = proximoPeriodo(cuenta, Number(cuenta.periodoMeses ?? 1));
    const meses =
      !cuenta.pagadoHasta && cuenta.pruebaHasta
        ? 1
        : Number(cuenta.periodoMeses ?? 1);
    const importe = periodo
      ? importeDeFactura(
          periodo,
          detalle.reduce((n, l) => n + l.precio, 0),
          meses,
          descuento,
        )
      : 0;
    const corresponde =
      correspondeFactura(cuenta, hoy) && importe > 0 && !!periodo;
    if (!corresponde || !periodo) {
      if (pendiente)
        await repo.update(
          { id: pendiente.id },
          {
            estado: 'ANULADA',
            motivoAnulacion: 'Se recalculó la cuenta antes del vencimiento.',
            anuladaEl: new Date(),
          },
        );
      return false;
    }
    if (pendiente) {
      await repo.update(
        { id: pendiente.id },
        {
          desde: periodo.desde,
          hasta: periodo.hasta,
          importe,
          detalle,
          meses,
          descuento,
        },
      );
      return false;
    }
    await repo.save(
      repo.create({
        empresaId: cuenta.empresaId,
        desde: periodo.desde,
        hasta: periodo.hasta,
        meses,
        descuento,
        importe,
        detalle,
        estado: 'PENDIENTE',
      }),
    );
    return true;
  }

  private async auditar(
    m: EntityManager,
    empresaId: string,
    usuarioId: string | null,
    accion: string,
    detalle: Record<string, unknown>,
    playaId: string | null = null,
  ) {
    await m.getRepository(AuditLog).insert({
      empresaId,
      usuarioId,
      playaId,
      accion,
      entidad: 'cuenta',
      entidadId: empresaId,
      detalle,
    });
  }
}

// ── Pedido de transferencia al alias ─────────────────────────────────────────────────────────────

export type PedidoGuardado = {
  empresaId: string;
  importe: number;
  base: number;
  desde: string;
  buscarDesde: Date;
  vence: Date;
  estado: 'ESPERANDO' | 'REVISION';
  operaciones: string[];
};

const CAMPOS_PEDIDO = `"transferenciaImporte" AS importe, "transferenciaBase" AS base,
  "transferenciaDesde"::text AS desde, "transferenciaBuscarDesde" AS "buscarDesde",
  "transferenciaVence" AS vence, "transferenciaEstado" AS estado,
  "transferenciaOperaciones" AS operaciones`;

// Cuánto queda un pedido cerrado en `transferenciasCerradas`: sus centavos no se le dan a otro
// pedido y lo que entre por ese importe se marca.
const DIAS_CERRADOS = 7;

export type MotivoCierrePedido =
  | 'PAGADA'
  | 'OTRO_PAGO'
  | 'CANCELADA'
  | 'VENCIDA'
  | 'REEMPLAZADA'
  | 'DESCARTADA';

export type PedidoCerrado = {
  empresaId: string;
  importe: number;
  base: number;
  desde: string;
  buscarDesde: Date;
  cerradoEl: Date;
  motivo: MotivoCierrePedido;
  // La operación que lo pagó (si fue por transferencia): no se marca como sin pedido.
  operacion: string | null;
  // Transferencias por ese importe que entraron con el pedido ya cerrado.
  sinPedido: string[];
};

// Cierra el pedido abierto de la empresa ($1) dejándolo en los cerrados de la semana con su motivo
// ($2) y la operación que lo pagó ($3). Quien lo usa puede agregar condiciones al WHERE.
const CERRAR_PEDIDO = `UPDATE suscripciones SET
  "transferenciasCerradas" = (
    SELECT COALESCE(jsonb_agg(x), '[]'::jsonb) FROM jsonb_array_elements("transferenciasCerradas") x
    WHERE (x->>'cerradoEl')::timestamptz > now() - interval '${DIAS_CERRADOS} days'
  ) || jsonb_build_array(jsonb_build_object(
    'importe', "transferenciaImporte", 'base', "transferenciaBase", 'desde', "transferenciaDesde",
    'buscarDesde', "transferenciaBuscarDesde", 'cerradoEl', now(), 'motivo', $2::text,
    'operacion', $3::text, 'operaciones', COALESCE("transferenciaOperaciones", '[]'::jsonb))),
  "transferenciaImporte" = NULL, "transferenciaBase" = NULL, "transferenciaDesde" = NULL,
  "transferenciaBuscarDesde" = NULL, "transferenciaVence" = NULL, "transferenciaEstado" = NULL,
  "transferenciaOperaciones" = NULL
WHERE "empresaId" = $1 AND "transferenciaImporte" IS NOT NULL`;

function aCerrado(empresaId: string, x: any): PedidoCerrado {
  return {
    empresaId,
    importe: Number(x?.importe),
    base: Number(x?.base),
    desde: String(x?.desde ?? ''),
    buscarDesde: new Date(x?.buscarDesde),
    cerradoEl: new Date(x?.cerradoEl),
    motivo: x?.motivo,
    operacion: x?.operacion ?? null,
    sinPedido: Array.isArray(x?.sinPedido) ? x.sinPedido.map(String) : [],
  };
}

// TypeORM devuelve [filas, cantidad] para UPDATE … RETURNING en PostgreSQL.
function filasAfectadas(resultado: any): number {
  if (Array.isArray(resultado) && Array.isArray(resultado[0])) return resultado[0].length;
  if (Array.isArray(resultado) && typeof resultado[1] === 'number') return resultado[1];
  return Array.isArray(resultado) ? resultado.length : 0;
}

function aPedido(f: any): PedidoGuardado {
  return {
    empresaId: f.empresaId,
    importe: Number(f.importe),
    base: Number(f.base),
    desde: f.desde,
    buscarDesde: new Date(f.buscarDesde),
    vence: new Date(f.vence),
    estado: f.estado === 'REVISION' ? 'REVISION' : 'ESPERANDO',
    operaciones: Array.isArray(f.operaciones) ? f.operaciones.map(String) : [],
  };
}

const pesos = (n: number) =>
  `$${n.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
