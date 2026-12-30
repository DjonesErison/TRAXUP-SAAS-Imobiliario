/* TRAXUP Imob Admin — app do administrador (/app). Somente consulta: nunca grava na base.
 * Usa core.js (mesmas regras financeiras do sistema web). Os cálculos do painel seguem VIEWS.painel de app.js. */
'use strict';

const A = { user: null, view: 'painel', filial: '*', ano: '', mes: '', ipca: '0', busca: '', cliente: '', todasParc: false, emp: '', lote: '', carregado: null };
const CHAVE = 'traxup_app_sess';
const guarda = (area, fn) => { try { return fn(window[area]); } catch (e) { return null; } };
Store.mode = 'server';
Store.put = Store.del = async () => { throw Error('O app é somente para consulta.'); };

/* ---------- escopo (igual ao sistema web) ---------- */
const filiaisUsuario = () => { const all = Store.list('filiais').sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR')); return ehAdmin(A.user) || (A.user.filiais || []).includes('*') ? all : all.filter(f => (A.user.filiais || []).includes(f.id)); };
const noEscopo = r => A.filial === '*' ? filiaisUsuario().some(f => f.id === r.filialId) : r.filialId === A.filial;
const L = c => Store.list(c).filter(noEscopo);
const nomeFilial = id => Store.get('filiais', id)?.nome || '—';
const cliente = id => Store.get('clientes', id) || {};
const loteDe = v => Store.get('lotes', v.loteId) || {};
const loteNome = l => l.numero != null ? `${l.quadra ? 'Quadra ' + l.quadra + ', ' : ''}lote ${l.numero}` : '—';
function devParcelas(v) {
  const d = v.distrato; if (!d || !(d.devolucao > 0)) return [];
  const lista = d.devolucaoParcelas?.length ? d.devolucaoParcelas : [{ venc: d.data, valor: d.devolucao, pagamentos: [] }];
  return lista.map(p => ({ ...p, saldo: Math.max(0, p.valor - soma(p.pagamentos || [], q => q.valor)) }));
}
const whats = (c, texto) => { let n = onlyDigits(c.whatsapp || c.telefone); if (n.length === 10 || n.length === 11) n = '55' + n; return n.length >= 12 ? `https://wa.me/${n}?text=${encodeURIComponent(texto)}` : ''; };
const zap = (c, texto, rotulo) => { const u = whats(c, texto); return u ? `<a class="zap" target="_blank" rel="noopener" href="${esc(u)}">${rotulo}</a>` : '<p class="sub">Cliente sem telefone no cadastro.</p>'; };

/* ---------- peças ---------- */
const ICONES = {
  venda: 'M3 17l6-6 4 4 8-8M15 7h6v6', din: 'M3 6h18v12H3zM12 9.5a2.5 2.5 0 100 5 2.5 2.5 0 000-5z', rel: 'M12 3a9 9 0 100 18 9 9 0 000-18zM12 7v5l3 2', cal: 'M4 5h16v15H4zM4 10h16M9 3v4M15 3v4',
  lote: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z', bol: 'M4 6v12M7 6v12M11 6v12M14 6v12M17 6v12M20 6v12', com: 'M9 5a3 3 0 100 6 3 3 0 000-6zM3 20c0-4 3-6 6-6s6 2 6 6M16 5a3 3 0 010 6M18 14c2 1 3 3 3 6',
  ina: 'M12 3l9 17H3zM12 10v4M12 17v.5', dev: 'M9 14l-4-4 4-4M5 10h9a5 5 0 010 10h-3', ret: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z'
};
const kpi = (ic, titulo, valor, nota, cls = '') => `<div class="card kpi"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="${ICONES[ic]}"/></svg><span>${titulo}</span><b class="${cls}">${valor}</b><span>${nota}</span></div>`;
const linha = (titulo, nota, valor, extra = '') => `<div class="row"><span>${esc(titulo)}<br><small>${esc(nota)}</small></span><b>${valor}${extra}</b></div>`;
const grafico = (vals, prev, iniciais, rotulo) => { const max = Math.max(1, ...vals); return `<div class="graf${prev ? ' prev' : ''}" role="img" aria-label="${esc(rotulo)}">${vals.map((v, i) => `<i style="height:${Math.round(v / max * 100)}%" title="${brl(v)}"></i>`).join('')}</div><div class="eixo" aria-hidden="true">${iniciais.map(m => `<span>${m}</span>`).join('')}</div>`; };
const card = (titulo, corpo) => `<section class="card"><h2>${titulo}</h2>${corpo}</section>`;
const vazio = t => `<p class="sub">${t}</p>`;

/* ---------- notificações ---------- */
const N = { insc: null, msg: '', avisos: [] };
const temPush = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const apiPush = async (rota, corpo) => {
  const r = await fetch('api/push/' + rota, { method: corpo ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...Store.authH() }, ...(corpo ? { body: JSON.stringify(corpo) } : {}) });
  const j = await r.json().catch(() => ({})); if (!r.ok) throw Error(j.error || 'O servidor recusou.'); return j;
};
const bytes = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
async function lerInscricao() {
  if (!temPush() || Notification.permission !== 'granted') return;
  const reg = await navigator.serviceWorker.ready; N.insc = await reg.pushManager.getSubscription();
  if (N.insc) { await apiPush('inscrever', { inscricao: N.insc.toJSON() }); render(); } // mantém o servidor em dia (troca de usuário ou restauração)
}
async function notificacoes(acao) {
  try {
    if (acao === 'ativar') {
      if (await Notification.requestPermission() !== 'granted') throw Error('Permissão negada. Libere as notificações do TRAXUP Imob nos ajustes do celular.');
      const reg = await navigator.serviceWorker.ready, { chave } = await apiPush('chave');
      const insc = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(chave) });
      await apiPush('inscrever', { inscricao: insc.toJSON() }); N.insc = insc; N.msg = 'Notificações ativadas.';
    } else if (acao === 'teste') { await apiPush('teste', { endpoint: N.insc.endpoint }); N.msg = 'Teste enviado. Deve chegar em alguns segundos.'; setTimeout(conferirAvisos, 1500); }
    else { await apiPush('sair', { endpoint: N.insc.endpoint }); await N.insc.unsubscribe(); N.insc = null; N.msg = 'Notificações desativadas neste aparelho.'; }
  } catch (e) { N.msg = e.message; }
  render();
}
function cartaoAvisos() {
  const quais = '<p class="sub">Pagamentos recebidos, ações dos clientes, parcelas vencidas e resumo às 08:00 e às 18:00.</p>';
  if (!temPush()) return card('Notificações', quais + '<p class="sub">Este aplicativo ainda não recebe notificações. No Android, abra imob.traxup.com.br/app no Chrome e toque em "Instalar app". No iPhone, abra no Safari e use "Adicionar à Tela de Início".</p>');
  return card('Notificações', `${quais}${N.msg ? `<p role="status">${esc(N.msg)}</p>` : ''}${N.insc ? '<div class="duas"><button data-push="teste">Enviar teste</button><button data-push="sair">Desativar</button></div>' : '<button data-push="ativar" style="width:100%">Ativar notificações</button>'}`);
}

