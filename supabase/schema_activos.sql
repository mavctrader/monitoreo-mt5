-- Resultado por activo de cada cuenta: cuánto le suma o le resta cada
-- símbolo al portafolio, con sus costos y su peor caída a la vista.
--
-- Pensado para las cuentas de capital inversor (Darwinex Zero), que se
-- manejan como un portafolio y no como una cuenta de fondeo: ahí lo que
-- interesa no es el colchón contra un límite, sino qué instrumento aporta.
--
-- Sirve igual para cualquier cuenta, así que la vista no filtra por tipo.
--
-- Correr en el SQL Editor de Supabase (rol postgres). El archivo entero se
-- puede volver a correr cuantas veces haga falta: las vistas se reemplazan en
-- el sitio, sin tirarlas. Tirarlas no se puede: resumen_activos cuelga de
-- drawdown_activos y Postgres no deja.

-- El swap que llevan acumulado las posiciones todavía abiertas. Lo reporta
-- el recolector de capital inversor; los otros no lo mandan y queda vacío.
alter table posiciones add column if not exists swap numeric;

-- Numero magico del EA que abrio la operacion: identifica al robot.
alter table posiciones  add column if not exists magic bigint;
alter table operaciones add column if not exists magic bigint;

-- Peor caída de cada activo desde su mejor momento, y cuándo tocó fondo.
-- Se arma con la curva de resultado acumulado de ese símbolo, operación
-- cerrada tras operación cerrada.
create or replace view drawdown_activos
with (security_invoker = true) as
with curva as (
  select
    o.cuenta_id,
    o.simbolo,
    o.cerrada_en,
    sum(coalesce(o.beneficio, 0) + coalesce(o.comision, 0) + coalesce(o.swap, 0))
      over (partition by o.cuenta_id, o.simbolo
            order by o.cerrada_en, o.ticket
            rows between unbounded preceding and current row) as acumulado
  from operaciones o
  where o.simbolo is not null and o.cerrada_en is not null
),
con_pico as (
  select
    c.*,
    -- El pico arranca en cero: si la primera operación ya pierde, esa
    -- pérdida es drawdown igual.
    greatest(0, max(c.acumulado) over (
      partition by c.cuenta_id, c.simbolo
      order by c.cerrada_en
      rows between unbounded preceding and current row)) as pico
  from curva c
)
select distinct on (cuenta_id, simbolo)
  cuenta_id,
  simbolo,
  (acumulado - pico) as drawdown_max,
  cerrada_en as drawdown_en
from con_pico
order by cuenta_id, simbolo, (acumulado - pico) asc, cerrada_en asc;


-- Lo mismo pero para la cuenta entera: la peor caída del portafolio.
-- No es la suma de las caídas de cada activo -esas pasan en momentos
-- distintos y se tapan entre ellas-, sino la caída de la curva combinada.
create or replace view drawdown_cuenta
with (security_invoker = true) as
with curva as (
  select
    o.cuenta_id,
    o.cerrada_en,
    sum(coalesce(o.beneficio, 0) + coalesce(o.comision, 0) + coalesce(o.swap, 0))
      over (partition by o.cuenta_id
            order by o.cerrada_en, o.ticket
            rows between unbounded preceding and current row) as acumulado
  from operaciones o
  where o.cerrada_en is not null
),
con_pico as (
  select
    c.*,
    greatest(0, max(c.acumulado) over (
      partition by c.cuenta_id
      order by c.cerrada_en
      rows between unbounded preceding and current row)) as pico
  from curva c
)
select distinct on (cuenta_id)
  cuenta_id,
  (acumulado - pico) as drawdown_max,
  cerrada_en as drawdown_en
from con_pico
order by cuenta_id, (acumulado - pico) asc, cerrada_en asc;


