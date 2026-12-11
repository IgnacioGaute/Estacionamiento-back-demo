import { MigrationInterface, QueryRunner } from 'typeorm';

// Pases por día, semana o mes: desde cuándo está el vehículo cuando no es el momento en que se cargó
// (se olvidaron de cargarlo, o era una estadía por hora que pasó a pase). Columna nueva y nula: los
// pases anteriores siguen contando desde que se cargaron. `dateNow` no cambia: es la fecha de alta
// que usan la planilla de caja y los resúmenes. La tabla ya tiene RLS, grants y triggers.
export class InicioPases1790000062000 implements MigrationInterface {
  async up(r: QueryRunner) {
    await r.query('ALTER TABLE ticket_registration_for_days ADD COLUMN IF NOT EXISTS desde timestamptz');
  }

  async down() { throw new Error('Se conserva desde cuándo está cada pase.'); }
}