/* aviso tocado na barra do celular: mostra o texto completo, só para o usuário que o recebeu */
const fecharAviso = () => $('#aviso')?.remove();
async function verAviso() {
  if (!A.user || !('caches' in window)) return;
  const c = await caches.open('traxup-aviso'), r = await c.match('/aviso-aberto'); if (!r) return;
  const d = await r.json(); if (d.u !== A.user.id) return;
  await c.delete('/aviso-aberto'); mostrarAviso(d);
}
function mostrarAviso(d) {
  fecharAviso();
  document.body.insertAdjacentHTML('beforeend', `<div id="aviso" role="dialog" aria-modal="true" aria-labelledby="avisoTitulo"><div class="card"><h2 id="avisoTitulo">${esc(d.titulo)}</h2><p>${esc(d.corpo)}</p>
  <div class="duas">${pode(A.user, 'inadimplencia') ? '<button data-aviso="cobranca">Ver cobrança</button>' : '<span></span>'}<button data-aviso="fechar">Fechar</button></div></div></div>`);
}

/* busca no servidor os avisos do usuário e abre o mais novo que ele ainda não viu */
async function buscarAvisos() {
  if (!A.user) return;
  const id = A.user.id, { avisos } = await apiPush('recentes'); if (A.user?.id !== id) return;
  const mudou = avisos[0]?.em !== N.avisos[0]?.em; N.avisos = avisos;
  const chave = 'traxup_app_visto_' + id, visto = +guarda('localStorage', s => s.getItem(chave)) || 0;
  if (avisos[0] && avisos[0].em > visto) {
    guarda('localStorage', s => s.setItem(chave, String(avisos[0].em)));
    if (!$('#aviso')) mostrarAviso(avisos[0]);
  }
  if (mudou && A.view === 'painel') render();
}
const conferirAvisos = () => { if (A.user && !document.hidden) verAviso().catch(() => { }).then(buscarAvisos).catch(() => { }); };

