import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { DENOMINACIONES } from '../conteo-billetes';

// Cuántos billetes o monedas de una denominación se contaron (ver conteo-billetes.ts).
export class ConteoBilleteDto {
  @IsIn(DENOMINACIONES as unknown as number[], { message: 'Esa denominación no está admitida.' }) denominacion: number;
  @IsInt({ message: 'Las cantidades de billetes son números enteros.' }) @Min(0) @Max(100_000) cantidad: number;
}

// «Comparar con lo esperado»: el total escrito o los billetes contados (el servidor suma el desglose).
export class CompararConteoDto {
  @IsInt() @Min(0) @IsOptional() efectivoContado?: number;
  @IsOptional() @IsArray() @ArrayMaxSize(DENOMINACIONES.length) @ValidateNested({ each: true }) @Type(() => ConteoBilleteDto) desglose?: ConteoBilleteDto[];
}

export class CloseTurnoDto {
  @IsOptional() @IsInt() @Min(0) sueldoEsperado?: number;
  // El operador elige no retirar su sueldo aunque el efectivo alcance: el cierre no registra el
  // movimiento SUELDO y el historial lo deja anotado (sueldoEsperado debe venir en 0).
  @IsOptional() @IsBoolean() sinSueldo?: boolean;
  @IsBoolean() @IsOptional() cerrarCaja?: boolean;
  @IsInt()
  @Min(0)
  @IsOptional()
  efectivoContado?: number;

  @IsInt()
  @Min(0)
  @IsOptional()
  efectivoParaSiguiente?: number;

  @IsInt()
  @IsOptional()
  efectivoEsperado?: number;

  // Arqueo final: el primer importe que el operador confirmó, antes de ver lo esperado.
  @IsInt() @Min(0) @IsOptional() primerConteo?: number;

  // Arqueo final por billetes: el conteo final y el primero que se comparó. El servidor recalcula
  // efectivoContado y primerConteo con ellos. Obligatorio para el arqueo final, salvo al
  // sincronizar cierres guardados sin conexión por versiones anteriores.
  @IsOptional() @IsArray() @ArrayMaxSize(DENOMINACIONES.length) @ValidateNested({ each: true }) @Type(() => ConteoBilleteDto) desglose?: ConteoBilleteDto[];
  @IsOptional() @IsArray() @ArrayMaxSize(DENOMINACIONES.length) @ValidateNested({ each: true }) @Type(() => ConteoBilleteDto) primerConteoDesglose?: ConteoBilleteDto[];

  // Del conteo de relevo de las cajas compartidas (12/2026: una persona por caja). Se aceptan y se
  // ignoran para que los cierres guardados sin conexión por versiones anteriores se sincronicen.
  @IsInt() @Min(0) @IsOptional() conteoRelevo?: number;
  @IsString() @MaxLength(255) @IsOptional() motivoConteoRelevo?: string;

  @IsString()
  @IsOptional()
  observaciones?: string;

  // Solo lo manda un admin que cierra el turno de otro. Obligatorio en ese caso: se valida en
  // TurnosService.close, no acá, porque depende de quién sea el que llama.
  @IsString()
  @MaxLength(255)
  @IsOptional()
  motivoCierreForzado?: string;
}
