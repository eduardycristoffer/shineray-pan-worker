const MIN_INTERVALO_MS = Number(process.env.MIN_INTERVALO_MS || 3000);
const MAX_INTERVALO_MS = Number(process.env.MAX_INTERVALO_MS || 8000);

// Fica abaixo dos 5 min em que o Lovable desiste de esperar o retorno.
const CONSULTA_TIMEOUT_MS = Number(process.env.CONSULTA_TIMEOUT_MS || 240000);

// Proteção da conta no banco: insistir num login que falha bloqueia o acesso.
const PAUSA_APOS_FALHAS_MS = Number(process.env.PAUSA_APOS_FALHAS_MS || 15 * 60_000);
const PAUSA_APOS_RECUSA_MS = Number(process.env.PAUSA_APOS_RECUSA_MS || 60 * 60_000);
const FALHAS_ATE_PAUSAR = 2;
// Ao reiniciar, quanto esperar a consulta em andamento antes de desistir dela.
const ESPERA_AO_ENCERRAR_MS = Number(process.env.ESPERA_AO_ENCERRAR_MS || 20000);

const MOTIVO_GENERICO =
  'Não conseguimos concluir sua análise agora. Nossa equipe vai entrar em contato para dar continuidade.';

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

function mediana(numeros) {
  if (!numeros.length) return null;
  const ordenados = [...numeros].sort((a, b) => a - b);
  return ordenados[Math.floor((ordenados.length - 1) / 2)];
}

/**
 * Uma fila por banco. Cada uma tem a própria pausa de login e o próprio ritmo:
 * os bancos rodam ao mesmo tempo e um travado não segura o outro.
 */
export function criarFila({ banco, processar, invalidar, devolver }) {
  const fila = [];
  const historico = []; // últimas 50 consultas, só tempos e status
  let atual = null;
  let processando = false;
  let encerrando = false;
  let falhasDeLogin = 0;
  let pausadoAte = 0;

  function devolverErro(consultaId) {
    return devolver(consultaId, { status: 'erro', motivo: MOTIVO_GENERICO }).catch((err) =>
      console.error(`[fila ${banco}] falha ao avisar o Lovable: ${err.message}`),
    );
  }

  function registrarLogin(login) {
    if (login === 'ok') {
      falhasDeLogin = 0;
      return;
    }
    falhasDeLogin += 1;
    const recusado = login === 'recusado';
    if (!recusado && falhasDeLogin < FALHAS_ATE_PAUSAR) return;
    const pausa = recusado ? PAUSA_APOS_RECUSA_MS : PAUSA_APOS_FALHAS_MS;
    pausadoAte = Date.now() + pausa;
    console.error(
      `[fila ${banco}] ATENÇÃO: login no ${banco} ${recusado ? 'RECUSADO (confira a senha)' : 'falhando'}; ` +
        `sem novas tentativas por ${Math.round(pausa / 60000)} min`,
    );
  }

  async function processarFila() {
    if (processando) return;
    processando = true;

    while (fila.length > 0 && !encerrando) {
      atual = fila.shift();
      const { consultaId, cpf, dados, entrouEm } = atual;
      const inicio = Date.now();
      atual.inicio = inicio;

      if (inicio < pausadoAte) {
        console.log(`[fila ${banco}] consulta ${consultaId} devolvida: login no ${banco} em pausa`);
        await devolverErro(consultaId);
        atual = null;
        continue;
      }

      try {
        const { status, login } = await comLimite(processar(consultaId, cpf, dados), CONSULTA_TIMEOUT_MS);
        registrarLogin(login);
        const tempo = {
          status,
          espera_s: Math.round((inicio - entrouEm) / 1000),
          consulta_s: Math.round((Date.now() - inicio) / 1000),
        };
        historico.push(tempo);
        if (historico.length > 50) historico.shift();
        console.log(`[tempo] ${banco} consulta ${consultaId} fila=${tempo.espera_s}s total=${tempo.consulta_s}s resultado=${status}`);
      } catch (e) {
        console.error(`[fila ${banco}] consulta ${consultaId} abandonada: ${e.message}`);
        invalidar();
        await devolverErro(consultaId);
      }
      atual = null;

      if (fila.length > 0) {
        await esperar(jitter());
      }
    }

    processando = false;
  }

  function enfileirarConsulta(consultaId, cpf, dados = {}) {
    // O mesmo pedido enviado duas vezes não vira duas consultas no banco.
    if (atual?.consultaId === consultaId) return { posicao: 1, repetida: true };
    const indice = fila.findIndex((item) => item.consultaId === consultaId);
    if (indice >= 0) return { posicao: indice + 1 + (atual ? 1 : 0), repetida: true };

    fila.push({ consultaId, cpf, dados, entrouEm: Date.now() });
    const posicao = fila.length + (atual ? 1 : 0);
    const estimativa_s = Math.round(posicao * (mediana(historico.map((h) => h.consulta_s)) ?? 60));
    processarFila();
    return { posicao, estimativa_s };
  }

  function situacao() {
    return {
      fila: fila.length,
      consulta_atual_ha_s: atual?.inicio ? Math.round((Date.now() - atual.inicio) / 1000) : 0,
      login_pausado_s: Math.max(0, Math.round((pausadoAte - Date.now()) / 1000)),
      tempos: {
        amostras: historico.length,
        mediana_consulta_s: mediana(historico.map((h) => h.consulta_s)),
        maior_consulta_s: historico.length ? Math.max(...historico.map((h) => h.consulta_s)) : null,
        mediana_espera_s: mediana(historico.map((h) => h.espera_s)),
      },
    };
  }

  function estaEncerrando() {
    return encerrando;
  }

  /** Reinício ou deploy: nenhuma consulta some sem resposta. */
  async function encerrar() {
    encerrando = true;
    const esperando = fila.splice(0);
    await Promise.allSettled(esperando.map((item) => devolverErro(item.consultaId)));
    const fim = Date.now() + ESPERA_AO_ENCERRAR_MS;
    while (atual && Date.now() < fim) await esperar(250);
    if (atual) await devolverErro(atual.consultaId);
    invalidar();
  }

  return { enfileirarConsulta, situacao, estaEncerrando, encerrar };
}
