import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsBoolean, IsIn, IsNotEmpty, IsOptional, IsString, IsUUID, Matches, MaxLength, ValidateNested } from 'class-validator';
import { SISTEMAS, Sistema } from '../entities/apertura-app.entity';

class ClavesPushDto {
  @IsString() @Matches(/^[A-Za-z0-9_-]{80,100}=*$/) p256dh: string;
  @IsString() @Matches(/^[A-Za-z0-9_-]{16,40}=*$/) auth: string;
}

export class DispositivoPushDto {
  @IsString() @MaxLength(2000) endpoint: string;
  @ValidateNested() @Type(() => ClavesPushDto) @IsNotEmpty() keys: ClavesPushDto;
}

export class QuitarDispositivoDto {
  @IsString() @MaxLength(2000) endpoint: string;
}

export class AperturaDto {
  @IsIn(SISTEMAS) sistema: Sistema;
  @IsBoolean() instalada: boolean;
}

export class AvisoPlataformaDto {
  // Lo genera la pantalla: reintentar no publica el aviso dos veces.
  @IsUUID() id: string;
  @IsString() @Matches(/\S/, { message: 'Escribí el título del aviso.' }) @MaxLength(80) titulo: string;
  @IsString() @Matches(/\S/, { message: 'Escribí el mensaje del aviso.' }) @MaxLength(1000) mensaje: string;
  @IsOptional() @IsBoolean() paraTodas?: boolean;
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(1000) @ArrayUnique() @IsUUID(undefined, { each: true }) empresaIds?: string[];
}
