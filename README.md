# TRAXUP Imobiliário

**Tecnologia que impulsiona negócios.** Sistema SaaS de gestão de loteamentos, multifilial, com a identidade visual TRAXUP.

Derivado das regras de negócio do sistema financeiro Vico (lotes, vendas com entrada / mensais / intercaladas, baixas com juros e multa, inadimplência por parcelas vencidas, comissões de 4%), reescrito como produto TRAXUP e ampliado. **O Vico foi descontinuado em dezembro de 2026**: o TRAXUP é a única base.

> **Documentação completa:** [docs/DOCUMENTACAO.md](docs/DOCUMENTACAO.md) — endereços, clientes do SaaS, telas, regras de negócio, scripts de manutenção, operação no VPS, pendências e histórico de versões.

**Em produção:** `https://imob.traxup.com.br` (equipe) · `/corretor` · `/painel-cliente` · `/painelgerencial`. Clientes do SaaS: **1000** (Busca, LFT, Manoa) e **1001** (Venezian).

## Módulos

| Área | O que faz |
|---|---|
| **Login e usuários** | Login com **código da empresa + usuário + senha**. Senhas com PBKDF2-SHA256 (120 mil iterações). Perfis Administrador, Gerente, Financeiro, Comercial, Corretor e Suporte (mesmo acesso do Administrador), cada um com acesso às filiais escolhidas. Excluir usuário (nunca a si mesmo nem o último administrador). Auditoria das ações. |
| **Multifiliais** | Cada filial tem seus empreendimentos, lotes, vendas, parcelas, conta e convênio do Banco do Brasil. **Os clientes são do grupo** e aparecem em todas as filiais da base. Botões de empresa no topo ("Todas" consolida). |
| **Painel e BI** | Cards com as regras do Vico (recebidos, a receber, vencido, inadimplente, % em atraso), próximos 12 meses, projeção de 15 anos (IPCA + 7% a.a.), gráficos e rankings; (i) explica cada card; cards arrastáveis por usuário. BI com painéis montados pelo usuário. |
| **Mapa de lotes** | Visão por quadras (cores por situação) e visão sobre a **planta** do loteamento (envie a imagem e posicione cada lote). Reservar, liberar e vender direto do mapa. |
| **Lotes** | Cadastro individual, em série (ex.: quadras A–F, 20 lotes cada) ou importado de um Word (.docx) com prévia; preço, custo e lucro previsto. |
| **Clientes** | Ficha completa para contrato (CPF, RG, estado civil, cônjuge, endereço). Cônjuges dentro do cadastro do titular. Abaixo do nome aparecem as empresas do cadastro e dos contratos. |
| **Vendas, Contratos** | Plano de pagamento com entrada, mensais e intercaladas (botão de condição padrão: 5% entrada, 30% intercaladas, restante mensal). Código sequencial da venda. Gera as parcelas, marca o lote como vendido, registra histórico. Assinatura pelo gov.br. |
| **Cessão de direitos** | Troca do comprador com taxa de 2 salários mínimos (parcela avulsa), termo assinado, histórico nos dois clientes e desfazer. |
| **Distrato** | Termo por filial (Lei 6.766/1979, art. 32-A), opção comum acordo (80% ao cliente, 20% retido, editável), devolução como contas a pagar (tela Devoluções de distrato) e desfazer com travas. |
| **Contas a Receber** | Baixa total ou parcial (imputação do CC art. 354) com multa e juros pro rata da filial, estorno, editar parcela, parcelas avulsas com repetição mensal, filtros por cliente e datas. Reajuste em lote por número da parcela (IPCA/INPC do BCB, IBGE de reserva, + taxa ao ano), com prévia e desfazer. |
| **Portais** | Ícone de link na barra de cima (no celular, no fim do menu): abre ou copia o endereço do Portal do Cliente e do Corretor e envia por WhatsApp ou e-mail, com código da empresa e login. Em "Salvar e enviar", a mensagem leva a senha inicial e um link que entra direto (7 dias, até o cliente criar a própria senha; o servidor guarda só o hash) |
| **Assistente** | Chat para consultar parcelas e corrigir vencimentos (API do Claude). A IA só propõe: a tela mostra a prévia e o servidor grava depois do Confirmar, com cópia da base, histórico e Desfazer. Parcelas com pagamento nunca mudam; CPF/CNPJ digitados não saem do servidor. Só Administrador e Suporte, só nas bases de `ASSISTENTE_CLIENTES` (vazio = base padrão), com limite diário. Requer `ANTHROPIC_API_KEY` no `.env` |
| **Inadimplência** | Em atraso (parcelas vencidas) e inadimplente (marcado manualmente na venda, como no Vico), maior atraso, envio da lista ao Discord. |
| **Boletos Banco do Brasil** | Nosso número, código de barras e linha digitável no padrão FEBRABAN do BB (convênio de 7 dígitos, carteira 17), ficha de compensação para impressão, emissão em lote do mês e **registro na API de Cobrança v2 do BB** (com PIX) pelo servidor. |
| **Conciliação bancária** | Importa extrato **OFX** (BB e demais bancos) ou CSV, evita lançamentos duplicados e sugere a parcela de cada crédito cruzando nosso número, valor, nome do cliente e data. Conciliação em massa das sugestões fortes; desfazer estorna a baixa. |
| **Comissões** | Comissão por venda (percentual ou valor), parcelada conforme as entradas do cliente, baixa por parcela com NF, corrigir/excluir baixas e saldo por corretor. |
| **Corretores** | Cadastro (CPF, CRECI, %, meta, loteamentos liberados), login próprio em `/corretor` e Painel do Corretor só com os dados dele. |
| **Mercado e índices** | Câmbio, bolsa e índices de reajuste com fontes de reserva. |
| **Mensagens Discord** | Canais por webhook, modelos prontos (resumo do dia, inadimplentes, vencimentos, lotes disponíveis, cobrança, nova venda), variáveis da venda, modelos salvos, divisão automática em mensagens de 2.000 caracteres e histórico de envios. |
| **Exportação e backup** | Excel (.xlsx real) e PDF em todas as telas; backup completo e restauração em Configurações. |
| **Modelos de contrato** | Importa o modelo da empresa (**.docx**, .txt ou .html), troca os dados fixos por variáveis (`{{cliente.nome}}`, `{{venda.valor_extenso}}`, `{{tabela_parcelas}}`…), gera o contrato preenchido da venda e baixa em Word. Valores por extenso automáticos. |

