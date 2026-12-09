#!/usr/bin/env node
// Confere se os clientes aparecem em todas as empresas (filiais) onde têm contrato. Somente leitura, não altera nada.
// Uso (no VPS):  node scripts/conferir-clientes-empresas.mjs [--sql Vico_Banco_Completo_AAAA-MM-DD.sql] [--detalhe] [--todas]
//   confere só a base principal (código 1000: Busca, LFT, Manoa); --todas inclui as bases dos clientes do SaaS
//   --sql      compara também com o backup do Vico (clientes e vínculos por empresa)
//   --detalhe  lista os nomes de cada problema (sem ele, mostra só os 15 primeiros)
import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2); const opt = k => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const detalhe = args.includes('--detalhe'), LIM = detalhe ? Infinity : 15;
let dataDir = process.env.DATA_DIR || 'data'; if (!process.env.DATA_DIR) try { const m = fs.readFileSync(path.join(root, '.env'), 'utf8').match(/^DATA_DIR=([^\s#]+)/m); if (m) dataDir = m[1].replace(/^["']|["']$/g, ''); } catch { }
const base = path.resolve(root, dataDir);
const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();
const dig = s => String(s || '').replace(/\D/g, '');
const lista = (titulo, itens) => { console.log(`  ${itens.length ? '⚠' : '✔'} ${titulo}: ${itens.length}`); for (const x of itens.slice(0, LIM)) console.log('      - ' + x); if (itens.length > LIM) console.log(`      … e mais ${itens.length - LIM} (use --detalhe)`); };

// backup do Vico (opcional): clientes e as empresas em que cada um tem vínculo
let vico = null;
if (opt('--sql')) {
  vico = { clientes: [], records: [] };
  for (const line of fs.readFileSync(opt('--sql'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^INSERT INTO (\w+) \([^)]*\) VALUES \('((?:[^']|'')*)','((?:[^']|'')*)',(\d+)\);?\s*$/);
    if (!m) continue; const o = { id: m[2].replace(/''/g, "'"), ...JSON.parse(m[3].replace(/''/g, "'")) };
    if (m[1] === 'clients') vico.clientes.push(o); else if (m[1] === 'records') vico.records.push(o);
  }
}

const arquivos = [['padrão (código 1000)', path.join(base, 'db.json')]];
if (args.includes('--todas')) try { for (const c of fs.readdirSync(path.join(base, 'clientes'))) arquivos.push([c, path.join(base, 'clientes', c, 'db.json')]); } catch { }
let problemas = 0;
for (const [tenant, file] of arquivos) {
  if (!fs.existsSync(file)) continue;
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  const filiais = Object.values(db.filiais || {}), clientes = Object.values(db.clientes || {}), vendas = Object.values(db.vendas || {});
  if (!filiais.length) continue;
  const nomeF = id => db.filiais?.[id]?.nome || '(sem empresa)';
  const cli = id => db.clientes?.[id];
  console.log(`\n================ Base: ${tenant} · ${filiais.length} empresa(s) · ${clientes.length} clientes · ${vendas.length} vendas`);

  // problemas gerais da base
  const semFilial = clientes.filter(c => !c.filialId || !db.filiais?.[c.filialId]).map(c => c.nome);
  const vSemCli = vendas.filter(v => !v.clienteId || !cli(v.clienteId)).map(v => `contrato ${v.numero || v.id} · ${nomeF(v.filialId)}`);
  const porCpf = {}; for (const c of clientes) if (dig(c.cpf).length >= 11) (porCpf[dig(c.cpf)] ||= []).push(c);
  const dupCpf = Object.values(porCpf).filter(a => a.length > 1).map(a => a.map(c => `${c.nome} (${nomeF(c.filialId)})`).join(' = '));
  lista('Clientes sem empresa', semFilial);
  lista('Vendas sem cliente (ou cliente excluído)', vSemCli);
  lista('Mesmo CPF em mais de um cadastro', dupCpf);
  problemas += semFilial.length + vSemCli.length + dupCpf.length;

  for (const f of filiais.sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'))) {
    const cad = clientes.filter(c => c.filialId === f.id);
    const vs = vendas.filter(v => v.filialId === f.id);
    const comVenda = [...new Set(vs.map(v => v.clienteId).filter(cli))];
    // o cliente comprou nesta empresa, mas o cadastro está em outra: não aparece na tela Clientes desta empresa
    const fora = comVenda.map(cli).filter(c => c.filialId !== f.id);
    // vínculo vindo do Vico com esta empresa, sem cadastro nem venda aqui
    // cônjuge do Vico fica dentro do cadastro do titular: está certo se o titular do mesmo lote comprou aqui
    const CONJ = /c[oô]njuge|companheir/i, lk = l => norm(l.empresa) + '|' + norm(l.lote);
    const lotesComTitularAqui = new Set(comVenda.map(cli).flatMap(c => (c.vinculosVico || []).filter(l => !CONJ.test(l.papel || '')).map(lk)));
    const vincSemVenda = clientes.filter(c => c.filialId !== f.id && !comVenda.includes(c.id) && (c.vinculosVico || []).some(l => norm(l.empresa) === norm(f.nome) && !(CONJ.test(l.papel || '') && lotesComTitularAqui.has(lk(l)))));
    const conjOk = clientes.filter(c => c.filialId !== f.id && !comVenda.includes(c.id) && (c.vinculosVico || []).some(l => norm(l.empresa) === norm(f.nome) && CONJ.test(l.papel || '') && lotesComTitularAqui.has(lk(l))));
    console.log(`\n  --- ${f.nome}: ${cad.length} clientes cadastrados · ${comVenda.length} clientes com contrato · ${vs.length} contratos`);
    console.log(`  ℹ Compraram aqui com cadastro em outra empresa (aparecem nas duas desde 09/12/2026): ${fora.length}`); for (const c of fora) console.log(`      - ${c.nome} → cadastro em ${nomeF(c.filialId)}`);
    console.log(`  ℹ Cônjuges de compradores desta empresa com cadastro em outra (aparecem dentro do titular): ${conjOk.length}`); for (const c of conjOk) console.log(`      - ${c.nome}`);
    lista('Têm vínculo no Vico com esta empresa mas nenhum contrato nem cadastro aqui', vincSemVenda.map(c => `${c.nome} (${(c.vinculosVico || []).filter(l => norm(l.empresa) === norm(f.nome)).map(l => l.lote + ' ' + (l.papel || '')).join(', ')})`));
    problemas += vincSemVenda.length;

    if (vico && tenant.startsWith('padrão')) {
      const doVico = vico.clientes.filter(c => (c.links || []).some(l => norm(l.company) === norm(f.nome)));
      const temAqui = new Set([...cad, ...comVenda.map(cli)].flatMap(c => [c.vicoId, 'N:' + norm(c.nome), 'C:' + dig(c.cpf)].filter(x => x && x !== 'C:')));
      const faltam = doVico.filter(c => !temAqui.has(c.id) && !temAqui.has('N:' + norm(c.fields?.name)) && !(dig(c.fields?.cpf) && temAqui.has('C:' + dig(c.fields?.cpf))));
      const nomesLote = [...new Set(vico.records.filter(r => norm(r.company) === norm(f.nome) && r.client).map(r => r.client.trim()))];
      const lotesFaltam = nomesLote.filter(n => !temAqui.has('N:' + norm(n)));
      console.log(`  Vico: ${doVico.length} clientes com vínculo nesta empresa · ${nomesLote.length} nomes nos lotes`);
      lista('Clientes do Vico desta empresa que não estão nela no TRAXUP', faltam.map(c => `${c.fields?.name} (${(c.links || []).filter(l => norm(l.company) === norm(f.nome)).map(l => l.lot).join(', ')})`));
      lista('Nomes de comprador nos lotes do Vico sem cliente nesta empresa no TRAXUP', lotesFaltam);
      problemas += faltam.length + lotesFaltam.length;
    }
  }
}
console.log(problemas ? `\nResultado: ${problemas} ponto(s) para conferir.` : '\nResultado: tudo certo, todos os clientes estão nas empresas onde têm contrato.');
