/**
 * Quando o PAN não aprova, o robô sobe a ENTRADA e simula de novo, até o teto
 * que a loja mandou. O preço da moto nunca muda. Cada tentativa cria uma
 * proposta no PAN com o CPF do cliente, por isso o número é limitado.
 */
const TENTATIVAS_PADRAO = 3;
const TENTATIVAS_TETO = 5;
// Cliente sem entrada (0) e loja sem teto definido: tenta 0, 2 mil e 4 mil.
const SEM_ENTRADA = { maxima: 4000, passo: 2000 };

/** Entradas que serão testadas, da pedida pelo cliente até o teto da loja. */
export function planoDeEntradas({ valorVenda, valorEntrada, entradaMaxima, passoEntrada, maxTentativas } = {}) {
  // Sem entrada informada não há o que planejar: a simulação recusa o vazio.
  const vazia = valorEntrada === undefined || valorEntrada === null || valorEntrada === '';
  const inicial = vazia ? NaN : Math.round(Number(valorEntrada));
  if (!(inicial >= 0)) return [valorEntrada];
  const semTetoDaLoja = entradaMaxima === undefined || entradaMaxima === null || entradaMaxima === '';
  const padrao = inicial === 0 && semTetoDaLoja ? SEM_ENTRADA : null;
  const teto = padrao?.maxima ?? entradaMaxima;
  const maxima = Math.min(Math.round(Number(teto) || 0), Math.round(Number(valorVenda)) - 1);
  const limite = Math.min(Math.max(Math.round(Number(maxTentativas)) || TENTATIVAS_PADRAO, 1), TENTATIVAS_TETO);

  // Fora o caso sem entrada, sem teto da loja não há nova tentativa.
  if (!(maxima > inicial) || limite === 1) return [inicial];

  const informado = Math.round(Number(padrao?.passo ?? passoEntrada));
  const passo = informado > 0 ? informado : Math.ceil((maxima - inicial) / (limite - 1));
  const entradas = [inicial];
  while (entradas.length < limite && entradas.at(-1) < maxima) {
    entradas.push(Math.min(entradas.at(-1) + passo, maxima));
  }
  return entradas;
}

/**
 * Roda o plano e registra cada tentativa. Só devolve 'reprovado' quando TODAS
 * as tentativas planejadas foram recusadas pelo banco. Qualquer mistura com
 * falha, selo desconhecido ou falta de tempo vira erro (a equipe assume).
 */
export async function simularComTentativas({ entradas, prazoLimite, tempoPorTentativa, simular, reabrir, falha }) {
  const tentativas = [];
  let resultado;
  let faltouTempo = false;

  for (const [i, entrada] of entradas.entries()) {
    if (i > 0 && Date.now() + tempoPorTentativa > prazoLimite) {
      faltouTempo = true;
      break;
    }

    try {
      // Da segunda tentativa em diante a proposta é reaberta do começo.
      const reabertura = i > 0 ? await reabrir() : null;
      resultado = reabertura && reabertura.status !== 'pre_aprovado' ? reabertura : await simular(entrada);
    } catch (e) {
      resultado = falha(e.message);
    }

    if (resultado.sessaoExpirada) return { resultado, tentativas };

    const causa =
      resultado.causa ??
      { aprovado: 'aprovado', reprovado: 'recusado' }[resultado.status] ??
      'erro_tecnico';
    tentativas.push({ n: i + 1, entrada, status: resultado.status, motivo: causa });

    if (causa !== 'recusado' && causa !== 'sem_prazo_aprovado') break;
  }

  if (resultado.status === 'reprovado') {
    const todasRecusadas = tentativas.every((t) => t.status === 'reprovado');
    if (!todasRecusadas || faltouTempo) {
      resultado = falha(
        faltouTempo
          ? 'recusado, mas faltou tempo para testar todas as entradas'
          : 'tentativas com resultados diferentes, não dá para afirmar recusa',
      );
    }
  }

  return { resultado, tentativas };
}
