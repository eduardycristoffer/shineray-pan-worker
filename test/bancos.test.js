import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { after, before, test } from 'node:test';
import { lovable, portalMotrix, portalPan } from './portais-falsos.js';

const PORTA = 3917;
const processos = [];
let crm;
let motrix;
let pan;

async function subir(porta, extra = {}) {
  const p = spawn(process.execPath, ['src/server.js'], {
    env: {
      ...process.env,
      PORT: porta,
      WORKER_SECRET: 's',
      LOVABLE_CALLBACK_URL: `${crm.url}/pan`,
      MOTRIX_CALLBACK_URL: `${crm.url}/motrix`,
      PAN_LOGIN_URL: `${pan.url}/login`,
      PAN_BASE_URL: `${pan.url}/inicio`,
      PAN_USERNAME: 'u',
      PAN_PASSWORD: 'p',
      MOTRIX_BASE_URL: motrix.url,
      MOTRIX_USERNAME: 'u',
      MOTRIX_PASSWORD: 'certa',
      MIN_INTERVALO_MS: 10,
      MAX_INTERVALO_MS: 20,
      ...extra,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  p.saida = '';
  p.stdout.on('data', (d) => (p.saida += d));
  p.stderr.on('data', (d) => (p.saida += d));
  processos.push(p);
  while (!p.saida.includes('ouvindo')) await new Promise((r) => setTimeout(r, 50));
  return p;
}

async function consultar(id, cpf, corpo = {}, porta = PORTA) {
  const r = await fetch(`http://127.0.0.1:${porta}/consulta-cpf`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer s' },
    body: JSON.stringify({
      consulta_id: id, cpf, telefone: '5511987654321', valor_venda: 14200, valor_entrada: 0,
      pan_modelo_busca: 'NEW JET', pan_ano_modelo: 2027, motrix_modelo: 'NEW JET', motrix_versao: '125', ...corpo,
    }),
  });
  return r.json();
}
const doBanco = (id, caminho) => crm.esperar((r) => r.consulta_id === id && r.caminho === caminho);

before(async () => {
  [crm, motrix, pan] = await Promise.all([lovable(), portalMotrix(), portalPan()]);
  await subir(PORTA);
});
after(() => {
  processos.forEach((p) => p.kill('SIGKILL'));
  [crm, motrix, pan].forEach((s) => { s.servidor.closeAllConnections(); s.servidor.close(); });
});

test('os dois bancos rodam ao mesmo tempo, cada um com seu retorno', async () => {
  const aceite = await consultar('a', '11144477735');
  assert.deepEqual(aceite.bancos, ['pan', 'motrix']);
  const [m, p] = await Promise.all([doBanco('a', '/motrix'), doBanco('a', '/pan')]);

  assert.equal(m.status, 'aprovado');
  assert.equal(m.banco, 'motrix');
  assert.equal(m.resultado.valor_mercado, 12476);
  assert.equal(m.resultado.entrada, 1724);
  assert.deepEqual(m.resultado.parcelas[0], { prazo: 48, valor: 695.08, com_seguros: null });
  assert.equal(p.status, 'reprovado');

  // O Motrix termina enquanto o PAN ainda está logando.
  const ordem = crm.recebidos.filter((r) => r.consulta_id === 'a').map((r) => r.caminho);
  assert.deepEqual(ordem, ['/motrix', '/pan']);
  const { moto, ...valores } = motrix.anotacoes.find((x) => x.venda);
  assert.equal(moto, 'Novo|SHINERAY|NEW JET|125|2027');
  assert.deepEqual(valores, { venda: 14200, entrada: 1724 });
});

test('preço abaixo do mercado sai sem entrada', async () => {
  await consultar('b', '22255588846', { valor_venda: 12000 });
  const m = await doBanco('b', '/motrix');
  assert.equal(m.status, 'aprovado');
  assert.equal(m.resultado.entrada, 0);
});

test('recusa só depois de subir a entrada; não elegível não simula', async () => {
  await consultar('c', '82255588846');
  const c = await doBanco('c', '/motrix');
  assert.equal(c.status, 'reprovado');
  assert.deepEqual(c.resultado.tentativas.map((t) => t.entrada), [1724, 3724, 5724]);
  await consultar('d', '92255588846');
  assert.equal((await doBanco('d', '/motrix')).status, 'reprovado');
});

test('versão que não existe vira erro, sem texto técnico', async () => {
  await consultar('e', '22255588846', { motrix_versao: '999' });
  const e = await doBanco('e', '/motrix');
  assert.equal(e.status, 'erro');
  assert.match(e.motivo, /Nossa equipe/);
});

test('nunca confirma nem avança a proposta', () => {
  assert.deepEqual(motrix.anotacoes.filter((x) => x.proibido), []);
});

test('sem credencial ou sem moto mapeada roda só o PAN', async () => {
  assert.deepEqual((await consultar('f', '22255588846', { motrix_modelo: null })).bancos, ['pan']);
  await subir(PORTA + 1, { MOTRIX_PASSWORD: '' });
  assert.deepEqual((await consultar('g', '22255588846', {}, PORTA + 1)).bancos, ['pan']);
});

test('senha recusada pausa só o Motrix, sem insistir', async () => {
  const p = await subir(PORTA + 2, { MOTRIX_PASSWORD: 'errada' });
  const antes = motrix.anotacoes.filter((x) => x.login).length;
  await consultar('h', '22255588846', {}, PORTA + 2);
  await consultar('i', '22255588846', {}, PORTA + 2);
  assert.equal((await doBanco('i', '/motrix')).status, 'erro');
  assert.equal(motrix.anotacoes.filter((x) => x.login).length - antes, 1);
  assert.match(p.saida, /login no Motrix RECUSADO/);
  assert.equal((await doBanco('h', '/pan')).status, 'reprovado');
  assert.doesNotMatch(p.saida, /errada|22255588846/);
});
