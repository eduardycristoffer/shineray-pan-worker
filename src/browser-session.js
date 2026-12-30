import { chromium } from 'playwright';

const PAN_LOGIN_URL = process.env.PAN_LOGIN_URL || 'https://veiculos.bancopan.com.br/login';
const PAN_USERNAME = process.env.PAN_USERNAME;
const PAN_PASSWORD = process.env.PAN_PASSWORD;
const SESSAO_TIMEOUT_MS = Number(process.env.SESSAO_TIMEOUT_MS || 230000);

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

async function fazerLogin(page) {
  await page.goto(PAN_LOGIN_URL, { waitUntil: 'domcontentloaded' });
  await fecharBannerCookies(page);

  await page.locator('#login').fill(PAN_USERNAME);

  // O campo de senha vem com readonly no load e libera no foco (proteção
  // contra autofill). Clicar antes de digitar garante que o estado muda.
  const senhaInput = page.locator('#password');
  await senhaInput.click();
  await senhaInput.pressSequentially(PAN_PASSWORD, { delay: 30 });

  await page.getByRole('button', { name: 'Entrar' }).click();

  // Espera sair da tela de login (troca de URL ou menu "Nova proposta" visível).
  await Promise.race([
    page.waitForURL((url) => !url.pathname.includes('/login'), { timeout: 30000 }),
    page.getByText('Nova proposta').waitFor({ state: 'visible', timeout: 30000 }),
  ]);
}

/**
 * Login NOVO e ISOLADO a cada chamada — cada consulta abre seu próprio
 * navegador, loga do zero e fecha tudo no final.
 *
 * Por quê voltamos a isso: mantínhamos uma sessão única reaproveitada
 * entre consultas, mas na prática os leads chegam espaçados por horas —
 * a sessão do banco expira nesse intervalo de qualquer forma, e o
 * ciclo de "detectar expirado -> logar de novo" se mostrou frágil (o
 * próprio re-login às vezes falha). Login por consulta é mais simples e
 * foi o que funcionou de forma confiável nos testes. A fila com
 * espaçamento aleatório entre consultas (queue.js) já cobre a
 * preocupação de "parecer robô" em caso de rajada de leads — não
 * depende de manter uma sessão viva pra isso.
 */
export async function comPaginaAutenticada(fn) {
  const browser = await chromium.launch({
    headless: true,
    args: ['--disable-blink-features=AutomationControlled'],
  });
  // Fechar o navegador faz as chamadas pendentes falharem, em vez de
  // deixar um Chromium vivo para sempre quando algo trava.
  const limite = setTimeout(() => browser.close().catch(() => {}), SESSAO_TIMEOUT_MS);
  try {
    const context = await browser.newContext({
      viewport: { width: 1366, height: 768 },
    });
    const page = await context.newPage();
    await fazerLogin(page);
    return await fn(page);
  } finally {
    clearTimeout(limite);
    // Sem await: o close() também pode pendurar e não deve segurar a fila.
    browser.close().catch(() => {});
  }
}

/**
 * Mantido por compatibilidade com o retry de "sessão expirou" em
 * pan-worker.js — agora é um no-op, já que cada consulta já começa com
 * login novo e isolado (não há sessão persistente pra invalidar).
 */
export function invalidarSessao() {}
