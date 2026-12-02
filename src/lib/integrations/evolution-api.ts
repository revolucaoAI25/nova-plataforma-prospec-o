// Wrapper fino para a Evolution API (gateway WhatsApp não-oficial,
// self-hosted). Auth: header `apikey` (chave global da instância do
// servidor). Portado de modules/evolution_api.py.
//
// Configuração: cadastrada em /admin (platform_settings:
// evolution_api_url, evolution_api_key) ou, na ausência,
// EVOLUTION_API_URL/EVOLUTION_API_KEY do ambiente — ver
// src/lib/platform-settings.ts.
import { configPlataforma } from "@/lib/platform-settings";
import { tokenWebhook, tokenWebhookConfere, urlBaseApp } from "@/lib/webhook-token";

async function baseUrl(): Promise<string> {
  const url = await configPlataforma("evolution_api_url", process.env.EVOLUTION_API_URL);
  return url.replace(/\/$/, "");
}

async function headers(): Promise<Record<string, string>> {
  const chave = await configPlataforma("evolution_api_key", process.env.EVOLUTION_API_KEY);
  return { apikey: chave, "Content-Type": "application/json" };
}

export async function evolutionConfigurado(): Promise<boolean> {
  const [url, chave] = await Promise.all([
    configPlataforma("evolution_api_url", process.env.EVOLUTION_API_URL),
    configPlataforma("evolution_api_key", process.env.EVOLUTION_API_KEY),
  ]);
  return Boolean(url && chave);
}

/** Erro de uma chamada à Evolution, com o status HTTP (0 = sem resposta). */
export class ErroEvolution extends Error {
  constructor(message: string, readonly status: number, readonly corpo: string) {
    super(message);
  }
}

