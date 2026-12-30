#!/usr/bin/env node
/*
 * TRAXUP Imobiliário — servidor (Node.js 18+, sem dependências).
 * Serve o sistema (public/index.html), guarda os dados em data/db.json,
 * autentica usuários, envia mensagens ao Discord e registra boletos na API de Cobrança do Banco do Brasil.
 *
 *   cp .env.example .env   (edite)   →   node server.js
 */
'use strict';
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const tls = require('node:tls');

/* ---------- configuração (.env) ---------- */
const ROOT = __dirname;
(function loadEnv() { const f = path.join(ROOT, '.env'); if (!fs.existsSync(f)) return; for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) { const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/); if (!m || m[1] in process.env) continue; let v = m[2].trim(); if (/^["']/.test(v)) v = v.replace(/^(["'])(.*?)\1.*$/, '$2'); else v = v.replace(/\s+#.*$/, '').trim(); process.env[m[1]] = v; } })();
const PORT = +process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = path.resolve(ROOT, process.env.DATA_DIR || 'data');
const SESSION_HOURS = +process.env.SESSION_HOURS || 12;
const BB = {
  ambiente: (process.env.BB_AMBIENTE || 'sandbox').toLowerCase(),
  clientId: process.env.BB_CLIENT_ID || '', clientSecret: process.env.BB_CLIENT_SECRET || '', appKey: process.env.BB_DEV_APP_KEY || '',
  pfx: process.env.BB_CERT_PFX || '', pfxPass: process.env.BB_CERT_PASS || ''
};
BB.oauth = BB.ambiente === 'producao' ? 'https://oauth.bb.com.br/oauth/token' : 'https://oauth.sandbox.bb.com.br/oauth/token';
BB.api = BB.ambiente === 'producao' ? 'https://api.bb.com.br/cobrancas/v2' : 'https://api.hm.bb.com.br/cobrancas/v2';
const COLS = ['filiais', 'usuarios', 'empreendimentos', 'lotes', 'clientes', 'vendas', 'boletos', 'extratos', 'webhooks', 'modelos', 'config', 'plantas', 'logs', 'solicitacoes', 'notificacoes', 'assinaturas', 'corretores'];
const ADMIN_ONLY = new Set(['usuarios', 'filiais']);
const ehAdmin = u => ['Administrador', 'Suporte'].includes(u?.perfil); // Suporte tem o mesmo acesso do Administrador
const criarAssistente = require('./assistente.js');
const { criarPush } = require('./push');

/* ---------- bases por cliente (multiempresa) ----------
 * Cada cliente da TRAXUP tem um código (ex.: "busca") e uma base própria:
 *   - cliente padrão (TENANT_PADRAO): continua em DATA_DIR/db.json — a base que já existia, sem mover nada
 *   - demais clientes: DATA_DIR/clientes/<codigo>/db.json (com backups/ e contratos/ próprios)
 * A requisição roda "dentro" da base do cliente (AsyncLocalStorage); `db` sempre aponta para ela. */
const { AsyncLocalStorage } = require('node:async_hooks');
const ALS = new AsyncLocalStorage();
const TENANT_PADRAO = String(process.env.TENANT_PADRAO || '1000').trim().toLowerCase();
const CODIGO_NUM_RE = /^\d{4,8}$/; // clientes novos recebem código numérico sequencial (1001, 1002…)
const CODIGO_RE = /^[a-z0-9]{2,20}$/;
fs.mkdirSync(DATA_DIR, { recursive: true });
const tenants = new Map();
function dirDoTenant(codigo) { return codigo === TENANT_PADRAO ? DATA_DIR : path.join(DATA_DIR, 'clientes', codigo); }
function normalizarBase(b) { for (const c of COLS) b[c] ||= {}; b.portal ||= {}; b.resets ||= {}; numerarVendas(b); return b; }
// código da venda: número sequencial sem zeros à esquerda (1, 2, 3…), dado na ordem da data da venda e nunca reaproveitado
const maxCodigoVenda = b => Math.max(0, +b.codVendaUlt || 0, ...Object.values(b.vendas || {}).map(v => +v.codigo || 0));
function numerarVendas(b) {
  const sem = Object.values(b.vendas || {}).filter(v => !/^\d+$/.test(String(v.codigo || ''))); if (!sem.length) return;
  let n = maxCodigoVenda(b); sem.sort((x, y) => (x.data || '').localeCompare(y.data || '') || String(x.numero || '').localeCompare(String(y.numero || ''), 'pt-BR', { numeric: true }) || String(x.id).localeCompare(String(y.id)));
  for (const v of sem) v.codigo = String(++n); b.codVendaUlt = n;
}
function codigoDaVenda(o) { // mantém o código já dado; venda nova (ou código repetido) recebe o próximo número
  const old = db.vendas[o.id]; if (old?.codigo) { o.codigo = old.codigo; return; }
  const usado = Object.values(db.vendas).some(v => v.id !== o.id && String(v.codigo) === String(o.codigo));
  if (!/^\d+$/.test(String(o.codigo || '')) || usado) o.codigo = String(maxCodigoVenda(db) + 1);
  db.codVendaUlt = Math.max(+db.codVendaUlt || 0, +o.codigo);
}
function abrirTenant(codigo, criar = false) {
  codigo = String(codigo || '').trim().toLowerCase(); if (!CODIGO_RE.test(codigo)) return null;
  if (tenants.has(codigo)) return tenants.get(codigo);
  const dir = dirDoTenant(codigo), file = path.join(dir, 'db.json');
  if (!fs.existsSync(file) && !criar && codigo !== TENANT_PADRAO) return null;
  fs.mkdirSync(dir, { recursive: true });
  let base = {}; try { base = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { base = {}; }
  const t = { codigo, dir, file, bkDir: path.join(dir, 'backups'), ctDir: path.join(dir, 'contratos'), db: normalizarBase(base), saveTimer: null };
  tenants.set(codigo, t); return t;
}
const atual = () => ALS.getStore() || abrirTenant(TENANT_PADRAO);
// `db` continua funcionando em todo o código: aponta para a base do cliente da requisição atual
const db = new Proxy({}, {
  get: (_, k) => atual().db[k], set: (_, k, v) => { atual().db[k] = v; return true; }, has: (_, k) => k in atual().db,
  deleteProperty: (_, k) => delete atual().db[k], ownKeys: () => Reflect.ownKeys(atual().db),
  getOwnPropertyDescriptor: (_, k) => { const d = Object.getOwnPropertyDescriptor(atual().db, k); if (d) d.configurable = true; return d; }
});
function gravarTenant(t) { clearTimeout(t.saveTimer); t.saveTimer = null; const tmp = t.file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(t.db)); fs.renameSync(tmp, t.file); }
function persist() { const t = atual(); clearTimeout(t.saveTimer); t.saveTimer = setTimeout(() => gravarTenant(t), 150); }
function backupAgora(sufixo = '') { const t = atual(); fs.mkdirSync(t.bkDir, { recursive: true }); const nome = `db_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}${sufixo}.json`; fs.writeFileSync(path.join(t.bkDir, nome), JSON.stringify(t.db)); return nome; }
function backupDiarioDe(t) { const dir = t.bkDir; fs.mkdirSync(dir, { recursive: true }); const f = path.join(dir, `db_${new Date().toISOString().slice(0, 10)}.json`); if (!fs.existsSync(f)) fs.writeFileSync(f, JSON.stringify(t.db)); const all = fs.readdirSync(dir).filter(x => /^db_\d{4}-\d{2}-\d{2}\.json$/.test(x)).sort(); for (const old of all.slice(0, -30)) fs.unlinkSync(path.join(dir, old)); const man = fs.readdirSync(dir).filter(x => /^db_.*-manual\.json$/.test(x)).sort(); for (const old of man.slice(0, -20)) fs.unlinkSync(path.join(dir, old)); }
function backupDiario() { for (const t of tenants.values()) { try { backupDiarioDe(t); } catch (e) { console.error('[backup]', t.codigo, e.message); } } }
abrirTenant(TENANT_PADRAO);
setInterval(backupDiario, 3600e3).unref(); backupDiario();

/* ---------- sessões ---------- */
const SESS_FILE = path.join(DATA_DIR, 'sessions.json');
const sessions = new Map(); try { for (const [t, v] of Object.entries(JSON.parse(fs.readFileSync(SESS_FILE, 'utf8')))) if (v.exp > Date.now()) sessions.set(t, v); } catch { }
let sessTimer = null; const saveSessions = () => { clearTimeout(sessTimer); sessTimer = setTimeout(() => { try { fs.writeFileSync(SESS_FILE, JSON.stringify(Object.fromEntries(sessions)), { mode: 0o600 }); } catch { } }, 2000); };
const pbkdf2 = (senha, salt) => crypto.pbkdf2Sync(String(senha), Buffer.from(salt, 'hex'), 120000, 32, 'sha256').toString('hex');
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
function novaSessao(userId) { const t = crypto.randomBytes(32).toString('hex'); sessions.set(t, { userId, tn: atual().codigo, exp: Date.now() + SESSION_HOURS * 3600e3 }); saveSessions(); return t; }
function usuarioDa(req) { const t = (req.headers.authorization || '').replace(/^Bearer\s+/i, ''); const s = sessions.get(t); if (!s || s.exp < Date.now()) { sessions.delete(t); return null; } if (s.tipo === 'cliente' || s.tipo === 'gestor' || (s.tn || TENANT_PADRAO) !== atual().codigo) return null; const u = db.usuarios[s.userId]; if (!u || u.ativo === false) return null; if (s.exp - Date.now() < (SESSION_HOURS - 1) * 3600e3) { s.exp = Date.now() + SESSION_HOURS * 3600e3; saveSessions(); } return u; }
/* ---------- Corretores: dados e gravações limitados ao que é do corretor ---------- */
const normCor = x => String(x || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
function escopoCorretor(u) {
  const c = db.corretores[u.corretorId] || null; const todos = !c || (c.empreendimentos || []).includes('*');
  const emps = new Set(Object.values(db.empreendimentos).filter(e => todos ? (u.filiais || []).includes('*') || (u.filiais || []).includes(e.filialId) : (c.empreendimentos || []).includes(e.id)).map(e => e.id));
  const nome = normCor(c?.nome || u.corretorNome || u.nome);
  const vendas = Object.values(db.vendas).filter(v => (c && v.corretorId === c.id) || (!v.corretorId && normCor(v.corretor) === nome));
  const cli = new Set([...vendas.map(v => v.clienteId), ...Object.values(db.clientes).filter(x => x.criadoPor === u.id).map(x => x.id)]);
  return { c, emps, vendas, cli };
}
function dadosCorretor(u) {
  const { c, emps, vendas, cli } = escopoCorretor(u); const out = {}; for (const col of COLS) out[col] = [];
  out.empreendimentos = Object.values(db.empreendimentos).filter(e => emps.has(e.id));
  const fils = new Set(out.empreendimentos.map(e => e.filialId)); vendas.forEach(v => fils.add(v.filialId));
  out.filiais = Object.values(db.filiais).filter(f => fils.has(f.id)).map(f => ({ id: f.id, nome: f.nome, razao: f.razao, cidade: f.cidade, uf: f.uf, multa: f.multa, jurosMes: f.jurosMes }));
  out.lotes = Object.values(db.lotes).filter(l => emps.has(l.empId) || vendas.some(v => v.loteId === l.id)).map(({ custo, ...l }) => l);
  out.plantas = Object.values(db.plantas).filter(x => emps.has(x.id));
  out.vendas = vendas; out.clientes = Object.values(db.clientes).filter(x => cli.has(x.id));
  out.usuarios = [semSegredo(u)]; out.corretores = c ? [c] : []; out.config = Object.values(db.config);
  return out;
}
async function gravarComoCorretor(req, res, u, col, id) {
  const nao = msg => send(res, 403, { error: msg || 'Corretor não pode alterar esse cadastro.' });
  if (req.method !== 'PUT') return nao(); const o = await readJSON(req); if (!o || typeof o !== 'object' || Array.isArray(o)) return send(res, 400, { error: 'Registro inválido.' });
  const { emps, cli } = escopoCorretor(u);
  if (col === 'lotes') { // só reservar lote livre de um loteamento liberado, ou liberar a própria reserva
    const l = db.lotes[id]; if (!l || !emps.has(l.empId)) return nao('Lote fora dos loteamentos liberados para você.');
    if (o.status === 'Reservado' && l.status === 'Disponível') Object.assign(l, { status: 'Reservado', reservaPara: String(o.reservaPara || '').slice(0, 120), reservaAte: /^\d{4}-\d{2}-\d{2}$/.test(o.reservaAte || '') ? o.reservaAte : '', reservadoPor: u.id, reservadoPorNome: u.nome, reservadoEm: new Date().toISOString() });
    else if (o.status === 'Disponível' && l.status === 'Reservado' && l.reservadoPor === u.id) { l.status = 'Disponível'; for (const k of ['reservaPara', 'reservaAte', 'reservadoPor', 'reservadoPorNome', 'reservadoEm']) delete l[k]; }
    else return nao('Você só pode reservar lotes livres ou liberar as suas reservas.');
    persist(); return send(res, 200, { ok: true });
  }
  if (col === 'clientes') { const old = db.clientes[id]; if (old && !cli.has(id)) return nao(); db.clientes[id] = { ...(old || {}), ...o, id, criadoPor: old?.criadoPor || u.id }; persist(); return send(res, 200, { ok: true }); }
  return nao();
}
async function acessoCorretor(req, res, user) {
  if (!['Administrador', 'Suporte', 'Gerente'].includes(user.perfil)) return send(res, 403, { error: 'Apenas Administrador ou Gerente liberam acesso de corretor.' });
  const b = await readJSON(req, 1e4); const c = db.corretores[b.corretorId]; if (!c) return send(res, 404, { error: 'Corretor não encontrado.' });
  let u = c.usuarioId && db.usuarios[c.usuarioId];
  if (b.liberar) {
    const login = String(b.login || u?.login || '').trim(); if (!login) return send(res, 400, { error: 'Informe o login do corretor.' });
    if (Object.values(db.usuarios).some(x => x.id !== u?.id && String(x.login || '').toLowerCase() === login.toLowerCase())) return send(res, 400, { error: 'Já existe um usuário com o login "' + login + '".' });
    if (!u && String(b.senha || '').length < 6) return send(res, 400, { error: 'Defina uma senha com pelo menos 6 caracteres.' });
    if (b.senha && String(b.senha).length < 6) return send(res, 400, { error: 'A senha precisa ter pelo menos 6 caracteres.' });
    if (!u) { u = { id: crypto.randomUUID(), criadoEm: new Date().toISOString() }; }
    if (u.perfil && u.perfil !== 'Corretor') return send(res, 400, { error: 'Esse usuário não é de corretor.' });
    const todos = (c.empreendimentos || []).includes('*'); const fils = todos ? ['*'] : [...new Set((c.empreendimentos || []).map(e => db.empreendimentos[e]?.filialId).filter(Boolean))];
    Object.assign(u, { nome: c.nome, login, email: String(b.email || c.email || '').toLowerCase(), perfil: 'Corretor', corretorId: c.id, filiais: fils.length ? fils : ['*'], ativo: true });
    if (b.senha) { u.salt = crypto.randomBytes(16).toString('hex'); u.hash = pbkdf2(b.senha, u.salt); }
    db.usuarios[u.id] = u; Object.assign(c, { usuarioId: u.id, acesso: true });
  } else if (u) { u.ativo = false; c.acesso = false; for (const [k, s] of sessions) if (s.userId === u.id) sessions.delete(k); saveSessions(); }
  else c.acesso = false;
  persist(); return send(res, 200, { ok: true, corretor: c, usuario: u ? semSegredo(u) : null });
}
/* Usuário restrito a algumas empresas recebe só os dados delas. Clientes são do grupo (todas as empresas veem),
 * assim como usuários, corretores, modelos, canais, configurações e o registro de auditoria. */
function limitarAsFiliais(u, out) {
  const fils = u.filiais || []; if (['Administrador', 'Suporte'].includes(u.perfil) || fils.includes('*')) return;
  const minha = o => fils.includes(o.filialId);
  out.filiais = out.filiais.filter(f => fils.includes(f.id));
  for (const c of ['empreendimentos', 'vendas', 'boletos', 'extratos']) out[c] = out[c].filter(o => !o.filialId || minha(o));
  const emps = new Set(out.empreendimentos.map(e => e.id)), vendas = new Set(out.vendas.map(v => v.id));
  out.lotes = out.lotes.filter(l => emps.has(l.empId) || minha(l));
  out.plantas = out.plantas.filter(x => emps.has(x.empId || x.id));
  out.assinaturas = out.assinaturas.filter(a => vendas.has(a.vendaId || a.id));
  out.solicitacoes = out.solicitacoes.filter(x => !x.vendaId || vendas.has(x.vendaId));
  out.notificacoes = out.notificacoes.filter(x => !x.filialId || minha(x));
}
const tentativas = new Map();
function limitarLogin(ip) { const now = Date.now(); const a = (tentativas.get(ip) || []).filter(t => now - t < 15 * 60e3); a.push(now); tentativas.set(ip, a); return a.length > 10; }
const semSegredo = u => { const { salt, hash, ...rest } = u; return rest; };

/* ---------- utilidades HTTP ---------- */
function send(res, code, obj, headers = {}) { const body = typeof obj === 'string' || Buffer.isBuffer(obj) ? obj : JSON.stringify(obj); res.writeHead(code, { 'Content-Type': typeof obj === 'object' && !Buffer.isBuffer(obj) ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', ...headers }); res.end(body); }
function readJSON(req, limit = 8e6) { return new Promise((ok, fail) => { let n = 0; const chunks = []; req.on('data', c => { n += c.length; if (n > limit) { fail(Object.assign(Error('Requisição grande demais.'), { status: 413 })); req.destroy(); } else chunks.push(c); }); req.on('end', () => { try { ok(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { fail(Object.assign(Error('JSON inválido.'), { status: 400 })); } }); req.on('error', fail); }); }
function httpsJSON(url, { method = 'GET', headers = {}, body, form, mtls = false } = {}) {
  return new Promise((ok, fail) => {
    const u = new URL(url); const data = form ? new URLSearchParams(form).toString() : body ? JSON.stringify(body) : null;
    const opts = { method, hostname: u.hostname, path: u.pathname + u.search, headers: { Accept: 'application/json', ...(data ? { 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers }, timeout: 30000 };
    if (mtls && BB.pfx) { opts.pfx = fs.readFileSync(path.resolve(ROOT, BB.pfx)); opts.passphrase = BB.pfxPass; }
    const rq = https.request(opts, rs => { const ch = []; rs.on('data', c => ch.push(c)); rs.on('end', () => { const txt = Buffer.concat(ch).toString('utf8'); let j = null; try { j = txt ? JSON.parse(txt) : {}; } catch { j = { raw: txt }; } ok({ status: rs.statusCode, json: j }); }); });
    rq.on('timeout', () => rq.destroy(Error('Tempo esgotado ao falar com ' + u.hostname))); rq.on('error', fail); if (data) rq.write(data); rq.end();
  });
}

/* ---------- Assistente (chat de alterações) ---------- */
const assistente = criarAssistente({ db, codigoAtual: () => atual().codigo, padrao: TENANT_PADRAO, backup: backupAgora, gravar: () => gravarTenant(atual()) });

/* ---------- Notificações do app ---------- */
const push = criarPush({ dataDir: DATA_DIR, raiz: ROOT, abrirTenant, bloqueado: tn => bloqueado(tn) });
setInterval(() => push.verificar().catch(e => console.error('[push]', e.message)), 30e3).unref();

/* ---------- Discord ---------- */
async function enviarDiscord(webhookId, content) {
  const h = db.webhooks[webhookId]; if (!h) throw Object.assign(Error('Canal não encontrado.'), { status: 404 });
  if (!/^https:\/\/(discord|discordapp)\.com\/api\/webhooks\/\d+\/[\w-]+/.test(h.url)) throw Object.assign(Error('URL de webhook inválida.'), { status: 400 });
  const text = String(content || '').slice(0, 2000); if (!text.trim()) throw Object.assign(Error('Mensagem vazia.'), { status: 400 });
  let r; try { r = await httpsJSON(h.url + '?wait=true', { method: 'POST', body: { content: text, username: process.env.DISCORD_USERNAME || 'TRAXUP Imobiliário', allowed_mentions: { parse: [] } } }); } catch (e) { throw Object.assign(Error('Não foi possível conectar ao Discord: ' + e.message), { status: 502 }); }
  if (r.status >= 300) throw Object.assign(Error('Discord respondeu ' + r.status + (r.json?.message ? ': ' + r.json.message : '')), { status: 502 });
}

/* ---------- Banco do Brasil — API de Cobrança v2 ---------- */
let bbToken = { token: '', exp: 0 };
async function tokenBB() {
  if (!BB.clientId || !BB.clientSecret || !BB.appKey) throw Object.assign(Error('Credenciais do Banco do Brasil não configuradas no .env do servidor (BB_CLIENT_ID, BB_CLIENT_SECRET, BB_DEV_APP_KEY).'), { status: 400 });
  if (bbToken.token && bbToken.exp > Date.now() + 60e3) return bbToken.token;
  let r; try { r = await httpsJSON(BB.oauth, { method: 'POST', headers: { Authorization: 'Basic ' + Buffer.from(BB.clientId + ':' + BB.clientSecret).toString('base64') }, form: { grant_type: 'client_credentials', scope: 'cobrancas.boletos-requisicao cobrancas.boletos-info' }, mtls: true }); } catch (e) { throw Object.assign(Error('Não foi possível conectar ao OAuth do Banco do Brasil: ' + e.message), { status: 502 }); }
  if (r.status !== 200 || !r.json.access_token) throw Object.assign(Error('BB recusou a autenticação (' + r.status + '): ' + (r.json.error_description || r.json.error || JSON.stringify(r.json).slice(0, 200))), { status: 502 });
  bbToken = { token: r.json.access_token, exp: Date.now() + (r.json.expires_in || 600) * 1000 }; return bbToken.token;
}
const dBB = iso => iso.split('-').reverse().join('.');
const dig = s => String(s || '').replace(/\D/g, '');
function erroBB(r) { const e = r.json?.erros?.[0] || r.json?.errors?.[0] || r.json; return (e?.mensagem || e?.message || e?.textoMensagem || JSON.stringify(r.json).slice(0, 300)); }
async function registrarBoleto(id) {
  if (atual().codigo !== TENANT_PADRAO) throw Object.assign(Error('O registro automático no Banco do Brasil ainda não foi configurado para esta empresa. Fale com a TRAXUP.'), { status: 400 });
  const b = db.boletos[id]; if (!b) throw Object.assign(Error('Boleto não encontrado.'), { status: 404 });
  if (b.status !== 'Emitido') throw Object.assign(Error('Somente boletos com situação Emitido podem ser registrados.'), { status: 400 });
  const fil = db.filiais[b.filialId] || {}; const cfg = fil.bb || {}; const venda = db.vendas[b.vendaId] || {};
  if (cfg.banco && cfg.banco !== '001') throw Object.assign(Error('O registro automático está disponível só para o Banco do Brasil.'), { status: 400 });
  if (!/^\d{7}$/.test(cfg.convenio || '')) throw Object.assign(Error('Convênio BB da filial inválido.'), { status: 400 });
  const doc = dig(b.pagador?.cpf); if (![11, 14].includes(doc.length)) throw Object.assign(Error('CPF/CNPJ do pagador inválido. Corrija o cadastro do cliente e emita o boleto novamente.'), { status: 400 });
  const venc = b.venc < new Date().toISOString().slice(0, 10) ? new Date().toISOString().slice(0, 10) : b.venc;
  const corpo = {
    numeroConvenio: +cfg.convenio, numeroCarteira: +(cfg.carteira || 17), numeroVariacaoCarteira: +(cfg.variacao || 35), codigoModalidade: 1,
    dataEmissao: dBB(new Date().toISOString().slice(0, 10)), dataVencimento: dBB(venc), valorOriginal: +(b.valor / 100).toFixed(2), valorAbatimento: 0,
    quantidadeDiasProtesto: +cfg.protestoDias || 0, ...(+cfg.negativacaoDias ? { quantidadeDiasNegativacao: +cfg.negativacaoDias, orgaoNegativador: 10 } : { quantidadeDiasNegativacao: 0, orgaoNegativador: 0 }), indicadorAceiteTituloVencido: 'S', numeroDiasLimiteRecebimento: +(process.env.BB_DIAS_LIMITE || 60),
    codigoAceite: 'N', codigoTipoTitulo: +(cfg.especie || 2), descricaoTipoTitulo: ({ '02': 'DM', '04': 'DS', '12': 'NP', '17': 'RC', '99': 'OU' })[cfg.especie] || 'DM', indicadorPermissaoRecebimentoParcial: 'N',
    numeroTituloBeneficiario: String(venda.numero || b.seq).slice(0, 15), campoUtilizacaoBeneficiario: String(b.id).slice(0, 25).toUpperCase().replace(/[^A-Z0-9]/g, ''),
    numeroTituloCliente: '000' + cfg.convenio + String(b.seq).padStart(10, '0'), mensagemBloquetoOcorrencia: String(b.instrucoes || '').slice(0, 165),
    jurosMora: +(cfg.jurosMes ?? fil.jurosMes) ? { tipo: 2, porcentagem: +(cfg.jurosMes ?? fil.jurosMes) } : { tipo: 0 },
    multa: +(cfg.multa ?? fil.multa) ? { tipo: 2, data: dBB(new Date(Date.parse(venc) + (1 + (+cfg.multaDias || 0)) * 864e5).toISOString().slice(0, 10)), porcentagem: +(cfg.multa ?? fil.multa) } : { tipo: 0 },
    pagador: { tipoInscricao: doc.length === 11 ? 1 : 2, numeroInscricao: +doc, nome: String(b.pagador.nome || '').slice(0, 60), endereco: String(b.pagador.endereco || '').slice(0, 60), cep: +dig(b.pagador.cep) || 0, cidade: String(b.pagador.cidade || '').slice(0, 20), bairro: String(b.pagador.bairro || '').slice(0, 20), uf: String(b.pagador.uf || '').slice(0, 2).toUpperCase(), telefone: dig(b.pagador.telefone).slice(0, 15) },
    indicadorPix: process.env.BB_PIX === 'N' ? 'N' : 'S'
  };
  const token = await tokenBB();
  let r; try { r = await httpsJSON(`${BB.api}/boletos?gw-dev-app-key=${encodeURIComponent(BB.appKey)}`, { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: corpo, mtls: true }); } catch (e) { throw Object.assign(Error('Não foi possível conectar ao Banco do Brasil: ' + e.message), { status: 502 }); }
  if (r.status >= 300) throw Object.assign(Error('Banco do Brasil: ' + erroBB(r)), { status: 502 });
  const j = r.json;
  Object.assign(b, { status: 'Registrado', registradoEm: new Date().toISOString(), venc, linha: formatarLinha(j.linhaDigitavel) || b.linha, barras: j.codigoBarraNumerico || b.barras, pixEmv: j.qrCode?.emv || '', pixUrl: j.qrCode?.url || '', registroBB: { numero: j.numero, numeroContratoCobranca: j.numeroContratoCobranca, codigoCliente: j.codigoCliente, ambiente: BB.ambiente } });
  persist(); return b;
}
function formatarLinha(l) { const d = dig(l); if (d.length !== 47) return l; return `${d.slice(0, 5)}.${d.slice(5, 10)} ${d.slice(10, 15)}.${d.slice(15, 21)} ${d.slice(21, 26)}.${d.slice(26, 32)} ${d[32]} ${d.slice(33)}`; }
async function baixarBoleto(id) {
  const b = db.boletos[id]; if (!b?.registroBB?.numero) return; const cfg = (db.filiais[b.filialId] || {}).bb || {};
  const token = await tokenBB(); const r = await httpsJSON(`${BB.api}/boletos/${encodeURIComponent(b.registroBB.numero)}/baixar?gw-dev-app-key=${encodeURIComponent(BB.appKey)}`, { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: { numeroConvenio: +cfg.convenio }, mtls: true });
  if (r.status >= 300) throw Object.assign(Error('Banco do Brasil: ' + erroBB(r)), { status: 502 });
}

/* ---------- rotas ---------- */

/* ---------- Painel do cliente (somente leitura) ---------- */
const PORTAL_STAFF = new Set(['Administrador', 'Suporte', 'Gerente', 'Financeiro']);
function novaSessaoCliente(clienteId) { const t = crypto.randomBytes(32).toString('hex'); sessions.set(t, { tipo: 'cliente', clienteId, tn: atual().codigo, exp: Date.now() + 4 * 3600e3 }); saveSessions(); return t; }
function clienteDa(req) {
  const t = (req.headers.authorization || '').replace(/^Bearer\s+/i, ''); const s = sessions.get(t);
  if (!s || s.tipo !== 'cliente' || s.exp < Date.now() || (s.tn || TENANT_PADRAO) !== atual().codigo) return null;
  const a = db.portal[s.clienteId], c = db.clientes[s.clienteId]; if (!a || a.ativo === false || !c) return null; return { c, a, t };
}
function notificar(tipo, cli, texto, extra = {}) {
  const id = 'not_' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
  db.notificacoes[id] = { id, tipo, clienteId: cli?.id || '', clienteNome: cli?.nome || '', texto, lida: false, criadoEm: new Date().toISOString(), ...extra };
  const todas = Object.values(db.notificacoes).sort((a, b) => b.criadoEm.localeCompare(a.criadoEm)); for (const n of todas.slice(500)) delete db.notificacoes[n.id];
  persist();
}
const semChaves = (o, re) => { const r = { ...o }; for (const k of Object.keys(r)) if (re.test(k)) delete r[k]; return r; };
function dadosPortal(cid) {
  const cli = db.clientes[cid];
  const vendas = Object.values(db.vendas).filter(v => v.clienteId === cid && v.status !== 'Distratado').map(v => semChaves(v, /^comiss|custo|historico|^obs|^contratoGeradoPor/i));
  const vids = new Set(vendas.map(v => v.id));
  const lotes = [...new Set(vendas.map(v => v.loteId))].map(id => db.lotes[id]).filter(Boolean).map(l => semChaves(l, /custo|^obs|reserva/i));
  const emps = [...new Set(lotes.map(l => l.empId))].map(id => db.empreendimentos[id]).filter(Boolean).map(e => semChaves(e, /custo|^obs/i));
  const filiais = [...new Set(vendas.map(v => v.filialId))].map(id => db.filiais[id]).filter(Boolean).map(f => ({ id: f.id, nome: f.nome, cnpj: f.cnpj, cidade: f.cidade, telefone: f.telefone, email: f.email, bb: f.bb, multa: f.multa, jurosMes: f.jurosMes }));
  const boletos = Object.values(db.boletos).filter(b => vids.has(b.vendaId) && b.status !== 'Cancelado' && (b.status === 'Registrado' || b.portal === true));
  const modelos = {}; for (const v of vendas) { if (!v.contratoGeradoEm) continue; const m = db.modelos[v.contratoModeloId] || Object.values(db.modelos).find(x => x.nome === v.contratoModelo); if (m) modelos[m.id] = { id: m.id, nome: m.nome, tipo: m.tipo, conteudo: m.conteudo }; }
  const solicitacoes = Object.values(db.solicitacoes).filter(x => x.clienteId === cid);
  const assinaturas = vendas.map(v => db.assinaturas[v.id]).filter(Boolean).map(a => ({ id: a.id, vendaId: a.vendaId, status: a.status, liberadoEm: a.liberadoEm, enviadoEm: a.enviadoEm, conferidoEm: a.conferidoEm, motivo: a.motivo, temPdf: !!a.arquivo }));
  return { clientes: [semChaves(cli, /^obs|classific/i)], vendas, lotes, empreendimentos: emps, filiais, boletos, modelos: Object.values(modelos), solicitacoes, assinaturas, acesso: { email: db.portal[cid].email, ultimoAcesso: db.portal[cid].ultimoAcesso } };
}
async function rotaPortal(req, res, p, ip) {
  if (p === '/api/portal/login' && req.method === 'POST') {
    if (limitarLogin('portal:' + ip)) return send(res, 429, { error: 'Muitas tentativas. Aguarde 15 minutos.' });
    const { email, senha, codigo } = await readJSON(req, 1e4); const e = String(email || '').trim().toLowerCase();
    return naBaseDoCodigo(res, codigo, () => {
    const cid = Object.keys(db.portal).find(k => db.portal[k].email === e); const a = cid && db.portal[cid];
    if (!a || a.ativo === false || !db.clientes[cid] || !safeEq(pbkdf2(String(senha || ''), a.salt), a.hash)) return send(res, 401, { error: 'E-mail ou senha inválidos.' });
    if (!a.ultimoAcesso) notificar('acesso', db.clientes[cid], 'acessou o painel do cliente pela primeira vez');
    a.ultimoAcesso = new Date().toISOString(); persist(); tentativas.delete('portal:' + ip);
    return send(res, 200, { token: novaSessaoCliente(cid), trocarSenha: !!a.trocarSenha });
    });
  }
  // link de acesso enviado ao cliente: entra direto, por 7 dias e só enquanto ele não criar a própria senha
  if (p === '/api/portal/entrar' && req.method === 'POST') {
    if (limitarLogin('portal-link:' + ip)) return send(res, 429, { error: 'Muitas tentativas. Aguarde 15 minutos.' });
    const { token } = await readJSON(req, 1e4); const m = String(token || '').match(/^([a-z0-9]{2,20})\.[a-f0-9]{48}$/); const venceu = { error: 'Este link venceu ou você já criou a sua senha. Entre com o e-mail e a senha.' }; if (!m) return send(res, 401, venceu);
    return naBaseDoCodigo(res, m[1], () => {
      const h = crypto.createHash('sha256').update(token).digest('hex'); const cid = Object.keys(db.portal).find(k => db.portal[k].link && safeEq(db.portal[k].link.hash, h)); const a = cid && db.portal[cid];
      if (!a || a.ativo === false || !a.trocarSenha || a.link.exp < Date.now() || !db.clientes[cid]) return send(res, 401, venceu);
      if (!a.ultimoAcesso) notificar('acesso', db.clientes[cid], 'acessou o painel do cliente pela primeira vez');
      a.ultimoAcesso = new Date().toISOString(); persist(); tentativas.delete('portal-link:' + ip); const t = novaSessaoCliente(cid); sessions.get(t).viaLink = true; saveSessions();
      return send(res, 200, { token: t, email: a.email, trocarSenha: true });
    });
  }
  const ses = clienteDa(req); if (!ses) return send(res, 401, { error: 'Sessão expirada. Entre novamente.' });
  if (p === '/api/portal/mercado' && req.method === 'GET') return send(res, 200, await dadosMercado(false), { 'Cache-Control': 'no-store' });
  { const mP = p.match(/^\/api\/portal\/contrato\/([A-Za-z0-9_.:@+~-]{1,120})(\/pdf)?$/);
    if (mP) {
      const [, vid, pdf] = mP; const v = db.vendas[vid]; if (!v || v.clienteId !== ses.c.id) return send(res, 404, { error: 'Contrato não encontrado.' });
      const a = db.assinaturas[vid];
      if (pdf && req.method === 'GET') { const buf = lerPdf(vid); if (!buf) return send(res, 404, { error: 'Ainda não há contrato assinado.' }); return enviarPdf(res, buf, `contrato_${v.numero}_assinado.pdf`); }
      if (!pdf && req.method === 'POST') {
        if (!a || !['Aguardando assinatura', 'Enviado pelo cliente'].includes(a.status)) return send(res, 400, { error: 'A empresa ainda não liberou este contrato para assinatura.' });
        const { base64, nomeArquivo } = await readJSON(req, 25e6);
        Object.assign(a, salvarPdf(vid, base64), { nomeOriginal: String(nomeArquivo || '').slice(0, 120), status: 'Enviado pelo cliente', origem: 'cliente', enviadoEm: new Date().toISOString(), enviadoPor: ses.c.nome }); delete a.motivo;
        historicoAss(a, 'Contrato assinado enviado pelo cliente', ses.c.nome); persist();
        notificar('contrato', ses.c, `enviou o contrato assinado pelo gov.br — contrato ${v.numero}`, { vendaId: vid, filialId: v.filialId });
        return send(res, 200, { ok: true, assinatura: { status: a.status, enviadoEm: a.enviadoEm } });
      }
      return send(res, 405, { error: 'Método não permitido.' });
    } }
  if (p === '/api/portal/dados' && req.method === 'GET') return send(res, 200, dadosPortal(ses.c.id), { 'Cache-Control': 'no-store' });
  if (p === '/api/portal/logout') { sessions.delete(ses.t); saveSessions(); return send(res, 200, { ok: true }); }
  if (p === '/api/portal/senha' && req.method === 'POST') {
    const { atual, nova } = await readJSON(req, 1e4); const primeira = sessions.get(ses.t)?.viaLink && ses.a.trocarSenha; // quem entrou pelo link cria a primeira senha sem digitar a inicial
    if (!primeira && !safeEq(pbkdf2(String(atual || ''), ses.a.salt), ses.a.hash)) return send(res, 400, { error: 'Senha atual incorreta.' });
    if (String(nova || '').length < 6) return send(res, 400, { error: 'A nova senha precisa ter 6 caracteres ou mais.' });
    ses.a.salt = crypto.randomBytes(16).toString('hex'); ses.a.hash = pbkdf2(String(nova), ses.a.salt); delete ses.a.trocarSenha; delete ses.a.link; persist(); notificar('senha', ses.c, 'alterou a senha do painel'); return send(res, 200, { ok: true });
  }
  if (p === '/api/portal/solicitar' && req.method === 'POST') {
    const { vendaId, parcelaId, tipo = 'boleto', obs = '' } = await readJSON(req, 1e4);
    const v = db.vendas[vendaId]; if (!v || v.clienteId !== ses.c.id) return send(res, 404, { error: 'Contrato não encontrado.' });
    const parc = (v.parcelas || []).find(x => x.id === parcelaId); if (tipo === 'boleto' && !parc) return send(res, 404, { error: 'Parcela não encontrada.' });
    const dup = Object.values(db.solicitacoes).find(x => x.clienteId === ses.c.id && x.parcelaId === parcelaId && x.tipo === tipo && x.status === 'Pendente'); if (dup) return send(res, 200, { ok: true, solicitacao: dup, repetida: true });
    const id = 'sol_' + crypto.randomBytes(8).toString('hex');
    const sol = { id, clienteId: ses.c.id, clienteNome: ses.c.nome, vendaId, vendaNumero: v.numero, filialId: v.filialId, parcelaId: parc?.id || '', parcelaRef: parc ? `${parc.tipo} ${parc.ref}` : '', venc: parc?.venc || '', tipo, obs: String(obs).slice(0, 500), status: 'Pendente', criadoEm: new Date().toISOString() };
    db.solicitacoes[id] = sol; persist();
    notificar('boleto', ses.c, `solicitou boleto — contrato ${v.numero}${parc ? `, ${parc.tipo} ${parc.ref} (venc. ${parc.venc.split('-').reverse().join('/')})` : ''}`, { solicitacaoId: id, vendaId, filialId: v.filialId, obs: sol.obs });
    const avisar = Object.values(db.webhooks).filter(h => h.avisosPortal && (!h.filialId || h.filialId === v.filialId));
    for (const h of avisar) enviarDiscord(h.id, `📄 Painel do cliente: ${ses.c.nome} solicitou ${tipo === 'boleto' ? 'boleto' : tipo} — contrato ${v.numero}${parc ? `, parcela ${parc.tipo} ${parc.ref} (venc. ${parc.venc.split('-').reverse().join('/')})` : ''}.${sol.obs ? ' Obs.: ' + sol.obs : ''}`).catch(() => { });
    return send(res, 200, { ok: true, solicitacao: sol });
  }
  return send(res, 404, { error: 'Rota não encontrada.' });
}
function rotaPortalAdmin(req, res, p, user) {
  if (!PORTAL_STAFF.has(user.perfil)) return send(res, 403, { error: 'Sem permissão para gerenciar o painel do cliente.' });
  if (p === '/api/portal-admin/acessos' && req.method === 'GET') return send(res, 200, { acessos: Object.entries(db.portal).map(([clienteId, a]) => ({ clienteId, email: a.email, ativo: a.ativo !== false, criadoEm: a.criadoEm, ultimoAcesso: a.ultimoAcesso })) });
  if (p === '/api/portal-admin/acesso' && req.method === 'POST') return readJSON(req, 1e4).then(({ clienteId, email, senha, ativo = true, remover }) => {
    if (!db.clientes[clienteId]) return send(res, 404, { error: 'Cliente não encontrado.' });
    if (remover) { delete db.portal[clienteId]; for (const [t, s] of sessions) if (s.tipo === 'cliente' && s.clienteId === clienteId && (s.tn || TENANT_PADRAO) === atual().codigo) sessions.delete(t); saveSessions(); persist(); return send(res, 200, { ok: true }); }
    const e = String(email || '').trim().toLowerCase(); if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return send(res, 400, { error: 'Informe um e-mail válido.' });
    const outro = Object.keys(db.portal).find(k => k !== clienteId && db.portal[k].email === e); if (outro) return send(res, 400, { error: 'Este e-mail já dá acesso ao painel de outro cliente (' + (db.clientes[outro]?.nome || outro) + ').' });
    let link = ''; const a = db.portal[clienteId] || { criadoEm: new Date().toISOString() };
    if (senha) { if (String(senha).length < 6) return send(res, 400, { error: 'A senha precisa ter 6 caracteres ou mais.' }); a.salt = crypto.randomBytes(16).toString('hex'); a.hash = pbkdf2(String(senha), a.salt); a.trocarSenha = true; link = atual().codigo + '.' + crypto.randomBytes(24).toString('hex'); a.link = { hash: crypto.createHash('sha256').update(link).digest('hex'), exp: Date.now() + 7 * 864e5 }; }
    if (!a.hash) return send(res, 400, { error: 'Defina uma senha inicial para o cliente.' });
    Object.assign(a, { email: e, ativo: !!ativo, atualizadoPor: user.nome, atualizadoEm: new Date().toISOString() }); db.portal[clienteId] = a;
    if (!a.ativo) for (const [t, s] of sessions) if (s.tipo === 'cliente' && s.clienteId === clienteId && (s.tn || TENANT_PADRAO) === atual().codigo) sessions.delete(t);
    persist(); return send(res, 200, { ok: true, ...(link && a.ativo ? { link } : {}) }, { 'Cache-Control': 'no-store' });
  });
  return send(res, 404, { error: 'Rota não encontrada.' });
}


/* ---------- Mercado: câmbio, bolsa e índices de reajuste (fontes públicas, com cache) ---------- */
const INDICES = [
  { id: 'ipca', nome: 'IPCA', desc: 'Inflação oficial (IBGE). O mais usado no reajuste de contratos e parcelas.', sgs: 433, sgs12: 13522, ibge: [1737, 63] },
  { id: 'igpm', nome: 'IGP-M', desc: 'Índice da FGV muito usado em aluguéis e contratos imobiliários.', sgs: 189 },
  { id: 'incc', nome: 'INCC', desc: 'Custo da construção civil (FGV). Usado em imóveis na planta.', sgs: 192 },
  { id: 'inpc', nome: 'INPC', desc: 'Inflação para famílias de menor renda (IBGE).', sgs: 188, ibge: [1736, 44] },
  { id: 'igpdi', nome: 'IGP-DI', desc: 'Índice geral de preços da FGV, disponibilidade interna.', sgs: 190 },
  { id: 'selic', nome: 'Selic', desc: 'Taxa básica de juros definida pelo Copom (% ao ano).', sgs: 432, taxa: 'aa' },
  { id: 'cdi', nome: 'CDI', desc: 'Taxa entre bancos, referência para investimentos (% ao ano).', sgs: 4389, taxa: 'aa' },
  { id: 'tr', nome: 'TR', desc: 'Taxa Referencial, usada na poupança e em financiamentos.', sgs: 226, taxa: 'dia' },
  { id: 'poup', nome: 'Poupança', desc: 'Rendimento mensal da caderneta de poupança.', sgs: 195, taxa: 'mes' }
];
const cacheIndice = {};
const cacheMercado = { cot: null, cotEm: 0, ind: null, indEm: 0 };
const numBR = v => +String(v).replace(',', '.');
async function sgs(cod, n) { const r = await httpsJSON(`https://api.bcb.gov.br/dados/serie/bcdata.sgs.${cod}/dados/ultimos/${n}?formato=json`, { headers: { 'User-Agent': 'TRAXUP-Imobiliario/1.0' } }); if (r.status !== 200 || !Array.isArray(r.json)) throw Error('BCB ' + r.status); return r.json.map(x => ({ data: x.data.split('/').reverse().join('-'), valor: numBR(x.valor) })); }
// reserva: IPCA e INPC direto do IBGE (SIDRA) quando o Banco Central não responde ou ainda não tem o mês
async function ibgeMensal(ix, periodo) { // periodo: 'last 12' ou '202501-202610'
  const [t, v] = ix.ibge; const r = await httpsJSON(`https://apisidra.ibge.gov.br/values/t/${t}/n1/all/v/${v}/p/${encodeURIComponent(periodo)}`, { headers: { 'User-Agent': 'TRAXUP-Imobiliario/1.0' } });
  if (r.status !== 200 || !Array.isArray(r.json)) throw Error('IBGE ' + r.status);
  return r.json.slice(1).filter(x => /^\d{6}$/.test(x.D3C || '') && x.V && !isNaN(numBR(x.V))).map(x => ({ data: `${x.D3C.slice(0, 4)}-${x.D3C.slice(4)}-01`, valor: numBR(x.V) })).sort((a, b) => a.data.localeCompare(b.data));
}
async function serieMensal(ix, n) { // Banco Central primeiro; IBGE se falhar ou estiver atrasado
  let a = null, fonte = 'Banco Central'; try { a = await sgs(ix.sgs, n); } catch (e) { if (!ix.ibge) throw e; }
  if (ix.ibge) { try { const b = await ibgeMensal(ix, 'last ' + n); if (b.length && (!a || !a.length || b[b.length - 1].data > a[a.length - 1].data)) { a = b; fonte = 'IBGE'; } } catch (e) { if (!a) throw e; } }
  return { a, fonte };
}
async function buscarIndices() {
  const out = await Promise.all(INDICES.map(async ix => {
    try {
      if (ix.taxa) { const a = await sgs(ix.sgs, 1); return { ...ix, ref: a[0]?.data, valor: a[0]?.valor }; }
      const { a, fonte } = await serieMensal(ix, 12); const ult = a[a.length - 1];
      let ac12 = a.length === 12 ? (a.reduce((f, x) => f * (1 + x.valor / 100), 1) - 1) * 100 : null;
      if (ix.sgs12 && fonte === 'Banco Central') { try { const b = await sgs(ix.sgs12, 1); if (b[0]?.data?.slice(0, 7) === ult.data.slice(0, 7)) ac12 = b[0].valor ?? ac12; } catch { } }
      const ano = String(ult.data).slice(0, 4); const noAno = a.filter(x => x.data.startsWith(ano)); const acAno = (noAno.reduce((f, x) => f * (1 + x.valor / 100), 1) - 1) * 100;
      return { ...ix, fonte, ref: ult.data, valor: ult.valor, ac12: ac12 == null ? null : +ac12.toFixed(2), acAno: +acAno.toFixed(2), serie: a.map(x => x.valor) };
    } catch (e) { return { ...ix, erro: true }; }
  }));
  return out;
}
async function buscarCotacoes() {
  const res = { moedas: [], bolsa: [] }; const UA = { 'User-Agent': 'Mozilla/5.0 (TRAXUP-Imobiliario)', Accept: 'application/json' };
  // 1) AwesomeAPI (tempo real). Token opcional em AWESOMEAPI_TOKEN aumenta o limite.
  try {
    const tk = process.env.AWESOMEAPI_TOKEN ? { 'x-api-key': process.env.AWESOMEAPI_TOKEN } : {};
    const r = await httpsJSON('https://economia.awesomeapi.com.br/json/last/USD-BRL,EUR-BRL,GBP-BRL,BTC-BRL', { headers: { ...UA, ...tk } });
    if (r.status === 200 && r.json && r.json.USDBRL) { for (const [k, n] of [['USDBRL', 'Dólar'], ['EURBRL', 'Euro'], ['GBPBRL', 'Libra'], ['BTCBRL', 'Bitcoin']]) { const x = r.json[k]; if (x) res.moedas.push({ id: k, nome: n, compra: numBR(x.bid), venda: numBR(x.ask), varPct: numBR(x.pctChange), max: numBR(x.high), min: numBR(x.low), fonte: 'AwesomeAPI', em: new Date(+x.timestamp * 1000).toISOString() }); } }
    else console.error('[mercado] AwesomeAPI respondeu', r.status, JSON.stringify(r.json).slice(0, 160));
  } catch (e) { console.error('[mercado] AwesomeAPI', e.message); }
  // 2) Reserva: PTAX do Banco Central (dólar, euro, libra) e Binance / Mercado Bitcoin (bitcoin)
  const tem = id => res.moedas.some(m => m.id === id);
  for (const [id, nome, cod] of [['USDBRL', 'Dólar', 1], ['EURBRL', 'Euro', 21619], ['GBPBRL', 'Libra', 21623]]) {
    if (tem(id)) continue;
    try { const a = await sgs(cod, 2); const u = a[a.length - 1], ant = a[a.length - 2]; res.moedas.push({ id, nome, compra: u.valor, venda: u.valor, varPct: ant ? +(((u.valor / ant.valor) - 1) * 100).toFixed(2) : null, max: null, min: null, fonte: 'PTAX BCB ' + u.data.split('-').reverse().join('/'), em: new Date().toISOString() }); }
    catch (e) { console.error('[mercado] PTAX', nome, e.message); }
  }
  if (!tem('BTCBRL')) {
    try { const r = await httpsJSON('https://api.binance.com/api/v3/ticker/24hr?symbol=BTCBRL', { headers: UA }); const x = r.json; if (r.status === 200 && x?.lastPrice) res.moedas.push({ id: 'BTCBRL', nome: 'Bitcoin', compra: numBR(x.bidPrice), venda: numBR(x.askPrice || x.lastPrice), varPct: numBR(x.priceChangePercent), max: numBR(x.highPrice), min: numBR(x.lowPrice), fonte: 'Binance', em: new Date().toISOString() }); else console.error('[mercado] Binance', r.status); } catch (e) { console.error('[mercado] Binance', e.message); }
  }
  if (!tem('BTCBRL')) {
    try { const r = await httpsJSON('https://www.mercadobitcoin.net/api/BTC/ticker/', { headers: UA }); const x = r.json?.ticker; if (x?.last) res.moedas.push({ id: 'BTCBRL', nome: 'Bitcoin', compra: numBR(x.buy), venda: numBR(x.sell || x.last), varPct: null, max: numBR(x.high), min: numBR(x.low), fonte: 'Mercado Bitcoin', em: new Date().toISOString() }); } catch (e) { console.error('[mercado] Mercado Bitcoin', e.message); }
  }
  const ordem = ['USDBRL', 'EURBRL', 'GBPBRL', 'BTCBRL']; res.moedas.sort((a, b) => ordem.indexOf(a.id) - ordem.indexOf(b.id));
  for (const [sym, nome] of [['^BVSP', 'Ibovespa'], ['^GSPC', 'S&P 500'], ['IFIX.SA', 'IFIX (fundos imobiliários)']]) {
    try {
      const r = await httpsJSON(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=1mo&interval=1d`, { headers: { 'User-Agent': 'Mozilla/5.0 (TRAXUP-Imobiliario)' } });
      const m = r.json?.chart?.result?.[0]; if (!m) { console.error('[mercado] Yahoo', sym, r.status); continue; } const fech = (m.indicators?.quote?.[0]?.close || []).filter(v => v != null);
      const atual = m.meta.regularMarketPrice ?? fech[fech.length - 1], ant = m.meta.chartPreviousClose ?? m.meta.previousClose ?? fech[fech.length - 2];
      res.bolsa.push({ id: sym, nome, pontos: atual, varPct: ant ? +(((atual / ant) - 1) * 100).toFixed(2) : null, serie: fech.slice(-22), em: new Date((m.meta.regularMarketTime || Date.now() / 1000) * 1000).toISOString() });
    } catch (e) { console.error('[mercado] Yahoo', sym, e.message); }
  }
  return res;
}
async function dadosMercado(forcar = false) {
  const agora = Date.now();
  if (forcar || !cacheMercado.cot || agora - cacheMercado.cotEm > (cacheMercado.cot?.moedas?.length ? 10 * 60e3 : 2 * 60e3)) { const c = await buscarCotacoes(); if (c.moedas.length || c.bolsa.length || !cacheMercado.cot) { cacheMercado.cot = c; cacheMercado.cotEm = agora; } }
  if (forcar || !cacheMercado.ind || agora - cacheMercado.indEm > 6 * 3600e3) { const i = await buscarIndices(); if (i.some(x => !x.erro) || !cacheMercado.ind) { cacheMercado.ind = i; cacheMercado.indEm = agora; } }
  return { ...cacheMercado.cot, indices: cacheMercado.ind, atualizadoEm: new Date(cacheMercado.cotEm).toISOString(), indicesEm: new Date(cacheMercado.indEm).toISOString() };
}

/* ---------- E-mail (SMTP sem dependências) — usado na redefinição de senha ---------- */
const SMTP = { host: process.env.SMTP_HOST || '', port: +(process.env.SMTP_PORT || 465), user: process.env.SMTP_USER || '', pass: process.env.SMTP_PASS || '', from: process.env.SMTP_FROM || process.env.SMTP_USER || '', nome: process.env.SMTP_NOME || 'TRAXUP Imobiliário' };
const smtpOk = () => !!(SMTP.host && SMTP.user && SMTP.pass && SMTP.from);
const APP_URL = (process.env.APP_URL || '').replace(/\/+$/, '');
const b64u = s => Buffer.from(String(s), 'utf8').toString('base64');
const hdr = s => /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64u(s)}?=`;
function conexaoSmtp(sock) {
  // lê respostas SMTP (inclusive multilinha "250-...") e devolve uma por vez
  let buf = '', linhas = [], espera = null, falha = null;
  const entregar = () => { if (!espera) return; const i = linhas.findIndex(l => /^\d{3} /.test(l) || /^\d{3}$/.test(l)); if (i < 0) return; const bloco = linhas.splice(0, i + 1); const r = espera; espera = null; r({ cod: +bloco[i].slice(0, 3), texto: bloco.join(' | ') }); };
  const onData = d => { buf += d.toString('utf8'); let i; while ((i = buf.indexOf('\r\n')) >= 0) { linhas.push(buf.slice(0, i)); buf = buf.slice(i + 2); } entregar(); };
  const onErr = e => { falha = e; if (espera) { const r = espera; espera = null; r({ cod: 0, texto: e.message }); } };
  sock.on('data', onData); sock.on('error', onErr);
  return {
    ler: () => new Promise(r => { if (falha) return r({ cod: 0, texto: falha.message }); espera = r; entregar(); }),
    soltar: () => { sock.off('data', onData); sock.off('error', onErr); }
  };
}
async function enviarEmail({ para, assunto, html, texto }) {
  if (!smtpOk()) throw Object.assign(Error('Envio de e-mail não configurado no servidor (SMTP).'), { status: 503 });
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(para)) throw Object.assign(Error('E-mail do destinatário inválido.'), { status: 400 });
  const dominio = SMTP.from.split('@')[1] || 'traxup.com.br', fronteira = 'tx' + crypto.randomBytes(8).toString('hex');
  const corpo = [`From: ${hdr(SMTP.nome)} <${SMTP.from}>`, `To: <${para}>`, `Subject: ${hdr(assunto)}`, `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`, `Message-ID: <${crypto.randomBytes(12).toString('hex')}@${dominio}>`, 'MIME-Version: 1.0', 'Auto-Submitted: auto-generated', `Content-Type: multipart/alternative; boundary="${fronteira}"`, '',
    `--${fronteira}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64u(texto).replace(/.{76}/g, '$&\r\n'), `--${fronteira}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64u(html).replace(/.{76}/g, '$&\r\n'), `--${fronteira}--`, ''].join('\r\n');
  const modo = (process.env.SMTP_SEGURANCA || (SMTP.port === 465 ? 'ssl' : 'starttls')).toLowerCase(), ssl = modo === 'ssl';
  let sock = await new Promise((ok, fail) => { const s = ssl ? tls.connect({ host: SMTP.host, port: SMTP.port, servername: SMTP.host }, () => ok(s)) : net.connect({ host: SMTP.host, port: SMTP.port }, () => ok(s)); s.once('error', fail); s.setTimeout(30000, () => s.destroy(Error('Tempo esgotado ao falar com o servidor de e-mail.'))); });
  let c = conexaoSmtp(sock);
  const passo = async (linha, esperado) => { if (linha !== null) sock.write(linha + '\r\n'); const r = await c.ler(); if (!esperado.includes(r.cod)) throw Object.assign(Error(`Servidor de e-mail recusou: ${r.texto.slice(0, 200)}`), { status: 502 }); return r; };
  try {
    await passo(null, [220]); await passo('EHLO ' + dominio, [250]);
    if (modo === 'starttls') { await passo('STARTTLS', [220]); c.soltar(); sock = await new Promise((ok, fail) => { const s = tls.connect({ socket: sock, servername: SMTP.host }, () => ok(s)); s.once('error', fail); }); c = conexaoSmtp(sock); await passo('EHLO ' + dominio, [250]); }
    await passo('AUTH LOGIN', [334]); await passo(b64u(SMTP.user), [334]); await passo(b64u(SMTP.pass), [235]);
    await passo(`MAIL FROM:<${SMTP.from}>`, [250]); await passo(`RCPT TO:<${para}>`, [250, 251]); await passo('DATA', [354]);
    await passo(corpo.replace(/\r\n\./g, '\r\n..') + '\r\n.', [250]);
    sock.write('QUIT\r\n'); return true;
  } finally { setTimeout(() => { try { sock.destroy(); } catch { } }, 500); }
}
function emailRedefinicao({ nome, link, area }) {
  const logo = (APP_URL || '') + '/email-logo.jpg'; const p0 = String(nome || '').trim().split(/\s+/)[0] || ''; const primeiro = p0 ? p0.charAt(0).toUpperCase() + p0.slice(1).toLowerCase() : 'tudo bem';
  const html = `<!DOCTYPE html><html lang="pt-BR"><body style="margin:0;background:#EEF2FA;font-family:Arial,Helvetica,sans-serif;color:#0A1A3A"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#EEF2FA;padding:28px 12px"><tr><td align="center">
  <table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#ffffff;border-radius:14px;overflow:hidden;box-shadow:0 6px 24px rgba(10,36,99,.12)">
  <tr><td style="background:#0E3FA6;padding:18px 24px" align="left">${APP_URL ? `<img src="${logo}" alt="TRAXUP" height="56" style="display:block;height:56px;border:0">` : '<b style="color:#fff;font-size:22px">TRAX<span style="color:#FF9F1C">UP</span></b>'}</td></tr>
  <tr><td style="padding:30px 32px 8px"><p style="margin:0 0 6px;font-size:13px;letter-spacing:1.5px;color:#1B4DCC;font-weight:bold;text-transform:uppercase">${area}</p><h1 style="margin:0 0 14px;font-size:24px;color:#0A1A3A">Redefinição de senha</h1>
  <p style="font-size:15px;line-height:1.6;margin:0 0 14px">Olá, ${primeiro}! Recebemos um pedido para criar uma nova senha de acesso. Clique no botão abaixo para escolher a nova senha:</p>
  <p style="margin:24px 0" align="center"><a href="${link}" style="display:inline-block;background:#2563FF;color:#ffffff;text-decoration:none;font-weight:bold;font-size:16px;padding:14px 30px;border-radius:10px">Criar nova senha</a></p>
  <p style="font-size:13.5px;line-height:1.6;color:#4A5A7A;margin:0 0 10px">O link vale por <b>1 hora</b> e só pode ser usado uma vez. Se você não pediu a troca, ignore este e-mail: a sua senha atual continua valendo.</p>
  <p style="font-size:12px;line-height:1.5;color:#7A8AA8;margin:16px 0 0;word-break:break-all">Se o botão não abrir, copie e cole no navegador:<br>${link}</p></td></tr>
  <tr><td style="padding:22px 32px 26px"><hr style="border:0;border-top:1px solid #E3E8F2;margin:0 0 14px"><p style="font-size:11.5px;color:#8A98B4;margin:0">TRAXUP Imobiliário · Tecnologia que impulsiona negócios<br>Mensagem automática — não responda este e-mail.</p></td></tr></table></td></tr></table></body></html>`;
  const texto = `Olá, ${primeiro}!\n\nRecebemos um pedido para criar uma nova senha de acesso (${area}).\nAbra o link abaixo para escolher a nova senha (vale por 1 hora, uso único):\n\n${link}\n\nSe você não pediu a troca, ignore este e-mail.\n\nTRAXUP Imobiliário — mensagem automática, não responda.`;
  return { html, texto };
}
function limparResets() { const n = Date.now(); for (const [k, r] of Object.entries(db.resets)) if (r.exp < n) delete db.resets[k]; }
async function pedirRedefinicao(req, tipo, email) {
  const e = String(email || '').trim().toLowerCase(); if (!e) return;
  let alvo = null, nome = '';
  if (tipo === 'cliente') { const cid = Object.keys(db.portal).find(k => db.portal[k].email === e); if (cid && db.portal[cid].ativo !== false && db.clientes[cid]) { alvo = cid; nome = db.clientes[cid].nome; } }
  else { const u = Object.values(db.usuarios).find(x => x.ativo !== false && ((x.email || '').toLowerCase() === e || (x.login || '').toLowerCase() === e)); if (u && u.email) { alvo = u.id; nome = u.nome; } }
  if (!alvo) return; // não revela se o e-mail existe
  limparResets(); for (const [k, r] of Object.entries(db.resets)) if (r.tipo === tipo && r.id === alvo) delete db.resets[k];
  const token = atual().codigo + '.' + crypto.randomBytes(32).toString('base64url'); db.resets[crypto.createHash('sha256').update(token).digest('hex')] = { tipo, id: alvo, exp: Date.now() + 3600e3 }; persist();
  const base = APP_URL || ('https://' + String(req.headers.host || '').replace(/[^\w.:-]/g, ''));
  const link = `${base}${tipo === 'cliente' ? '/painel-cliente' : ''}/redefinir-senha?t=${token}`;
  const destino = tipo === 'cliente' ? db.portal[alvo].email : db.usuarios[alvo].email;
  const { html, texto } = emailRedefinicao({ nome, link, area: tipo === 'cliente' ? 'Área do Cliente' : 'TRAXUP Imobiliário' });
  await enviarEmail({ para: destino, assunto: 'Redefinição de senha — TRAXUP Imobiliário', html, texto });
}
function redefinirSenha(token, nova) {
  limparResets(); const h = crypto.createHash('sha256').update(String(token || '')).digest('hex'); const r = db.resets[h];
  if (!r) throw Object.assign(Error('Este link expirou ou já foi usado. Peça um novo em "Esqueci minha senha".'), { status: 400 });
  if (String(nova || '').length < 6) throw Object.assign(Error('A nova senha precisa ter 6 caracteres ou mais.'), { status: 400 });
  const salt = crypto.randomBytes(16).toString('hex'), hash = pbkdf2(String(nova), salt);
  if (r.tipo === 'cliente') { const a = db.portal[r.id]; if (!a) throw Object.assign(Error('Acesso não encontrado.'), { status: 400 }); Object.assign(a, { salt, hash }); delete a.trocarSenha; notificar('senha', db.clientes[r.id], 'redefiniu a senha do painel pelo e-mail'); }
  else { const u = db.usuarios[r.id]; if (!u) throw Object.assign(Error('Usuário não encontrado.'), { status: 400 }); Object.assign(u, { salt, hash }); }
  delete db.resets[h]; for (const [t, s] of sessions) if ((s.tn || TENANT_PADRAO) === atual().codigo && ((r.tipo === 'cliente' && s.tipo === 'cliente' && s.clienteId === r.id) || (r.tipo !== 'cliente' && s.tipo !== 'cliente' && s.userId === r.id))) sessions.delete(t);
  saveSessions(); persist(); return r.tipo;
}

/* ---------- Contratos assinados (PDF anexado; assinatura gov.br feita no assinador.iti.br) ---------- */
const MAX_PDF = 15 * 1024 * 1024;
function salvarPdf(vendaId, base64) {
  const buf = Buffer.from(String(base64 || '').replace(/^data:[^,]*,/, ''), 'base64');
  if (!buf.length) throw Object.assign(Error('Arquivo vazio.'), { status: 400 });
  if (buf.length > MAX_PDF) throw Object.assign(Error('O PDF passa de 15 MB.'), { status: 413 });
  if (buf.slice(0, 5).toString() !== '%PDF-') throw Object.assign(Error('Envie o contrato em PDF (o assinador do gov.br devolve o arquivo em PDF).'), { status: 400 });
  const dir = path.join(atual().ctDir, vendaId.replace(/[^\w.-]/g, '_')); fs.mkdirSync(dir, { recursive: true });
  const nome = `assinado_${Date.now()}.pdf`; fs.writeFileSync(path.join(dir, nome), buf);
  return { arquivo: nome, tamanho: buf.length, hash: crypto.createHash('sha256').update(buf).digest('hex') };
}
function lerPdf(vendaId) {
  const a = db.assinaturas[vendaId]; if (!a?.arquivo) return null;
  const f = path.join(atual().ctDir, vendaId.replace(/[^\w.-]/g, '_'), a.arquivo); return fs.existsSync(f) ? fs.readFileSync(f) : null;
}
const enviarPdf = (res, buf, nome) => { res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${nome}"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(buf); };
function historicoAss(a, acao, quem) { (a.historico ||= []).push({ data: new Date().toISOString(), acao, quem }); if (a.historico.length > 50) a.historico = a.historico.slice(-50); }
/* ==========================================================================
   Painel Gerencial TRAXUP (/painelgerencial) — clientes do SaaS, contratos e mensalidades.
   Base própria em DATA_DIR/controle.json; login próprio (gestores), separado dos usuários dos clientes.
   ========================================================================== */
const CTRL_FILE = path.join(DATA_DIR, 'controle.json');
let controle = {}; try { controle = JSON.parse(fs.readFileSync(CTRL_FILE, 'utf8')); } catch { controle = {}; }
controle.gestores ||= {}; controle.clientes ||= {}; controle.cobrancas ||= {}; controle.logs ||= [];
let ctrlTimer = null;
function gravarControle() { clearTimeout(ctrlTimer); ctrlTimer = null; const tmp = CTRL_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(controle), { mode: 0o600 }); fs.renameSync(tmp, CTRL_FILE); }
function salvarControle() { clearTimeout(ctrlTimer); ctrlTimer = setTimeout(gravarControle, 150); }
function backupControle() { try { const dir = path.join(DATA_DIR, 'backups-controle'); fs.mkdirSync(dir, { recursive: true }); const f = path.join(dir, `controle_${new Date().toISOString().slice(0, 10)}.json`); if (!fs.existsSync(f)) fs.writeFileSync(f, JSON.stringify(controle)); const all = fs.readdirSync(dir).filter(x => /^controle_.*\.json$/.test(x)).sort(); for (const old of all.slice(0, -60)) fs.unlinkSync(path.join(dir, old)); } catch (e) { console.error('[backup controle]', e.message); } }
setInterval(backupControle, 3600e3).unref(); backupControle();
// a base que já existia entra no painel como o cliente padrão (sem mexer nos dados dela)
// se o código da base padrão mudou (ex.: "principal" → "1000"), leva o cadastro, as cobranças e as sessões para o código novo
// e guarda o código antigo como apelido, para quem ainda digita ou tem o código antigo salvo no navegador
controle.apelidos ||= {};
for (const [cod, c] of Object.entries(controle.clientes)) if (c.padrao && cod !== TENANT_PADRAO && !controle.clientes[TENANT_PADRAO]) {
  controle.clientes[TENANT_PADRAO] = { ...c, codigo: TENANT_PADRAO, codigoAnterior: cod }; delete controle.clientes[cod]; controle.apelidos[cod] = TENANT_PADRAO;
  for (const x of Object.values(controle.cobrancas)) if (x.codigo === cod) x.codigo = TENANT_PADRAO;
  for (const l of controle.logs) if (l.codigo === cod) l.codigo = TENANT_PADRAO;
  for (const s of sessions.values()) if (s.tn === cod) s.tn = TENANT_PADRAO; saveSessions();
  controle.logs.unshift({ data: new Date().toISOString(), gestor: 'Sistema', acao: `Código da base principal alterado de ${cod} para ${TENANT_PADRAO}`, codigo: TENANT_PADRAO });
  gravarControle(); console.log(`[gestão] código da base principal: ${cod} → ${TENANT_PADRAO}`);
}
function proximoCodigo() {
  let n = Math.max(1000, +TENANT_PADRAO || 0);
  for (const k of Object.keys(controle.clientes)) if (CODIGO_NUM_RE.test(k)) n = Math.max(n, +k);
  try { for (const k of fs.readdirSync(path.join(DATA_DIR, 'clientes'))) if (CODIGO_NUM_RE.test(k)) n = Math.max(n, +k); } catch { }
  return String(n + 1);
}
if (!controle.clientes[TENANT_PADRAO]) { controle.clientes[TENANT_PADRAO] = { codigo: TENANT_PADRAO, razao: 'Cliente principal (base atual)', fantasia: '', status: 'Ativo', implantacao: 0, mensalidade: 0, diaVenc: 10, inicio: new Date().toISOString().slice(0, 10), funcionalidades: 'todas', criadoEm: new Date().toISOString(), padrao: true }; gravarControle(); }

// primeiro gestor do painel: GESTAO_LOGIN / GESTAO_SENHA no .env (usado só enquanto não existe nenhum gestor)
if (!Object.keys(controle.gestores).length && process.env.GESTAO_LOGIN && String(process.env.GESTAO_SENHA || '').length >= 8) {
  const salt = crypto.randomBytes(16).toString('hex'), id = crypto.randomUUID();
  controle.gestores[id] = { id, nome: process.env.GESTAO_NOME || process.env.GESTAO_LOGIN, login: process.env.GESTAO_LOGIN.trim(), email: '', ativo: true, salt, hash: pbkdf2(process.env.GESTAO_SENHA, salt), criadoEm: new Date().toISOString() };
  gravarControle(); console.log('[gestão] gestor inicial criado:', process.env.GESTAO_LOGIN, '— apague GESTAO_SENHA do .env');
}
const STATUS_CLIENTE = ['Ativo', 'Trial', 'Demonstração', 'Bloqueado', 'Cancelado'];
const bloqueado = codigo => ['Bloqueado', 'Cancelado'].includes(controle.clientes[codigo]?.status);
const MSG_BLOQUEIO = 'O acesso desta empresa está suspenso. Fale com a TRAXUP para regularizar.';
function logGestao(gestor, acao, codigo = '') { controle.logs.unshift({ data: new Date().toISOString(), gestor: gestor?.nome || '', acao, codigo }); controle.logs = controle.logs.slice(0, 1000); }
function gestorDa(req) {
  const t = (req.headers.authorization || '').replace(/^Bearer\s+/i, ''); const s = sessions.get(t);
  if (!s || s.tipo !== 'gestor' || s.exp < Date.now()) return null; const g = controle.gestores[s.gestorId]; if (!g || g.ativo === false) return null; return { g, t };
}
const cents = v => { if (typeof v === 'number') return Math.round(v); const s = String(v ?? '').replace(/[^\d,.-]/g, ''); const n = s.includes(',') ? +s.replace(/\./g, '').replace(',', '.') : +s; return Number.isFinite(n) ? Math.round(n * 100) : 0; };
const txt = (v, n = 200) => String(v ?? '').trim().slice(0, n);
const dataOk = d => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));
function novaFilial(f) { return { id: crypto.randomUUID(), nome: txt(f.nome, 120), razao: txt(f.razao || f.nome, 160), cnpj: txt(f.cnpj, 20), cidade: txt(f.cidade, 80), uf: txt(f.uf, 2).toUpperCase(), telefone: txt(f.telefone, 30), email: txt(f.email, 120), multa: 2, jurosMes: 1, bb: { carteira: '17', variacao: '35' }, criadoEm: new Date().toISOString() }; }
function usuarioAdmin({ nome, login, email, senha }) { const salt = crypto.randomBytes(16).toString('hex'); return { id: crypto.randomUUID(), nome: txt(nome, 120) || txt(login, 60), login: txt(login, 60), email: txt(email, 120).toLowerCase(), perfil: 'Administrador', filiais: ['*'], ativo: true, salt, hash: pbkdf2(String(senha), salt), criadoEm: new Date().toISOString() }; }
function resumoTenant(codigo) {
  const t = abrirTenant(codigo); if (!t) return { semBase: true };
  const b = t.db, us = Object.values(b.usuarios || {});
  const ult = us.map(u => u.ultimoAcesso || '').sort().pop() || '';
  return { filiais: Object.values(b.filiais || {}).map(f => ({ id: f.id, nome: f.nome, cnpj: f.cnpj, cidade: f.cidade, uf: f.uf })), usuarios: us.length, admins: us.filter(u => u.perfil === 'Administrador').map(u => ({ id: u.id, nome: u.nome, login: u.login, email: u.email, ativo: u.ativo !== false, ultimoAcesso: u.ultimoAcesso || '' })), lotes: Object.keys(b.lotes || {}).length, vendas: Object.keys(b.vendas || {}).length, clientes: Object.keys(b.clientes || {}).length, ultimoAcesso: ult };
}
function encerrarSessoesDo(codigo) { for (const [t, s] of sessions) if (s.tipo !== 'gestor' && (s.tn || TENANT_PADRAO) === codigo) sessions.delete(t); saveSessions(); }
// Demonstração: limpa os dados (mantém filiais e usuários); no próximo acesso o sistema recarrega os dados de exemplo
function restaurarDemo(codigo) {
  const t = abrirTenant(codigo); if (!t) return;
  for (const c of COLS) if (!['filiais', 'usuarios', 'config'].includes(c)) t.db[c] = {};
  t.db.portal = {}; t.db.resets = {}; gravarTenant(t);
  for (const [k, s] of sessions) if (s.tipo === 'cliente' && (s.tn || TENANT_PADRAO) === codigo) sessions.delete(k); saveSessions();
}
let ultimoResetDemo = '';
setInterval(() => { // 03h (horário de Brasília): restaura as demonstrações com reset diário
  const agora = new Date(Date.now() - 3 * 3600e3), dia = agora.toISOString().slice(0, 10);
  if (agora.getUTCHours() !== 3 || ultimoResetDemo === dia) return; ultimoResetDemo = dia;
  for (const c of Object.values(controle.clientes)) if (c.status === 'Demonstração' && c.resetDiario !== false && c.codigo !== TENANT_PADRAO) { try { restaurarDemo(c.codigo); encerrarSessoesDo(c.codigo); console.log('[demo] restaurada', c.codigo); } catch (e) { console.error('[demo]', c.codigo, e.message); } }
}, 10 * 60e3).unref();

function situacaoCobranca(c) { if (c.status === 'Paga' || c.status === 'Cancelada') return c.status; return c.venc < new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10) ? 'Atrasada' : 'Aberta'; }
function dadosGestao() {
  const clientes = Object.values(controle.clientes).map(c => ({ ...c, base: resumoTenant(c.codigo) })).sort((a, b) => (a.padrao ? -1 : b.padrao ? 1 : (a.razao || '').localeCompare(b.razao || '')));
  const cobrancas = Object.values(controle.cobrancas).map(c => ({ ...c, situacao: situacaoCobranca(c) })).sort((a, b) => (b.venc || '').localeCompare(a.venc || ''));
  return { clientes, cobrancas, gestores: Object.values(controle.gestores).map(semSegredo), logs: controle.logs.slice(0, 200), padrao: TENANT_PADRAO, proximoCodigo: proximoCodigo(), statusOpcoes: STATUS_CLIENTE };
}
function gerarMensalidades(comp, gestor) {
  if (!/^\d{4}-\d{2}$/.test(comp)) throw Object.assign(Error('Informe o mês no formato AAAA-MM.'), { status: 400 });
  const [a, m] = comp.split('-').map(Number), ultimoDia = new Date(Date.UTC(a, m, 0)).getUTCDate(); let n = 0;
  for (const c of Object.values(controle.clientes)) {
    if (!['Ativo', 'Bloqueado'].includes(c.status) || !(c.mensalidade > 0)) continue;
    if (c.inicio && c.inicio.slice(0, 7) > comp) continue;
    if (Object.values(controle.cobrancas).some(x => x.codigo === c.codigo && x.tipo === 'Mensalidade' && x.competencia === comp && x.status !== 'Cancelada')) continue;
    const dia = Math.min(Math.max(+c.diaVenc || 10, 1), ultimoDia); const id = 'cb_' + crypto.randomBytes(6).toString('hex');
    controle.cobrancas[id] = { id, codigo: c.codigo, cliente: c.fantasia || c.razao, tipo: 'Mensalidade', competencia: comp, descricao: `Mensalidade ${String(m).padStart(2, '0')}/${a}`, valor: c.mensalidade, venc: `${comp}-${String(dia).padStart(2, '0')}`, status: 'Aberta', criadoEm: new Date().toISOString(), criadoPor: gestor.nome }; n++;
  }
  logGestao(gestor, `Gerou ${n} mensalidade(s) de ${comp}`); salvarControle(); return n;
}
async function rotaGestao(req, res, p, ip) {
  if (p === '/api/gestao/status') return send(res, 200, { setupNeeded: !Object.keys(controle.gestores).length });
  if (p === '/api/gestao/login' && req.method === 'POST') {
    if (limitarLogin('gestao:' + ip)) return send(res, 429, { error: 'Muitas tentativas. Aguarde 15 minutos.' });
    const { login, senha } = await readJSON(req, 1e4); const l = String(login || '').trim().toLowerCase();
    const g = Object.values(controle.gestores).find(x => x.login.toLowerCase() === l || (x.email && x.email.toLowerCase() === l));
    if (!g || g.ativo === false || !safeEq(pbkdf2(String(senha || ''), g.salt), g.hash)) return send(res, 401, { error: 'Login ou senha inválidos.' });
    const t = crypto.randomBytes(32).toString('hex'); sessions.set(t, { tipo: 'gestor', gestorId: g.id, exp: Date.now() + 8 * 3600e3 }); saveSessions();
    g.ultimoAcesso = new Date().toISOString(); salvarControle(); tentativas.delete('gestao:' + ip); return send(res, 200, { token: t, gestor: semSegredo(g) });
  }
  const ses = gestorDa(req); if (!ses) return send(res, 401, { error: 'Sessão expirada. Entre novamente.' }); const G = ses.g;
  if (p === '/api/gestao/logout') { sessions.delete(ses.t); saveSessions(); return send(res, 200, { ok: true }); }
  if (p === '/api/gestao/dados' && req.method === 'GET') return send(res, 200, { ...dadosGestao(), eu: semSegredo(G) }, { 'Cache-Control': 'no-store' });
  if (p === '/api/gestao/cnpj' && req.method === 'GET') { // busca automática do CNPJ (BrasilAPI, com reserva no CNPJ.ws)
    const cnpj = String(new URL(req.url, 'http://x').searchParams.get('cnpj') || '').replace(/\D/g, '');
    if (cnpj.length !== 14) return send(res, 400, { error: 'CNPJ deve ter 14 números.' });
    const tel = (...xs) => xs.map(x => String(x || '').replace(/\D/g, '')).find(x => x.length >= 10) || '';
    try {
      const r = await httpsJSON('https://brasilapi.com.br/api/cnpj/v1/' + cnpj, { headers: { 'User-Agent': 'TRAXUP-Imob' } });
      if (r.status === 200 && r.json?.razao_social) { const j = r.json; return send(res, 200, { razao: j.razao_social, fantasia: j.nome_fantasia || '', email: (j.email || '').toLowerCase(), telefone: tel(j.ddd_telefone_1, j.ddd_telefone_2), cidade: j.municipio || '', uf: j.uf || '', responsavel: j.qsa?.[0]?.nome_socio || '', situacao: j.descricao_situacao_cadastral || '' }); }
      if (r.status === 404) return send(res, 404, { error: 'CNPJ não encontrado na Receita.' });
    } catch (e) { console.error('[cnpj brasilapi]', e.message); }
    try {
      const r = await httpsJSON('https://publica.cnpj.ws/cnpj/' + cnpj, { headers: { 'User-Agent': 'TRAXUP-Imob' } });
      if (r.status === 200 && r.json?.razao_social) { const j = r.json, e = j.estabelecimento || {}; return send(res, 200, { razao: j.razao_social, fantasia: e.nome_fantasia || '', email: (e.email || '').toLowerCase(), telefone: tel((e.ddd1 || '') + (e.telefone1 || ''), (e.ddd2 || '') + (e.telefone2 || '')), cidade: e.cidade?.nome || '', uf: e.estado?.sigla || '', responsavel: j.socios?.[0]?.nome || '', situacao: e.situacao_cadastral || '' }); }
      if (r.status === 404) return send(res, 404, { error: 'CNPJ não encontrado na Receita.' });
    } catch (e) { console.error('[cnpj cnpj.ws]', e.message); }
    return send(res, 502, { error: 'Não consegui consultar o CNPJ agora. Preencha manualmente ou tente de novo.' });
  }
  if (req.method !== 'POST') return send(res, 405, { error: 'Método não permitido.' });
  const body = await readJSON(req, 1e5);

  if (p === '/api/gestao/cliente') { // criar ou editar cliente
    const codigo = String(body.codigo || '').trim().toLowerCase() || (body.novo ? proximoCodigo() : ''); const existe = controle.clientes[codigo];
    if (body.novo && !CODIGO_NUM_RE.test(codigo)) return send(res, 400, { error: 'Código inválido: use só números, de 4 a 8 dígitos (ex.: 1001).' });
    if (!CODIGO_RE.test(codigo)) return send(res, 400, { error: 'Código inválido.' });
    if (body.novo && controle.apelidos?.[codigo]) return send(res, 400, { error: `O código "${codigo}" já está em uso.` });
    if (body.novo && (existe || fs.existsSync(path.join(dirDoTenant(codigo), 'db.json')))) return send(res, 400, { error: `O código "${codigo}" já está em uso.` });
    if (!body.novo && !existe) return send(res, 404, { error: 'Cliente não encontrado.' });
    if (!txt(body.razao)) return send(res, 400, { error: 'Informe a razão social ou nome do cliente.' });
    const status = STATUS_CLIENTE.includes(body.status) ? body.status : (existe?.status || 'Ativo');
    if (codigo === TENANT_PADRAO && ['Bloqueado', 'Cancelado', 'Demonstração'].includes(status)) return send(res, 400, { error: 'O cliente principal não pode ser bloqueado, cancelado nem virar demonstração por aqui.' });
    const dados = { codigo, razao: txt(body.razao, 160), fantasia: txt(body.fantasia, 120), cnpj: txt(body.cnpj, 20), responsavel: txt(body.responsavel, 120), email: txt(body.email, 120).toLowerCase(), telefone: txt(body.telefone, 30), cidade: txt(body.cidade, 80), uf: txt(body.uf, 2).toUpperCase(), status,
      implantacao: cents(body.implantacao), implantacaoParcelas: Math.min(Math.max(+body.implantacaoParcelas || 1, 1), 24), mensalidade: cents(body.mensalidade), diaVenc: Math.min(Math.max(+body.diaVenc || 10, 1), 31), inicio: dataOk(body.inicio) ? body.inicio : (existe?.inicio || new Date().toISOString().slice(0, 10)),
      funcionalidades: 'todas', resetDiario: body.resetDiario !== false, obs: txt(body.obs, 1000), motivoBloqueio: ['Bloqueado', 'Cancelado'].includes(status) ? txt(body.motivoBloqueio, 300) : '' };
    if (body.novo) {
      const adm = body.admin || {}; const filiais = (Array.isArray(body.filiais) ? body.filiais : []).filter(f => txt(f?.nome));
      if (!filiais.length) return send(res, 400, { error: 'Cadastre pelo menos uma filial.' });
      if (!txt(adm.login) || String(adm.senha || '').length < 6) return send(res, 400, { error: 'Informe o login do administrador e uma senha inicial com 6 caracteres ou mais.' });
      const t = abrirTenant(codigo, true);
      for (const f of filiais) { const fil = novaFilial(f); t.db.filiais[fil.id] = fil; }
      const u = usuarioAdmin(adm); t.db.usuarios[u.id] = u; gravarTenant(t);
      controle.clientes[codigo] = { ...dados, criadoEm: new Date().toISOString(), criadoPor: G.nome };
      if (dados.implantacao > 0 && body.gerarImplantacao !== false) { // implantação (à vista ou parcelada)
        const n = dados.implantacaoParcelas, base = Math.floor(dados.implantacao / n), resto = dados.implantacao - base * n; const ini = dataOk(body.vencImplantacao) ? body.vencImplantacao : dados.inicio;
        for (let i = 0; i < n; i++) { const d = new Date(ini + 'T12:00:00Z'); d.setUTCMonth(d.getUTCMonth() + i); const id = 'cb_' + crypto.randomBytes(6).toString('hex');
          controle.cobrancas[id] = { id, codigo, cliente: dados.fantasia || dados.razao, tipo: 'Implantação', descricao: n > 1 ? `Implantação ${i + 1}/${n}` : 'Implantação', valor: base + (i === 0 ? resto : 0), venc: d.toISOString().slice(0, 10), status: 'Aberta', criadoEm: new Date().toISOString(), criadoPor: G.nome }; }
      }
      logGestao(G, `Cadastrou o cliente ${dados.razao} (${filiais.length} filial(is), admin ${u.login})`, codigo);
    } else {
      const antes = existe.status; Object.assign(existe, dados, { atualizadoEm: new Date().toISOString(), atualizadoPor: G.nome });
      if (antes !== status) { logGestao(G, `Status: ${antes} → ${status}`, codigo); if (bloqueado(codigo)) encerrarSessoesDo(codigo); }
      else logGestao(G, 'Editou o cadastro', codigo);
    }
    gravarControle(); return send(res, 200, { ok: true, codigo });
  }
  const mC = p.match(/^\/api\/gestao\/cliente\/([a-z0-9]{2,20})\/(filial|admin|demo-restaurar)$/);
  if (mC) {
    const [, codigo, acao] = mC; const c = controle.clientes[codigo]; if (!c) return send(res, 404, { error: 'Cliente não encontrado.' });
    const t = abrirTenant(codigo, true);
    if (acao === 'filial') { if (!txt(body.nome)) return send(res, 400, { error: 'Informe o nome da filial.' }); const fil = novaFilial(body); t.db.filiais[fil.id] = fil; gravarTenant(t); logGestao(G, `Adicionou a filial ${fil.nome}`, codigo); salvarControle(); return send(res, 200, { ok: true }); }
    if (acao === 'admin') { // cria um administrador ou redefine a senha de um existente
      if (String(body.senha || '').length < 6) return send(res, 400, { error: 'A senha precisa ter 6 caracteres ou mais.' });
      const l = txt(body.login, 60).toLowerCase(); if (!l) return send(res, 400, { error: 'Informe o login.' });
      let u = Object.values(t.db.usuarios).find(x => (x.login || '').toLowerCase() === l);
      if (u) { u.salt = crypto.randomBytes(16).toString('hex'); u.hash = pbkdf2(String(body.senha), u.salt); u.ativo = true; for (const [k, s] of sessions) if (s.userId === u.id && (s.tn || TENANT_PADRAO) === codigo) sessions.delete(k); saveSessions(); logGestao(G, `Redefiniu a senha de ${u.login}`, codigo); }
      else { u = usuarioAdmin({ nome: body.nome, login: body.login, email: body.email, senha: body.senha }); t.db.usuarios[u.id] = u; logGestao(G, `Criou o administrador ${u.login}`, codigo); }
      gravarTenant(t); salvarControle(); return send(res, 200, { ok: true });
    }
    if (acao === 'demo-restaurar') { if (c.status !== 'Demonstração') return send(res, 400, { error: 'Só é possível restaurar clientes com status Demonstração.' }); restaurarDemo(codigo); logGestao(G, 'Restaurou a demonstração', codigo); salvarControle(); return send(res, 200, { ok: true }); }
  }
  if (p === '/api/gestao/cobranca') { // criar ou editar cobrança avulsa
    const c = controle.clientes[body.codigo]; if (!c) return send(res, 404, { error: 'Cliente não encontrado.' });
    if (!dataOk(body.venc)) return send(res, 400, { error: 'Informe o vencimento.' }); const valor = cents(body.valor); if (valor <= 0) return send(res, 400, { error: 'Informe o valor.' });
    const id = controle.cobrancas[body.id] ? body.id : 'cb_' + crypto.randomBytes(6).toString('hex'); const old = controle.cobrancas[id] || { criadoEm: new Date().toISOString(), criadoPor: G.nome, status: 'Aberta' };
    controle.cobrancas[id] = { ...old, id, codigo: c.codigo, cliente: c.fantasia || c.razao, tipo: ['Mensalidade', 'Implantação', 'Avulsa'].includes(body.tipo) ? body.tipo : 'Avulsa', descricao: txt(body.descricao, 120) || body.tipo || 'Cobrança', valor, venc: body.venc, obs: txt(body.obs, 300) };
    logGestao(G, `${old.id ? 'Editou' : 'Lançou'} cobrança ${controle.cobrancas[id].descricao}`, c.codigo); salvarControle(); return send(res, 200, { ok: true });
  }
  const mB = p.match(/^\/api\/gestao\/cobranca\/(cb_[a-f0-9]{12})\/(pagar|reabrir|cancelar)$/);
  if (mB) {
    const [, id, acao] = mB; const cb = controle.cobrancas[id]; if (!cb) return send(res, 404, { error: 'Cobrança não encontrada.' });
    if (acao === 'pagar') Object.assign(cb, { status: 'Paga', pagoEm: dataOk(body.data) ? body.data : new Date().toISOString().slice(0, 10), valorPago: body.valor != null && body.valor !== '' ? cents(body.valor) : cb.valor, forma: txt(body.forma, 40), baixaPor: G.nome });
    if (acao === 'reabrir') { cb.status = 'Aberta'; delete cb.pagoEm; delete cb.valorPago; delete cb.forma; }
    if (acao === 'cancelar') cb.status = 'Cancelada';
    logGestao(G, `Cobrança ${cb.descricao}: ${acao}`, cb.codigo); salvarControle(); return send(res, 200, { ok: true });
  }
  if (p === '/api/gestao/mensalidades') { const n = gerarMensalidades(String(body.competencia || ''), G); return send(res, 200, { ok: true, geradas: n }); }
  if (p === '/api/gestao/gestor') {
    const l = txt(body.login, 60); if (!l) return send(res, 400, { error: 'Informe o login.' });
    let g = controle.gestores[body.id] || Object.values(controle.gestores).find(x => x.login.toLowerCase() === l.toLowerCase());
    if (!g) { if (String(body.senha || '').length < 8) return send(res, 400, { error: 'A senha do gestor precisa ter 8 caracteres ou mais.' }); g = { id: crypto.randomUUID(), criadoEm: new Date().toISOString() }; }
    if (g.id === G.id && body.ativo === false) return send(res, 400, { error: 'Você não pode desativar o próprio acesso.' });
    Object.assign(g, { nome: txt(body.nome, 120) || l, login: l, email: txt(body.email, 120).toLowerCase(), ativo: body.ativo !== false });
    if (body.senha) { if (String(body.senha).length < 8) return send(res, 400, { error: 'A senha do gestor precisa ter 8 caracteres ou mais.' }); g.salt = crypto.randomBytes(16).toString('hex'); g.hash = pbkdf2(String(body.senha), g.salt); }
    controle.gestores[g.id] = g; if (g.ativo === false) for (const [k, s] of sessions) if (s.gestorId === g.id) sessions.delete(k);
    logGestao(G, `Salvou o gestor ${g.login}`); gravarControle(); return send(res, 200, { ok: true });
  }
  return send(res, 404, { error: 'Rota não encontrada.' });
}

const INDEX = path.join(ROOT, 'public', 'index.html');
const GESTAO = path.join(ROOT, 'public', 'gestao.html');
// escolhe a base do cliente: pela sessão (requisições autenticadas) ou pelo código informado no login
function tenantPorCodigo(codigo) { let c = String(codigo || '').trim().toLowerCase(); if (!controle.clientes[c] && controle.apelidos?.[c]) c = controle.apelidos[c]; if (!c) return abrirTenant(TENANT_PADRAO); return controle.clientes[c] ? abrirTenant(c, true) : null; }
function naBaseDoCodigo(res, codigo, fn) {
  const t = tenantPorCodigo(codigo); if (!t) return send(res, 401, { error: 'Código da empresa não encontrado. Confira o código informado pela TRAXUP.' });
  if (bloqueado(t.codigo)) return send(res, 403, { error: MSG_BLOQUEIO, bloqueado: true });
  return ALS.run(t, fn);
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'); const p = url.pathname; const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress;
  try {
    if (!p.startsWith('/api/')) {
      // "/corretor/" (com barra no fim) quebrava o sistema: as chamadas 'api/...' iam para /corretor/api/... e o login nunca chegava ao servidor
      if (p.length > 1 && p.endsWith('/') && !p.includes('.')) { res.writeHead(301, { Location: (p.replace(/\/+$/, '') || '/') + url.search }); return res.end(); }
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'Método não permitido.' });
      // ícones e manifesto para "Adicionar à Tela de Início" (iPhone/Android)
      const ICONES = { '/apple-touch-icon.png': 'icon-180.png', '/apple-touch-icon-precomposed.png': 'icon-180.png', '/icon-192.png': 'icon-192.png', '/icon-512.png': 'icon-512.png', '/app-icon-180.png': 'app-icon-180.png', '/app-icon-192.png': 'app-icon-192.png', '/app-icon-512.png': 'app-icon-512.png' };
      if (ICONES[p]) return send(res, 200, fs.readFileSync(path.join(ROOT, 'assets', ICONES[p])), { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=604800' });
      if (p === '/manifest.webmanifest' || p === '/painel-cliente/manifest.webmanifest') { const cli = p.startsWith('/painel-cliente'); return send(res, 200, JSON.stringify({ name: cli ? 'TRAXUP · Painel do Cliente' : 'TRAXUP Imobiliário', short_name: cli ? 'Meu Lote' : 'TRAXUP Imob', start_url: cli ? '/painel-cliente' : '/', scope: '/', display: 'standalone', background_color: '#0A2463', theme_color: '#0A2463', lang: 'pt-BR', icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }, { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }] }), { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'public, max-age=86400' }); }
      // app do administrador (/app): manifesto, service worker (não guarda nada em cache: os dados são sempre do servidor) e a tela
      if (p === '/app.webmanifest') return send(res, 200, JSON.stringify({ name: 'TRAXUP Imob', short_name: 'TRAXUP Imob', start_url: '/app', scope: '/app', display: 'standalone', background_color: '#0A2463', theme_color: '#0A2463', lang: 'pt-BR', icons: [{ src: '/app-icon-192.png', sizes: '192x192', type: 'image/png' }, { src: '/app-icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }] }), { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'public, max-age=86400' });
      if (p === '/app-sw.js') return send(res, 200, fs.readFileSync(path.join(ROOT, 'src', 'pwa-sw.js')), { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
      if (p === '/app') return send(res, 200, fs.readFileSync(path.join(ROOT, 'public', 'app.html')), { 'Cache-Control': 'no-cache', 'X-Frame-Options': 'DENY', 'X-Robots-Tag': 'noindex' });
      if (p === '/email-logo.jpg') return send(res, 200, fs.readFileSync(path.join(ROOT, 'assets', 'email-logo.jpg')), { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
      if (/^\/painelgerencial\/?$/.test(p)) return send(res, 200, fs.readFileSync(GESTAO), { 'Cache-Control': 'no-cache', 'X-Frame-Options': 'DENY', 'X-Robots-Tag': 'noindex' });
      return send(res, 200, fs.readFileSync(INDEX), { 'Cache-Control': 'no-cache' });
    }
    if (p.startsWith('/api/gestao/')) return await rotaGestao(req, res, p, ip);
    const tok = (req.headers.authorization || '').replace(/^Bearer\s+/i, ''); const ses = tok && sessions.get(tok);
    let t = abrirTenant(TENANT_PADRAO);
    if (ses && ses.tipo !== 'gestor') { t = abrirTenant(ses.tn || TENANT_PADRAO); if (!t) return send(res, 401, { error: 'Sessão expirada. Entre novamente.' }); if (bloqueado(t.codigo)) { sessions.delete(tok); saveSessions(); return send(res, 403, { error: MSG_BLOQUEIO, bloqueado: true }); } }
    return await ALS.run(t, () => rotas(req, res, url, p, ip));
  } catch (e) { console.error(new Date().toISOString(), p, e.message); return send(res, e.status || 500, { error: e.status ? e.message : 'Erro interno no servidor.' }); }
});
async function rotas(req, res, url, p, ip) {
  try {
    if (p === '/api/status') return send(res, 200, { app: 'traxup-imob', setupNeeded: !Object.keys(db.usuarios).length, email: smtpOk(), bb: { ambiente: BB.ambiente, configurado: !!(BB.clientId && BB.clientSecret && BB.appKey) } });
    if (p === '/api/setup' && req.method === 'POST') {
      if (atual().codigo !== TENANT_PADRAO || Object.keys(db.usuarios).length) return send(res, 403, { error: 'O sistema já foi configurado.' });
      const { filial, usuario, senha } = await readJSON(req);
      if (!filial?.id || !usuario?.id || !usuario.salt || !usuario.hash || !senha) return send(res, 400, { error: 'Dados incompletos.' });
      if (!safeEq(pbkdf2(senha, usuario.salt), usuario.hash)) return send(res, 400, { error: 'Falha na verificação da senha.' });
      db.filiais[filial.id] = filial; db.usuarios[usuario.id] = { ...usuario, perfil: 'Administrador', filiais: ['*'], ativo: true }; persist();
      return send(res, 200, { token: novaSessao(usuario.id), userId: usuario.id });
    }
    if (p === '/api/login' && req.method === 'POST') {
      if (limitarLogin(ip)) return send(res, 429, { error: 'Muitas tentativas. Aguarde 15 minutos.' });
      const { login, senha, codigo } = await readJSON(req); const l = String(login || '').trim().toLowerCase();
      return naBaseDoCodigo(res, codigo, () => {
      const u = Object.values(db.usuarios).find(x => x.login?.toLowerCase() === l || (x.email && x.email.toLowerCase() === l));
      if (!u || u.ativo === false || !u.salt || !safeEq(pbkdf2(senha, u.salt), u.hash)) return send(res, 401, { error: 'Login ou senha inválidos.' });
      u.ultimoAcesso = new Date().toISOString(); persist(); tentativas.delete(ip);
      return send(res, 200, { token: novaSessao(u.id), userId: u.id });
      });
    }
    if (p === '/api/senha/esqueci' && req.method === 'POST') {
      if (limitarLogin('reset:' + ip)) return send(res, 429, { error: 'Muitas tentativas. Aguarde 15 minutos.' });
      if (!smtpOk()) return send(res, 503, { error: 'O envio de e-mail ainda não foi configurado. Fale com o administrador.' });
      const { email, tipo, codigo } = await readJSON(req, 1e4);
      return naBaseDoCodigo(res, codigo, async () => {
      try { await pedirRedefinicao(req, tipo === 'cliente' ? 'cliente' : 'equipe', email); } catch (e) { console.error('[reset]', e.message); return send(res, 502, { error: 'Não foi possível enviar o e-mail agora. Tente de novo em alguns minutos.' }); }
      return send(res, 200, { ok: true });
      });
    }
    if (p === '/api/senha/redefinir' && req.method === 'POST') {
      if (limitarLogin('reset2:' + ip)) return send(res, 429, { error: 'Muitas tentativas. Aguarde 15 minutos.' });
      const { token, nova } = await readJSON(req, 1e4); const cod = String(token || '').includes('.') ? String(token).split('.')[0] : '';
      return naBaseDoCodigo(res, cod, () => { const tipo = redefinirSenha(token, nova); return send(res, 200, { ok: true, tipo }); });
    }
    if (p.startsWith('/api/portal/')) return await rotaPortal(req, res, p, ip);
    const user = usuarioDa(req); if (!user) return send(res, 401, { error: 'Sessão expirada. Entre novamente.' });
    if (p === '/api/conta' && req.method === 'GET') { const c = controle.clientes[atual().codigo] || {}; return send(res, 200, { codigo: atual().codigo, nome: c.fantasia || c.razao || '', status: c.status || 'Ativo', demo: c.status === 'Demonstração', padrao: atual().codigo === TENANT_PADRAO }, { 'Cache-Control': 'no-store' }); }
    { const mA = p.match(/^\/api\/assinaturas\/([A-Za-z0-9_.:@+~-]{1,120})(\/pdf)?$/);
      if (mA) {
        const [, vid, pdf] = mA; const v = db.vendas[vid]; if (!v) return send(res, 404, { error: 'Venda não encontrada.' });
        if (pdf && req.method === 'GET') { const buf = lerPdf(vid); if (!buf) return send(res, 404, { error: 'Nenhum contrato assinado anexado.' }); return enviarPdf(res, buf, `contrato_${v.numero}_assinado.pdf`); }
        if (!pdf && req.method === 'POST') {
          const { acao, base64, nomeArquivo, obs } = await readJSON(req, 25e6); const a = db.assinaturas[vid] || { id: vid, vendaId: vid, criadoEm: new Date().toISOString() };
          if (acao === 'liberar') { if (a.status !== 'Assinado') a.status = 'Aguardando assinatura'; a.liberadoEm = new Date().toISOString(); historicoAss(a, 'Liberado para o cliente assinar pelo gov.br', user.nome); }
          else if (acao === 'anexar') { Object.assign(a, salvarPdf(vid, base64), { nomeOriginal: String(nomeArquivo || '').slice(0, 120), status: 'Assinado', origem: 'equipe', enviadoEm: new Date().toISOString(), enviadoPor: user.nome, conferidoEm: new Date().toISOString(), conferidoPor: user.nome, obs: String(obs || '').slice(0, 300) }); historicoAss(a, 'Contrato assinado anexado pela equipe', user.nome); }
          else if (acao === 'conferir') { if (!a.arquivo) return send(res, 400, { error: 'Não há PDF anexado.' }); Object.assign(a, { status: 'Assinado', conferidoEm: new Date().toISOString(), conferidoPor: user.nome }); historicoAss(a, 'Assinatura conferida', user.nome); }
          else if (acao === 'recusar') { Object.assign(a, { status: 'Aguardando assinatura', motivo: String(obs || '').slice(0, 300) }); delete a.conferidoEm; historicoAss(a, 'Arquivo do cliente recusado: ' + (obs || 'sem motivo'), user.nome); }
          else if (acao === 'remover') { if (!['Administrador', 'Suporte', 'Gerente'].includes(user.perfil)) return send(res, 403, { error: 'Apenas Administrador ou Gerente.' }); Object.assign(a, { status: 'Não enviado' }); delete a.arquivo; historicoAss(a, 'Anexo removido', user.nome); }
          else return send(res, 400, { error: 'Ação inválida.' });
          db.assinaturas[vid] = a; persist(); return send(res, 200, { ok: true, assinatura: a });
        }
        return send(res, 405, { error: 'Método não permitido.' });
      } }
    if (p === '/api/assistente' && req.method === 'GET') return send(res, 200, assistente.status(user), { 'Cache-Control': 'no-store' });
    if (p === '/api/assistente' && req.method === 'POST') { const { mensagens } = await readJSON(req, 2e5); return send(res, 200, await assistente.conversar(user, mensagens), { 'Cache-Control': 'no-store' }); }
    if (p === '/api/assistente/aplicar' && req.method === 'POST') { const { ids } = await readJSON(req, 1e4); return send(res, 200, assistente.aplicar(user, ids)); }
    if (p === '/api/notificacoes' && req.method === 'GET') return send(res, 200, { notificacoes: Object.values(db.notificacoes).sort((a, b) => b.criadoEm.localeCompare(a.criadoEm)).slice(0, 60), solicitacoes: Object.values(db.solicitacoes).filter(x => x.status === 'Pendente'), assinaturas: Object.values(db.assinaturas) }, { 'Cache-Control': 'no-store' });
    if (p === '/api/indice' && req.method === 'GET') { // índice acumulado entre dois meses (reajuste de parcelas)
      const ix = INDICES.find(x => x.id === url.searchParams.get('id') && !x.taxa); const de = url.searchParams.get('de') || '', ate = url.searchParams.get('ate') || '';
      if (!ix || !/^\d{4}-\d{2}$/.test(de) || !/^\d{4}-\d{2}$/.test(ate) || de > ate) return send(res, 400, { error: 'Informe o índice e o período (mês inicial e final).' });
      const ck = ix.id + de + ate; cacheIndice[ck] ||= { em: 0 };
      if (Date.now() - cacheIndice[ck].em > 6 * 3600e3) {
        const [ya, ma] = ate.split('-').map(Number); const fim = new Date(Date.UTC(ya, ma, 0)).getUTCDate();
        const r = await httpsJSON(`https://api.bcb.gov.br/dados/serie/bcdata.sgs.${ix.sgs}/dados?formato=json&dataInicial=01/${de.slice(5)}/${de.slice(0, 4)}&dataFinal=${fim}/${ate.slice(5)}/${ate.slice(0, 4)}`, { headers: { 'User-Agent': 'TRAXUP-Imobiliario/1.0' } }).catch(() => null);
        let meses = r && r.status === 200 && Array.isArray(r.json) ? r.json.map(x => ({ mes: x.data.split('/').reverse().join('-').slice(0, 7), valor: numBR(x.valor) })) : null, fonte = 'Banco Central';
        const pedidos = []; for (let d = new Date(de + '-01T00:00:00Z'); d.toISOString().slice(0, 7) <= ate; d.setUTCMonth(d.getUTCMonth() + 1)) pedidos.push(d.toISOString().slice(0, 7));
        if (ix.ibge && (!meses || pedidos.some(m => !meses.some(x => x.mes === m)))) { // reserva no IBGE
          try { const b = (await ibgeMensal(ix, de.replace('-', '') + '-' + ate.replace('-', ''))).map(x => ({ mes: x.data.slice(0, 7), valor: x.valor })); if (b.length > (meses?.length || 0)) { meses = b; fonte = 'IBGE'; } } catch (e) { console.error('[ibge]', e.message); }
        }
        if (!meses) return send(res, 502, { error: 'Não foi possível consultar o Banco Central nem o IBGE agora. Tente de novo ou use um percentual.' });
        const acumulado = (meses.reduce((f, x) => f * (1 + x.valor / 100), 1) - 1) * 100;
        cacheIndice[ck] = { em: Date.now(), dados: { id: ix.id, nome: ix.nome, fonte, de, ate, acumulado: +acumulado.toFixed(6), meses, faltando: pedidos.filter(m => !meses.some(x => x.mes === m)) } };
      }
      return send(res, 200, cacheIndice[ck].dados);
    }
    if (p === '/api/mercado' && req.method === 'GET') return send(res, 200, await dadosMercado(url.searchParams.get('forcar') === '1' && ehAdmin(user)), { 'Cache-Control': 'no-store' });
    if (p === '/api/cessao/termo') { // termo de cessão de direitos assinado (PDF ou imagem), guardado junto dos contratos da venda
      if (user.perfil === 'Corretor') return send(res, 403, { error: 'Sem permissão.' });
      if (req.method === 'POST') {
        const { vendaId, cessaoId, tipo, nome, base64 } = await readJSON(req, 22e6); if (!db.vendas[vendaId]) return send(res, 404, { error: 'Venda não encontrada.' });
        const buf = Buffer.from(String(base64 || '').replace(/^data:[^,]*,/, ''), 'base64'); if (!buf.length) return send(res, 400, { error: 'Arquivo vazio.' }); if (buf.length > MAX_PDF) return send(res, 413, { error: 'O arquivo passa de 15 MB.' });
        const ext = buf.slice(0, 5).toString() === '%PDF-' ? 'pdf' : buf[0] === 0xFF && buf[1] === 0xD8 ? 'jpg' : buf.slice(1, 4).toString() === 'PNG' ? 'png' : null;
        if (!ext) return send(res, 400, { error: 'Envie o termo em PDF, JPG ou PNG.' });
        const dir = path.join(atual().ctDir, String(vendaId).replace(/[^\w.-]/g, '_')); fs.mkdirSync(dir, { recursive: true });
        const arquivo = tipo === 'distrato' ? `distrato_termo_${Date.now()}.${ext}` : `cessao_${String(cessaoId).replace(/[^\w-]/g, '')}_${Date.now()}.${ext}`; fs.writeFileSync(path.join(dir, arquivo), buf);
        return send(res, 200, { arquivo, nome: String(nome || '').slice(0, 120), tamanho: buf.length, tipo: ext, hash: crypto.createHash('sha256').update(buf).digest('hex') });
      }
      if (req.method === 'GET') {
        const vid = url.searchParams.get('vendaId') || '', arq = url.searchParams.get('arquivo') || ''; if (!db.vendas[vid] || !/^(cessao|distrato)_[\w-]+_\d+\.(pdf|jpg|png)$/.test(arq)) return send(res, 404, { error: 'Termo não encontrado.' });
        const f = path.join(atual().ctDir, vid.replace(/[^\w.-]/g, '_'), arq); if (!fs.existsSync(f)) return send(res, 404, { error: 'Termo não encontrado.' });
        res.writeHead(200, { 'Content-Type': arq.endsWith('pdf') ? 'application/pdf' : arq.endsWith('png') ? 'image/png' : 'image/jpeg', 'Content-Disposition': `inline; filename="${arq}"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); return res.end(fs.readFileSync(f));
      }
    }
    if (p === '/api/layout') { // organização dos cards de cada usuário
      db.layouts ||= {};
      if (req.method === 'GET') return send(res, 200, { layout: db.layouts[user.id] || null });
      if (req.method === 'PUT') { const { layout } = await readJSON(req, 2e5); if (!layout || typeof layout !== 'object' || Array.isArray(layout)) return send(res, 400, { error: 'Organização inválida.' }); db.layouts[user.id] = layout; persist(); return send(res, 200, { ok: true }); }
    }
    if (p === '/api/email/teste' && req.method === 'POST') { if (!ehAdmin(user)) return send(res, 403, { error: 'Apenas administradores.' }); const { para } = await readJSON(req, 1e4); await enviarEmail({ para: String(para || user.email || '').trim(), assunto: 'Teste de envio — TRAXUP Imobiliário', html: '<p style="font-family:Arial">Tudo certo! O envio de e-mails do <b>TRAXUP Imobiliário</b> está funcionando.</p>', texto: 'Tudo certo! O envio de e-mails do TRAXUP Imobiliário está funcionando.' }); return send(res, 200, { ok: true }); }
    if (p.startsWith('/api/portal-admin/')) return await rotaPortalAdmin(req, res, p, user);
    if (p === '/api/logout') { sessions.delete((req.headers.authorization || '').replace(/^Bearer\s+/i, '')); saveSessions(); return send(res, 200, { ok: true }); }
    if (p.startsWith('/api/push/')) {
      if (p === '/api/push/chave' && req.method === 'GET') return send(res, 200, { chave: push.chavePublica });
      if (p === '/api/push/recentes' && req.method === 'GET') return send(res, 200, { avisos: push.recentes(atual().codigo, user.id) }, { 'Cache-Control': 'no-store' });
      if (req.method !== 'POST') return send(res, 405, { error: 'Método não permitido.' });
      const b = await readJSON(req, 1e4), tn = atual().codigo;
      if (p === '/api/push/inscrever') { push.inscrever(tn, user, b.inscricao); return send(res, 200, { ok: true }); }
      if (p === '/api/push/sair') { push.remover(tn, user.id, String(b.endpoint || '')); return send(res, 200, { ok: true }); }
      if (p === '/api/push/teste') { await push.testar(tn, user.id, String(b.endpoint || '')); return send(res, 200, { ok: true }); }
      return send(res, 404, { error: 'Rota não encontrada.' });
    }
    if (p === '/api/data' && req.method === 'GET') { if (user.perfil === 'Corretor') return send(res, 200, dadosCorretor(user), { 'Cache-Control': 'no-store' }); const out = {}; for (const c of COLS) out[c] = Object.values(db[c]).map(o => c === 'usuarios' ? semSegredo(o) : o); limitarAsFiliais(user, out); return send(res, 200, out, { 'Cache-Control': 'no-store' }); }
    if (p === '/api/corretores/acesso' && req.method === 'POST') return await acessoCorretor(req, res, user);
    const m = p.match(/^\/api\/data\/([a-z]+)\/([A-Za-z0-9_.:@+~-]{1,120})$/);
    if (m) {
      const [, col, id] = m; if (!COLS.includes(col)) return send(res, 404, { error: 'Coleção desconhecida.' });
      if (ADMIN_ONLY.has(col) && !ehAdmin(user)) return send(res, 403, { error: 'Apenas administradores podem alterar ' + col + '.' });
      if (user.perfil === 'Corretor') return await gravarComoCorretor(req, res, user, col, id);
      if (col === 'corretores' && !['Administrador', 'Suporte', 'Gerente'].includes(user.perfil)) return send(res, 403, { error: 'Apenas Administrador ou Gerente cadastram corretores.' });
      if (req.method === 'PUT') {
        const o = await readJSON(req); if (!o || typeof o !== 'object' || Array.isArray(o)) return send(res, 400, { error: 'Registro inválido.' }); o.id = id;
        if (col === 'usuarios') { const old = db.usuarios[id]; if (!o.hash && old) { o.salt = old.salt; o.hash = old.hash; } if (!o.hash) return send(res, 400, { error: 'Defina uma senha para o novo usuário.' }); const outroAdm = Object.values(db.usuarios).some(x => x.id !== id && x.perfil === 'Administrador' && x.ativo !== false);
          if (old?.perfil === 'Administrador' && (o.perfil !== 'Administrador' || o.ativo === false) && !outroAdm) return send(res, 400, { error: 'Este é o único administrador ativo. Cadastre outro antes de mudar o perfil ou inativar.' });
          if (id === user.id && o.perfil !== user.perfil) return send(res, 400, { error: 'Você não pode rebaixar o próprio perfil.' }); }
        // trava contra tela desatualizada: só grava se o registro no servidor ainda for a versão que a tela carregou
        const exist = db[col][id], base = req.headers['x-base-versao'];
        if (exist && (base === undefined || String(base) !== String(exist.atualizadoEm || ''))) {
          const quem = exist.historico?.at?.(-1)?.usuario; const nomes = { vendas: 'Esta venda', clientes: 'Este cliente', lotes: 'Este lote', boletos: 'Este boleto' };
          return send(res, 409, { error: base === undefined ? 'O sistema foi atualizado. Recarregue a página (Ctrl+F5) e refaça a alteração.' : `${nomes[col] || 'Este registro'} foi alterad${col === 'vendas' || col === 'notificacoes' || col === 'solicitacoes' ? 'a' : 'o'} por outro usuário${quem ? ' (' + quem + ')' : ''} depois que você abriu a tela. Nada foi gravado: os dados foram atualizados, confira e refaça a alteração.`, atual: col === 'usuarios' ? semSegredo(exist) : exist });
        }
        if (col === 'vendas') codigoDaVenda(o);
        db[col][id] = o; persist(); return send(res, 200, { ok: true, ...(col === 'vendas' ? { codigo: o.codigo } : {}) });
      }
      if (req.method === 'DELETE') { if (['vendas', 'clientes'].includes(col) && !ehAdmin(user)) return send(res, 403, { error: 'Apenas administradores podem excluir ' + col + '.' }); if (col === 'usuarios' && id === user.id) return send(res, 400, { error: 'Você não pode excluir o próprio usuário.' }); if (col === 'usuarios' && db.usuarios[id]?.perfil === 'Administrador' && !Object.values(db.usuarios).some(x => x.id !== id && x.perfil === 'Administrador' && x.ativo !== false)) return send(res, 400, { error: 'Este é o único administrador ativo. Cadastre outro antes de excluir.' }); delete db[col][id]; persist(); return send(res, 200, { ok: true }); }
      return send(res, 405, { error: 'Método não permitido.' });
    }
    if (p === '/api/backups' || p.startsWith('/api/backups/')) {
      if (!ehAdmin(user)) return send(res, 403, { error: 'Apenas administradores.' });
      if (p === '/api/backups' && req.method === 'GET') { const BK_DIR = atual().bkDir; fs.mkdirSync(BK_DIR, { recursive: true }); const list = fs.readdirSync(BK_DIR).filter(x => x.endsWith('.json')).map(n => { const st = fs.statSync(path.join(BK_DIR, n)); return { nome: n, data: st.mtime.toISOString(), tamanho: st.size }; }).sort((a, b) => b.data.localeCompare(a.data)); return send(res, 200, { backups: list }); }
      if (p === '/api/backups' && req.method === 'POST') { gravarTenant(atual()); return send(res, 200, { nome: backupAgora('-manual') }); }
      const nome = decodeURIComponent(p.slice('/api/backups/'.length)); const BK_DIR = atual().bkDir; if (!/^db_[\w.-]+\.json$/.test(nome) || !fs.existsSync(path.join(BK_DIR, nome))) return send(res, 404, { error: 'Backup não encontrado.' });
      return send(res, 200, fs.readFileSync(path.join(BK_DIR, nome)), { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="${nome}"` });
    }
    if (p === '/api/senha' && req.method === 'POST') { const { atual, nova } = await readJSON(req); if (!safeEq(pbkdf2(atual, user.salt), user.hash)) return send(res, 400, { error: 'Senha atual incorreta.' }); if (String(nova || '').length < 6) return send(res, 400, { error: 'A nova senha precisa ter 6 caracteres ou mais.' }); user.salt = crypto.randomBytes(16).toString('hex'); user.hash = pbkdf2(nova, user.salt); persist(); return send(res, 200, { ok: true }); }
    if (p === '/api/discord' && req.method === 'POST') { const { webhookId, content } = await readJSON(req); await enviarDiscord(webhookId, content); return send(res, 200, { ok: true }); }
    if (p === '/api/bb/registrar' && req.method === 'POST') { const { boletoId } = await readJSON(req); const b = await registrarBoleto(boletoId); return send(res, 200, { ok: true, boleto: b }); }
    if (p === '/api/bb/baixar' && req.method === 'POST') { const { boletoId } = await readJSON(req); await baixarBoleto(boletoId); return send(res, 200, { ok: true }); }
    return send(res, 404, { error: 'Rota não encontrada.' });
  } catch (e) { console.error(new Date().toISOString(), p, e.message); return send(res, e.status || 500, { error: e.status ? e.message : 'Erro interno no servidor.' }); }
}
server.listen(PORT, HOST, () => console.log(`TRAXUP Imobiliário em http://${HOST}:${PORT}  ·  dados em ${DATA_DIR}  ·  BB ${BB.ambiente}${BB.clientId ? '' : ' (sem credenciais)'}`));
process.on('SIGTERM', () => { for (const t of tenants.values()) { try { gravarTenant(t); } catch (e) { console.error('[sigterm]', t.codigo, e.message); } } try { gravarControle(); } catch { } try { fs.writeFileSync(SESS_FILE, JSON.stringify(Object.fromEntries(sessions)), { mode: 0o600 }); } catch { } process.exit(0); });