## Estrutura

```
public/index.html   sistema completo em um arquivo (gerado)
public/gestao.html  Painel Gerencial (gerado)
src/                código-fonte: styles.css, core.js (regras, boleto, OFX), app.js (telas), actions.js (ações),
                    vico.js (conversão do Vico), portal.js (Painel do Cliente), gestao.js, mobile.css/.js
server.js           servidor Node sem dependências: login, dados, Discord, API do BB, e-mail, índices
scripts/            build, instalação no VPS e scripts de manutenção (abaixo)
docs/               documentação completa
assets/             logo TRAXUP
```

O sistema escolhe sozinho onde guardar os dados:

1. **Servidor TRAXUP** (`node server.js`) — modo de produção. Dados em `data/db.json` com backup diário (30 dias), login validado no servidor, Discord e Banco do Brasil funcionando.
2. **Base compartilhada do Claude** — quando aberto como artefato no claude.ai. Bom para demonstração e uso interno; o login é verificado no navegador e não há Discord nem registro no BB (o navegador não pode chamar sites externos).
3. **Navegador** — abrindo o `index.html` direto; dados só naquele navegador.

## Instalação no VPS (Hostinger, Ubuntu)

```bash
# 1. Node 20
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - && sudo apt install -y nodejs

# 2. Código
sudo mkdir -p /opt/traxup && sudo chown $USER /opt/traxup
git clone https://github.com/DjonesErison/TRAXUP-SAAS-Imobiliario.git /opt/traxup/imobiliario
cd /opt/traxup/imobiliario && cp .env.example .env && nano .env

# 3. Teste
node server.js     # abra http://IP_DO_VPS:3000 (com HOST=0.0.0.0) e faça o primeiro acesso
```

Serviço permanente (`/etc/systemd/system/traxup-imob.service`):

```ini
[Unit]
Description=TRAXUP Imobiliario
After=network.target
[Service]
WorkingDirectory=/opt/traxup/imobiliario
ExecStart=/usr/bin/node server.js
Restart=always
User=www-data
Environment=NODE_ENV=production
[Install]
WantedBy=multi-user.target
```

