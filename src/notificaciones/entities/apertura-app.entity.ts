import { Column, Entity, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { User } from 'src/users/entities/user.entity';

export const SISTEMAS = ['ios', 'android', 'computadora'] as const;
export type Sistema = (typeof SISTEMAS)[number];

// La última vez que una persona abrió el sistema en cada tipo de equipo, desde el ícono instalado o
// desde el navegador. El celular no avisa si la app está instalada: se sabe cuando la abren así.
@Entity({ name: 'aperturas_app' })
export class AperturaApp {
  @PrimaryColumn('uuid') usuarioId: string;
  @ManyToOne(() => User, { onDelete: 'CASCADE' }) @JoinColumn({ name: 'usuarioId' }) usuario: User;
  @PrimaryColumn('varchar', { length: 12 }) sistema: Sistema;
  @PrimaryColumn('boolean') instalada: boolean;
  @Column('timestamptz', { default: () => 'now()' }) ultimaVez: Date;
}
