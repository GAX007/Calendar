-- Fase 10: notificaciones nativas de la app de iOS (APNs).
-- Un token por iPhone; lo escribe solo el servidor (service role) desde /api/asistente/push/dispositivo.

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
