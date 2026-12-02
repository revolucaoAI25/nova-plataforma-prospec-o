import type { SupabaseClient } from "@supabase/supabase-js";
import { colunasOrigemFluxo, type OpcoesInscricao } from "@/lib/origem-fluxo";
import { normalizarE164, preferirCelularDoSocio } from "@/lib/phone";
import { getProfile } from "@/lib/credits";
import { chaveTelefone } from "@/lib/contatos";
import { primeiroContatoDaCampanha } from "@/lib/funil-automacao";
import { inicioDoDiaSP, sortearVariante } from "@/lib/ritmo";
import type {
  WhatsappInstanceRow, DispatchCampaignRow, CadenceStepRow, DispatchTargetRow,
  MessageTemplateRow, OficialConnectionRequestRow, SheetWatcherRow, InstanceCanal, CampaignOrigem, Profile, Variante, LeadRow,
} from "@/lib/database.types";

// CRUD do disparo WhatsApp — portado de modules/dispatch_db.py. Diferente
// do produto atual (que usava sempre o cliente service-role, "pra
// funcionar tanto na UI quanto no scheduler"), aqui o cliente é
// parametrizado: rotas de API interativas passam o cliente autenticado do
// usuário (RLS garante que só vê o que é seu ou é admin), e o worker de
// background passa o cliente admin (precisa operar entre usuários).

/** Perfil só se `disparo_habilitado` (ou admin) — gate usado por toda rota de API do disparo que cria/altera dados. */
export async function perfilComDisparoHabilitado(sb: SupabaseClient, userId: string): Promise<Profile | null> {
  const profile = await getProfile(sb, userId);
  if (!profile) return null;
  if (!profile.disparo_habilitado && profile.role !== "admin") return null;
  return profile;
}

/**
 * Confirma que uma instância pertence de fato ao usuário (ou que ele é
 * admin) antes de deixar uma campanha/template referenciá-la — sem isso,
 * um `instanceId` de outra pessoa (ex.: adivinhado ou vazado de algum
 * jeito) deixaria a campanha disparar usando o WhatsApp conectado de
 * outro usuário (RLS não cobre isso: só garante que a NOVA linha tem
 * `user_id = auth.uid()`, não que os IDs referenciados nela também sejam
 * do mesmo dono).
 */
export async function instanciaPertenceAoUsuario(sb: SupabaseClient, instanceId: string, profile: Profile): Promise<boolean> {
  const instancia = await obterInstancia(sb, instanceId);
  if (!instancia) return false;
  return profile.role === "admin" || instancia.user_id === profile.id;
}

// ── Instâncias ─────────────────────────────────────────────────────────────

export async function criarInstancia(
  sb: SupabaseClient, userId: string, nome: string, evolutionInstanceName: string, limiteDiarioEnvios: number | null = null,
) {
  const { data } = await sb
    .from("whatsapp_instances")
    .insert({
      user_id: userId, nome, canal: "evolution", evolution_instance_name: evolutionInstanceName, status: "conectando",
      limite_diario_envios: limiteDiarioEnvios,
    })
    .select("id")
    .single();
  return data?.id as string | undefined;
}

export async function criarInstanciaOficial(
  sb: SupabaseClient, userId: string, nome: string, token: string, phoneNumberId: string, wabaId = "", numeroConectado = "",
) {
  const { data } = await sb
    .from("whatsapp_instances")
    .insert({
      user_id: userId, nome, canal: "oficial", token_oficial: token, phone_number_id: phoneNumberId,
      waba_id: wabaId || null, numero_conectado: numeroConectado || null, status: "conectado",
    })
    .select("id")
    .single();
  return data?.id as string | undefined;
}

export async function atualizarInstancia(sb: SupabaseClient, instanceId: string, campos: Partial<WhatsappInstanceRow>) {
  const { error } = await sb.from("whatsapp_instances").update(campos).eq("id", instanceId);
  return !error;
}

