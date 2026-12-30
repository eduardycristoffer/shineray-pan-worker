import express from 'express';
import { enfileirarConsulta, tamanhoFila, segundosNaConsultaAtual } from './queue.js';

const PORT = process.env.PORT || 3000;
const WORKER_SECRET = process.env.WORKER_SECRET;

const app = express();
app.use(express.json());

app.get('/health', (_req, res) => res.json({ ok: true, fila: tamanhoFila(), consulta_atual_ha_s: segundosNaConsultaAtual() }));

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

  const posicao = enfileirarConsulta(consulta_id, cpf, dados);
  res.status(202).json({ accepted: true, consulta_id, posicao_na_fila: posicao });
});

app.listen(PORT, () => {
  console.log(`[server] shineray-pan-worker ouvindo na porta ${PORT}`);
});
