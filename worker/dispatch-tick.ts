import type { SupabaseClient } from "@supabase/supabase-js";
import {
  requeueTravados, listarInstanciasConectadas, claimTargetParaInstancia, obterCampanha,
  listarEtapas, proximaEtapa, marcarEnviado, marcarFalha, liberarProximoEnvio,
  listarCampanhasSheetWatchAtivas, listarCampanhasAutoTriggerAtivas, obterSheetWatcher,
  atualizarSheetWatcher, enrollTargets, buscarLeadsFiltro, atualizarCampanha, obterTemplateDb,
  contarEnviosHojeInstancia, perfilComDisparoHabilitado, devolverParaFila, atualizarInstancia, atualizarTemplateDb,
} from "../src/lib/dispatch-db";
import {
  enviarTexto as evolutionEnviarTexto, enviarMidia as evolutionEnviarMidia, configurarWebhookMensagens, urlWebhookEvolution,
  motivoFalhaEnvio, versaoEvolution, evolutionConfigurado,
} from "../src/lib/integrations/evolution-api";
import { enviarTemplate as oficialEnviarTemplate, obterTemplate as obterTemplateMeta } from "../src/lib/integrations/whatsapp-oficial";
import { sincronizarStatusInstancia } from "../src/lib/whatsapp-status";
import { registrarAlertaAdmin } from "../src/lib/alertas-admin";
import { lerValores } from "../src/lib/integrations/google-sheets";
import { getProfile } from "../src/lib/credits";
import { renderizarMensagem } from "../src/lib/mensagem";
import { escolherVariante } from "../src/lib/ritmo";
import type { CadenceStepRow, DispatchCampaignRow, DispatchTargetRow, WhatsappInstanceRow, GoogleSheetsCreds } from "../src/lib/database.types";


function instanciaLiberada(instance: WhatsappInstanceRow): boolean {
  if (!instance.proximo_envio_liberado_em) return true;
  return new Date() >= new Date(instance.proximo_envio_liberado_em);
}

function etapaAtualOrdem(target: DispatchTargetRow, etapas: CadenceStepRow[]): number {
  if (!target.current_step_id) return 0;
  return etapas.find((e) => e.id === target.current_step_id)?.ordem ?? 0;
}

async function enviarEtapaEvolution(instance: WhatsappInstanceRow, target: DispatchTargetRow, step: CadenceStepRow) {
  // Teste A/B: alvo sorteado em B recebe o texto B da etapa, quando houver.
  const escolha = escolherVariante(target.variante, step.corpo_mensagem, step.corpo_mensagem_b);
  const texto = renderizarMensagem(escolha.texto, target.lead_snapshot as Record<string, unknown>);
  // midia_url existe no banco desde a migration inicial mas nunca era lida
  // aqui — toda etapa saía como texto puro mesmo com uma mídia configurada.
  const resp = step.midia_url
    ? await evolutionEnviarMidia(instance.evolution_instance_name!, target.telefone, step.midia_url, texto)
    : await evolutionEnviarTexto(instance.evolution_instance_name!, target.telefone, texto);
  return { msgId: resp?.key?.id || "", corpoLog: texto, variante: escolha.variante };
}

/**
 * A etapa ainda não pode sair pelo canal oficial (sem template, ou template
 * em análise na Meta). Não é culpa do lead: ele espera na fila.
 */
class EtapaAguardando extends Error {}

async function enviarEtapaOficial(sb: SupabaseClient, instance: WhatsappInstanceRow, target: DispatchTargetRow, step: CadenceStepRow) {
  if (!step.template_id) throw new EtapaAguardando(`Etapa ${step.ordem} sem template da Meta: crie os templates na campanha.`);
  const template = await obterTemplateDb(sb, step.template_id);
  if (!template) throw new EtapaAguardando(`O template da etapa ${step.ordem} foi excluído: crie de novo na campanha.`);
  if (template.status_aprovacao !== "approved") {
    throw new EtapaAguardando(`Template '${template.nome}' ainda não aprovado pela Meta (status: ${template.status_aprovacao}).`);
  }

  const leadSnapshot = (target.lead_snapshot as Record<string, unknown>) || {};
  // A Meta recusa parâmetro vazio: dado que faltou no lead vira um traço.
  const parametros = (step.parametros_template || []).map((p) => renderizarMensagem(p, leadSnapshot).trim() || "-");
  const resp = await oficialEnviarTemplate(
    instance.token_oficial!, instance.phone_number_id!, target.telefone,
    template.nome_meta!, template.idioma || "pt_BR", parametros,
  );
  const msgId = resp?.messages?.[0]?.id || "";
  // Canal oficial envia template aprovado pela Meta: sem variante B.
  return { msgId, corpoLog: parametros.join(" | "), variante: "A" as const };
}

