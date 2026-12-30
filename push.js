'use strict';
/* Notificações do app (/app) pelo padrão Web Push (RFC 8030, 8291 e 8292), sem dependências.
 * Avisos: pagamento recebido, ações no painel do cliente, resumo às 08:00 e às 18:00 e parcelas que venceram sem pagamento.
 * Cada usuário recebe só o que é das empresas dele. Estado em DATA_DIR/push.json; chaves em DATA_DIR/vapid.json. */
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');

// só serviços de push conhecidos: o endereço vem do aparelho e o servidor vai acessá-lo
const HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/;
const b64u = b => Buffer.from(b).toString('base64url');
const hmac = (chave, dado) => crypto.createHmac('sha256', chave).update(dado).digest();

function cifrar(texto, p256dh, auth) {
  const ua = Buffer.from(p256dh, 'base64url'), segredo = Buffer.from(auth, 'base64url');
  const ec = crypto.createECDH('prime256v1'); const as = ec.generateKeys(); const salt = crypto.randomBytes(16);
  const ikm = hmac(hmac(segredo, ec.computeSecret(ua)), Buffer.concat([Buffer.from('WebPush: info\0'), ua, as, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, 'Content-Encoding: aes128gcm\0\x01').subarray(0, 16), nonce = hmac(prk, 'Content-Encoding: nonce\0\x01').subarray(0, 12);
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const corpo = Buffer.concat([c.update(Buffer.concat([Buffer.from(texto), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([as.length]), as, corpo]);
}

function transporteHTTPS(endpoint, headers, body) {
  return new Promise((ok, fail) => {
    const rq = https.request(endpoint, { method: 'POST', headers, timeout: 15000 }, rs => { rs.resume(); rs.on('end', () => ok(rs.statusCode)); });
    rq.on('timeout', () => rq.destroy(Error('tempo esgotado'))); rq.on('error', fail); rq.end(body);
  });
}

function criarPush({ dataDir, raiz, abrirTenant, bloqueado, contato = 'mailto:suporte@traxup.com.br', transporte = transporteHTTPS, agora = () => new Date() }) {
  // mesmas regras financeiras do sistema web
  const R = new Function(fs.readFileSync(path.join(raiz, 'src', 'core.js'), 'utf8') + '\nreturn { addDias, soma, saldoParcela, vendaAtiva, brl, ehAdmin, pode };')();
  const arqChaves = path.join(dataDir, 'vapid.json'), arqEstado = path.join(dataDir, 'push.json');
  const gravar = (arq, obj) => { fs.writeFileSync(arq + '.tmp', JSON.stringify(obj), { mode: 0o600 }); fs.renameSync(arq + '.tmp', arq); };
  let chaves; try { chaves = JSON.parse(fs.readFileSync(arqChaves, 'utf8')); } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    const ec = crypto.createECDH('prime256v1'); ec.generateKeys(); chaves = { publica: b64u(ec.getPublicKey()), privada: b64u(ec.getPrivateKey()) }; gravar(arqChaves, chaves);
  }
  const pub = Buffer.from(chaves.publica, 'base64url');
  const chavePrivada = crypto.createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', d: chaves.privada, x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) } });
  let estado; try { estado = JSON.parse(fs.readFileSync(arqEstado, 'utf8')); } catch { estado = {}; }
  estado.inscritos ||= {}; estado.tenants ||= {}; estado.avisos ||= {};
  const salvar = () => gravar(arqEstado, estado);

  // últimos avisos de cada usuário: o app lê daqui, sem depender do toque na notificação (o iPhone nem sempre repassa)
  function registrar(tn, userId, m) {
    const k = tn + '|' + userId, em = agora().getTime();
    const lista = (estado.avisos[k] || []).filter(a => a.tag !== m.tag || a.corpo !== m.corpo);
    estado.avisos[k] = [{ titulo: m.titulo, corpo: m.corpo, tag: m.tag, em }, ...lista].slice(0, 20); salvar();
  }
  async function enviar(insc, msg) {
    registrar(insc.tn, insc.userId, msg);
    const aud = new URL(insc.endpoint).origin;
    const jwt = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' })) + '.' + b64u(JSON.stringify({ aud, exp: Math.floor(agora().getTime() / 1000) + 12 * 3600, sub: contato }));
    const ass = crypto.sign('sha256', Buffer.from(jwt), { key: chavePrivada, dsaEncoding: 'ieee-p1363' });
    const body = cifrar(JSON.stringify({ ...msg, u: insc.userId }), insc.p256dh, insc.auth);
    try {
      const st = await transporte(insc.endpoint, { Authorization: `vapid t=${jwt}.${b64u(ass)}, k=${chaves.publica}`, 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', 'Content-Length': body.length, TTL: '86400', Urgency: 'normal' }, body);
      if (st === 404 || st === 410) { delete estado.inscritos[insc.endpoint]; salvar(); } else if (st >= 300) console.error('[push] resposta', st, aud);
      return st;
    } catch (e) { console.error('[push]', aud, e.message); return 0; }
  }

  /* ---------- quem recebe ---------- */
  const podeReceber = u => !!u && u.ativo !== false && u.perfil !== 'Corretor' && R.pode(u, 'painel');
  const vePorFilial = (u, fils) => R.ehAdmin(u) || (u.filiais || []).includes('*') || fils.some(f => (u.filiais || []).includes(f));
  const doTenant = tn => Object.values(estado.inscritos).filter(i => i.tn === tn);

  /* ---------- o que é novo na base ---------- */
  function pagamentos(db) {
    const out = [];
    for (const v of Object.values(db.vendas)) for (const p of v.parcelas || []) {
      const vistos = {};
      for (const q of p.pagamentos || []) { const k = `${q.data}|${q.valor}`; vistos[k] = (vistos[k] || 0) + 1; out.push({ chave: `${v.id}|${p.id}|${k}|${vistos[k]}`, v, p, data: q.data, valor: q.valor }); }
    }
    return out;
  }
  function novidades(tn, db) {
    const pags = pagamentos(db), nots = Object.values(db.notificacoes || {}), ant = estado.tenants[tn];
    const atual = { ...(ant || {}), pags: pags.map(x => x.chave), nots: nots.map(x => x.id) };
    estado.tenants[tn] = atual;
    if (!ant?.pags) return { pags: [], nots: [], mudou: true }; // primeira leitura: não avisa o que já existia
    const vp = new Set(ant.pags), vn = new Set(ant.nots);
    const res = { pags: pags.filter(x => !vp.has(x.chave)), nots: nots.filter(x => !vn.has(x.id)) };
    res.mudou = res.pags.length > 0 || res.nots.length > 0 || ant.pags.length !== atual.pags.length || ant.nots.length !== atual.nots.length;
    return res;
  }

  /* ---------- textos ---------- */
  const nomeCli = (db, id) => db.clientes[id]?.nome || 'Cliente';
  const nomeFil = (db, id) => db.filiais[id]?.nome || '';
  const qtd = (n, s, p) => `${n} ${n === 1 ? s : p}`;
  function msgsPagamento(db, itens) {
    if (itens.length > 3) return [{ titulo: 'Pagamentos recebidos', corpo: `${itens.length} pagamentos registrados · ${R.brl(R.soma(itens, x => x.valor))}`, tag: 'pag-' + agora().getTime() }];
    return itens.map(x => ({ titulo: `Pagamento recebido · ${R.brl(x.valor)}`, corpo: `${nomeCli(db, x.v.clienteId)} · ${nomeFil(db, x.v.filialId)}`, tag: 'pag-' + x.chave }));
  }
  const parcelasAbertas = (db, u) => Object.values(db.vendas).filter(v => R.vendaAtiva(v) && vePorFilial(u, [v.filialId])).flatMap(v => (v.parcelas || []).filter(p => R.saldoParcela(p) > 0).map(p => ({ v, p, saldo: R.saldoParcela(p) })));
  function resumo(db, u, dia, manha) {
    const ab = parcelasAbertas(db, u), hojeVence = ab.filter(x => x.p.venc === dia), atraso = ab.filter(x => x.p.venc < dia);
    const txtAtraso = atraso.length ? `Em atraso: ${R.brl(R.soma(atraso, x => x.saldo))} (${qtd(new Set(atraso.map(x => x.v.clienteId)).size, 'cliente', 'clientes')})` : 'Ninguém em atraso';
    const txtVence = hojeVence.length ? `${qtd(hojeVence.length, 'parcela', 'parcelas')}, ${R.brl(R.soma(hojeVence, x => x.saldo))}` : 'nada';
    if (manha) return { titulo: 'Resumo da manhã', corpo: `Vence hoje: ${txtVence}\n${txtAtraso}`, tag: 'resumo-manha' };
    const rec = pagamentos(db).filter(x => x.data === dia && vePorFilial(u, [x.v.filialId]));
    return { titulo: 'Fechamento do dia', corpo: `Recebido hoje: ${R.brl(R.soma(rec, x => x.valor))} (${qtd(rec.length, 'pagamento', 'pagamentos')})\nAinda vence hoje: ${txtVence}\n${txtAtraso}`, tag: 'resumo-tarde' };
  }
  function venceram(db, u, de, ate) {
    const it = parcelasAbertas(db, u).filter(x => x.p.venc >= de && x.p.venc <= ate); if (!it.length) return null;
    const nomes = [...new Set(it.map(x => nomeCli(db, x.v.clienteId)))];
    return { titulo: `${qtd(it.length, 'parcela venceu', 'parcelas venceram')} sem pagamento`, corpo: `${R.brl(R.soma(it, x => x.saldo))} · ${nomes.slice(0, 3).join(', ')}${nomes.length > 3 ? ` e mais ${nomes.length - 3}` : ''}`, tag: 'venceu-' + ate };
  }

  /* ---------- ciclo ---------- */
  function relogio() {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Recife', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(agora()).map(x => [x.type, x.value]));
    return { dia: `${p.year}-${p.month}-${p.day}`, hora: +p.hour };
  }
  let rodando = false;
  async function verificar() {
    if (rodando) return; rodando = true;
    try {
      const { dia, hora } = relogio();
      for (const tn of new Set(Object.values(estado.inscritos).map(i => i.tn))) {
        try {
          if (bloqueado(tn)) continue; const t = abrirTenant(tn); if (!t) continue; const db = t.db;
          const n = novidades(tn, db), st = estado.tenants[tn];
          // janelas com folga: se o servidor estiver reiniciando na hora certa, o resumo sai assim que voltar
          const manha = hora >= 8 && hora < 12 && st.manha !== dia, tarde = hora >= 18 && hora < 23 && st.tarde !== dia;
          const ontem = R.addDias(dia, -1), desde = st.vencidasAte ? R.addDias(st.vencidasAte, 1) : ontem;
          if (manha) st.manha = dia; if (tarde) st.tarde = dia;
          if (manha) st.vencidasAte = ontem;
          if (n.mudou || manha || tarde) salvar(); // grava antes de enviar: nunca repete o mesmo aviso
          if (!n.pags.length && !n.nots.length && !manha && !tarde) continue;
          for (const insc of doTenant(tn)) {
            const u = db.usuarios[insc.userId];
            if (!podeReceber(u)) { delete estado.inscritos[insc.endpoint]; salvar(); continue; }
            const msgs = msgsPagamento(db, n.pags.filter(x => vePorFilial(u, [x.v.filialId])));
            for (const x of n.nots) {
              const fils = x.filialId ? [x.filialId] : [db.clientes[x.clienteId]?.filialId, ...Object.values(db.vendas).filter(v => v.clienteId === x.clienteId).map(v => v.filialId)].filter(Boolean);
              if (vePorFilial(u, fils)) msgs.push({ titulo: x.clienteNome || 'Painel do cliente', corpo: x.texto, tag: x.id });
            }
            if (manha) { msgs.push(resumo(db, u, dia, true)); const v = venceram(db, u, desde, ontem); if (v) msgs.push(v); }
            if (tarde) msgs.push(resumo(db, u, dia, false));
            for (const m of msgs) await enviar(insc, m);
          }
        } catch (e) { console.error('[push]', tn, e.message); }
      }
    } finally { rodando = false; }
  }

  return {
    chavePublica: chaves.publica,
    verificar,
    recentes: (tn, userId) => estado.avisos[tn + '|' + userId] || [],
    inscrever(tn, user, sub) {
      const endpoint = String(sub?.endpoint || ''), p256dh = String(sub?.keys?.p256dh || ''), auth = String(sub?.keys?.auth || '');
      let u; try { u = new URL(endpoint); } catch { u = null; }
      if (!u || u.protocol !== 'https:' || !HOSTS.test(u.hostname) || endpoint.length > 1000 || Buffer.from(p256dh, 'base64url').length !== 65 || Buffer.from(auth, 'base64url').length !== 16) throw Object.assign(Error('Este aparelho não informou um endereço de notificação válido.'), { status: 400 });
      if (!podeReceber(user)) throw Object.assign(Error('Seu usuário não recebe notificações do app.'), { status: 403 });
      if (!doTenant(tn).length) delete estado.tenants[tn]?.pags; // ninguém ouvia: recomeça sem avisar o acumulado
      estado.inscritos[endpoint] = { tn, userId: user.id, endpoint, p256dh, auth };
      const t = abrirTenant(tn); if (t && !estado.tenants[tn]?.pags) novidades(tn, t.db);
      salvar();
    },
    remover(tn, userId, endpoint) { const i = estado.inscritos[endpoint]; if (i && i.tn === tn && i.userId === userId) { delete estado.inscritos[endpoint]; salvar(); } },
    async testar(tn, userId, endpoint) {
      const i = estado.inscritos[endpoint]; if (!i || i.tn !== tn || i.userId !== userId) throw Object.assign(Error('Ative as notificações neste aparelho primeiro.'), { status: 404 });
      // mesmo formato dos avisos reais: o resumo usa os dados do usuário; o pagamento é fictício e marcado como teste
      const t = abrirTenant(tn), db = t.db, u = db.usuarios[userId], { dia, hora } = relogio();
      const msgs = [
        { titulo: `TESTE · Pagamento recebido · ${R.brl(150000)}`, corpo: `Cliente Exemplo · ${Object.values(db.filiais).find(f => vePorFilial(u, [f.id]))?.nome || 'Empresa'}`, tag: 'teste-pag' },
        resumo(db, u, dia, hora < 18)
      ];
      msgs[1] = { ...msgs[1], titulo: 'TESTE · ' + msgs[1].titulo, tag: 'teste-resumo' };
      for (const m of msgs) {
        const st = await enviar(i, m);
        if (!(st >= 200 && st < 300)) throw Object.assign(Error('O serviço de notificações recusou o envio (' + (st || 'sem conexão') + ').'), { status: 502 });
      }
    }
  };
}

module.exports = { criarPush, cifrar };
