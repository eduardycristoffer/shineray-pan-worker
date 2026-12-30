import express from 'express';
import { invalidarSessao } from './browser-session.js';
import { updateConsulta, updateConsultaMotrix } from './lovable-callback.js';
import { motrixLigado, sessaoMotrix } from './motrix-session.js';
import { processarConsultaMotrix } from './motrix-worker.js';
import { processarConsulta } from './pan-worker.js';
import { criarFila } from './queue.js';

const PORT = process.env.PORT || 3000;
const WORKER_SECRET = process.env.WORKER_SECRET;

const pan = criarFila({
  banco: 'PAN',
  processar: processarConsulta,
  invalidar: invalidarSessao,
  devolver: updateConsulta,
});
const motrix = criarFila({
  banco: 'Motrix',
  processar: processarConsultaMotrix,
  invalidar: sessaoMotrix.invalidarSessao,
  devolver: updateConsultaMotrix,
});

const app = express();
app.use(express.json());

app.get('/health', (_req, res) => 
  res.json({ ok: true, ...pan.situacao(), motrix: { ligado: motrixLigado(), ...motrix.situacao() } }),
);

app.post('/consulta-cpf', (req, res) => {
  const auth = req.headers.authorization || '';
  if (!WORKER_SECRET || auth !== `Bearer ${WORKER_SECRET}`) {
    return res.status(401).json({ error: 'não autorizado' });
  }

  const {
    consulta_id,
    cpf,
    telefone,
    valor_venda,
    valor_entrada,
    pan_modelo_busca,
    pan_modelo_opcao,
    pan_versao_opcao,
    pan_ano_modelo,
    entrada_maxima,
    passo_entrada,
    max_tentativas,
    motrix_marca,
    motrix_modelo,
    motrix_versao,
    motrix_ano_modelo,
  } = req.body || {};

  if (!consulta_id || !cpf) {
    return res.status(400).json({ error: 'consulta_id e cpf são obrigatórios' });
  }

  const dados = {
    telefone,
    valorVenda: valor_venda,
    valorEntrada: valor_entrada,
    modeloBusca: pan_modelo_busca,
    modeloOpcao: pan_modelo_opcao,
    versaoOpcao: pan_versao_opcao,
    anoModelo: pan_ano_modelo,
    entradaMaxima: entrada_maxima,
    passoEntrada: passo_entrada,
    maxTentativas: max_tentativas,
  };

  if (pan.estaEncerrando()) return res.status(503).json({ error: 'reiniciando, envie de novo' });

  const { posicao, estimativa_s, repetida } = pan.enfileirarConsulta(consulta_id, cpf, dados);

  // O Motrix roda junto, em fila própria. Sem credencial ou sem a moto mapeada,
  // o pedido segue só no PAN, como antes.
  const comMotrix = !repetida && motrixLigado() && Boolean(motrix_modelo && motrix_versao);
  if (comMotrix) {
    motrix.enfileirarConsulta(consulta_id, cpf, {
      telefone,
      valorVenda: valor_venda,
      valorEntrada: valor_entrada,
      entradaMaxima: entrada_maxima,
      passoEntrada: passo_entrada,
      maxTentativas: max_tentativas,
      marca: motrix_marca || 'SHINERAY',
      modelo: motrix_modelo,
      versao: motrix_versao,
      anoModelo: motrix_ano_modelo ?? pan_ano_modelo,
    });
  }

  res.status(202).json({
    accepted: true,
    consulta_id,
    posicao_na_fila: posicao,
    estimativa_s,
    repetida,
    bancos: comMotrix ? ['pan', 'motrix'] : ['pan'],
  });
});

app.listen(PORT, () => {
  console.log(`[server] shineray-pan-worker ouvindo na porta ${PORT}`);
});

process.once('SIGTERM', async () => {
  console.log('[server] encerrando: devolvendo as consultas pendentes');
  await Promise.all([pan.encerrar(), motrix.encerrar()]).catch((e) => console.error(`[server] falha ao encerrar: ${e.message}`));
  process.exit(0);
});
