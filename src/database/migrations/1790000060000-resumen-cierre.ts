import { MigrationInterface, QueryRunner } from 'typeorm';

// La foto del resumen de un turno al cerrarlo (arqueo o corte de las 00:00): cobros por medio, lo
// retirado, vehículos y lo que quedó, en `turnos."resumenCierre"` (ver src/turnos/libro-turno.ts).
// Antes el resumen de un turno cerrado se recalculaba en cada lectura y cambiaba debajo de su arqueo
// (un QR acreditado tarde, una corrección imputada, una operación sin conexión sincronizada después).
// Columna nueva y nula, sin backfill: los cierres anteriores siguen calculándose en vivo como hasta
// ahora (no se inventa una foto de un momento que ya pasó). La tabla ya tiene RLS, grants y triggers;
// agregar una columna no los cambia. Agregar una columna nula es inmediato y no reescribe la tabla.
export class ResumenCierre1790000060000 implements MigrationInterface {
  async up(r: QueryRunner) {
    await r.query('ALTER TABLE turnos ADD COLUMN IF NOT EXISTS "resumenCierre" jsonb');
  }

  // Quitar la columna borraría las fotos guardadas: no hay vuelta atrás sin perder datos.
  async down() { throw new Error('Se conservan las fotos de los resúmenes de cierre.'); }
}
