-- Fase 12: el plan en la isla dinámica del iPhone (Live Activities por push, src/asistente/servidor/isla.ts).
-- Incluye la tabla de la fase 10 por si no se aplicó. Solo la escribe el servidor (service role).

create table if not exists public.push_dispositivos (
  token text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  plataforma text not null default 'ios' check (plataforma in ('ios')),
  creado_en timestamptz not null default now(),
  actualizado_en timestamptz not null default now()
);
create index if not exists push_dispositivos_user_idx on public.push_dispositivos (user_id);
alter table public.push_dispositivos enable row level security;
revoke all on public.push_dispositivos from anon, authenticated;

create table if not exists public.isla_estado (
  user_id uuid primary key references auth.users(id) on delete cascade,
  activo boolean not null default true,
  token_inicio text,          -- push-to-start de la app
  token_actividad text,       -- token de la actividad que se ve ahora
  fase text check (fase in ('gris', 'verde', 'fijo')),
  ultimo text,                -- último aviso enviado (no repetir)
  cerrar_en timestamptz,      -- cuándo esconderla
  actualizado_en timestamptz not null default now()
);
alter table public.isla_estado enable row level security;
revoke all on public.isla_estado from anon, authenticated;
