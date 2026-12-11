import type { TicketTimeType } from '../entities/ticket.constants';

// Lo que define el precio y la descripción de un pase por día, semana o mes.
export type PaseElegido = {
  ticketTimeType: TicketTimeType;
  vehicleType: string;
  days?: number | null;
  weeks?: number | null;
  months?: number | null;
};

// Hasta cuántos días atrás se puede corregir «desde» (se olvidaron de cargarlo): alcanza para un
// pase que empezó el mes anterior o antes, sin aceptar un año mal tipeado.
export const DESDE_MAX_DIAS = 90;

// Desde cuándo está el vehículo de un pase: lo corregido (`desde`) o, si no se corrigió, cuando se
// cargó. `dateNow` es la fecha de alta de la caja y no cambia.
export function inicioPase(pase: { desde?: Date | null; createdAt: Date }): Date {
  return pase.desde ?? pase.createdAt;
}
