import { BadRequestException, Injectable, Logger, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import * as webpush from 'web-push';
import { tenantContext } from 'src/tenancy/tenant-context';
import { AvisoDePlaya, conectarAvisosPlataforma } from './avisar-plataforma';
import type { AperturaDto, DispositivoPushDto } from './dto/notificaciones.dto';

export type NotificacionPush = {
  titulo: string;
  cuerpo: string;
  // Pantalla que se abre al tocarla y, si es de una playa, en cuál.
  ruta: string;
  playaId?: string;
  // Dos con la misma etiqueta se reemplazan en el celular en vez de apilarse.
  etiqueta: string;
};

type Dispositivo = { id: string; endpoint: string; p256dh: string; auth: string };

const DISPOSITIVOS_POR_PERSONA = 10;
const UN_DIA = 24 * 60 * 60;

// El servidor le va a hacer un pedido a esta dirección: solo se aceptan los servicios de
// notificaciones de los navegadores (Chrome y Android, Safari y iPhone, Firefox, Edge), por https.
// Así nadie registra como «celular» una dirección interna.
const SERVICIOS = [/^fcm\.googleapis\.com$/, /^jmt17\.google\.com$/, /\.push\.apple\.com$/, /\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/];
export function endpointValido(endpoint: string) {
  try {
    const url = new URL(endpoint);
    return url.protocol === 'https:' && !url.port && !url.username && !url.password && SERVICIOS.some((s) => s.test(url.hostname));
  } catch {
    return false;
  }
}

/**
 * Las notificaciones en el celular o la computadora (Web Push). Solo para administradores y super
 * admins: los operadores no llegan a estos endpoints y el envío vuelve a mirar el rol, así que
 * alguien que dejó de ser administrador deja de recibir. Nunca reemplaza al aviso: lo que se notifica
 * ya está publicado en Avisos, y si el envío falla el aviso sigue ahí.
 *
 * Los dispositivos son de la persona, no de una playa: se leen y escriben fuera del scope operativo
 * (parking_scoped no tiene permisos sobre la tabla), siempre por el usuario de la sesión.
 */
@Injectable()
export class NotificacionesService implements OnModuleInit {
  private readonly logger = new Logger(NotificacionesService.name);
  private readonly vapid: { subject: string; publicKey: string; privateKey: string } | null;

  constructor(private readonly ds: DataSource, config: ConfigService) {
    const publicKey = config.get<string>('VAPID_PUBLIC_KEY')?.trim();
    const privateKey = config.get<string>('VAPID_PRIVATE_KEY')?.trim();
    const subject = config.get<string>('VAPID_SUBJECT')?.trim() || config.get<string>('PLATAFORMA_URL_FRONT')?.trim() || '';
    this.vapid = publicKey && privateKey && /^(https:|mailto:)/.test(subject) ? { subject, publicKey, privateKey } : null;
    if (!this.vapid && (publicKey || privateKey))
      this.logger.warn('Notificaciones apagadas: hacen falta VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY y VAPID_SUBJECT (https: o mailto:).');
  }

  onModuleInit() {
    conectarAvisosPlataforma((aviso) => void this.aLaPlataforma(aviso), (aviso) => void this.dePlaya(aviso));
  }

  // Con lo que el navegador pide el permiso. null = apagadas en este servidor: la pantalla no ofrece
  // activarlas.
  clavePublica() {
    return this.vapid?.publicKey ?? null;
  }

  async registrar(usuarioId: string, dto: DispositivoPushDto) {
    if (!this.vapid)
      throw new ServiceUnavailableException({ code: 'NOTIFICACIONES_APAGADAS', message: 'Las notificaciones no están disponibles por ahora.' });
    if (!endpointValido(dto.endpoint))
      throw new BadRequestException({ code: 'DISPOSITIVO_INVALIDO', message: 'Este navegador no permite recibir notificaciones.' });
    await tenantContext.exit(() => this.ds.transaction(async (m) => {
      // El mismo navegador con otra cuenta pasa a ser de quien entró último.
      await m.query(
        `INSERT INTO dispositivos_push ("usuarioId", endpoint, p256dh, auth, "authVersion")
         SELECT id, $2, $3, $4, "authVersion" FROM users WHERE id = $1
         ON CONFLICT (endpoint) DO UPDATE SET "usuarioId" = EXCLUDED."usuarioId", p256dh = EXCLUDED.p256dh,
           auth = EXCLUDED.auth, "authVersion" = EXCLUDED."authVersion", "updatedAt" = now()`,
        [usuarioId, dto.endpoint, dto.keys.p256dh, dto.keys.auth],
      );
      await m.query(
        `DELETE FROM dispositivos_push WHERE id IN (
           SELECT id FROM dispositivos_push WHERE "usuarioId" = $1 ORDER BY "updatedAt" DESC, id OFFSET $2)`,
        [usuarioId, DISPOSITIVOS_POR_PERSONA],
      );
    }));
    return { activadas: true };
  }

  async quitar(usuarioId: string, endpoint: string) {
    await tenantContext.exit(() =>
      this.ds.query('DELETE FROM dispositivos_push WHERE "usuarioId" = $1 AND endpoint = $2', [usuarioId, endpoint]));
    return { activadas: false };
  }

  async anotarApertura(usuarioId: string, { sistema, instalada }: AperturaDto) {
    await tenantContext.exit(() =>
      this.ds.query(
        `INSERT INTO aperturas_app ("usuarioId", sistema, instalada) VALUES ($1, $2, $3)
         ON CONFLICT ("usuarioId", sistema, instalada) DO UPDATE SET "ultimaVez" = now()`,
        [usuarioId, sistema, instalada],
      ));
    return { anotada: true };
  }

  /**
   * De cada usuario de una empresa, en cuántos equipos le llegan las notificaciones y desde dónde abre
   * el sistema. Cuenta solo los equipos a los que hoy se enviaría (mismo criterio que `enviar`).
   */
  dispositivosDeEmpresa(empresaId: string) {
    return this.ds.query(
      `SELECT u.id AS "usuarioId",
         (SELECT count(*)::int FROM dispositivos_push d
          WHERE d."usuarioId" = u.id AND d."authVersion" = u."authVersion" AND u.role IN ('ADMIN', 'SUPER_ADMIN')) AS notificaciones,
         COALESCE((SELECT json_agg(json_build_object('sistema', a.sistema, 'instalada', a.instalada, 'ultimaVez', a."ultimaVez") ORDER BY a."ultimaVez" DESC)
          FROM aperturas_app a WHERE a."usuarioId" = u.id), '[]') AS aperturas
       FROM users u WHERE u."empresaId" = $1 AND u."deletedAt" IS NULL ORDER BY u.id`,
      [empresaId],
    );
  }

  /** Una de prueba, solo a los dispositivos de quien la pide. */
  async probar(usuarioId: string) {
    const enviadas = await this.enviar(`u.id = $1`, [usuarioId], {
      titulo: 'Notificaciones activadas', cuerpo: 'Así te van a llegar los avisos en este dispositivo.', ruta: '/', etiqueta: 'prueba',
    });
    return { enviadas };
  }

  /** A los administradores de una empresa. */
  aLosAdministradores(empresaId: string, notificacion: NotificacionPush) {
    return this.enviar(`u.role = 'ADMIN' AND u."empresaId" = $1`, [empresaId], notificacion);
  }

  /** Lo que pasó en una playa, a los administradores de su empresa menos a quien lo hizo. Abre Avisos. */
  async dePlaya({ playaId, titulo, cuerpo, etiqueta, excepto }: AvisoDePlaya) {
    if (!this.vapid) return 0;
    try {
      const [playa] = await tenantContext.exit(() => this.ds.query('SELECT nombre, "empresaId" FROM playas WHERE id = $1', [playaId]));
      if (!playa?.empresaId) return 0;
      const completo = `${playa.nombre} · ${cuerpo}`;
      return await this.enviar(`u.role = 'ADMIN' AND u."empresaId" = $1 AND u.id IS DISTINCT FROM $2::uuid`, [playa.empresaId, excepto || null], {
        titulo, cuerpo: completo.length > 160 ? `${completo.slice(0, 157)}…` : completo, ruta: '/notes', playaId, etiqueta,
      });
    } catch (error) {
      this.logger.error(`No se pudo notificar un aviso de la playa: ${error instanceof Error ? error.message : error}`);
      return 0;
    }
  }

  /** A los super admins: lo que pasa con las cuentas, no lo de cada playa. */
  aLaPlataforma(notificacion: NotificacionPush) {
    return this.enviar(`u.role = 'SUPER_ADMIN'`, [], notificacion);
  }

  // Nunca lanza: una notificación que no sale no puede deshacer ni frenar lo que la originó.
  private async enviar(quienes: string, parametros: unknown[], notificacion: NotificacionPush): Promise<number> {
    if (!this.vapid) return 0;
    try {
      const dispositivos: Dispositivo[] = await tenantContext.exit(() =>
        this.ds.query(
          `SELECT d.id, d.endpoint, d.p256dh, d.auth FROM dispositivos_push d JOIN users u ON u.id = d."usuarioId"
           WHERE ${quienes} AND u.role IN ('ADMIN', 'SUPER_ADMIN') AND u."deletedAt" IS NULL AND u."authVersion" = d."authVersion"`,
          parametros,
        ));
      const cuerpo = JSON.stringify(notificacion);
      const resultados = await Promise.all(dispositivos.map((d) => this.entregar(d, cuerpo)));
      return resultados.filter(Boolean).length;
    } catch (error) {
      this.logger.error(`No se pudieron enviar las notificaciones: ${error instanceof Error ? error.message : error}`);
      return 0;
    }
  }

  private async entregar(d: Dispositivo, cuerpo: string) {
    try {
      await this.transporte({ endpoint: d.endpoint, keys: { p256dh: d.p256dh, auth: d.auth } }, cuerpo);
      return true;
    } catch (error: any) {
      // 404 y 410: la persona sacó el permiso o desinstaló la app; esa dirección no vuelve a servir.
      if (error?.statusCode === 404 || error?.statusCode === 410)
        await tenantContext.exit(() => this.ds.query('DELETE FROM dispositivos_push WHERE id = $1', [d.id]));
      else this.logger.warn(`Una notificación no se pudo entregar (${error?.statusCode ?? error?.message}).`);
      return false;
    }
  }

  // Aparte para que las pruebas no salgan a la red.
  protected transporte(suscripcion: webpush.PushSubscription, cuerpo: string): Promise<unknown> {
    return webpush.sendNotification(suscripcion, cuerpo, { vapidDetails: this.vapid!, TTL: UN_DIA, timeout: 10_000 });
  }
}
