import { FalhaDeLogin } from './browser-session.js';
import { updateConsultaMotrix } from './lovable-callback.js';
import { MOTRIX_BASE_URL, sessaoMotrix } from './motrix-session.js';
import { celularParaPan as celularComNove, erroGenerico, maskCpf } from './pan-worker.js';
import { entradaReal } from './resultado-simulacao.js';
import { planoDeEntradas } from './tentativas.js';

/**
 * Simulação no Motrix (plataforma JoinBank), mapeada no portal em 30/12/2026.
 *
 * O portal tem 4 passos: Consulta CPF, Simulação, Confirmação e Formalização.
 * O robô PARA no segundo. NUNCA clicar em "Confirmar" no diálogo nem em
 * "Próximo" no passo 2: a Confirmação mexe nas propostas abertas do cliente.
 */
const RESPOSTA_TIMEOUT_MS = Number(process.env.MOTRIX_TIMEOUT_MS || 45000);
const PRAZO_MS = Number(process.env.PRAZO_TENTATIVAS_MS || 220000);
// Folga para repetir com login novo ou testar outra entrada.
const FOLGA_MS = 60000;
// Recusado já financiando só o valor de mercado: sobe a entrada como no PAN.
const FOLGA_DE_ENTRADA = { maxima: 4000, passo: 2000 };

const DIALOGO = 'mat-dialog-container';
const AVISO = 'mat-snack-bar-container';
const SEM_OFERTA = /n[ãa]o h[áa] oferta de cr[ée]dito/i;
const NAO_ELEGIVEL = /n[ãa]o eleg[íi]vel/i;
const ELEGIVEL = /cliente eleg[íi]vel/i;

export const paraNumero = (texto) => Number(String(texto).replace(/[^\d,]/g, '').replace(',', '.'));

const brl = (v) =>
  Number(v).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const semDocumento = (t) =>
  String(t)
    .replace(/\d{3}\.?\d{3}\.?\d{3}-?\d{2}/g, '***')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);

/** O Motrix não financia acima do valor de mercado dele: a diferença é entrada. */
export function entradaMinima(valorVenda, valorMercado) {
  return Math.max(0, Math.ceil(Number(valorVenda) - Number(valorMercado)));
}

/** Entradas a testar, começando pela maior entre a pedida e a mínima do banco. */
export function planoMotrix(dados, valorMercado) {
  const inicial = Math.max(Math.round(Number(dados.valorEntrada)), entradaMinima(dados.valorVenda, valorMercado));
  const temTeto = dados.entradaMaxima !== undefined && dados.entradaMaxima !== null && dados.entradaMaxima !== '';
  return planoDeEntradas({
    ...dados,
    valorEntrada: inicial,
    entradaMaxima: temTeto ? dados.entradaMaxima : inicial + FOLGA_DE_ENTRADA.maxima,
    passoEntrada: temTeto ? dados.passoEntrada : FOLGA_DE_ENTRADA.passo,
  });
}

/** Digita e confere: nunca consulta nem simula com um dado escrito errado. */
async function digitar(campo, texto, confere, nome) {
  await campo.click();
  await campo.press('Control+A');
  await campo.press('Backspace');
  await campo.pressSequentially(texto, { delay: 30 });
  if (!confere(await campo.inputValue())) throw new Error(`o campo "${nome}" não aceitou o que foi digitado`);
}

const digitarValor = (campo, valor, nome) =>
  digitar(campo, `${Math.round(valor)},00`, (v) => paraNumero(v) === Math.round(valor), nome);

const digitarNumeros = (campo, numeros, nome) =>
  digitar(campo, numeros, (v) => v.replace(/\D/g, '') === numeros, nome);

/**
 * Cada lista só libera depois que a anterior foi escolhida. O portal libera a
 * lista ANTES de as opções chegarem, e nesse intervalo o clique não abre nada
 * (visto em 30/12/2026): clicar de novo até as opções aparecerem.
 */
