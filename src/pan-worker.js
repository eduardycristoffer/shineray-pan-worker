import { comPaginaAutenticada, FalhaDeLogin, invalidarSessao } from './browser-session.js';
import { updateConsulta } from './lovable-callback.js';
import {
  aguardarOfertaNova,
  diagnosticoDetalhes,
  lerDetalhesDaProposta,
  lerValorLiberado,
  lerParcelas,
  montarMotivo,
  montarResultado,
  numerosDeOfertas,
} from './resultado-simulacao.js';
import { planoDeEntradas, simularComTentativas } from './tentativas.js';

const PAN_BASE_URL = process.env.PAN_BASE_URL || 'https://veiculos.bancopan.com.br/';
const RESULT_TIMEOUT_MS = Number(process.env.RESULT_TIMEOUT_MS || 45000);
// A simulação final é mais lenta que a pré-análise (já levou mais de 20s).
const SIMULACAO_TIMEOUT_MS = Number(process.env.SIMULACAO_TIMEOUT_MS || 90000);
// Janela para as novas tentativas. Fica abaixo do limite da fila (240s).
const PRAZO_TENTATIVAS_MS = Number(process.env.PRAZO_TENTATIVAS_MS || 220000);
const TEMPO_POR_TENTATIVA_MS = Number(process.env.TEMPO_POR_TENTATIVA_MS || 75000);

// Classe real confirmada no HTML do modal. O MESMO componente avisa recusa,
// "sessão expirou" e outras coisas, então o texto é que decide.
const MODAL = '.pan-mahoe-modal__container';
const TEXTO_DE_RECUSA =
  /(n[ãa]o\s+[^.\n]{0,30}?(eleg[íi]vel|aprovad)|ineleg[íi]vel|recusad|reprovad)/i;

/**
 * Mensagem genérica e educada pra QUALQUER erro técnico (timeout, seletor
 * quebrado, exceção inesperada, config faltando). O detalhe real do que
 * quebrou fica só no log do Railway — nunca deve vazar texto técnico pro
 * cliente na landing page. Recusa de crédito de verdade (com o texto do
 * banco) não passa por aqui, continua com o motivo real do banco.
 */
export function erroGenerico(detalheInterno) {
  console.error(`[worker] erro técnico (detalhe interno): ${detalheInterno}`);
  return {
    status: 'erro',
    motivo: 'Não conseguimos concluir sua análise agora. Nossa equipe vai entrar em contato para dar continuidade.',
  };
}

/** Celular como o PAN aceita: DDD + 9 dígitos, sem o 55 que vem do WhatsApp. */
export function celularParaPan(telefone) {
  let n = String(telefone || '').replace(/\D/g, '');
  if (n.length >= 12 && n.startsWith('55')) n = n.slice(2);
  // O WhatsApp entrega muitos celulares antigos sem o nono dígito.
  if (n.length === 10 && /[6-9]/.test(n[2])) n = `${n.slice(0, 2)}9${n.slice(2)}`;
  return n.length === 11 && n[2] === '9' ? n : null;
}

// Cada campo do PAN é um componente com um <input> dentro, e os dois têm o mesmo
// placeholder. O seletor precisa apontar só para o <input>.
const campoDaMoto = (page, placeholder) => page.locator(`input[placeholder="${placeholder}"]`);

// O card de uma oferta anterior também tem venda e entrada: fica de fora.
const campoDeValor = (page, ...atributos) =>
  page
    .locator(
      `xpath=//input[(${atributos.join(' or ')}) and not(ancestor::*[contains(@class,"vehicle-offer")])]`,
    )
    .first();

async function limparEDigitar(campo, texto) {
  await campo.click();
  await campo.press('Control+A');
  await campo.press('Backspace');
  await campo.pressSequentially(texto, { delay: delayDigitacao() });
}

/** Escreve um valor em reais e confere na tela. Nunca simula com número errado. */
async function preencherValor(campo, valor, nome) {
  const alvo = Math.round(Number(valor));
  // A máscara pode contar reais ou centavos.
  for (const digitos of [String(alvo), `${alvo}00`]) {
    await limparEDigitar(campo, digitos);
    const escrito = await campo.inputValue();
    console.log(`[worker] campo "${nome}" após digitar: "${escrito}"`);
    if (Number(escrito.replace(/[^\d,]/g, '').replace(',', '.')) === alvo) return;
  }
  throw new Error(`o campo "${nome}" não aceitou o valor ${alvo}`);
}

export function maskCpf(cpf) {
  return cpf ? `${cpf.slice(0, 3)}.***.***-**` : 'cpf-vazio';
}

