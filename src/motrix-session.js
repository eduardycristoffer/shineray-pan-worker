import { criarSessao, FalhaDeLogin } from './browser-session.js';

export const MOTRIX_BASE_URL = process.env.MOTRIX_BASE_URL || 'https://motrix.joinbank.com.br';
const LOGIN_TIMEOUT_MS = Number(process.env.LOGIN_TIMEOUT_MS || 30000);

const TEXTO_DE_LOGIN_RECUSADO = /(inv[áa]lid|incorret|bloquead|n[ãa]o encontrad|n[ãa]o autorizad)/i;

/** O Motrix só entra em ação depois que a credencial for cadastrada. */
export function motrixLigado() {
  return Boolean(process.env.MOTRIX_USERNAME && process.env.MOTRIX_PASSWORD);
}

async function fazerLoginMotrix(page) {
  try {
    await page.goto(`${MOTRIX_BASE_URL}/sign-in`, { waitUntil: 'domcontentloaded' });
    await page.locator('#accessId').fill(process.env.MOTRIX_USERNAME);
    await page.locator('#password').fill(process.env.MOTRIX_PASSWORD);
    await page.getByRole('button', { name: 'Login', exact: true }).click();

    const desfecho = await Promise.any([
      page
        .waitForURL((url) => !url.pathname.includes('/sign-in'), { timeout: LOGIN_TIMEOUT_MS })
        .then(() => 'entrou'),
      page
        .locator('mat-snack-bar-container, [role="alert"], mat-error')
        .filter({ hasText: TEXTO_DE_LOGIN_RECUSADO })
        .first()
        .waitFor({ state: 'visible', timeout: LOGIN_TIMEOUT_MS })
        .then(() => 'recusado'),
    ]);
    if (desfecho === 'recusado') {
      throw new FalhaDeLogin('o Motrix recusou usuário ou senha', { recusado: true });
    }
  } catch (e) {
    if (e instanceof FalhaDeLogin) throw e;
    // Só a primeira linha: o detalhe do Playwright pode repetir o que foi digitado.
    const causa = (e.errors?.[0]?.message || e.message || '').split('\n')[0];
    throw new FalhaDeLogin(`login no Motrix não concluiu (${causa})`);
  }
}

// Em telas estreitas o portal esconde o menu e muda o layout.
export const sessaoMotrix = criarSessao({
  login: fazerLoginMotrix,
  viewport: { width: 1440, height: 900 },
});
