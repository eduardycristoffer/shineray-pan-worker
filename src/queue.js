import { processarConsulta } from './pan-worker.js';
import { updateConsulta } from './lovable-callback.js';

const MIN_INTERVALO_MS = Number(process.env.MIN_INTERVALO_MS || 3000);
const MAX_INTERVALO_MS = Number(process.env.MAX_INTERVALO_MS || 8000);

// Fica abaixo dos 5 min em que o Lovable desiste de esperar o retorno.
const CONSULTA_TIMEOUT_MS = Number(process.env.CONSULTA_TIMEOUT_MS || 240000);

const fila = [];
let processando = false;
let inicioDaAtual = null;

function jitter() {
  return MIN_INTERVALO_MS + Math.random() * (MAX_INTERVALO_MS - MIN_INTERVALO_MS);
}

function esperar(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Várias chamadas do Playwright não têm timeout próprio. Sem este limite,
 * uma consulta pendurada segura a fila inteira até o serviço reiniciar. */
async function comLimite(promessa, ms) {
  let timer;
  const limite = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`consulta passou de ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promessa, limite]);
  } finally {
    clearTimeout(timer);
  }
}

async function processarFila() {
  if (processando) return;
  processando = true;

  while (fila.length > 0) {
    const { consultaId, cpf, dados } = fila.shift();
    inicioDaAtual = Date.now();
    try {
      await comLimite(processarConsulta(consultaId, cpf, dados), CONSULTA_TIMEOUT_MS);
    } catch (e) {
      console.error(`[fila] consulta ${consultaId} abandonada: ${e.message}`);
      await updateConsulta(consultaId, {
        status: 'erro',
        motivo: 'Não conseguimos concluir sua análise agora. Nossa equipe vai entrar em contato para dar continuidade.',
      }).catch((err) => console.error(`[fila] falha ao avisar o Lovable: ${err.message}`));
    }
    inicioDaAtual = null;

    if (fila.length > 0) {
      await esperar(jitter());
    }
  }

  processando = false;
}

export function enfileirarConsulta(consultaId, cpf, dados = {}) {
  fila.push({ consultaId, cpf, dados });
  const posicao = fila.length;
  processarFila();
  return posicao;
}

export function tamanhoFila() {
  return fila.length;
}

export function segundosNaConsultaAtual() {
  return inicioDaAtual ? Math.round((Date.now() - inicioDaAtual) / 1000) : 0;
}
