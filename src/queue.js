import { processarConsulta } from './pan-worker.js';

const MIN_INTERVALO_MS = Number(process.env.MIN_INTERVALO_MS || 3000);
const MAX_INTERVALO_MS = Number(process.env.MAX_INTERVALO_MS || 8000);

const fila = [];
let processando = false;

function jitter() {
  return MIN_INTERVALO_MS + Math.random() * (MAX_INTERVALO_MS - MIN_INTERVALO_MS);
}

function esperar(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function processarFila() {
  if (processando) return;
  processando = true;

  while (fila.length > 0) {
    const { consultaId, cpf, dados } = fila.shift();
    await processarConsulta(consultaId, cpf, dados);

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