create or replace view resumen_activos
with (security_invoker = true) as
select
  t.cuenta_id,
  t.simbolo,
  t.cerradas,
  t.abiertas,
  t.beneficio,
  t.flotante,
  t.comision,
  t.swap,
  t.spread,
  t.neto,
  t.hoy,
  t.magics,
  t.ultima,
  -- Un activo sigue en la cartera si tiene una posicion viva, o un grafico
  -- abierto CON UN BOT ENCIMA. Si no, le sacaste el bot: se muestra apagado,
  -- con lo que dejo y la fecha en que se retiro.
  --
  -- El grafico abierto solo no alcanza, y esto es lo que cambio el
  -- 14/12/2026: un grafico vacio, sin ningun EA, no es un activo en cartera.
  -- La tabla `bots` lleva un renglon por GRAFICO, no por bot, y le quedan
  -- nulos el nombre y el magico cuando el grafico no tiene experto. Con la
  -- condicion vieja, un simbolo del que ya retiraste el bot seguia contando
  -- como vivo mientras no cerraras tambien su grafico.
  --
  -- El reparo: hay terminales cuyo recolector todavia no reporta que EA tiene
  -- cada grafico (los de Darwinex en la VPS A, que guardan la plantilla con
  -- el nombre viejo y el agente las ignora a proposito). De esas cuentas NO
  -- llega un solo nombre, y aplicarles la regla estricta apagaria su cartera
  -- entera. Asi que la regla solo se aplica a las cuentas de las que si llega
  -- algun nombre: donde no se sabe, no se apaga nada.
  (t.abiertas > 0 or exists (
     select 1 from bots b
      where b.cuenta_id = t.cuenta_id and b.simbolo = t.simbolo
        and (coalesce(b.nombre, '') <> ''
             or not exists (select 1 from bots b2
                             where b2.cuenta_id = t.cuenta_id
                               and coalesce(b2.nombre, '') <> '')))) as en_cartera,
  dd.drawdown_max,
  dd.drawdown_en
from (
  select
    x.cuenta_id,
    x.simbolo,
    sum(x.cerradas)::int as cerradas,
    sum(x.abiertas)::int as abiertas,
    sum(x.beneficio)     as beneficio,
    sum(x.flotante)      as flotante,
    sum(x.comision)      as comision,
    sum(x.swap)          as swap,
    sum(x.spread)        as spread,
    -- Lo que dejó el activo en el día de hoy, contado en UTC. Son las
    -- operaciones que se cerraron hoy: no hay prop firm que imponga una
    -- hora de reset en una cuenta de portafolio.
    sum(x.hoy)           as hoy,
    max(x.ultima)        as ultima,
    -- Los numeros magicos que operaron ese simbolo: dicen que robot es.
    -- Se descarta el 0, que es una operacion abierta a mano.
    string_agg(distinct x.magic::text, ', ')
      filter (where x.magic is not null and x.magic <> 0) as magics,
    -- Lo que el activo le pone o le saca al portafolio. La comisión ya viene
    -- en negativo y el swap con su signo, así que se suman.
    --
    -- El spread NO se resta acá a propósito: es lo que costó cruzar la
    -- horquilla al abrir, y eso ya está metido en el precio de entrada, o sea
    -- ya está descontado del beneficio. Se muestra aparte para saber cuánto
    -- del resultado se fue en eso, pero restarlo otra vez sería contarlo dos
    -- veces.
    sum(x.beneficio) + sum(x.flotante) + sum(x.comision) + sum(x.swap) as neto
  from (
    -- Operaciones ya cerradas
    select
      o.cuenta_id, o.simbolo,
      1 as cerradas, 0 as abiertas,
      coalesce(o.beneficio, 0) as beneficio,
      0::numeric as flotante,
      coalesce(o.comision, 0) as comision,
      coalesce(o.swap, 0) as swap,
      0::numeric as spread,
      case
        when o.cerrada_en is not null
         and (o.cerrada_en at time zone 'UTC')::date = (now() at time zone 'UTC')::date
        then coalesce(o.beneficio, 0) + coalesce(o.comision, 0) + coalesce(o.swap, 0)
        else 0
      end as hoy,
      o.cerrada_en as ultima,
      o.magic
    from operaciones o
    where o.simbolo is not null

    union all

    -- Posiciones todavía abiertas: entran por el flotante, y con el swap que
    -- ya llevan acumulado sin haberse cerrado
    select
      p.cuenta_id, p.simbolo,
      0, 1,
      0::numeric,
      coalesce(p.beneficio, 0),
      0::numeric,
      coalesce(p.swap, 0),
      0::numeric,
      0::numeric,
      null::timestamptz,
      p.magic
    from posiciones p
    where p.simbolo is not null

    union all

    -- Spread medido por el recolector al abrir cada posición
    select
      s.cuenta_id, s.simbolo,
      0, 0,
      0::numeric, 0::numeric, 0::numeric, 0::numeric,
      coalesce(s.costo, 0),
      0::numeric,
      null::timestamptz,
      null::bigint
    from spreads s
    where s.simbolo is not null
  ) x
  group by x.cuenta_id, x.simbolo
) t
left join drawdown_activos dd
       on dd.cuenta_id = t.cuenta_id and dd.simbolo = t.simbolo;


-- Desde el 30/10/2026 Supabase ya no reparte permisos solo al crear algo en
-- public: al volver a crear una vista hay que repetir el grant o el panel
-- deja de verla. Ver grants.sql.
grant select on public.drawdown_activos to authenticated;
grant select on public.drawdown_cuenta  to authenticated;
grant select on public.resumen_activos  to authenticated;
