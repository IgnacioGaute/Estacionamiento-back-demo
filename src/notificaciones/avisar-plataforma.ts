import type { NotificacionPush } from './notificaciones.service';

// Lo que tiene que saber el super admin en el momento (una transferencia del plan para revisar, una
// cuenta que se suspendió). NotificacionesService se conecta al arrancar: los servicios de las cuentas
// no dependen de él, y sin conectar (pruebas, una tarea suelta) no hace nada.
type Aviso = Omit<NotificacionPush, 'playaId'>;
let enviar: ((aviso: Aviso) => void) | null = null;

// Lo que pasa en una playa, para los administradores de su empresa. `excepto`: quien lo hizo no recibe
// una notificación de lo que acaba de hacer. Va siempre después del COMMIT y con el aviso ya publicado.
export type AvisoDePlaya = { playaId: string; titulo: string; cuerpo: string; etiqueta: string; excepto?: string | null };
let enviarDePlaya: ((aviso: AvisoDePlaya) => void) | null = null;

export const conectarAvisosPlataforma = (fn: typeof enviar, dePlaya: typeof enviarDePlaya) => {
  enviar = fn;
  enviarDePlaya = dePlaya;
};
export const avisarPlataforma = (aviso: Aviso) => enviar?.(aviso);
export const avisarAdministradores = (aviso: AvisoDePlaya) => enviarDePlaya?.(aviso);