export async function listarInstancias(sb: SupabaseClient, userId: string): Promise<WhatsappInstanceRow[]> {
  const { data } = await sb.from("whatsapp_instances").select("*").eq("user_id", userId).order("criado_em", { ascending: false });
  return (data as WhatsappInstanceRow[]) || [];
}

export async function obterInstancia(sb: SupabaseClient, instanceId: string): Promise<WhatsappInstanceRow | null> {
  const { data } = await sb.from("whatsapp_instances").select("*").eq("id", instanceId).single();
  return (data as WhatsappInstanceRow) || null;
}

/** Todas as instâncias conectadas de todos os usuários — usado pelo worker de disparo. */
export async function listarInstanciasConectadas(sb: SupabaseClient): Promise<WhatsappInstanceRow[]> {
  const { data } = await sb.from("whatsapp_instances").select("*").eq("status", "conectado");
  return (data as WhatsappInstanceRow[]) || [];
}

/**
 * Conta envios com sucesso feitos por essa instância desde a meia-noite —
 * `limite_diario_envios` existe no banco desde a migration inicial mas
 * nunca era lido em lugar nenhum, então o limite configurado não tinha
 * nenhum efeito real sobre a fila de disparo.
 */
export async function contarEnviosHojeInstancia(sb: SupabaseClient, instanceId: string): Promise<number> {
  const { data: campanhas } = await sb.from("dispatch_campaigns").select("id").eq("instance_id", instanceId);
  const idsCampanhas = (campanhas || []).map((c) => c.id as string);
  if (!idsCampanhas.length) return 0;

  const inicioDoDia = inicioDoDiaSP();

  const { count } = await sb
    .from("dispatch_messages_log")
    .select("id", { count: "exact", head: true })
    .in("campaign_id", idsCampanhas)
    .eq("status", "sucesso")
    .gte("enviado_em", inicioDoDia.toISOString());
  return count || 0;
}

export async function deletarInstancia(sb: SupabaseClient, instanceId: string) {
  // Solta os vínculos antes (sem a migration 0052 o banco recusava a
  // exclusão de um número usado por campanha ou template).
  await sb.from("dispatch_campaigns").update({ instance_id: null }).eq("instance_id", instanceId);
  await sb.from("message_templates").update({ instance_id: null }).eq("instance_id", instanceId);
  await sb.from("oficial_connection_requests").update({ instance_id: null }).eq("instance_id", instanceId);
  const { error } = await sb.from("whatsapp_instances").delete().eq("id", instanceId);
  if (error) console.error("[dispatch] número não removido", instanceId, error.message);
  return !error;
}

/**
 * Campanhas de WhatsApp da pessoa que estão sem número (criadas pela
 * estratégia antes de conectar, ou cujo número foi removido) passam a usar
 * este. Só número pelo QR Code: o oficial exige templates aprovados, então
 * é escolhido na própria campanha. Retorna quantas foram ligadas.
 */
export async function vincularCampanhasSemNumero(sb: SupabaseClient, userId: string, instanceId: string): Promise<number> {
  const { data } = await sb
    .from("dispatch_campaigns")
    .update({ instance_id: instanceId })
    .eq("user_id", userId)
    .is("instance_id", null)
    .select("id");
  return data?.length ?? 0;
}

// ── Solicitações de conexão do canal oficial ────────────────────────────────

export async function criarSolicitacaoOficial(sb: SupabaseClient, userId: string, nomeDesejado = "", telefoneContato = "") {
  const { data } = await sb
    .from("oficial_connection_requests")
    .insert({ user_id: userId, nome_desejado: nomeDesejado || null, telefone_contato: telefoneContato || null })
    .select("id")
    .single();
  return data?.id as string | undefined;
}

export async function listarSolicitacoesOficial(sb: SupabaseClient, status?: string): Promise<OficialConnectionRequestRow[]> {
  let q = sb.from("oficial_connection_requests").select("*").order("criado_em", { ascending: false });
  if (status) q = q.eq("status", status);
  const { data } = await q;
  return (data as OficialConnectionRequestRow[]) || [];
}

