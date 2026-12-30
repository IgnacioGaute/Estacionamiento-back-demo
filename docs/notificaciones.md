# Notificaciones y avisos de la plataforma

Tres cosas que comparten el mismo camino: lo que se notifica **siempre queda antes en Avisos** (`notes`) y la
notificación en el celular o la computadora es un extra. Si el envío falla, el aviso ya está publicado.

## Quién ve qué

- `notes."soloAdmin"`: avisos de la administración. El operador (`USER`) no los ve en la cartelera, ni en los conteos,
  ni pidiéndolos por id (`VISIBLE` y `esOperador` en `src/notes/notes.service.ts`). Lo anterior a la migración
  `1790000064000` sigue siendo de todo el equipo.
- Activar notificaciones: solo `ADMIN` y `SUPER_ADMIN`. `NotificacionesController` no está en `OPERATOR_ENDPOINTS` y el
  envío vuelve a mirar rol, empresa y `authVersion`: quien dejó de administrar o cambió la contraseña deja de recibir
  hasta entrar de nuevo en ese equipo.

## Avisos de inquilinos (`avisos-inquilinos.service.ts`)

Cada hora de 9 a 20 (Argentina), sobre las playas de empresas activas, con cobro y con Inquilinos prendido:

| Aviso | Cuándo | Clave (`sourceKey`) |
| --- | --- | --- |
| Deuda vencida de inquilinos | Al día siguiente del vencimiento, y al pasar de 30 y de 60 días | `inquilinos:deudas:<playa>:<día>` |
| Resumen de inquilinos | Los lunes, en lugar del anterior: todos los que deben, con su último pago y cuántos no pagan hace más de 30 días | la misma |
| Abonos sin cargar | Desde el día 5, una vez por semana hasta que se carguen | `inquilinos:abonos:<playa>:<mes>:<semana>` |

Correr cada hora es para recuperarse de una caída: la clave única y un lock por playa evitan duplicados, también con dos
instancias. Lo ya avisado se guarda en `deudas_vistas` a nombre de `SISTEMA` (un id que no es de nadie), sin tocar lo que
vio cada administrador. La notificación no lleva nombres ni importes, porque se ve con el celular bloqueado.

## Lo que pasa en la playa

Usan `notificar` de `publishAutomaticNote` (sale después del COMMIT, si el aviso se publicó o cambió) o
`avisarAdministradores` (`avisar-plataforma.ts`). No le llegan a quien lo hizo:

| Notificación | Cuándo |
| --- | --- |
| Turno cerrado con diferencia / Caja abierta con diferencia | Al cerrar o al abrir, si no coincide. No va cuando solo se corrigió el conteo |
| Caja sin cerrar (`cajas-sin-cerrar.service.ts`, solo administración) | Desde que la misma caja (`cash_sessions`) lleva 24 horas abierta, una vez por cada día. Es un solo aviso por apertura, que se actualiza. Al operador no se le notifica: se lo recuerda su botón de turno en el inicio y «Mi turno» |
| Aviso de … | Cuando alguien del equipo publica un aviso; lleva su texto. Editarlo no vuelve a notificar |

## El plan de la empresa (`avisos-plan.service.ts`)

Cada hora de 9 a 20, a la administración de cada empresa, con las mismas fechas y los mismos días que la franja de arriba
de la pantalla (`situacionDeCuenta` y `cuentaConAlerta`): 3 días antes de que termine la prueba o venza el plan, el día que
vence, con el primer día de atraso (con la fecha en que se suspende), el día antes de la suspensión y al suspenderse por
falta de pago. Con débito automático solo si MercadoPago no pudo cobrar. No avisa a las bonificadas, sin activar o
suspendidas a mano.

Es un aviso por vencimiento en cada playa (`plan:<empresa>:<vencimiento>:<playa>`, tipo `PLATAFORMA`, solo administración)
que se actualiza al cambiar de etapa, y una sola notificación por administrador, que abre la pantalla de pago. Días de
gracia nuevos corren la fecha de suspensión y vuelven a avisar. Al pagar deja de estar para revisar. No lleva importes.

## Avisos de la plataforma

Plataforma → Avisos (`/admin/avisos`), solo super admin: `GET|POST /tenancy/avisos`. El `POST` recibe
`{ id, titulo, mensaje, paraTodas | empresaIds }`; `id` lo genera la pantalla y reintentar no lo manda dos veces. Cada
playa recibe su copia en `notes` (`sourceType = 'PLATAFORMA'`, `sourceId` = el aviso) y cada administrador una sola
notificación. Leerlo en una playa lo marca en las demás de la empresa. Una empresa suspendida lo recibe y lo puede leer;
una dada de baja, no; una sin playas se informa en `sinPlaya`. No se edita ni se borra.

Al super admin le llegan las transferencias del plan para revisar y las cuentas suspendidas por falta de pago
(`avisar-plataforma.ts`).

## Quién las tiene activadas y quién usa la app

Plataforma → Empresas → la empresa → Usuarios (`GET /tenancy/avisos/dispositivos/:empresaId`, solo super admin): de cada
usuario, en cuántos equipos le llegan las notificaciones (los que hoy las recibirían) y desde dónde abre el sistema.

El celular no informa si la app está instalada. Se sabe cuando la abren desde el ícono: el front lo manda una vez por día y
por equipo (`POST /notificaciones/apertura`, cualquier rol) y `aperturas_app` guarda la última vez de cada combinación de
persona, sistema (`ios`, `android`, `computadora`) e instalada o navegador. Quien la desinstala no se detecta: solo deja de
actualizarse la fecha.

## Envío (Web Push)

Variables del backend; sin ellas las notificaciones quedan apagadas y la pantalla no las ofrece, pero los avisos se
publican igual:

- `VAPID_PUBLIC_KEY` y `VAPID_PRIVATE_KEY`: se generan una vez con `npx web-push generate-vapid-keys`. Cambiarlas obliga a
  cada equipo a suscribirse de nuevo (lo hace solo al abrir el sistema).
- `VAPID_SUBJECT`: contacto para los servicios de notificaciones, `https://…` o `mailto:…`. Sin esta se usa
  `PLATAFORMA_URL_FRONT`.

`dispositivos_push` guarda un equipo por fila, sin permisos para `parking_scoped`. Solo se aceptan direcciones de los
servicios de los navegadores (`endpointValido`): el servidor les hace un pedido. Un 404 o 410 borra el equipo. Cerrar
sesión lo quita, y si entra un operador en un equipo que tenía notificaciones, el navegador las corta.

En el iPhone solo funcionan con el sistema agregado a la pantalla de inicio (iOS 16.4 o posterior). El cartel del front
(`components/app-instalada/cartel-app.tsx`) muestra los pasos para instalar en el celular y, ya instalado, activar las
notificaciones. Tocar una notificación abre `/notes?playa=<id>`: si es de otra playa se ofrece cambiar, nunca se cambia sola.

## Pruebas

`node --test test/notificaciones.integration.cjs` (después de `pnpm build`): PostgreSQL temporal, sin salir a la red. La
llegada real al celular se prueba con «Probar notificaciones» en el menú de la cuenta.
