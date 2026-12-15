import { Transform } from 'class-transformer';
import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';

// Corregir la patente o el tipo de vehículo de una estadía abierta, al cobrarla (se cargó mal al
// entrar), y los datos del cliente que se cargaron con ella. Ver TicketsService.corregirDatosEstadia.
// En los datos del cliente, sin enviar es «no cambia» y vacío es «se borra» (llega como null).
const vacioEsNull = (limpiar: (v: string) => string) => ({ value }: { value: unknown }) =>
  typeof value === 'string' ? limpiar(value) || null : value;

export class CorregirDatosEstadiaDto {
  @IsOptional()
  @IsString()
  @MaxLength(20)
  licensePlate?: string;

  @IsOptional()
  @Matches(/^[A-Z][A-Z0-9_]{0,31}$/)
  vehicleType?: string;

  @IsOptional()
  @Transform(vacioEsNull((v) => v.trim()))
  @IsString()
  @MaxLength(100, { message: 'El apellido puede tener hasta 100 caracteres.' })
  lastNameCustomer?: string | null;

  // Las mismas reglas que al entrar (CreateRegistrationByPlateDto).
  @IsOptional()
  @Transform(vacioEsNull((v) => v.trim().replace(/[\s()+-]/g, '')))
  @Matches(/^[1-9]\d{7,14}$/, { message: 'Ingresá el teléfono con código de país, entre 8 y 15 dígitos.' })
  phoneCustomer?: string | null;

  @IsOptional()
  @Transform(vacioEsNull((v) => v.replace(/[\s.-]/g, '')))
  @Matches(/^\d{6,9}$/, { message: 'Ingresá el DNI con 6 a 9 números.' })
  documentoCustomer?: string | null;

  @IsOptional()
  @Transform(vacioEsNull((v) => v.trim().replace(/\s+/g, ' ')))
  @IsString()
  @MaxLength(60, { message: 'El modelo puede tener hasta 60 caracteres.' })
  modeloVehiculo?: string | null;
}