export async function atualizarSolicitacaoOficial(sb: SupabaseClient, reqId: string, campos: Partial<OficialConnectionRequestRow>) {
  const { error } = await sb.from("oficial_connection_requests").update({ ...campos, atualizado_em: new Date().toISOString() }).eq("id", reqId);
  return !error;
}

// ── Campanhas ────────────────────────────────────────────────────────────────

export async function criarCampanha(
  sb: SupabaseClient,
  userId: string,
  params: {
    nome: string; instanceId: string; tipoOrigem: CampaignOrigem; origemSearchId?: string | null;
    filtroNicho?: string; filtroSubnicho?: string; filtroUf?: string;
    intervaloMinSeg?: number; intervaloMaxSeg?: number;
  },
) {
  const { data } = await sb
    .from("dispatch_campaigns")
    .insert({
      user_id: userId, nome: params.nome, instance_id: params.instanceId, tipo_origem: params.tipoOrigem,
      origem_search_id: params.origemSearchId || null,
      filtro_nicho: params.filtroNicho || null, filtro_subnicho: params.filtroSubnicho || null, filtro_uf: params.filtroUf || null,
      intervalo_min_seg: params.intervaloMinSeg ?? 30, intervalo_max_seg: params.intervaloMaxSeg ?? 90,
    })
    .select("id")
    .single();
  return data?.id as string | undefined;
}

export async function atualizarCampanha(sb: SupabaseClient, campaignId: string, campos: Partial<DispatchCampaignRow>) {
  const { error } = await sb.from("dispatch_campaigns").update(campos).eq("id", campaignId);
  return !error;
}

export async function listarCampanhas(sb: SupabaseClient, userId: string): Promise<DispatchCampaignRow[]> {
  const { data } = await sb.from("dispatch_campaigns").select("*").eq("user_id", userId).order("criado_em", { ascending: false });
  return (data as DispatchCampaignRow[]) || [];
}

export async function obterCampanha(sb: SupabaseClient, campaignId: string): Promise<DispatchCampaignRow | null> {
  const { data } = await sb.from("dispatch_campaigns").select("*").eq("id", campaignId).single();
  return (data as DispatchCampaignRow) || null;
}

export async function listarCampanhasAtivas(sb: SupabaseClient): Promise<DispatchCampaignRow[]> {
  const { data } = await sb.from("dispatch_campaigns").select("*").eq("status", "ativa");
  return (data as DispatchCampaignRow[]) || [];
}

export async function deletarCampanha(sb: SupabaseClient, campaignId: string) {
  const { error } = await sb.from("dispatch_campaigns").delete().eq("id", campaignId);
  return !error;
}

// ── Monitoramento de Planilha Google (sheet_watch) ────────────────────────

export async function criarSheetWatcher(
  sb: SupabaseClient,
  campaignId: string,
  params: { sheetId: string; abaNome: string; colunaTelefone: string; colunaNome?: string; ultimaLinhaProcessada?: number },
) {
  const { data } = await sb
    .from("dispatch_sheet_watchers")
    .insert({
      campaign_id: campaignId, sheet_id: params.sheetId, aba_nome: params.abaNome,
      coluna_telefone: params.colunaTelefone, coluna_nome: params.colunaNome || null,
      ultima_linha_processada: params.ultimaLinhaProcessada ?? 0,
    })
    .select("id")
    .single();
  return data?.id as string | undefined;
}

export async function obterSheetWatcher(sb: SupabaseClient, campaignId: string): Promise<SheetWatcherRow | null> {
  const { data } = await sb.from("dispatch_sheet_watchers").select("*").eq("campaign_id", campaignId).limit(1);
  return (data?.[0] as SheetWatcherRow) || null;
}

export async function atualizarSheetWatcher(sb: SupabaseClient, watcherId: string, campos: Partial<SheetWatcherRow>) {
  const { error } = await sb.from("dispatch_sheet_watchers").update(campos).eq("id", watcherId);
  return !error;
}

