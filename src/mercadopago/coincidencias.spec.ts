import {
  ANTERIORES_MS,
  GRACIA_PAGO_TARDIO_MS,
  IntentoParaDecidir,
  TransferenciaParaDecidir,
  camposDelPagador,
  datosDelPagador,
  decidir,
  esAnteriorElegible,
  esTransferenciaRecibida,
} from './coincidencias';

const T0 = new Date('2026-10-06T15:00:00Z');
const en = (segundos: number) => new Date(T0.getTime() + segundos * 1000);

const intento = (
  id: string,
  extra: Partial<IntentoParaDecidir> = {},
): IntentoParaDecidir => ({
  id,
  importe: 3500,
  moneda: 'ARS',
  estado: 'ESPERANDO',
  buscarDesde: en(-60),
  cerradoEl: null,
  ...extra,
});

const transferencia = (
  operacionId: string,
  extra: Partial<TransferenciaParaDecidir> = {},
): TransferenciaParaDecidir => ({
  operacionId,
  importe: 3500,
  moneda: 'ARS',
  fechaOperacion: en(20),
  estado: 'DISPONIBLE',
  ...extra,
});

// Lo que devolvió MercadoPago en la prueba real (05/10/2026), recortado a lo que se mira.
const alCvu = {
  collector_id: 111,
  status: 'approved',
  currency_id: 'ARS',
  transaction_amount: 15,
  operation_type: 'account_fund',
  payment_type_id: 'bank_transfer',
  payment_method_id: 'cvu',
  point_of_interaction: { type: 'PSP_TRANSFER' },
};

describe('Qué cuenta como transferencia recibida', () => {
  test('la transferencia al CVU de la prueba real', () => {
    expect(esTransferenciaRecibida(alCvu, '111')).toBe(true);
  });

  test('una transferencia entre cuentas de MercadoPago', () => {
    expect(
      esTransferenciaRecibida(
        {
          collector_id: 111,
          status: 'approved',
          currency_id: 'ARS',
          transaction_amount: 10,
          operation_type: 'money_transfer',
          payment_type_id: 'account_money',
        },
        '111',
      ),
    ).toBe(true);
  });

  test.each([
    ['otra cuenta la cobró', { collector_id: 222 }],
    ['sin cobrador informado', { collector_id: undefined }],
    ['pendiente', { status: 'pending' }],
    ['rechazada', { status: 'rejected' }],
    ['en dólares', { currency_id: 'USD' }],
    ['sin importe', { transaction_amount: 0 }],
    ['generada por el sistema (QR)', { external_reference: 'cobro-1' }],
    [
      'tarjeta de crédito',
      {
        operation_type: 'regular_payment',
        payment_type_id: 'credit_card',
        point_of_interaction: { type: 'CHECKOUT' },
      },
    ],
    [
      'suscripción',
      {
        operation_type: 'recurring_payment',
        payment_type_id: 'credit_card',
        point_of_interaction: { type: 'SUBSCRIPTIONS' },
      },
    ],
    [
      'pago con QR en un local',
      {
        operation_type: 'regular_payment',
        payment_type_id: 'account_money',
        point_of_interaction: { type: 'INSTORE' },
      },
    ],
    [
      'PSP_TRANSFER que no es bank_transfer',
      { payment_type_id: 'account_money' },
    ],
  ])('queda afuera: %s', (_, cambio) => {
    expect(esTransferenciaRecibida({ ...alCvu, ...cambio }, '111')).toBe(false);
  });
});

