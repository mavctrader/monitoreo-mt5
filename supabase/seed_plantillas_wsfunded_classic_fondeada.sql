-- WSFunded, plan "Classic Two Phase", fase Fondeada: arreglo.
--
-- La fila tenia 4% de perdida diaria y 12% de drawdown. Esos son los numeros
-- del plan STELLAR, no del Classic; se habian copiado al sitio equivocado.
-- Lo corrige el usuario el 18/12/2026, y coincide con el tablero de su
-- cuenta fondeada nueva (la 206399, de 50 000):
--   perdida diaria  5%  (2 500)
--   perdida maxima  8%  (4 000, nivel 46 000)
--   30 dias de inactividad
--
-- Los mismos 5 y 8 que ya tenian las dos fases de challenge de este plan:
-- en Classic el drawdown no cambia al pasar a fondeada.
--
-- El reparto se deja en el 80% que ya estaba. La idea de trade queda vacia:
-- el tablero de la cuenta fondeada no la muestra, y las de challenge llevan
-- 2,5% -no se copia un numero de una fase a otra sin verlo.
--
-- Correr en el SQL Editor de Supabase (rol postgres). Se puede repetir.

update reglas_plantillas
   set perdida_diaria_max_pct = 5,
       drawdown_max_pct       = 8
 where prop_firm = 'WSFunded'
   and plan      = 'Classic Two Phase'
   and fase      = 'Fondeada';

select prop_firm, plan, fase, perdida_diaria_max_pct, drawdown_max_pct,
       objetivo_fase_pct, trade_idea_pct, reparto_pct
  from reglas_plantillas
 where prop_firm = 'WSFunded'
 order by plan, fase;