async function processarInstancia(sb: SupabaseClient, instance: WhatsappInstanceRow, log: (msg: string) => void) {
  if (instance.status !== "conectado" || !instanciaLiberada(instance)) return;

  if (instance.limite_diario_envios) {
    const enviosHoje = await contarEnviosHojeInstancia(sb, instance.id);
    if (enviosHoje >= instance.limite_diario_envios) return;
  }

  const target = await claimTargetParaInstancia(sb, instance.id);
  if (!target) return;

  const campanha = await obterCampanha(sb, target.campaign_id);
  if (!campanha || campanha.status !== "ativa") {
    await marcarFalha(sb, target, target.campaign_id, null, "Campanha não está mais ativa nesse momento.");
    return;
  }

  // Alvo pode ter sido inscrito antes de um admin revogar o flag do
  // usuário — reconfirma a cada envio, não só na inscrição.
  if (!(await perfilComDisparoHabilitado(sb, campanha.user_id))) {
    await marcarFalha(sb, target, target.campaign_id, null, "Disparo por WhatsApp não está mais habilitado para esta conta.");
    return;
  }

  const etapas = await listarEtapas(sb, target.campaign_id);
  const ordemAtual = etapaAtualOrdem(target, etapas);
  const step = proximaEtapa(etapas, ordemAtual);

  if (!step) {
    await sb.from("dispatch_targets").update({ status: "concluido", atualizado_em: new Date().toISOString() }).eq("id", target.id);
    return;
  }

  try {
    const { msgId, corpoLog, variante } = instance.canal === "oficial"
      ? await enviarEtapaOficial(sb, instance, target, step)
      : await enviarEtapaEvolution(instance, target, step);
    await marcarEnviado(sb, target, target.campaign_id, step, etapas, msgId, corpoLog, variante);
  } catch (e) {
    const msg = (e as Error).message;
    if (e instanceof EtapaAguardando) {
      // Template em análise: tenta de novo em 30 min, sem queimar o lead.
      log(`Aguardando template (target=${target.id}): ${msg}`);
      await devolverParaFila(sb, target, 30);
      return;
    }
    if (instance.canal === "evolution" && motivoFalhaEnvio(e) === "instancia") {
      // O problema é do número que envia (caiu, servidor fora do ar): o lead
      // volta para a fila e o número é conferido. Antes, cada lead da fila
      // virava "falhou", um a um, enquanto o número estava fora.
      log(`Número ${instance.id} não conseguiu enviar (target=${target.id} volta para a fila): ${msg}`);
      await devolverParaFila(sb, target, 10);
      await conferirNumeroQueFalhou(sb, instance, log);
      return;
    }
    log(`Falha ao enviar mensagem (target=${target.id}): ${msg}`);
    const motivo = instance.canal === "evolution" && motivoFalhaEnvio(e) === "numero" ? "Este número não tem WhatsApp." : msg;
    await marcarFalha(sb, target, target.campaign_id, step, motivo);
  }

  await liberarProximoEnvio(sb, instance.id, campanha.intervalo_min_seg, campanha.intervalo_max_seg);
}