export async function listarCampanhasSheetWatchAtivas(sb: SupabaseClient): Promise<DispatchCampaignRow[]> {
  const { data } = await sb.from("dispatch_campaigns").select("*").eq("status", "ativa").eq("tipo_origem", "sheet_watch");
  return (data as DispatchCampaignRow[]) || [];
}

export async function listarCampanhasAutoTriggerAtivas(sb: SupabaseClient): Promise<DispatchCampaignRow[]> {
  const { data } = await sb.from("dispatch_campaigns").select("*").eq("status", "ativa").eq("tipo_origem", "auto_trigger");
  return (data as DispatchCampaignRow[]) || [];
}

type LeadFiltroRow = LeadRow & { telefone_empresa?: string };

/**
 * Leads do próprio dono da campanha que batem com nicho/subnicho/UF,
 * extraídos depois de `desde` — reaproveitada por WhatsApp/e-mail/LinkedIn
 * pro modo "gatilho automático". Inclui `linkedin_url` (ausente até aqui,
 * o que fazia toda campanha de LinkedIn nesse modo inscrever zero alvos —
 * `enrollLinkedInTargets` descartava 100% dos leads por falta desse campo).
 */
export async function buscarLeadsFiltro(
  sb: SupabaseClient, userId: string, nicho = "", subnicho = "", uf = "", desde?: string | null,
): Promise<LeadFiltroRow[]> {
  const leads: LeadFiltroRow[] = [];
  const pageSize = 1000;
  let offset = 0;
  for (;;) {
    let q = sb
      .from("leads")
      // Lead inteiro: a mensagem pode usar qualquer campo ({{porte}},
      // {{cargo}}, {{empresa_atual}}…) — antes vinha só parte das colunas
      // e essas variáveis saíam vazias nas campanhas por gatilho.
      .select("*")
      .eq("user_id", userId);
    if (nicho) q = q.ilike("nicho", `%${nicho}%`);
    if (subnicho) q = q.ilike("subnicho", `%${subnicho}%`);
    if (uf) q = q.eq("uf", uf.toUpperCase());
    if (desde) q = q.gt("created_at", desde);
    const { data } = await q.order("created_at").range(offset, offset + pageSize - 1);
    const linhas = (data as LeadRow[]) || [];
    leads.push(...linhas.map((l) => preferirCelularDoSocio(l)));
    if (linhas.length < pageSize) break;
    offset += pageSize;
  }
  return leads;
}

// ── Templates (canal oficial) ─────────────────────────────────────────────

export async function criarTemplateDb(
  sb: SupabaseClient,
  userId: string,
  params: {
    instanceId: string; nome: string; categoria: string; corpo: string;
    nomeMeta?: string; idioma?: string; cabecalho?: string; rodape?: string; variaveis?: string[];
    exemplos?: string[]; exemploCabecalho?: string;
  },
) {
  // Os exemplos das variáveis ficam junto do componente, no formato da Meta (vão na análise do template).
  const body: Record<string, unknown> = { type: "BODY", text: params.corpo };
  if (params.exemplos?.length) body.example = { body_text: [params.exemplos] };
  const componentes: Array<Record<string, unknown>> = [body];
  if (params.cabecalho) {
    componentes.unshift({
      type: "HEADER", format: "TEXT", text: params.cabecalho,
      ...(params.exemploCabecalho ? { example: { header_text: [params.exemploCabecalho] } } : {}),
    });
  }
  if (params.rodape) componentes.push({ type: "FOOTER", text: params.rodape });
  const { data } = await sb
    .from("message_templates")
    .insert({
      user_id: userId, instance_id: params.instanceId, nome: params.nome, categoria: params.categoria, corpo: params.corpo,
      nome_meta: params.nomeMeta || null, idioma: params.idioma || "pt_BR", componentes,
      variaveis: params.variaveis || [], canal: "oficial", status_aprovacao: "rascunho",
    })
    .select("id")
    .single();
  return data?.id as string | undefined;
}