/* ---------- painel ---------- */
function calcular() {
  const ref = hoje(), a = A.ano, m = A.mes ? +A.mes : 0, ativo = !!(a || m);
  const per = d => !ativo || (!!d && (!a || String(d).slice(0, 4) === a) && (!m || +String(d).slice(5, 7) === m));
  const todas = L('vendas').filter(vendaAtiva), lotes = L('lotes'), vendasPer = todas.filter(v => per(v.data));
  const ps = todas.flatMap(v => (v.parcelas || []).map(p => ({ v, p })));
  const distr = L('vendas').filter(v => !vendaAtiva(v) && v.distrato);
  const pags = [...ps, ...distr.flatMap(v => (v.parcelas || []).map(p => ({ v, p })))].flatMap(x => (x.p.pagamentos || []).map(q => ({ v: x.v, p: x.p, data: q.data, valor: q.valor })));
  const vencPer = v => vencidasVenda(v).filter(p => per(p.venc));
  const porSit = s => soma(todas.filter(v => situacaoVenda(v) === s), v => soma(vencPer(v), saldoParcela));
  const devAbertas = distr.flatMap(devParcelas).filter(d => d.saldo > 0);
  const vids = new Set(todas.map(v => v.id));
  const boletos = L('boletos').filter(b => vids.has(b.vendaId) && ['Emitido', 'Registrado'].includes(b.status) && per(b.venc));
  return {
    ref, ativo, per, todas, lotes, vendasPer, ps, distr, pags, vencPer, devAbertas, boletos,
    hoje: soma(pags.filter(q => q.data === ref), q => q.valor),
    noMes: soma(pags.filter(q => String(q.data).slice(0, 7) === ref.slice(0, 7)), q => q.valor),
    vendido: soma(vendasPer, v => v.valor),
    recebido: soma(pags.filter(q => per(q.data)), q => q.valor),
    aReceber: ativo ? soma(ps.filter(x => per(x.p.venc)), x => saldoParcela(x.p)) : soma(todas, aReceberVenda),
    atraso: porSit('Em atraso'), inad: porSit('Inadimplente'),
    nInad: todas.filter(v => situacaoVenda(v) === 'Inadimplente' && vencPer(v).length).length,
    comissoes: soma(vendasPer, comissaoAPagar),
    retido: soma(distr.filter(v => per(v.distrato.data)), v => v.distrato.deducoes || 0),
    prox7: ps.filter(x => saldoParcela(x.p) > 0 && x.p.venc >= ref && x.p.venc <= addDias(ref, 7)).sort((x, y) => x.p.venc.localeCompare(y.p.venc))
  };
}
function devedores(d) {
  const m = new Map();
  for (const v of d.todas) {
    const venc = d.vencPer(v), val = soma(venc, saldoParcela); if (!val) continue;
    const k = v.clienteId || v.id; const x = m.get(k) || { c: cliente(v.clienteId), id: v.clienteId, val: 0, n: 0, dias: 0, lotes: [] };
    x.val += val; x.n += venc.length; x.dias = Math.max(x.dias, ...venc.map(p => diasEntre(p.venc, d.ref)));
    x.lotes.push(`${nomeFilial(v.filialId)} · ${loteNome(loteDe(v))}`); m.set(k, x);
  }
  return [...m.values()];
}
function projecao(vendas) {
  const rate = Number(String(A.ipca).replace(',', '.')), valido = Number.isFinite(rate) && rate > -100 && rate <= 100;
  const inicio = hoje(), base = +inicio.slice(0, 4) * 12 + +inicio.slice(5, 7) - 1, anual = (1 + (valido ? rate : 0) / 100) * 1.07, anos = Array(15).fill(0);
  for (const v of vendas) {
    const primeira = (v.parcelas || []).filter(p => p.tipo === 'Mensal' && /^\d{4}-\d{2}-\d{2}$/.test(p.venc)).map(p => p.venc).sort()[0];
    const desde = d => primeira ? Math.max(0, +d.slice(0, 4) - +primeira.slice(0, 4) - (d.slice(5) < primeira.slice(5) ? 1 : 0)) : 0;
    for (const p of v.parcelas || []) {
      const s = saldoParcela(p); if (p.venc < inicio || s <= 0) continue;
      const off = +p.venc.slice(0, 4) * 12 + +p.venc.slice(5, 7) - 1 - base; if (!(off >= 0 && off < 180)) continue;
      const n = Math.max(0, desde(p.venc) - desde(inicio));
      anos[Math.floor(off / 12)] += Math.round(s * (p.tipo === 'Mensal' || p.tipo === 'Intercalada' ? anual ** n : 1));
    }
  }
  return anos;
}
function telaPainel() {
  const d = calcular(), atot = d.atraso + d.inad, devs = devedores(d), ref = d.ref, anoAtual = +ref.slice(0, 4);
  const cnt = s => d.lotes.filter(l => l.status === s).length, nl = d.lotes.length;
  const ano = A.ano ? +A.ano : anoAtual, futuro = ano > anoAtual;
  const fonte = futuro ? d.ps.filter(x => saldoParcela(x.p) > 0).map(x => ({ data: x.p.venc, valor: saldoParcela(x.p) })) : d.ps.flatMap(x => x.p.pagamentos || []);
  const porMes = Array.from({ length: 12 }, (_, i) => soma(fonte.filter(q => String(q.data).startsWith(`${ano}-${String(i + 1).padStart(2, '0')}`)), q => q.valor));
  const prox = Array.from({ length: 12 }, (_, i) => addMeses(ref.slice(0, 7) + '-01', i).slice(0, 7));
  const abertas = d.ps.filter(x => saldoParcela(x.p) > 0 && x.p.venc >= ref);
  const porProx = prox.map(m => soma(abertas.filter(x => x.p.venc.startsWith(m)), x => saldoParcela(x.p)));
  const proj = projecao(d.todas);
  const anos = new Set([0, 1, 2, 3, 4].map(k => anoAtual - k));
  for (const v of L('vendas')) for (const p of v.parcelas || []) { const y = +p.venc.slice(0, 4); if (y > anoAtual && y <= anoAtual + 5 && saldoParcela(p) > 0) anos.add(y); }
  const emps = filiaisUsuario().filter(f => A.filial === '*' || f.id === A.filial).map(f => {
    const vs = d.todas.filter(v => v.filialId === f.id), ls = d.lotes.filter(l => l.filialId === f.id), pp = vs.flatMap(v => v.parcelas || []), vp = vs.filter(v => d.per(v.data));
    const venc = s => soma(vs.filter(v => situacaoVenda(v) === s), v => soma(d.vencPer(v), saldoParcela));
    const com = vs.filter(v => d.per(v.data) && !v.comissaoExcluida);
    return { nome: f.nome, vend: soma(vp, v => v.valor), rec: soma(pp, p => soma((p.pagamentos || []).filter(q => d.per(q.data)), q => q.valor)), atraso: venc('Em atraso'), inad: venc('Inadimplente'), arec: d.ativo ? soma(pp.filter(p => d.per(p.venc)), saldoParcela) : soma(vs, aReceberVenda), nv: ls.filter(l => l.status === 'Vendido').length, nl: ls.length, ct: soma(com, comissaoTotal), cp: soma(com, comissaoPaga), ca: soma(com, comissaoAPagar), cs: soma(com.filter(v => v.comissaoSuspensa), comissaoSaldo) };
  }).filter(x => x.nl || x.vend || x.rec);
  const pc = (v, t) => t ? v / t * 100 : 0;
  const a1 = pc(cnt('Vendido'), nl), a2 = a1 + pc(cnt('Disponível'), nl), a3 = a2 + pc(cnt('Reservado'), nl);
  const ultimos = d.pags.filter(q => q.data <= ref).sort((x, y) => String(y.data).localeCompare(String(x.data))).slice(0, 5);
  const vencDev = d.devAbertas.filter(x => x.venc < ref).length;
  return `<div class="duas"><select id="ano" aria-label="Ano"><option value="">Todos os anos</option>${[...anos].sort((x, y) => y - x).map(y => `<option value="${y}" ${A.ano === String(y) ? 'selected' : ''}>${y}${y > anoAtual ? ' (previsão)' : ''}</option>`).join('')}</select>
  <select id="mes" aria-label="Mês"><option value="">Todos os meses</option>${MESES.map((n, i) => `<option value="${i + 1}" ${+A.mes === i + 1 ? 'selected' : ''}>${n[0].toUpperCase() + n.slice(1)}</option>`).join('')}</select></div>
  <section class="hero"><div>Recebido hoje</div><div class="num">${brl(d.hoje)}</div><div class="row" style="border:0"><span>No mês<br><b>${brl(d.noMes)}</b></span><span>Vencem em 7 dias<br><b style="color:#FFC15C">${brl(soma(d.prox7, x => saldoParcela(x.p)))}</b></span></div></section>
  <div class="duas">
    ${kpi('venda', 'Valor vendido', brl(d.vendido), `${d.vendasPer.length} vendas ativas`)}
    ${kpi('din', 'Recebidos', brl(d.recebido), 'Baixas registradas', 'ok')}
    ${kpi('rel', 'A receber', brl(d.aReceber), d.ativo ? 'Parcelas do período' : 'Vendido menos recebido')}
    ${kpi('lote', 'Lotes vendidos', `${cnt('Vendido')} de ${nl}`, `${cnt('Disponível')} disponíveis · ${cnt('Reservado')} reservados`)}
    ${kpi('bol', 'Boletos em aberto', d.boletos.length, brl(soma(d.boletos, b => b.valor)))}
    ${kpi('com', 'Comissões a pagar', brl(d.comissoes), 'Saldo dos corretores')}
    ${kpi('dev', 'Devoluções a pagar', brl(soma(d.devAbertas, x => x.saldo)), `${d.devAbertas.length} parcela(s)${vencDev ? ` · ${vencDev} vencida(s)` : ''}`, vencDev ? 'bad' : '')}
    ${kpi('ret', 'Retido em distratos', brl(d.retido), `${d.distr.length} distrato(s)`, 'ok')}
  </div>
  <button class="alerta" data-ir="cobranca"><div>Total em atraso ›</div><div class="num">${brl(atot)}</div><div>${d.recebido ? (atot / d.recebido * 100).toLocaleString('pt-BR', { maximumFractionDigits: 2 }) + '% dos recebimentos · ' : ''}${devs.length} clientes · ${d.nInad} inadimplente(s)</div><div class="row" style="border:0"><span>Saldo vencido<br><b>${brl(d.atraso)}</b></span><span>Saldo inadimplente<br><b>${brl(d.inad)}</b></span></div></button>
  ${card(futuro ? `Previsão por mês em ${ano}` : `Recebimentos em ${ano}`, `<div class="sub">Total: <b>${brl(soma(porMes))}</b></div>${grafico(porMes, futuro, [...'JFMAMJJASOND'], 'Valores por mês em ' + ano)}`)}
  ${card('Próximos 12 meses a receber', `<div class="num" style="font-size:20px;font-weight:700">${brl(soma(porProx))}</div>${grafico(porProx, true, prox.map(m => 'JFMAMJJASOND'[+m.slice(5) - 1]), 'Previsão dos próximos 12 meses')}`)}
  ${card('Receita projetada em 15 anos', `<label class="sub">IPCA anual estimado (%) + 7% ao ano<input id="ipca" inputmode="decimal" value="${esc(A.ipca)}"></label>${[[1, proj[0]], [2, proj[1]], [3, proj[2]]].map(([n, v]) => `<div class="row"><span>Ano ${n}</span><b>${brl(v)}</b></div>`).join('')}<div class="row"><span>Total em 15 anos</span><b>${brl(soma(proj))}</b></div>`)}
  ${card('Situação dos lotes', `<div style="display:flex;gap:18px;align-items:center"><div class="rosca" style="background:conic-gradient(var(--azul) 0 ${a1}%,#FF9F1C ${a1}% ${a2}%,#8FB3FF ${a2}% ${a3}%,#9AA5B8 ${a3}% 100%)"><b>${Math.round(a1)}%</b></div><div>${[['var(--azul)', 'Vendidos', 'Vendido'], ['#FF9F1C', 'A vender', 'Disponível'], ['#8FB3FF', 'Reservados', 'Reservado'], ['#9AA5B8', 'Bloqueados', 'Bloqueado']].map(([cor, n, s]) => `<div style="padding:3px 0"><b style="color:${cor}">■</b> ${n}: <b>${cnt(s)}</b></div>`).join('')}</div></div>`)}
  ${card('Resultados por empresa', emps.map(e => `<div class="row" style="display:block"><b>${esc(e.nome)}</b><div class="grade" style="grid-template-columns:1fr 1fr"><span>Vendas<b>${brl(e.vend)}</b></span><span>Recebido<b class="ok">${brl(e.rec)}</b></span><span>A receber<b>${brl(e.arec)}</b></span><span>Lotes vendidos<b>${e.nv} de ${e.nl}</b></span><span>Em atraso<b class="warn">${brl(e.atraso)}</b></span><span>Inadimplente<b class="bad">${brl(e.inad)}</b></span></div></div>`).join('') || vazio('Sem dados.'))}
  ${card('Comissões por empresa', emps.filter(e => e.ct).map(e => `<div class="row" style="display:block"><b>${esc(e.nome)}</b><div class="barra" style="background:linear-gradient(90deg,var(--azul) 0 ${pc(e.cp, e.ct)}%,#FF9F1C ${pc(e.cp, e.ct)}% ${pc(e.cp + e.ca, e.ct)}%,#9AA5B8 ${pc(e.cp + e.ca, e.ct)}% 100%)"></div><div class="grade"><span>Pagas<b>${brl(e.cp)}</b></span><span>A pagar<b>${brl(e.ca)}</b></span><span>Suspensas<b>${brl(e.cs)}</b></span></div></div>`).join('') || vazio('Sem comissões no período.'))}
  ${card('Maiores vencidos', devs.sort((x, y) => y.val - x.val).slice(0, 5).map(x => linha(x.c.nome || '—', x.lotes.join(' / '), brl(x.val))).join('') || vazio('Ninguém em atraso.'))}
  ${card('Vencem nos próximos 7 dias', d.prox7.slice(0, 8).map(x => linha(cliente(x.v.clienteId).nome || '—', `${x.p.tipo} ${x.p.ref} · ${dataBR(x.p.venc)}`, brl(saldoParcela(x.p)))).join('') || vazio('Nada vencendo nesta semana.'))}
  ${card('Últimos recebimentos', ultimos.map(q => linha(cliente(q.v.clienteId).nome || '—', `${nomeFilial(q.v.filialId)} · ${dataBR(q.data)}`, brl(q.valor))).join('') || vazio('Nenhum recebimento.'))}
  ${cartaoAvisos()}
  ${N.avisos.length ? card('Últimos avisos', N.avisos.slice(0, 8).map((a, i) => `<button class="aviso-item" data-ler="${i}"><strong>${esc(a.titulo)}</strong><span class="sub">${new Date(a.em).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</span></button>`).join('')) : ''}`;
}

/* ---------- clientes ---------- */
function listaClientes() {
  const q = norm(A.busca.trim()); if (q.length < 2) return vazio('Digite pelo menos 2 letras do nome, o CPF ou o lote.');
  const num = onlyDigits(q), vendas = Store.list('vendas').filter(vendaAtiva);
  const achados = Store.list('clientes').filter(c => norm(c.nome).includes(q) || (num.length >= 3 && onlyDigits(c.cpf).includes(num)) || vendas.some(v => v.clienteId === c.id && norm(loteNome(loteDe(v))).includes(q)))
    .sort((a, b) => String(a.nome).localeCompare(String(b.nome), 'pt-BR'));
  if (!achados.length) return vazio('Nenhum cliente encontrado.');
  return `<section class="card">${achados.slice(0, 40).map(c => `<button class="row" data-cliente="${esc(c.id)}"><span>${esc(c.nome)}<br><small>${esc(vendas.filter(v => v.clienteId === c.id).map(v => loteNome(loteDe(v))).join(' · ') || 'Sem contrato ativo')}</small></span><span>›</span></button>`).join('')}${achados.length > 40 ? vazio(`Mostrando 40 de ${achados.length}. Refine a busca.`) : ''}</section>`;
}
function telaCliente() {
  const c = Store.get('clientes', A.cliente);
  if (!c) return `<label class="sub">Buscar por nome, CPF ou lote<input id="busca" type="search" value="${esc(A.busca)}" autocomplete="off"></label><div id="achados">${listaClientes()}</div>`;
  const ref = hoje(), ids = filiaisUsuario().map(f => f.id);
  const vendas = Store.list('vendas').filter(v => v.clienteId === c.id && vendaAtiva(v) && ids.includes(v.filialId));
  return `<button data-cliente="">‹ Voltar à busca</button>
  ${card(esc(c.nome), `<div class="sub">${esc(c.whatsapp || c.telefone || 'Sem telefone')}${c.cidade ? ' · ' + esc(c.cidade) : ''}</div>${zap(c, `Olá, ${c.nome}!`, 'Chamar no WhatsApp')}`)}
  ${vendas.map(v => {
    const ps = [...(v.parcelas || [])].sort((a, b) => a.venc.localeCompare(b.venc));
    const curtas = [...ps.filter(p => p.venc < ref && saldoParcela(p) > 0), ...ps.filter(p => p.venc >= ref && saldoParcela(p) > 0).slice(0, 3)];
    const boletos = Store.list('boletos').filter(b => b.vendaId === v.id && ['Emitido', 'Registrado'].includes(b.status) && b.linha).sort((a, b) => a.venc.localeCompare(b.venc));
    return card(`${esc(nomeFilial(v.filialId))} · ${esc(loteNome(loteDe(v)))}`, `<span class="tag st-${situacaoVenda(v) === 'Em dia' || situacaoVenda(v) === 'Quitado' ? 'D' : 'R'}">${situacaoVenda(v)}</span>
    <div class="row" style="border:0"><span>Pago<br><b class="ok">${brl(recebidoVenda(v))}</b></span><span>Em aberto<br><b>${brl(saldoVenda(v))}</b></span></div>
    ${(A.todasParc ? ps : curtas).map(p => { const s = statusParcela(p, ref); return linha(`${p.tipo} ${p.ref}`, 'Vence ' + dataBR(p.venc), brl(saldoParcela(p) || totalParcela(p)), `<br><span class="tag st-${s === 'Paga' ? 'D' : s === 'Vencida' ? 'R' : 'V'}">${s}</span>`); }).join('')}
    <button data-parcelas>${A.todasParc ? 'Mostrar menos' : `Ver todas as ${ps.length} parcelas`}</button>
    ${boletos.slice(0, 3).map(b => `<div class="row" style="display:block">Boleto de ${dataBR(b.venc)} · <b>${brl(b.valor)}</b><br><small style="overflow-wrap:anywhere">${esc(b.linha)}</small>${zap(c, `Olá, ${c.nome}! Segue a linha digitável do boleto de ${brl(b.valor)}, vencimento ${dataBR(b.venc)}:\n${b.linha}`, 'Enviar boleto no WhatsApp')}<button data-copiar="${esc(b.linha)}" style="width:100%;margin-top:8px">Copiar linha digitável</button></div>`).join('')}`);
  }).join('') || vazio('Sem contrato ativo nas suas empresas.')}`;
}

/* ---------- cobrança ---------- */
function telaCobranca() {
  const d = calcular(), devs = devedores(d).sort((a, b) => b.dias - a.dias);
  return `<div class="alerta" style="border:1px solid var(--badline)"><div class="num">${brl(soma(devs, x => x.val))}</div>vencido · ${devs.length} clientes · maiores atrasos primeiro${d.ativo ? ' · no período escolhido no Painel' : ''}</div>
  ${devs.map(x => `<section class="card"><button class="row" style="border:0" data-abrir="${esc(x.id)}"><span><b>${esc(x.c.nome || '—')}</b><br><small>${esc(x.lotes.join(' / '))} · ${x.n} parcela(s)</small></span><span><b>${brl(x.val)}</b><br><small class="bad">${x.dias} dias</small></span></button>${zap(x.c, `Olá, ${x.c.nome}! Identificamos ${x.n} parcela(s) em atraso, no total de ${brl(x.val)} (sem encargos atualizados). Podemos ajudar a regularizar?`, 'Cobrar no WhatsApp')}</section>`).join('') || vazio('Nenhum cliente em atraso.')}`;
}

/* ---------- lotes ---------- */
const SIGLA = { 'Disponível': 'D', 'Reservado': 'R', 'Vendido': 'V', 'Bloqueado': 'B' };
function telaLotes() {
  const comLotes = new Set(L('lotes').map(l => l.empId));
  const emps = Store.list('empreendimentos').filter(e => comLotes.has(e.id)).sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));
  if (!emps.length) return vazio('Nenhum lote nesta empresa.');
  if (!emps.some(e => e.id === A.emp)) A.emp = emps[0].id;
  const ord = (a, b) => String(a).localeCompare(String(b), 'pt-BR', { numeric: true });
  const lotes = Store.list('lotes').filter(l => l.empId === A.emp).sort((a, b) => ord(a.quadra, b.quadra) || ord(a.numero, b.numero));
  const sel = lotes.find(l => l.id === A.lote), venda = sel && Store.list('vendas').find(v => v.loteId === sel.id && vendaAtiva(v));
  return `<select id="emp" aria-label="Empreendimento">${emps.map(e => `<option value="${esc(e.id)}" ${e.id === A.emp ? 'selected' : ''}>${esc(e.nome)}</option>`).join('')}</select>
  <div class="duas">${Object.entries(SIGLA).map(([s, k]) => `<div class="card st-${k}" style="text-align:center;background:var(--${{ D: 'dbg', R: 'rbg', V: 'vbg', B: 'line' }[k]})"><b class="num" style="font-size:20px">${lotes.filter(l => l.status === s).length}</b><br>${s} (${k})</div>`).join('')}</div>
  ${[...new Set(lotes.map(l => l.quadra))].map(q => card('Quadra ' + esc(q || '—'), `<div class="lotes">${lotes.filter(l => l.quadra === q).map(l => `<button class="st-${SIGLA[l.status] || 'B'}" data-lote="${esc(l.id)}" aria-pressed="${l.id === A.lote}" aria-label="Lote ${esc(l.numero)}, ${esc(l.status)}">${esc(l.numero)} ${SIGLA[l.status] || ''}</button>`).join('')}</div>`)).join('')}
  ${sel ? `<div class="fixo" role="status"><b>${esc(loteNome(sel))}</b> · ${esc(sel.status)}<br>Preço ${brl(sel.preco)}${sel.area ? ' · ' + esc(sel.area) + ' m²' : ''}${venda ? `<br><button data-abrir="${esc(venda.clienteId)}" style="margin-top:8px;background:transparent;border-color:#9DBBFF;color:#fff">${esc(cliente(venda.clienteId).nome || '—')} ›</button>` : sel.reservaPara ? '<br>Reservado para ' + esc(sel.reservaPara) : ''}</div>` : vazio('Toque em um lote para ver os detalhes.')}`;
}

