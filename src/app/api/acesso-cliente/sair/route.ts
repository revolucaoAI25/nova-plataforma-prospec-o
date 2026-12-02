import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getProfile } from "@/lib/credits";
import { lerAcessoSuporte, limparAcessoSuporte } from "@/lib/acesso-cliente";

/**
 * Fim do "entrar como cliente": encerra só a sessão aberta pelo suporte (o
 * cliente continua logado nos aparelhos dele) e devolve a sessão do admin.
 * Chamada de dentro da conta do cliente, por isso fica fora de /api/admin.
 */
export async function POST() {
  const supabase = await createClient();
  const { acesso, volta } = await lerAcessoSuporte();

  // Só a sessão deste navegador: `local` não derruba o cliente nos aparelhos dele.
  await supabase.auth.signOut({ scope: "local" }).catch(() => undefined);
  await limparAcessoSuporte();

  if (acesso?.acessoId) {
    const { error } = await createAdminClient()
      .from("acessos_suporte")
      .update({ encerrado_em: new Date().toISOString() })
      .eq("id", acesso.acessoId);
    if (error) console.error("[acesso-cliente] encerramento não registrado", error.message);
  }

  if (!volta) return NextResponse.json({ ok: true, destino: "/login" });
  const { data, error } = await supabase.auth.refreshSession({ refresh_token: volta });
  const adminId = data.user?.id;
  const ehAdmin = adminId ? (await getProfile(createAdminClient(), adminId))?.role === "admin" : false;
  if (error || !ehAdmin) {
    if (adminId) await supabase.auth.signOut({ scope: "local" }).catch(() => undefined);
    return NextResponse.json({ ok: true, destino: "/login" });
  }
  return NextResponse.json({ ok: true, destino: acesso ? `/admin/${acesso.clienteId}` : "/admin" });
}