export async function listarTemplatesDb(sb: SupabaseClient, userId: string): Promise<MessageTemplateRow[]> {
  const { data } = await sb.from("message_templates").select("*").eq("user_id", userId).order("criado_em", { ascending: false });
  return (data as MessageTemplateRow[]) || [];
}

export async function obterTemplateDb(sb: SupabaseClient, templateId: string): Promise<MessageTemplateRow | null> {
  const { data } = await sb.from("message_templates").select("*").eq("id", templateId).single();
  return (data as MessageTemplateRow) || null;
}

export async function atualizarTemplateDb(sb: SupabaseClient, templateId: string, campos: Partial<MessageTemplateRow>) {
  const { error } = await sb.from("message_templates").update(campos).eq("id", templateId);
  return !error;
}

export async function deletarTemplateDb(sb: SupabaseClient, templateId: string) {
  const { error } = await sb.from("message_templates").delete().eq("id", templateId);
  return !error;
}

// ── Etapas da cadência ────────────────────────────────────────────────────────

export async function criarEtapa(
  sb: SupabaseClient,
  campaignId: string,
  params: {
    ordem: number; atrasoHoras: number; corpoMensagem: string; corpoMensagemB?: string | null;
    midiaUrl?: string; templateId?: string; parametrosTemplate?: string[];
  },
) {
  const payload: Record<string, unknown> = {
    campaign_id: campaignId, ordem: params.ordem, atraso_horas: params.atrasoHoras,
    corpo_mensagem: params.corpoMensagem, corpo_mensagem_b: params.corpoMensagemB?.trim() || null, midia_url: params.midiaUrl || null,
  };
  if (params.templateId) {
    payload.template_id = params.templateId;
    payload.parametros_template = params.parametrosTemplate || [];
  }
  const { data } = await sb.from("dispatch_cadence_steps").insert(payload).select("id").single();
  return data?.id as string | undefined;
}

export async function listarEtapas(sb: SupabaseClient, campaignId: string): Promise<CadenceStepRow[]> {
  const { data } = await sb.from("dispatch_cadence_steps").select("*").eq("campaign_id", campaignId).order("ordem");
  return (data as CadenceStepRow[]) || [];
}

/** Edita texto/atraso de uma etapa (inclusive a variante B do teste A/B). Campo B vazio desliga o teste na etapa. */
export async function atualizarEtapa(
  sb: SupabaseClient, stepId: string, params: { atrasoHoras?: number; corpoMensagem?: string; corpoMensagemB?: string | null },
) {
  const campos: Record<string, unknown> = {};
  if (params.atrasoHoras !== undefined) campos.atraso_horas = params.atrasoHoras;
  if (params.corpoMensagem !== undefined) campos.corpo_mensagem = params.corpoMensagem;
  if (params.corpoMensagemB !== undefined) campos.corpo_mensagem_b = params.corpoMensagemB?.trim() || null;
  if (!Object.keys(campos).length) return true;
  const { data, error } = await sb.from("dispatch_cadence_steps").update(campos).eq("id", stepId).select("id");
  return !error && Boolean(data?.length);
}

export async function deletarEtapa(sb: SupabaseClient, stepId: string) {
  const { error } = await sb.from("dispatch_cadence_steps").delete().eq("id", stepId);
  return !error;
}

export function proximaEtapa(etapas: CadenceStepRow[], currentStepOrdem: number): CadenceStepRow | null {
  return etapas.find((e) => e.ordem > currentStepOrdem) || null;
}

// ── Opt-out ────────────────────────────────────────────────────────────────

export async function estaOptOut(sb: SupabaseClient, telefone: string, userId: string): Promise<boolean> {
  const { data } = await sb.from("dispatch_opt_outs").select("telefone").eq("telefone", telefone).eq("user_id", userId).limit(1);
  return Boolean(data?.length);
}

export async function registrarOptOut(sb: SupabaseClient, telefone: string, userId: string, motivo = "") {
  const { error } = await sb.from("dispatch_opt_outs").upsert(
    { telefone, user_id: userId, motivo: motivo || null },
    { onConflict: "telefone,user_id" },
  );
  return !error;
}

