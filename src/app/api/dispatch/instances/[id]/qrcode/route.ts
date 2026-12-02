import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { obterInstancia } from "@/lib/dispatch-db";
import { criarInstancia, instanciaInexistente, obterQrcode, recomecarSessao } from "@/lib/integrations/evolution-api";
import { apenasDigitos } from "@/lib/phone";

/**
 * QR Code (ou código de pareamento, com ?numero=) para conectar o número.
 * Se a instância sumiu da Evolution (servidor reiniciado sem guardar as
 * sessões, removida por lá), ela é recriada com o mesmo nome — antes o
 * "Reconectar" ficava tentando um QR que nunca vinha.
 */
/** No máximo um recomeço de sessão a cada 45 s por número (a tela pede o QR a cada poucos segundos). */
const ultimoRecomeco = new Map<string, number>();

export async function GET(
  request: Request,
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
  const nome = instancia.evolution_instance_name;
  const numeroBruto = apenasDigitos(new URL(request.url).searchParams.get("numero") || "");
  const numero = numeroBruto ? (numeroBruto.length <= 11 ? `55${numeroBruto}` : numeroBruto) : undefined;

  try {
    let data;
    try {
      data = await obterQrcode(nome, numero);
    } catch (e) {
      if (!instanciaInexistente(e)) throw e;
      await criarInstancia(nome);
      data = await obterQrcode(nome, numero);
    }
    // Já conectado: a Evolution devolve o estado em vez do QR.
    if (data?.instance?.state === "open") return NextResponse.json({ conectado: true });
    // Sem QR nem código: a sessão parou de gerar (QR expirou muitas vezes).
    // Recomeça a sessão uma vez e pede de novo.
    // (Só em número criado há mais de 1 minuto: logo depois de criar, o QR ainda está sendo gerado.)
    const criadoHaMs = Date.now() - new Date(instancia.criado_em).getTime();
    if (!data?.base64 && !data?.qrcode?.base64 && !data?.pairingCode && criadoHaMs > 60_000 && Date.now() - (ultimoRecomeco.get(nome) ?? 0) > 45_000) {
      ultimoRecomeco.set(nome, Date.now());
      await recomecarSessao(nome);
      data = await obterQrcode(nome, numero);
    }
    return NextResponse.json({
      qrcode: data?.base64 || data?.qrcode?.base64 || null,
      pairingCode: data?.pairingCode || null,
    });
  } catch (e) {
    console.error("[dispatch/qrcode]", nome, (e as Error).message);
    return NextResponse.json({ error: "O serviço de WhatsApp não respondeu. Tente de novo em instantes." }, { status: 502 });
  }
}
