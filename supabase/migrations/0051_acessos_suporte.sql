-- ============================================================
-- "Entrar como cliente": registro de cada vez que um admin abriu a conta
-- de um cliente pelo suporte (quem, de quem, quando entrou e quando saiu).
-- Leitura e escrita só pelo servidor (service role).
-- ============================================================

create table if not exists acessos_suporte (
    id            bigserial primary key,
    admin_id      uuid not null references auth.users(id) on delete cascade,
    cliente_id    uuid not null references auth.users(id) on delete cascade,
    iniciado_em   timestamptz not null default now(),
    encerrado_em  timestamptz
);

create index if not exists acessos_suporte_cliente_idx on acessos_suporte (cliente_id, iniciado_em desc);

alter table acessos_suporte enable row level security;
revoke all on acessos_suporte from anon, authenticated;
