import { comPaginaAutenticada, invalidarSessao } from './browser-session.js';
import { updateConsulta } from './lovable-callback.js';

const PAN_BASE_URL = process.env.PAN_BASE_URL || 'https://veiculos.bancopan.com.br/';
const RESULT_TIMEOUT_MS = Number(process.env.RESULT_TIMEOUT_MS || 45000);

function maskCpf(cpf) {
  return cpf ? `${cpf.slice(0, 3)}.***.***-**` : 'cpf-vazio';
}

function delayDigitacao() {
  return 20 + Math.floor(Math.random() * 40);
}

async function abrirNovaProposta(page) {
  await page.goto(PAN_BASE_URL, { waitUntil: 'domcontentloaded' });

  if (/\/login/i.test(page.url())) {
    invalidarSessao();
    throw new Error('sessão expirada — será renovada na próxima consulta');
  }

  await page.getByRole('complementary').getByText('Nova proposta', { exact: true }).click();

  const financiamento = page.getByText('Financiamento', { exact: true });
  if (await financiamento.isVisible().catch(() => false)) {
    await financiamento.click();
  }
}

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
    console.error(`[worker] timeout esperando pré-análise — URL atual: ${urlAtual}`);
    return { status: 'erro', motivo: `timeout — nem comparador nem modal apareceram (URL: ${urlAtual})` };
  }
}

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
    return {
      status: 'erro',
      motivo: 'moto sem mapeamento PAN configurado (pan_modelo_busca/valor de venda ausente) — configure em /admin/ofertas',
    };
  }

  console.log(`[worker] etapa 2 — preenchendo simulação completa (modelo busca: "${modeloBusca}")`);

  if (telefone) {
    const campoTelefone = page.getByPlaceholder('Digite o celular...');
    await campoTelefone.click();
    await campoTelefone.pressSequentially(String(telefone), { delay: delayDigitacao() });
  }

  await page.getByPlaceholder('Marca').click();
  await page.getByText('SHINERAY', { exact: true }).click();

  const campoModelo = page.getByPlaceholder('Procure por modelo...');
  await campoModelo.click();
  await campoModelo.pressSequentially(modeloBusca, { delay: delayDigitacao() });
  const opcaoModelo = modeloOpcao
    ? page.getByText(modeloOpcao, { exact: true }).first()
    : page.getByText(modeloBusca, { exact: false }).first();
  await opcaoModelo.waitFor({ state: 'visible', timeout: 10000 });
  await opcaoModelo.click();
  console.log(`[worker] modelo selecionado: ${modeloOpcao || '(match parcial por ' + modeloBusca + ')'}`);

  if (anoModelo) {
    await page.getByPlaceholder('Ano').click();
    await page.getByText(String(anoModelo), { exact: true }).click();
  }

  await page
    .locator('input[checkboxname="is0km"]')
    .check()
    .catch((e) => console.log(`[worker] aviso: não consegui marcar 0km (${e.message})`));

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

  const botaoSimular = page.getByRole('button', { name: 'Simular' });
  await botaoSimular.click().catch(async (e) => {
    console.log(`[worker] clique direto no botão Simular falhou (${e.message}), tentando no componente pai`);
    await page.locator('mahoe-button.offers__search-btn').click();
  });
  console.log(`[worker] clicou Simular, aguardando resultado final`);

  const modalSelector = '.pan-mahoe-modal__container';
  try {
    const modal = await page.waitForSelector(modalSelector, { state: 'visible', timeout: RESULT_TIMEOUT_MS });
    const texto = (await modal.innerText().catch(() => '')).trim();
    if (/sess[ãa]o expirou|fa[çc]a o login novamente/i.test(texto)) {
      return { status: 'erro', motivo: texto, sessaoExpirada: true };
    }
    return { status: 'reprovado', motivo: texto || 'Proposta recusada (texto não capturado)' };
  } catch {
    return { status: 'aprovado', motivo: null };
  }
}

export async function processarConsulta(consultaId, cpf, dados = {}, tentativa = 1) {
  console.log(`[worker] iniciando consulta ${consultaId} (cpf ${maskCpf(cpf)})${tentativa > 1 ? ` [tentativa ${tentativa}]` : ''}`);

  try {
    const resultadoFinal = await comPaginaAutenticada(async (page) => {
      await abrirNovaProposta(page);
      const resultadoPre = await preencherCpfEAguardarPreAnalise(page, cpf);

      if (resultadoPre.sessaoExpirada || resultadoPre.status !== 'pre_aprovado') {
        return resultadoPre;
      }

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

    await updateConsulta(consultaId, resultadoFinal);
    console.log(`[worker] consulta ${consultaId} -> ${resultadoFinal.status}${resultadoFinal.motivo ? ` (${resultadoFinal.motivo})` : ''}`);
  } catch (err) {
    console.error(`[worker] erro na consulta ${consultaId}:`, err.message);
    await updateConsulta(consultaId, { status: 'erro', motivo: err.message }).catch(() => {});
  }
}
