"use client";

import { useState } from "react";
import { Eye, Loader2, Undo2 } from "lucide-react";

/** Volta para a conta do admin (encerra só a sessão aberta pelo suporte). */
export async function voltarParaAdmin(): Promise<void> {
  const resp = await fetch("/api/acesso-cliente/sair", { method: "POST" }).catch(() => null);
  const data = (await resp?.json().catch(() => ({}))) as { destino?: string } | undefined;
  window.location.assign(data?.destino ?? "/login");
}

/**
 * Faixa fixa no topo enquanto um admin está dentro da conta de um cliente,
 * para nunca esquecer que está mexendo na conta de outra pessoa.
 */
export function FaixaAcessoSuporte({ nome, email }: { nome: string; email: string }) {
  const [saindo, setSaindo] = useState(false);
  return (
    <div
      role="status"
      className="sticky top-0 z-30 flex flex-wrap items-center justify-center gap-x-4 gap-y-2 bg-amber-400 px-4 py-2 text-sm font-medium text-amber-950"
    >
      <span className="flex min-w-0 items-center gap-2">
        <Eye className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span className="min-w-0">
          Você está na conta de <b>{nome}</b>
          {email && email !== nome ? <span className="hidden sm:inline"> ({email})</span> : null} como suporte. O que fizer aqui vale na conta do cliente.
        </span>
      </span>
      <button
        type="button"
        onClick={() => {
          setSaindo(true);
          void voltarParaAdmin();
        }}
        disabled={saindo}
        className="flex cursor-pointer items-center gap-1.5 rounded-full bg-amber-950 px-3 py-1 text-xs font-semibold text-amber-50 hover:bg-amber-900 disabled:opacity-70"
      >
        {saindo ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Undo2 className="h-3.5 w-3.5" />}
        Voltar para o admin
      </button>
    </div>
  );
}
