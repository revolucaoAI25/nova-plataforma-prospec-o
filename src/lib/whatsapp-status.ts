import type { SupabaseClient } from "@supabase/supabase-js";
import { atualizarInstancia, vincularCampanhasSemNumero } from "@/lib/dispatch-db";
import { configurarWebhookMensagens, statusENumero, urlWebhookEvolution } from "@/lib/integrations/evolution-api";
import type { WhatsappInstanceRow } from "@/lib/database.types";

export type StatusInstancia = "conectado" | "conectando" | "desconectado";

/**
 * Confere na Evolution se o número pelo QR Code está conectado e grava no
 * banco. Usado pela tela (enquanto o QR está aberto) e pelo worker (de
 * tempos em tempos), para o status nunca ficar "conectado" com o número
 * caído. Ao conectar: registra o webhook de respostas e liga as campanhas
 * que estavam sem número. Sobe erro quando o servidor não responde.
 */
export async function sincronizarStatusInstancia(
  sb: SupabaseClient,
  instancia: WhatsappInstanceRow,
): Promise<{ status: StatusInstancia; numero: string | null; campanhasVinculadas: number }> {
  const { estado, numero } = await statusENumero(instancia.evolution_instance_name!);
  const status: StatusInstancia = estado === "open" ? "conectado" : estado === "connecting" ? "conectando" : "desconectado";
  const numeroFinal = numero || instancia.numero_conectado;

  if (status !== instancia.status || (numero && numero !== instancia.numero_conectado)) {
    await atualizarInstancia(sb, instancia.id, { status, numero_conectado: numeroFinal });
  }

  let campanhasVinculadas = 0;
  if (status === "conectado") {
    // Webhook de respostas: é ele que tira da cadência quem respondeu.
    const urlAtual = urlWebhookEvolution();
    const precisaWebhook = !instancia.webhook_configurado_em || (urlAtual && "webhook_url" in instancia && instancia.webhook_url && instancia.webhook_url !== urlAtual);
    if (precisaWebhook) {
      const ok = await configurarWebhookMensagens(instancia.evolution_instance_name!).catch(() => false);
      if (ok) await atualizarInstancia(sb, instancia.id, { webhook_configurado_em: new Date().toISOString() });
    }
    if (instancia.status !== "conectado") campanhasVinculadas = await vincularCampanhasSemNumero(sb, instancia.user_id, instancia.id);
  }
  return { status, numero: numeroFinal, campanhasVinculadas };
}
