import { IsIn, IsOptional } from 'class-validator';
import { Modalidad, MODALIDADES } from '../modalidad';

// La modalidad de operación de una playa (ver src/tenancy/modalidad.ts). Solo el super admin.
export class CambiarModalidadDto {
  @IsIn(MODALIDADES)
  modalidad: Modalidad;
}

// La vista previa de un cambio: qué lo bloquea y qué conviene saber para pasar a `destino`.
export class PrevisualizarModalidadDto {
  @IsOptional()
  @IsIn(MODALIDADES)
  destino?: Modalidad;
}
