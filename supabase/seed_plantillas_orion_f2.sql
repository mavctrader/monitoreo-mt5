-- Orion Funded, plan "Orion Standard Swing", SEGUNDA fase.
--
-- Los limites son los de su tablero el 3/12/2026 (cuenta 320544 del portal,
-- 50K, Evaluation Phase 2):
--   perdida diaria   5%  (2 500, nivel 47 500)
--   perdida maxima   8%  (4 000, nivel fijo 46 000, o sea estatico)
--   objetivo        5%  (2 500)   <- unico cambio real frente a la fase 1,
--                                    que pide 8%
--   4 dias minimos de trading
--   el dia cierra a las 00:06 UTC, igual que en la fase 1
--
-- El reparto es el 80% que publica el centro de ayuda de la firma.
--
-- La idea de trade queda vacia: la mitad de la diaria es regla de WSFunded,
-- no de Orion.
--
-- Corrido el 3/12/2026.

insert into reglas_plantillas
  (prop_firm, plan, fase, perdida_diaria_max_pct, drawdown_max_pct,
   objetivo_fase_pct, min_dias_trading, trade_idea_pct, reparto_pct,
   hora_reset, zona_horaria, drawdown_trailing)
values
  ('Orion Funded', 'Orion Standard Swing', 'Challenge F2', 5, 8, 5, 4,
   null, 80, '00:06', 'UTC', false)
on conflict (prop_firm, plan, fase) do update set
  perdida_diaria_max_pct = excluded.perdida_diaria_max_pct,
  drawdown_max_pct       = excluded.drawdown_max_pct,
  objetivo_fase_pct      = excluded.objetivo_fase_pct,
  min_dias_trading       = excluded.min_dias_trading,
  reparto_pct            = excluded.reparto_pct,
  hora_reset             = excluded.hora_reset,
  zona_horaria           = excluded.zona_horaria,
  drawdown_trailing      = excluded.drawdown_trailing;

select prop_firm, plan, fase, perdida_diaria_max_pct, drawdown_max_pct,
       objetivo_fase_pct, min_dias_trading, trade_idea_pct, reparto_pct,
       hora_reset, zona_horaria
  from reglas_plantillas
 where prop_firm = 'Orion Funded'
 order by fase;