/* ---------- casca ---------- */
const TELAS = { painel: ['Painel', telaPainel, 'painel'], cliente: ['Clientes', telaCliente, 'clientes'], cobranca: ['Cobrança', telaCobranca, 'inadimplencia'], lotes: ['Lotes', telaLotes, 'lotes'] };
const temaAtual = () => document.documentElement.dataset.tema === 'claro' ? 'claro' : 'escuro';
function render() {
  if (!A.user) return login();
  const permitidas = Object.entries(TELAS).filter(([, t]) => pode(A.user, t[2]));
  if (!permitidas.some(([k]) => k === A.view)) A.view = permitidas[0][0];
  const fs = filiaisUsuario();
  let corpo; try { corpo = TELAS[A.view][1](); } catch (e) { console.error(e); corpo = `<div class="erro">Erro ao montar a tela: ${esc(e.message)}</div>`; }
  $('#app').innerHTML = `<header class="top"><div class="linha"><img src="${LOGO_ICON}" alt="TRAXUP"><h1>${TELAS[A.view][0]}</h1><button data-atualizar aria-label="Atualizar dados">↻</button><button data-tema>${temaAtual() === 'claro' ? 'Escuro' : 'Claro'}</button><button data-sair>Sair</button></div>
  ${A.view !== 'cliente' && fs.length > 1 ? `<div class="chips">${[{ id: '*', nome: 'Todas' }, ...fs].map(f => `<button data-filial="${esc(f.id)}" aria-pressed="${A.filial === f.id}">${esc(f.nome)}</button>`).join('')}</div>` : ''}</header>
  <main>${corpo}<p class="sub" style="text-align:center">Atualizado às ${A.carregado.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })} · somente consulta</p></main>
  <nav>${permitidas.map(([k, t]) => `<button data-ir="${k}" ${k === A.view ? 'aria-current="page"' : ''}>${t[0]}</button>`).join('')}</nav>`;
}
function login(erro = '', dados) {
  const ult = dados || guarda('localStorage', s => JSON.parse(s.getItem('traxup_app_login') || '{}')) || {};
  $('#app').innerHTML = `<div class="entrada"><div class="arte"><svg class="curva" viewBox="0 0 800 600" preserveAspectRatio="none" aria-hidden="true"><path d="M-20 560C220 380 520 360 820 470"/></svg>
  <img class="marca" src="${LOGO_H}" alt="TRAXUP — Tecnologia que impulsiona negócios">
  <h2>Seu empreendimento sob controle <em>em um só lugar.</em></h2></div>
  <form class="login"><h1>Acesse o TRAXUP Imob</h1>${erro ? `<div class="erro" role="alert">${esc(erro)}</div>` : ''}
  <label>Código da empresa<input name="codigo" inputmode="numeric" autocomplete="organization" placeholder="ex.: 1000" value="${esc(ult.codigo || '')}"></label>
  <label>Login ou e-mail<input name="login" autocomplete="username" autocapitalize="none" spellcheck="false" placeholder="seu.login ou e-mail" required value="${esc(ult.login || '')}"></label>
  <label for="senha">Senha</label><div class="senha"><input id="senha" name="senha" type="password" autocomplete="current-password" autocapitalize="none" spellcheck="false" placeholder="Sua senha" required><button type="button" data-ver-senha aria-pressed="false">Mostrar</button></div>
  <label class="marcar"><input type="checkbox" name="manter"> Manter conectado neste aparelho</label>
  <button type="submit">Entrar →</button><p class="rodape">Ambiente seguro · somente consulta</p></form></div>`;
}
const esquecer = () => { for (const a of ['sessionStorage', 'localStorage']) guarda(a, s => s.removeItem(CHAVE)); };
function sair(msg = '', dados) {
  if (Store.token) { // primeiro deixa de receber avisos deste aparelho, depois encerra a sessão
    const headers = Store.authH(), fim = () => fetch('api/logout', { method: 'POST', headers }).catch(() => { });
    if (N.insc) apiPush('sair', { endpoint: N.insc.endpoint }).catch(() => { }).then(fim); else fim();
    N.insc?.unsubscribe().catch(() => { }); N.insc = null; N.msg = ''; N.avisos = [];
  }
  fecharAviso(); esquecer(); Store.token = null; Store.data = {}; Object.assign(A, { user: null, view: 'painel', filial: '*', cliente: '', busca: '', lote: '' }); login(msg, dados);
}
async function carregar(userId) {
  await Store.loadAll();
  const u = Store.get('usuarios', userId);
  if (!u || u.perfil === 'Corretor' || !pode(u, 'painel')) throw Error('Este app é para a administração. Corretores usam o endereço /corretor.');
  A.user = u; A.carregado = new Date(); render();
  if (!N.insc) lerInscricao().catch(() => { });
  conferirAvisos();
}
async function entrar(form) {
  const f = Object.fromEntries(new FormData(form)); const botao = form.querySelector('button'); botao.disabled = true; botao.textContent = 'Entrando…';
  try {
    const r = await fetch('api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ login: f.login, senha: f.senha, codigo: f.codigo }) });
    const j = await r.json(); if (!r.ok) throw Error(j.error || 'Não foi possível entrar.');
    Store.token = j.token; await carregar(j.userId);
    guarda('localStorage', s => s.setItem('traxup_app_login', JSON.stringify({ codigo: f.codigo, login: f.login })));
    esquecer(); guarda(f.manter ? 'localStorage' : 'sessionStorage', s => s.setItem(CHAVE, JSON.stringify({ userId: j.userId, token: j.token })));
  } catch (e) { sair(e.message === 'Failed to fetch' ? 'Sem conexão com o servidor.' : e.message, { codigo: f.codigo, login: f.login }); }
}
async function atualizar() {
  try { await carregar(A.user.id); } catch (e) { if (/Sessão|Acesso|bloque/i.test(e.message)) sair(e.message); else alert('Não foi possível atualizar. Verifique a conexão.'); }
}

document.addEventListener('submit', e => { e.preventDefault(); entrar(e.target); });
document.addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return; const d = b.dataset;
  if ('verSenha' in d) { const i = $('#senha'), ver = i.type === 'password'; i.type = ver ? 'text' : 'password'; b.textContent = ver ? 'Ocultar' : 'Mostrar'; b.setAttribute('aria-pressed', ver); return; }
  if (!A.user) return;
  if ('sair' in d) return sair();
  if (d.ler) return mostrarAviso(N.avisos[+d.ler]);
  if (d.aviso) { fecharAviso(); if (d.aviso === 'cobranca') { A.view = 'cobranca'; scrollTo(0, 0); atualizar(); } return; }
  if (d.push) { b.disabled = true; return notificacoes(d.push); }
  if ('atualizar' in d) return atualizar();
  if ('copiar' in d) return navigator.clipboard?.writeText(d.copiar).then(() => { b.textContent = 'Copiado'; }, () => { b.textContent = 'Não foi possível copiar'; });
  if ('tema' in d) { const t = temaAtual() === 'claro' ? 'escuro' : 'claro'; document.documentElement.dataset.tema = t; guarda('localStorage', s => s.setItem('traxup_app_tema', t)); }
  else if (d.ir) { A.view = d.ir; if (d.ir === 'cliente') A.cliente = ''; scrollTo(0, 0); }
  else if (d.filial) A.filial = d.filial;
  else if ('cliente' in d) { A.cliente = d.cliente; A.todasParc = false; scrollTo(0, 0); }
  else if (d.abrir) { A.view = 'cliente'; A.cliente = d.abrir; A.todasParc = false; scrollTo(0, 0); }
  else if ('parcelas' in d) A.todasParc = !A.todasParc;
  else if (d.lote) A.lote = d.lote;
  else return;
  render();
});
document.addEventListener('change', e => { const id = e.target.id; if (['ano', 'mes', 'emp', 'ipca'].includes(id)) { A[id] = e.target.value; if (id === 'emp') A.lote = ''; render(); } });
document.addEventListener('input', e => { if (e.target.id === 'busca') { A.busca = e.target.value; $('#achados').innerHTML = listaClientes(); } });

document.documentElement.dataset.tema = guarda('localStorage', s => s.getItem('traxup_app_tema')) || 'escuro';
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/app-sw.js', { scope: '/app' }).catch(() => { });
  navigator.serviceWorker.addEventListener('message', e => { if (e.data === 'aviso') conferirAvisos(); });
}
for (const ev of ['visibilitychange', 'focus', 'pageshow']) (ev === 'visibilitychange' ? document : window).addEventListener(ev, conferirAvisos);
setInterval(conferirAvisos, 15000); // no iPhone o toque na notificação pode não avisar o app
(async () => {
  const s = guarda('sessionStorage', x => JSON.parse(x.getItem(CHAVE))) || guarda('localStorage', x => JSON.parse(x.getItem(CHAVE)));
  if (!s?.token) return login();
  Store.token = s.token;
  try { await carregar(s.userId); } catch (e) { sair(e.message); }
})();
