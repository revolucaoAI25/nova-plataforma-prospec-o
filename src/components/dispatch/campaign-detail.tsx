"use client";

import { DicaVariaveis, inserirNoCursor } from "@/components/dispatch/dica-variaveis";
import { TODOS_OS_GRUPOS } from "@/components/flows/lead-field-reference";
import { RitmoEnvioCard, VarianteBEditor, EscreverCadenciaDialog, aplicarCadenciaEscrita } from "@/components/dispatch/ritmo-cadencia";
import { useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Plus, Trash2, Play, Pause, UserPlus, Sheet as SheetIcon, Activity, ListOrdered, Users, PenLine, Loader2, BadgeCheck } from "lucide-react";
import { EmptyState } from "@/components/ui/empty-state";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from "@/components/ui/select";
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from "@/components/ui/table";
import { useConfirm } from "@/components/ui/confirm-provider";
import { extrairParametrosTemplate } from "@/lib/dispatch-template-shared";
import type { BadgeProps } from "@/components/ui/badge";
import type {
  CadenceStepRow,
  DispatchCampaignRow,
  WhatsappInstanceRow,
  DispatchTargetRow,
  SheetWatcherRow,
  MessageTemplateRow,
  SearchRow,
} from "@/lib/database.types";
import { formatarDataHora } from "@/lib/datas";
import { DESTINOS_TELEFONE, type DestinoTelefone } from "@/lib/phone";
import { AvisoAcessoPlanilha, CampoPlanilha, type ValorPlanilha } from "@/components/sheets/campo-planilha";

/** Motivo de falha em linguagem de gente (o texto técnico fica no title). */
function motivoAmigavel(erro: string | undefined): string {
  const e = erro ?? "";
  if (!e) return "";
  if (/não tem WhatsApp|"exists"\s*:\s*false/i.test(e)) return "Número sem WhatsApp";
  if (/template/i.test(e)) return "Faltava template aprovado (API oficial)";
  if (/Serviço de WhatsApp|Connection Closed|fora do ar|does not exist|respondeu 5\d\d|respondeu 40[134]/i.test(e)) return "O número que envia estava desconectado";
  if (/não está mais ativa/i.test(e)) return "Campanha pausada durante o envio";
  if (/não está mais habilitado/i.test(e)) return "Disparo desabilitado na conta";
  return e.length > 60 ? `${e.slice(0, 60)}…` : e;
}

const ROTULO_TEMPLATE: Record<string, string> = {
  approved: "aprovado", pending: "em análise na Meta", in_appeal: "em recurso na Meta", rejected: "reprovado (crie de novo)",
  disabled: "desativado pela Meta", paused: "pausado pela Meta", rascunho: "não enviado", draft: "não enviado", excluido: "excluído",
};

const TARGET_STATUS_LABEL: Record<string, { label: string; variant: BadgeProps["variant"] }> = {
  pendente: { label: "Pendente", variant: "outline" },
  enviando: { label: "Enviando…", variant: "secondary" },
  enviado: { label: "Enviado", variant: "success" },
  concluido: { label: "Concluído", variant: "success" },
  falhou: { label: "Falhou", variant: "destructive" },
  removido: { label: "Removido", variant: "outline" },
  respondeu: { label: "Respondeu", variant: "success" },
};

