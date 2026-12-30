# shineray-pan-worker

Worker Playwright que loga no go!PAN (`veiculos.bancopan.com.br`), preenche o
CPF de um lead da Shineray e classifica o resultado (`pre_aprovado`,
`reprovado` ou `erro`).

## Arquitetura

Este projeto usa **Lovable Cloud**, que não expõe a `service_role key` do
Supabase pra fora. Por isso o worker não fala com o banco diretamente — ele
devolve o resultado pra um endpoint do próprio Lovable
(`LOVABLE_CALLBACK_URL`), que já tem acesso privilegiado internamente
(`supabaseAdmin`) e grava por lá.

```
Landing page (Lovable)
  → cria linha em shineray_consultas_cpf (status: pendente)
  → POST /consulta-cpf no worker (Railway), com { consulta_id, cpf }
      → worker loga no go!PAN, preenche o CPF, classifica o resultado
      → worker faz POST de volta pro LOVABLE_CALLBACK_URL
          → Lovable atualiza a linha via supabaseAdmin
```

O mesmo `WORKER_SECRET` autentica os dois sentidos da comunicação.

## Pedido e retorno

`POST /consulta-cpf` recebe `consulta_id`, `cpf`, `telefone`, `valor_venda`,
`valor_entrada`, os campos `pan_*` da moto e, opcionalmente, `entrada_maxima`,
`passo_entrada` e `max_tentativas` (padrão 3, máximo 5).

Quando o PAN não aprova na simulação, o robô sobe a entrada e tenta de novo até
`entrada_maxima`. Sem esse campo há uma única tentativa, exceto quando
`valor_entrada` é 0: aí o robô testa 0, R$ 2.000 e R$ 4.000. O preço nunca muda.

O retorno leva `status`, `motivo` e um objeto `resultado` opcional (parcelas,
seguros, entrada e o registro das tentativas). `reprovado` só sai quando o banco
recusa; falha técnica ou aviso desconhecido sai como `erro`.

A `entrada` do resultado não é a digitada: é o preço menos o valor liberado pelo
banco ("Financiado" no card da oferta), nunca negativa. Zero é "sem entrada".
Vem `null` quando o valor liberado não pôde ser lido, e aí não se promete nada.

## Motrix (segundo banco)

O mesmo pedido roda no PAN e no Motrix ao mesmo tempo, cada um com navegador,
login, fila e pausa próprios. O Motrix só entra com `MOTRIX_USERNAME` e
`MOTRIX_PASSWORD` cadastrados e quando o pedido traz `motrix_modelo` e
`motrix_versao` (opcionais: `motrix_marca`, padrão SHINERAY, e
`motrix_ano_modelo`, padrão o ano do PAN). A resposta 202 diz em `bancos` quem
foi acionado.

O Motrix não financia acima do "Valor de mercado" que mostra na tela, e responde
"Não há oferta de crédito" mesmo para cliente aprovado. Por isso a entrada parte
de preço menos valor de mercado, quando a pedida é menor. O robô para no passo 2
do portal e nunca confirma proposta.

O retorno vai para `MOTRIX_CALLBACK_URL`, com `banco: "motrix"`.

`npm test` roda os dois bancos contra portais falsos, sem rede.

## Fila, sessão e tempos

- Uma consulta por vez em cada banco, na ordem de chegada, porque a conta é uma só.
- Consultas em sequência reaproveitam o mesmo login (parado há menos de
  `SESSAO_OCIOSA_MS`, 10 min, e com menos de `SESSAO_MAXIMA_MS`, 30 min).
  `SESSAO_OCIOSA_MS=0` volta a um login por consulta.
- Senha recusada pausa o login por 60 min; duas falhas seguidas, por 15 min.
  Na pausa, os pedidos voltam como `erro` sem abrir o navegador. O log mostra
  `ATENÇÃO`.
- A resposta 202 traz `posicao_na_fila` e `estimativa_s`. O `/health` mostra a
  fila e os tempos das últimas 50 consultas. O log `[tempo]` detalha cada etapa.
- A fila fica na memória (o CPF não vai para o disco). Num deploy, a consulta
  em andamento tem até 20 s e as que esperam voltam como `erro`. No Railway,
  `RAILWAY_DEPLOYMENT_DRAINING_SECONDS=30` dá esse tempo.

## Rodar local

```bash
npm install
npx playwright install --with-deps chromium
cp .env.example .env   # preencher os valores
npm start
```

Testar:

```bash
curl -X POST http://localhost:3000/consulta-cpf \
  -H "Authorization: Bearer SEU_WORKER_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"consulta_id":"<uuid da linha>","cpf":"00000000000"}'
```

A resposta HTTP volta na hora (202). O resultado chega no Lovable alguns
segundos depois, via callback.

## Deploy no Railway

1. Repositório: `eduardycristoffer/shineray-pan-worker` (já conectado).
2. Em **Variables** no Railway, preencher:
   - `PAN_USERNAME`, `PAN_PASSWORD`
   - `MOTRIX_USERNAME`, `MOTRIX_PASSWORD`, `MOTRIX_CALLBACK_URL`
   - `LOVABLE_CALLBACK_URL` (endpoint que o Lovable vai criar)
   - `WORKER_SECRET`
3. Gerar domínio público (Settings → Networking → Generate Domain) e usar
   essa URL no lado do Lovable, pra ele saber pra onde mandar `{ consulta_id,
   cpf }`.

## sql/schema.sql

Guardado como referência da estrutura da tabela `shineray_consultas_cpf`.
Como o Supabase deste projeto é gerenciado pelo Lovable Cloud, o jeito certo
de criar/alterar a tabela é pedindo pro próprio Lovable (ele roda a migração
internamente) — não dá pra rodar esse SQL manualmente sem acesso ao painel.

## O que ainda precisa ser confirmado no portal real

- Texto exato do botão de categoria (`Moto`) — `PAN_CATEGORIA` no `.env`
  controla isso.
- Se "Financiamento" já vem selecionado por padrão, o clique extra em
  `abrirNovaProposta` é só uma garantia e não deve causar problema.
- O seletor de modal (`[role="dialog"], [aria-modal="true"], .modal,
  .pan-mahoe-modal`) é genérico — se o modal real do go!PAN usar outra
  classe, ajustar em `src/pan-worker.js`.

## Segurança

- CPF nunca aparece completo nos logs (`maskCpf`).
- Credenciais do PAN só existem como variável de ambiente, nunca no código.
- O endpoint `/consulta-cpf` exige `Authorization: Bearer <WORKER_SECRET>`.
- O worker nunca guarda nem vê a `service_role key` do Supabase — quem grava
  no banco é sempre o Lovable, do lado dele.
