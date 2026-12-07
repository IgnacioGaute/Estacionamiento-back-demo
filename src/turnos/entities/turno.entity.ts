import {
  Column,
  CreateDateColumn,
  Entity,
  JoinColumn,
  Index,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';
import type { ConteoBillete } from '../conteo-billetes';
import type { ResumenCierre } from '../libro-turno';
import { Playa } from 'src/tenancy/entities/playa.entity';
import { CashSession } from './cash-session.entity';
import { CashRegister } from './cash-register.entity';
import { User } from 'src/users/entities/user.entity';

export const TURNO_ESTADO = ['ABIERTO', 'CERRADO'] as const;
export type TurnoEstado = (typeof TURNO_ESTADO)[number];

// Cada operador tiene su turno; el fondo y el arqueo pertenecen a la caja física.
// cashVersion=1 conserva el cálculo de los turnos anteriores.
@Entity({ name: 'turnos' })
@Index('turnos_usuario_abierto', ['playaId', 'usuarioApertura'], { unique: true, where: "estado = 'ABIERTO'" })
export class Turno {
  @Column('uuid', { nullable: true }) usuarioAperturaId: string | null;
  @Column('boolean', { default: false }) cierreAutomatico: boolean;
  @Column('uuid', { nullable: true }) continuacionDeId: string | null;
  @Column('uuid', { nullable: true }) jornadaId: string | null;
  @Column('date', { nullable: true }) fechaOperativa: string | null;
  @Column('int', { default: 0 }) sueldoPrevisto: number;
  @Column('int', { default: 0 }) sueldoRetirado: number;
  @Column('text', { nullable: true }) alertaSueldo: string | null;
  @Column('int', { nullable: true }) vehiculosInicio: number | null;
  @Column('int', { nullable: true }) vehiculosFin: number | null;
  @Column('int', { nullable: true }) salidasRegistradas: number | null;
  @Column('int', { nullable: true }) saldoAlCorte: number | null;
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column('uuid', { nullable: true })
  playaId: string | null;

  @ManyToOne(() => Playa, { nullable: true })
  @JoinColumn({ name: 'playaId' })
  playa: Playa | null;

  @Column('uuid', { nullable: true }) cajaId: string | null;
  @ManyToOne(() => CashRegister, { nullable: true }) @JoinColumn({ name: 'cajaId' }) caja: CashRegister | null;
  @Index() @Column('uuid', { nullable: true }) cashSessionId: string | null;
  @ManyToOne(() => CashSession, { nullable: true }) @JoinColumn({ name: 'cashSessionId' }) cashSession: CashSession | null;
  @Column('boolean', { default: false }) cierreCaja: boolean;
  @Column('int', { default: 1 }) cashVersion: number;
  @Column('varchar', { default: 'Turno' }) nombre: string;
  @Column('int', { nullable: true }) duracionPrevistaHoras: number | null;
  @Index({ unique: true }) @Column('uuid', { nullable: true }) turnoAnteriorId: string | null;
  @Column('int', { default: 0 }) fondoRecibido: number;
  @Column('int', { nullable: true }) efectivoRetirado: number | null;
  @Column('int', { nullable: true }) efectivoParaSiguiente: number | null;
  @Column('uuid', { nullable: true }) recibidoPorTurnoId: string | null;

  @ManyToOne(() => User)
  @JoinColumn()
  usuarioApertura: User;

  @CreateDateColumn()
  fechaApertura: Date;

  @Column('int')
  fondoInicial: number;

  @ManyToOne(() => User, { nullable: true })
  @JoinColumn()
  usuarioCierre: User | null;

  @Column('timestamptz', { nullable: true })
  fechaCierre: Date | null;

  @Column('int', { nullable: true })
  efectivoContado: number | null;

  // El primer importe que confirmó el operador en el arqueo, antes de ver lo esperado. Si después
  // lo cambió, queda la diferencia original a la vista. Null en cierres anteriores a 11/2026.
  @Column('int', { nullable: true })
  primerConteo: number | null;

  // Arqueo final por billetes: cuántos de cada denominación (ver conteo-billetes.ts), el final y el
  // del primer conteo. [] es «No hay efectivo». Null en cierres sin desglose (anteriores a 11/2026,
  // pendientes sin conexión viejos y cierres que no cuentan la caja): no se inventan.
  @Column('jsonb', { nullable: true })
  conteoDesglose: ConteoBillete[] | null;

  @Column('jsonb', { nullable: true })
  primerConteoDesglose: ConteoBillete[] | null;

  // Cierre hecho por un admin sobre el turno de otro operador (se fue sin cerrar, se enfermó).
  // Sin esto la caja quedaba trabada: nadie más podía cerrar ese turno ni abrir el siguiente.
  // El arqueo no se autocompleta — el admin cuenta los billetes igual, si no se perdería el
  // faltante, que es justo lo único que la caja sirve para detectar.
  @Column('boolean', { default: false })
  cierreForzado: boolean;

  @Column('varchar', { length: 255, nullable: true })
  motivoCierreForzado: string | null;

  // Congelados al cerrar el turno — nunca se recalculan después. Un error encontrado más
  // tarde se corrige con un Movimiento de tipo AJUSTE, no editando estos valores.
  @Column('int', { nullable: true })
  efectivoTeorico: number | null;

  @Column('int', { nullable: true })
  diferencia: number | null;

  @Column('text', { nullable: true })
  observaciones: string | null;

  // La foto del resumen al cerrar (libro-turno.ts): cobros por medio, retiros, vehículos y lo que
  // quedó. Un cierre contado no se vuelve a tomar; un corte de las 00:00 se completa con lo que llega
  // sin conexión. Null en turnos abiertos y en los cerrados antes de 12/2026 (se calculan en vivo).
  @Column('jsonb', { nullable: true })
  resumenCierre: ResumenCierre | null;

  @Column('enum', { enum: TURNO_ESTADO, default: 'ABIERTO' })
  estado: TurnoEstado;
}
