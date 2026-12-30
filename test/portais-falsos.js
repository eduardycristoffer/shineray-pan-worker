import express from 'express';

/** Imita só o que o robô toca no portal do Motrix (nomes conferidos em 30/12/2026). */
const PAGINA_MOTRIX = `<!doctype html><meta charset="utf-8"><body><script>
const MERCADO = 12476;
const el = (h) => { const d = document.createElement('div'); d.innerHTML = h; return d.firstElementChild; };
const num = (v) => Number(v.replace(/[^\\d,]/g, '').replace(',', '.'));
const brl = (v) => v.toLocaleString('pt-BR', { minimumFractionDigits: 2 });
const anotar = (o) => fetch('/anotar', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(o) });
function aviso(t) {
  document.querySelector('mat-snack-bar-container')?.remove();
  const a = el('<mat-snack-bar-container style="display:block">' + t + '<button>Ok</button></mat-snack-bar-container>');
  a.querySelector('button').onclick = () => a.remove();
  document.body.append(a); setTimeout(() => a.remove(), 1500);
}
if (location.pathname === '/sign-in') {
  document.body.append(el('<form><input id="accessId"><input id="password" type="password"><button>Login</button></form>'));
  document.forms[0].onsubmit = (e) => {
    e.preventDefault(); anotar({ login: 1 });
    if (password.value !== 'certa') return aviso('Usuário ou senha inválidos');
    document.cookie = 'ok=1;path=/'; location.href = '/';
  };
} else if (!document.cookie.includes('ok=1') && location.pathname !== '/') {
  location.href = '/sign-in';
} else if (location.pathname.includes('vehicle-financing')) {
  document.body.append(el('<div id="p1"><input name="identity"><button>Validar CPF</button><p></p></div>'));
  const p1 = document.querySelector('#p1');
  p1.querySelector('button').onclick = () => setTimeout(() => {
    const cpf = p1.querySelector('[name=identity]').value;
    if (cpf.startsWith('9')) return p1.querySelector('p').textContent = 'Cliente não elegível';
    p1.querySelector('p').textContent = 'Cliente elegível a simulação';
    p1.append(el('<input name="phone">')); const b = el('<button>Próximo</button>'); p1.append(b);
    b.onclick = () => { p1.remove(); passo2(cpf); };
  }, 200);
}
const LISTAS = [['vehicleCondition', ['Novo', 'Usado']], ['vehicleBrand', ['SHINERAY', 'SBM']], ['vehicleModel', ['JET', 'NEW JET']], ['vehicleVersion', ['50', '125', '125 SS']], ['vehicleModelYear', ['2027', '2026']]];
function passo2(cpf) {
  const abre = el('<button>Adicionar Simulação</button>');
  const prox = el('<button>Próximo</button>'); prox.onclick = () => anotar({ proibido: 'Próximo' });
  document.body.append(abre, prox);
  const abrir = () => {
    const d = el('<mat-dialog-container style="display:block"></mat-dialog-container>');
    const selects = LISTAS.map(([nome, ops], i) => {
      const s = el('<mat-select style="display:inline-block;width:90px;height:20px" name="' + nome + '" aria-disabled="' + (i > 1) + '">' + (i ? '' : 'Novo') + '</mat-select>');
      s.onclick = () => {
        if (s.getAttribute('aria-disabled') === 'true') return;
        // Como no portal: liberada antes de as opções chegarem, o clique não abre nada.
        if (i) { s.liberada ??= Date.now(); if (Date.now() - s.liberada < 300) return; }
        const painel = el('<div role="listbox">' + ops.map((o) => '<div role="option">' + o + '</div>').join('') + '</div>');
        painel.onclick = (e) => { s.textContent = e.target.textContent; painel.remove(); setTimeout(() => {
          selects[i + 1]?.setAttribute('aria-disabled', 'false');
          if (nome === 'vehicleModelYear') { d.querySelector('small').textContent = 'Valor de mercado: R$ ' + brl(MERCADO); d.querySelector('[name=baseValue]').value = brl(MERCADO); }
        }, 100); };
        document.body.append(painel);
      };
      d.append(s); return s;
    });
    d.append(el('<div><input name="downPaymentValue" value="0,00"><input name="baseValue" value="0,00"><small></small><button>Simular</button></div>'));
    const limpar = () => { d.querySelector('table')?.remove(); d.querySelector('.conf')?.remove(); };
    d.oninput = limpar;
    d.querySelector('button').onclick = () => {
      const venda = num(d.querySelector('[name=baseValue]').value), entrada = num(d.querySelector('[name=downPaymentValue]').value);
      anotar({ venda, entrada, moto: selects.map((s) => s.textContent).join('|') });
      setTimeout(() => {
        const liberado = venda - entrada;
        if (cpf.startsWith('8') || liberado > MERCADO) return aviso('Não há oferta de crédito disponível para este cliente.');
        d.append(el('<table><tbody>' + [[48, 695.08], [36, 743.58], [24, 920.75]].map(([p, v]) => '<tr><td>o</td><td>' + p + 'x</td><td>R$ ' + brl(v) + '</td><td>R$ ' + brl(liberado) + '</td></tr>').join('') + '</tbody></table>'));
        const c = el('<button class="conf">Confirmar</button>'); c.onclick = () => anotar({ proibido: 'Confirmar' }); d.append(c);
      }, 300);
    };
    document.body.append(d);
  };
  abre.onclick = abrir;
  if (!cpf.startsWith('1')) setTimeout(abrir, 300);
}
</script></body>`;

/** PAN mínimo: login lento e recusa na pré-análise. */
const PAGINA_PAN = `<!doctype html><meta charset="utf-8"><body><script>
if (location.pathname === '/login') {
  document.body.innerHTML = '<input id="login"><input id="password" type="password"><button>Entrar</button>';
  document.querySelector('button').onclick = () => setTimeout(() => (location.href = '/inicio'), 6000);
} else {
  document.body.innerHTML = '<aside><span>Nova proposta</span></aside><input aria-controls="listbox-cpf">';
  document.querySelector('input').oninput = (e) => { if (e.target.value.length === 11) document.body.insertAdjacentHTML('beforeend', '<div class="pan-mahoe-modal__container">CPF não elegível para financiamento</div>'); };
}
</script></body>`;

function abrir(app) {
  return new Promise((ok) => {
    const servidor = app.listen(0, '127.0.0.1', () => ok({ servidor, url: `http://127.0.0.1:${servidor.address().port}` }));
  });
}

export async function portalMotrix() {
  const anotacoes = [];
  const app = express();
  app.use(express.json());
  app.post('/anotar', (req, res) => { anotacoes.push(req.body); res.end(); });
  app.get('*', (_req, res) => res.type('html').send(PAGINA_MOTRIX));
  return { ...(await abrir(app)), anotacoes };
}

export function portalPan() {
  const app = express();
  app.get('*', (_req, res) => res.type('html').send(PAGINA_PAN));
  return abrir(app);
}

/** Recebe os retornos no lugar do Lovable. */
export async function lovable() {
  const recebidos = [];
  const app = express();
  app.use(express.json());
  app.post('*', (req, res) => { recebidos.push({ caminho: req.path, ...req.body }); res.end(); });
  const esperar = async (filtro, ms = 60000) => {
    const fim = Date.now() + ms;
    while (Date.now() < fim) {
      const achado = recebidos.find(filtro);
      if (achado) return achado;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`retorno não chegou: ${JSON.stringify(recebidos)}`);
  };
  return { ...(await abrir(app)), recebidos, esperar };
}
