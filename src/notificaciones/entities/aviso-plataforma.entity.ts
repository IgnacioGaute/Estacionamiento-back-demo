import { Column, CreateDateColumn, Entity, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { User } from 'src/users/entities/user.entity';

// Un mensaje del super admin a una o varias empresas. Lo que lee cada administrador es la copia de
// su playa en notes (sourceType PLATAFORMA, sourceId = este id).
@Entity({ name: 'avisos_plataforma' })
export class AvisoPlataforma {
  // Lo genera quien envía: reintentar el mismo envío no lo publica dos veces.
  @PrimaryColumn('uuid') id: string;
  @Column('varchar', { length: 80 }) titulo: string;
  @Column('text') mensaje: string;
  @Column('boolean', { default: false }) paraTodas: boolean;
  @Column('uuid', { nullable: true }) autorId: string | null;
  @ManyToOne(() => User, { nullable: true, onDelete: 'SET NULL' }) @JoinColumn({ name: 'autorId' }) autor: User | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
}