describe('Cuándo se confirma sola y cuándo pasa a revisión', () => {
  test('una transferencia y un solo cobro esperándola: se confirma', () => {
    const a = intento('a');
    expect(decidir(a, [transferencia('op1')], [a])).toEqual({
      tipo: 'CONFIRMAR',
      operacionId: 'op1',
    });
  });

  test('todavía no entró nada: espera', () => {
    const a = intento('a');
    expect(decidir(a, [], [a])).toEqual({ tipo: 'ESPERAR' });
  });

  test('dos transferencias del mismo importe: revisión con las dos', () => {
    const a = intento('a');
    expect(
      decidir(
        a,
        [
          transferencia('op1'),
          transferencia('op2', { fechaOperacion: en(40) }),
        ],
        [a],
      ),
    ).toEqual({
      tipo: 'REVISION',
      motivo: 'VARIAS_TRANSFERENCIAS',
      operaciones: ['op1', 'op2'],
    });
  });

  test('una transferencia y dos cobros del mismo importe (aunque sean de otra playa): revisión', () => {
    const a = intento('a');
    const otraPlaya = intento('b', { buscarDesde: en(-30) });
    expect(decidir(a, [transferencia('op1')], [a, otraPlaya])).toMatchObject({
      tipo: 'REVISION',
      motivo: 'VARIOS_COBROS',
    });
  });

  test('otro importe no compite', () => {
    const a = intento('a');
    const b = intento('b', { importe: 4000 });
    expect(decidir(a, [transferencia('op1')], [a, b])).toMatchObject({
      tipo: 'CONFIRMAR',
    });
    expect(
      decidir(a, [transferencia('op1', { importe: 3500.5 })], [a]),
    ).toEqual({ tipo: 'ESPERAR' });
  });

  test('una transferencia ya usada no se vuelve a ofrecer', () => {
    const a = intento('a');
    expect(
      decidir(a, [transferencia('op1', { estado: 'USADA' })], [a]),
    ).toEqual({ tipo: 'ESPERAR' });
  });

  test('una transferencia anterior al período de búsqueda no cuenta', () => {
    const a = intento('a');
    expect(
      decidir(a, [transferencia('op1', { fechaOperacion: en(-61) })], [a]),
    ).toEqual({ tipo: 'ESPERAR' });
  });

  test('un cobro cancelado hace poco compite: un pago tardío no se le da al siguiente', () => {
    const a = intento('a', { buscarDesde: en(0) });
    const cancelado = intento('b', {
      estado: 'CANCELADO',
      buscarDesde: en(-300),
      cerradoEl: en(-10),
    });
    expect(decidir(a, [transferencia('op1')], [a, cancelado])).toMatchObject({
      tipo: 'REVISION',
      motivo: 'VARIOS_COBROS',
    });
    const viejo = {
      ...cancelado,
      cerradoEl: new Date(en(20).getTime() - GRACIA_PAGO_TARDIO_MS - 1000),
    };
    expect(decidir(a, [transferencia('op1')], [a, viejo])).toMatchObject({
      tipo: 'CONFIRMAR',
    });
  });

  test('un cobro abandonado (abierto pasada su espera, nadie lo consulta) compite solo hasta la gracia después de vencer', () => {
    const a = intento('a', { buscarDesde: en(0) });
    // Venció hace casi 42 minutos: la transferencia (en 20 s) entró pasada su gracia de 30.
    const abandonado = intento('b', { buscarDesde: en(-3000), venceEl: en(-2500) });
    expect(decidir(a, [transferencia('op1')], [a, abandonado])).toEqual({ tipo: 'CONFIRMAR', operacionId: 'op1' });
    expect(decidir(a, [transferencia('op1')], [a, { ...abandonado, estado: 'REVISION' }])).toMatchObject({ tipo: 'CONFIRMAR' });
    // Venció hace un minuto: puede ser su pago tardío.
    expect(decidir(a, [transferencia('op1')], [a, { ...abandonado, venceEl: en(-60) }])).toMatchObject({
      tipo: 'REVISION',
      motivo: 'VARIOS_COBROS',
    });
  });

  test('para sí mismo, un cobro pasado su espera sigue buscando: vence cuando se lo consulta', () => {
    const a = intento('a', { venceEl: en(-3000) });
    expect(decidir(a, [transferencia('op1')], [a])).toEqual({ tipo: 'CONFIRMAR', operacionId: 'op1' });
  });

  test('un cobro ya confirmado no compite', () => {
    const a = intento('a');
    const b = intento('b', { estado: 'CONFIRMADO', cerradoEl: en(5) });
    expect(decidir(a, [transferencia('op1')], [a, b])).toMatchObject({
      tipo: 'CONFIRMAR',
    });
  });

  test('una transferencia que ya quedó en revisión no se confirma sola', () => {
    const a = intento('a');
    expect(
      decidir(a, [transferencia('op1', { estado: 'REVISION' })], [a]),
    ).toMatchObject({ tipo: 'REVISION', motivo: 'YA_EN_REVISION' });
  });

  test('un cobro en revisión no se confirma solo aunque quede una sola opción', () => {
    const a = intento('a', { estado: 'REVISION' });
    expect(decidir(a, [transferencia('op1')], [a])).toEqual({
      tipo: 'REVISION',
      motivo: 'YA_EN_REVISION',
      operaciones: ['op1'],
    });
  });
});

describe('Quién pagó', () => {
  test('toma el nombre del pagador, o lo busca en los datos bancarios y en cualquier rama', () => {
    expect(
      datosDelPagador({
        payer: {
          first_name: 'Ana',
          last_name: 'Paz',
          identification: { type: 'DNI', number: '1' },
        },
      }),
    ).toEqual({ nombre: 'Ana Paz', documento: 'DNI 1', entidad: null });
    expect(
      datosDelPagador({
        point_of_interaction: {
          transaction_data: {
            bank_info: {
              payer: {
                account_holder_name: 'Ignacio Gaute',
                long_name: 'Banco X',
              },
            },
          },
        },
      }),
    ).toEqual({ nombre: 'Ignacio Gaute', documento: null, entidad: 'Banco X' });
    expect(
      datosDelPagador({ metadata: { origen: { sender_name: 'Juan' } } }).nombre,
    ).toBe('Juan');
    expect(datosDelPagador(undefined)).toEqual({
      nombre: null,
      documento: null,
      entidad: null,
    });
  });

  test('los campos del pagador no incluyen cuentas, CBU, CVU ni email', () => {
    const campos = camposDelPagador({
      payer: {
        first_name: 'Ana',
        email: 'a@x.com',
        identification: { number: '1' },
      },
      point_of_interaction: {
        transaction_data: {
          bank_info: { payer: { account_id: '000123', long_name: 'Banco X' } },
        },
      },
      transaction_amount: 15,
    });
    expect(campos.map((c) => c.ruta)).toEqual([
      'payer.first_name',
      'payer.identification.number',
      'point_of_interaction.transaction_data.bank_info.payer.long_name',
    ]);
  });
});

