# TRAXUP SaaS Imobiliário — documentação do sistema em produção

> Atualizado em 30/12/2026. Cópia também em [TRAXUP---IMOBILIARIA/docs/SAAS-IMOBILIARIO.md](https://github.com/DjonesErison/TRAXUP---IMOBILIARIA/blob/main/docs/SAAS-IMOBILIARIO.md).

Sistema SaaS de gestão de loteamentos, multiempresa e multifilial, com a identidade visual TRAXUP. Nasceu das regras de negócio do sistema financeiro **Vico** (lotes, vendas com entrada, mensais e intercaladas, baixas com juros e multa, inadimplência e comissões) e foi reescrito e ampliado como produto TRAXUP. **O Vico foi descontinuado em dezembro de 2026**: o TRAXUP é a única base.

---

## 1. Endereços

| Endereço | Para quem |
|---|---|
| `https://imob.traxup.com.br` | Equipe das imobiliárias (login com código da empresa + usuário + senha) |
| `https://imob.traxup.com.br/corretor` | Corretores (vê só as próprias vendas e clientes) |
| `https://imob.traxup.com.br/painel-cliente` | Clientes compradores (consulta, 2ª via de boleto, contrato) |
| `https://imob.traxup.com.br/painelgerencial` | Gestores da TRAXUP (clientes do SaaS, mensalidades, bloqueio) |

## 2. Clientes do SaaS

| Código | Cliente | Base | Empresas (filiais) |
|---|---|---|---|
| 1000 | Grupo Busca / LFT / Manoa (migrado do Vico) | `data/db.json` | Busca, LFT, Manoa |
| 1001 | Venezian | `data/clientes/1001/db.json` | VENEZIAN |

Cada cliente do SaaS tem base própria e separada. Novos clientes recebem o próximo código (1002, 1003…) pelo Painel Gerencial. Os usuários da base 1000 podem entrar com o código ou com o campo em branco.

## 3. Arquitetura

| Parte | Como é feito |
|---|---|
| Servidor | `server.js`, Node.js 18+ **sem dependências npm**: login, sessões, gravação dos dados, e-mail SMTP, Discord, API do Banco do Brasil, índices e cotações |
| Telas | JavaScript puro (sem framework) em `src/`, empacotado num único arquivo `public/index.html` por `scripts/build.mjs` |
| Painel Gerencial | `src/gestao.js` + `src/gestao.css` → `public/gestao.html` |
| Dados | Arquivos JSON: `data/db.json` (base 1000), `data/clientes/<código>/db.json` (demais), `data/controle.json` (Painel Gerencial) |
| Backups | Cópia diária automática de cada base (últimos 30 dias) e do controle em `data/backups-controle/`. A pasta `data/` **não vai para o GitHub** |
| Hospedagem | VPS Hostinger (Ubuntu), pasta `/opt/traxup/imobiliario`, serviço systemd `traxup-imob`, Nginx + HTTPS (Certbot) na frente da porta 3000 |

```
public/index.html     sistema completo (gerado pelo build)
public/gestao.html    Painel Gerencial (gerado)
src/core.js           regras: parcelas, juros, boleto FEBRABAN, OFX, reajuste
src/app.js            telas
src/actions.js        ações dos botões e formulários
src/vico.js           conversão do backup do Vico
src/portal.js         Painel do Cliente
src/mobile.css/.js    ajustes de celular
server.js             servidor
scripts/              instalação e scripts de manutenção (seção 7)
```

**Trava contra tela desatualizada:** o servidor recusa gravar um registro que outro usuário alterou depois que a tela foi carregada (evita um usuário apagar a alteração do outro).

## 4. Módulos e telas

| Tela | O que faz |
|---|---|
| **Painel** | Cards com as mesmas regras do Vico: recebidos acumulados, a receber, saldo vencido, saldo inadimplente, total em atraso (% sobre recebidos). Próximos 12 meses, receita projetada para 15 anos (IPCA + 7% a.a.), recebimentos por mês, situação dos lotes, resultados e comissões por empresa, ranking de maiores vencidos, devoluções de distrato. Filtro de período e empreendimento. Ícone (i) em cada card explica o cálculo. Cards arrastáveis e ocultáveis por usuário |
| **BI** | Painéis montados pelo usuário com medidas, agrupamentos e visuais (número, barras, linha, rosca, tabela, ranking); 3 painéis padrão; salvo por usuário |
| **Mapa de lotes** | Quadras por cor de situação ou sobre a planta do loteamento (enviar imagem e posicionar lotes); reservar, liberar e vender pelo mapa; excluir planta mantendo os lotes |
| **Lotes** | Cadastro individual, em série ou **importado de um Word (.docx)** com prévia por quadra; preço, custo e lucro previsto. A quadra só aparece quando o número do lote se repete no empreendimento |
| **Clientes** | Ficha completa para contrato; cônjuges dentro do cadastro do titular. **Clientes são do grupo**: aparecem em todas as empresas da base, com as empresas do cadastro e dos contratos abaixo do nome |
| **Vendas** | Entrada, mensais e intercaladas; código sequencial da venda; colunas de entrada, total mensal, intercalada e recebido; vendido por |
| **Contratos** | Contrato gerado a partir do modelo da empresa; assinatura pelo gov.br (liberar, receber PDF assinado, conferir) |
| **Contas a Receber** | Abas por situação, filtros por cliente, mês, ano e datas; baixa total ou parcial em duas etapas; editar parcela (tipo, vencimento, valor, motivo); parcela avulsa com quantidade e repetição mensal; estorno; reajuste em lote |
| **Assistente** | Chat para consultar parcelas e corrigir vencimentos (API do Claude). A IA só propõe: a tela mostra a prévia e o servidor grava depois do Confirmar, com cópia da base, histórico e Desfazer. Parcelas com pagamento nunca mudam; CPF/CNPJ digitados não saem do servidor. Só Administrador e Suporte (este, nas filiais liberadas), só nas bases de `ASSISTENTE_CLIENTES` (vazio = base padrão), com limite diário. Requer `ANTHROPIC_API_KEY` no `.env` |
| **Inadimplência** | Em atraso (parcelas vencidas) e inadimplente (marcado na venda); maior atraso; envio ao Discord |
| **Boletos** | Padrão FEBRABAN do BB (convênio de 7 dígitos, carteira 17), ficha de compensação, emissão em lote e registro na API de Cobrança v2 do BB com Pix; solicitações vindas do Painel do Cliente |
| **Conciliação bancária** | Importa OFX ou CSV, evita duplicados, sugere a parcela de cada crédito (nosso número, valor, nome, data), conciliação em massa e desfazer |
| **Comissões** | Por venda (% ou valor), parcelada seguindo as entradas do cliente, baixa por parcela com NF, situação liberada/paga, corrigir e excluir baixas com auditoria, suspensão |
| **Corretores** | CPF, CRECI, contato, % de comissão, meta, loteamentos liberados, acesso com login próprio; cadastro a partir das vendas e comissões |
| **Devoluções de distrato** | Valores a devolver ao cliente como contas a pagar, com parcelas e baixas |
| **Custo, venda e lucro** | Resultado por lote |
| **Mercado e índices** | Câmbio, bolsa e índices de reajuste (Banco Central, IBGE como reserva, PTAX, Binance, Mercado Bitcoin) |
| **Mensagens Discord** | Webhooks por canal, modelos prontos e salvos, histórico de envios |
| **Modelos de contrato** | Importa .docx/.txt/.html e troca os dados por variáveis (`{{cliente.nome}}`, `{{venda.valor_extenso}}`, `{{tabela_parcelas}}`…) |
| **Filiais / Configurações** | Dados da empresa, conta e convênio de boleto, juros e multa, modelo de termo de distrato por filial; e-mail de envio; backup completo e restauração |
| **Usuários** | Perfis Administrador, Gerente, Financeiro, Comercial, Corretor e Suporte (usa o Assistente e corrige contratos; não gerencia usuários, filiais nem backups, e não exclui vendas ou clientes), com acesso às filiais escolhidas; excluir (não deixa excluir a si mesmo nem o último administrador) |

Em todas as telas: exportar Excel (.xlsx real) e PDF, ordenar por coluna, tema claro/escuro, menu recolhível, versão para celular (tabelas viram cartões, menu por gesto). Valores sempre em reais por extenso (ex.: R$ 11.013.000,00), sem abreviar.

## 5. Regras de negócio

| Regra | Como funciona |
|---|---|
| **Juros e multa** | Configurados por filial. Juros pro rata com mês comercial de 30 dias, sem capitalização |
| **Baixa parcial** | Imputação do pagamento conforme o Código Civil, art. 354: primeiro multa e juros, depois o principal |
| **Reajuste** | Por número da parcela (da nº X até a nº Y). Índice do Banco Central (IPCA/INPC, com IBGE/SIDRA como reserva) + taxa ao ano (padrão 7%), cada acréscimo sobre a parcela anterior, acréscimo total calculado sobre a soma exata (igual à calculadora do BCB). Não altera o valor das intercaladas. No vencimento (mensal, intercalada ou entrada): novo dia, adiar ou refazer a sequência todo mês ou todo ano; parcela com pagamento parcial mantém a data. Prévia, histórico e desfazer |
| **Cessão de direitos** | Troca do comprador da venda com taxa de **2 salários mínimos** (parcela avulsa), termo assinado guardado, histórico nos dois clientes, desfazer |
| **Distrato** | Termo por filial com os limites de retenção da Lei 6.766/1979, art. 32-A. Opção **comum acordo**: 80% do pago volta ao cliente e 20% fica com a empresa (editável). A devolução vira contas a pagar. Desfazer distrato bloqueado se o lote foi revendido ou a devolução já foi paga |
| **Comissão** | Padrão 4% da venda, parcelada conforme as entradas do cliente |
| **Exclusões** | Venda, contrato e cliente só pelo Administrador, digitando EXCLUIR; o lote volta para a situação escolhida |
| **Multiempresa** | Lotes, vendas, parcelas e boletos pertencem a uma filial. Clientes são do grupo (aparecem em todas as filiais da base). O corretor só recebe do servidor os próprios dados |

## 6. Painel Gerencial (TRAXUP)

- Cadastro de clientes do SaaS: razão social, CNPJ com busca automática na Receita (BrasilAPI, com CNPJ.ws de reserva), responsável, filiais, administrador, implantação (à vista ou parcelada), mensalidade, dia de vencimento.
- Cria a base zerada do cliente em `data/clientes/<código>/`.
- Status: Ativo, Trial, Demonstração, Bloqueado, Cancelado. Bloqueado e Cancelado não entram e as sessões abertas caem na hora. Demonstração recebe dados fictícios e é restaurada todo dia às 3h.
- Mensalidades: geração do mês, cobranças avulsas e de implantação, baixa, reabertura e cancelamento.
- Primeiro gestor: `GESTAO_LOGIN` e `GESTAO_SENHA` no `.env`, ou `scripts/gestor.mjs`.

## 7. Operação no VPS

**Atualizar o sistema** (depois de cada mudança enviada ao GitHub):

```bash
cd /opt/traxup/imobiliario && sudo git pull origin main && sudo systemctl restart traxup-imob
```

Depois, recarregar a página com Ctrl+Shift+R.

**Scripts de manutenção** (em `/opt/traxup/imobiliario`). Os que alteram dados só mostram o plano; para gravar, pare o serviço e acrescente `--aplicar`. Todos salvam uma cópia da base antes de gravar.

| Script | Para que serve |
|---|---|
| `conferir-clientes-empresas.mjs` | Somente leitura. Confere, empresa por empresa, clientes sem empresa, vendas sem cliente, CPF repetido e clientes do Vico que faltam (`--sql backup.sql`). `--todas` inclui as bases dos clientes do SaaS |
| `diagnostico-cliente.mjs "NOME"` | Somente leitura. Mostra cadastros, contratos e parcelas de um cliente em todas as bases, inclusive contratos que citam o nome no histórico (cessão) |
| `redatar-parcelas.mjs` | Corrige vencimentos de uma faixa de parcelas: `--contrato BUSCA-I-14 --tipo Mensal --de 1 --ate 192 --inicio 2026-12-15`. Intercaladas anuais: `--tipo Intercalada --intervalo 12`. Parcelas pagas não mudam |
| `completar-parcelas.mjs` | Completa parcelas que faltaram na importação do Vico (`--so CONTRATO`, `--ajuste-na-ultima`, `--dia-fixo`, `--forcar`) |
| `import-vico.mjs` | Converte o backup `.sql` do Vico (histórico; o Vico foi descontinuado) |
| `usuario.mjs` | Cria administrador ou redefine senha: `--login admin --senha '...'` |
| `gestor.mjs` | Cria gestor do Painel Gerencial ou redefine senha |
| `install-vps.sh` | Instalação inicial (pasta, systemd, Nginx, HTTPS) |

Exemplo de gravação:

```bash
sudo systemctl stop traxup-imob
node scripts/redatar-parcelas.mjs --contrato BUSCA-I-14 --tipo Mensal --de 1 --ate 192 --inicio 2026-12-15 --aplicar
sudo systemctl start traxup-imob
```

**Desfazer uma correção:** cada script avisa onde salvou a cópia (ex.: `data/db.json.antes-redatar-...`). Para voltar: parar o serviço, copiar a cópia sobre `data/db.json` e iniciar.

**Backup manual:** no sistema, **Configurações → Baixar backup completo** (Administrador).

**Configuração (`.env`):** porta e host, `DATA_DIR`, duração da sessão, credenciais do BB (`BB_*`), SMTP de envio (`naoresponda@traxup.com.br`), `APP_URL`, `TENANT_PADRAO=1000`, gestor inicial. O `.env` nunca vai para o GitHub.

## 8. Segurança

- Senhas com PBKDF2-SHA256 (120 mil iterações); senhas do Painel do Cliente ficam só no servidor.
- "Esqueci minha senha" por e-mail: link de 1 hora, uso único, encerra as sessões abertas e não revela se o e-mail existe.
- Auditoria das ações dos usuários e histórico em cada venda.
- Dados dos clientes ficam só no VPS (pasta `data/` fora do Git).

## 9. Pendências conhecidas

1. **Boletos BB por cliente do SaaS:** as credenciais do BB no `.env` valem só para a base 1000. Os demais clientes precisam de gateway de cobrança (etapa 3).
2. **Planos:** o campo de plano/funcionalidades do Painel Gerencial ainda não limita as telas; todos os clientes têm todas as funcionalidades.
3. **Importação de novos clientes:** só existe importador do Vico e de lotes em Word; falta um importador genérico de planilha.
4. **Documentos legais:** faltam termos de uso, política de privacidade e adequação à LGPD para revenda.
5. **Cobrança das mensalidades:** lançada à mão no Painel Gerencial (sem boleto automático).
6. **Infraestrutura:** um único VPS; os backups ficam no próprio servidor. Recomenda-se cópia externa diária.
7. **Marca:** os portais mostram a marca TRAXUP (sem white-label por cliente).
8. **Portais de imóveis:** integração com OLX, Mercado Livre ou agregador ainda não feita.

## 10. Histórico de versões

| Data | Principais entregas |
|---|---|
| 10/11/2026 | v1.0 multifilial; instalação no VPS; importação do backup Vico; Painel com regras do Vico; tema escuro; exportação Excel/PDF; backup; Painel do Cliente; esqueci minha senha; Mercado e índices; assinatura gov.br |
| 11/11/2026 | Painel Gerencial e multiempresa por código do cliente |
| 13/11/2026 | Código numérico do cliente (1000, 1001…); juros e multa por filial; baixa parcial (CC art. 354); termo de distrato; Painel do Corretor e cadastro de corretores; reajuste em lote; cessão de direitos; BI; ordenação e cards organizáveis; ícones coloridos nas ações |
| 14/11/2026 | Celular (menu por gesto, cards em 2 colunas); menu recolhível no computador; (i) explicativo nos cards |
| 16/11/2026 | Busca de CNPJ no Painel Gerencial; .xlsx real; importar lotes de Word; excluir venda, cliente e usuário |
| 23–25/11/2026 | Tabelas em cartões no celular; comissões parceladas e corrigíveis; distrato em comum acordo e devoluções como contas a pagar; IBGE como reserva do IPCA/INPC; reajuste igual à calculadora do BCB |
| 27–30/11/2026 | Trava contra tela desatualizada; parcela avulsa em Contas a Receber; diagnóstico de cliente; completar parcelas do Vico |
| 04/12/2026 | Script de correção de vencimentos; opções do completar-parcelas |
| 09/12/2026 | Clientes do grupo aparecem nas três empresas (Busca, LFT, Manoa); cônjuges junto do titular; script de conferência por empresa |
| 16/12/2026 | `redatar-parcelas` com `--intervalo` (intercaladas anuais); correção das parcelas do contrato BUSCA-I-14; Vico descontinuado |