```bash
sudo chown -R www-data /opt/traxup/imobiliario/data 2>/dev/null; sudo systemctl enable --now traxup-imob
```

Nginx + HTTPS (troque o domínio):

```nginx
server {
  server_name imob.traxup.com.br;
  client_max_body_size 10m;
  location / { proxy_pass http://127.0.0.1:3000; proxy_set_header Host $host; proxy_set_header X-Forwarded-For $remote_addr; }
}
```

```bash
sudo certbot --nginx -d imob.traxup.com.br
```

Atualizar: `cd /opt/traxup/imobiliario && sudo git pull origin main && sudo systemctl restart traxup-imob` e recarregar a página com Ctrl+Shift+R. Se editar `src/`, rode `npm run build` antes de enviar.

## App do administrador — TRAXUP Imob (celular)

Endereço `/app` (ex.: `https://imob.traxup.com.br/app`): Painel, Clientes, Cobrança e Lotes, **somente consulta**, com modo claro/escuro. Usa o mesmo código da empresa, login e senha do sistema; corretores não entram. Para instalar: no Android (Chrome), menu ⋮ → "Instalar app"; no iPhone (Safari), Compartilhar → "Adicionar à Tela de Início". Fonte em `src/pwa.js` e `src/pwa.css` (depois de editar, `npm run build`).

**Notificações:** o usuário toca em "Ativar notificações" no fim do Painel. Precisa do app instalado pelo Chrome (Android) ou pelo Safari (iPhone, iOS 16.4+); o APK não recebe. Avisos: pagamento recebido, ações no painel do cliente, parcelas que venceram sem pagamento e resumos às 08:00 e 18:00 (horário de Recife), sempre só das empresas do usuário. O servidor cria `vapid.json` e `push.json` em `DATA_DIR` (não apague `vapid.json`, senão todos precisam ativar de novo).

## Scripts de manutenção

Rodar em `/opt/traxup/imobiliario`. Os que alteram dados só mostram o plano; para gravar, pare o serviço (`sudo systemctl stop traxup-imob`), acrescente `--aplicar` e inicie de novo. Todos salvam uma cópia da base antes de gravar.

| Script | Uso |
|---|---|
| `conferir-clientes-empresas.mjs` | Somente leitura: clientes sem empresa, vendas sem cliente, CPF repetido, clientes do Vico que faltam (`--sql`); `--todas` inclui os clientes do SaaS |
| `diagnostico-cliente.mjs "NOME"` | Somente leitura: cadastros, contratos e parcelas de um cliente em todas as bases |
| `redatar-parcelas.mjs` | Corrige vencimentos: `--contrato BUSCA-I-14 --tipo Mensal --de 1 --ate 192 --inicio 2026-12-15`; intercaladas anuais com `--intervalo 12` |
| `completar-parcelas.mjs` | Completa parcelas que faltaram na importação do Vico |
| `import-vico.mjs` | Converte o backup `.sql` do Vico (histórico) |
| `usuario.mjs` / `gestor.mjs` | Cria administrador / gestor do Painel Gerencial ou redefine senha |

## Banco do Brasil

1. Em **developers.bb.com.br**, crie a aplicação e habilite a **API Cobrança** (comece em homologação).
2. Copie `client_id`, `client_secret` e `developer_application_key` para o `.env` (`BB_AMBIENTE=sandbox`).
3. No sistema, em **Filiais**, informe agência, conta, **convênio de 7 dígitos**, carteira (17) e variação (ex.: 35), multa e juros.
4. Emita um boleto e clique **Registrar no BB**. Confira o retorno em homologação antes de passar para `BB_AMBIENTE=producao` (o BB pode exigir certificado digital: `BB_CERT_PFX`).
5. Para conciliar, exporte o extrato no formato **OFX (Money)** e importe em **Conciliação bancária**.

> Os campos enviados seguem a API de Cobrança v2 (`POST /cobrancas/v2/boletos`). Valide com o seu gerente/consultor BB as regras do seu convênio (variação, modalidade, juros e multa) no ambiente de homologação.

## Discord