async function processarSheetWatcher(sb: SupabaseClient, campanha: DispatchCampaignRow, log: (msg: string) => void) {
  const watcher = await obterSheetWatcher(sb, campanha.id);
  if (!watcher) return;

  const profile = await getProfile(sb, campanha.user_id);
  const creds = (profile?.google_sheets_creds as GoogleSheetsCreds | null)?.oauth;
  if (!creds) {
    log(`Campanha ${campanha.id} (sheet_watch): usuário sem Google Sheets conectado.`);
    return;
  }

  let valores: string[][];
  try {
    valores = await lerValores(creds, watcher.sheet_id, watcher.aba_nome);
  } catch (e) {
    log(`Campanha ${campanha.id} (sheet_watch): erro ao ler planilha: ${(e as Error).message}`);
    return;
  }
  if (!valores.length) return;

  const [cabecalho, ...linhas] = valores;
  const jaProcessadas = watcher.ultima_linha_processada || 0;
  const novas = linhas.slice(jaProcessadas);
  if (!novas.length) return;

  const idxTel = cabecalho.indexOf(watcher.coluna_telefone);
  if (idxTel < 0) {
    log(`Campanha ${campanha.id} (sheet_watch): coluna de telefone '${watcher.coluna_telefone}' não existe mais no cabeçalho.`);
    return;
  }
  const idxNome = watcher.coluna_nome ? cabecalho.indexOf(watcher.coluna_nome) : -1;

  const leads = novas.map((linha) => {
    const lead: Record<string, unknown> = {};
    cabecalho.forEach((col, i) => { lead[col] = linha[i] ?? ""; });
    lead.telefone = linha[idxTel] ?? "";
    lead.nome = idxNome >= 0 ? linha[idxNome] ?? "" : "";
    return lead;
  });

  const resultado = await enrollTargets(sb, campanha.id, leads);
  await atualizarSheetWatcher(sb, watcher.id, { ultima_linha_processada: linhas.length });
  log(`Campanha ${campanha.id} (sheet_watch): ${novas.length} linha(s) nova(s), ${resultado.inscritos} inscrita(s).`);
}

async function processarAutoTrigger(sb: SupabaseClient, campanha: DispatchCampaignRow, log: (msg: string) => void) {
  const leads = await buscarLeadsFiltro(
    sb, campanha.user_id, campanha.filtro_nicho || "", campanha.filtro_subnicho || "",
    campanha.filtro_uf || "", campanha.ultimo_trigger_em,
  );
  const agoraIso = new Date().toISOString();
  if (!leads.length) {
    await atualizarCampanha(sb, campanha.id, { ultimo_trigger_em: agoraIso });
    return;
  }
  const resultado = await enrollTargets(sb, campanha.id, leads);
  await atualizarCampanha(sb, campanha.id, { ultimo_trigger_em: agoraIso });
  log(`Campanha ${campanha.id} (auto_trigger): ${leads.length} lead(s) novo(s), ${resultado.inscritos} inscrito(s).`);
}

/** Depois de uma falha de envio: confere se o número caiu e segura novos envios por 5 minutos. */
async function conferirNumeroQueFalhou(sb: SupabaseClient, instance: WhatsappInstanceRow, log: (msg: string) => void) {
  await atualizarInstancia(sb, instance.id, { proximo_envio_liberado_em: new Date(Date.now() + 5 * 60_000).toISOString() });
  try {
    const { status } = await sincronizarStatusInstancia(sb, instance);
    if (status !== "conectado") log(`Número ${instance.id} está ${status}: os envios esperam a reconexão em Números.`);
  } catch (e) {
    log(`Servidor de WhatsApp não respondeu ao conferir o número ${instance.id}: ${(e as Error).message}`);
  }
}

/** Fila de envio — roda a cada TICK_SEGUNDOS. */
export async function tickDispatch(sb: SupabaseClient, log: (msg: string) => void): Promise<void> {
  await requeueTravados(sb);
  const instancias = await listarInstanciasConectadas(sb);
  for (const inst of instancias) {
    try {
      await processarInstancia(sb, inst, log);
    } catch (e) {
      log(`Erro processando instância ${inst.id}: ${(e as Error).message}`);
    }
  }
}

// Números conectados antes da detecção de resposta existir (ou cujo registro
// falhou) ficam sem o webhook de mensagens recebidas. Tenta registrar no
// scan lento, com espera de 30 min entre tentativas por instância.
const ultimaTentativaWebhook = new Map<string, number>();

