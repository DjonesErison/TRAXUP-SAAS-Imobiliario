#!/usr/bin/env node
// Diagnóstico de um cliente: mostra os contratos e as parcelas dele em todas as bases (somente leitura, não altera nada).
// Uso (no VPS):  node scripts/diagnostico-cliente.mjs "GLEISE GOMES SOARES"
import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const busca = process.argv.slice(2).join(' ').trim();
if (!busca) { console.error('Uso: node scripts/diagnostico-cliente.mjs "NOME DO CLIENTE"'); process.exit(1); }
let dataDir = process.env.DATA_DIR || 'data'; if (!process.env.DATA_DIR) try { const m = fs.readFileSync(path.join(root, '.env'), 'utf8').match(/^DATA_DIR=([^\s#]+)/m); if (m) dataDir = m[1].replace(/^["']|["']$/g, ''); } catch { }
const base = path.resolve(root, dataDir);
const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const brl = c => ((c || 0) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const q = norm(busca), partes = q.split(' ').filter(Boolean);
const arquivos = [['padrão', path.join(base, 'db.json')]];
try { for (const c of fs.readdirSync(path.join(base, 'clientes'))) arquivos.push([c, path.join(base, 'clientes', c, 'db.json')]); } catch { }
let achou = 0;
for (const [tenant, file] of arquivos) {
  if (!fs.existsSync(file)) continue;
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  const clientes = Object.values(db.clientes || {}), vendas = Object.values(db.vendas || {});
  const cs = clientes.filter(c => { const n = norm(c.nome); return partes.every(p => n.includes(p)); });
  // contratos ligados a esses clientes, e contratos que citam o nome no histórico (ex.: cessão de direitos)
  const ids = new Set(cs.map(c => c.id));
  const vs = vendas.filter(v => ids.has(v.clienteId) || (v.historico || []).some(h => partes.every(p => norm(h.acao).includes(p))));
  if (!cs.length && !vs.length) continue;
  achou++;
  console.log(`\n===== Base: ${tenant} (${file})`);
  console.log(`Clientes encontrados: ${cs.length}`);
  for (const c of cs) console.log(`  - ${c.nome} · id ${c.id} · CPF ${c.cpf || '—'} · filial ${db.filiais?.[c.filialId]?.nome || c.filialId || '—'} · contratos ligados: ${vendas.filter(v => v.clienteId === c.id).length}`);
  if (cs.length > 1) console.log('  ATENÇÃO: há mais de um cadastro com esse nome — as parcelas podem estar no outro cadastro.');
  for (const v of vs) {
    const ps = v.parcelas || [], lote = db.lotes?.[v.loteId];
    const semVenc = ps.filter(p => !/^\d{4}-\d{2}-\d{2}$/.test(String(p.venc || ''))), semValor = ps.filter(p => !(Number(p.valor) > 0));
    const pago = ps.reduce((s, p) => s + (p.pagamentos || []).reduce((a, x) => a + (x.valor || 0), 0), 0), total = ps.reduce((s, p) => s + (p.valor || 0), 0);
    console.log(`\n  Contrato ${v.numero || v.id} · id ${v.id}`);
    console.log(`    titular atual: ${db.clientes?.[v.clienteId]?.nome || `(cliente ${v.clienteId} NÃO EXISTE)`}${ids.has(v.clienteId) ? '' : '  ← encontrado só pelo histórico'}`);
    console.log(`    status: ${v.status || 'Ativo'} · filial: ${db.filiais?.[v.filialId]?.nome || `(filial ${v.filialId} NÃO EXISTE)`} · lote: ${lote ? `${lote.quadra || ''} ${lote.numero || ''} (${lote.status || ''})` : `(lote ${v.loteId} NÃO EXISTE)`} · empreendimento: ${lote ? db.empreendimentos?.[lote.empId]?.nome || `(${lote.empId} NÃO EXISTE)` : '—'}`);
    console.log(`    valor da venda: ${brl(v.valor)} · parcelas: ${ps.length} · soma das parcelas: ${brl(total)} · pago: ${brl(pago)}`);
    const porTipo = {}; for (const p of ps) porTipo[p.tipo || '(sem tipo)'] = (porTipo[p.tipo || '(sem tipo)'] || 0) + 1;
    console.log(`    por tipo: ${Object.entries(porTipo).map(([t, n]) => `${t} ${n}`).join(' · ') || 'nenhuma'}`);
    if (!ps.length) console.log('    PROBLEMA: o contrato não tem nenhuma parcela cadastrada.');
    if (semVenc.length) console.log(`    PROBLEMA: ${semVenc.length} parcela(s) com vencimento inválido: ${semVenc.slice(0, 5).map(p => JSON.stringify(p.venc)).join(', ')}`);
    if (semValor.length) console.log(`    AVISO: ${semValor.length} parcela(s) com valor zero ou inválido.`);
    if (v.status === 'Distratado') console.log('    AVISO: contrato distratado — as parcelas não aparecem no Contas a Receber.');
    if (v.historico?.length) console.log(`    últimas ações: ${v.historico.slice(-4).map(h => `${(h.data || '').slice(0, 10)} ${h.usuario || ''}: ${h.acao}`).join(' | ')}`);
  }
}
if (!achou) console.log(`Nenhum cliente ou contrato encontrado para "${busca}".`);
