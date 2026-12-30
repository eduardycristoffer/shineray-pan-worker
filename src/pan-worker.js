import { comPaginaAutenticada, invalidarSessao } from './browser-session.js';
import { updateConsulta } from './lovable-callback.js';
import {
  aguardarOfertaNova,
  lerDetalhesDaProposta,
  lerParcelas,
  montarMotivo,
  numerosDeOfertas,
} from './resultado-simulacao.js';

const PAN_BASE_URL = process.env.PAN_BASE_URL || 'https://veiculos.bancopan.com.br/';
const RESULT_TIMEOUT_MS = Number(process.env.RESULT_TIMEOUT_MS || 45000);
// A simulação final é mais lenta que a pré-análise (já levou mais de 20s).
const SIMULACAO_TIMEOUT_MS = Number(process.env.SIMULACAO_TIMEOUT_MS || 90000);

/**
 * Mensagem genérica e educada pra QUALQUER erro técnico (timeout, seletor
 * quebrado, exceção inesperada, config faltando). O detalhe real do que
 * quebrou fica só no log do Railway — nunca deve vazar texto técnico pro
 * cliente na landing page. Recusa de crédito de verdade (com o texto do
 * banco) não passa por aqui, continua com o motivo real do banco.
 */
function erroGenerico(detalheInterno) {
  console.error(`[worker] erro técnico (detalhe interno): ${detalheInterno}`);
  return {
    status: 'erro',
    motivo: 'Não conseguimos concluir sua análise agora. Nossa equipe vai entrar em contato para dar continuidade.',
  };
}

function maskCpf(cpf) {
  return cpf ? `${cpf.slice(0, 3)}.***.***-**` : 'cpf-vazio';
}

/** Delay aleatório entre teclas — digitação perfeitamente uniforme é um
 * padrão fácil de identificar como script. */
function delayDigitacao() {
  return 20 + Math.floor(Math.random() * 40);
}

async function abrirNovaProposta(page) {
  // Uma aba nova dentro do contexto já logado começa em branco — precisa
  // navegar pra área autenticada antes de procurar qualquer elemento.
  await page.goto(PAN_BASE_URL, { waitUntil: 'domcontentloaded' });

  // Se a sessão expirou, esse goto acaba redirecionando pro /login —
  // nesse caso invalida a sessão guardada e deixa a próxima consulta
  // forçar um novo login, em vez de insistir numa sessão morta.
  if (/\/login/i.test(page.url())) {
    invalidarSessao();
    throw new Error('sessão expirada — será renovada na próxima consulta');
  }

  await page.getByRole('complementary').getByText('Nova proposta', { exact: true }).click();

  // "Financiamento" costuma já vir selecionado por padrão; clicar de novo
  // não quebra nada se já estiver marcado.
  const financiamento = page.getByText('Financiamento', { exact: true });
  if (await financiamento.isVisible().catch(() => false)) {
    await financiamento.click();
  }

  // O botão de categoria (ex.: "Moto") não precisa ser clicado — já vem
  // no estado certo por padrão. Basta preencher o CPF depois disso.
}

/**
 * Etapa 1: preenche o CPF e espera o resultado da PRÉ-análise.
 * IMPORTANTE: chegar em /comparador aqui é só pré-aprovação — a aprovação
 * de crédito de verdade só acontece depois de preencher a simulação
 * completa (ver preencherSimulacaoCompleta). O status retornado aqui é
 * sempre 'pre_aprovado' ou 'reprovado'/'erro', nunca 'aprovado'.
 */
