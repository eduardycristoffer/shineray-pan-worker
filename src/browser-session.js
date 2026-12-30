import { chromium } from 'playwright';

const PAN_LOGIN_URL = process.env.PAN_LOGIN_URL || 'https://veiculos.bancopan.com.br/login';
const PAN_USERNAME = process.env.PAN_USERNAME;
const PAN_PASSWORD = process.env.PAN_PASSWORD;
const SESSAO_TIMEOUT_MS = Number(process.env.SESSAO_TIMEOUT_MS || 230000);
const LOGIN_TIMEOUT_MS = Number(process.env.LOGIN_TIMEOUT_MS || 30000);
// A sessão só é aproveitada em rajada: parada há pouco tempo e ainda nova.
// SESSAO_OCIOSA_MS=0 desliga o reaproveitamento.
const SESSAO_OCIOSA_MS = Number(process.env.SESSAO_OCIOSA_MS ?? 10 * 60_000);
const SESSAO_MAXIMA_MS = Number(process.env.SESSAO_MAXIMA_MS ?? 30 * 60_000);

const TEXTO_DE_LOGIN_RECUSADO =
  /usu[áa]rio ou senha inv[áa]lid|(usu[áa]rio|conta|acesso) (est[áa] )?bloquead/i;

export class FalhaDeLogin extends Error {
  constructor(mensagem, { recusado = false } = {}) {
    super(mensagem);
    this.name = 'FalhaDeLogin';
    this.recusado = recusado;
  }
}

/**
 * O go!PAN usa o banner de cookies OneTrust, que fica por cima da página
 * e intercepta cliques até ser fechado. O botão de aceitar sempre usa o
 * mesmo ID (#onetrust-accept-btn-handler) em qualquer implementação padrão
 * do OneTrust — não é um seletor específico deste site, é o padrão deles.
 */
async function fecharBannerCookies(page) {
  const aceitar = page.locator('#onetrust-accept-btn-handler');
  try {
    await aceitar.waitFor({ state: 'visible', timeout: 5000 });
    await aceitar.click();
  } catch {
    // banner não apareceu — segue normalmente
  }
}

export async function fazerLogin(page) {
  try {
    await page.goto(PAN_LOGIN_URL, { waitUntil: 'domcontentloaded' });
    await fecharBannerCookies(page);

    await page.locator('#login').fill(PAN_USERNAME);

    // O campo de senha vem com readonly no load e libera no foco (proteção
    // contra autofill). Clicar antes de digitar garante que o estado muda.
    const senhaInput = page.locator('#password');
    await senhaInput.click();
    await senhaInput.pressSequentially(PAN_PASSWORD, { delay: 30 });

    await page.getByRole('button', { name: 'Entrar' }).click();

    // Sai da tela de login (URL ou menu "Nova proposta") ou o PAN recusa o acesso.
    const desfecho = await Promise.any([
      page
        .waitForURL((url) => !url.pathname.includes('/login'), { timeout: LOGIN_TIMEOUT_MS })
        .then(() => 'entrou'),
      page
        .getByText('Nova proposta')
        .waitFor({ state: 'visible', timeout: LOGIN_TIMEOUT_MS })
        .then(() => 'entrou'),
      page
        .getByText(TEXTO_DE_LOGIN_RECUSADO)
        .first()
        .waitFor({ state: 'visible', timeout: LOGIN_TIMEOUT_MS })
        .then(() => 'recusado'),
    ]);
    if (desfecho === 'recusado') {
      throw new FalhaDeLogin('o PAN recusou usuário ou senha', { recusado: true });
    }
  } catch (e) {
    if (e instanceof FalhaDeLogin) throw e;
    // Só a primeira linha: o detalhe do Playwright pode repetir o que foi digitado.
    const causa = (e.errors?.[0]?.message || e.message || '').split('\n')[0];
    throw new FalhaDeLogin(`login não concluiu (${causa})`);
  }
}

/** Navegador logado de UM banco. Cada banco tem o seu, com cookies separados. */
export function criarSessao({ login, viewport }) {
  let sessao = null;

  async function abrirSessao(tempos) {
    let inicio = Date.now();
    const browser = await chromium.launch({
      headless: true,
      args: ['--disable-blink-features=AutomationControlled'],
      // Num deploy a fila decide quando fechar; sem isso o Playwright mata o
      // navegador no SIGTERM, no meio da consulta em andamento.
      handleSIGTERM: false,
    });
    tempos.navegador = Date.now() - inicio;
    try {
      const context = await browser.newContext({ viewport });
      const page = await context.newPage();
      inicio = Date.now();
      await login(page);
      tempos.login = Date.now() - inicio;
      return { browser, page, criadaEm: Date.now(), usadaEm: Date.now(), ociosa: null };
    } catch (e) {
      browser.close().catch(() => {});
      throw e;
    }
  }

  function invalidarSessao() {
    const atual = sessao;
    sessao = null;
    if (!atual) return;
    clearTimeout(atual.ociosa);
    // Sem await: o close() também pode pendurar e não deve segurar a fila.
    atual.browser.close().catch(() => {});
  }

  function podeAproveitar() {
    if (!sessao || !sessao.browser.isConnected()) return false;
    const agora = Date.now();
    return agora - sessao.usadaEm < SESSAO_OCIOSA_MS && agora - sessao.criadaEm < SESSAO_MAXIMA_MS;
  }

  /**
   * Entrega uma página logada. Consulta isolada (a maioria) abre navegador e
   * login novos. Em rajada, reaproveita a mesma sessão: é mais rápido e faz
   * o banco receber um login, e não um por cliente.
   */
  async function comPaginaAutenticada(fn, tempos = {}) {
    const reaproveitada = podeAproveitar();
    if (!reaproveitada) {
      invalidarSessao();
      sessao = await abrirSessao(tempos);
    }
    const atual = sessao;
    clearTimeout(atual.ociosa);
    // Fechar o navegador faz as chamadas pendentes falharem, em vez de
    // deixar um Chromium vivo para sempre quando algo trava.
    const limite = setTimeout(() => atual.browser.close().catch(() => {}), SESSAO_TIMEOUT_MS);
    try {
      const resultado = await fn(atual.page, reaproveitada);
      atual.usadaEm = Date.now();
      return resultado;
    } catch (e) {
      // Tela em estado desconhecido: a próxima consulta começa do zero.
      if (sessao === atual) invalidarSessao();
      throw e;
    } finally {
      clearTimeout(limite);
      if (sessao === atual) {
        atual.ociosa = setTimeout(invalidarSessao, SESSAO_OCIOSA_MS);
        atual.ociosa.unref?.();
      }
    }
  }

  return { comPaginaAutenticada, invalidarSessao };
}

export const { comPaginaAutenticada, invalidarSessao } = criarSessao({
  login: fazerLogin,
  viewport: { width: 1366, height: 768 },
});
