import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { Playa } from 'src/tenancy/entities/playa.entity';
import { BoxList } from 'src/box-lists/entities/box-list.entity';
import { TICKET_TIME_TYPE, TicketTimeType } from './ticket.constants';

@Entity({ name: 'ticket_registration_for_days' })
export class TicketRegistrationForDay {
  @Column('uuid', { nullable: true }) exitTurnoId: string | null;
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column('uuid', { nullable: true })
  playaId: string | null;

  @ManyToOne(() => Playa, { nullable: true })
  @JoinColumn({ name: 'playaId' })
  playa: Playa | null;
  
  @Column('varchar', { length: 255 })
  description: string;

  @Column('int')
  price: number;

  @Column('int', {nullable:true})
  weeks: number;

  @Column('int', {nullable:true})
  days: number;

  @Column('int', { nullable: true })
  months: number;

  @Column('date', { nullable: true })
  dateNow: string | null;

  // Desde cuándo está el vehículo, si no es cuando se cargó: se olvidaron de cargarlo y se corrigió
  // (corregirPase), o salió de una estadía por hora (pasarAPase). null = desde `createdAt`. El
  // vencimiento se cuenta desde acá; `dateNow` sigue siendo la fecha de alta de la caja.
  @Column('timestamptz', { nullable: true })
  desde: Date | null;

  @Column('enum', { enum: TICKET_TIME_TYPE, nullable:true})
  ticketTimeType: TicketTimeType;

  @Column('varchar', { length: 100, nullable:true })
  firstNameCustomer: string;

  @Column('varchar', { length: 100, nullable:true  })
  lastNameCustomer: string;

  @Column('varchar', { length: 50, nullable:true  })
  vehiclePlateCustomer: string;

  @Column('varchar', { length: 32 })
  vehicleType: string;
  
  @Column('boolean', { nullable: true })
  paid: boolean;

  @Column('boolean', { nullable: true })
  retired: boolean;

  @Column('timestamptz', { nullable: true })
  retiredAt: Date | null;

  @Column('varchar', { length: 255, nullable: true })
  entryOperatorName: string | null;

  @Column('varchar', { length: 255, nullable: true })
  exitOperatorName: string | null;

  @Column('varchar', { length: 255, nullable: true }) paymentOperatorName: string | null;

  // Cobrada en efectivo: lo que el operador declaró recibir y el vuelto que calculó el servidor (ver
  // src/movimientos/efectivo-recibido.ts). Explican el cobro, no suman a la caja. null si no se cobró
  // en efectivo o si es anterior a este dato.
  @Column('int', { nullable: true }) efectivoRecibido: number | null;
  @Column('int', { nullable: true }) vuelto: number | null;

  // Con qué se cobró el abono por día/semana/mes. Se completa al marcarlo pagado (o al crearlo
  // ya pagado); queda en null mientras siga pendiente de cobro.
  @Column('varchar', { length: 20, nullable: true })
  paymentMetodo: 'CASH' | 'TRANSFER' | 'MERCADOPAGO' | null;

  @ManyToOne(() => BoxList, (boxList) => boxList.ticketRegistrationForDays, {onDelete: 'CASCADE'})
  boxList: BoxList;

  @CreateDateColumn()
  createdAt: Date;

}
