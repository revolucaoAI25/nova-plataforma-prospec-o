import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { obterInstancia } from "@/lib/dispatch-db";
import { sincronizarStatusInstancia } from "@/lib/whatsapp-status";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Não autenticado." }, { status: 401 });

  const instancia = await obterInstancia(supabase, id);
  if (!instancia || instancia.user_id !== user.id || instancia.canal !== "evolution" || !instancia.evolution_instance_name) {
    return NextResponse.json({ error: "Número não encontrado." }, { status: 404 });
  }

  try {
    const r = await sincronizarStatusInstancia(supabase, instancia);
    return NextResponse.json(r);
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 502 });
  }
}
