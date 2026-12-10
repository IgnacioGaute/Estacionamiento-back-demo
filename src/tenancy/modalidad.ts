import { bloquearCaja } from 'src/turnos/bloqueo-caja';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { tenantContext } from './tenant-context';

/**
 * Modalidad de operación de una playa. «Con cobro» es el funcionamiento de siempre; «Gratuito»
 * registra y controla vehículos sin tarifas ni dinero; «Solo cocheras mensuales» (SOLO_INQUILINOS)
 * trabaja únicamente con inquilinos: cobra sus cuentas con caja y MercadoPago, pero no tiene
 * entradas, salidas, tarifas por hora ni estadías por día, semana o mes. La define solo el super admin
 * (TenancyService.cambiarModalidad) y es independiente del plan SaaS: una playa gratuita para sus
 * visitantes igual paga por usar el sistema.
 *
 * Cada estadía guarda la modalidad con la que ingresó (`ticket_registrations.modalidad`) y sale con
 * esa: un cambio de configuración nunca reinterpreta lo que ya está adentro.
 *
 * Todas las restricciones salen de acá para no repartir condiciones:
 * - FREE_MODE_BLOCKED (endpoint-policy.ts): el TenantInterceptor corta los endpoints financieros.
 * - SIN_TICKETS_BLOCKED (endpoint-policy.ts): en solo cocheras mensuales, los de estadías y tarifas.
 * - exigirCobro: lo llaman los embudos de dinero dentro de su transacción (caja, movimientos,
 *   turnos, cobros QR/alias), así una operación que empezó antes del cambio no se cuela después.
 * - modalidadParaIngreso: el ingreso decide con qué modalidad nace la estadía.
 */
export const MODALIDADES = ['CON_COBRO', 'GRATUITO', 'SOLO_INQUILINOS'] as const;
export type Modalidad = (typeof MODALIDADES)[number];
// La de una estadía: con cobro o gratuita (en solo cocheras mensuales no entran vehículos).
export type ModalidadEstadia = Exclude<Modalidad, 'SOLO_INQUILINOS'>;

export const esGratuita = (modalidad?: string | null) => modalidad === 'GRATUITO';
export const esSoloInquilinos = (modalidad?: string | null) => modalidad === 'SOLO_INQUILINOS';
// Lo guardado en la playa, con «Con cobro» para un valor vacío o desconocido.
export const normalizarModalidad = (modalidad?: string | null): Modalidad =>
  (MODALIDADES as readonly string[]).includes(modalidad ?? '') ? (modalidad as Modalidad) : 'CON_COBRO';

export const NOMBRE_MODALIDAD: Record<Modalidad, string> = {
  CON_COBRO: 'Con cobro',
  GRATUITO: 'Gratuito',
  SOLO_INQUILINOS: 'Solo cocheras mensuales',
};

export const modalidadSoloInquilinos = () =>
  new ForbiddenException({
    code: 'MODALIDAD_SOLO_INQUILINOS',
    message: 'Esta playa trabaja solo con cocheras mensuales: no registra entradas, salidas ni tarifas por hora.',
  });

export const modalidadGratuita = () =>
  new ForbiddenException({
    code: 'MODALIDAD_GRATUITA',
    message: 'Esta playa funciona en modalidad gratuita: no registra tarifas, cobros ni caja.',
  });

export const estadiaGratuita = () =>
  new ConflictException({
    code: 'ESTADIA_GRATUITA',
    message: 'Esta estadía ingresó en modalidad gratuita: no tiene importes. Registrá la salida sin cobro.',
  });

export const estadiaConCobro = () =>
  new ConflictException({
    code: 'ESTADIA_CON_COBRO',
    message: 'Esta estadía ingresó con cobro: registrá la salida desde Cobrar salida.',
  });

/** Lectura sin bloqueo propio: para quien ya tomó 718903 o el de caja exclusivos (offline). */
export async function leerModalidad(m: EntityManager, playaId: string): Promise<Modalidad> {
  return leer(m, playaId);
}

async function leer(m: EntityManager, playaId: string): Promise<Modalidad> {
  const rows = await m.query('SELECT modalidad FROM playas WHERE id = $1', [playaId]);
  return normalizarModalidad(rows?.[0]?.modalidad);
}

/**
 * La modalidad con la que nace un ingreso. Toma compartido el mismo bloqueo de tarifas que la
 * captura del snapshot (718903); el cambio de modalidad lo toma exclusivo, así que un ingreso
 * en curso termina antes del cambio (y el cambio lo ve) o empieza después (y ve la nueva). En
 * solo cocheras mensuales no entra nada: el corte por endpoint ya lo frena, esto cubre la carrera.
 */
export async function modalidadParaIngreso(m: EntityManager): Promise<ModalidadEstadia> {
  const playaId = tenantContext.getStore()?.playaId;
  if (!playaId) return 'CON_COBRO';
  await m.query('SELECT pg_advisory_xact_lock_shared(718903)');
  const modalidad = await leer(m, playaId);
  if (modalidad === 'SOLO_INQUILINOS') throw modalidadSoloInquilinos();
  return modalidad;
}

/**
 * Corta una operación de dinero en una playa gratuita. Toma el bloqueo de caja de la playa exclusivo,
 * como ya lo toman cobros, cierres y turnos: si la operación ya lo tiene, se concede en el acto, y
 * no hay que subir de compartido a exclusivo más adelante (dos cierres simultáneos que lo hicieran
 * se bloquearían entre sí). El cambio de modalidad también lo toma. Sin playa en el scope
 * (procesos legacy sin tenant) no hay modalidad que validar.
 */
export async function exigirCobro(m: EntityManager) {
  const playaId = tenantContext.getStore()?.playaId;
  if (!playaId) return;
  await bloquearCaja(m);
  if ((await leer(m, playaId)) === 'GRATUITO') throw modalidadGratuita();
}
