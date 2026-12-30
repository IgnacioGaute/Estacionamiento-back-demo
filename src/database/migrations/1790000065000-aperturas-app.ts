import { MigrationInterface, QueryRunner } from 'typeorm';

// Desde dónde abre el sistema cada persona: qué equipo y si fue desde el ícono instalado o el
// navegador, con la última vez de cada combinación. Lo lee solo el super admin (ficha de la empresa,
// Usuarios). Es de la persona y no de una playa: parking_scoped no tiene permisos, como en
// dispositivos_push.
export class AperturasApp1790000065000 implements MigrationInterface {
  async up(r: QueryRunner) {
    await r.query(`CREATE TABLE IF NOT EXISTS aperturas_app (
      "usuarioId" uuid NOT NULL,
      sistema varchar(12) NOT NULL,
      instalada boolean NOT NULL,
      "ultimaVez" timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY ("usuarioId", sistema, instalada))`);
    await r.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='aperturas_app_usuarioId') THEN
      ALTER TABLE aperturas_app ADD CONSTRAINT "aperturas_app_usuarioId" FOREIGN KEY ("usuarioId") REFERENCES users(id) ON DELETE CASCADE;
    END IF; END $$`);
    const [owner] = await r.query('SELECT current_user AS name');
    await r.query('ALTER TABLE aperturas_app ENABLE ROW LEVEL SECURITY');
    await r.query('ALTER TABLE aperturas_app FORCE ROW LEVEL SECURITY');
    await r.query('DROP POLICY IF EXISTS parking_system ON aperturas_app');
    await r.query(`CREATE POLICY parking_system ON aperturas_app TO "${owner.name.replace(/"/g, '""')}" USING (true) WITH CHECK (true)`);
  }

  async down(r: QueryRunner) {
    await r.query('DROP TABLE IF EXISTS aperturas_app');
  }
}