function SheetWatcherCard({ campaignId, watcherInicial }: { campaignId: string; watcherInicial: SheetWatcherRow | null }) {
  const [watcher, setWatcher] = useState(watcherInicial);
  const [planilha, setPlanilha] = useState<ValorPlanilha>({ sheetId: "", aba: "" });
  const abaNome = planilha.aba;
  const [colunaTelefone, setColunaTelefone] = useState("Telefone");
  const [colunaNome, setColunaNome] = useState("Nome");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function configurar(e: React.FormEvent) {
    e.preventDefault();
    const sheetId = planilha.sheetId;
    if (!sheetId || !abaNome.trim() || !colunaTelefone.trim()) return;
    setSaving(true);
    setError(null);
    const resp = await fetch(`/api/dispatch/campaigns/${campaignId}/sheet-watcher`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sheetId, abaNome, colunaTelefone, colunaNome: colunaNome || undefined }),
    });
    const data = await resp.json();
    setSaving(false);
    if (!resp.ok) {
      setError(data.error || "Não foi possível configurar o monitoramento.");
      return;
    }
    setWatcher({
      id: data.id,
      campaign_id: campaignId,
      sheet_id: sheetId,
      aba_nome: abaNome,
      coluna_telefone: colunaTelefone,
      coluna_nome: colunaNome || null,
      ultima_linha_processada: 0,
      criado_em: new Date().toISOString(),
    });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base"><SheetIcon className="h-4 w-4" /> Monitorar planilha</CardTitle>
        <CardDescription>
          Novas linhas na planilha viram alvos automaticamente (checado periodicamente pelo worker de fundo).
        </CardDescription>
      </CardHeader>
      <CardContent>
        {watcher ? (
          <div className="flex flex-col gap-2 rounded-xl border border-primary/20 bg-accent p-3 text-sm">
            <div className="flex items-center gap-2">
              <Badge variant="success">Ativo</Badge>
              <span className="text-accent-foreground">
                Aba <strong>{watcher.aba_nome}</strong>, coluna telefone <strong>{watcher.coluna_telefone}</strong>
                {watcher.coluna_nome ? <>, coluna nome <strong>{watcher.coluna_nome}</strong></> : ""}
              </span>
            </div>
            <a
              href={`https://docs.google.com/spreadsheets/d/${watcher.sheet_id}`}
              target="_blank"
              rel="noreferrer"
              className="text-primary hover:underline"
            >
              Abrir planilha
            </a>
            <AvisoAcessoPlanilha sheetId={watcher.sheet_id} />
            <p className="text-xs text-muted-foreground">Última linha processada: {watcher.ultima_linha_processada}</p>
          </div>
        ) : (
          <form onSubmit={configurar} className="flex flex-col gap-3">
            {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
            <CampoPlanilha idPrefixo="watcher" rotuloAba="Aba monitorada" valor={planilha} onChange={setPlanilha} />
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="watcher-col-tel">Coluna telefone</Label>
                <Input id="watcher-col-tel" value={colunaTelefone} onChange={(e) => setColunaTelefone(e.target.value)} placeholder="Telefone ou B" />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="watcher-col-nome">Coluna nome (opcional)</Label>
                <Input id="watcher-col-nome" value={colunaNome} onChange={(e) => setColunaNome(e.target.value)} placeholder="Nome ou A" />
              </div>
            </div>
            <Button type="submit" disabled={saving || !planilha.sheetId || !planilha.aba.trim()} className="self-start">
              {saving ? "Configurando…" : "Ativar monitoramento"}
            </Button>
          </form>
        )}
      </CardContent>
    </Card>
  );
}

