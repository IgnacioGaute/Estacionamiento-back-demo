import { IsEnum, IsInt, IsISO8601, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { TICKET_TIME_TYPE, TicketTimeType } from '../entities/ticket-price.entity';

// Corregir un pase por día, semana o mes que sigue adentro: la patente, el tipo de vehículo y desde
// cuándo está. Ver TicketsService.corregirPase.
export class CorregirPaseDto {
  @IsOptional()
  @IsString()
  @MaxLength(20)
  licensePlate?: string;

  @IsOptional()
  @Matches(/^[A-Z][A-Z0-9_]{0,31}$/)
  vehicleType?: string;

  @IsOptional()
  @IsISO8601({ strict: true })
  desde?: string;
}

// Pasar una estadía por hora a un pase por día, semana o mes (ver TicketsService.pasarAPase). Las
// cantidades son las del tipo elegido, como en el alta de un pase.
export class PasarAPaseDto {
  @IsEnum(TICKET_TIME_TYPE)
  ticketTimeType: TicketTimeType;

  @ValidateIf((o: PasarAPaseDto) => ['DIA', 'SEMANA_Y_DIA', 'MES_Y_DIA'].includes(o.ticketTimeType))
  @IsInt()
  @Min(1)
  @Max(99)
  days?: number;

  @ValidateIf((o: PasarAPaseDto) => o.ticketTimeType === 'SEMANA' || o.ticketTimeType === 'SEMANA_Y_DIA')
  @IsInt()
  @Min(1)
  @Max(99)
  weeks?: number;

  @ValidateIf((o: PasarAPaseDto) => o.ticketTimeType === 'MES' || o.ticketTimeType === 'MES_Y_DIA')
  @IsInt()
  @Min(1)
  @Max(99)
  months?: number;
}
