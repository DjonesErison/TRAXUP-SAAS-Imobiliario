#!/usr/bin/env node
// Corrige os vencimentos de uma faixa de parcelas de um contrato: a partir da data informada, mês a mês (ou a cada --intervalo meses), sempre no mesmo dia.
// Só os vencimentos mudam (valor, pagamentos e numeração ficam iguais). Parcelas com pagamento não são alteradas.
//
// Uso (no VPS):
//   node scripts/redatar-parcelas.mjs --cliente "HUGO ISMAEL CARVALHO" --tipo Mensal --de 8 --ate 192 --inicio 2027-01-10        → só mostra
//   sudo systemctl stop traxup-imob && node scripts/redatar-parcelas.mjs ...mesmos parâmetros... --aplicar && sudo systemctl start traxup-imob
// Em vez de --cliente, pode usar --contrato LFT-A-01. Intercaladas anuais: --tipo Intercalada --intervalo 12.
import fs from 'node:fs'; import path from 'node:path'; import { execSync } from 'node:child_process'; import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const a = process.argv.slice(2); const opt = k => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
const aplicar = a.includes('--aplicar'), tipo = opt('--tipo') || 'Mensal', de = +opt('--de'), ate = +opt('--ate'), inicio = opt('--inicio') || '', intervalo = +(opt('--intervalo') || 1);
const cliente = opt('--cliente'), contrato = opt('--contrato');
if ((!cliente && !contrato) || !(de >= 1) || !(ate >= de) || !/^\d{4}-\d{2}-\d{2}$/.test(inicio) || !(intervalo >= 1)) { console.error('Uso: node scripts/redatar-parcelas.mjs --cliente "NOME" (ou --contrato NUMERO) --tipo Mensal --de 8 --ate 192 --inicio 2027-01-10 [--aplicar]'); process.exit(1); }
let dataDir = process.env.DATA_DIR || 'data'; if (!process.env.DATA_DIR) try { const m = fs.readFileSync(path.join(root, '.env'), 'utf8').match(/^DATA_DIR=([^\s#]+)/m); if (m) dataDir = m[1].replace(/^["']|["']$/g, ''); } catch { }
const file = opt('--base') || path.resolve(root, dataDir, 'db.json');
const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const dataBR = s => String(s || '').split('-').reverse().join('/');
const addMeses = (iso, n) => { const [y, m, d] = iso.split('-').map(Number); const t = m - 1 + n, yy = y + Math.floor(t / 12), mm = ((t % 12) + 12) % 12; const last = new Date(Date.UTC(yy, mm + 1, 0)).getUTCDate(); return `${yy}-${String(mm + 1).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`; };

if (aplicar) { try { if (execSync('systemctl is-active traxup-imob 2>/dev/null || true').toString().trim() === 'active') { console.error('Pare o serviço antes de aplicar: sudo systemctl stop traxup-imob'); process.exit(1); } } catch { } }
const db = JSON.parse(fs.readFileSync(file, 'utf8'));
let vs = Object.values(db.vendas || {}).filter(v => v.status !== 'Distratado');
if (contrato) vs = vs.filter(v => norm(v.numero) === norm(contrato));
else { const partes = norm(cliente).split(' '); vs = vs.filter(v => { const n = norm(db.clientes?.[v.clienteId]?.nome); return partes.every(p => n.includes(p)); }); }
if (!vs.length) { console.error('Nenhum contrato ativo encontrado.'); process.exit(1); }
if (vs.length > 1) { console.error('Mais de um contrato encontrado — rode de novo com --contrato:'); for (const v of vs) console.error(`  ${v.numero} · ${db.clientes?.[v.clienteId]?.nome}`); process.exit(1); }
const v = vs[0]; const num = p => { const m = String(p.ref || '').match(/^(\d+)\/(\d+)$/); return m ? +m[1] : null; };
const alvo = (v.parcelas || []).filter(p => p.tipo === tipo && num(p) >= de && num(p) <= ate).sort((x, y) => num(x) - num(y));
console.log(`${v.numero} · ${db.clientes?.[v.clienteId]?.nome} · ${db.filiais?.[v.filialId]?.nome || ''} · ${tipo} ${de} a ${ate} · a cada ${intervalo} mês(es) · ${alvo.length} parcela(s) encontrada(s)`);
const ant = (v.parcelas || []).find(p => p.tipo === tipo && num(p) === de - 1); if (ant) console.log(`  parcela anterior (não muda): ${ant.ref} ${dataBR(ant.venc)}`);
const mud = [], pagas = [];
for (const p of alvo) { const novo = addMeses(inicio, (num(p) - de) * intervalo); if ((p.pagamentos || []).length) { pagas.push(p); continue; } if (novo !== p.venc) mud.push({ p, novo }); }
const mostra = mud.length > 8 ? [...mud.slice(0, 5), null, ...mud.slice(-2)] : mud;
for (const x of mostra) console.log(x ? `  ${x.p.ref.padEnd(8)} ${dataBR(x.p.venc)} → ${dataBR(x.novo)}` : '  …');
if (pagas.length) console.log(`  ${pagas.length} parcela(s) com pagamento ficam como estão: ${pagas.map(p => p.ref).join(', ')}`);
const bols = Object.values(db.boletos || {}).filter(b => b.status !== 'Cancelado' && mud.some(x => x.p.id === b.parcelaId));
if (bols.length) console.log(`  ATENÇÃO: ${bols.length} boleto(s) já emitido(s) para essas parcelas continuam com o vencimento antigo — cancele e emita de novo.`);
console.log(`  ${mud.length} vencimento(s) a alterar.`);
if (!aplicar) { console.log('\nNada foi alterado. Para gravar, pare o serviço e rode de novo com --aplicar.'); process.exit(0); }
if (!mud.length) process.exit(0);
const bk = file + '.antes-redatar-' + Date.now(); fs.copyFileSync(file, bk); const agora = new Date().toISOString();
for (const x of mud) x.p.venc = x.novo;
v.atualizadoEm = agora; (v.historico ||= []).push({ data: agora, usuario: 'Correção', acao: `Vencimentos das parcelas ${tipo} ${de} a ${ate}/${String(alvo[0]?.ref || '').split('/')[1] || ''} corrigidos: a partir de ${dataBR(inicio)}, ${intervalo === 1 ? 'todo dia ' + (+inicio.slice(8)) : 'a cada ' + intervalo + ' meses'} (${mud.length} parcelas)` });
const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(db)); fs.renameSync(tmp, file);
console.log(`\nGravado. Cópia de segurança: ${bk}\nInicie o serviço: sudo systemctl start traxup-imob`);