async function classificarModal(modal) {
  const ler = async () => (await modal.innerText().catch(() => '')).trim();
  let texto = await ler();
  if (!texto) {
    await new Promise((r) => setTimeout(r, 500));
    texto = await ler();
  }
  if (/sess[ãa]o expirou|fa[çc]a o login novamente/i.test(texto)) {
    return { status: 'erro', motivo: texto, sessaoExpirada: true };
  }
  if (TEXTO_DE_RECUSA.test(texto)) return { status: 'reprovado', motivo: texto };
  // Aviso desconhecido é problema técnico, nunca recusa de crédito.
  const semDocumento = texto.replace(/\d{3}\.?\d{3}\.?\d{3}-?\d{2}/g, '***');
  return erroGenerico(`aviso do PAN não reconhecido: "${semDocumento.slice(0, 300)}"`);
}

/** Delay aleatório entre teclas — digitação perfeitamente uniforme é um
 * padrão fácil de identificar como script. */
function delayDigitacao() {
  return 20 + Math.floor(Math.random() * 40);
}

async function abrirNovaProposta(page) {
  // O goto recarrega o portal, então não sobra dado do cliente anterior.
  await page.goto(PAN_BASE_URL, { waitUntil: 'domcontentloaded' });

  const menu = page.getByRole('complementary').getByText('Nova proposta', { exact: true });
  const tela = await Promise.any([
    menu.waitFor({ state: 'visible', timeout: 20000 }).then(() => 'menu'),
    page.locator('#password').waitFor({ state: 'visible', timeout: 20000 }).then(() => 'login'),
  ]).catch(() => 'nenhuma');

  if (tela === 'login') {
    throw Object.assign(new Error('sessão expirada'), { sessaoExpirada: true });
  }

  await menu.click();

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

  // Prazo curto: se o portal já trocou de tela, o campo sumiu e não há por que esperar 30s.
  const valorDigitado = await cpfInput.inputValue({ timeout: 1000 }).catch(() => null);
  console.log(`[worker] valor no campo após digitar tem ${valorDigitado ? valorDigitado.length : 0} caractere(s)`);

  const sucesso = page
    .waitForURL((url) => /comparador/i.test(url.pathname), { timeout: RESULT_TIMEOUT_MS })
    .then(() => ({ status: 'pre_aprovado', motivo: null }));

  const falha = page
    .waitForSelector(MODAL, { state: 'visible', timeout: RESULT_TIMEOUT_MS })
    .then(classificarModal);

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

  // A entrada vem da loja/lead; o robô não assume um valor próprio.
  if (valorEntrada === undefined || valorEntrada === null || valorEntrada === '' || !(Number(valorEntrada) >= 0)) {
    return erroGenerico('consulta sem valor de entrada — configure a entrada da moto na loja');
  }

  // Sem celular o PAN mantém marca, modelo e o botão Simular desabilitados.
  const celular = celularParaPan(telefone);
  if (!celular) {
    return erroGenerico('consulta sem celular com DDD — o PAN não libera a simulação sem celular');
  }

  console.log(`[worker] etapa 2 — preenchendo simulação completa (modelo busca: "${modeloBusca}")`);

  // Telefone — inputid confirmado no HTML real (o componente repete o atributo).
  const campoTelefone = page.locator('input[inputid="cellNumber"]');
  await limparEDigitar(campoTelefone, celular);
  await campoTelefone.press('Tab'); // o PAN só libera a moto depois de validar o número

  // Marca — sempre Shineray, único fabricante desse dealer. Os campos da moto
  // vêm desabilitados e o clique espera cada um liberar.
  await limparEDigitar(campoDaMoto(page, 'Marca'), 'SHINERAY');
  await page.getByRole('option', { name: 'SHINERAY', exact: true }).click();

  // Modelo
  const campoModelo = campoDaMoto(page, 'Procure por modelo...');
  await limparEDigitar(campoModelo, modeloBusca);
  const opcaoModelo = modeloOpcao
    ? page.getByRole('option', { name: modeloOpcao, exact: true }).first()
    : page.getByRole('option', { name: modeloBusca }).first();
  await opcaoModelo.waitFor({ state: 'visible', timeout: 10000 });
  await opcaoModelo.click();
  console.log(`[worker] modelo selecionado: ${modeloOpcao || '(match parcial por ' + modeloBusca + ')'}`);

  // Ano — campo de input com dropdown de opções fixas (não precisa digitar).
  if (anoModelo) {
    await campoDaMoto(page, 'Ano').click();
    await page.getByRole('option', { name: String(anoModelo), exact: true }).first().click();
  }

  // 0 km — checkbox real dentro do componente mahoe-checkbox.
  const zeroKm = page.locator('input[checkboxname="is0km"]');
  await zeroKm
    .check({ timeout: 5000 })
    .catch(() => zeroKm.dispatchEvent('click', {}, { timeout: 2000 }))
    .catch((e) => console.log(`[worker] aviso: não consegui marcar 0km (${e.message.split('\n')[0]})`));

  // Versão — costuma abrir logo depois do ano/0km; se só existe uma opção
  // pro modelo escolhido, ela pode já vir selecionada sozinha.
  const campoVersao = campoDaMoto(page, 'Procure por versão...');
  const versaoApareceu = await campoVersao.isVisible({ timeout: 8000 }).catch(() => false);
  if (versaoApareceu) {
    await campoVersao.click();
    const opcaoVersao = versaoOpcao
      ? page.getByRole('option', { name: versaoOpcao, exact: true }).first()
      : page.getByRole('option').first();
    await opcaoVersao.waitFor({ state: 'visible', timeout: 10000 });
    await opcaoVersao.click();
    console.log(`[worker] versão selecionada: ${versaoOpcao || '(primeira opção disponível)'}`);
  }

  // Valor de venda / entrada. O PAN pode trazê-los preenchidos.
  await preencherValor(
    campoDeValor(page, '@inputid="value"', '@inputid="saleValue"', '@id="saleValue"'),
    valorVenda,
    'Valor de venda',
  );
  await preencherValor(
    campoDeValor(page, '@inputid="requestedEntry"', '@id="requestedEntry"'),
    valorEntrada,
    'Valor de entrada',
  );

  // Fotografa as ofertas que já existiam para não confundir com a nova.
  const ofertasAnteriores = await numerosDeOfertas(page);

  const botaoSimular = page.getByRole('button', { name: 'Simular' });
  await botaoSimular.click().catch(async (e) => {
    console.log(`[worker] clique direto no botão Simular falhou (${e.message}), tentando no componente pai`);
    await page.locator('mahoe-button.offers__search-btn').click();
  });
  console.log(`[worker] clicou Simular, aguardando resultado final`);

  // Resultado final: popup de recusa = reprovado; oferta NOVA com selo
  // "Aprovado" = aprovado. Silêncio ou selo desconhecido vira erro e o lead
  // segue para atendimento humano.
  let desfecho;
  try {
    desfecho = await Promise.any([
      page
        .waitForSelector(MODAL, { state: 'visible', timeout: SIMULACAO_TIMEOUT_MS })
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

  if (desfecho.modal) return classificarModal(desfecho.modal);

  const { numero } = desfecho;
  const parcelas = await lerParcelas(page, numero);
  const aprovadas = parcelas.filter((p) => p.prazo && p.selo.toLowerCase() === 'aprovado');
  if (!aprovadas.length) {
    return {
      ...erroGenerico(
        `oferta ${numero} sem selo Aprovado — selos: ${parcelas.map((p) => `${p.prazo}x=${p.selo}`).join(', ')}`,
      ),
      causa: 'sem_prazo_aprovado',
    };
  }

  // Lido no card antes de abrir os detalhes, que trocam de tela.
  const liberado = await lerValorLiberado(page, numero).catch(() => null);
  console.log(`[worker] oferta ${numero}: valor liberado ${liberado ?? 'não lido'}`);

  let detalhes = null;
  try {
    detalhes = await lerDetalhesDaProposta(page, numero);
  } catch (e) {
    console.log(`[worker] aviso: aprovado, mas não li despesas/seguros (${e.message.split('\n')[0]})`);
    const tela = await diagnosticoDetalhes(page, e).catch(() => null);
    if (tela) console.log(`[worker] tela dos detalhes: ${JSON.stringify(tela)}`);
  }

  const aprovacao = { numero, parcelas: aprovadas, valorVenda, valorEntrada, liberado, detalhes };
  return {
    status: 'aprovado',
    motivo: montarMotivo(aprovacao),
    resultado: montarResultado(aprovacao),
  };
}

/** Simulação final com novas tentativas de entrada quando o PAN não aprova. */
async function simular(page, cpf, dados, prazoLimite) {
  const entradas = planoDeEntradas(dados);
  const { resultado, tentativas } = await simularComTentativas({
    entradas,
    prazoLimite,
    tempoPorTentativa: TEMPO_POR_TENTATIVA_MS,
    simular: (entrada) => preencherSimulacaoCompleta(page, { ...dados, valorEntrada: entrada }),
    reabrir: async () => {
      await abrirNovaProposta(page);
      return preencherCpfEAguardarPreAnalise(page, cpf);
    },
    falha: erroGenerico,
  });
  if (resultado.sessaoExpirada || !tentativas.length) return resultado;

  const pedida = Number(entradas[0]);
  const usada = tentativas.at(-1).entrada;
  let { motivo } = resultado;
  if (resultado.status === 'aprovado' && usada > pedida && resultado.resultado.entrada !== 0) {
    motivo += ` Para aprovar, a entrada precisou subir de R$ ${pedida} para R$ ${usada}.`;
  }
  console.log(
    `[worker] tentativas: ${tentativas.map((t) => `${t.n}) entrada ${t.entrada} = ${t.motivo}`).join('; ')}`,
  );
  return {
    ...resultado,
    motivo,
    resultado: { ...resultado.resultado, entrada_pedida: pedida, tentativas },
  };
}

const segundos = (ms) => (ms / 1000).toFixed(1);

/** Uma ida ao portal: pré-análise e, se passar, a simulação. */
async function consultarNoPortal(consultaId, cpf, dados, estado, tempos) {
  return comPaginaAutenticada(async (page, reaproveitada) => {
    estado.reaproveitada = reaproveitada;
    let inicio = Date.now();
    await abrirNovaProposta(page);
    const resultadoPre = await preencherCpfEAguardarPreAnalise(page, cpf);
    tempos.pre_analise = Date.now() - inicio;

    if (resultadoPre.sessaoExpirada || resultadoPre.status !== 'pre_aprovado') {
      return resultadoPre;
    }

    // Pré-aprovado: avisa o Lovable uma vez só, mesmo que a consulta repita.
    if (!estado.avisouPreAprovado) {
      estado.avisouPreAprovado = true;
      await updateConsulta(consultaId, { status: 'pre_aprovado', motivo: '' }).catch((e) =>
        console.error(`[worker] falha ao avisar pré-aprovado da consulta ${consultaId}:`, e.message),
      );
      console.log(`[worker] consulta ${consultaId} -> pre_aprovado, continuando simulação completa`);
    }

    inicio = Date.now();
    const resultado = await simular(page, cpf, dados, estado.prazoLimite);
    tempos.simulacao = Date.now() - inicio;
    return resultado;
  }, tempos);
}

/**
 * Executa a consulta completa de um CPF no go!PAN e manda o resultado ao
 * Lovable (antes disso, um aviso intermediário de pré-aprovado).
 *
 * Repete UMA vez, com login novo, se a sessão expirou ou se uma sessão
 * reaproveitada falhou. Devolve à fila o status, os tempos de cada etapa e
 * se o login falhou.
 */
export async function processarConsulta(consultaId, cpf, dados = {}) {
  console.log(`[worker] iniciando consulta ${consultaId} (cpf ${maskCpf(cpf)})`);
  const estado = { prazoLimite: Date.now() + PRAZO_TENTATIVAS_MS, avisouPreAprovado: false };
  const tempos = {};
  let final;
  let login = 'ok';

  for (let tentativa = 1; tentativa <= 2; tentativa += 1) {
    estado.reaproveitada = false;
    try {
      final = await consultarNoPortal(consultaId, cpf, dados, estado, tempos);
    } catch (err) {
      if (err instanceof FalhaDeLogin) {
        login = err.recusado ? 'recusado' : 'falhou';
        final = erroGenerico(err.message);
        break;
      }
      final = { ...erroGenerico(err.message.split('\n')[0]), sessaoExpirada: err.sessaoExpirada };
    }

    // Depois de erro, a tela fica em estado desconhecido.
    if (final.sessaoExpirada || final.status === 'erro') invalidarSessao();
    // Se a simulação já rodou, repetir criaria outra proposta no PAN. E só
    // repete com folga de tempo: perto do limite a fila já vai abandonar esta
    // consulta, e uma repetição tardia abriria um segundo navegador.
    const valeRepetir =
      final.sessaoExpirada ||
      (estado.reaproveitada && final.status === 'erro' && tempos.simulacao === undefined);
    const temTempo = Date.now() + TEMPO_POR_TENTATIVA_MS < estado.prazoLimite;
    if (!valeRepetir || !temTempo || tentativa === 2) break;
    console.log(`[worker] consulta ${consultaId}: repetindo com login novo`);
  }

  // Sessão caída nunca vira texto técnico para o cliente.
  if (final.sessaoExpirada) final = erroGenerico('sessão expirou mesmo após retry');

  const { status, motivo, resultado } = final;
  try {
    await updateConsulta(consultaId, { status, motivo, resultado });
  } catch (e) {
    console.error(`[worker] falha ao devolver a consulta ${consultaId}: ${e.message}`);
  }
  const semDocumento = (motivo || '').replace(/\d{3}\.?\d{3}\.?\d{3}-?\d{2}/g, '***');
  console.log(`[worker] consulta ${consultaId} -> ${status}${semDocumento ? ` (${semDocumento})` : ''}`);
  const etapas = Object.entries(tempos).map(([etapa, ms]) => `${etapa}=${segundos(ms)}s`).join(' ');
  console.log(`[tempo] consulta ${consultaId} ${estado.reaproveitada ? 'sessão reaproveitada' : 'sessão nova'} ${etapas}`);

  return { status, tempos, login };
}
