import { cookies } from "next/headers";

/**
 * "Entrar como cliente" (suporte): o admin abre uma sessão na conta do
 * cliente sem saber nem trocar a senha dele. A sessão do admin fica guardada
 * num cookie httpOnly (o refresh token) para voltar depois, e outro cookie
 * marca o acesso, para a faixa de aviso aparecer em todas as telas.
 *
 * Os cookies não dão poder nenhum sozinhos: o da marcação só mostra a faixa,
 * e voltar exige um refresh token válido de um admin.
 */
export const COOKIE_ACESSO = "lm_acesso_suporte";
export const COOKIE_VOLTA = "lm_acesso_volta";
/**
 * Os cookies do acesso precisam durar tanto quanto a sessão do cliente que
 * o admin abriu: se sumissem antes, a faixa sumiria e o "sair" deslogaria o
 * cliente em todos os aparelhos. O acesso termina no "Voltar para o admin".
 */
export const DURACAO_ACESSO_S = 30 * 24 * 60 * 60;

export interface AcessoSuporte {
  /** Linha em acessos_suporte (null sem a migration 0051). */
  acessoId: number | null;
  adminId: string;
  clienteId: string;
  clienteNome: string;
}

export function codificarAcesso(a: AcessoSuporte): string {
  return Buffer.from(JSON.stringify(a)).toString("base64url");
}

function decodificarAcesso(valor: string | undefined): AcessoSuporte | null {
  if (!valor) return null;
  try {
    const a = JSON.parse(Buffer.from(valor, "base64url").toString("utf8")) as AcessoSuporte;
    return a && typeof a.clienteId === "string" && typeof a.adminId === "string" ? a : null;
  } catch {
    return null;
  }
}

export function opcoesCookie(maxAge = DURACAO_ACESSO_S) {
  return { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax" as const, path: "/", maxAge };
}

/** O acesso de suporte em andamento, se a sessão atual for a do cliente que o admin abriu. */
export async function acessoSuporteAtivo(usuarioAtualId: string): Promise<AcessoSuporte | null> {
  const loja = await cookies();
  const acesso = decodificarAcesso(loja.get(COOKIE_ACESSO)?.value);
  if (!acesso || acesso.clienteId !== usuarioAtualId || !loja.get(COOKIE_VOLTA)?.value) return null;
  return acesso;
}

/** Lê o acesso sem conferir o usuário (para encerrar). */
export async function lerAcessoSuporte(): Promise<{ acesso: AcessoSuporte | null; volta: string | null }> {
  const loja = await cookies();
  return { acesso: decodificarAcesso(loja.get(COOKIE_ACESSO)?.value), volta: loja.get(COOKIE_VOLTA)?.value ?? null };
}

export async function limparAcessoSuporte(): Promise<void> {
  const loja = await cookies();
  loja.set(COOKIE_ACESSO, "", opcoesCookie(0));
  loja.set(COOKIE_VOLTA, "", opcoesCookie(0));
}
