// Levantamentos — app de obra para iPad (zOnatérmica)
// Planta de fundo + anotação, DV, fotos com marcador na planta, notas.
// Funciona offline; fala com o Drive através de um Apps Script (ver LevantamentoApp.gs).
import * as pdfjsLib from './vendor/pdf.min.mjs';
pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.mjs';

const VERSAO = '1.4.3';
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

/* ======================= Configuração ======================= */
const CFG = {
  get url() { return localStorage.getItem('lev.url') || ''; },
  get chave() { return localStorage.getItem('lev.chave') || ''; },
  get reduzir() { return localStorage.getItem('lev.reduzir') !== '0'; },
  get dedo() { return localStorage.getItem('lev.dedo') === '1'; },
  get tecnico() { return localStorage.getItem('lev.tecnico') || ''; },
  get carimbos() { return localStorage.getItem('lev.carimbos') || '□AC, □UE, ○TA'; },
  set(k, v) { localStorage.setItem('lev.' + k, v); },
};

/* ======================= IndexedDB ======================= */
const DB = (() => {
  let dbp;
  function abrir() {
    if (dbp) return dbp;
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open('levapp', 1);
      r.onupgradeneeded = () => {
        const d = r.result;
        d.createObjectStore('lev', { keyPath: 'id' });
        d.createObjectStore('blobs');
        const f = d.createObjectStore('fotos', { keyPath: 'id' });
        f.createIndex('lev', 'levId');
        const s = d.createObjectStore('saida', { keyPath: 'id' });
        s.createIndex('lev', 'levId');
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return dbp;
  }
  async function tx(store, modo, fn) {
    const d = await abrir();
    return new Promise((res, rej) => {
      const t = d.transaction(store, modo);
      const st = t.objectStore(store);
      let out;
      const r = fn(st);
      if (r && 'onsuccess' in r) r.onsuccess = () => { out = r.result; };
      t.oncomplete = () => res(out);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error);
    });
  }
  return {
    get: (s, k) => tx(s, 'readonly', (st) => st.get(k)),
    put: (s, v, k) => tx(s, 'readwrite', (st) => (k === undefined ? st.put(v) : st.put(v, k))),
    del: (s, k) => tx(s, 'readwrite', (st) => st.delete(k)),
    all: (s) => tx(s, 'readonly', (st) => st.getAll()),
    porLev: (s, levId) => tx(s, 'readonly', (st) => st.index('lev').getAll(levId)),
    limpar: async () => { for (const s of ['lev', 'blobs', 'fotos', 'saida']) await tx(s, 'readwrite', (st) => st.clear()); },
  };
})();

