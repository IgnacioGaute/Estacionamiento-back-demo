import type { NotificacionPush } from './notificaciones.service';

// Lo que tiene que saber el super admin en el momento (una transferencia del plan para revisar, una
// cuenta que se suspendió). NotificacionesService se conecta al arrancar: los servicios de las cuentas
// no dependen de él, y sin conectar (pruebas, una tarea suelta) no hace nada.
type Aviso = Omit<NotificacionPush, 'playaId'>;
let enviar: ((aviso: Aviso) => void) | null = null;

export const conectarAvisosPlataforma = (fn: typeof enviar) => {
  enviar = fn;
};
export const avisarPlataforma = (aviso: Aviso) => enviar?.(aviso);
