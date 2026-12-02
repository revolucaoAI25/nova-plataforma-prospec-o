"use client";

import { useState } from "react";
import { LogIn, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-provider";

/** Botão "Entrar como este cliente" da página do cliente no admin. */
export function EntrarComoCliente({ userId, nome }: { userId: string; nome: string }) {
  const confirmar = useConfirm();
  const [entrando, setEntrando] = useState(false);
  const [erro, setErro] = useState<string | null>(null);

  async function entrar() {
    const ok = await confirmar({
      title: `Entrar na conta de ${nome}?`,
      description:
        "Você vai ver e usar a plataforma exatamente como o cliente, sem precisar da senha dele e sem trocá-la. O cliente não é avisado e continua logado nos aparelhos dele. Tudo o que você fizer vale de verdade na conta dele. O acesso fica registrado.",
      confirmLabel: "Entrar na conta",
    });
    if (!ok) return;
    setEntrando(true);
    setErro(null);
    const resp = await fetch("/api/admin/acesso-cliente", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId }),
    }).catch(() => null);
    const data = (await resp?.json().catch(() => ({}))) as { destino?: string; error?: string } | undefined;
    if (!resp?.ok || !data?.destino) {
      setEntrando(false);
      setErro(data?.error ?? "Não foi possível entrar na conta. Tente de novo.");
      return;
    }
    // Navegação completa: a sessão do navegador agora é a do cliente.
    window.location.assign(data.destino);
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <Button size="sm" onClick={entrar} disabled={entrando}>
        {entrando ? <Loader2 className="h-4 w-4 animate-spin" /> : <LogIn className="h-4 w-4" />}
        Entrar como este cliente
      </Button>
      {erro && <p className="text-xs text-destructive" role="alert">{erro}</p>}
    </div>
  );
}
