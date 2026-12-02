import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { requireAdmin } from "@/lib/require-admin";
import { getProfile } from "@/lib/credits";
import { COOKIE_ACESSO, COOKIE_VOLTA, codificarAcesso, opcoesCookie } from "@/lib/acesso-cliente";

const schema = z.object({ userId: z.string().uuid() });

/**
 * Admin entra na conta de um cliente (suporte), sem senha: gera um link de
 * acesso pelo service role e o confirma aqui mesmo, o que troca a sessão do
 * navegador pela do cliente. A sessão do admin fica guardada para a volta
 * (/api/acesso-cliente/sair). Nenhum e-mail é enviado ao cliente.
 */
export async function POST(request: Request) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Faça login de novo." }, { status: 401 });
  if (!(await requireAdmin(supabase, user.id))) return NextResponse.json({ error: "Só administradores." }, { status: 403 });

  const parsed = schema.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "Cliente inválido." }, { status: 400 });
  const clienteId = parsed.data.userId;
  if (clienteId === user.id) return NextResponse.json({ error: "Esta já é a sua conta." }, { status: 400 });

  const admin = createAdminClient();
  const cliente = await getProfile(admin, clienteId);
  if (!cliente?.email) return NextResponse.json({ error: "Cliente não encontrado." }, { status: 404 });
  if (cliente.role === "admin") return NextResponse.json({ error: "Não dá para entrar na conta de outro administrador." }, { status: 403 });

  // A sessão do admin, para voltar depois.
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session?.refresh_token) return NextResponse.json({ error: "Sessão do admin não encontrada. Faça login de novo." }, { status: 401 });

  const { data: link, error: erroLink } = await admin.auth.admin.generateLink({ type: "magiclink", email: cliente.email });
  const tokenHash = link?.properties?.hashed_token;
  if (erroLink || !tokenHash) {
    console.error("[acesso-cliente] link não gerado", erroLink?.message);
    return NextResponse.json({ error: "Não foi possível abrir a conta do cliente." }, { status: 500 });
  }

  // A partir daqui os cookies de sessão passam a ser os do cliente.
  const { error: erroSessao } = await supabase.auth.verifyOtp({ type: "magiclink", token_hash: tokenHash });
  if (erroSessao) {
    console.error("[acesso-cliente] sessão não aberta", erroSessao.message);
    return NextResponse.json({ error: "Não foi possível abrir a conta do cliente." }, { status: 500 });
  }

  // Registro do acesso (sem a migration 0051, segue sem registrar).
  const { data: registro, error: erroRegistro } = await admin
    .from("acessos_suporte")
    .insert({ admin_id: user.id, cliente_id: clienteId })
    .select("id")
    .maybeSingle();
  if (erroRegistro) console.error("[acesso-cliente] acesso não registrado", erroRegistro.message);
  console.log(`[acesso-cliente] admin ${user.id} entrou na conta ${clienteId}`);

  const loja = await cookies();
  loja.set(COOKIE_VOLTA, session.refresh_token, opcoesCookie());
  loja.set(
    COOKIE_ACESSO,
    codificarAcesso({
      acessoId: (registro as { id: number } | null)?.id ?? null,
      adminId: user.id,
      clienteId,
      clienteNome: cliente.nome || cliente.empresa || cliente.email,
    }),
    opcoesCookie(),
  );
  return NextResponse.json({ ok: true, destino: "/" });
}