describe('Transferencias anteriores: solo para elegir a mano y sin poder usarlas dos veces', () => {
  // Abierto en T0, busca solo desde 5 minutos antes; lo anterior, hasta 30 minutos antes.
  const abierto = (id: string, extra: Partial<IntentoParaDecidir> = {}) =>
    intento(id, {
      createdAt: T0,
      buscarDesde: en(-300),
      registrationId: `estadia-${id}`,
      tipo: 'HORA',
      ...extra,
    });
  const antes = (minutos: number, extra: Partial<TransferenciaParaDecidir> = {}) =>
    transferencia(`op-${minutos}`, { fechaOperacion: en(-minutos * 60), ...extra });

  test('la de 10 minutos antes se ofrece; la de 31 no, y la que está en su búsqueda tampoco (esa la decide decidir)', () => {
    const a = abierto('a');
    expect(esAnteriorElegible(a, antes(10), [a])).toBe(true);
    expect(esAnteriorElegible(a, antes(31), [a])).toBe(false);
    expect(esAnteriorElegible(a, antes(2), [a])).toBe(false);
  });

  test('nunca una usada, una en revisión de otro cobro o de otro importe', () => {
    const a = abierto('a');
    expect(esAnteriorElegible(a, antes(10, { estado: 'USADA' }), [a])).toBe(false);
    expect(esAnteriorElegible(a, antes(10, { estado: 'REVISION' }), [a])).toBe(false);
    expect(esAnteriorElegible(a, antes(10, { importe: 3600 }), [a])).toBe(false);
  });

  test('con otro auto del mismo importe esperando, no se le ofrece a ninguno', () => {
    const a = abierto('a');
    const b = abierto('b', { createdAt: en(60), buscarDesde: en(-240) });
    const t = antes(10);
    expect(esAnteriorElegible(a, t, [a, b])).toBe(false);
    expect(esAnteriorElegible(b, t, [a, b])).toBe(false);
  });

  test('tampoco si otro cobro la tiene en su búsqueda, o se canceló hace poco y puede ser su pago tardío', () => {
    const a = abierto('a');
    const esperando = abierto('b', { createdAt: en(-700), buscarDesde: en(-1000) });
    expect(esAnteriorElegible(a, antes(10), [a, esperando])).toBe(false);
    const cancelado = abierto('c', {
      estado: 'CANCELADO',
      createdAt: en(-900),
      buscarDesde: en(-1200),
      cerradoEl: en(-800),
    });
    expect(esAnteriorElegible(a, antes(10), [a, cancelado])).toBe(false);
  });

  test('un cobro de otro importe, uno ya confirmado o uno de la misma estadía no la bloquean', () => {
    const a = abierto('a');
    const otroImporte = abierto('b', { importe: 5000 });
    const confirmado = abierto('c', { estado: 'CONFIRMADO' });
    const mismaEstadia = abierto('d', {
      estado: 'CANCELADO',
      registrationId: 'estadia-a',
      cerradoEl: en(-30),
      createdAt: en(-120),
      buscarDesde: en(-420),
    });
    expect(esAnteriorElegible(a, antes(10), [a, otroImporte, confirmado, mismaEstadia])).toBe(true);
  });

  test('un cobro cerrado hace más de la gracia ya no la reclama', () => {
    const a = abierto('a');
    const viejo = abierto('b', {
      estado: 'VENCIDO',
      createdAt: en(-3000),
      buscarDesde: en(-3300),
      cerradoEl: en(-2500),
    });
    // El otro cerró hace casi 42 minutos: la transferencia de hace 10 entró pasada su gracia de 30.
    expect(esAnteriorElegible(a, antes(10), [a, viejo])).toBe(true);
    expect(GRACIA_PAGO_TARDIO_MS).toBe(ANTERIORES_MS);
  });

  test('un cobro abandonado (sigue abierto, venció hace rato) tampoco: antes la escondía para siempre', () => {
    const a = abierto('a');
    const abandonado = abierto('b', { createdAt: en(-3000), buscarDesde: en(-3300), venceEl: en(-2500) });
    expect(esAnteriorElegible(a, antes(10), [a, abandonado])).toBe(true);
    expect(esAnteriorElegible(a, antes(10), [a, { ...abandonado, venceEl: en(-900) }])).toBe(false);
  });
});
