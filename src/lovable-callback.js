const LOVABLE_CALLBACK_URL = process.env.LOVABLE_CALLBACK_URL;
const PAN_WORKER_SECRET = process.env.WORKER_SECRET;

if (!LOVABLE_CALLBACK_URL) {
  console.warn('[callback] LOVABLE_CALLBACK_URL não configurada.');
}

/**
 * Em vez de escrever direto no Supabase (o Lovable Cloud não expõe a
 * service_role key pra fora), o worker devolve o resultado pra um endpoint
 * do próprio Lovable, que já tem acesso privilegiado internamente
 * (supabaseAdmin) e faz a gravação por lá.
 *
 * Nunca loga o CPF completo — a mensagem de erro/motivo pode conter o
 * texto da tela, mas nunca o valor digitado no campo de CPF.
 */
export async function updateConsulta(consultaId, retorno) {
  if (!LOVABLE_CALLBACK_URL) {
    throw new Error('LOVABLE_CALLBACK_URL não configurada — não há pra onde mandar o resultado.');
  }

  await enviar(LOVABLE_CALLBACK_URL, consultaId, retorno);
}

/**
 * O Motrix tem endereço próprio. A linha da consulta guarda um resultado só:
 * mandar o Motrix para o callback do PAN apagaria a resposta do PAN.
 */
export async function updateConsultaMotrix(consultaId, retorno) {
  const url = process.env.MOTRIX_CALLBACK_URL;
  if (!url) {
    console.warn(`[callback] MOTRIX_CALLBACK_URL não configurada: consulta ${consultaId} ficou só no log`);
    return;
  }
  await enviar(url, consultaId, { ...retorno, banco: 'motrix' });
}

async function enviar(url, consultaId, { status, motivo, resultado, banco }) {
  const resp = await fetch(url, {
    method: 'POST',
    signal: AbortSignal.timeout(15000),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${PAN_WORKER_SECRET}`,
    },
    body: JSON.stringify({ consulta_id: consultaId, status, motivo: motivo ?? '', resultado, banco }),
  });

  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`callback Lovable respondeu ${resp.status}: ${text}`);
  }
}