/* ======================= Utilitários ======================= */
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const pad3 = (n) => String(n).padStart(3, '0');
function toast(msg, ms = 2600) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('on');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('on'), ms);
}
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function dataPt(aaaammdd) { return aaaammdd ? `${aaaammdd.slice(6, 8)}/${aaaammdd.slice(4, 6)}/${aaaammdd.slice(0, 4)}` : ''; }
function hojeStr(d = new Date()) { return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`; }
function horaPt(iso) { if (!iso) return ''; const d = new Date(iso); return d.toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit' }); }
function blobParaB64(blob) {
  return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.onerror = () => rej(r.error); r.readAsDataURL(blob); });
}
function b64ParaBlob(b64, mime) {
  const bin = atob(b64); const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return new Blob([u], { type: mime || 'application/octet-stream' });
}
function modal(html, { fechar = true } = {}) {
  $('#modalCx').innerHTML = html; $('#modal').classList.add('on');
  if (fechar) $('#modal').onclick = (e) => { if (e.target.id === 'modal') fecharModal(); };
  else $('#modal').onclick = null;
}
function fecharModal() { $('#modal').classList.remove('on'); $('#modalCx').innerHTML = ''; }
function perguntar(titulo, texto, botoes) {
  return new Promise((res) => {
    modal(`<h2>${esc(titulo)}</h2><div>${texto}</div><div class="acoes">${botoes.map((b, i) => `<button data-i="${i}" class="${b.cls || ''}">${esc(b.t)}</button>`).join('')}</div>`, { fechar: false });
    $$('#modalCx .acoes button').forEach((b) => (b.onclick = () => { fecharModal(); res(botoes[+b.dataset.i].v); }));
  });
}
function pedirTexto(titulo, valor = '') {
  return new Promise((res) => {
    modal(`<h2>${esc(titulo)}</h2><textarea id="mTxt" rows="3">${esc(valor)}</textarea><div class="acoes"><button id="mCan">Cancelar</button><button class="pri" id="mOk">OK</button></div>`, { fechar: false });
    const ta = $('#mTxt'); setTimeout(() => ta.focus(), 50);
    $('#mCan').onclick = () => { fecharModal(); res(null); };
    $('#mOk').onclick = () => { const v = ta.value; fecharModal(); res(v); };
  });
}

/* ======================= API (Apps Script) ======================= */
async function api(acao, params = {}, post = false) {
  if (!CFG.url) throw new Error('Falta configurar o endereço do Apps Script (⚙︎).');
  let r;
  if (post) {
    r = await fetch(CFG.url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ ...params, acao, chave: CFG.chave }) });
  } else {
    const q = new URLSearchParams({ ...params, acao, chave: CFG.chave });
    r = await fetch(CFG.url + '?' + q.toString());
  }
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const txt = await r.text();
  let j;
  try { j = JSON.parse(txt); } catch { throw new Error('Resposta inválida do Apps Script (confirma o endereço /exec e o acesso "Qualquer pessoa").'); }
  if (!j.ok) throw new Error(j.erro || 'Erro no Apps Script');
  return j;
}

/* ======================= Estado de rede ======================= */
function atualizarRede() {
  const on = navigator.onLine;
  for (const id of ['#rede1', '#rede2']) { const e = $(id); e.textContent = on ? 'online' : 'offline'; e.classList.toggle('off', !on); }
}
window.addEventListener('online', () => { atualizarRede(); processarSaida(); });
window.addEventListener('offline', atualizarRede);

/* ======================= Classificação de ficheiros ======================= */
const RX_DOC = /caderneta|certid|crp|cpu|descri|predial|certificado|ficha|info|faut|licen|autoriz|contrato|fatura|factura|orcament/i;
function papelInicial(f) {
  if (/DPCE/i.test(f.nome) && /pdf/i.test(f.mime)) return 'dv';
  const ehPlanta = /pdf|image\/(jpeg|png)/i.test(f.mime);
  if (!ehPlanta) return 'outro';
  if (RX_DOC.test(f.nome)) return 'doc';
  return 'planta';
}
const podeVer = (f) => /pdf|image\/(jpeg|png)/i.test(f.mime);

/* ======================= Ecrã: Lista ======================= */
let servidor = []; // última lista vinda do Apps Script
async function mostrarLista() {
  mostrarEcra('ecraLista');
  const locais = await DB.all('lev');
  const porId = new Map(locais.map((l) => [l.id, l]));
  const itens = [...locais];
  for (const s of servidor) if (!porId.has(s.id)) itens.push({ ...s, estado: 'remoto' });
  const tecSv = new Map(servidor.map((s) => [s.id, s.tec]));
  for (const l of itens) if (tecSv.get(l.id)) l.tec = tecSv.get(l.id);
  if (CFG.tecnico) for (let i = itens.length - 1; i >= 0; i--) if (itens[i].tec && itens[i].tec !== CFG.tecnico) itens.splice(i, 1);
  const hoje = hojeStr();
  itens.sort((a, b) => (a.data + (a.evento?.inicio || '')).localeCompare(b.data + (b.evento?.inicio || '')));
  const grupos = { 'Hoje': [], 'Próximos': [], 'Anteriores': [] };
  for (const l of itens) grupos[l.data === hoje ? 'Hoje' : l.data > hoje ? 'Próximos' : 'Anteriores'].push(l);
  grupos['Anteriores'].reverse();
  const saida = await DB.all('saida');
  const pend = saida.filter((s) => s.estado !== 'ok');
  const bt = $('#btEnviarPend');
  bt.style.display = pend.length ? '' : 'none';
  bt.textContent = `↑ ${pend.length} por enviar`;

  let html = '';
  if (!CFG.url) html += `<div class="card"><div class="info"><div class="t1">Falta configurar a ligação ao Drive</div><div class="t2">Toca em ⚙︎ e cola o endereço e a chave do Apps Script.</div></div><button class="pri" onclick="document.querySelector('#btCfg').click()">Configurar</button></div>`;
  for (const [g, lista] of Object.entries(grupos)) {
    if (!lista.length) continue;
    html += `<div class="sec-tit">${g}${g === 'Hoje' && lista.some((l) => l.estado === 'remoto') ? ` · <a href="#" id="lnkTodosHoje">descarregar todos</a>` : ''}</div>`;
    for (const l of lista) html += cartaoLev(l, saida);
  }
  if (!itens.length) html += `<div class="vazio">Sem levantamentos. Toca em <b>↻ Atualizar</b> com rede para ir buscar a lista ao Drive.</div>`;
  $('#listaConteudo').innerHTML = html;
  $$('#listaConteudo [data-acao]').forEach((b) => (b.onclick = () => acaoCartao(b.dataset.acao, b.dataset.id)));
  $$('#listaConteudo [data-tec]').forEach((b) => (b.onclick = () => mudarTecnico(b.dataset.tec)));
  const lt = $('#lnkTodosHoje');
  if (lt) lt.onclick = async (e) => { e.preventDefault(); for (const l of grupos['Hoje'].filter((x) => x.estado === 'remoto')) await descarregar(l.id); };
}
function cartaoLev(l, saida) {
  const ev = l.evento;
  const linha2 = [ev?.inicio ? horaPt(ev.inicio) : '', ev?.local || '', l.designacao || ''].filter(Boolean).join(' · ');
  const chips = {
    remoto: '<span class="chip">no Drive</span>',
    pronto: '<span class="chip ok">pronto offline</span>',
    'a-enviar': '<span class="chip warn">a enviar</span>',
    enviado: '<span class="chip ok">enviado ✓</span>',
  };
  let botoes = '';
  if (l.estado === 'remoto') botoes = `<button class="pri" data-acao="descarregar" data-id="${l.id}">Descarregar</button>`;
  else {
    const novos = (l.ficheirosServidor || []).filter((f) => podeVer(f) && !(l.ficheiros || []).some((x) => x.id === f.id)).length;
    botoes = novos ? `<button data-acao="descarregar" data-id="${l.id}" title="Há ficheiros novos no Drive">⬇︎ ${novos} novo(s)</button> ` : '';
    botoes += `<button class="pri" data-acao="abrir" data-id="${l.id}">Abrir</button>`;
    if (l.estado === 'enviado') botoes += ` <button data-acao="limpar" data-id="${l.id}" title="Apagar do iPad">🗑</button>`;
    else botoes += ` <button data-acao="menu" data-id="${l.id}">⋯</button>`;
  }
  const pend = saida.filter((s) => s.levId === l.id);
  const nOk = pend.filter((s) => s.estado === 'ok').length;
  const prog = l.estado === 'a-enviar' && pend.length ? `<div class="prog"><i style="width:${Math.round((100 * nOk) / pend.length)}%"></i></div>` : '';
  const err = pend.find((s) => s.estado === 'erro');
  return `<div class="card" id="card-${l.id}"><div class="info">
    <div class="t1"><span class="chip tec tec-${esc(l.tec || 'X')}" data-tec="${l.id}" title="Tocar para mudar o técnico">${esc(l.tec || '?')}</span>${esc(l.num)} · ${esc(dataPt(l.data))} ${chips[l.estado] || ''}</div>
    <div class="t2">${esc(linha2 || l.nome)}</div>
    ${err ? `<div class="t2" style="color:var(--err)">Erro: ${esc(err.erro)}</div>` : ''}
    ${prog}<div class="prog" id="dl-${l.id}" style="display:none"><i></i></div>
  </div>${botoes}</div>`;
}
async function mudarTecnico(id) {
  const local = await DB.get('lev', id);
  const l = local || servidor.find((x) => x.id === id);
  if (!l) return;
  const v = await perguntar(`Processo ${l.num}`, 'De quem é este levantamento?', [
    { t: 'Cancelar', v: null }, { t: 'LC · Luís', v: 'LC' }, { t: 'FM · Filipe', v: 'FM' },
  ]);
  if (!v || v === l.tec) return;
  l.tec = v;
  if (local) await DB.put('lev', local);
  const sv = servidor.find((x) => x.id === id); if (sv) sv.tec = v;
  try { await api('tecnico', { id, tec: v }, true); toast(`${l.num} marcado como ${v}`); }
  catch (e) { toast('Mudado só neste iPad (' + e.message + ')'); }
  mostrarLista();
}
async function acaoCartao(acao, id) {
  if (acao === 'descarregar') { await descarregar(id); return; }
  if (acao === 'abrir') { await abrirLev(id); return; }
  if (acao === 'limpar' || acao === 'menu') {
    const l = await DB.get('lev', id);
    const v = await perguntar(`Processo ${l.num}`, acao === 'limpar' ? 'Já foi tudo enviado. Apagar a cópia local deste levantamento?' : 'O que queres fazer?', [
      { t: 'Cancelar', v: null },
      ...(acao === 'menu' ? [{ t: 'Voltar a descarregar ficheiros', v: 'redl' }] : []),
      { t: 'Apagar do iPad', v: 'apagar', cls: 'perigo' },
    ]);
    if (v === 'redl') await descarregar(id, true);
    if (v === 'apagar') {
      if (l.estado !== 'enviado') {
        const c = await perguntar('Tens a certeza?', 'Há anotações ou fotos que ainda <b>não foram enviadas</b>. Vão perder-se.', [{ t: 'Não', v: false }, { t: 'Apagar', v: true, cls: 'perigo' }]);
        if (!c) return;
      }
      await apagarLev(l);
      mostrarLista();
    }
  }
}
async function apagarLev(l) {
  for (const f of l.ficheiros || []) await DB.del('blobs', f.id);
  for (const f of await DB.porLev('fotos', l.id)) await DB.del('fotos', f.id);
  for (const s of await DB.porLev('saida', l.id)) await DB.del('saida', s.id);
  await DB.del('lev', l.id);
}
async function atualizarListaServidor() {
  if (!navigator.onLine) { toast('Sem rede. A mostrar o que está no iPad.'); return mostrarLista(); }
  const bt = $('#btAtualizar'); bt.disabled = true; bt.textContent = 'A atualizar…';
  try {
    const j = await api('lista', { diasAntes: 7, diasDepois: 45 });
    servidor = j.levantamentos || [];
    // atualizar evento/ficheiros dos que já estão no iPad (sem mexer nas anotações)
    for (const s of servidor) {
      const l = await DB.get('lev', s.id);
      if (l) { l.evento = s.evento; l.nome = s.nome; l.tec = s.tec || l.tec; l.ficheirosServidor = s.ficheiros; await DB.put('lev', l); }
    }
    toast(`${servidor.length} levantamento(s) no Drive`);
  } catch (e) { toast('Erro: ' + e.message, 5000); }
  bt.disabled = false; bt.textContent = '↻ Atualizar';
  mostrarLista();
}

/* ---------- descarregar para offline ---------- */
async function descarregar(id, forcar = false) {
  let l = await DB.get('lev', id);
  const s = servidor.find((x) => x.id === id);
  if (!s && !l) return;
  if (!navigator.onLine) { toast('Sem rede.'); return; }
  const base = s || l;
  const ficheiros = (s?.ficheiros || l?.ficheirosServidor || l?.ficheiros || []).filter(podeVer);
  const barra = $('#dl-' + id);
  if (barra) barra.style.display = '';
  try {
    let i = 0;
    for (const f of ficheiros) {
      if (!forcar && (await DB.get('blobs', f.id))) { i++; continue; }
      const j = await api('ficheiro', { id: f.id });
      await DB.put('blobs', b64ParaBlob(j.b64, j.mime), f.id);
      i++;
      if (barra) barra.firstElementChild.style.width = Math.round((100 * i) / ficheiros.length) + '%';
    }
    if (!l) {
      l = {
        id: base.id, num: base.num, data: base.data, nome: base.nome, designacao: base.designacao, evento: base.evento, tec: base.tec || '',
        ficheiros: ficheiros.map((f) => ({ ...f, papel: papelInicial(f) })),
        paginas: [], dvPaginas: [], anot: {}, notas: '', proxFoto: 1, estado: 'pronto', criado: Date.now(),
      };
      // garantir uma só DV
      const dvs = l.ficheiros.filter((f) => f.papel === 'dv');
      dvs.slice(1).forEach((f) => (f.papel = 'doc'));
      await reconstruirPaginas(l);
      await DB.put('lev', l);
    } else {
      // ficheiros novos que entretanto apareceram no Drive
      let novos = 0;
      for (const f of ficheiros) {
        if (l.ficheiros.find((x) => x.id === f.id)) continue;
        let papel = papelInicial(f);
        if (papel === 'dv' && l.ficheiros.some((x) => x.papel === 'dv')) papel = 'doc';
        l.ficheiros.push({ ...f, papel }); novos++;
      }
      if (novos) await reconstruirPaginas(l);
      await DB.put('lev', l);
    }
    toast(`${l.num} pronto para usar offline`);
  } catch (e) { toast('Erro ao descarregar: ' + e.message, 5000); }
  mostrarLista();
}

/* ---------- páginas a partir dos ficheiros ---------- */
const docsPdf = new Map(); // fileId -> pdfjs doc
const imgs = new Map(); // fileId -> HTMLImageElement
async function pdfDe(fileId) {
  if (docsPdf.has(fileId)) return docsPdf.get(fileId);
  const blob = await DB.get('blobs', fileId);
  if (!blob) throw new Error('Ficheiro não descarregado');
  const p = pdfjsLib.getDocument({ data: new Uint8Array(await blob.arrayBuffer()), isEvalSupported: false }).promise;
  docsPdf.set(fileId, p);
  return p;
}
async function imgDe(fileId) {
  if (imgs.has(fileId)) return imgs.get(fileId);
  const p = (async () => {
    const blob = await DB.get('blobs', fileId);
    const im = new Image(); im.src = URL.createObjectURL(blob); await im.decode(); return im;
  })();
  imgs.set(fileId, p);
  return p;
}
async function paginasDeFicheiro(f) {
  if (/pdf/i.test(f.mime)) {
    const d = await pdfDe(f.id);
    const out = [];
    for (let n = 1; n <= d.numPages; n++) out.push({ tipo: 'pdf', fileId: f.id, n });
    return out;
  }
  const im = await imgDe(f.id);
  const k = 1190 / Math.max(im.naturalWidth, im.naturalHeight); // A3 no lado maior
  return [{ tipo: 'img', fileId: f.id, mime: f.mime, w: im.naturalWidth * k, h: im.naturalHeight * k }];
}
async function reconstruirPaginas(l) {
  const brancas = (l.paginas || []).filter((p) => p.tipo === 'branco');
  const pags = [];
  for (const f of l.ficheiros.filter((x) => x.papel === 'planta')) {
    try { pags.push(...(await paginasDeFicheiro(f))); } catch (e) { console.warn(e); }
  }
  pags.push(...brancas);
  if (!pags.length) pags.push({ tipo: 'branco', w: 842, h: 595, id: uid() });
  // chaves estáveis para as anotações
  pags.forEach((p) => { p.k = p.tipo === 'branco' ? 'b:' + (p.id || (p.id = uid())) : `${p.fileId}:${p.n || 1}`; });
  l.paginas = pags;
  const dv = l.ficheiros.find((x) => x.papel === 'dv');
  l.dvPaginas = [];
  if (dv) { try { l.dvPaginas = await paginasDeFicheiro(dv); l.dvPaginas.forEach((p) => (p.k = `${p.fileId}:${p.n || 1}`)); } catch (e) { console.warn(e); } }
}

/* ======================= Ecrã: Levantamento ======================= */
let LEV = null; // registo ativo
let tabAtual = 'planta';
let gravarT = null;
function gravarLev() { clearTimeout(gravarT); gravarT = setTimeout(() => LEV && DB.put('lev', LEV), 400); }

async function abrirLev(id) {
  LEV = await DB.get('lev', id);
  if (!LEV) return;
  $('#levTitulo').textContent = `${LEV.num} · ${LEV.designacao || LEV.nome}`;
  $('#txtNotas').value = LEV.notas || '';
  mostrarEcra('ecraLev');
  $('#btCam').classList.add('on');
  await contarFotos();
  await mudarTab(LEV.paginas.length ? 'planta' : 'docs');
}
async function mudarTab(t) {
  tabAtual = t;
  $$('#tabs button').forEach((b) => b.classList.toggle('ativo', b.dataset.tab === t));
  $$('#ecraLev .painel').forEach((p) => p.classList.remove('ativo'));
  if (t === 'planta' || t === 'dv') {
    $('#vis').classList.add('ativo');
    $('#gDocVolta').style.display = 'none';
    if (t === 'dv' && !LEV.dvPaginas.length) {
      $('#vis').classList.remove('ativo'); $('#pDocs').classList.add('ativo'); desenharListaFich();
      toast('Este processo não tem DV. Marca um ficheiro como DV na lista.');
      return;
    }
    await Vis.abrir({ chave: t, paginas: t === 'planta' ? LEV.paginas : LEV.dvPaginas, editavel: true, folhas: t === 'planta' });
    return;
  }
  $('#btAlterna').classList.remove('on');
  if (t === 'fotos') { $('#pFotos').classList.add('ativo'); desenharFotos(); }
  else if (t === 'docs') { $('#pDocs').classList.add('ativo'); desenharListaFich(); }
  else if (t === 'notas') { $('#pNotas').classList.add('ativo'); }
}

/* ---------- documentos ---------- */
function desenharListaFich() {
  const fs = LEV.ficheiros;
  $('#listaFich').innerHTML = fs.length ? fs.map((f) => `<div class="linha">
    <span class="nome" data-ver="${f.id}">${esc(f.nome)}</span>
    <span class="seg" data-f="${f.id}">
      ${['planta', 'dv', 'doc'].map((p) => `<button data-p="${p}" class="${f.papel === p ? 'ativo' : ''}">${{ planta: 'Planta', dv: 'DV', doc: 'Doc' }[p]}</button>`).join('')}
    </span></div>`).join('') : '<div class="vazio">Sem ficheiros nesta pasta. Usa “+ Folha” na Planta para desenhar à mão.</div>';
  $$('#listaFich [data-ver]').forEach((e) => (e.onclick = async () => {
    const f = fs.find((x) => x.id === e.dataset.ver);
    $('#pDocs').classList.remove('ativo'); $('#vis').classList.add('ativo');
    $('#gDocVolta').style.display = '';
    await Vis.abrir({ chave: 'doc', paginas: await paginasDeFicheiro(f), editavel: false });
  }));
  $$('#listaFich .seg button').forEach((b) => (b.onclick = async () => {
    const f = fs.find((x) => x.id === b.parentElement.dataset.f);
    const novo = b.dataset.p;
    if (f.papel === novo) return;
    if (novo === 'dv') fs.forEach((x) => { if (x.papel === 'dv') x.papel = 'doc'; });
    f.papel = novo;
    await reconstruirPaginas(LEV); gravarLev(); desenharListaFich();
  }));
}
$('#btDocVolta').onclick = () => { $('#vis').classList.remove('ativo'); $('#pDocs').classList.add('ativo'); $('#gDocVolta').style.display = 'none'; };

/* ---------- notas ---------- */
$('#txtNotas').addEventListener('input', () => { if (LEV) { LEV.notas = $('#txtNotas').value; gravarLev(); } });

/* ======================= Visualizador / anotação ======================= */
const CORES = ['#e11d48', '#1d4ed8', '#111827', '#16a34a', '#f59e0b'];
const ESPESSURAS = [1.5, 3, 6];
const Vis = (() => {
  const palco = $('#palco'), cBase = $('#cBase'), cNit = $('#cNitido'), cTin = $('#cTinta');
  const st = {
    chave: '', paginas: [], idx: 0, editavel: true, W: 1, H: 1, S: 1, tx: 0, ty: 0,
    ferr: 'caneta', cor: CORES[0], esp: 1, itens: [], pinoPendente: null, render: null, pagObj: null,
  };
  const undo = new Map(), redo = new Map();
  let dpr = window.devicePixelRatio || 1;

  function chaveAnot() { return `${st.chave}|${st.paginas[st.idx]?.k}`; }
  function itensPagina() { if (!LEV || !st.editavel) return []; const k = chaveAnot(); return LEV.anot[k] || (LEV.anot[k] = []); }

  // ----- ferramentas -----
  function montarFerramentas() {
    $('#gCores').innerHTML = CORES.map((c) => `<button class="cor ${c === st.cor ? 'ativo' : ''}" data-c="${c}" style="background:${c}"></button>`).join('');
    $('#gEsp').innerHTML = ESPESSURAS.map((e, i) => `<button class="esp ${i === st.esp ? 'ativo' : ''}" data-e="${i}"><i style="width:${4 + e * 2}px;height:${4 + e * 2}px"></i></button>`).join('');
    $$('#gCores .cor').forEach((b) => (b.onclick = () => { st.cor = b.dataset.c; if (['mover', 'borracha', 'pino'].includes(st.ferr)) setFerr('caneta'); montarFerramentas(); }));
    $$('#gEsp .esp').forEach((b) => (b.onclick = () => { st.esp = +b.dataset.e; montarFerramentas(); }));
    $$('#gFerr button').forEach((b) => b.classList.toggle('ativo', b.dataset.f === st.ferr));
    $('#btDedo').classList.toggle('ativo', CFG.dedo);
  }
  function setFerr(f) {
    st.ferr = f; if (f !== 'pino') { st.pinoPendente = null; $('#faixaPino').classList.remove('on'); }
    if (['caneta', 'marcador', 'texto'].includes(f)) st.ultDesenho = f;
    montarFerramentas(); atualizarAlterna();
  }
  function atualizarAlterna() {
    const b = $('#btAlterna');
    b.classList.toggle('on', st.editavel && $('#vis').classList.contains('ativo') && $('#ecraLev').classList.contains('ativo'));
    const borr = st.ferr === 'borracha';
    b.classList.toggle('borracha', borr);
    b.textContent = borr ? '⌫' : ({ marcador: '🖍', texto: 'T' }[st.ultDesenho] || '✏️');
  }
  $('#btAlterna').onclick = () => setFerr(st.ferr === 'borracha' ? (st.ultDesenho || 'caneta') : 'borracha');
  function desfazer() { $('#btUndo').click(); }
  function carimbosDisponiveis() {
    return CFG.carimbos.split(',').map((t) => t.trim()).filter(Boolean).map((t) => {
      const c = /^[○◯]/.test(t);
      const txt = t.replace(/^[□■▢○◯]\s*/, '').trim().slice(0, 4);
      return { f: c ? 'c' : 'q', txt };
    }).filter((c) => c.txt);
  }
  function rotuloCarimbo() { $('#btCarimbo').textContent = st.carimbo ? st.carimbo.txt : '▢'; }
  function escolherCarimbo() {
    const cs = carimbosDisponiveis();
    modal(`<h2>Carimbo</h2><div class="paleta">${cs.map((c, i) => `<button data-i="${i}" style="color:${st.cor}"><span class="${c.f}">${esc(c.txt)}</span></button>`).join('')}</div>
      <p style="color:var(--mut);font-size:14px">Toca na planta para pôr o carimbo (fica ativo até mudares de ferramenta). A lista muda-se no ⚙︎.</p>
      <div class="acoes"><button id="mCan">Fechar</button></div>`);
    $('#mCan').onclick = fecharModal;
    $$('#modalCx .paleta button').forEach((b) => (b.onclick = () => { st.carimbo = cs[+b.dataset.i]; fecharModal(); setFerr('carimbo'); rotuloCarimbo(); }));
  }
  $$('#gFerr button').forEach((b) => (b.onclick = () => {
    if (b.dataset.f === 'pino') { escolherPino(); return; }
    if (b.dataset.f === 'carimbo') { escolherCarimbo(); return; }
    setFerr(b.dataset.f);
  }));
  $('#btDedo').onclick = () => { CFG.set('dedo', CFG.dedo ? '0' : '1'); montarFerramentas(); toast(CFG.dedo ? 'O dedo desenha (2 dedos movem)' : 'O dedo move; desenha-se com o Pencil'); };

  async function escolherPino(n) {
    if (n == null) {
      const fotos = (await DB.porLev('fotos', LEV.id)).sort((a, b) => a.n - b.n);
      const semPino = fotos.filter((f) => !f.pino);
      if (!fotos.length) { toast('Ainda não há fotos. Tira uma com 📷.'); return; }
      n = (semPino[semPino.length - 1] || fotos[fotos.length - 1]).n;
    }
    st.pinoPendente = n; st.ferr = 'pino'; montarFerramentas();
    $('#faixaPinoTxt').textContent = `Toca na planta onde tiraste a foto ${n}.`;
    $('#faixaPino').classList.add('on');
  }
  $('#btPinoSaltar').onclick = () => setFerr(st.ultFerr || 'caneta');

  // ----- histórico -----
  function guardarUndo() {
    const k = chaveAnot();
    if (!undo.has(k)) undo.set(k, []);
    undo.get(k).push(JSON.stringify(itensPagina()));
    if (undo.get(k).length > 60) undo.get(k).shift();
    redo.set(k, []);
  }
  $('#btUndo').onclick = () => {
    const k = chaveAnot(); const u = undo.get(k); if (!u || !u.length) return;
    (redo.get(k) || redo.set(k, []).get(k)).push(JSON.stringify(itensPagina()));
    LEV.anot[k] = JSON.parse(u.pop()); gravarLev(); sincronizarPinos(); desenharTinta();
  };
  $('#btRedo').onclick = () => {
    const k = chaveAnot(); const r = redo.get(k); if (!r || !r.length) return;
    undo.get(k).push(JSON.stringify(itensPagina()));
    LEV.anot[k] = JSON.parse(r.pop()); gravarLev(); sincronizarPinos(); desenharTinta();
  };

  // ----- abrir documento -----
  async function abrir({ chave, paginas, editavel, folhas }) {
    st.chave = chave; st.paginas = paginas; st.editavel = editavel;
    if (st.idx >= paginas.length || st.chaveAnterior !== chave || chave === 'doc') st.idx = 0;
    st.chaveAnterior = chave;
    $('#gFerr').style.display = $('#gCores').style.display = $('#gEsp').style.display = $('#gHist').style.display = editavel ? '' : 'none';
    $('#btFolha').style.display = folhas ? '' : 'none';
    montarFerramentas(); atualizarAlterna();
    await carregarPagina();
  }
  async function carregarPagina() {
    const p = st.paginas[st.idx];
    $('#paginacao').textContent = `${st.idx + 1} / ${st.paginas.length}`;
    $('#btPagAnt').disabled = st.idx === 0; $('#btPagSeg').disabled = st.idx >= st.paginas.length - 1;
    for (const r of [st.renderBase, st.render]) if (r) { try { r.cancel(); } catch {} }
    st.renderBase = st.render = null;
    st.pagObj = null;
    const ctx = cBase.getContext('2d');
    if (p.tipo === 'pdf') {
      const d = await pdfDe(p.fileId);
      const pg = await d.getPage(p.n);
      st.pagObj = pg;
      const vp1 = pg.getViewport({ scale: 1 });
      st.W = vp1.width; st.H = vp1.height;
      const k = Math.min(3200 / Math.max(st.W, st.H), 4);
      const vp = pg.getViewport({ scale: k });
      cBase.width = Math.round(vp.width); cBase.height = Math.round(vp.height);
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cBase.width, cBase.height);
      const t = pg.render({ canvasContext: ctx, viewport: vp });
      st.renderBase = t;
      ajustar();
      try { await t.promise; } catch {}
      if (st.renderBase === t) st.renderBase = null;
    } else if (p.tipo === 'img') {
      const im = await imgDe(p.fileId);
      st.W = p.w; st.H = p.h;
      const k = Math.min(1, 4096 / Math.max(im.naturalWidth, im.naturalHeight));
      cBase.width = Math.round(im.naturalWidth * k); cBase.height = Math.round(im.naturalHeight * k);
      ctx.drawImage(im, 0, 0, cBase.width, cBase.height);
      ajustar();
    } else {
      st.W = p.w; st.H = p.h;
      const k = 3;
      cBase.width = st.W * k; cBase.height = st.H * k;
      ctx.setTransform(k, 0, 0, k, 0, 0);
      desenharQuadricula(ctx, st.W, st.H);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ajustar();
    }
  }
  function desenharQuadricula(ctx, W, H) {
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
    const passo = 14.173; // 5 mm
    ctx.lineWidth = 0.3;
    for (let i = 0, x = 0; x <= W; x += passo, i++) { ctx.strokeStyle = i % 5 ? '#e3e8ea' : '#c9d2d5'; ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke(); }
    for (let i = 0, y = 0; y <= H; y += passo, i++) { ctx.strokeStyle = i % 5 ? '#e3e8ea' : '#c9d2d5'; ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke(); }
  }
  function tamanhoPalco() { return { w: palco.clientWidth, h: palco.clientHeight }; }
  function ajustar() {
    const { w, h } = tamanhoPalco();
    st.S = Math.min(w / st.W, h / st.H) * 0.97;
    st.tx = (w - st.W * st.S) / 2; st.ty = (h - st.H * st.S) / 2;
    redimensionarCamadas(); aplicarVista(true);
  }
  function redimensionarCamadas() {
    dpr = window.devicePixelRatio || 1;
    const { w, h } = tamanhoPalco();
    for (const c of [cNit, cTin]) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); c.style.width = w + 'px'; c.style.height = h + 'px'; }
    cBase.style.width = st.W + 'px'; cBase.style.height = st.H + 'px';
  }
  let nitT = null;
  function aplicarVista(nitidoJa = false) {
    cBase.style.transform = `translate(${st.tx}px,${st.ty}px) scale(${st.S})`;
    cNit.style.visibility = 'hidden';
    desenharTinta();
    clearTimeout(nitT);
    nitT = setTimeout(renderNitido, nitidoJa ? 30 : 220);
  }
  async function renderNitido() {
    // só vale a pena se a base não tiver resolução suficiente para o zoom atual
    if (!st.pagObj) return;
    if (st.S * dpr <= cBase.width / st.W * 1.05) return;
    if (st.render) { try { st.render.cancel(); } catch {} }
    const vp = st.pagObj.getViewport({ scale: st.S * dpr, offsetX: st.tx * dpr, offsetY: st.ty * dpr });
    const ctx = cNit.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, cNit.width, cNit.height);
    ctx.fillStyle = '#fff';
    ctx.fillRect(st.tx * dpr, st.ty * dpr, st.W * st.S * dpr, st.H * st.S * dpr);
    const t = st.pagObj.render({ canvasContext: ctx, viewport: vp, background: 'rgba(0,0,0,0)' });
    st.render = t;
    try { await t.promise; cNit.style.visibility = 'visible'; } catch {}
    if (st.render === t) st.render = null;
  }
  window.addEventListener('resize', () => { if ($('#vis').classList.contains('ativo')) ajustar(); });

  // ----- desenho da tinta -----
  function caminho(ctx, p) {
    ctx.beginPath();
    if (p.length <= 4) { ctx.moveTo(p[0], p[1]); ctx.lineTo(p[0] + 0.01, p[1] + 0.01); if (p.length === 4) ctx.lineTo(p[2], p[3]); return; }
    ctx.moveTo(p[0], p[1]);
    for (let i = 2; i < p.length - 2; i += 2) {
      const mx = (p[i] + p[i + 2]) / 2, my = (p[i + 1] + p[i + 3]) / 2;
      ctx.quadraticCurveTo(p[i], p[i + 1], mx, my);
    }
    ctx.lineTo(p[p.length - 2], p[p.length - 1]);
  }
  function desenharItem(ctx, it) {
    if (it.t === 'ink') {
      ctx.globalAlpha = it.a ?? 1; ctx.strokeStyle = it.c; ctx.lineWidth = it.w; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      caminho(ctx, it.p); ctx.stroke(); ctx.globalAlpha = 1;
    } else if (it.t === 'txt') {
      ctx.fillStyle = it.c; ctx.font = `${it.s}px Helvetica, Arial, sans-serif`; ctx.textBaseline = 'alphabetic';
      it.txt.split('\n').forEach((l, i) => ctx.fillText(l, it.x, it.y + i * it.s * 1.2));
    } else if (it.t === 'pin') {
      ctx.fillStyle = '#e11d48'; ctx.strokeStyle = '#fff'; ctx.lineWidth = it.r * 0.18;
      ctx.beginPath(); ctx.arc(it.x, it.y, it.r, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.fillStyle = '#fff'; ctx.font = `bold ${it.r * 1.05}px Helvetica, Arial, sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(String(it.n), it.x, it.y + it.r * 0.05); ctx.textAlign = 'start'; ctx.textBaseline = 'alphabetic';
    } else if (it.t === 'stamp') {
      const s = it.s;
      ctx.lineWidth = s * 0.14; ctx.strokeStyle = it.c; ctx.fillStyle = 'rgba(255,255,255,.85)';
      ctx.beginPath();
      if (it.f === 'c') ctx.arc(it.x, it.y, s, 0, Math.PI * 2); else ctx.rect(it.x - s, it.y - s, 2 * s, 2 * s);
      ctx.fill(); ctx.stroke();
      const fs = s * (it.txt.length > 2 ? 0.75 : 0.95);
      ctx.fillStyle = it.c; ctx.font = `bold ${fs}px Helvetica, Arial, sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(it.txt, it.x, it.y + s * 0.04); ctx.textAlign = 'start'; ctx.textBaseline = 'alphabetic';
    }
  }
  let tracoAtual = null;
  function desenharTinta() {
    const ctx = cTin.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, cTin.width, cTin.height);
    ctx.setTransform(dpr * st.S, 0, 0, dpr * st.S, dpr * st.tx, dpr * st.ty);
    for (const it of itensPagina()) desenharItem(ctx, it);
    if (tracoAtual) desenharItem(ctx, tracoAtual);
  }

  // ----- conversões -----
  function paraPagina(cx, cy) { const r = palco.getBoundingClientRect(); return [(cx - r.left - st.tx) / st.S, (cy - r.top - st.ty) / st.S]; }
  function distSeg(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay; const l2 = dx * dx + dy * dy;
    let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0; t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  }
  function acerta(it, x, y, raio) {
    if (it.t === 'ink') {
      const p = it.p; const r = raio + it.w / 2;
      if (p.length === 2) return Math.hypot(p[0] - x, p[1] - y) < r;
      for (let i = 0; i < p.length - 2; i += 2) if (distSeg(x, y, p[i], p[i + 1], p[i + 2], p[i + 3]) < r) return true;
      return false;
    }
    if (it.t === 'pin') return Math.hypot(it.x - x, it.y - y) < it.r + raio;
    if (it.t === 'stamp') return Math.abs(it.x - x) < it.s + raio && Math.abs(it.y - y) < it.s + raio;
    if (it.t === 'txt') {
      const linhas = it.txt.split('\n'); const w = Math.max(...linhas.map((l) => l.length)) * it.s * 0.55;
      return x > it.x - raio && x < it.x + w + raio && y > it.y - it.s - raio && y < it.y + (linhas.length - 1) * it.s * 1.2 + raio;
    }
    return false;
  }

  // ----- gestos -----
  const ptrs = new Map();
  let modo = null; // 'desenho' | 'nav' | 'borracha'
  let nav0 = null, toque0 = null, toque2 = null, penVisto = false;
  function podeDesenhar(e) {
    if (!st.editavel || st.ferr === 'mover') return false;
    if (e.pointerType === 'pen') return true;
    if (e.pointerType === 'mouse') return e.button === 0;
    return CFG.dedo && !penVisto && ptrs.size === 0;
  }
  palco.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (e.pointerType === 'pen') penVisto = true;
    if (modo === 'desenho' && e.pointerType === 'touch' && tracoAtual?.dedo) {
      // segundo dedo: cancelar o traço e passar a zoom
      tracoAtual = null; modo = null;
    }
    ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY, tipo: e.pointerType });
    try { palco.setPointerCapture(e.pointerId); } catch {}
    if (!modo && ptrs.size === 1 && podeDesenhar(e)) { iniciarAccao(e); return; }
    if (modo === 'desenho' || modo === 'borracha') return; // pen a desenhar: ignora palma
    modo = 'nav'; iniciarNav();
    if (ptrs.size === 1) { toque0 = { x: e.clientX, y: e.clientY, t: Date.now() }; toque2 = null; }
    if (ptrs.size === 2 && toque0 && Date.now() - toque0.t < 250) toque2 = { t: Date.now(), S: st.S, tx: st.tx, ty: st.ty };
  });
  palco.addEventListener('pointermove', (e) => {
    if (!ptrs.has(e.pointerId)) return;
    e.preventDefault();
    ptrs.set(e.pointerId, { ...ptrs.get(e.pointerId), x: e.clientX, y: e.clientY });
    if (modo === 'desenho' && tracoAtual && e.pointerId === tracoAtual.ptr) {
      const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
      for (const ev of (evs.length ? evs : [e])) { const [x, y] = paraPagina(ev.clientX, ev.clientY); tracoAtual.p.push(+x.toFixed(2), +y.toFixed(2)); }
      desenharTinta();
    } else if (modo === 'borracha') {
      apagarEm(e);
    } else if (modo === 'nav') moverNav();
  });
  const fim = (e) => {
    if (!ptrs.has(e.pointerId)) return;
    const info = ptrs.get(e.pointerId);
    ptrs.delete(e.pointerId);
    if (modo === 'desenho' && tracoAtual && e.pointerId === tracoAtual.ptr) {
      const it = tracoAtual; tracoAtual = null; delete it.ptr; delete it.dedo;
      guardarUndo(); itensPagina().push(it); gravarLev(); desenharTinta(); modo = null;
    } else if (modo === 'borracha') { modo = null; gravarLev(); sincronizarPinos(); }
    else if (modo === 'nav') {
      if (toque2 && ptrs.size === 0) {
        const parado = Math.abs(st.S - toque2.S) / toque2.S < 0.04 && Math.hypot(st.tx - toque2.tx, st.ty - toque2.ty) < 12;
        if (parado && Date.now() - toque2.t < 400 && st.editavel) { desfazer(); toast('Desfeito', 900); }
        toque2 = null;
      }
      if (toque0 && ptrs.size === 0 && Math.hypot(info.x - toque0.x, info.y - toque0.y) < 8 && Date.now() - toque0.t < 350) toqueSimples(info.x, info.y);
      if (ptrs.size === 0) { modo = null; toque0 = null; } else iniciarNav();
      if (ptrs.size > 0) toque0 = null;
    } else if (modo === 'pendente') modo = null;
    if (ptrs.size === 0) modo = null;
  };
  palco.addEventListener('pointerup', fim);
  palco.addEventListener('pointercancel', (e) => { if (tracoAtual && tracoAtual.ptr === e.pointerId) { tracoAtual = null; desenharTinta(); modo = null; } fim(e); });
  palco.addEventListener('wheel', (e) => {
    e.preventDefault();
    const r = palco.getBoundingClientRect(); const cx = e.clientX - r.left, cy = e.clientY - r.top;
    if (e.ctrlKey || e.metaKey) zoomEm(cx, cy, Math.exp(-e.deltaY * 0.01));
    else { st.tx -= e.deltaX; st.ty -= e.deltaY; aplicarVista(); }
  }, { passive: false });
  // Safari: gesto de pinça com trackpad
  palco.addEventListener('gesturestart', (e) => e.preventDefault());

  function zoomEm(cx, cy, f) {
    const S2 = Math.max(0.1, Math.min(st.S * f, 40));
    const k = S2 / st.S; st.tx = cx - (cx - st.tx) * k; st.ty = cy - (cy - st.ty) * k; st.S = S2; aplicarVista();
  }
  function iniciarNav() {
    const ps = [...ptrs.values()];
    const c = ps.reduce((a, p) => ({ x: a.x + p.x / ps.length, y: a.y + p.y / ps.length }), { x: 0, y: 0 });
    const d = ps.length > 1 ? Math.hypot(ps[0].x - ps[1].x, ps[0].y - ps[1].y) : 0;
    nav0 = { c, d, S: st.S, tx: st.tx, ty: st.ty };
  }
  function moverNav() {
    const ps = [...ptrs.values()]; if (!ps.length || !nav0) return;
    const r = palco.getBoundingClientRect();
    const c = ps.reduce((a, p) => ({ x: a.x + p.x / ps.length, y: a.y + p.y / ps.length }), { x: 0, y: 0 });
    let S = nav0.S;
    if (ps.length > 1 && nav0.d > 0) S = Math.max(0.1, Math.min(nav0.S * Math.hypot(ps[0].x - ps[1].x, ps[0].y - ps[1].y) / nav0.d, 40));
    // ponto da página sob o centro inicial fica sob o centro atual
    const px = (nav0.c.x - r.left - nav0.tx) / nav0.S, py = (nav0.c.y - r.top - nav0.ty) / nav0.S;
    st.S = S; st.tx = c.x - r.left - px * S; st.ty = c.y - r.top - py * S;
    aplicarVista();
  }
  function iniciarAccao(e) {
    const [x, y] = paraPagina(e.clientX, e.clientY);
    if (st.ferr === 'caneta' || st.ferr === 'marcador') {
      const hl = st.ferr === 'marcador';
      const w = (hl ? ESPESSURAS[st.esp] * 5 : ESPESSURAS[st.esp]) / st.S;
      tracoAtual = { t: 'ink', c: st.cor, w: +w.toFixed(3), a: hl ? 0.35 : 1, p: [+x.toFixed(2), +y.toFixed(2)], ptr: e.pointerId, dedo: e.pointerType === 'touch' };
      modo = 'desenho';
    } else if (st.ferr === 'borracha') {
      guardarUndo(); modo = 'borracha'; apagarEm(e);
    } else if (st.ferr === 'texto') {
      modo = 'pendente';
      setTimeout(async () => {
        const t = await pedirTexto('Texto');
        if (t && t.trim()) { guardarUndo(); itensPagina().push({ t: 'txt', c: st.cor, s: +(15 / st.S).toFixed(3), x, y, txt: t.trim() }); gravarLev(); desenharTinta(); }
      }, 0);
    } else if (st.ferr === 'pino') {
      modo = 'pendente';
      colocarPino(x, y);
    } else if (st.ferr === 'carimbo') {
      modo = 'pendente';
      if (!st.carimbo) { escolherCarimbo(); return; }
      guardarUndo();
      itensPagina().push({ t: 'stamp', f: st.carimbo.f, txt: st.carimbo.txt, x: +x.toFixed(2), y: +y.toFixed(2), s: +(15 / st.S).toFixed(3), c: st.cor });
      gravarLev(); desenharTinta();
    }
  }
  function apagarEm(e) {
    const [x, y] = paraPagina(e.clientX, e.clientY);
    const its = itensPagina(); const raio = 10 / st.S;
    let mudou = false;
    for (let i = its.length - 1; i >= 0; i--) if (acerta(its[i], x, y, raio)) { its.splice(i, 1); mudou = true; }
    if (mudou) desenharTinta();
  }
  async function colocarPino(x, y) {
    let n = st.pinoPendente;
    if (n == null) { await escolherPino(); return; }
    guardarUndo();
    const its = itensPagina();
    // um pino por foto: remove o anterior, se houver, em qualquer página
    for (const k of Object.keys(LEV.anot)) LEV.anot[k] = LEV.anot[k].filter((it) => !(it.t === 'pin' && it.n === n));
    itensPagina().push({ t: 'pin', n, x, y, r: +(13 / st.S).toFixed(3) });
    const f = (await DB.porLev('fotos', LEV.id)).find((ff) => ff.n === n);
    if (f) { f.pino = { chave: chaveAnot(), x, y }; await DB.put('fotos', f); }
    gravarLev(); desenharTinta();
    toast(`Foto ${n} marcada na planta`);
    Cam.mostrarUlt();
    setFerr(st.ultFerr || 'caneta');
  }
  async function toqueSimples(cx, cy) {
    const [x, y] = paraPagina(cx, cy);
    if (st.ferr === 'pino' && st.pinoPendente != null && st.editavel) { colocarPino(x, y); return; }
    const pin = itensPagina().find((it) => it.t === 'pin' && Math.hypot(it.x - x, it.y - y) < it.r * 1.6);
    if (pin) verFoto(pin.n);
  }
  async function sincronizarPinos() {
    if (!LEV) return;
    const comPino = new Set();
    for (const its of Object.values(LEV.anot)) for (const it of its) if (it.t === 'pin') comPino.add(it.n);
    for (const f of await DB.porLev('fotos', LEV.id)) if (f.pino && !comPino.has(f.n)) { f.pino = null; await DB.put('fotos', f); }
  }

  // ----- navegação de páginas -----
  $('#btPagAnt').onclick = () => { if (st.idx > 0) { st.idx--; carregarPagina(); } };
  $('#btPagSeg').onclick = () => { if (st.idx < st.paginas.length - 1) { st.idx++; carregarPagina(); } };
  $('#btAjustar').onclick = () => ajustar();
  $('#btFolha').onclick = async () => {
    const o = await perguntar('Juntar folha quadriculada', 'Orientação da folha A4:', [{ t: 'Cancelar', v: null }, { t: 'Vertical', v: 'v' }, { t: 'Horizontal', v: 'h' }]);
    if (!o) return;
    const p = { tipo: 'branco', w: o === 'h' ? 842 : 595, h: o === 'h' ? 595 : 842, id: uid() };
    p.k = 'b:' + p.id;
    LEV.paginas.push(p); gravarLev();
    st.idx = LEV.paginas.length - 1; carregarPagina();
  };

  return {
    abrir, escolherPino, desenharItem, caminho, desenharQuadricula,
    set ultFerr(v) { st.ultFerr = v; },
    get estado() { return st; },
  };
})();

/* ======================= Fotos ======================= */
async function contarFotos() { const n = (await DB.porLev('fotos', LEV.id)).length; $('#nFotos').textContent = n ? `(${n})` : ''; }
async function prepararFoto(file) {
  if (!CFG.reduzir) return file;
  try {
    const im = new Image(); const u = URL.createObjectURL(file); im.src = u; await im.decode();
    const max = 2560; const k = Math.min(1, max / Math.max(im.naturalWidth, im.naturalHeight));
    if (k === 1 && file.type === 'image/jpeg') { URL.revokeObjectURL(u); return file; }
    const c = document.createElement('canvas'); c.width = Math.round(im.naturalWidth * k); c.height = Math.round(im.naturalHeight * k);
    c.getContext('2d').drawImage(im, 0, 0, c.width, c.height); URL.revokeObjectURL(u);
    return await new Promise((res) => c.toBlob((b) => res(b || file), 'image/jpeg', 0.86));
  } catch { return file; }
}
async function guardarFotos(files, marcar, silencioso = false) {
  if (!LEV || !files.length) return;
  let ultimo = null;
  for (const file of files) {
    const blob = await prepararFoto(file);
    const n = LEV.proxFoto++;
    await DB.put('fotos', { id: uid(), levId: LEV.id, n, blob, mime: blob.type || 'image/jpeg', hora: Date.now(), pino: null });
    ultimo = n;
  }
  await DB.put('lev', LEV);
  await contarFotos();
  if (tabAtual === 'fotos') desenharFotos();
  if (marcar && ultimo != null && LEV.paginas.length) {
    Vis.ultFerr = ['caneta', 'marcador', 'texto', 'borracha', 'mover'].includes(Vis.estado.ferr) ? Vis.estado.ferr : 'caneta';
    if (tabAtual !== 'planta') await mudarTab('planta');
    Vis.escolherPino(ultimo);
  } else if (!silencioso) toast(`${files.length} foto(s) guardada(s)`);
  Cam.mostrarUlt();
}
$('#btCam').onclick = () => Cam.alternar();
$('#btFotoJanela').onclick = () => Cam.abrir();
$('#btFotoNova').onclick = () => $('#inCam').click();

/* ---------- janela de câmara sempre aberta ---------- */
const Cam = (() => {
  const jan = $('#camJanela'), video = $('#camVideo');
  let stream = null, aberta = false, ultUrl = null;
  function posicaoInicial() {
    const g = JSON.parse(localStorage.getItem('lev.camPos') || 'null');
    const w = jan.offsetWidth || 360;
    const x = g ? Math.min(g.x, innerWidth - 120) : innerWidth - w - 100;
    const y = g ? Math.min(g.y, innerHeight - 80) : innerHeight - 440;
    jan.style.left = Math.max(0, x) + 'px'; jan.style.top = Math.max(0, y) + 'px';
  }
  // No iPad (app no ecrã principal) cada getUserMedia novo pode voltar a pedir autorização.
  // Por isso a câmara fica ligada em pausa durante a sessão e só se desliga ao fim de 10 min fechada.
  let tDesligar = null;
  async function ligar() {
    $('#camErro').style.display = 'none'; video.style.display = '';
    clearTimeout(tDesligar);
    if (stream && stream.getVideoTracks().some((t) => t.readyState === 'live')) {
      stream.getTracks().forEach((t) => (t.enabled = true));
      if (video.srcObject !== stream) video.srcObject = stream;
      await video.play().catch(() => {});
      return;
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 4032 }, height: { ideal: 3024 } } });
      video.srcObject = stream; await video.play().catch(() => {});
      prepararZoom();
    } catch (e) {
      video.style.display = 'none';
      $('#camErro').style.display = 'block';
      $('#camErro').textContent = 'Não foi possível abrir a câmara (' + (e.name || e.message) + '). Confirma a autorização da câmara para esta app nas Definições do iPad.';
    }
  }
  function desligar() { clearTimeout(tDesligar); if (stream) stream.getTracks().forEach((t) => t.stop()); stream = null; video.srcObject = null; }
  function pausar() {
    if (!stream) return;
    stream.getTracks().forEach((t) => (t.enabled = false));
    clearTimeout(tDesligar); tDesligar = setTimeout(desligar, 10 * 60 * 1000);
  }
  // zoom: ótico/digital da própria câmara quando o iPad o permite, senão digital (recorte ao fotografar)
  let zoom = 1, zCaps = null;
  function prepararZoom() {
    zoom = 1; zCaps = null;
    const tr = stream && stream.getVideoTracks()[0];
    try { const c = tr && tr.getCapabilities && tr.getCapabilities(); if (c && c.zoom && c.zoom.max > c.zoom.min) zCaps = c.zoom; } catch {}
    if (zCaps) zoom = Math.max(zCaps.min, Math.min(1, zCaps.max));
    aplicarZoom();
  }
  function aplicarZoom() {
    const max = zCaps ? Math.min(zCaps.max, 10) : 5, min = zCaps ? zCaps.min : 1;
    zoom = Math.max(min, Math.min(max, zoom));
    $('#camZv').textContent = (Math.round(zoom * 10) / 10) + '×';
    if (zCaps) {
      video.style.transform = '';
      const tr = stream && stream.getVideoTracks()[0];
      if (tr) tr.applyConstraints({ advanced: [{ zoom }] }).catch(() => {});
    } else video.style.transform = zoom > 1 ? `scale(${zoom})` : '';
  }
  $('#camZm').onclick = () => { zoom /= 1.25; aplicarZoom(); };
  $('#camZp').onclick = () => { zoom *= 1.25; aplicarZoom(); };
  $('#camZv').onclick = () => { zoom = zCaps ? Math.max(zCaps.min, 1) : 1; aplicarZoom(); };
  const dedosCam = new Map(); let pinca = null;
  const areaCam = $('#camArea');
  areaCam.addEventListener('pointerdown', (e) => {
    dedosCam.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (dedosCam.size === 2) { const [a, b] = [...dedosCam.values()]; pinca = { d: Math.hypot(a.x - b.x, a.y - b.y), z: zoom }; }
  });
  areaCam.addEventListener('pointermove', (e) => {
    if (!dedosCam.has(e.pointerId)) return;
    dedosCam.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinca && dedosCam.size === 2) { const [a, b] = [...dedosCam.values()]; const d = Math.hypot(a.x - b.x, a.y - b.y); if (pinca.d > 0) { zoom = pinca.z * d / pinca.d; aplicarZoom(); } }
  });
  const fimCam = (e) => { dedosCam.delete(e.pointerId); if (dedosCam.size < 2) pinca = null; };
  areaCam.addEventListener('pointerup', fimCam); areaCam.addEventListener('pointercancel', fimCam);
  async function abrir() {
    if (!LEV) return;
    aberta = true; jan.classList.add('on'); posicaoInicial(); mostrarUlt(); await ligar();
  }
  function fechar() { aberta = false; jan.classList.remove('on'); jan.classList.remove('grande'); pausar(); }
  function alternar() { aberta ? fechar() : abrir(); }
  async function disparar() {
    if (!stream || !video.videoWidth) return;
    const vw = video.videoWidth, vh = video.videoHeight;
    const dz = zCaps ? 1 : zoom; // zoom digital: recorta o centro
    const sw = vw / dz, sh = vh / dz;
    const k = CFG.reduzir ? Math.min(1, 2560 / Math.max(sw, sh)) : 1;
    const c = document.createElement('canvas'); c.width = Math.round(sw * k); c.height = Math.round(sh * k);
    c.getContext('2d').drawImage(video, (vw - sw) / 2, (vh - sh) / 2, sw, sh, 0, 0, c.width, c.height);
    const f = $('#camFlash'); f.style.transition = 'none'; f.style.opacity = '.8'; requestAnimationFrame(() => { f.style.transition = 'opacity .3s'; f.style.opacity = '0'; });
    const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.9));
    if (blob) await guardarFotos([blob], false, true);
  }
  async function mostrarUlt() {
    if (!LEV) return;
    const fotos = (await DB.porLev('fotos', LEV.id)).sort((a, b) => a.n - b.n);
    const u = fotos[fotos.length - 1];
    $('#camTitulo').textContent = `Câmara · ${fotos.length} foto(s)`;
    if (ultUrl) URL.revokeObjectURL(ultUrl); ultUrl = null;
    if (!u) { $('#camUlt').innerHTML = '<span style="opacity:.7">Toca no botão branco para fotografar</span>'; return; }
    ultUrl = URL.createObjectURL(u.blob);
    $('#camUlt').innerHTML = `<img src="${ultUrl}" title="${LEV.num}_${pad3(u.n)}">${u.pino ? '<span>📍</span>' : `<button id="camMarcar">📍 Marcar</button>`}`;
    const b = $('#camMarcar');
    if (b) b.onclick = async () => {
      jan.classList.remove('grande');
      Vis.ultFerr = ['caneta', 'marcador', 'texto', 'borracha', 'mover'].includes(Vis.estado.ferr) ? Vis.estado.ferr : 'caneta';
      if (tabAtual !== 'planta') await mudarTab('planta');
      Vis.escolherPino(u.n);
    };
  }
  // arrastar a janela pela barra
  let arr = null;
  $('#camBarra').addEventListener('pointerdown', (e) => {
    if (e.target.tagName === 'BUTTON' || jan.classList.contains('grande')) return;
    arr = { x: e.clientX - jan.offsetLeft, y: e.clientY - jan.offsetTop, id: e.pointerId };
    try { $('#camBarra').setPointerCapture(e.pointerId); } catch {}
  });
  $('#camBarra').addEventListener('pointermove', (e) => {
    if (!arr || e.pointerId !== arr.id) return;
    const x = Math.max(0, Math.min(innerWidth - 80, e.clientX - arr.x)), y = Math.max(0, Math.min(innerHeight - 60, e.clientY - arr.y));
    jan.style.left = x + 'px'; jan.style.top = y + 'px';
  });
  $('#camBarra').addEventListener('pointerup', () => { if (arr) localStorage.setItem('lev.camPos', JSON.stringify({ x: jan.offsetLeft, y: jan.offsetTop })); arr = null; });
  $('#camGrande').onclick = () => jan.classList.toggle('grande');
  $('#camFechar').onclick = fechar;
  $('#camDisparo').onclick = disparar;
  document.addEventListener('visibilitychange', () => { if (!aberta) return; if (document.hidden) desligar(); else ligar(); });
  return { abrir, fechar, alternar, mostrarUlt, get aberta() { return aberta; } };
})();
$('#btFotoGaleria').onclick = () => $('#inGaleria').click();
$('#inCam').onchange = async (e) => { const fs = [...e.target.files]; e.target.value = ''; await guardarFotos(fs, false); };
$('#inGaleria').onchange = async (e) => { const fs = [...e.target.files]; e.target.value = ''; await guardarFotos(fs, false); };

let urlsFotos = [];
async function desenharFotos() {
  urlsFotos.forEach((u) => URL.revokeObjectURL(u)); urlsFotos = [];
  const fotos = (await DB.porLev('fotos', LEV.id)).sort((a, b) => a.n - b.n);
  $('#grelhaFotos').innerHTML = fotos.length ? fotos.map((f) => {
    const u = URL.createObjectURL(f.blob); urlsFotos.push(u);
    return `<div class="foto"><img src="${u}" data-ver="${f.n}" loading="lazy">
      <div class="rod"><b>${LEV.num}_${pad3(f.n)}</b>${f.pino ? '📍' : ''}
      <button data-pino="${f.n}" title="Marcar na planta">📍</button><button data-del="${f.id}" title="Apagar">🗑</button></div></div>`;
  }).join('') : '<div class="vazio">Ainda sem fotos. O botão redondo 📷 abre a câmara por cima da planta.</div>';
  $$('#grelhaFotos [data-ver]').forEach((e) => (e.onclick = () => verFoto(+e.dataset.ver)));
  $$('#grelhaFotos [data-pino]').forEach((e) => (e.onclick = async () => { Vis.ultFerr = 'caneta'; await mudarTab('planta'); Vis.escolherPino(+e.dataset.pino); }));
  $$('#grelhaFotos [data-del]').forEach((e) => (e.onclick = async () => {
    if (!(await perguntar('Apagar foto?', 'A foto e o seu marcador na planta são apagados.', [{ t: 'Cancelar', v: false }, { t: 'Apagar', v: true, cls: 'perigo' }]))) return;
    const f = await DB.get('fotos', e.dataset.del);
    for (const k of Object.keys(LEV.anot)) LEV.anot[k] = LEV.anot[k].filter((it) => !(it.t === 'pin' && it.n === f.n));
    await DB.del('fotos', f.id); gravarLev(); contarFotos(); desenharFotos();
  }));
}
async function verFoto(n) {
  const f = (await DB.porLev('fotos', LEV.id)).find((x) => x.n === n);
  if (!f) { toast('Foto ' + n + ' não encontrada'); return; }
  const u = URL.createObjectURL(f.blob);
  modal(`<h2>${LEV.num}_${pad3(n)}</h2><img id="fotoGrande" src="${u}"><div class="acoes"><button id="mFechar" class="pri">Fechar</button></div>`);
  $('#mFechar').onclick = () => { URL.revokeObjectURL(u); fecharModal(); };
}

/* ======================= Exportar PDFs ======================= */
const WINANSI = /[^\x20-\x7E\xA0-\xFF\n€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]/g;
const limparTxt = (s) => String(s || '').replace(/\t/g, '  ').replace(/\r/g, '').replace(WINANSI, '?');
function hexRgb(h) { const n = parseInt(h.slice(1), 16); return PDFLib.rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255); }

async function gerarPdf(paginas, chave, { notas = '', titulo = '' } = {}) {
  const { PDFDocument, StandardFonts, degrees, LineCapStyle, rgb } = PDFLib;
  const out = await PDFDocument.create();
  const font = await out.embedFont(StandardFonts.Helvetica);
  const fontB = await out.embedFont(StandardFonts.HelveticaBold);
  const fontes = new Map();
  for (const p of paginas) {
    let page, conv;
    if (p.tipo === 'pdf') {
      if (!fontes.has(p.fileId)) {
        const b = await DB.get('blobs', p.fileId);
        fontes.set(p.fileId, await PDFDocument.load(await b.arrayBuffer(), { ignoreEncryption: true }));
      }
      const src = fontes.get(p.fileId);
      const pg = await (await pdfDe(p.fileId)).getPage(p.n);
      const vp = pg.getViewport({ scale: 1 });
      if (src.isEncrypted) {
        // PDF protegido (ex.: DV do portal SCE): o pdf-lib não consegue desencriptar e a página
        // sairia em branco. Usa-se a página desenhada pelo pdf.js como imagem de fundo (~216 dpi).
        const esc = 3, cv = document.createElement('canvas');
        const vpi = pg.getViewport({ scale: esc });
        cv.width = Math.ceil(vpi.width); cv.height = Math.ceil(vpi.height);
        const cx = cv.getContext('2d'); cx.fillStyle = '#fff'; cx.fillRect(0, 0, cv.width, cv.height);
        await pg.render({ canvasContext: cx, viewport: vpi, intent: 'print' }).promise;
        const jb = await new Promise((r) => cv.toBlob(r, 'image/jpeg', 0.9));
        const im = await out.embedJpg(await jb.arrayBuffer());
        cv.width = cv.height = 0;
        page = out.addPage([vp.width, vp.height]);
        page.drawImage(im, { x: 0, y: 0, width: vp.width, height: vp.height });
        conv = (x, y) => [x, vp.height - y];
      } else {
        const [cp] = await out.copyPages(src, [p.n - 1]);
        page = out.addPage(cp);
        conv = (x, y) => vp.convertToPdfPoint(x, y);
      }
    } else if (p.tipo === 'img') {
      const b = await DB.get('blobs', p.fileId);
      const bytes = await b.arrayBuffer();
      const im = /png/i.test(p.mime) ? await out.embedPng(bytes) : await out.embedJpg(bytes);
      page = out.addPage([p.w, p.h]);
      page.drawImage(im, { x: 0, y: 0, width: p.w, height: p.h });
      conv = (x, y) => [x, p.h - y];
    } else {
      page = out.addPage([p.w, p.h]);
      // quadrícula leve
      const passo = 14.173;
      for (let i = 0, x = 0; x <= p.w; x += passo, i++) page.drawLine({ start: { x, y: 0 }, end: { x, y: p.h }, thickness: 0.3, color: i % 5 ? rgb(0.89, 0.91, 0.92) : rgb(0.79, 0.82, 0.84) });
      for (let i = 0, y = 0; y <= p.h; y += passo, i++) page.drawLine({ start: { x: 0, y: p.h - y }, end: { x: p.w, y: p.h - y }, thickness: 0.3, color: i % 5 ? rgb(0.89, 0.91, 0.92) : rgb(0.79, 0.82, 0.84) });
      conv = (x, y) => [x, p.h - y];
    }
    const angulo = (x, y) => { const a = conv(x, y), b = conv(x + 10, y); return (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI; };
    const its = LEV.anot[`${chave}|${p.k}`] || [];
    for (const it of its) {
      if (it.t === 'ink') {
        const pts = [];
        for (let i = 0; i < it.p.length; i += 2) { const [X, Y] = conv(it.p[i], it.p[i + 1]); pts.push([X, Y]); }
        if (pts.length === 1) pts.push([pts[0][0] + 0.01, pts[0][1] + 0.01]);
        const d = 'M' + pts.map(([X, Y]) => `${X.toFixed(2)},${(-Y).toFixed(2)}`).join(' L');
        page.drawSvgPath(d, { x: 0, y: 0, borderColor: hexRgb(it.c), borderWidth: it.w, borderOpacity: it.a ?? 1, borderLineCap: LineCapStyle.Round });
      } else if (it.t === 'txt') {
        const ang = angulo(it.x, it.y);
        limparTxt(it.txt).split('\n').forEach((l, i) => {
          // deslocamento da linha i na direção "para baixo" da vista
          const [X, Y] = conv(it.x, it.y + i * it.s * 1.2);
          page.drawText(l, { x: X, y: Y, size: it.s, font, color: hexRgb(it.c), rotate: degrees(ang) });
        });
      } else if (it.t === 'pin') {
        const [X, Y] = conv(it.x, it.y);
        page.drawCircle({ x: X, y: Y, size: it.r, color: rgb(0.882, 0.114, 0.282), borderColor: rgb(1, 1, 1), borderWidth: it.r * 0.18 });
        const s = it.r * 1.05; const txt = String(it.n); const w = fontB.widthOfTextAtSize(txt, s);
        const ang = angulo(it.x, it.y); const r = (ang * Math.PI) / 180;
        // centrar o texto no círculo, tendo em conta a rotação
        const ox = -w / 2, oy = -s * 0.36;
        page.drawText(txt, { x: X + ox * Math.cos(r) - oy * Math.sin(r), y: Y + ox * Math.sin(r) + oy * Math.cos(r), size: s, font: fontB, color: rgb(1, 1, 1), rotate: degrees(ang) });
      } else if (it.t === 'stamp') {
        const [X, Y] = conv(it.x, it.y); const s = it.s; const cor = hexRgb(it.c);
        if (it.f === 'c') page.drawCircle({ x: X, y: Y, size: s, color: rgb(1, 1, 1), opacity: 0.85, borderColor: cor, borderWidth: s * 0.14 });
        else page.drawRectangle({ x: X - s, y: Y - s, width: 2 * s, height: 2 * s, color: rgb(1, 1, 1), opacity: 0.85, borderColor: cor, borderWidth: s * 0.14 });
        const txt = limparTxt(it.txt); const fs = s * (txt.length > 2 ? 0.75 : 0.95); const w = fontB.widthOfTextAtSize(txt, fs);
        const ang = angulo(it.x, it.y); const r = (ang * Math.PI) / 180;
        const ox = -w / 2, oy = -fs * 0.36;
        page.drawText(txt, { x: X + ox * Math.cos(r) - oy * Math.sin(r), y: Y + ox * Math.sin(r) + oy * Math.cos(r), size: fs, font: fontB, color: cor, rotate: degrees(ang) });
      }
    }
  }
  if (notas && notas.trim()) {
    const W = 595, H = 842, m = 50, size = 11, lh = 15;
    let page = out.addPage([W, H]); let y = H - m;
    page.drawText(limparTxt(titulo || 'Notas do levantamento'), { x: m, y, size: 15, font: fontB }); y -= 28;
    const linhas = [];
    for (const par of limparTxt(notas).split('\n')) {
      let l = '';
      for (const pal of par.split(' ')) {
        const t = l ? l + ' ' + pal : pal;
        if (font.widthOfTextAtSize(t, size) > W - 2 * m && l) { linhas.push(l); l = pal; } else l = t;
      }
      linhas.push(l);
    }
    for (const l of linhas) {
      if (y < m) { page = out.addPage([W, H]); y = H - m; }
      page.drawText(l, { x: m, y, size, font }); y -= lh;
    }
  }
  out.setTitle(titulo || 'Levantamento'); out.setProducer('Levantamentos zOnatérmica');
  return new Blob([await out.save()], { type: 'application/pdf' });
}

/* ======================= Concluir e enviar ======================= */
function contarAnot(chave) { return Object.entries(LEV.anot).filter(([k, v]) => k.startsWith(chave + '|') && v.length).length; }
$('#btConcluir').onclick = async () => {
  const fotos = await DB.porLev('fotos', LEV.id);
  const pagsLev = contarAnot('planta'), pagsDv = contarAnot('dv');
  const temDv = LEV.dvPaginas.length > 0;
  const avisos = [];
  if (!pagsLev && !LEV.notas?.trim()) avisos.push('A planta não tem anotações nem notas.');
  if (temDv && !pagsDv) avisos.push('A DV não foi assinada/preenchida: <b>não será enviada</b>.');
  if (!temDv) avisos.push('Este processo não tem DV.');
  const html = `<ul class="resumo">
    <li><b>${LEV.num}_Lev.pdf</b> — ${LEV.paginas.length} página(s), ${pagsLev} com anotações${LEV.notas?.trim() ? ' + notas' : ''}</li>
    ${temDv && pagsDv ? `<li><b>${LEV.num}_DV_SIGNED.pdf</b></li>` : ''}
    <li><b>${fotos.length}</b> foto(s) (${fotos.filter((f) => f.pino).length} marcadas na planta)</li></ul>
    ${avisos.map((a) => `<p style="color:var(--warn)">⚠︎ ${a}</p>`).join('')}
    <p style="color:var(--mut)">Vai para a pasta do processo em PRODUCAO_2026 (1-LEVANTAMENTO e 2-FOTOS). Sem rede, fica em fila e envia sozinho quando houver.</p>`;
  const ok = await perguntar(`Concluir ${LEV.num}`, html, [{ t: 'Cancelar', v: false }, { t: 'Gerar e enviar', v: true, cls: 'pri' }]);
  if (!ok) return;
  modal('<h2>A gerar PDFs…</h2><p>Isto pode demorar uns segundos.</p>', { fechar: false });
  try {
    const titulo = `Levantamento ${LEV.num} · ${dataPt(LEV.data)}`;
    const lev = await gerarPdf(LEV.paginas, 'planta', { notas: LEV.notas, titulo });
    // substituir itens antigos ainda não enviados deste levantamento (exceto fotos)
    for (const s of await DB.porLev('saida', LEV.id)) if (s.tipo !== 'foto' && s.estado !== 'ok') await DB.del('saida', s.id);
    await DB.put('saida', { id: uid(), levId: LEV.id, num: LEV.num, pastaObra: LEV.id, tipo: 'lev', destino: 'levantamento', nome: `${LEV.num}_Lev.pdf`, mime: 'application/pdf', blob: lev, estado: 'pendente', criado: Date.now() });
    if (temDv && pagsDv) {
      const dv = await gerarPdf(LEV.dvPaginas, 'dv', { titulo: `DV ${LEV.num}` });
      await DB.put('saida', { id: uid(), levId: LEV.id, num: LEV.num, pastaObra: LEV.id, tipo: 'dv', destino: 'levantamento', nome: `${LEV.num}_DV_SIGNED.pdf`, mime: 'application/pdf', blob: dv, estado: 'pendente', criado: Date.now() });
    }
    const jaNaSaida = new Set((await DB.porLev('saida', LEV.id)).filter((s) => s.tipo === 'foto').map((s) => s.fotoId));
    for (const f of fotos) {
      if (jaNaSaida.has(f.id)) continue;
      await DB.put('saida', { id: f.id, fotoId: f.id, levId: LEV.id, num: LEV.num, pastaObra: LEV.id, tipo: 'foto', destino: 'fotos', nome: `${LEV.num}_${pad3(f.n)}.jpg`, mime: f.mime || 'image/jpeg', estado: 'pendente', criado: Date.now() });
    }
    LEV.estado = 'a-enviar'; LEV.concluido = Date.now(); await DB.put('lev', LEV);
    fecharModal();
    toast(navigator.onLine ? 'A enviar…' : 'Sem rede: fica em fila e envia quando houver rede.', 4000);
    $('#btCam').classList.remove('on'); Cam.fechar();
    await mostrarLista();
    processarSaida();
  } catch (e) {
    console.error(e); fecharModal();
    perguntar('Erro ao gerar', esc(e.message), [{ t: 'OK', v: 1 }]);
  }
};

let aEnviar = false;
async function processarSaida() {
  if (aEnviar || !navigator.onLine || !CFG.url) return;
  aEnviar = true;
  try {
    const itens = (await DB.all('saida')).filter((s) => s.estado !== 'ok').sort((a, b) => a.criado - b.criado);
    for (const s of itens) {
      if (!navigator.onLine) break;
      try {
        let blob = s.blob;
        if (s.tipo === 'foto') { const f = await DB.get('fotos', s.fotoId); if (!f) { await DB.del('saida', s.id); continue; } blob = f.blob; }
        const b64 = await blobParaB64(blob);
        const r = await api('enviar', { num: s.num, pastaObra: s.pastaObra, destino: s.destino, nome: s.nome, mime: s.mime, uid: s.id, b64 }, true);
        s.estado = 'ok'; s.erro = ''; s.resultado = r.nome + ' → ' + r.pasta; delete s.blob;
      } catch (e) { s.estado = 'erro'; s.erro = e.message; s.tentativas = (s.tentativas || 0) + 1; }
      await DB.put('saida', s);
      if ($('#ecraLista').classList.contains('ativo')) await mostrarLista();
    }
    // marcar levantamentos totalmente enviados
    const todos = await DB.all('saida');
    for (const l of await DB.all('lev')) {
      if (l.estado !== 'a-enviar') continue;
      const meus = todos.filter((s) => s.levId === l.id);
      if (meus.length && meus.every((s) => s.estado === 'ok')) {
        l.estado = 'enviado'; await DB.put('lev', l);
        const fora = meus.find((s) => /Saida_App/.test(s.resultado || ''));
        toast(`${l.num} enviado ✓${fora ? ' (pasta do processo não encontrada: ficou em Saida_App na pasta de obra)' : ''}`, 5000);
      }
    }
  } finally { aEnviar = false; }
  if ($('#ecraLista').classList.contains('ativo')) mostrarLista();
}
$('#btEnviarPend').onclick = () => { if (!navigator.onLine) { toast('Sem rede.'); return; } processarSaida(); };

/* ======================= Navegação / config ======================= */
function mostrarEcra(id) { $$('.ecra').forEach((e) => e.classList.toggle('ativo', e.id === id)); if (id !== 'ecraLev') { $('#btCam').classList.remove('on'); $('#btAlterna').classList.remove('on'); } }
$$('#tabs button').forEach((b) => (b.onclick = () => mudarTab(b.dataset.tab)));
$('#btVoltar').onclick = async () => { Cam.fechar(); clearTimeout(gravarT); if (LEV) await DB.put('lev', LEV); LEV = null; $('#faixaPino').classList.remove('on'); mostrarLista(); };
$('#btAtualizar').onclick = atualizarListaServidor;
$('#btCfg').onclick = async () => {
  $('#cfgUrl').value = CFG.url; $('#cfgChave').value = CFG.chave; $('#cfgReduzir').checked = CFG.reduzir; $('#cfgDedo').checked = CFG.dedo;
  $('#versao').textContent = VERSAO; $('#cfgEstado').textContent = '';
  $('#cfgTec').value = CFG.tecnico; $('#cfgCarimbos').value = CFG.carimbos;
  mostrarEcra('ecraCfg');
  if (navigator.storage?.estimate) { const e = await navigator.storage.estimate(); $('#cfgEspaco').textContent = `A usar ${(e.usage / 1048576).toFixed(0)} MB de ${(e.quota / 1048576 / 1024).toFixed(1)} GB disponíveis.`; }
};
$('#btCfgVoltar').onclick = () => mostrarLista();
$('#cfgReduzir').onchange = (e) => CFG.set('reduzir', e.target.checked ? '1' : '0');
$('#cfgDedo').onchange = (e) => CFG.set('dedo', e.target.checked ? '1' : '0');
$('#cfgTec').onchange = (e) => CFG.set('tecnico', e.target.value);
$('#cfgCarimbos').onchange = (e) => CFG.set('carimbos', e.target.value.trim() || '□AC, □UE, ○TA');
$('#btCfgGuardar').onclick = async () => {
  CFG.set('url', $('#cfgUrl').value.trim()); CFG.set('chave', $('#cfgChave').value.trim());
  $('#cfgEstado').textContent = 'A testar…';
  try { const j = await api('ping'); $('#cfgEstado').textContent = `Ligação OK (${j.conta || 'Drive'}).`; }
  catch (e) { $('#cfgEstado').textContent = 'Falhou: ' + e.message; }
};
$('#btApagarTudo').onclick = async () => {
  const ok = await perguntar('Apagar tudo?', 'Apaga todos os levantamentos, anotações e fotos <b>guardados neste iPad</b>, incluindo o que ainda não foi enviado.', [{ t: 'Cancelar', v: false }, { t: 'Apagar tudo', v: true, cls: 'perigo' }]);
  if (ok) { await DB.limpar(); toast('Dados locais apagados'); mostrarLista(); }
};

/* ======================= Arranque ======================= */
(async () => {
  atualizarRede();
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
  window.__levOk = true;
  await mostrarLista();
  if (navigator.onLine && CFG.url) { atualizarListaServidor(); processarSaida(); }
})();

// para testes
window.__lev = { DB, gerarPdf, get LEV() { return LEV; }, Vis, abrirLev, servidor: () => servidor, setServidor: (s) => (servidor = s) };
