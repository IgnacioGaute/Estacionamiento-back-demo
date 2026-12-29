import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { User } from 'src/users/entities/user.entity';

// Un celular o computadora donde un administrador activó las notificaciones. El endpoint es la
// dirección que da el navegador para ese dispositivo: uno solo por fila, de quien lo activó último.
@Entity({ name: 'dispositivos_push' })
export class DispositivoPush {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Index('dispositivos_push_usuario') @Column('uuid') usuarioId: string;
  @ManyToOne(() => User, { onDelete: 'CASCADE' }) @JoinColumn({ name: 'usuarioId' }) usuario: User;
  @Index('dispositivos_push_endpoint', { unique: true }) @Column('text') endpoint: string;
  @Column('varchar', { length: 200 }) p256dh: string;
  @Column('varchar', { length: 100 }) auth: string;
  // La versión de la sesión que lo activó: al cambiar la contraseña o el rol deja de recibir hasta
  // que la persona vuelva a entrar en ese dispositivo.
  @Column('int', { default: 0 }) authVersion: number;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt: Date;
}
