import { EntityManager } from 'typeorm';
import { tenantContext } from 'src/tenancy/tenant-context';

// El bloqueo de caja ordena, dentro de una playa, cobros, cierres, aperturas, cortes de las 00:00,
// correcciones y el cambio de modalidad: cada uno ve lo que el anterior terminó de escribir. Antes era
// una sola clave para todas las empresas: cada cobro esperaba a los de las demás playas, y la consulta
// de caja que cada celular hace por minuto también la tomaba. Ahora la clave es la playa (el número
// de siempre más la playa), así que playas distintas no se esperan entre sí.
export const BLOQUEO_CAJA = 718904;

/**
 * Toma, hasta el final de la transacción, el bloqueo de caja de la playa. Por omisión, la del
 * alcance del pedido; quien opera sobre otra playa (la plataforma cambiando una modalidad) la pasa.
 * Sin playa (un proceso de plataforma que no toca ninguna caja) usa una clave propia que no se cruza
 * con ninguna playa.
 */
export async function bloquearCaja(m: EntityManager, playaId: string | null | undefined = tenantContext.getStore()?.playaId) {
  await m.query('SELECT pg_advisory_xact_lock($1::int, hashtext($2::text))', [BLOQUEO_CAJA, playaId ?? '']);
}