export function CampaignDetail({
  campanha,
  etapasIniciais,
  statsIniciais,
  instancias,
  pesquisas,
  targetsIniciais,
  watcherInicial,
  templates,
  motivosFalha = {},
}: {
  motivosFalha?: Record<string, string>;
  campanha: DispatchCampaignRow;
  etapasIniciais: CadenceStepRow[];
  statsIniciais: Record<string, number>;
  instancias: WhatsappInstanceRow[];
  pesquisas: SearchRow[];
  targetsIniciais: DispatchTargetRow[];
  watcherInicial: SheetWatcherRow | null;
  templates: MessageTemplateRow[];
}) {
  const router = useRouter();
  const confirmar = useConfirm();
  const [status, setStatus] = useState(campanha.status);
  const [etapas, setEtapas] = useState(etapasIniciais);
  const [stats, setStats] = useState(statsIniciais);
  const [targets, setTargets] = useState(targetsIniciais);
  const [removendoId, setRemovendoId] = useState<string | null>(null);
  const [retentando, setRetentando] = useState(false);
  const [avisoRetentar, setAvisoRetentar] = useState<{ ok: boolean; msg: string } | null>(null);
  const falhos = targets.filter((t) => t.status === "falhou");
  const falhosRecuperaveis = falhos.filter((t) => motivoAmigavel(motivosFalha[t.id]) !== "Número sem WhatsApp").length;

  async function retentar() {
    setRetentando(true);
    setAvisoRetentar(null);
    const resp = await fetch(`/api/dispatch/campaigns/${campanha.id}/retentar`, { method: "POST" }).catch(() => null);
    const d = (await resp?.json().catch(() => null)) as { recolocados?: number; semWhatsapp?: number; error?: string } | null;
    setRetentando(false);
    if (!resp?.ok) {
      setAvisoRetentar({ ok: false, msg: d?.error ?? "Não foi possível recolocar na fila." });
      return;
    }
    setAvisoRetentar({
      ok: true,
      msg: `${d?.recolocados ?? 0} lead(s) voltaram para a fila e saem no próximo horário da campanha.` +
        (d?.semWhatsapp ? (d.semWhatsapp === 1 ? " 1 continua como falha porque o número não tem WhatsApp." : ` ${d.semWhatsapp} continuam como falha porque os números não têm WhatsApp.`) : ""),
    });
    router.refresh();
    const r = await fetch(`/api/dispatch/campaigns/${campanha.id}`).then((x) => x.json()).catch(() => null);
    if (r?.stats) setStats(r.stats);
    setTargets((prev) => prev.map((t) => (t.status === "falhou" && motivoAmigavel(motivosFalha[t.id]) !== "Número sem WhatsApp" ? { ...t, status: "pendente" } : t)));
  }
  const [feedback, setFeedback] = useState<{ ok: boolean; msg: string } | null>(null);

  async function removerAlvo(targetId: string) {
    if (!(await confirmar({ title: "Remover este alvo?", description: "Ele para de receber mensagens desta e de qualquer outra campanha sua (opt-out).", destructive: true }))) return;
    setRemovendoId(targetId);
    const resp = await fetch(`/api/dispatch/campaigns/${campanha.id}/targets/${targetId}`, { method: "DELETE" });
    setRemovendoId(null);
    if (resp.ok) {
      setTargets((prev) => prev.map((t) => (t.id === targetId ? { ...t, status: "removido" } : t)));
    }
  }

  const [templateId, setTemplateId] = useState("");
  const [parametrosValores, setParametrosValores] = useState<string[]>([]);
  const [atrasoHoras, setAtrasoHoras] = useState(0);
  const [corpoMensagem, setCorpoMensagem] = useState("");
  const refCorpo = useRef<HTMLTextAreaElement>(null);
  const [midiaUrl, setMidiaUrl] = useState("");
  const [addingStep, setAddingStep] = useState(false);
  const [escrevendo, setEscrevendo] = useState(false);
  const [erroEtapa, setErroEtapa] = useState<string | null>(null);

  const [searchId, setSearchId] = useState("");
  const [telefoneDestino, setTelefoneDestino] = useState<DestinoTelefone>("padrao");
  const [manualLista, setManualLista] = useState("");
  const [enrolling, setEnrolling] = useState(false);

  const [instanceId, setInstanceId] = useState(campanha.instance_id);
  const [trocandoNumero, setTrocandoNumero] = useState(false);
  const [criandoTemplates, setCriandoTemplates] = useState(false);
  const [avisoNumero, setAvisoNumero] = useState<{ ok: boolean; msg: string } | null>(null);
  const instancia = instancias.find((i) => i.id === instanceId);
  const canalOficial = instancia?.canal === "oficial";
  // Canal oficial: situação do template de cada etapa (o envio da etapa espera a aprovação da Meta).
  const statusTemplate = (e: CadenceStepRow) => (e.template_id ? templates.find((t) => t.id === e.template_id)?.status_aprovacao ?? "excluido" : null);
  const etapasSemTemplate = canalOficial ? etapas.filter((e) => !e.template_id || ["rejected", "disabled", "paused", "excluido"].includes(statusTemplate(e) ?? "")) : [];
  const etapasEmAnalise = canalOficial ? etapas.filter((e) => e.template_id && !["approved", "rejected", "disabled", "paused", "excluido"].includes(statusTemplate(e) ?? "")) : [];

  async function trocarNumero(novoId: string) {
    setTrocandoNumero(true);
    setAvisoNumero(null);
    const resp = await fetch(`/api/dispatch/campaigns/${campanha.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ instanceId: novoId }),
    }).catch(() => null);
    setTrocandoNumero(false);
    if (!resp?.ok) {
      const data = await resp?.json().catch(() => ({}));
      setAvisoNumero({ ok: false, msg: data?.error ?? "Não foi possível trocar o número." });
      return;
    }
    setInstanceId(novoId);
    router.refresh();
  }

  async function criarTemplatesOficiais() {
    setCriandoTemplates(true);
    setAvisoNumero(null);
    const resp = await fetch(`/api/dispatch/campaigns/${campanha.id}/templates-oficiais`, { method: "POST" }).catch(() => null);
    const data = (await resp?.json().catch(() => ({}))) as { criados?: number; enviados?: number; erros?: { etapa: number; erro: string }[]; error?: string } | undefined;
    setCriandoTemplates(false);
    if (!resp?.ok && !data?.criados) {
      setAvisoNumero({ ok: false, msg: data?.error ?? data?.erros?.map((e) => `Etapa ${e.etapa}: ${e.erro}`).join(" ") ?? "Não foi possível criar os templates." });
      return;
    }
    const erros = data?.erros ?? [];
    setAvisoNumero({
      ok: !erros.length,
      msg: `${data?.enviados ?? 0} template(s) enviado(s) para a análise da Meta. A campanha começa a enviar cada etapa assim que o template dela for aprovado (costuma levar de minutos a algumas horas).` +
        (erros.length ? ` Atenção: ${erros.map((e) => `etapa ${e.etapa}: ${e.erro}`).join("; ")}` : ""),
    });
    await recarregarEtapas();
    router.refresh();
  }
  const templatesAprovados = templates.filter((t) => t.instance_id === instancia?.id && t.status_aprovacao === "approved");

  // Canal oficial não aceita texto livre — enviarEtapaOficial sempre exige
  // template. Derivado direto de canalOficial (sem estado próprio nem
  // toggle) pra não reabrir o gap: sem isso, o padrão "texto" da UI levava
  // etapas de instâncias oficiais a falhar em todo envio.
  const modoMensagem: "texto" | "template" = canalOficial ? "template" : "texto";

  async function alternarStatus() {
    const novo = status === "ativa" ? "pausada" : "ativa";
    const resp = await fetch(`/api/dispatch/campaigns/${campanha.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: novo }),
    });
    if (resp.ok) setStatus(novo);
  }

  const templateSelecionado = templatesAprovados.find((t) => t.id === templateId);
  const numerosParametros = templateSelecionado ? extrairParametrosTemplate(templateSelecionado.corpo) : [];

  function selecionarTemplate(novoId: string) {
    setTemplateId(novoId);
    const tpl = templatesAprovados.find((t) => t.id === novoId);
    setParametrosValores(tpl ? extrairParametrosTemplate(tpl.corpo).map(() => "") : []);
  }

  async function adicionarEtapa(e: React.FormEvent) {
    e.preventDefault();
    const corpo = modoMensagem === "template" ? templateSelecionado?.corpo || "" : corpoMensagem;
    if (!corpo.trim() || (modoMensagem === "template" && !templateId)) return;
    setAddingStep(true);
    const resp = await fetch(`/api/dispatch/campaigns/${campanha.id}/steps`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ordem: etapas.length + 1,
        atrasoHoras,
        corpoMensagem: corpo,
        midiaUrl: modoMensagem === "texto" && midiaUrl.trim() ? midiaUrl.trim() : undefined,
        templateId: modoMensagem === "template" ? templateId : undefined,
        parametrosTemplate: modoMensagem === "template" ? parametrosValores : undefined,
      }),
    });
    setAddingStep(false);
    if (resp.ok) {
      setCorpoMensagem("");
      setMidiaUrl("");
      setTemplateId("");
      setParametrosValores([]);
      setAtrasoHoras(0);
      router.refresh();
      const listResp = await fetch(`/api/dispatch/campaigns/${campanha.id}`);
      const data = await listResp.json();
      setEtapas(data.etapas || []);
    }
  }

  async function recarregarEtapas() {
    const resp = await fetch(`/api/dispatch/campaigns/${campanha.id}`);
    const data = await resp.json().catch(() => ({}));
    if (data.etapas) setEtapas(data.etapas);
  }

  async function removerEtapa(stepId: string) {
    setErroEtapa(null);
    const resp = await fetch(`/api/dispatch/campaigns/${campanha.id}/steps/${stepId}`, { method: "DELETE" });
    if (!resp.ok) {
      const data = await resp.json().catch(() => ({}));
      setErroEtapa(data.error || "Não foi possível remover a etapa.");
      return;
    }
    setEtapas((prev) => prev.filter((e) => e.id !== stepId));
  }

  async function salvarCadenciaEscrita(novas: Parameters<typeof aplicarCadenciaEscrita>[2]) {
    const erro = await aplicarCadenciaEscrita(`/api/dispatch/campaigns/${campanha.id}/steps`, etapas, novas, (e) => ({
      atrasoHoras: e.atrasoHoras, corpoMensagem: e.texto, corpoMensagemB: e.textoB,
    }));
    await recarregarEtapas();
    return erro;
  }

  async function inscrever() {
    if (!etapas.length) {
      setFeedback({ ok: false, msg: "Crie ao menos uma etapa de cadência antes de inscrever alvos." });
      return;
    }
    setEnrolling(true);
    setFeedback(null);

    const body: Record<string, unknown> = {};
    if (searchId) {
      body.searchId = searchId;
      body.telefoneDestino = telefoneDestino;
    } else if (manualLista.trim()) {
      body.leads = manualLista
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => {
          const [nome, telefone] = l.split(",").map((x) => x.trim());
          return telefone ? { nome, telefone } : { nome: "", telefone: nome };
        });
    } else {
      setFeedback({ ok: false, msg: "Escolha uma pesquisa do histórico ou cole uma lista de nome,telefone." });
      setEnrolling(false);
      return;
    }

    const resp = await fetch(`/api/dispatch/campaigns/${campanha.id}/enroll`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await resp.json();
    setEnrolling(false);
    if (!resp.ok) {
      setFeedback({ ok: false, msg: data.error || "Não foi possível inscrever os alvos." });
      return;
    }
    setFeedback({
      ok: true,
      msg: `${data.inscritos} inscritos · ${data.duplicados} duplicados · ${data.opt_out} em opt-out · ${data.invalidos} inválidos` +
        (data.sem_telefone_escolhido ? ` · ${data.sem_telefone_escolhido} sem o telefone escolhido.` : "."),
    });
    setManualLista("");
    setSearchId("");
    router.refresh();
    const statsResp = await fetch(`/api/dispatch/campaigns/${campanha.id}`);
    const statsData = await statsResp.json();
    setStats(statsData.stats || stats);
  }

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardHeader className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="flex items-center gap-2 text-base"><Activity className="h-4 w-4 text-primary" /> Status</CardTitle>
            <CardDescription>{instancia ? `Enviando por ${instancia.nome}${canalOficial ? " · API oficial" : " · QR Code"}` : "Sem número escolhido"}</CardDescription>
          </div>
          <div className="flex items-center gap-2">
            <Badge variant={status === "ativa" ? "success" : "outline"}>{status}</Badge>
            <Button size="sm" onClick={alternarStatus} disabled={!etapas.length}>
              {status === "ativa" ? <><Pause className="h-4 w-4" /> Pausar</> : <><Play className="h-4 w-4" /> Ativar</>}
            </Button>
          </div>
        </CardHeader>
        <div className="flex flex-col gap-3 px-6 pb-4">
          <div className="flex flex-col gap-1.5 sm:max-w-md">
            <Label htmlFor="numero-campanha">Número que envia</Label>
            {instancias.length ? (
              <Select value={instanceId ?? undefined} onValueChange={trocarNumero} disabled={trocandoNumero}>
                <SelectTrigger id="numero-campanha"><SelectValue placeholder="Escolha o número" /></SelectTrigger>
                <SelectContent>
                  {instancias.map((i) => (
                    <SelectItem key={i.id} value={i.id}>
                      {i.nome} · {i.canal === "oficial" ? "API oficial" : "QR Code"}{i.status !== "conectado" ? " (desconectado)" : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <p className="text-sm text-muted-foreground">Nenhum número conectado ainda. <Link href="/disparo/numeros" className="font-medium text-primary underline-offset-4 hover:underline">Conectar um número</Link></p>
            )}
          </div>
          {!instancia && instancias.length > 0 && (
            <Alert variant="destructive"><AlertDescription>Esta campanha está sem número: escolha acima por qual número ela envia. Até lá, nada é enviado.</AlertDescription></Alert>
          )}
          {instancia && instancia.status !== "conectado" && (
            <Alert variant="destructive">
              <AlertDescription>
                O número {instancia.nome} está desconectado: as mensagens esperam na fila (ninguém é perdido) até ele voltar.{" "}
                <Link href="/disparo/numeros" className="font-medium underline underline-offset-4">Reconectar em Números</Link> ou escolha outro número acima.
              </AlertDescription>
            </Alert>
          )}
          {canalOficial && etapas.length > 0 && (etapasSemTemplate.length > 0 || etapasEmAnalise.length > 0) && (
            <Alert>
              <AlertDescription className="flex flex-col gap-3">
                <span>
                  <b>A API oficial só envia mensagens com template aprovado pela Meta.</b>{" "}
                  {etapasSemTemplate.length > 0
                    ? `${etapasSemTemplate.length} de ${etapas.length} etapa(s) ainda estão em texto livre. Crie os templates a partir das mensagens da cadência: cada variável continua vindo do lead.`
                    : `${etapasEmAnalise.length} etapa(s) com template em análise na Meta. Cada etapa começa a sair assim que o template dela for aprovado.`}
                </span>
                {etapasSemTemplate.length > 0 && (
                  <Button type="button" size="sm" className="self-start" onClick={criarTemplatesOficiais} disabled={criandoTemplates}>
                    {criandoTemplates ? <Loader2 className="h-4 w-4 animate-spin" /> : <BadgeCheck className="h-4 w-4" />} Criar templates da Meta a partir das mensagens
                  </Button>
                )}
              </AlertDescription>
            </Alert>
          )}
          {avisoNumero && (
            <Alert variant={avisoNumero.ok ? "success" : "destructive"} role="status"><AlertDescription>{avisoNumero.msg}</AlertDescription></Alert>
          )}
        </div>
        <CardContent>
          <div className="flex flex-wrap gap-2">
            {Object.entries(stats).map(([k, v]) => (
              <Badge key={k} variant="secondary">{k}: {v}</Badge>
            ))}
          </div>
        </CardContent>
      </Card>

      <RitmoEnvioCard
        endpoint={`/api/dispatch/campaigns/${campanha.id}`}
        campanha={campanha}
        pisoIntervaloSeg={5}
        novosNaFila={targets.filter((t) => t.status === "pendente" && !t.current_step_id).length}
        canalLabel="no mesmo número"
        sugestaoLimite="Número novo ou aquecendo: 20 a 30. Número com uso diário há meses: até 60 a 80. Vazio = sem limite."
      />

      <Card data-guia="mensagens_whatsapp">
        <CardHeader className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <CardTitle className="flex items-center gap-2 text-base"><ListOrdered className="h-4 w-4 text-primary" /> Cadência de mensagens</CardTitle>
            <CardDescription>Cada etapa dispara após o atraso configurado desde a etapa anterior (ou desde a inscrição, na 1ª).</CardDescription>
          </div>
          {!canalOficial && (
            <Button type="button" variant="outline" size="sm" onClick={() => setEscrevendo(true)}>
              <PenLine className="h-4 w-4" /> {etapas.length ? "Editar como texto" : "Escrever a cadência inteira"}
            </Button>
          )}
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {etapas.length === 0 && (
            <EmptyState icon={ListOrdered} title="Nenhuma etapa criada ainda" className="py-8" />
          )}
          {etapas.map((e) => (
            <div key={e.id} className="flex items-start justify-between gap-3 rounded-xl border border-border p-3">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <p className="text-xs text-muted-foreground">
                  Etapa {e.ordem} · {e.atraso_horas}h de atraso{e.template_id && canalOficial ? ` · template ${ROTULO_TEMPLATE[statusTemplate(e) ?? ""] ?? statusTemplate(e)}` : e.template_id ? " · via template" : ""}
                </p>
                <p className="whitespace-pre-wrap text-sm">{e.corpo_mensagem}</p>
                {!e.template_id && (
                  <VarianteBEditor
                    endpoint={`/api/dispatch/campaigns/${campanha.id}/steps/${e.id}`}
                    campos={[{ chave: "corpoMensagemB", rotulo: "Mensagem B", valor: e.corpo_mensagem_b, max: 4000 }]}
                    canal="whatsapp"
                    indice={e.ordem - 1}
                  />
                )}
              </div>
              <Button aria-label="Remover etapa" title="Remover etapa" variant="ghost" size="icon" onClick={() => removerEtapa(e.id)} className="shrink-0">
                <Trash2 className="h-4 w-4 text-destructive" />
              </Button>
            </div>
          ))}

          {erroEtapa && (
            <Alert variant="destructive" role="alert"><AlertDescription>{erroEtapa}</AlertDescription></Alert>
          )}

          <EscreverCadenciaDialog
            canal="whatsapp"
            aberto={escrevendo}
            onOpenChange={setEscrevendo}
            etapasExistentes={etapas.map((e) => ({ atrasoHoras: Number(e.atraso_horas), texto: e.corpo_mensagem, textoB: e.corpo_mensagem_b }))}
            onCriar={salvarCadenciaEscrita}
          />

          <form onSubmit={adicionarEtapa} className="flex flex-col gap-3 rounded-xl border border-dashed border-border p-3">
            <div className="flex flex-wrap items-center gap-2">
              <Label htmlFor="atraso" className="shrink-0">Atraso (horas)</Label>
              <Input id="atraso" type="number" min={0} step={0.5} value={atrasoHoras} onChange={(e) => setAtrasoHoras(Number(e.target.value))} className="w-28" />

              {canalOficial && (
                <div className="ml-auto flex items-center gap-2">
                  {/* Canal oficial só aceita template aprovado — "texto livre" não é uma opção
                      válida aqui (enviarEtapaOficial sempre exige template_id), então não é oferecida. */}
                  <Badge variant="secondary" className="shrink-0">Tipo: Template aprovado</Badge>
                </div>
              )}
            </div>

            {modoMensagem === "template" ? (
              templatesAprovados.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  Nenhum template aprovado para essa instância ainda — crie e envie um para aprovação na página de Disparo.
                </p>
              ) : (
                <div className="flex flex-col gap-3">
                  <Select value={templateId} onValueChange={selecionarTemplate}>
                    <SelectTrigger><SelectValue placeholder="Escolher template aprovado" /></SelectTrigger>
                    <SelectContent>
                      {templatesAprovados.map((t) => (
                        <SelectItem key={t.id} value={t.id}>{t.nome}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {templateSelecionado && (
                    <>
                      <p className="whitespace-pre-wrap rounded-lg border border-border bg-secondary/30 p-2.5 text-xs text-muted-foreground">
                        {templateSelecionado.corpo}
                      </p>
                      {numerosParametros.length > 0 && (
                        <div className="flex flex-col gap-2">
                          <Label className="text-xs text-muted-foreground">
                            O que entra em cada variável do template: escolha um dado do lead ou escreva um texto fixo.
                          </Label>
                          {numerosParametros.map((n, i) => (
                            <div key={n} className="flex flex-col gap-1.5 sm:flex-row sm:items-center">
                              <span className="w-10 shrink-0 font-mono text-xs text-muted-foreground">{`{{${n}}}`}</span>
                              <Select
                                value={/^\{\{\w+\}\}$/.test(parametrosValores[i] ?? "") ? parametrosValores[i] : "__texto__"}
                                onValueChange={(v) => setParametrosValores((prev) => {
                                  const novo = [...prev];
                                  novo[i] = v === "__texto__" ? "" : v;
                                  return novo;
                                })}
                              >
                                <SelectTrigger className="sm:w-64"><SelectValue placeholder="Dado do lead" /></SelectTrigger>
                                <SelectContent>
                                  <SelectItem value="__texto__">Texto fixo (escrever ao lado)</SelectItem>
                                  {TODOS_OS_GRUPOS.flatMap((g) => g.campos).filter((c, j, todos) => todos.findIndex((x) => x.chave === c.chave) === j).map((c) => (
                                    <SelectItem key={c.chave} value={`{{${c.chave}}}`}>{c.label}</SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                              <Input
                                value={parametrosValores[i] ?? ""}
                                onChange={(e) => setParametrosValores((prev) => {
                                  const novo = [...prev];
                                  novo[i] = e.target.value;
                                  return novo;
                                })}
                                placeholder="Texto fixo ou {{campo|padrão}}"
                              />
                            </div>
                          ))}
                        </div>
                      )}
                    </>
                  )}
                </div>
              )
            ) : (
              <div className="flex flex-col gap-1.5">
                <Textarea
                  ref={refCorpo}
                  value={corpoMensagem}
                  onChange={(e) => setCorpoMensagem(e.target.value)}
                  placeholder="Ex.: Oi {{primeiro_nome}}, tudo bem? Vi que a {{empresa|sua empresa}}…"
                  rows={3}
                />
                <DicaVariaveis
                  texto={corpoMensagem}
                  leads={targets.filter((t) => t.status !== "removido").slice(0, 20).map((t) => t.lead_snapshot)}
                  onInserir={(t) => setCorpoMensagem(inserirNoCursor(refCorpo.current, corpoMensagem, t))}
                />
                <Label htmlFor="midia-url" className="mt-1 text-xs text-muted-foreground">
                  Mídia (opcional) — URL pública de imagem, vídeo ou documento
                </Label>
                <Input
                  id="midia-url"
                  value={midiaUrl}
                  onChange={(e) => setMidiaUrl(e.target.value)}
                  placeholder="https://exemplo.com/imagem.jpg"
                />
              </div>
            )}

            <Button type="submit" disabled={addingStep} className="self-start">
              <Plus className="h-4 w-4" /> {addingStep ? "Adicionando…" : "Adicionar etapa"}
            </Button>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base"><UserPlus className="h-4 w-4 text-primary" /> Inscrever alvos</CardTitle>
          <CardDescription>De uma pesquisa do histórico, ou colando uma lista (uma linha por lead: nome,telefone).</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {feedback && (
            <Alert variant={feedback.ok ? "success" : "destructive"}>
              <AlertDescription>{feedback.msg}</AlertDescription>
            </Alert>
          )}
          <Select value={searchId} onValueChange={setSearchId}>
            <SelectTrigger><SelectValue placeholder="Escolher pesquisa do histórico" /></SelectTrigger>
            <SelectContent>
              {pesquisas.map((p) => (
                <SelectItem key={p.id} value={p.id}>
                  {(p.nicho || p.localidade || "Pesquisa")} — {p.total_results} leads
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {searchId && (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="telefone-destino">Enviar para</Label>
              <Select value={telefoneDestino} onValueChange={(v) => setTelefoneDestino(v as DestinoTelefone)}>
                <SelectTrigger id="telefone-destino"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {DESTINOS_TELEFONE.map((d) => <SelectItem key={d.id} value={d.id}>{d.rotulo}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          )}
          <span className="text-center text-xs text-muted-foreground">ou</span>
          <Textarea
            value={manualLista}
            onChange={(e) => setManualLista(e.target.value)}
            placeholder={"João Silva,5511999999999\nMaria Souza,5511988888888"}
            rows={4}
          />
          <Button onClick={inscrever} disabled={enrolling} className="self-start">
            <UserPlus className="h-4 w-4" /> {enrolling ? "Inscrevendo…" : "Inscrever"}
          </Button>
        </CardContent>
      </Card>

      <SheetWatcherCard campaignId={campanha.id} watcherInicial={watcherInicial} />

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base"><Users className="h-4 w-4 text-primary" /> Alvos inscritos</CardTitle>
          <CardDescription>{targets.length} no total.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {falhosRecuperaveis > 0 && (
            <Alert>
              <AlertDescription className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <span>{falhosRecuperaveis} lead(s) falharam por um problema que não era deles (número desconectado, template faltando). Dá para tentar de novo, de onde pararam.</span>
                <Button type="button" size="sm" onClick={retentar} disabled={retentando} className="shrink-0">
                  {retentando ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />} Tentar de novo os que falharam
                </Button>
              </AlertDescription>
            </Alert>
          )}
          {avisoRetentar && <Alert variant={avisoRetentar.ok ? "success" : "destructive"} role="status"><AlertDescription>{avisoRetentar.msg}</AlertDescription></Alert>}
          {targets.length === 0 ? (
            <EmptyState icon={Users} title="Nenhum alvo inscrito ainda" description="Inscreva leads de uma pesquisa do histórico ou colando uma lista." />
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Nome</TableHead>
                  <TableHead>Telefone</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Próxima etapa</TableHead>
                  <TableHead className="w-10" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {targets.slice(0, 200).map((t) => {
                  const s = TARGET_STATUS_LABEL[t.status] ?? { label: t.status, variant: "outline" as const };
                  const removivel = t.status !== "removido" && t.status !== "concluido";
                  return (
                    <TableRow key={t.id}>
                      <TableCell className="max-w-[220px] truncate font-medium">{t.nome || "—"}</TableCell>
                      <TableCell>{t.telefone}</TableCell>
                      <TableCell>
                        <Badge variant={s.variant}>{s.label}</Badge>
                        {t.status === "falhou" && motivosFalha[t.id] && (
                          <p className="mt-1 max-w-[240px] text-xs text-muted-foreground" title={motivosFalha[t.id]}>{motivoAmigavel(motivosFalha[t.id])}</p>
                        )}
                      </TableCell>
                      <TableCell>{formatarDataHora(t.proxima_etapa_em)}</TableCell>
                      <TableCell>
                        {removivel && (
                          <Button
                            type="button" variant="ghost" size="icon" title="Remover e não contatar de novo"
                            onClick={() => removerAlvo(t.id)} disabled={removendoId === t.id}
                          >
                            <Trash2 className="h-3.5 w-3.5 text-destructive" />
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
          {targets.length > 200 && (
            <p className="border-t border-border p-3 text-center text-xs text-muted-foreground">
              Mostrando 200 de {targets.length} alvos.
            </p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