// Também quando o endereço da plataforma muda (domínio novo em
// NEXT_PUBLIC_APP_URL): a instância registrada no endereço antigo é
// registrada de novo no atual (coluna webhook_url, migration 0049).
async function garantirWebhooks(sb: SupabaseClient, log: (msg: string) => void) {
  const urlAtual = urlWebhookEvolution();
  if (!urlAtual) return;
  const semWebhook = (await listarInstanciasConectadas(sb)).filter(
    (i) =>
      i.canal === "evolution" &&
      i.evolution_instance_name &&
      (!i.webhook_configurado_em || ("webhook_url" in i && i.webhook_url !== urlAtual)),
  );
  for (const inst of semWebhook) {
    if (Date.now() - (ultimaTentativaWebhook.get(inst.id) ?? 0) < 30 * 60_000) continue;
    ultimaTentativaWebhook.set(inst.id, Date.now());
    try {
      if (await configurarWebhookMensagens(inst.evolution_instance_name!)) {
        const marca = { webhook_configurado_em: new Date().toISOString(), webhook_url: urlAtual };
        const { error } = await sb.from("whatsapp_instances").update(marca).eq("id", inst.id);
        // Sem a migration 0049 (coluna webhook_url): marca só a data.
        if (error) await sb.from("whatsapp_instances").update({ webhook_configurado_em: marca.webhook_configurado_em }).eq("id", inst.id);
        log(`Webhook de respostas registrado na instância ${inst.id}.`);
      }
    } catch (e) {
      log(`Não foi possível registrar o webhook da instância ${inst.id}: ${(e as Error).message}`);
    }
  }
}

// ── Saúde dos números pelo QR Code ──────────────────────────────────
// O status no banco só mudava quando alguém abria o QR na tela: um número
// que caía seguia "conectado" e a fila insistia nele. A cada 5 minutos o
// worker confere todos na Evolution (e liga as campanhas sem número quando
// um volta). Se o servidor não responde, avisa o admin (uma vez por dia).
const STATUS_A_CADA_MS = 5 * 60_000;
const VERSAO_A_CADA_MS = 6 * 60 * 60_000;
const VERSAO_MINIMA = [2, 3, 7];
let ultimaConferenciaStatus = 0;
let ultimaConferenciaVersao = 0;

const diaSP = () => new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });

function versaoAntiga(v: string): boolean {
  const partes = v.split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < VERSAO_MINIMA.length; i++) {
    if ((partes[i] ?? 0) !== VERSAO_MINIMA[i]) return (partes[i] ?? 0) < VERSAO_MINIMA[i];
  }
  return false;
}

async function conferirNumerosEvolution(sb: SupabaseClient, log: (msg: string) => void) {
  if (Date.now() - ultimaConferenciaStatus < STATUS_A_CADA_MS) return;
  ultimaConferenciaStatus = Date.now();
  if (!(await evolutionConfigurado())) return;

  const { data } = await sb.from("whatsapp_instances").select("*").eq("canal", "evolution").not("evolution_instance_name", "is", null);
  const instancias = (data as WhatsappInstanceRow[] | null) ?? [];
  let falhasServidor = 0;
  let ultimoErro = "";
  for (const inst of instancias) {
    try {
      const antes = inst.status;
      const { status, campanhasVinculadas } = await sincronizarStatusInstancia(sb, inst);
      if (status !== antes) log(`Número ${inst.id}: ${antes} → ${status}.`);
      if (campanhasVinculadas) log(`Número ${inst.id}: ${campanhasVinculadas} campanha(s) sem número passaram a usar este.`);
    } catch (e) {
      falhasServidor += 1;
      ultimoErro = (e as Error).message;
    }
  }
  if (instancias.length && falhasServidor === instancias.length) {
    log(`Servidor de WhatsApp (QR Code) não respondeu: ${ultimoErro}`);
    await registrarAlertaAdmin({
      chave: `evolution:fora:${diaSP()}`,
      nivel: "critico",
      titulo: "WhatsApp pelo QR Code: o servidor da Evolution não responde",
      mensagem:
        `A plataforma não conseguiu falar com a Evolution para conferir nenhum dos ${instancias.length} número(s). Enquanto isso, nada sai pelos números do QR Code ` +
        `(os leads esperam na fila, não são perdidos). Erro: ${ultimoErro.slice(0, 200)}. Confira se o serviço da Evolution está no ar e se a URL e a chave em ` +
        "Administração → Chaves e integrações estão certas. Os clientes não veem este aviso.",
    });
  }

  if (Date.now() - ultimaConferenciaVersao < VERSAO_A_CADA_MS) return;
  ultimaConferenciaVersao = Date.now();
  const versao = await versaoEvolution();
  if (versao && versaoAntiga(versao)) {
    log(`Evolution na versão ${versao}: abaixo da ${VERSAO_MINIMA.join(".")}.`);
    await registrarAlertaAdmin({
      chave: `evolution:versao:${versao}`,
      nivel: "aviso",
      titulo: `Atualize a Evolution (está na ${versao})`,
      mensagem:
        `O servidor de WhatsApp pelo QR Code está na versão ${versao}. Versões antes da ${VERSAO_MINIMA.join(".")} têm dois problemas conhecidos: o QR Code às vezes não ` +
        "gera ou não conecta, e as respostas de muitos contatos chegam sem o telefone (identificador novo do WhatsApp), então o lead não sai da cadência. " +
        "Atualize a imagem da Evolution para a versão mais nova e reinicie o serviço. Os clientes não veem este aviso.",
      link: "https://github.com/EvolutionAPI/evolution-api/releases",
    });
  }
}

