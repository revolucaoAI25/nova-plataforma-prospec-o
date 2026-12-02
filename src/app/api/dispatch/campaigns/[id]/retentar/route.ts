import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { obterCampanha, retentarFalhas } from "@/lib/dispatch-db";

/** "Tentar de novo os que falharam": volta para a fila quem falhou por motivo que não era do lead. */
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Não autenticado." }, { status: 401 });

  const campanha = await obterCampanha(supabase, id);
  if (!campanha || campanha.user_id !== user.id) return NextResponse.json({ error: "Campanha não encontrada." }, { status: 404 });
  return NextResponse.json(await retentarFalhas(supabase, id));
}