async function escolher(page, nome, opcao) {
  const lista = page.locator(`${DIALOGO} mat-select[name="${nome}"]`);
  const opcoes = page.getByRole('option');
  await page
    .locator(`${DIALOGO} mat-select[name="${nome}"][aria-disabled="false"]`)
    .waitFor({ state: 'visible', timeout: 15000 });
  if ((await lista.innerText()).trim() === opcao) return;

  const limite = Date.now() + 20000;
  let abriu = false;
  while (!abriu && Date.now() < limite) {
    // Se a lista abriu tarde, ela mesma cobre o campo e este clique falha: tudo bem.
    await lista.click({ timeout: 1000 }).catch(() => {});
    abriu = await opcoes.first().waitFor({ state: 'visible', timeout: 400 }).then(() => true, () => false);
  }
  if (!abriu) throw new Error(`a lista ${nome} não abriu`);

  const alvo = page.getByRole('option', { name: opcao, exact: true }).first();
  await alvo.click({ timeout: 5000 }).catch(() => {
    throw new Error(`a lista ${nome} não tem a opção "${opcao}"`);
  });
  await opcoes.first().waitFor({ state: 'hidden', timeout: 5000 });
}

async function validarCliente(page, cpf, celular) {
  await page.goto(`${MOTRIX_BASE_URL}/loan-simulations/vehicle-financing`, { waitUntil: 'domcontentloaded' });
  const campoCpf = page.locator('input[name="identity"]');
  const tela = await Promise.any([
    campoCpf.waitFor({ state: 'visible', timeout: 20000 }).then(() => 'cpf'),
    page.locator('#accessId').waitFor({ state: 'visible', timeout: 20000 }).then(() => 'login'),
  ]).catch(() => 'nenhuma');
  if (tela === 'login') throw Object.assign(new Error('sessão expirada'), { sessaoExpirada: true });

  await digitarNumeros(campoCpf, cpf, 'CPF');

  const esperar = (alvo) => alvo.first().waitFor({ state: 'visible', timeout: RESPOSTA_TIMEOUT_MS });
  const avisos = page.locator(AVISO);
  const resposta = Promise.any([
    esperar(page.getByText(NAO_ELEGIVEL)).then(() => ({ tipo: 'nao_elegivel' })),
    esperar(page.getByText(ELEGIVEL)).then(() => ({ tipo: 'elegivel' })),
    esperar(avisos).then(async () => ({ tipo: 'aviso', texto: await avisos.first().innerText() })),
  ]).catch(() => ({ tipo: 'silencio' }));
  await page.getByRole('button', { name: 'Validar CPF' }).click();
  const { tipo, texto = '' } = await resposta;

  if (tipo === 'nao_elegivel' || NAO_ELEGIVEL.test(texto)) {
    return { status: 'reprovado', motivo: 'Motrix: cliente não elegível a simulação.' };
  }
  if (tipo !== 'elegivel' && !ELEGIVEL.test(texto)) {
    return erroGenerico(`Motrix: validação do CPF sem resposta conhecida (${tipo}: "${semDocumento(texto)}")`);
  }

  await digitarNumeros(page.locator('input[name="phone"]'), celular, 'Celular');
  await page.getByRole('button', { name: 'Próximo' }).click();
  return null;
}

async function abrirDialogo(page) {
  const dialogo = page.locator(DIALOGO);
  const abriuSozinho = await dialogo
    .waitFor({ state: 'visible', timeout: 6000 })
    .then(() => true)
    .catch(() => false);
  if (!abriuSozinho) {
    await page.getByRole('button', { name: 'Adicionar Simulação' }).click({ timeout: 15000 });
    await dialogo.waitFor({ state: 'visible', timeout: 10000 });
  }
  return dialogo;
}

async function escolherMoto(page, dialogo, { marca, modelo, versao, anoModelo }) {
  await escolher(page, 'vehicleCondition', 'Novo');
  await escolher(page, 'vehicleBrand', marca);
  await escolher(page, 'vehicleModel', modelo);
  await escolher(page, 'vehicleVersion', versao);
  await escolher(page, 'vehicleModelYear', String(anoModelo));

  const mercado = dialogo.getByText(/Valor de mercado:\s*R\$\s*[\d.]+,\d{2}/).last();
  await mercado.waitFor({ state: 'visible', timeout: 15000 });
  const valor = paraNumero((await mercado.innerText()).match(/R\$\s*([\d.]+,\d{2})/)[1]);
  if (!(valor > 0)) throw new Error('Motrix sem valor de mercado para a moto');
  return valor;
}

