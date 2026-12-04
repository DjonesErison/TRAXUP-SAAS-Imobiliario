#!/usr/bin/env node
// Completa parcelas que faltaram na importação do Vico, usando a própria numeração dos contratos (ex.: "Mensal 25/192" → faltam 26 a 192).
// Valor: o valor regular das parcelas existentes; a última parcela que falta absorve o centavo para fechar o valor da venda.
// Vencimento: mesmo dia do mês das parcelas existentes, mês a mês; sábado e domingo passam para a segunda-feira (como no Vico).
//
// Uso (no VPS):
//   node scripts/completar-parcelas.mjs                         → só mostra o plano (não altera nada)
//   node scripts/completar-parcelas.mjs --so LFT-K-12,BUSCA-M-18 → só esses contratos
//   sudo systemctl stop traxup-imob && node scripts/completar-parcelas.mjs --so LFT-K-12,BUSCA-M-18 --aplicar && sudo systemctl start traxup-imob
//   --ajuste-na-ultima todas as novas com o valor regular; a diferença de centavos vai para a última parcela (ex.: 192/192)
//   --dia-fixo mantém o dia exato mesmo em sábado/domingo (sem passar para segunda)
//   --forcar grava também os contratos com ATENÇÃO (use só depois de conferir no contrato)
import fs from 'node:fs'; import path from 'node:path'; import { execSync } from 'node:child_process'; import { fileURLToPath } from 'node:url'; import crypto from 'node:crypto';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const a = process.argv.slice(2); const opt = k => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
const aplicar = a.includes('--aplicar'), forcar = a.includes('--forcar'), diaFixo = a.includes('--dia-fixo'), naUltima = a.includes('--ajuste-na-ultima'), so = (opt('--so') || '').split(',').map(s => s.trim()).filter(Boolean);
let dataDir = process.env.DATA_DIR || 'data'; if (!process.env.DATA_DIR) try { const m = fs.readFileSync(path.join(root, '.env'), 'utf8').match(/^DATA_DIR=([^\s#]+)/m); if (m) dataDir = m[1].replace(/^["']|["']$/g, ''); } catch { }
const file = opt('--base') || path.resolve(root, dataDir, 'db.json');
const brl = c => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const dataBR = s => s.split('-').reverse().join('/');
const moda = arr => { const m = new Map(); for (const x of arr) m.set(x, (m.get(x) || 0) + 1); return [...m.entries()].sort((x, y) => y[1] - x[1])[0]?.[0]; };
const iso = (y, m, d) => { const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate(); const dt = new Date(Date.UTC(y, m, Math.min(d, last))); const w = diaFixo ? -1 : dt.getUTCDay(); if (w === 6) dt.setUTCDate(dt.getUTCDate() + 2); if (w === 0) dt.setUTCDate(dt.getUTCDate() + 1); return dt.toISOString().slice(0, 10); };
const numRef = p => { const m = String(p.ref || '').match(/^(\d+)\/(\d+)$/); return m ? [+m[1], +m[2]] : null; };

if (aplicar) { try { if (execSync('systemctl is-active traxup-imob 2>/dev/null || true').toString().trim() === 'active') { console.error('Pare o serviço antes de aplicar: sudo systemctl stop traxup-imob'); process.exit(1); } } catch { } }
const db = JSON.parse(fs.readFileSync(file, 'utf8'));
const planos = [];
for (const v of Object.values(db.vendas || {})) {
  if (v.status === 'Distratado' || (so.length && !so.includes(v.numero))) continue;
  const ps = v.parcelas || []; const faltas = [];
  for (const tipo of ['Entrada', 'Mensal', 'Intercalada']) {
    const doTipo = ps.filter(p => p.tipo === tipo); const refs = doTipo.map(numRef).filter(Boolean); if (!refs.length) continue;
    const N = Math.max(...refs.map(r => r[1])), tem = new Set(refs.map(r => r[0]));
    const falt = []; for (let k = 1; k <= N; k++) if (!tem.has(k)) falt.push(k); if (!falt.length) continue;
    // âncora de datas: parcela existente no dia "nominal" (o dia do mês mais comum)
    const dia = moda(doTipo.map(p => +String(p.venc).slice(8, 10)).filter(Boolean));
    const comRef = doTipo.map(p => ({ p, r: numRef(p) })).filter(x => x.r && /^\d{4}-\d{2}-\d{2}$/.test(String(x.p.venc))).sort((x, y) => x.r[0] - y.r[0]);
    const anc = comRef.find(x => +x.p.venc.slice(8, 10) === dia) || comRef[0];
    let intervalo = 1; if (comRef.length > 1) { const f = comRef[0], l = comRef[comRef.length - 1]; const meses = (+l.p.venc.slice(0, 4) - +f.p.venc.slice(0, 4)) * 12 + (+l.p.venc.slice(5, 7) - +f.p.venc.slice(5, 7)); if (l.r[0] > f.r[0]) intervalo = Math.max(1, Math.round(meses / (l.r[0] - f.r[0]))); }
    faltas.push({ tipo, N, falt, regular: moda(doTipo.map(p => p.valor)), anc, dia, intervalo });
  }
  if (!faltas.length) continue;
  const falta = v.valor - ps.reduce((s, p) => s + (p.valor || 0), 0);
  const novas = []; const avisos = [];
  if (faltas.length > 1) avisos.push(`faltam parcelas de mais de um tipo (${faltas.map(f => f.tipo).join(', ')}) — não dá para fechar o valor com segurança`);
  for (const f of faltas) {
    const [y0, m0] = [+f.anc.p.venc.slice(0, 4), +f.anc.p.venc.slice(5, 7) - 1], k0 = f.anc.r[0];
    f.falt.forEach((k, i) => { const mm = m0 + (k - k0) * f.intervalo; novas.push({ id: crypto.randomUUID(), tipo: f.tipo, ref: `${k}/${f.N}`, venc: iso(y0 + Math.floor(mm / 12), ((mm % 12) + 12) % 12, f.dia), valor: f.regular, juros: 0, multa: 0, pagamentos: [] }); });
  }
  let ajuste = null;
  if (faltas.length === 1 && naUltima) {
    // todas as novas com o valor regular; o centavo de diferença vai para a última parcela do contrato (ex.: 192/192)
    const f = faltas[0], dif = falta - f.regular * novas.length;
    const todas = [...ps.filter(p => p.tipo === f.tipo), ...novas].map(p => ({ p, r: numRef(p) })).filter(x => x.r).sort((x, y) => y.r[0] - x.r[0]);
    const alvo = todas[0]?.p;
    if (dif && alvo) { if ((alvo.pagamentos || []).length) avisos.push(`a última parcela (${alvo.ref}) já tem pagamento — não dá para ajustar nela`); else { ajuste = { p: alvo, de: alvo.valor, para: alvo.valor + dif }; if (ajuste.para <= 0 || Math.abs(dif) > Math.max(100, f.regular * 0.01) * 5) avisos.push(`o ajuste de ${brl(dif)} na ${alvo.ref} é grande — confira o contrato antes`); } }
  } else if (faltas.length === 1) {
    const ult = novas[novas.length - 1]; ult.valor = falta - faltas[0].regular * (novas.length - 1);
    if (ult.valor <= 0 || Math.abs(ult.valor - faltas[0].regular) > Math.max(100, faltas[0].regular * 0.01)) avisos.push(`a última parcela ficaria com ${brl(ult.valor)}, longe do valor regular de ${brl(faltas[0].regular)} — confira o contrato antes`);
  }
  const soma = novas.reduce((s, p) => s + p.valor, 0) + (ajuste ? ajuste.para - ajuste.de : 0);
  planos.push({ v, novas, faltas, falta, soma, avisos, ajuste });
}

if (!planos.length) { console.log('Nenhum contrato com parcelas faltando' + (so.length ? ' entre: ' + so.join(', ') : '') + '.'); process.exit(0); }
for (const x of planos) {
  const cli = db.clientes?.[x.v.clienteId]?.nome || '—';
  console.log(`\n${x.v.numero} · ${cli} · venda ${brl(x.v.valor)} · faltam ${brl(x.falta)}`);
  for (const f of x.faltas) console.log(`  ${f.tipo}: tem ${f.N - f.falt.length} de ${f.N}, faltam ${f.falt.length} (${f.falt.length > 6 ? f.falt.slice(0, 3).join(', ') + ' … ' + f.falt.slice(-2).join(', ') : f.falt.join(', ')}) · valor regular ${brl(f.regular)} · dia ${f.dia} · a cada ${f.intervalo} mês(es)`);
  const mostra = x.novas.length > 6 ? [...x.novas.slice(0, 3), null, ...x.novas.slice(-2)] : x.novas;
  for (const p of mostra) console.log(p ? `    ${p.tipo} ${p.ref.padEnd(8)} ${dataBR(p.venc)}  ${brl(p.valor)}` : '    …');
  if (x.ajuste) console.log(`    ajuste de arredondamento: ${x.ajuste.p.tipo} ${x.ajuste.p.ref} ${brl(x.ajuste.de)} → ${brl(x.ajuste.para)}`);
  console.log(`  Novas parcelas: ${x.novas.length} · ${x.ajuste ? 'com o ajuste, ' : ''}soma ${brl(x.soma)} · ${x.soma === x.falta ? 'fecha com o valor da venda ✓' : `DIFERENÇA de ${brl(x.falta - x.soma)}`}`);
  for (const w of x.avisos) console.log(`  ATENÇÃO: ${w}`);
}
const aptos = planos.filter(x => forcar || !x.avisos.length);
if (!aplicar) { console.log(`\nNada foi alterado. ${aptos.length} contrato(s) prontos para completar${planos.length > aptos.length ? `; ${planos.length - aptos.length} com ATENÇÃO ficam de fora (use --forcar depois de conferir)` : ''}. Para gravar, pare o serviço e rode de novo com --aplicar.`); process.exit(0); }
if (!aptos.length) { console.log('\nNenhum contrato sem ATENÇÃO para gravar.'); process.exit(0); }
const bk = file + '.antes-completar-' + Date.now(); fs.copyFileSync(file, bk);
const agora = new Date().toISOString();
for (const x of aptos) {
  x.v.parcelas.push(...x.novas); if (x.ajuste) x.ajuste.p.valor = x.ajuste.para; x.v.atualizadoEm = agora;
  const f = x.faltas[0]; (x.v.historico ||= []).push({ data: agora, usuario: 'Correção', acao: `${x.novas.length} parcela(s) ${f.tipo} (${f.falt[0]} a ${f.falt[f.falt.length - 1]}/${f.N}) incluída(s), total ${brl(x.novas.reduce((s, p) => s + p.valor, 0))} — faltaram na importação do Vico${x.ajuste ? `; arredondamento na ${x.ajuste.p.ref}: ${brl(x.ajuste.de)} → ${brl(x.ajuste.para)}` : ''}` });
}
const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(db)); fs.renameSync(tmp, file);
console.log(`\nGravado: ${aptos.map(x => x.v.numero).join(', ')}. Cópia de segurança: ${bk}\nInicie o serviço: sudo systemctl start traxup-imob`);
