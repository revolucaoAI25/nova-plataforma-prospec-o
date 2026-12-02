import type { SupabaseClient } from "@supabase/supabase-js";
import { atualizarTemplateDb, criarTemplateDb, listarEtapas, obterInstancia, obterTemplateDb } from "@/lib/dispatch-db";
import { criarTemplate as criarTemplateMeta } from "@/lib/integrations/whatsapp-oficial";
import type { MessageTemplateRow } from "@/lib/database.types";

type Componente = { type?: string; text?: string; example?: { body_text?: string[][]; header_text?: string[] } };

/** Envia um template (rascunho ou reprovado) para a análise da Meta, com os exemplos das variáveis. */
export async function enviarTemplateParaMeta(
  sb: SupabaseClient,
  template: MessageTemplateRow,
): Promise<{ ok: true; metaTemplateId: string } | { ok: false; erro: string; status: number }> {
  if (!template.instance_id) return { ok: false, erro: "Template sem número vinculado.", status: 400 };
  const instancia = await obterInstancia(sb, template.instance_id);
  if (!instancia?.token_oficial || !instancia.waba_id) {
    return { ok: false, erro: "O número oficial ainda não terminou de conectar (falta a conta do WhatsApp Business). Confira em Números.", status: 400 };
  }
  if (!template.nome_meta) return { ok: false, erro: "Informe o nome do template na Meta.", status: 400 };

  const componentes = ((template.componentes as Componente[] | null) ?? []);
  const header = componentes.find((c) => c.type === "HEADER");
  const footer = componentes.find((c) => c.type === "FOOTER");
  const body = componentes.find((c) => c.type === "BODY");
  try {
    const resp = await criarTemplateMeta(
      instancia.token_oficial, instancia.waba_id, template.nome_meta, template.categoria || "MARKETING",
      template.idioma || "pt_BR", template.corpo, String(header?.text || ""), String(footer?.text || ""),
      { corpo: body?.example?.body_text?.[0], cabecalho: header?.example?.header_text?.[0] },
    );
    const status = String(resp.status || "pending").toLowerCase();
    await atualizarTemplateDb(sb, template.id, { meta_template_id: resp.id, status_aprovacao: status });
    return { ok: true, metaTemplateId: resp.id };
  } catch (e) {
    return { ok: false, erro: (e as Error).message, status: 502 };
  }
}

// ── Cadência em texto → templates da Meta ─────────────────────────────────
// A API oficial só envia mensagem que começa a conversa com template
// aprovado. As campanhas da estratégia nascem em texto livre (feitas para o
// número pelo QR Code), então ao trocar para o número oficial cada etapa
// vira um template: as variáveis {{empresa}}, {{primeiro_nome}}… viram
// {{1}}, {{2}}… e o valor de cada uma continua vindo do lead na hora do envio.

const TOKEN_VARIAVEL = /\{\{\s*([a-zA-Z0-9_]+)\s*(?:\|([^}]*))?\}\}/g;

/** O que vai no lugar quando o lead não tem o dado (a Meta recusa parâmetro vazio). */
const PADRAO_SEM_DADO: Record<string, string> = {
  primeiro_nome: "pessoal", empresa: "sua empresa", nome: "sua empresa", cidade: "sua cidade", uf: "seu estado",
  socio_nome: "responsável", socio_principal: "responsável", socio_cargo: "responsável", cargo: "sua área",
  nicho: "seu segmento", porte: "sua empresa", site: "seu site", avaliacao: "boa",
};

/** Exemplo de cada variável, que a Meta vê na análise. */
const EXEMPLO: Record<string, string> = {
  primeiro_nome: "Ana", empresa: "Clínica Sorriso", nome: "Clínica Sorriso", cidade: "Belo Horizonte", uf: "MG",
  socio_nome: "Ana Souza", socio_principal: "Ana Souza", socio_cargo: "sócia-administradora", cargo: "diretora comercial",
  nicho: "odontologia", porte: "microempresa", site: "clinicasorriso.com.br", avaliacao: "4,8",
};

export interface ConversaoTemplate {
  corpo: string;
  parametros: string[];
  exemplos: string[];
}

/** "Oi {{primeiro_nome}}, a {{empresa|sua empresa}}…" → "Oi {{1}}, a {{2}}…" + o que preencher em cada número. */
export function converterTextoEmTemplate(texto: string): ConversaoTemplate {
  const parametros: string[] = [];
  const exemplos: string[] = [];
  let corpo = texto.trim().replace(TOKEN_VARIAVEL, (_m, campo: string, padrao?: string) => {
    const reserva = (padrao ?? "").trim() || PADRAO_SEM_DADO[campo] || "";
    parametros.push(reserva ? `{{${campo}|${reserva}}}` : `{{${campo}}}`);
    exemplos.push(EXEMPLO[campo] || reserva || "exemplo");
    return `{{${parametros.length}}}`;
  });
  // A Meta não aceita variável no começo nem no fim do texto.
  if (/^\{\{\d+\}\}/.test(corpo)) corpo = `Olá! ${corpo}`;
  if (/\{\{\d+\}\}[\s.!?]*$/.test(corpo)) corpo = `${corpo}\n\nAbraço!`;
  return { corpo, parametros, exemplos };
}

export interface ResultadoConversao {
  criados: number;
  enviados: number;
  erros: { etapa: number; erro: string }[];
}

/**
 * Cria e manda para a análise da Meta um template para cada etapa da
 * campanha que ainda não tem, e liga a etapa a ele. O envio da etapa espera
 * a aprovação (o worker não queima o lead enquanto isso).
 */
export async function criarTemplatesDaCampanha(
  sb: SupabaseClient,
  userId: string,
  campaignId: string,
  instanceId: string,
): Promise<ResultadoConversao> {
  const etapas = await listarEtapas(sb, campaignId);
  const resultado: ResultadoConversao = { criados: 0, enviados: 0, erros: [] };
  const sufixo = Date.now().toString(36);

  for (const etapa of etapas) {
    if (etapa.template_id) {
      const atual = await obterTemplateDb(sb, etapa.template_id);
      if (atual && atual.instance_id === instanceId && !["rejected", "disabled", "paused"].includes(atual.status_aprovacao ?? "")) continue;
    }
    const { corpo, parametros, exemplos } = converterTextoEmTemplate(etapa.corpo_mensagem);
    if (!corpo || corpo.length > 1024) {
      resultado.erros.push({ etapa: etapa.ordem, erro: "Texto vazio ou acima de 1.024 caracteres." });
      continue;
    }
    const id = await criarTemplateDb(sb, userId, {
      instanceId,
      nome: `Campanha ${campaignId.slice(0, 6)} · etapa ${etapa.ordem}`,
      nomeMeta: `lm_${campaignId.slice(0, 6)}_etapa${etapa.ordem}_${sufixo}`,
      categoria: "MARKETING",
      idioma: "pt_BR",
      corpo,
      variaveis: parametros.map((_p, i) => String(i + 1)),
      exemplos,
    });
    if (!id) {
      resultado.erros.push({ etapa: etapa.ordem, erro: "Não foi possível salvar o template." });
      continue;
    }
    resultado.criados += 1;
    await sb.from("dispatch_cadence_steps").update({ template_id: id, parametros_template: parametros }).eq("id", etapa.id);
    const template = await obterTemplateDb(sb, id);
    const envio = template ? await enviarTemplateParaMeta(sb, template) : null;
    if (envio?.ok) resultado.enviados += 1;
    else resultado.erros.push({ etapa: etapa.ordem, erro: envio && !envio.ok ? envio.erro : "Template não encontrado." });
  }
  return resultado;
}
