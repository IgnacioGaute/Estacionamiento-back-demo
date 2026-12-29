import { MigrationInterface, QueryRunner } from 'typeorm';

// Notificaciones en el celular y avisos de la plataforma:
// - notes."soloAdmin": avisos que ve la administración y no el operador (deudas de inquilinos,
//   mensajes de la plataforma). Lo que ya estaba lo sigue viendo todo el equipo.
// - dispositivos_push: los celulares y computadoras donde un administrador activó las
//   notificaciones. Son de la persona, no de una playa: solo los lee y escribe el servidor con el
//   rol dueño, siempre por el usuario de la sesión. parking_scoped no tiene permisos.
// - avisos_plataforma: lo que el super admin le escribió a las empresas. Cada playa recibe su copia
//   en notes, que es lo que se lee; esto guarda qué se mandó.
export class Notificaciones1790000064000 implements MigrationInterface {
  async up(r: QueryRunner) {
    await r.query('ALTER TABLE notes ADD COLUMN IF NOT EXISTS "soloAdmin" boolean NOT NULL DEFAULT false');
    await r.query(`CREATE TABLE IF NOT EXISTS dispositivos_push (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "usuarioId" uuid NOT NULL,
      endpoint text NOT NULL,
      p256dh varchar(200) NOT NULL,
      auth varchar(100) NOT NULL,
      "authVersion" int NOT NULL DEFAULT 0,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      "updatedAt" timestamptz NOT NULL DEFAULT now())`);
    await r.query(`CREATE TABLE IF NOT EXISTS avisos_plataforma (
      id uuid PRIMARY KEY,
      titulo varchar(80) NOT NULL,
      mensaje text NOT NULL,
      "paraTodas" boolean NOT NULL DEFAULT false,
      "autorId" uuid,
      "createdAt" timestamptz NOT NULL DEFAULT now())`);
    for (const [tabla, columna, borrado] of [['dispositivos_push', 'usuarioId', 'CASCADE'], ['avisos_plataforma', 'autorId', 'SET NULL']]) {
      const nombre = `${tabla}_${columna}`;
      await r.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='${nombre}') THEN
        ALTER TABLE ${tabla} ADD CONSTRAINT "${nombre}" FOREIGN KEY ("${columna}") REFERENCES users(id) ON DELETE ${borrado};
      END IF; END $$`);
    }
    await r.query('CREATE UNIQUE INDEX IF NOT EXISTS dispositivos_push_endpoint ON dispositivos_push (endpoint)');
    await r.query('CREATE INDEX IF NOT EXISTS dispositivos_push_usuario ON dispositivos_push ("usuarioId")');
    await r.query(`CREATE INDEX IF NOT EXISTS notes_plataforma ON notes ("sourceId") WHERE "sourceType" = 'PLATAFORMA'`);
    const [owner] = await r.query('SELECT current_user AS name');
    const identity = owner.name.replace(/"/g, '""');
    for (const tabla of ['dispositivos_push', 'avisos_plataforma']) {
      await r.query(`ALTER TABLE ${tabla} ENABLE ROW LEVEL SECURITY`);
      await r.query(`ALTER TABLE ${tabla} FORCE ROW LEVEL SECURITY`);
      await r.query(`DROP POLICY IF EXISTS parking_system ON ${tabla}`);
      await r.query(`CREATE POLICY parking_system ON ${tabla} TO "${identity}" USING (true) WITH CHECK (true)`);
    }
  }

  async down(r: QueryRunner) {
    await r.query('DROP TABLE IF EXISTS avisos_plataforma');
    await r.query('DROP TABLE IF EXISTS dispositivos_push');
    await r.query('DROP INDEX IF EXISTS notes_plataforma');
    await r.query('ALTER TABLE notes DROP COLUMN IF EXISTS "soloAdmin"');
  }
}