No canal: **Configurações → Integrações → Webhooks → Novo webhook → Copiar URL**. Cole em **Mensagens Discord → Adicionar**. O envio sai pelo servidor.

## Desenvolvimento

```bash
npm run build   # gera public/index.html
npm start       # servidor em http://localhost:3000
```

Sem dependências npm. Leitura de .docx carrega o JSZip do cdnjs sob demanda.

## Observações

- O modelo de contrato incluído é uma **base** para adaptação; revise com o jurídico da empresa.
- No modo artefato, quem tem acesso ao artefato pode ler os registros da base (inclusive o hash das senhas). Para clientes e dados reais, use o servidor TRAXUP.

## Painel do cliente

Endereço: `https://imob.traxup.com.br/painel-cliente` (mesmo servidor, sem configuração extra de DNS).

- A equipe (Administrador, Gerente, Financeiro) libera o acesso em **Clientes → Painel**: e-mail, senha inicial e bloqueio.
- O cliente vê, somente para consulta, seus contratos, parcelas, 2ª via de boletos registrados ou liberados, o contrato gerado e o extrato. Pode solicitar boleto (aparece em **Boletos → Solicitações do painel do cliente**).
- As senhas dos clientes ficam apenas no servidor (`data/db.json`, campo `portal`, com PBKDF2) e nunca são enviadas para o sistema da equipe.

## Esqueci minha senha (e-mail)

O servidor envia o link de redefinição por SMTP (sem dependências). Configure no `.env`:

```
APP_URL=https://imob.traxup.com.br
SMTP_HOST=smtp.hostinger.com
SMTP_PORT=465
SMTP_USER=naoresponda@traxup.com.br
SMTP_PASS=senha-da-caixa
SMTP_FROM=naoresponda@traxup.com.br
SMTP_NOME=TRAXUP Imobiliário
```

O link vale 1 hora, é de uso único e encerra as sessões abertas. A tela não revela se o e-mail existe. Teste em **Configurações → E-mail de envio**.

## Painel Gerencial (multiempresa)

Endereço: `https://imob.traxup.com.br/painelgerencial` — acesso só para os gestores da TRAXUP.

- **Clientes do SaaS**: razão social, CNPJ, responsável, contato, filiais, administrador, valor de implantação (à vista ou parcelado), mensalidade, dia de vencimento e início do contrato.
- **Código do cliente**: cada cliente recebe um código numérico sequencial (a base atual é `1000`; os novos clientes recebem `1001`, `1002`… automaticamente). Na tela de login do sistema e da Área do Cliente o usuário informa **código da empresa + login + senha**.
- **Base separada por cliente**: ao cadastrar, o painel cria a base zerada do cliente em `data/clientes/<codigo>/` (com backups e contratos próprios), as filiais e o administrador.
- **Base que já existia**: continua em `data/db.json`, sem mudança, como o cliente `TENANT_PADRAO` (padrão `1000`). Os usuários dela entram com esse código **ou com o campo em branco**. Se o código da base mudar (ex.: de `principal` para `1000`), o painel migra o cadastro sozinho e o código antigo continua aceito no login.
- **Status**: Ativo, Trial, Demonstração, Bloqueado e Cancelado. Bloqueado e Cancelado não entram (as sessões abertas são encerradas na hora).
- **Demonstração (vendas)**: cliente com status Demonstração recebe dados fictícios no primeiro acesso, mostra a faixa "Ambiente de demonstração" e é restaurado todo dia às 3h (ou pelo botão no painel).
- **Mensalidades**: gera as mensalidades do mês para os clientes ativos, cobranças avulsas e de implantação, baixa, reabertura e cancelamento. Receita recorrente, recebido no mês, a receber e em atraso na visão geral.
- **Registro de boletos no BB**: as credenciais do `.env` valem só para o cliente padrão. Para os demais, o registro automático fica para a próxima etapa (gateway de cobrança).

Primeiro gestor: preencha `GESTAO_LOGIN` e `GESTAO_SENHA` (mín. 8) no `.env` e reinicie (`sudo systemctl restart traxup-imob`); depois apague a senha do `.env`. Ou, com o serviço parado: `sudo -u traxup node scripts/gestor.mjs --login seu.login --senha 'SenhaForte123'`.

Dados do painel: `data/controle.json` (backup diário em `data/backups-controle/`).