async function preencherCpfEAguardarPreAnalise(page, cpf) {
  const cpfInput = page.locator('[aria-controls="listbox-cpf"]');
  const totalEncontrado = await cpfInput.count();
  console.log(`[worker] campo de CPF encontrado: ${totalEncontrado} elemento(s), URL: ${page.url()}`);

  await cpfInput.click();
  await cpfInput.pressSequentially(cpf, { delay: delayDigitacao() });

  const valorDigitado = await cpfInput.inputValue().catch(() => null);
  console.log(`[worker] valor no campo após digitar tem ${valorDigitado ? valorDigitado.length : 0} caractere(s)`);

  const sucesso = page
    .waitForURL((url) => /comparador/i.test(url.pathname), { timeout: RESULT_TIMEOUT_MS })
    .then(() => ({ status: 'pre_aprovado', motivo: null }));

  // Classe real confirmada no HTML do modal: pan-mahoe-modal__container.
  // O MESMO componente também avisa "sessão expirou" — tratado à parte
  // pra não classificar um CPF como reprovado por engano.
  const modalSelector = '.pan-mahoe-modal__container';
  const falha = page
    .waitForSelector(modalSelector, { state: 'visible', timeout: RESULT_TIMEOUT_MS })
    .then(async (el) => {
      const texto = (await el.innerText().catch(() => '')).trim();
      if (/sess[ãa]o expirou|fa[çc]a o login novamente/i.test(texto)) {
        return { status: 'erro', motivo: texto, sessaoExpirada: true };
      }
      return { status: 'reprovado', motivo: texto || 'modal de recusa (texto não capturado)' };
    });

  try {
    return await Promise.race([sucesso, falha]);
  } catch {
    const urlAtual = page.url();
    return erroGenerico(`timeout esperando pré-análise — URL atual: ${urlAtual}`);
  }
}

/**
 * Etapa 2: só roda depois de pré-aprovado. Preenche telefone, moto
 * (marca/modelo/ano/versão/0km) e valores, clica Simular, e detecta o
 * resultado FINAL (aprovado ou reprovado de verdade).
 *
 * Os campos de moto (modeloBusca/modeloOpcao/versaoOpcao/anoModelo) vêm
 * do catálogo no Lovable — se não estiverem configurados pra essa moto,
 * não dá pra continuar com segurança, então reporta erro em vez de
 * arriscar preencher algo errado.
 */