// ── Alvos (targets) ───────────────────────────────────────────────────────────

export interface LeadParaEnroll {
  nome?: string | null;
  telefone?: string | null;
}

export interface EnrollResultado {
  inscritos: number;
  invalidos: number;
  duplicados: number;
  opt_out: number;
  leadsInvalidos?: LeadParaEnroll[];
}

/**
 * Inscreve leads numa campanha. Normaliza telefone pra E.164, ignora quem
 * estiver em opt-out, ignora duplicata (mesmo telefone já inscrito nesta
 * campanha — a constraint UNIQUE(campaign_id, telefone) é a rede de
 * segurança real).
 */
export async function enrollTargets(
  sb: SupabaseClient, campaignId: string, leads: LeadParaEnroll[], opcoes: OpcoesInscricao = {},
): Promise<EnrollResultado> {
  const vazio: EnrollResultado = { inscritos: 0, invalidos: 0, duplicados: 0, opt_out: 0 };

  const campanha = await obterCampanha(sb, campaignId);
  if (!campanha) return vazio;
  const donoUserId = campanha.user_id;

  const etapas = await listarEtapas(sb, campaignId);
  if (!etapas.length) return vazio;
  const primeira = etapas[0];
  const proximaEm = new Date(Date.now() + Number(primeira.atraso_horas || 0) * 3_600_000).toISOString();

  const porTelefone = new Map<string, LeadParaEnroll>();
  let invalidos = 0;
  const leadsInvalidos: LeadParaEnroll[] = [];
  const comInvalidos = () => (opcoes.coletarInvalidos ? { leadsInvalidos } : {});
  let duplicadosLote = 0;
  for (const lead of leads) {
    const tel = normalizarE164(String(lead.telefone || ""));
    if (!tel) {
      invalidos += 1;
      if (opcoes.coletarInvalidos) leadsInvalidos.push(lead);
      continue;
    }
    if (porTelefone.has(tel)) {
      duplicadosLote += 1;
      continue;
    }
    porTelefone.set(tel, lead);
  }

  if (!porTelefone.size) return { inscritos: 0, invalidos, duplicados: duplicadosLote, opt_out: 0, ...comInvalidos() };

  const optOuts = new Set<string>();
  const todosTels = Array.from(porTelefone.keys());
  for (let i = 0; i < todosTels.length; i += 500) {
    const { data } = await sb
      .from("dispatch_opt_outs")
      .select("telefone")
      .eq("user_id", donoUserId)
      .in("telefone", todosTels.slice(i, i + 500));
    for (const r of data || []) optOuts.add(r.telefone as string);
  }

  let optOutCount = 0;
  const linhas: Array<Record<string, unknown>> = [];
  for (const [tel, lead] of porTelefone) {
    if (optOuts.has(tel)) {
      optOutCount += 1;
      continue;
    }
    linhas.push({
      campaign_id: campaignId,
      nome: String(lead.nome || ""),
      telefone: tel,
      lead_snapshot: lead,
      status: "pendente",
      current_step_id: null,
      proxima_etapa_em: proximaEm,
      variante: sortearVariante(),
      ...colunasOrigemFluxo(opcoes.origemFluxo),
    });
  }

  if (!linhas.length) return { inscritos: 0, invalidos, duplicados: duplicadosLote, opt_out: optOutCount, ...comInvalidos() };

  let inscritos = 0;
  for (let i = 0; i < linhas.length; i += 500) {
    const { data } = await sb
      .from("dispatch_targets")
      .upsert(linhas.slice(i, i + 500), { onConflict: "campaign_id,telefone", ignoreDuplicates: true })
      .select("id");
    inscritos += data?.length || 0;
  }

  const duplicadosDb = Math.max(0, linhas.length - inscritos);
  return { inscritos, invalidos, duplicados: duplicadosLote + duplicadosDb, opt_out: optOutCount, ...comInvalidos() };
}

