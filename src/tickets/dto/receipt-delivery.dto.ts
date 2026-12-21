import { BadRequestException } from '@nestjs/common';
import { IsBoolean, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

// Texto libre que el administrador agrega al pie del comprobante (el horario de la playa, por
// ejemplo). Tiene que entrar en el rollo de la térmica: pocos renglones y cortos.
export const TEXTO_COMPROBANTE_CARACTERES = 300;
export const TEXTO_COMPROBANTE_RENGLONES = 6;

export class ReceiptDeliveryDto {
  @IsBoolean() whatsapp: boolean;
  @IsBoolean() qr: boolean;
  @IsBoolean() print: boolean;
  @IsIn([58, 80]) paperWidth: 58 | 80;
  // Opcional para no romper a quien guarda solo los medios: si no viene, queda el texto que había.
  @IsOptional() @IsString() @MaxLength(TEXTO_COMPROBANTE_CARACTERES) note?: string | null;
}

// Sin espacios sobrantes ni renglones vacíos de más; vacío es sin texto.
export function textoDelComprobante(texto?: string | null): string | null {
  const limpio = (texto ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, ' ')
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, '')
    .split('\n')
    .map((renglon) => renglon.replace(/ {2,}/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (limpio.split('\n').length > TEXTO_COMPROBANTE_RENGLONES)
    throw new BadRequestException({
      code: 'TEXTO_COMPROBANTE_LARGO',
      message: `El texto del comprobante puede tener hasta ${TEXTO_COMPROBANTE_RENGLONES} renglones.`,
    });
  return limpio || null;
}

export class IssueParkingReceiptDto {
  @IsIn(['ENTRY', 'EXIT']) kind: 'ENTRY' | 'EXIT';
}