async function preencherSimulacaoCompleta(page, dados) {
  const {
    telefone,
    valorVenda,
    valorEntrada,
    modeloBusca,
    modeloOpcao,
    versaoOpcao,
    anoModelo,
  } = dados || {};

  if (!modeloBusca || !valorVenda) {
    return erroGenerico('moto sem mapeamento PAN configurado (pan_modelo_busca/valor de venda ausente) — configure em /admin/ofertas');
  }

  // Sem celular o PAN mantém marca, modelo e o botão Simular desabilitados.
  if (!telefone) {
    return erroGenerico('consulta sem telefone — o PAN não libera a simulação sem celular');
  }

  console.log(`[worker] etapa 2 — preenchendo simulação completa (modelo busca: "${modeloBusca}")`);

  // Telefone — inputid confirmado no HTML real; getByPlaceholder batia em
  // 2 elementos (o wrapper <mahoe-input> e o <input> real dentro dele).
  const campoTelefone = page.locator('input[inputid="cellNumber"]');
  await campoTelefone.click();
  await campoTelefone.pressSequentially(String(telefone), { delay: delayDigitacao() });

  // Marca — sempre Shineray, único fabricante desse dealer.
  await page.getByPlaceholder('Marca').click();
  await page.getByText('SHINERAY', { exact: true }).click();

  // Modelo
  const campoModelo = page.getByPlaceholder('Procure por modelo...');
  await campoModelo.click();
  await campoModelo.pressSequentially(modeloBusca, { delay: delayDigitacao() });
  const opcaoModelo = modeloOpcao
    ? page.getByText(modeloOpcao, { exact: true }).first()
    : page.getByText(modeloBusca, { exact: false }).first();
  await opcaoModelo.waitFor({ state: 'visible', timeout: 10000 });
  await opcaoModelo.click();
  console.log(`[worker] modelo selecionado: ${modeloOpcao || '(match parcial por ' + modeloBusca + ')'}`);

  // Ano — campo de input com dropdown de opções fixas (não precisa digitar).
  if (anoModelo) {
    await page.getByPlaceholder('Ano').click();
    await page.getByText(String(anoModelo), { exact: true }).click();
  }

  // 0 km — checkbox real dentro do componente mahoe-checkbox.
  await page
    .locator('input[checkboxname="is0km"]')
    .check()
    .catch((e) => console.log(`[worker] aviso: não consegui marcar 0km (${e.message})`));

  // Versão — costuma abrir logo depois do ano/0km; se só existe uma opção
  // pro modelo escolhido, ela pode já vir selecionada sozinha.
  const campoVersao = page.getByPlaceholder('Procure por versão...');
  const versaoApareceu = await campoVersao.isVisible({ timeout: 8000 }).catch(() => false);
  if (versaoApareceu) {
    await campoVersao.click();
    const opcaoVersao = versaoOpcao
      ? page.getByText(versaoOpcao, { exact: true }).first()
      : page.getByRole('option').first();
    await opcaoVersao.waitFor({ state: 'visible', timeout: 10000 });
    await opcaoVersao.click();
    console.log(`[worker] versão selecionada: ${versaoOpcao || '(primeira opção disponível)'}`);
  }

  // Valor de venda / entrada — atributos próprios confirmados no HTML real
  // (inputid="value" e inputid="requestedEntry"), campos com máscara de moeda.
  const campoVenda = page.locator('input[inputid="value"]');
  await campoVenda.click();
  await campoVenda.pressSequentially(String(Math.round(Number(valorVenda))), { delay: delayDigitacao() });
  const valorVendaDigitado = await campoVenda.inputValue().catch(() => null);
  console.log(`[worker] campo "Valor de venda" após digitar: "${valorVendaDigitado}"`);

  const campoEntrada = page.locator('input[inputid="requestedEntry"]');
  await campoEntrada.click();
  await campoEntrada.pressSequentially(String(Math.round(Number(valorEntrada || 200))), { delay: delayDigitacao() });
  const valorEntradaDigitado = await campoEntrada.inputValue().catch(() => null);
  console.log(`[worker] campo "Valor de entrada" após digitar: "${valorEntradaDigitado}"`);

  // Fotografa as ofertas que já existiam para não confundir com a nova.
  const ofertasAnteriores = await numerosDeOfertas(page);

  const botaoSimular = page.getByRole('button', { name: 'Simular' });
  await botaoSimular.click().catch(async (e) => {
    console.log(`[worker] clique direto no botão Simular falhou (${e.message}), tentando no componente pai`);
    await page.locator('mahoe-button.offers__search-btn').click();
  });
  console.log(`[worker] clicou Simular, aguardando resultado final`);

  // Resultado final: popup "Proposta recusada" (mesma classe de modal) =
  // reprovado; oferta NOVA com selo "Aprovado" = aprovado. Silêncio ou selo
  // desconhecido vira erro e o lead segue para atendimento humano.
  const modalSelector = '.pan-mahoe-modal__container';
  let desfecho;
  try {
    desfecho = await Promise.any([
      page
        .waitForSelector(modalSelector, { state: 'visible', timeout: SIMULACAO_TIMEOUT_MS })
        .then((modal) => ({ modal })),
      aguardarOfertaNova(page, {
        anteriores: ofertasAnteriores,
        versao: versaoOpcao,
        timeout: SIMULACAO_TIMEOUT_MS,
      }).then((numero) => ({ numero })),
    ]);
  } catch {
    return erroGenerico(
      `simulação sem recusa e sem oferta nova em ${SIMULACAO_TIMEOUT_MS}ms — URL atual: ${page.url()}`,
    );
  }

  if (desfecho.modal) {
    const texto = (await desfecho.modal.innerText().catch(() => '')).trim();
    if (/sess[ãa]o expirou|fa[çc]a o login novamente/i.test(texto)) {
      return { status: 'erro', motivo: texto, sessaoExpirada: true };
    }
    return { status: 'reprovado', motivo: texto || 'Proposta recusada (texto não capturado)' };
  }

  const { numero } = desfecho;
  const parcelas = await lerParcelas(page, numero);
  const aprovadas = parcelas.filter((p) => p.prazo && p.selo.toLowerCase() === 'aprovado');
  if (!aprovadas.length) {
    return erroGenerico(
      `oferta ${numero} sem selo Aprovado — selos: ${parcelas.map((p) => `${p.prazo}x=${p.selo}`).join(', ')}`,
    );
  }

  let detalhes = null;
  try {
    detalhes = await lerDetalhesDaProposta(page, numero);
  } catch (e) {
    console.log(`[worker] aviso: aprovado, mas não li despesas/seguros (${e.message.split('\n')[0]})`);
  }

  return {
    status: 'aprovado',
    motivo: montarMotivo({
      numero,
      parcelas: aprovadas,
      valorVenda,
      valorEntrada: valorEntrada || 200,
      detalhes,
    }),
  };
}

