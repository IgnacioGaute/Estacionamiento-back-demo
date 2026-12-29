import { BadRequestException, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { publishAutomaticNote } from 'src/notes/automatic-note';
import { TenancyService } from 'src/tenancy/tenancy.service';
import type { AvisoPlataformaDto } from './dto/notificaciones.dto';
import { NotificacionesService } from './notificaciones.service';

const POR_PAGINA = 20;
type Destino = { empresaId: string; empresa: string; playaId: string | null };

/**
 * Lo que el super admin les escribe a las empresas. Cada playa recibe su copia en Avisos (la ve la
 * administración, no el operador) y a cada administrador que activó las notificaciones le llega una
 * sola, aunque tenga varias playas. Corre sin tenantContext, con el rol dueño: SuperAdminGuard ya
 * comprobó quién es.
 */
@Injectable()
export class AvisosPlataformaService {
  constructor(
    private readonly ds: DataSource,
    private readonly notificaciones: NotificacionesService,
    private readonly tenancy: TenancyService,
  ) {}

  async enviar(dto: AvisoPlataformaDto, autorId: string) {
    const paraTodas = dto.paraTodas === true;
    if (paraTodas === !!dto.empresaIds?.length)
      throw new BadRequestException({ code: 'DESTINO_REQUERIDO', message: 'Elegí a qué empresas mandarlo, o a todas.' });
    const titulo = dto.titulo.trim();
    const mensaje = dto.mensaje.trim();

    const resultado = await this.ds.transaction(async (m) => {
      // Una empresa dada de baja no entra al sistema: no lo leería nadie.
      const filas: Destino[] = await m.query(
        `SELECT e.id AS "empresaId", e.nombre AS empresa, p.id AS "playaId"
         FROM empresas e LEFT JOIN playas p ON p."empresaId" = e.id
         WHERE e.estado IN ('ACTIVA', 'SUSPENDIDA') AND ($1::uuid[] IS NULL OR e.id = ANY($1::uuid[]))
         ORDER BY e.nombre, p.nombre`,
        [paraTodas ? null : dto.empresaIds],
      );
      const conPlaya = filas.filter((f): f is Destino & { playaId: string } => !!f.playaId);
      // Avisos es de cada playa: sin ninguna no hay dónde dejarlo.
      const sinPlaya = filas.filter((f) => !f.playaId).map((f) => f.empresa);
      if (!conPlaya.length)
        throw new BadRequestException({ code: 'SIN_DESTINATARIOS', message: 'Ninguna de esas empresas tiene una playa donde recibir el aviso.' });
      const [nuevo] = await m.query(
        `INSERT INTO avisos_plataforma (id, titulo, mensaje, "paraTodas", "autorId") VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id) DO NOTHING RETURNING id`,
        [dto.id, titulo, mensaje, paraTodas, autorId],
      );
      if (!nuevo) return { repetido: true, empresas: [] as (Destino & { playaId: string })[], sinPlaya };
      for (const d of conPlaya)
        await publishAutomaticNote(m, {
          sourceKey: `plataforma:${dto.id}:${d.playaId}`, origin: 'Aviso de la plataforma', sourceType: 'PLATAFORMA', sourceId: dto.id,
          context: titulo, description: mensaje, sinAutor: true, soloAdmin: true, unica: true,
          destino: { empresaId: d.empresaId, playaId: d.playaId, userId: '', role: 'ADMIN' },
        });
      // A quien lo escribió no le queda pendiente si después entra a esa playa.
      await m.query(`UPDATE notes SET "readBy" = ARRAY[$2::uuid] WHERE "sourceType" = 'PLATAFORMA' AND "sourceId" = $1`, [dto.id, autorId]);
      const empresas = [...new Map(conPlaya.map((d) => [d.empresaId, d])).values()];
      return { repetido: false, empresas, sinPlaya };
    });

    if (!resultado.repetido)
      await Promise.all(resultado.empresas.map(async (e) => {
        await this.tenancy.registrarAuditoria({ empresaId: e.empresaId, usuarioId: autorId, accion: 'AVISO_ENVIADO', entidad: titulo, entidadId: dto.id });
        await this.notificaciones.aLosAdministradores(e.empresaId, {
          titulo, cuerpo: mensaje.length > 160 ? `${mensaje.slice(0, 157)}…` : mensaje,
          ruta: '/notes', playaId: e.playaId, etiqueta: `plataforma:${dto.id}`,
        });
      }));
    return { id: dto.id, repetido: resultado.repetido, empresas: resultado.empresas.length, sinPlaya: resultado.sinPlaya };
  }

  /** Lo enviado, con cuántos administradores de cada empresa ya lo leyeron. */
  async listar(pagina = 1) {
    const page = Number.isInteger(pagina) && pagina > 0 ? pagina : 1;
    const [data, [{ total }]] = await Promise.all([
      this.ds.query(
        `SELECT a.id, a.titulo, a.mensaje, a."paraTodas", a."createdAt",
           COALESCE((SELECT json_agg(json_build_object('id', e.id, 'nombre', e.nombre,
               'administradores', (SELECT count(*)::int FROM users u WHERE u."empresaId" = e.id AND u.role = 'ADMIN' AND u."deletedAt" IS NULL),
               'leyeron', (SELECT count(*)::int FROM users u WHERE u."empresaId" = e.id AND u.role = 'ADMIN' AND u."deletedAt" IS NULL
                 AND EXISTS (SELECT 1 FROM notes n JOIN playas p ON p.id = n."playaId"
                   WHERE n."sourceType" = 'PLATAFORMA' AND n."sourceId" = a.id AND p."empresaId" = e.id AND u.id = ANY(n."readBy")))
             ) ORDER BY e.nombre)
             FROM empresas e WHERE EXISTS (SELECT 1 FROM notes n JOIN playas p ON p.id = n."playaId"
               WHERE n."sourceType" = 'PLATAFORMA' AND n."sourceId" = a.id AND p."empresaId" = e.id)), '[]') AS empresas
         FROM avisos_plataforma a ORDER BY a."createdAt" DESC, a.id LIMIT $1 OFFSET $2`,
        [POR_PAGINA, (page - 1) * POR_PAGINA],
      ),
      this.ds.query('SELECT count(*)::int AS total FROM avisos_plataforma'),
    ]);
    return { data, meta: { totalItems: total, currentPage: page, itemsPerPage: POR_PAGINA, totalPages: Math.ceil(total / POR_PAGINA) } };
  }
}
