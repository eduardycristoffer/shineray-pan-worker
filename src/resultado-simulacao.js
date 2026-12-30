/**
 * Leitura do resultado FINAL da simulação nas telas "Ofertas" e "Detalhes da
 * proposta" do go!PAN (seletores conferidos no portal em 30/12/2026).
 *
 * Regra: só é aprovação quando uma oferta NOVA, criada por esta simulação,
 * mostra o selo "Aprovado". Ofertas antigas do mesmo CPF continuam na tela e
 * não podem contar.
 */

const CARD = 'mahoe-card.vehicle-offer';
const OPCAO = '.vehicle-offer__value__select__option';

/** Números (#123456) das ofertas que já estão na tela. */
export async function numerosDeOfertas(page) {
  return page.locator(CARD).evaluateAll((cards) =>
    cards.map((c) => c.textContent.match(/#\s*(\d{6,})/)?.[1]).filter(Boolean),
  );
}

/** Espera aparecer uma oferta nova, da versão pedida, já com os selos. */
export async function aguardarOfertaNova(page, { anteriores, versao, timeout }) {
  const handle = await page.waitForFunction(
    ({ card, opcao, anteriores, versao }) => {
      for (const el of document.querySelectorAll(card)) {
        const texto = el.textContent.replace(/\s+/g, ' ');
        const numero = texto.match(/#\s*(\d{6,})/)?.[1];
        if (!numero || anteriores.includes(numero)) continue;
        if (versao && !texto.includes(versao)) continue;
        if (!el.querySelector(`${opcao} mahoe-badge[information]`)) continue;
        return numero;
      }
      return null;
    },
    { card: CARD, opcao: OPCAO, anteriores, versao: versao || null },
    { timeout },
  );
  return handle.jsonValue();
}

function cardDaOferta(page, numero) {
  return page.locator(CARD).filter({ hasText: `#${numero}` });
}

/** Prazos ofertados no card, cada um com o selo do banco. */
export async function lerParcelas(page, numero) {
  return cardDaOferta(page, numero)
    .locator(OPCAO)
    .evaluateAll((opcoes) =>
      opcoes.map((o) => {
        const m = o.textContent.match(/(\d+)\s*x\s*R\$\s*([\d.]+,\d{2})/);
        return {
          prazo: m ? Number(m[1]) : null,
          parcela: m ? m[2] : null,
          selo: o.querySelector('mahoe-badge')?.getAttribute('information')?.trim() ?? '',
        };
      }),
    );
}

/**
 * "Financiado: R$ X" do card é o valor que o banco liberou para a moto, sem
 * seguros nem tarifas. É ele que diz se há entrada, não o que foi digitado.
 */
export async function lerValorLiberado(page, numero) {
  // O PAN mostra dois cards com o mesmo número; só um traz o valor.
  for (const texto of await cardDaOferta(page, numero).allInnerTexts()) {
    const achado = texto.replace(/\s+/g, ' ').match(/Financiado:\s*R\$\s*([\d.]+(?:,\d{2})?)/i);
    if (achado) return paraNumero(achado[1]);
  }
  return null;
}

/** Entrada que o cliente precisa dar: o que o banco não liberou do preço da moto. */
export function entradaReal(valorVenda, liberado) {
  if (liberado == null) return null;
  const falta = Number(valorVenda) - liberado;
  return falta < 1 ? 0 : Math.round(falta * 100) / 100;
}

export function interpretarDetalhes(texto) {
  const um = (re) => texto.match(re)?.[1] ?? null;
  const seguros = [
    ...texto.matchAll(/^\s*((?:Super Proteção|Moto Assist|Seguro )[^\n]*)\n\s*R\$\s*([\d.]+,\d{2})/gm),
  ]
    .map(([, nome, valor]) => ({ nome: nome.trim(), valor }))
    .filter((s) => s.valor !== '0,00');
  return {
    vencimento: um(/Vencimento da 1º parcela:\s*(\d{2}\/\d{2}\/\d{4})/),
    totalFinanciado: um(/Total financiado\s*R\$\s*([\d.]+,\d{2})/),
    seguros,
  };
}

/**
 * Abre "Visualizar proposta" (só leitura) e lê despesas e seguros.
 * NUNCA clicar em "Prosseguir", "Salvar" ou "Enviar" nessa tela.
 */
export async function lerDetalhesDaProposta(page, numero) {
  await cardDaOferta(page, numero)
    .getByRole('button', { name: 'Visualizar proposta' })
    .click({ timeout: 10000 });
  await page.waitForURL(/detalhes-proposta/, { timeout: 15000 });
  await page.locator('a.mahoe-link', { hasText: 'Despesas e tarifas' }).click({ timeout: 15000 });
  const corpo = page.locator('form.proposal-details');
  await corpo.getByText('Total financiado').waitFor({ timeout: 10000 });
  return interpretarDetalhes(await corpo.innerText());
}

/** Só para diagnóstico: por que os detalhes não abriram. Sem dado do cliente. */
export async function diagnosticoDetalhes(page, erro) {
  const limpa = (t) =>
    String(t)
      .replace(/\d{3}\.?\d{3}\.?\d{3}-?\d{2}/g, '***')
      .replace(/\d{5,}/g, '#')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 160);
  const textos = await page.locator('a.mahoe-link, button').allInnerTexts().catch(() => []);
  return {
    caminho: limpa(new URL(page.url()).pathname),
    botoes: textos.map(limpa).filter((t) => t && t.length <= 30).slice(0, 20),
    passos: String(erro.message).split('\n').map(limpa).filter(Boolean).slice(0, 10),
  };
}

const paraNumero = (texto) =>
  texto == null ? null : Number(String(texto).replace(/\./g, '').replace(',', '.'));

/** Dados estruturados da aprovação, para o Lovable e o Rafael. Sem CPF nem nome. */
export function montarResultado({ numero, parcelas, valorVenda, valorEntrada, liberado, detalhes }) {
  // null = não deu para ler os seguros; não afirmar nem que tem nem que não tem.
  const comSeguros = detalhes ? detalhes.seguros.length > 0 : null;
  return {
    proposta: numero,
    preco: Number(valorVenda),
    // null = não deu para ler o valor liberado; não afirmar que é sem entrada.
    entrada: entradaReal(valorVenda, liberado),
    entrada_informada: Number(valorEntrada),
    valor_liberado: liberado ?? null,
    parcelas: parcelas.map((p) => ({ prazo: p.prazo, valor: paraNumero(p.parcela), com_seguros: comSeguros })),
    seguros: detalhes ? detalhes.seguros.map((s) => ({ nome: s.nome, valor: paraNumero(s.valor) })) : null,
    primeiro_vencimento: detalhes?.vencimento ?? null,
    total_financiado: paraNumero(detalhes?.totalFinanciado),
  };
}

/** Texto interno (CRM) da aprovação. Não leva CPF nem nome. */
export function montarMotivo({ numero, parcelas, valorVenda, liberado, detalhes }) {
  const brl = (v) =>
    Number(v).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const opcoes = parcelas.map((p) => `${p.prazo}x de R$ ${p.parcela}`).join(' ou ');
  // Regra da loja: o SDR passa a parcela do PAN com tudo que já vem incluso e
  // avisa que dá para reduzir na hora de passar a ficha.
  const reduzir = 'Na hora de passar a ficha há a possibilidade de diminuir a parcela tirando os seguros.';
  const entrada = entradaReal(valorVenda, liberado);
  const condicao =
    entrada === null
      ? 'não consegui ler o valor liberado (confira a entrada no PAN antes de falar em sem entrada)'
      : `valor liberado R$ ${brl(liberado)}, ${entrada ? `entrada de R$ ${brl(entrada)}` : 'sem entrada'}`;
  let motivo = `Aprovado no PAN (proposta ${numero}): ${opcoes}, venda R$ ${brl(valorVenda)}, ${condicao}.`;
  if (!detalhes) {
    return `${motivo} Não consegui ler os seguros inclusos: confira no PAN. ${reduzir}`;
  }
  if (detalhes.vencimento) motivo += ` 1º vencimento ${detalhes.vencimento}.`;
  if (detalhes.seguros.length) {
    const lista = detalhes.seguros.map((s) => `${s.nome} R$ ${s.valor}`).join('; ');
    motivo += ` A parcela já vem com seguros inclusos (${lista}). ${reduzir}`;
  }
  return motivo;
}