/**
 * Executa a consulta completa de um CPF no go!PAN: pré-análise, e se
 * pré-aprovado, continua sozinho pra simulação final. Manda DOIS
 * callbacks pro Lovable quando chega em pré-aprovado (estágio
 * intermediário visível no Kanban) e no resultado final.
 *
 * Se a sessão expirar no meio do processo, invalida e tenta de novo UMA
 * vez (loga de novo do zero) antes de desistir.
 */
export async function processarConsulta(consultaId, cpf, dados = {}, tentativa = 1) {
  console.log(`[worker] iniciando consulta ${consultaId} (cpf ${maskCpf(cpf)})${tentativa > 1 ? ` [tentativa ${tentativa}]` : ''}`);

  try {
    const resultadoFinal = await comPaginaAutenticada(async (page) => {
      await abrirNovaProposta(page);
      const resultadoPre = await preencherCpfEAguardarPreAnalise(page, cpf);

      if (resultadoPre.sessaoExpirada || resultadoPre.status !== 'pre_aprovado') {
        // Sessão caiu, ou já reprovou/deu erro na pré-análise — não
        // continua pra etapa de simulação.
        return resultadoPre;
      }

      // Pré-aprovado: avisa o Lovable já (estágio intermediário do funil),
      // antes de continuar sozinho pro resto da simulação.
      await updateConsulta(consultaId, { status: 'pre_aprovado', motivo: '' }).catch((e) =>
        console.error(`[worker] falha ao avisar pré-aprovado da consulta ${consultaId}:`, e.message),
      );
      console.log(`[worker] consulta ${consultaId} -> pre_aprovado, continuando simulação completa`);

      return preencherSimulacaoCompleta(page, dados);
    });

    if (resultadoFinal.sessaoExpirada && tentativa === 1) {
      console.log(`[worker] sessão expirou durante a consulta ${consultaId} — invalidando e tentando de novo`);
      invalidarSessao();
      return processarConsulta(consultaId, cpf, dados, 2);
    }

    // Se a sessão caiu de novo mesmo depois do retry, não manda o texto
    // técnico "sessão expirou" pro cliente — vira erro genérico também.
    const resultadoParaEnviar = resultadoFinal.sessaoExpirada
      ? erroGenerico(`sessão expirou mesmo após retry: ${resultadoFinal.motivo}`)
      : resultadoFinal;

    await updateConsulta(consultaId, resultadoParaEnviar);
    console.log(`[worker] consulta ${consultaId} -> ${resultadoParaEnviar.status}${resultadoParaEnviar.motivo ? ` (${resultadoParaEnviar.motivo})` : ''}`);
  } catch (err) {
    console.error(`[worker] erro na consulta ${consultaId}:`, err.message);
    const erro = erroGenerico(err.message);
    await updateConsulta(consultaId, erro).catch(() => {});
  }
}
