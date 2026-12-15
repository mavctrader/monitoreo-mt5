-- El agente puede BORRAR renglones de bots.
--
-- La tabla bots lleva un renglon por GRAFICO abierto. El agente, en
-- sincronizar_bots, sube los graficos que hay ahora y borra los que ya no
-- estan. Ese borrado nunca llego a pasar: la tabla tiene RLS encendido y
-- solo tenia politicas de select, insert y update. Con RLS, un delete sin
-- politica no da error: afecta cero renglones y el agente sigue como si
-- nada.
--
-- Resultado medido el 15/12/2026 en la cuenta FundedNext 12115553: 6
-- graficos abiertos de verdad y 22 renglones en la tabla. Los 16 de mas
-- eran graficos cerrados hace semanas -NDX100 y SPX500 del par 4-, y por
-- ellos el panel mostraba como activos dos simbolos que esa cuenta ya no
-- opera.
--
-- El permiso de tabla ya estaba (authenticated tiene DELETE sobre bots);
-- lo que faltaba era la politica.
--
-- Correr en el SQL Editor de Supabase (rol postgres). Se puede repetir.

do $$
begin
  if not exists (select 1 from pg_policies
                  where tablename = 'bots' and policyname = 'agente_delete_bots') then
    create policy "agente_delete_bots" on bots
      for delete to authenticated
      using (auth.uid() = '915a8e29-26b1-4354-be41-bca373f7470d');
  end if;
end $$;

select coalesce(string_agg(policyname || ' [' || cmd || ']', ' | ' order by policyname),
                'SIN NINGUNA POLITICA') as politicas_de_bots
  from pg_policies
 where tablename = 'bots';
