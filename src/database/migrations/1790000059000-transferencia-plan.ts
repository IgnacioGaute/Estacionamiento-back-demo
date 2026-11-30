import { MigrationInterface, QueryRunner } from 'typeorm';

// Pagar el plan por transferencia al alias de la plataforma, verificada en MercadoPago (ver
// src/saas/transferencia-plan.ts): el pedido abierto de cada empresa vive en su fila de
// `suscripciones` (columnas nuevas y nulas; la tabla ya tiene sus permisos: el rol de la empresa
// solo la lee), y los cerrados de la última semana en `transferenciasCerradas` (sus centavos no se
// reparten y una transferencia tardía se marca). Dos índices únicos son la última red: dos pedidos
// abiertos no comparten importe (los centavos identifican a la empresa) y una operación de
// MercadoPago paga una sola factura.
// Idempotente: dos arranques a la vez pueden correrla dos veces.
export class TransferenciaPlan1790000059000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    await runner.query(`
      ALTER TABLE suscripciones
        ADD COLUMN IF NOT EXISTS "transferenciaImporte" numeric(12,2),
        ADD COLUMN IF NOT EXISTS "transferenciaBase" int,
        ADD COLUMN IF NOT EXISTS "transferenciaDesde" date,
        ADD COLUMN IF NOT EXISTS "transferenciaBuscarDesde" timestamptz,
        ADD COLUMN IF NOT EXISTS "transferenciaVence" timestamptz,
        ADD COLUMN IF NOT EXISTS "transferenciaEstado" varchar(20),
        ADD COLUMN IF NOT EXISTS "transferenciaOperaciones" jsonb,
        ADD COLUMN IF NOT EXISTS "transferenciasCerradas" jsonb NOT NULL DEFAULT '[]'::jsonb
    `);
    await runner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS suscripciones_transferencia_importe
        ON suscripciones ("transferenciaImporte") WHERE "transferenciaImporte" IS NOT NULL
    `);
    await runner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS facturas_saas_transferencia_mp
        ON facturas_saas (referencia) WHERE medio = 'TRANSFERENCIA' AND referencia LIKE 'mp:%'
    `);
  }

  async down(runner: QueryRunner) {
    await runner.query('DROP INDEX IF EXISTS facturas_saas_transferencia_mp');
    await runner.query('DROP INDEX IF EXISTS suscripciones_transferencia_importe');
    await runner.query(`
      ALTER TABLE suscripciones
        DROP COLUMN IF EXISTS "transferenciasCerradas",
        DROP COLUMN IF EXISTS "transferenciaOperaciones",
        DROP COLUMN IF EXISTS "transferenciaEstado",
        DROP COLUMN IF EXISTS "transferenciaVence",
        DROP COLUMN IF EXISTS "transferenciaBuscarDesde",
        DROP COLUMN IF EXISTS "transferenciaDesde",
        DROP COLUMN IF EXISTS "transferenciaBase",
        DROP COLUMN IF EXISTS "transferenciaImporte"
    `);
  }
}