export async function listarTargetsCampanha(sb: SupabaseClient, campaignId: string): Promise<DispatchTargetRow[]> {
  const { data } = await sb.from("dispatch_targets").select("*").eq("campaign_id", campaignId).order("criado_em", { ascending: false });
  return (data as DispatchTargetRow[]) || [];
}

/** Último erro de cada alvo que falhou na campanha (id do alvo → mensagem). */
export async function motivosFalhaCampanha(sb: SupabaseClient, campaignId: string): Promise<Record<string, string>> {
  const { data } = await sb
    .from("dispatch_messages_log")
    .select("target_id, erro_msg, enviado_em")
    .eq("campaign_id", campaignId)
    .eq("status", "erro")
    .order("enviado_em", { ascending: false })
    .limit(2000);
  const motivos: Record<string, string> = {};
  for (const l of (data ?? []) as { target_id: string; erro_msg: string | null }[]) {
    if (!(l.target_id in motivos)) motivos[l.target_id] = l.erro_msg ?? "";
  }
  return motivos;
}

/** Erro que não adianta repetir: o destino não tem WhatsApp. */
export function falhaDefinitiva(erro: string | undefined): boolean {
  return /não tem WhatsApp|"exists"\s*:\s*false/i.test(erro ?? "");
}

/**
 * Recoloca na fila quem falhou por um motivo que não era do lead (número
 * que envia caído, template faltando, servidor fora do ar). Retoma da
 * etapa em que parou. Quem não tem WhatsApp continua como falha.
 */
export async function retentarFalhas(sb: SupabaseClient, campaignId: string): Promise<{ recolocados: number; semWhatsapp: number }> {
  const { data } = await sb.from("dispatch_targets").select("id").eq("campaign_id", campaignId).eq("status", "falhou");
  const falhos = ((data ?? []) as { id: string }[]).map((t) => t.id);
  if (!falhos.length) return { recolocados: 0, semWhatsapp: 0 };
  const motivos = await motivosFalhaCampanha(sb, campaignId);
  const recolocar = falhos.filter((id) => !falhaDefinitiva(motivos[id]));
  for (let i = 0; i < recolocar.length; i += 200) {
    await sb
      .from("dispatch_targets")
      .update({ status: "pendente", reservado_em: null, proxima_etapa_em: new Date().toISOString(), atualizado_em: new Date().toISOString() })
      .in("id", recolocar.slice(i, i + 200))
      .eq("status", "falhou");
  }
  return { recolocados: recolocar.length, semWhatsapp: falhos.length - recolocar.length };
}

export async function statsCampanha(sb: SupabaseClient, campaignId: string) {
  const targets = await listarTargetsCampanha(sb, campaignId);
  const stats: Record<string, number> = { total: targets.length, pendente: 0, enviando: 0, enviado: 0, concluido: 0, falhou: 0, removido: 0 };
  for (const t of targets) stats[t.status] = (stats[t.status] || 0) + 1;
  return stats;
}

// ── Fila de disparo (usada pelo worker) ────────────────────────────────────

export async function atualizarTarget(sb: SupabaseClient, targetId: string, campos: Partial<DispatchTargetRow>) {
  const { error } = await sb.from("dispatch_targets").update(campos).eq("id", targetId);
  return !error;
}

/** Reivindica atomicamente 1 alvo pronto pra envio pra essa instância (RPC claim_dispatch_target). */
export async function claimTargetParaInstancia(sb: SupabaseClient, instanceId: string): Promise<DispatchTargetRow | null> {
  const { data } = await sb.rpc("claim_dispatch_target", { p_instance_id: instanceId });
  const rows = (data as DispatchTargetRow[]) || [];
  return rows[0] || null;
}

