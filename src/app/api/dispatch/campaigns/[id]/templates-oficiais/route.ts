import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { obterCampanha, obterInstancia } from "@/lib/dispatch-db";
import { criarTemplatesDaCampanha } from "@/lib/templates-oficial";

/** Transforma as etapas da campanha em templates da Meta (número oficial) e manda para análise. */
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Não autenticado." }, { status: 401 });

  const campanha = await obterCampanha(supabase, id);
  if (!campanha || campanha.user_id !== user.id) return NextResponse.json({ error: "Campanha não encontrada." }, { status: 404 });
  const instancia = campanha.instance_id ? await obterInstancia(supabase, campanha.instance_id) : null;
  if (!instancia || instancia.canal !== "oficial") {
    return NextResponse.json({ error: "Escolha primeiro um número da API oficial para esta campanha." }, { status: 400 });
  }

  const r = await criarTemplatesDaCampanha(supabase, user.id, id, instancia.id);
  return NextResponse.json(r, { status: r.erros.length && !r.criados ? 502 : 200 });
}
