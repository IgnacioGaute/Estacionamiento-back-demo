import { MigrationInterface, QueryRunner } from 'typeorm';

// «Solo cocheras mensuales»: una tercera modalidad de playa, sin entradas, salidas ni tarifas por
// hora. Solo cambia lo que acepta `playas.modalidad`; las estadías siguen siendo con cobro o
// gratuitas (en esa modalidad no entra ninguna). No reescribe filas: toda playa queda como estaba.
export class SoloInquilinos1790000061000 implements MigrationInterface {
  async up(r: QueryRunner) {
    await r.query('ALTER TABLE playas DROP CONSTRAINT IF EXISTS playas_modalidad_valida');
    await r.query(`ALTER TABLE playas ADD CONSTRAINT playas_modalidad_valida
      CHECK (modalidad IN ('CON_COBRO', 'GRATUITO', 'SOLO_INQUILINOS'))`);
  }

  async down(r: QueryRunner) {
    // Volver atrás no puede dejar una playa con un valor que la restricción vieja rechaza.
    const [{ n }] = await r.query(`SELECT count(*)::int AS n FROM playas WHERE modalidad = 'SOLO_INQUILINOS'`);
    if (n > 0) throw new Error('Hay playas en «Solo cocheras mensuales»: pasalas a otra modalidad antes de revertir.');
    await r.query('ALTER TABLE playas DROP CONSTRAINT IF EXISTS playas_modalidad_valida');
    await r.query(`ALTER TABLE playas ADD CONSTRAINT playas_modalidad_valida CHECK (modalidad IN ('CON_COBRO', 'GRATUITO'))`);
  }
}