async function lerParcelas(dialogo) {
  const linhas = await dialogo
    .locator('table tbody tr')
    .evaluateAll((trs) => trs.map((tr) => [...tr.cells].map((td) => td.textContent.trim())));
  return linhas
    .map((celulas) => ({
      prazo: Number(celulas.find((c) => /^\d+\s*x$/i.test(c))?.match(/\d+/)[0]),
      valores: celulas.filter((c) => /^R\$/.test(c)).map(paraNumero),
    }))
    .filter((l) => l.prazo && l.valores.length >= 2)
    .map((l) => ({ prazo: l.prazo, valor: l.valores[0], liberado: l.valores[1] }));
}

/** Clica em Simular e lê a tabela ou o aviso, que some em poucos segundos. */
async function simular(page, dialogo, valorVenda, entrada) {
  // Um aviso antigo na tela não pode responder por esta simulação.
  const avisos = page.locator(AVISO);
  if (await avisos.first().isVisible().catch(() => false)) {
    await avisos.first().getByRole('button').click({ timeout: 2000 }).catch(() => {});
    await avisos.first().waitFor({ state: 'hidden', timeout: 10000 });
  }
  await digitarValor(dialogo.locator('input[name="downPaymentValue"]'), entrada, 'Valor da entrada');
  await digitarValor(dialogo.locator('input[name="baseValue"]'), valorVenda, 'Valor de venda');
  // Editar os valores apaga a tabela anterior.
  await dialogo.locator('table tbody tr').first().waitFor({ state: 'hidden', timeout: 5000 });

  const esperar = (alvo) => alvo.first().waitFor({ state: 'visible', timeout: RESPOSTA_TIMEOUT_MS });
  const resposta = Promise.any([
    esperar(dialogo.locator('table tbody tr')).then(() => ({ tipo: 'tabela' })),
    esperar(avisos).then(async () => ({ tipo: 'aviso', texto: await avisos.first().innerText() })),
    esperar(dialogo.locator('input[name="guarantorIdentity"]')).then(() => ({ tipo: 'devedor_solidario' })),
  ]).catch(() => ({ tipo: 'silencio' }));
  await dialogo.getByRole('button', { name: 'Simular', exact: true }).click();
  const { tipo, texto = '' } = await resposta;

  if (tipo === 'tabela') {
    const parcelas = await lerParcelas(dialogo);
    if (parcelas.length) return { status: 'aprovado', parcelas };
    return erroGenerico('Motrix: tabela de propostas sem parcela legível');
  }
  if (tipo === 'devedor_solidario') {
    return {
      ...erroGenerico('Motrix pediu devedor solidário (CPF e celular de uma segunda pessoa)'),
      resultado: { banco: 'motrix', devedor_solidario: true },
    };
  }
  if (SEM_OFERTA.test(texto)) return { status: 'reprovado', motivo: 'Motrix: não há oferta de crédito disponível.' };
  return erroGenerico(`Motrix: simulação sem resposta conhecida (${tipo}: "${semDocumento(texto)}")`);
}

/** Mesmo formato do PAN, mais o banco e o valor de mercado. Sem CPF nem nome. */
export function montarAprovacao({ valorVenda, valorEntrada, valorMercado, entrada, parcelas }) {
  const preco = Number(valorVenda);
  const liberado = parcelas[0].liberado;
  const falta = entradaReal(preco, liberado);
  const opcoes = parcelas.map((p) => `${p.prazo}x de R$ ${brl(p.valor)}`).join(' ou ');
  return {
    status: 'aprovado',
    motivo:
      `Aprovado no Motrix: ${opcoes}, venda R$ ${brl(preco)}, valor liberado R$ ${brl(liberado)}, ` +
      `${falta ? `entrada de R$ ${brl(falta)}` : 'sem entrada'}.`,
    resultado: {
      banco: 'motrix',
      preco,
      entrada: falta,
      entrada_pedida: Number(valorEntrada),
      entrada_informada: entrada,
      valor_mercado: valorMercado,
      valor_liberado: liberado,
      // A tela não diz se há seguro embutido: não afirmar nem que tem nem que não tem.
      parcelas: parcelas.map(({ prazo, valor }) => ({ prazo, valor, com_seguros: null })),
      seguros: null,
    },
  };
}

