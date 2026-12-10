import { EntityManager } from 'typeorm';
import { User } from 'src/users/entities/user.entity';
import { tenantContext } from 'src/tenancy/tenant-context';

// El retiro de sueldo de la caja al cerrar el turno, apagado por ahora (2026-12-10: «no lo
// necesitamos»). No se borra nada: la configuración de cada playa (`sueldoAutomatico`,
// `sueldosPorUsuario`) y el historial de sueldos retirados quedan guardados, y para volver a usarlo
// alcanza con poner `activos` en true (y SUELDOS_ACTIVOS en el frontend, src/lib/sueldos.ts).
// Es un objeto para que las pruebas de caja sigan cubriendo el retiro prendido.
//
// Apagado, un turno nuevo no prevé sueldo y un turno que se abrió antes con sueldo previsto cierra
// sin retirarlo ni dejar la alerta de «no se retiró»: no es una decisión del operador.
export const SUELDOS = { activos: false };

export async function usuariosConSueldoConfigurable(manager: EntityManager) {
  const query = manager.getRepository(User).createQueryBuilder('u')
    .select(['u.id', 'u.firstName', 'u.lastName', 'u.username'])
    .where("u.role IN ('ADMIN', 'USER')");
  const scope = tenantContext.getStore();
  if (scope?.empresaId) query.andWhere('u.empresaId = :empresaId', { empresaId: scope.empresaId });
  if (scope?.playaId) query.andWhere("(u.role = 'ADMIN' OR EXISTS (SELECT 1 FROM usuario_playas up WHERE up.\"usuarioId\" = u.id AND up.\"playaId\" = :playaId))", { playaId: scope.playaId });
  return query.orderBy('u.firstName', 'ASC').addOrderBy('u.id', 'ASC').getMany();
}
