-- Fase 15: varias cuentas, cada una con su Moodle, su invitación y su límite de IA.
-- Primero se publica el servidor y después se ejecuta esto (el servidor nuevo funciona antes y después; el anterior, solo antes).
-- Se puede ejecutar más de una vez. No borra ninguna fila.
begin;

-- 1. Entregas y asignaturas: la clave pasa a ser (cuenta, id). Dos personas de la misma clase reciben de Moodle los mismos ids.
do $$
declare v record; r record; v_pk text;
begin
  for v in select * from (values ('entregas', 'uid'), ('asignaturas', 'codigo')) t(tabla, clave) loop
    select conname into v_pk from pg_constraint
      where conrelid = format('public.%I', v.tabla)::regclass and contype = 'p' and array_length(conkey, 1) = 1;
    if v_pk is not null then
      -- cascade: se quitan también las claves ajenas que apuntaban a la clave antigua; se crean otra vez abajo
      execute format('alter table public.%I drop constraint %I cascade', v.tabla, v_pk);
      execute format('alter table public.%I add primary key (user_id, %I)', v.tabla, v.clave);
    end if;
    -- El valor por defecto de la fase 6 (la cuenta principal) ya no hace falta: el servidor escribe siempre la cuenta
    execute format('alter table public.%I alter column user_id drop default', v.tabla);
  end loop;
  alter table public.cambios alter column user_id drop default;
  alter table public.sync_log alter column user_id drop default;

  for r in select * from (values
    ('entregas', 'asignatura_codigo', 'asignaturas', 'codigo', 'on update cascade'),
    ('cambios', 'uid', 'entregas', 'uid', 'on delete cascade'),
    ('bloques_plan', 'task_uid', 'entregas', 'uid', ''),
    ('deuda', 'task_uid', 'entregas', 'uid', ''),
    ('task_logs', 'uid', 'entregas', 'uid', '')) t(hija, columna, madre, clave, regla) loop
    if not exists (select 1 from pg_constraint where conname = r.hija || '_cuenta_' || r.columna || '_fkey') then
      -- not valid: se exige a lo nuevo sin tocar filas antiguas que apunten a otra cuenta
      execute format('alter table public.%I add constraint %I foreign key (user_id, %I) references public.%I (user_id, %I) %s not valid',
        r.hija, r.hija || '_cuenta_' || r.columna || '_fkey', r.columna, r.madre, r.clave, r.regla);
    end if;
  end loop;
end $$;

-- 2. Moodle de cada cuenta. El enlace lleva la clave del calendario: solo lo lee el servidor
create table if not exists public.conexiones_moodle (
  user_id uuid primary key references auth.users(id) on delete cascade,
  url text not null,
  grupo_t text not null default '' check (grupo_t in ('', 'T1', 'T2')),
  grupo_f text not null default '' check (grupo_f in ('', 'F1', 'F2')),
  ultima_sync timestamptz,
  ultimo_error text,
  creado_en timestamptz not null default now()
);

-- 3. Invitaciones: el registro sigue cerrado; se entra con un código de un solo uso creado en la app
create table if not exists public.invitaciones (
  email text primary key check (email = lower(email)),
  codigo_hash text not null,
  caduca_en timestamptz not null,
  intentos integer not null default 0,
  usada_en timestamptz,
  creado_en timestamptz not null default now()
);

-- 4. Llamadas a la IA por cuenta y día
create table if not exists public.uso_ia (
  user_id uuid not null references auth.users(id) on delete cascade,
  dia date not null,
  llamadas integer not null default 0,
  primary key (user_id, dia)
);

alter table public.conexiones_moodle enable row level security;
alter table public.invitaciones enable row level security;
alter table public.uso_ia enable row level security;
-- Sin políticas: solo el servidor
revoke all on public.conexiones_moodle, public.invitaciones, public.uso_ia from public, anon, authenticated;
grant all on public.conexiones_moodle, public.invitaciones, public.uso_ia to service_role;

-- Gasta la invitación. Si el correo ya tiene cuenta devuelve su id (el código sirve para poner otra contraseña).
-- El correo entra en registro_permitido solo ahora: nadie puede adelantarse sabiendo a quién se ha invitado.
create or replace function public.canjear_invitacion(p_email text, p_hash text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare i public.invitaciones; v_user uuid;
begin
  select * into i from public.invitaciones where email = lower(p_email) for update;
  if not found or i.usada_en is not null or i.caduca_en < now() or i.intentos >= 10 then
    return jsonb_build_object('ok', false);
  end if;
  if i.codigo_hash <> p_hash then
    update public.invitaciones set intentos = intentos + 1 where email = i.email;
    return jsonb_build_object('ok', false);
  end if;
  update public.invitaciones set usada_en = now() where email = i.email;
  select id into v_user from auth.users where lower(email) = i.email limit 1;
  if v_user is null then insert into public.registro_permitido (email) values (i.email) on conflict (email) do nothing; end if;
  return jsonb_build_object('ok', true, 'user_id', v_user);
end $$;

-- Cuenta una llamada; false si la cuenta ya ha llegado al máximo de hoy
create or replace function public.contar_uso_ia(p_user uuid, p_max integer) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  insert into public.uso_ia as u (user_id, dia, llamadas) values (p_user, (now() at time zone 'Europe/Madrid')::date, 1)
  on conflict (user_id, dia) do update set llamadas = u.llamadas + 1 where u.llamadas < p_max;
  return found;
end $$;

revoke all on function public.canjear_invitacion(text, text) from public, anon, authenticated;
revoke all on function public.contar_uso_ia(uuid, integer) from public, anon, authenticated;
grant execute on function public.canjear_invitacion(text, text) to service_role;
grant execute on function public.contar_uso_ia(uuid, integer) to service_role;

notify pgrst, 'reload schema';
commit;