async function consultarNoPortal(cpf, celular, dados, estado, tempos) {
  return sessaoMotrix.comPaginaAutenticada(async (page, reaproveitada) => {
    estado.reaproveitada = reaproveitada;
    let inicio = Date.now();
    const parou = await validarCliente(page, cpf, celular);
    tempos.validacao = Date.now() - inicio;
    if (parou) return parou;

    inicio = Date.now();
    const dialogo = await abrirDialogo(page);
    const valorMercado = await escolherMoto(page, dialogo, dados);
    tempos.moto = Date.now() - inicio;

    inicio = Date.now();
    estado.simulou = true;
    const tentativas = [];
    let final;
    for (const entrada of planoMotrix(dados, valorMercado)) {
      if (tentativas.length && Date.now() + FOLGA_MS > estado.prazoLimite) {
        final = erroGenerico('Motrix: recusado, mas faltou tempo para testar todas as entradas');
        break;
      }
      final = await simular(page, dialogo, Number(dados.valorVenda), entrada);
      if (final.status === 'aprovado') {
        final = montarAprovacao({ ...dados, valorMercado, entrada, parcelas: final.parcelas });
      }
      tentativas.push({ n: tentativas.length + 1, entrada, status: final.status });
      if (final.status !== 'reprovado') break;
    }
    tempos.simulacao = Date.now() - inicio;
    console.log(
      `[motrix] mercado ${valorMercado}; ${tentativas.map((t) => `entrada ${t.entrada} = ${t.status}`).join('; ')}`,
    );
    return {
      ...final,
      resultado: { banco: 'motrix', valor_mercado: valorMercado, ...final.resultado, tentativas },
    };
  }, tempos);
}

function dadosInvalidos({ telefone, valorVenda, valorEntrada, modelo, versao, anoModelo }) {
  if (!modelo || !versao || !anoModelo || !(Number(valorVenda) > 0)) return 'moto sem mapeamento Motrix ou sem preço';
  const vazia = valorEntrada === undefined || valorEntrada === null || valorEntrada === '';
  if (vazia || !(Number(valorEntrada) >= 0)) return 'consulta sem valor de entrada';
  if (!celularComNove(telefone)) return 'consulta sem celular com DDD';
  return null;
}

/** Consulta completa no Motrix. Devolve à fila o status e se o login falhou. */
export async function processarConsultaMotrix(consultaId, cpfRecebido, dados = {}) {
  const cpf = String(cpfRecebido).replace(/\D/g, '');
  console.log(`[motrix] iniciando consulta ${consultaId} (cpf ${maskCpf(cpf)})`);
  const estado = { prazoLimite: Date.now() + PRAZO_MS, simulou: false };
  const tempos = {};
  let login = 'ok';
  let final;

  const invalido = dadosInvalidos(dados);
  if (invalido) final = erroGenerico(`Motrix: ${invalido}`);

  for (let tentativa = 1; !invalido && tentativa <= 2; tentativa += 1) {
    estado.reaproveitada = false;
    let sessaoExpirada = false;
    try {
      final = await consultarNoPortal(cpf, celularComNove(dados.telefone), dados, estado, tempos);
    } catch (err) {
      final = erroGenerico(`Motrix: ${err.message.split('\n')[0]}`);
      if (err instanceof FalhaDeLogin) {
        login = err.recusado ? 'recusado' : 'falhou';
        break;
      }
      sessaoExpirada = Boolean(err.sessaoExpirada);
    }
    if (final.status === 'erro') sessaoMotrix.invalidarSessao();
    // Só repete o que falhou antes de simular, e com folga de tempo.
    const valeRepetir = sessaoExpirada || (estado.reaproveitada && final.status === 'erro' && !estado.simulou);
    if (!valeRepetir || Date.now() + FOLGA_MS > estado.prazoLimite) break;
  }

  const { status, motivo, resultado } = final;
  await updateConsultaMotrix(consultaId, { status, motivo, resultado }).catch((e) =>
    console.error(`[motrix] falha ao devolver a consulta ${consultaId}: ${e.message}`),
  );
  console.log(`[motrix] consulta ${consultaId} -> ${status} (${semDocumento(motivo || '')})`);
  const etapas = Object.entries(tempos).map(([etapa, ms]) => `${etapa}=${(ms / 1000).toFixed(1)}s`).join(' ');
  console.log(`[tempo] Motrix consulta ${consultaId} ${etapas}`);
  return { status, tempos, login };
}