export async function marcarEnviado(
  sb: SupabaseClient,
  target: DispatchTargetRow,
  campaignId: string,
  step: CadenceStepRow,
  etapas: CadenceStepRow[],
  evolutionMessageId: string,
  corpoEnviado: string,
  variante: Variante = "A",
) {
  const prox = proximaEtapa(etapas, step.ordem);
  const agora = new Date();
  // 1º toque marca primeiro_envio_em: é o que o limite de novos/dia conta.
  const primeiroToque = target.current_step_id ? {} : { primeiro_envio_em: agora.toISOString() };
  if (prox) {
    const atraso = Number(prox.atraso_horas || 0) * 3_600_000;
    await sb.from("dispatch_targets").update({
      status: "pendente", current_step_id: step.id, ...primeiroToque,
      proxima_etapa_em: new Date(agora.getTime() + atraso).toISOString(),
      atualizado_em: agora.toISOString(),
    }).eq("id", target.id).eq("status", "enviando");
  } else {
    await sb.from("dispatch_targets").update({
      status: "concluido", current_step_id: step.id, ...primeiroToque, atualizado_em: agora.toISOString(),
    }).eq("id", target.id).eq("status", "enviando");
  }

  await sb.from("dispatch_messages_log").insert({
    target_id: target.id, campaign_id: campaignId, step_id: step.id, variante,
    status: "sucesso", evolution_message_id: evolutionMessageId, corpo_enviado: corpoEnviado,
  });

  // Primeira mensagem desse lead: card do funil automático vai pra "Em cadência".
  if (!target.current_step_id) await primeiroContatoDaCampanha(sb, "dispatch_campaigns", campaignId, [chaveTelefone(target.telefone)]);
}

export async function marcarFalha(
  sb: SupabaseClient, target: DispatchTargetRow, campaignId: string, step: CadenceStepRow | null, erroMsg: string, corpoEnviado = "",
) {
  await sb.from("dispatch_targets").update({ status: "falhou", atualizado_em: new Date().toISOString() }).eq("id", target.id);
  await sb.from("dispatch_messages_log").insert({
    target_id: target.id, campaign_id: campaignId, step_id: step?.id || null,
    status: "erro", erro_msg: String(erroMsg).slice(0, 500), corpo_enviado: corpoEnviado,
  });
}

/**
 * Devolve à fila um alvo reservado que não pôde ser enviado por um motivo
 * que não é dele (número que envia caído, template ainda em análise): volta
 * a "pendente" e tenta de novo depois de `minutos`, sem contar como falha.
 */
export async function devolverParaFila(sb: SupabaseClient, target: DispatchTargetRow, minutos: number) {
  const depois = new Date(Date.now() + minutos * 60_000).toISOString();
  const proxima = target.proxima_etapa_em && target.proxima_etapa_em > depois ? target.proxima_etapa_em : depois;
  await sb.from("dispatch_targets").update({ status: "pendente", reservado_em: null, proxima_etapa_em: proxima }).eq("id", target.id);
}

/** Recupera alvos travados em 'enviando' há mais de `minutos` (crash mid-send) — entrega é 'pelo menos uma vez'. */
export async function requeueTravados(sb: SupabaseClient, minutos = 5): Promise<number> {
  const limite = new Date(Date.now() - minutos * 60_000).toISOString();
  const { data } = await sb.from("dispatch_targets").update({ status: "pendente" }).eq("status", "enviando").lt("reservado_em", limite).select("id");
  return data?.length || 0;
}

/** Após um envio, sorteia e grava quando a instância pode enviar de novo (rate limit anti-banimento). */
export async function liberarProximoEnvio(sb: SupabaseClient, instanceId: string, intervaloMinSeg: number, intervaloMaxSeg: number) {
  const agora = new Date();
  const min = Math.max(1, Math.floor(intervaloMinSeg));
  const max = Math.max(min, Math.floor(intervaloMaxSeg));
  const delaySeg = min + Math.floor(Math.random() * (max - min + 1));
  await sb.from("whatsapp_instances").update({
    ultimo_envio_em: agora.toISOString(),
    proximo_envio_liberado_em: new Date(agora.getTime() + delaySeg * 1000).toISOString(),
  }).eq("id", instanceId);
}

export type { InstanceCanal };
