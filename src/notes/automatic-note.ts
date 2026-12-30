import { Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import { tenantContext, TenantScope } from 'src/tenancy/tenant-context';
import { avisarAdministradores } from 'src/notificaciones/avisar-plataforma';

type AutomaticNote = {
  sourceKey: string;
  origin: string;
  sourceType: string;
  sourceId: string | null;
  description?: string | null;
  context?: string;
  usuarioId?: string | null;
  // Por defecto para revisar: una operación nueva que olvide clasificarse suma al número en vez de perderse.
  paraRevisar?: boolean;
  // Solo para la administración: el operador no la ve ni le suma al número.
  soloAdmin?: boolean;
  // La publica el sistema (las tareas diarias, la plataforma) y no una persona.
  sinAutor?: boolean;
  // Una sola vez por sourceKey: si ya se publicó no cambia ni vuelve a quedar pendiente.
  unica?: boolean;
  // La playa donde se publica cuando se escribe fuera del scope de una (un aviso a varias empresas).
  destino?: TenantScope;
  // Además del aviso, una notificación a los administradores que la activaron (menos a su autor).
  // Se ve con el celular bloqueado: sin importes.
  notificar?: { titulo: string; cuerpo: string };
};
type PendingNote = { noteId: string; authorId: string | null; scope?: TenantScope; notificar?: AutomaticNote['notificar'] & { etiqueta: string } };
const QUEUE = 'automaticNotes';
const SNAPSHOTS = 'automaticNoteSnapshots';

/** La nota y su operación se confirman o se deshacen juntas. Devuelve si quedó publicada (o cambió). */
export async function publishAutomaticNote(manager: EntityManager, input: AutomaticNote): Promise<boolean> {
  const description = input.description?.trim();
  const scope = input.destino ?? tenantContext.getStore();
  const authorId = input.sinAutor ? null : input.usuarioId || scope?.userId;
  if (!description || (!authorId && !input.sinAutor)) return false;
  if (!manager.queryRunner?.isTransactionActive) {
    return manager.transaction(m => publishAutomaticNote(m, input));
  }
  const rows = await manager.query(`
    INSERT INTO notes (id, "playaId", "userId", description, "sourceKey", origin, "sourceType", "sourceId", context, "paraRevisar", "soloAdmin", date, hours, "createdAt")
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
      (CURRENT_TIMESTAMP AT TIME ZONE 'America/Argentina/Buenos_Aires')::date,
      (CURRENT_TIMESTAMP AT TIME ZONE 'America/Argentina/Buenos_Aires')::time, CURRENT_TIMESTAMP)
    ON CONFLICT ("sourceKey") ${input.unica ? 'DO NOTHING' : `DO UPDATE SET
      description = EXCLUDED.description, context = EXCLUDED.context, origin = EXCLUDED.origin, "paraRevisar" = EXCLUDED."paraRevisar",
      "userId" = EXCLUDED."userId", date = EXCLUDED.date, hours = EXCLUDED.hours,
      "createdAt" = EXCLUDED."createdAt", "readBy" = '{}'
    WHERE notes.description IS DISTINCT FROM EXCLUDED.description
       OR notes.context IS DISTINCT FROM EXCLUDED.context`}
    RETURNING id`, [randomUUID(), scope?.playaId ?? null, authorId, description,
      input.sourceKey, input.origin, input.sourceType, input.sourceId, input.context ?? null, input.paraRevisar ?? true, input.soloAdmin ?? false]);
  if (rows[0]) {
    const queue: Map<string, PendingNote> = manager.queryRunner.data[QUEUE] ??= new Map();
    queue.set(rows[0].id, { noteId: rows[0].id, authorId: authorId ?? null, scope,
      ...(input.notificar ? { notificar: { ...input.notificar, etiqueta: input.sourceKey } } : {}) });
  }
  return !!rows[0];
}

/** No se anuncian notas de operaciones fallidas, ni antes del COMMIT exterior. */
export function installAutomaticNoteNotifications(ds: DataSource, send: (data: object) => Promise<unknown>) {
  const logger = new Logger('AutomaticNotes');
  ds.subscribers.push({
    afterTransactionStart(event) {
      const snapshots: Map<string, PendingNote>[] = event.queryRunner.data[SNAPSHOTS] ??= [];
      snapshots.push(new Map(event.queryRunner.data[QUEUE] ?? []));
    },
    afterTransactionCommit(event) {
      event.queryRunner.data[SNAPSHOTS]?.pop();
      if (event.queryRunner.isTransactionActive) return;
      const queue: Map<string, PendingNote> | undefined = event.queryRunner.data[QUEUE];
      delete event.queryRunner.data[QUEUE];
      delete event.queryRunner.data[SNAPSHOTS];
      for (const note of queue?.values() ?? []) {
        if (note.notificar && note.scope?.playaId)
          avisarAdministradores({ ...note.notificar, playaId: note.scope.playaId, excepto: note.authorId });
        const emit = () => send({ id: randomUUID(), type: 'NEW_NOTE', noteId: note.noteId, authorId: note.authorId });
        void Promise.resolve().then(() => note.scope ? tenantContext.run(note.scope, emit) : emit())
          .catch(error => logger.warn(`No se pudo anunciar el aviso: ${error.message}`));
      }
    },
    afterTransactionRollback(event) {
      const previous = event.queryRunner.data[SNAPSHOTS]?.pop();
      if (event.queryRunner.isTransactionActive) event.queryRunner.data[QUEUE] = previous ?? new Map();
      else {
        delete event.queryRunner.data[QUEUE];
        delete event.queryRunner.data[SNAPSHOTS];
      }
    },
  });
}