// Templates enviados para a Meta ficavam "pendentes" até alguém abrir a
// tela de templates. A cada 10 minutos o worker consulta os pendentes, para
// a campanha começar a enviar assim que a Meta aprovar.
const TEMPLATES_A_CADA_MS = 10 * 60_000;
let ultimaConferenciaTemplates = 0;

async function sincronizarTemplatesPendentes(sb: SupabaseClient, log: (msg: string) => void) {
  if (Date.now() - ultimaConferenciaTemplates < TEMPLATES_A_CADA_MS) return;
  ultimaConferenciaTemplates = Date.now();
  const { data } = await sb
    .from("message_templates")
    .select("id, nome, instance_id, meta_template_id, status_aprovacao")
    .in("status_aprovacao", ["pending", "in_appeal", "pending_deletion"])
    .not("meta_template_id", "is", null)
    .not("instance_id", "is", null)
    .limit(200);
  const pendentes = (data ?? []) as { id: string; nome: string; instance_id: string; meta_template_id: string; status_aprovacao: string }[];
  const tokens = new Map<string, string | null>();
  for (const t of pendentes) {
    if (!tokens.has(t.instance_id)) {
      const { data: inst } = await sb.from("whatsapp_instances").select("token_oficial").eq("id", t.instance_id).maybeSingle();
      tokens.set(t.instance_id, (inst as { token_oficial?: string | null } | null)?.token_oficial ?? null);
    }
    const token = tokens.get(t.instance_id);
    if (!token) continue;
    try {
      const meta = await obterTemplateMeta(token, t.meta_template_id);
      const status = String(meta.status || "").toLowerCase();
      if (status && status !== t.status_aprovacao) {
        await atualizarTemplateDb(sb, t.id, { status_aprovacao: status });
        log(`Template '${t.nome}': ${t.status_aprovacao} → ${status}.`);
      }
    } catch (e) {
      log(`Não consultou o template ${t.id} na Meta: ${(e as Error).message}`);
    }
  }
}

/** Scan lento de sheet_watch + auto_trigger — roda a cada SHEET_WATCH_INTERVALO_SEGUNDOS. */
export async function tickSheetWatchAndAutoTrigger(sb: SupabaseClient, log: (msg: string) => void): Promise<void> {
  await conferirNumerosEvolution(sb, log).catch((e) => log(`conferirNumerosEvolution: ${(e as Error).message}`));
  await sincronizarTemplatesPendentes(sb, log).catch((e) => log(`sincronizarTemplatesPendentes: ${(e as Error).message}`));
  await garantirWebhooks(sb, log).catch((e) => log(`garantirWebhooks: ${(e as Error).message}`));
  for (const campanha of await listarCampanhasSheetWatchAtivas(sb)) {
    try {
      await processarSheetWatcher(sb, campanha, log);
    } catch (e) {
      log(`Erro processando sheet_watch da campanha ${campanha.id}: ${(e as Error).message}`);
    }
  }
  for (const campanha of await listarCampanhasAutoTriggerAtivas(sb)) {
    try {
      await processarAutoTrigger(sb, campanha, log);
    } catch (e) {
      log(`Erro processando auto_trigger da campanha ${campanha.id}: ${(e as Error).message}`);
    }
  }
}
