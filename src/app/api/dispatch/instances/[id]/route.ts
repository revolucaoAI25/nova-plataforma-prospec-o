import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { obterInstancia, deletarInstancia } from "@/lib/dispatch-db";
import { excluirInstancia, desconectarInstancia } from "@/lib/integrations/evolution-api";
import { removerCanalOficialDaInstancia } from "@/lib/whatsapp-oficial-canal";

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Não autenticado." }, { status: 401 });

  const instancia = await obterInstancia(supabase, id);
  if (!instancia || instancia.user_id !== user.id) return NextResponse.json({ error: "Número não encontrado." }, { status: 404 });

  // Canal oficial conectado pela própria pessoa: para de pagar e apaga o
  // canal na Datafy (antes de excluir: o canal é achado pela instância).
  if (instancia.canal === "oficial") await removerCanalOficialDaInstancia(id).catch(() => undefined);

  // Depois tira do banco: se isso falhar, o número continua funcionando
  // (antes desligava na Evolution e o banco seguia achando que estava conectado).
  const ok = await deletarInstancia(supabase, id);
  if (!ok) return NextResponse.json({ error: "Não foi possível remover o número. Tente de novo." }, { status: 500 });

  if (instancia.canal === "evolution" && instancia.evolution_instance_name) {
    await desconectarInstancia(instancia.evolution_instance_name).catch(() => undefined);
    await excluirInstancia(instancia.evolution_instance_name).catch(() => undefined);
  }

  return NextResponse.json({ ok: true });
}