async function req(path: string, init?: RequestInit) {
  let resp: Response;
  try {
    resp = await fetch(`${await baseUrl()}${path}`, { ...init, headers: await headers(), signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    throw new ErroEvolution(`Serviço de WhatsApp fora do ar: ${(e as Error).message}`, 0, "");
  }
  if (!resp.ok) {
    const corpo = (await resp.text()).slice(0, 600);
    throw new ErroEvolution(`Serviço de WhatsApp respondeu ${resp.status}: ${corpo.slice(0, 300)}`, resp.status, corpo);
  }
  return resp.json();
}

/** A instância não existe mais na Evolution (servidor reiniciado sem guardar sessões, ou removida por lá). */
export function instanciaInexistente(e: unknown): boolean {
  return e instanceof ErroEvolution && (e.status === 404 || /does not exist|not found|não existe/i.test(e.corpo));
}

/**
 * Por que um envio falhou: `numero` = o destino não tem WhatsApp e `lead` =
 * a Evolution recusou esta mensagem (só esse lead falha); `instancia` = o problema é do número que envia ou do servidor
 * (desconectado, fora do ar, sessão caída) e o lead deve esperar e tentar de
 * novo, sem ser marcado como falha.
 */
export function motivoFalhaEnvio(e: unknown): "numero" | "lead" | "instancia" {
  if (!(e instanceof ErroEvolution)) return "instancia";
  if (e.status === 400 && /"exists"\s*:\s*false/.test(e.corpo)) return "numero";
  // Outro 4xx (exceto autenticação, instância sumida e limite): problema
  // desta mensagem/lead. Repetir não resolve, então só ele falha.
  if (e.status >= 400 && e.status < 500 && ![401, 403, 404, 408, 429].includes(e.status)) return "lead";
  return "instancia";
}

/** Versão do servidor (GET /), ex.: "2.3.7". Null se não respondeu. */
export async function versaoEvolution(): Promise<string | null> {
  try {
    const data = await req("/");
    return typeof data?.version === "string" ? data.version : null;
  } catch {
    return null;
  }
}

export async function criarInstancia(nomeInstancia: string) {
  return req("/instance/create", {
    method: "POST",
    body: JSON.stringify({ instanceName: nomeInstancia, qrcode: true, integration: "WHATSAPP-BAILEYS" }),
  });
}

/**
 * QR Code da instância. Com `numero` (DDI + DDD + número, só dígitos), a
 * Evolution devolve também um código de pareamento de 8 letras, para
 * conectar digitando o código no celular em vez de escanear.
 */
export async function obterQrcode(nomeInstancia: string, numero?: string) {
  const query = numero ? `?${new URLSearchParams({ number: numero })}` : "";
  return req(`/instance/connect/${encodeURIComponent(nomeInstancia)}${query}`);
}

/**
 * Retorna (estado, numero) — `connectionState` tem um bug conhecido na
 * Evolution API onde fica preso em "connecting" mesmo já pareado, então
 * também consulta `fetchInstances`, que reflete o estado real mais rápido
 * e traz o número conectado.
 */
export async function statusENumero(nomeInstancia: string): Promise<{ estado: string; numero: string }> {
  const erros: unknown[] = [];
  let estadoCs = "";
  try {
    const data = await req(`/instance/connectionState/${encodeURIComponent(nomeInstancia)}`);
    estadoCs = data?.instance?.state || "";
  } catch (e) {
    erros.push(e);
  }

  let estadoFi = "";
  let numero = "";
  try {
    const params = new URLSearchParams({ instanceName: nomeInstancia });
    const itens = await req(`/instance/fetchInstances?${params}`);
    if (Array.isArray(itens) && !itens.length && erros.some(instanciaInexistente)) return { estado: "inexistente", numero: "" };
    const item = Array.isArray(itens) && itens.length ? itens[0] : {};
    const inst = item?.instance ?? item ?? {};
    estadoFi = inst.connectionStatus || inst.state || "";
    numero = inst.number || (inst.ownerJid || "").split("@")[0] || "";
  } catch (e) {
    erros.push(e);
  }

  // As duas consultas falharam: ou a instância não existe mais (vira
  // "inexistente", para recriar), ou o servidor está fora do ar (sobe o
  // erro: não dá para dizer que o número caiu).
  if (erros.length === 2) {
    if (erros.some(instanciaInexistente)) return { estado: "inexistente", numero: "" };
    throw erros[0];
  }
  const estado = estadoCs === "open" || estadoFi === "open" ? "open" : estadoCs || estadoFi || "close";
  return { estado, numero };
}

/**
 * Recomeça a sessão de uma instância que parou de gerar QR (a Evolution
 * encerra a sessão quando o QR expira várias vezes sem ser lido).
 */
export async function recomecarSessao(nomeInstancia: string) {
  await fetch(`${await baseUrl()}/instance/logout/${encodeURIComponent(nomeInstancia)}`, { method: "DELETE", headers: await headers() }).catch(() => undefined);
  await fetch(`${await baseUrl()}/instance/restart/${encodeURIComponent(nomeInstancia)}`, { method: "POST", headers: await headers() }).catch(() => undefined);
}

export async function desconectarInstancia(nomeInstancia: string) {
  await fetch(`${await baseUrl()}/instance/logout/${encodeURIComponent(nomeInstancia)}`, {
    method: "DELETE",
    headers: await headers(),
  });
}

export async function excluirInstancia(nomeInstancia: string) {
  await fetch(`${await baseUrl()}/instance/delete/${encodeURIComponent(nomeInstancia)}`, {
    method: "DELETE",
    headers: await headers(),
  });
}

/** numeroE164 sem "+". Retorna o payload — key.id é o ID da mensagem. */
export async function enviarTexto(nomeInstancia: string, numeroE164: string, texto: string) {
  return req(`/message/sendText/${encodeURIComponent(nomeInstancia)}`, {
    method: "POST",
    body: JSON.stringify({ number: numeroE164, text: texto }),
  });
}

const EXT_PARA_TIPO: Record<string, "image" | "video" | "document"> = {
  jpg: "image", jpeg: "image", png: "image", webp: "image", gif: "image",
  mp4: "video", mov: "video", webm: "video",
};

/** Deriva o `mediatype` esperado pela Evolution API a partir da extensão da URL — documento por padrão. */
export function tipoMidiaPorUrl(url: string): "image" | "video" | "document" {
  const ext = url.split("?")[0].split(".").pop()?.toLowerCase() || "";
  return EXT_PARA_TIPO[ext] || "document";
}

/**
 * Envia mídia (imagem/vídeo/documento) por URL pública, com legenda. Formato
 * documentado do endpoint `/message/sendMedia` — não confirmado contra um
 * servidor real nesta integração (mesma ressalva de outras integrações
 * externas do projeto), mas é o payload padrão da Evolution API v2.
 */
export async function enviarMidia(nomeInstancia: string, numeroE164: string, mediaUrl: string, legenda: string) {
  return req(`/message/sendMedia/${encodeURIComponent(nomeInstancia)}`, {
    method: "POST",
    body: JSON.stringify({ number: numeroE164, mediatype: tipoMidiaPorUrl(mediaUrl), media: mediaUrl, caption: legenda }),
  });
}

// ── Webhook de mensagens recebidas (detecção de resposta) ──────────
// Cada instância registra na Evolution um webhook MESSAGES_UPSERT (resposta)
// e MESSAGES_UPDATE (entregue/lida) apontando pra /api/webhooks/evolution. A autenticação é um token por
// instância (HMAC do nome com um segredo do servidor) mandado num header
// customizado — a rota recalcula e compara, sem guardar token no banco.

export async function tokenWebhookEvolution(nomeInstancia: string): Promise<string> {
  return tokenWebhook(`evolution:${nomeInstancia}`);
}

export async function tokenWebhookValido(nomeInstancia: string, recebido: string | null): Promise<boolean> {
  return tokenWebhookConfere(`evolution:${nomeInstancia}`, recebido);
}

export function urlWebhookEvolution(): string | null {
  const base = urlBaseApp();
  return base ? `${base}/api/webhooks/evolution` : null;
}

/** Registra (ou re-registra) o webhook de mensagens recebidas na instância. Retorna false se não deu. */
export async function configurarWebhookMensagens(nomeInstancia: string): Promise<boolean> {
  const url = urlWebhookEvolution();
  const token = await tokenWebhookEvolution(nomeInstancia);
  if (!url || !token) return false;
  await req(`/webhook/set/${encodeURIComponent(nomeInstancia)}`, {
    method: "POST",
    body: JSON.stringify({
      webhook: {
        enabled: true,
        url,
        byEvents: false,
        base64: false,
        headers: { "x-webhook-token": token },
        // UPSERT = mensagem recebida (resposta); UPDATE = status das enviadas (entregue/lida).
        events: ["MESSAGES_UPSERT", "MESSAGES_UPDATE"],
      },
    }),
  });
  return true;
}
