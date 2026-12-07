(() => {
  const { heroes, builds, counterItems } = window.MLBB_DATA;
  const byName = new Map(heroes.map(h => [h.name, h]));
  const $ = id => document.getElementById(id);
  const els = {
    stage: $('stage'), video: $('video'), image: $('stillImage'), roiLayer: $('roiLayer'),
    health: $('health'), modeBadge: $('modeBadge'), phaseBadge: $('phaseBadge'), qualityBadge: $('qualityBadge'),
    modeSelect: $('modeSelect'), phaseSelect: $('phaseSelect'), laneSelect: $('laneSelect'),
    ownHeroSelect: $('ownHeroSelect'), banSelect: $('banSelect'), favoriteSelect: $('favoriteSelect'),
    allySlots: $('allySlots'), enemySlots: $('enemySlots'), recommendations: $('recommendations'),
    buildBox: $('buildBox'), timeline: $('timeline'), log: $('log'), templateInfo: $('templateInfo'), receiverStatus: $('receiverStatus'), receiverBtn: $('receiverBtn'), closeAirServerBtn: $('closeAirServerBtn'), repairBtn: $('repairBtn'), diagBtn: $('diagBtn'), diagOut: $('diagOut')
  };

  const defaultRois = () => {
    const rois = {
      phase: {x:36,y:10.5,w:28,h:8,label:'Fase',kind:'phase'},
      bans: {x:6,y:6.5,w:88,h:7,label:'Baneos',kind:'bans'}
    };
    for (let i=0;i<5;i++) {
      rois[`ally${i}`] = {x:1,y:21+i*13.8,w:19,h:12,label:`Aliado ${i+1}`,kind:'ally'};
      rois[`enemy${i}`] = {x:80,y:21+i*13.8,w:19,h:12,label:`Rival ${i+1}`,kind:'enemy'};
    }
    return rois;
  };

  let rois = loadJson('draft-mlbb-rois-v2', defaultRois());
  let templates = loadJson('draft-mlbb-templates', {});
  let allies = Array(5).fill('');
  let enemies = Array(5).fill('');
  let confidence = {ally:Array(5).fill(0), enemy:Array(5).fill(0)};
  let manualLocked = new Set();
  let stream = null;
  let autoTimer = null;
  let demoIndex = -1;
  let analyzing = false;

  function loadJson(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch { return fallback; }
  }
  function saveJson(key, value) { localStorage.setItem(key, JSON.stringify(value)); }
  function log(message) { els.log.textContent = message; }
  function addTimeline(text) {
    const li = document.createElement('li');
    li.textContent = text;
    els.timeline.prepend(li);
    while (els.timeline.children.length > 30) els.timeline.lastChild.remove();
  }
  function selectedValues(select) { return [...select.selectedOptions].map(o => o.value).filter(Boolean); }
  function setSelectedValues(select, values) {
    const set = new Set(values);
    [...select.options].forEach(o => o.selected = set.has(o.value));
  }
  function heroOptions(includeEmpty=true) {
    return `${includeEmpty ? '<option value="">— Vacío —</option>' : ''}` +
      heroes.map(h => `<option value="${h.name}">${h.name} · ${h.lane}</option>`).join('');
  }

  function initControls() {
    els.ownHeroSelect.innerHTML = '<option value="">Usar recomendación principal</option>' + heroOptions(false);
    els.banSelect.innerHTML = heroOptions(false);
    els.favoriteSelect.innerHTML = heroOptions(false);
    buildSlots('ally', els.allySlots);
    buildSlots('enemy', els.enemySlots);
    renderRois();
    updateTemplateInfo();
    renderAll();
    checkHealth();
  }

  function buildSlots(team, container) {
    container.innerHTML = '';
    for (let i=0;i<5;i++) {
      const row = document.createElement('div');
      row.className = 'slot-row';
      row.innerHTML = `<select data-team="${team}" data-index="${i}" aria-label="${team} ${i+1}">${heroOptions()}</select><span class="confidence" id="conf-${team}-${i}">—</span>`;
      container.appendChild(row);
    }
    container.querySelectorAll('select').forEach(select => {
      select.addEventListener('change', () => {
        const teamName = select.dataset.team;
        const idx = Number(select.dataset.index);
        const arr = teamName === 'ally' ? allies : enemies;
        arr[idx] = select.value;
        confidence[teamName][idx] = select.value ? 100 : 0;
        manualLocked.add(`${teamName}${idx}`);
        if (select.value) addTimeline(`${teamName === 'ally' ? 'Aliado' : 'Rival'} ${idx+1}: ${select.value} (manual)`);
        renderAll(false);
      });
    });
  }

  function syncSlots() {
    document.querySelectorAll('[data-team]').forEach(select => {
      const arr = select.dataset.team === 'ally' ? allies : enemies;
      select.value = arr[Number(select.dataset.index)] || '';
    });
    for (const team of ['ally','enemy']) {
      for (let i=0;i<5;i++) {
        const el = $(`conf-${team}-${i}`);
        const value = confidence[team][i];
        el.textContent = value ? `${Math.round(value)}%` : '—';
        el.className = `confidence ${value >= 85 ? 'high' : value >= 65 ? 'mid' : ''}`;
      }
    }
  }

  function renderRois() {
    els.roiLayer.innerHTML = '';
    Object.entries(rois).forEach(([key, roi]) => {
      const div = document.createElement('div');
      div.className = `roi ${roi.kind}`;
      div.dataset.key = key;
      Object.assign(div.style, {left:`${roi.x}%`,top:`${roi.y}%`,width:`${roi.w}%`,height:`${roi.h}%`});
      div.innerHTML = `<span>${roi.label}</span><i class="handle"></i>`;
      div.addEventListener('pointerdown', startRoiDrag);
      els.roiLayer.appendChild(div);
    });
  }

  function startRoiDrag(event) {
    if (!els.stage.classList.contains('calibrating')) return;
    event.preventDefault();
    const div = event.currentTarget;
    const key = div.dataset.key;
    const roi = rois[key];
    const rect = els.stage.getBoundingClientRect();
    const resizing = event.target.classList.contains('handle');
    const start = {x:event.clientX,y:event.clientY,roi:{...roi}};
    div.setPointerCapture(event.pointerId);
    const move = e => {
      const dx = (e.clientX-start.x)/rect.width*100;
      const dy = (e.clientY-start.y)/rect.height*100;
      if (resizing) {
        roi.w = clamp(start.roi.w+dx, 4, 60);
        roi.h = clamp(start.roi.h+dy, 4, 40);
      } else {
        roi.x = clamp(start.roi.x+dx, 0, 100-roi.w);
        roi.y = clamp(start.roi.y+dy, 0, 100-roi.h);
      }
      Object.assign(div.style,{left:`${roi.x}%`,top:`${roi.y}%`,width:`${roi.w}%`,height:`${roi.h}%`});
    };
    const up = () => {
      div.removeEventListener('pointermove', move);
      div.removeEventListener('pointerup', up);
      saveJson('draft-mlbb-rois-v2', rois);
      log(`Recuadro ${roi.label} guardado.`);
    };
    div.addEventListener('pointermove', move);
    div.addEventListener('pointerup', up);
  }
  const clamp = (v,min,max) => Math.max(min,Math.min(max,v));

  async function checkHealth() {
    try {
      const res = await fetch('/api/health');
      const data = await res.json();
      els.health.textContent = data.tesseract ? `OCR listo · ${data.tesseractVersion}` : 'OCR no encontrado · modo manual disponible';
      els.health.className = `health ${data.tesseract ? 'ok' : 'warn'}`;
    } catch {
      els.health.textContent = 'Servidor local no responde';
      els.health.className = 'health warn';
    }
  }

  async function shareScreen() {
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({video:{frameRate:{ideal:30}},audio:false});
      els.video.srcObject = stream;
      els.stage.classList.add('has-video');
      els.stage.classList.remove('has-image');
      stream.getVideoTracks()[0].addEventListener('ended', () => {
        els.stage.classList.remove('has-video');
        els.qualityBadge.textContent = 'Señal: detenida';
      });
      log('Ventana compartida. Entra al draft y pulsa Analizar ahora o activa el análisis automático.');
      setTimeout(updateQuality, 700);
    } catch (error) {
      log(`No se pudo compartir la ventana: ${error.message}`);
    }
  }

  function loadImage(file) {
    if (!file) return;
    els.image.src = URL.createObjectURL(file);
    els.image.onload = () => {
      els.stage.classList.add('has-image');
      els.stage.classList.remove('has-video');
      updateQuality();
      log('Captura cargada. Revisa los recuadros y pulsa Analizar ahora.');
    };
  }

  function sourceSize() {
    if (els.stage.classList.contains('has-video') && els.video.videoWidth) {
      return {source:els.video,width:els.video.videoWidth,height:els.video.videoHeight};
    }
    if (els.stage.classList.contains('has-image') && els.image.naturalWidth) {
      return {source:els.image,width:els.image.naturalWidth,height:els.image.naturalHeight};
    }
    return null;
  }
  function updateQuality() {
    const s = sourceSize();
    if (!s) { els.qualityBadge.textContent = 'Señal: sin imagen'; return; }
    const ratio = s.width/s.height;
    els.qualityBadge.textContent = `Señal: ${s.width}×${s.height}${ratio < 1.2 ? ' · parece vertical/recortada' : ' · horizontal'}`;
  }

  function cropCanvas(roi, maxWidth=520) {
    const s = sourceSize();
    if (!s) return null;
    const sx = roi.x/100*s.width, sy = roi.y/100*s.height;
    const sw = roi.w/100*s.width, sh = roi.h/100*s.height;
    const scale = Math.min(2.2, maxWidth/Math.max(1,sw));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(2,Math.round(sw*scale));
    canvas.height = Math.max(2,Math.round(sh*scale));
    const ctx = canvas.getContext('2d');
    ctx.filter = 'grayscale(1) contrast(1.35)';
    ctx.drawImage(s.source,sx,sy,sw,sh,0,0,canvas.width,canvas.height);
    return canvas;
  }

  function portraitFeature(roi) {
    const s = sourceSize();
    if (!s) return null;
    // Recorta la parte izquierda/central del puesto, donde suele estar el retrato.
    const portraitRoi = {...roi,x:roi.x+roi.w*0.02,w:roi.w*0.42};
    const canvas = document.createElement('canvas');
    canvas.width = 16; canvas.height = 16;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(s.source,portraitRoi.x/100*s.width,portraitRoi.y/100*s.height,portraitRoi.w/100*s.width,portraitRoi.h/100*s.height,0,0,16,16);
    const data = ctx.getImageData(0,0,16,16).data;
    const gray = [];
    let sum=0;
    for (let i=0;i<data.length;i+=4) {
      const g = 0.299*data[i]+0.587*data[i+1]+0.114*data[i+2];
      gray.push(g); sum += g;
    }
    const mean = sum/gray.length;
    const variance = gray.reduce((a,g)=>a+(g-mean)**2,0)/gray.length;
    return {gray:gray.map(g=>Math.round(g)),variance:Math.round(variance)};
  }
  function featureSimilarity(a,b) {
    if (!a || !b || a.gray.length !== b.gray.length) return 0;
    const diff = a.gray.reduce((sum,g,i)=>sum+Math.abs(g-b.gray[i]),0)/a.gray.length;
    return clamp(1-diff/145,0,1);
  }
  function matchPortrait(roi) {
    const feature = portraitFeature(roi);
    if (!feature || feature.variance < 80) return null;
    let best = null;
    Object.entries(templates).forEach(([name, saved]) => {
      const sim = featureSimilarity(feature,saved);
      if (!best || sim > best.similarity) best = {name,similarity:sim};
    });
    return best && best.similarity >= 0.78 ? best : null;
  }

  const normalize = text => (text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9 ]/g,' ').replace(/\s+/g,' ').trim();
  function levenshtein(a,b) {
    const dp = Array.from({length:a.length+1},(_,i)=>[i,...Array(b.length).fill(0)]);
    for (let j=0;j<=b.length;j++) dp[0][j]=j;
    for (let i=1;i<=a.length;i++) for (let j=1;j<=b.length;j++) {
      dp[i][j]=Math.min(dp[i-1][j]+1,dp[i][j-1]+1,dp[i-1][j-1]+(a[i-1]===b[j-1]?0:1));
    }
    return dp[a.length][b.length];
  }
  function heroesInText(text) {
    const clean = normalize(text);
    if (!clean) return [];
    const found = [];
    heroes.forEach(hero => {
      const name = normalize(hero.name);
      if (clean.includes(name)) found.push({name:hero.name,score:100});
    });
    if (found.length) return found;
    const words = clean.split(' ');
    heroes.forEach(hero => {
      const name = normalize(hero.name).replace(/ /g,'');
      const candidates = [...words, words.join('')];
      const best = Math.min(...candidates.map(w=>levenshtein(w,name)));
      if (name.length >= 5 && best <= 1) found.push({name:hero.name,score:82});
    });
    return found.sort((a,b)=>b.score-a.score);
  }

  function detectPhase(text) {
    const t = normalize(text);
    if (/ban|baneo|prohib/.test(t)) return ['clasificatoria','baneos'];
    if (/pick|select|elige|seleccion|turn/.test(t)) return ['clasificatoria','seleccion'];
    if (/classic|clasica/.test(t)) return ['clasica','seleccion'];
    if (/ranked|clasificatoria|mythic|legend|epic/.test(t)) return ['clasificatoria','seleccion'];
    if (/loading|cargando|versus|vs/.test(t)) return ['auto','carga'];
    if (/lobby|start game|iniciar|buscar partida/.test(t)) return ['lobby','lobby'];
    return [null,null];
  }

  async function analyze() {
    if (analyzing) return;
    if (!sourceSize()) { log('Primero comparte una ventana, carga una captura o usa el modo demo.'); return; }
    analyzing = true;
    $('analyzeBtn').disabled = true;
    try {
      updateQuality();
      const images = {};
      Object.entries(rois).forEach(([key,roi]) => {
        const canvas = cropCanvas(roi, key === 'phase' || key === 'bans' ? 720 : 460);
        if (canvas) images[key] = canvas.toDataURL('image/png');
      });
      let results = {};
      try {
        const res = await fetch('/api/ocr',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({images})});
        const data = await res.json();
        results = data.results || {};
        if (!data.tesseract) log('Tesseract no está disponible; se usaron retratos aprendidos y corrección manual.');
      } catch {
        log('No respondió el OCR local; se intentará solo con retratos aprendidos.');
      }

      const [detectedMode, detectedPhase] = detectPhase(`${results.phase || ''} ${results.bans || ''}`);
      if (els.modeSelect.value === 'auto' && detectedMode && detectedMode !== 'auto') els.modeSelect.dataset.detected = detectedMode;
      if (els.phaseSelect.value === 'auto' && detectedPhase) els.phaseSelect.dataset.detected = detectedPhase;

      const banNames = heroesInText(results.bans || '').map(x=>x.name);
      if (banNames.length) setSelectedValues(els.banSelect,[...new Set([...selectedValues(els.banSelect),...banNames])]);

      let accepted = 0, doubtful = 0;
      for (const team of ['ally','enemy']) {
        const arr = team === 'ally' ? allies : enemies;
        for (let i=0;i<5;i++) {
          const key = `${team}${i}`;
          if (manualLocked.has(key)) continue;
          const ocr = heroesInText(results[key] || '')[0] || null;
          const portrait = matchPortrait(rois[key]);
          let chosen = null, conf = 0, source = '';
          if (ocr && portrait && ocr.name === portrait.name) {
            chosen = ocr.name; conf = 96; source = 'nombre + retrato';
          } else if (ocr && (!portrait || ocr.score >= portrait.similarity*100)) {
            chosen = ocr.name; conf = ocr.score; source = 'nombre OCR';
          } else if (portrait) {
            chosen = portrait.name; conf = Math.round(portrait.similarity*100); source = 'retrato aprendido';
          }
          if (chosen && conf >= 72) {
            if (arr[i] !== chosen) addTimeline(`${team === 'ally' ? 'Aliado' : 'Rival'} ${i+1}: ${chosen} (${source}, ${conf}%)`);
            arr[i] = chosen; confidence[team][i] = conf; accepted++;
          } else if (chosen) {
            confidence[team][i] = conf; doubtful++;
          }
        }
      }
      renderAll(false);
      log(`Análisis terminado: ${accepted} puesto(s) aceptado(s)${doubtful ? `, ${doubtful} dudoso(s) sin aplicar` : ''}. Corrige manualmente cualquier error.`);
    } finally {
      analyzing = false;
      $('analyzeBtn').disabled = false;
    }
  }

  function currentMode() { return els.modeSelect.value === 'auto' ? (els.modeSelect.dataset.detected || 'sin detectar') : els.modeSelect.value; }
  function currentPhase() { return els.phaseSelect.value === 'auto' ? (els.phaseSelect.dataset.detected || 'esperando') : els.phaseSelect.value; }

  function recommendations() {
    const picked = new Set([...allies,...enemies].filter(Boolean));
    const banned = new Set(selectedValues(els.banSelect));
    const favorites = new Set(selectedValues(els.favoriteSelect));
    const enemyHeroes = enemies.filter(Boolean).map(n=>byName.get(n)).filter(Boolean);
    const allyHeroes = allies.filter(Boolean).map(n=>byName.get(n)).filter(Boolean);
    const allyLanes = new Set(allyHeroes.map(h=>h.lane));
    const desiredLane = els.laneSelect.value;
    const enemyTraits = enemyHeroes.flatMap(h=>h.traits);

    return heroes.filter(h=>!picked.has(h.name)&&!banned.has(h.name)).map(hero=>{
      let score = 45;
      const reasons = [];
      enemyHeroes.forEach(enemy=>{
        if (hero.counters.includes(enemy.name)) { score += 17; reasons.push(`contrarresta a ${enemy.name}`); }
        if (enemy.counters.includes(hero.name)) { score -= 13; reasons.push(`sufre contra ${enemy.name}`); }
      });
      if (desiredLane && hero.lane === desiredLane) { score += 16; reasons.push(`encaja en ${desiredLane}`); }
      if (!allyLanes.has(hero.lane)) { score += 8; reasons.push(`cubre ${hero.lane}`); }
      if (favorites.has(hero.name)) { score += 11; reasons.push('está entre tus favoritos'); }
      if (enemyTraits.includes('movilidad') && hero.traits.includes('antiMovilidad')) { score += 12; reasons.push('frena la movilidad rival'); }
      if (enemyTraits.includes('curacion') && hero.traits.includes('antiCuracion')) { score += 10; reasons.push('castiga la curación'); }
      if (enemyTraits.includes('cc') && hero.traits.includes('antiCC')) { score += 10; reasons.push('protege contra control'); }
      const allyMagic = allyHeroes.filter(h=>h.damage==='Mágico').length;
      const allyPhysical = allyHeroes.filter(h=>h.damage==='Físico').length;
      if (allyHeroes.length >= 2 && hero.damage==='Mágico' && allyMagic===0) { score += 7; reasons.push('añade daño mágico'); }
      if (allyHeroes.length >= 2 && hero.damage==='Físico' && allyPhysical===0) { score += 7; reasons.push('añade daño físico'); }
      return {hero,score:Math.round(clamp(score,1,99)),reasons:[...new Set(reasons)].slice(0,3)};
    }).sort((a,b)=>b.score-a.score).slice(0,3);
  }

  function renderRecommendations() {
    const recs = recommendations();
    const mode = currentMode();
    const enemyCount = enemies.filter(Boolean).length;
    const warning = mode === 'clasica' && enemyCount === 0
      ? '<p class="build-note">En clásica los rivales aún no son visibles: estas opciones se basan en tu equipo y tu línea, no en counters rivales.</p>' : '';
    els.recommendations.innerHTML = warning + recs.map((r,i)=>`
      <article class="rec">
        <div class="rec-head"><h3>${i+1}. ${r.hero.name}</h3><span class="score">${r.score}</span></div>
        <p>${r.reasons.length ? r.reasons.join(' · ') : 'Opción equilibrada para la composición actual.'}</p>
        <div class="tags"><span class="tag">${r.hero.role}</span><span class="tag">${r.hero.lane}</span><span class="tag">${r.hero.damage}</span></div>
        <button class="small" data-use-hero="${r.hero.name}" style="margin-top:9px">Usar para build</button>
      </article>`).join('');
    els.recommendations.querySelectorAll('[data-use-hero]').forEach(btn=>btn.addEventListener('click',()=>{
      els.ownHeroSelect.value = btn.dataset.useHero;
      renderBuild(recs);
    }));
    return recs;
  }

  function buildFor(hero) {
    if (!hero) return [];
    let base;
    if (hero.role === 'Tanque') base = [...builds.tank];
    else if (hero.role === 'Apoyo') base = [...builds.support];
    else if (hero.role === 'Combatiente') base = [...builds.fighter];
    else base = hero.damage === 'Mágico' ? [...builds.magicDamage] : [...builds.physicalDamage];
    const enemyTraits = new Set(enemies.filter(Boolean).map(n=>byName.get(n)).filter(Boolean).flatMap(h=>h.traits));
    const notes = [];
    counterItems.forEach(rule=>{
      if (enemyTraits.has(rule.trait)) notes.push(`${rule.item}: ${rule.reason}.`);
    });
    if (enemyTraits.has('curacion')) {
      const antiHeal = hero.damage === 'Mágico' ? 'Collar de dureza' : 'Alabarda de mar';
      if (!base.includes(antiHeal)) base[3] = antiHeal;
    }
    if (enemyTraits.has('cc')) base[0] = 'Botas resistentes';
    return {items:[...new Set(base)].slice(0,6),notes:[...new Set(notes)].slice(0,4)};
  }

  function renderBuild(recs = recommendations()) {
    const chosenName = els.ownHeroSelect.value || recs[0]?.hero.name;
    const hero = byName.get(chosenName);
    if (!hero) { els.buildBox.innerHTML = '<p class="build-note">Elige un héroe para ver la build.</p>'; return; }
    const build = buildFor(hero);
    const spell = hero.lane === 'Jungla' ? 'Retribución' : hero.role === 'Apoyo' ? 'Curación / Sprint' : hero.traits.includes('movilidad') ? 'Parpadeo / Ejecutar' : 'Parpadeo';
    const emblem = hero.role === 'Tanque' ? 'Tanque' : hero.role === 'Apoyo' ? 'Apoyo' : hero.damage === 'Mágico' ? 'Mago' : 'Asesino / Combatiente';
    els.buildBox.innerHTML = `
      <p class="build-note"><b>${hero.name}</b> · Hechizo: ${spell} · Emblema: ${emblem}</p>
      <div class="build-items">${build.items.map((item,i)=>`<div class="build-item"><b>${i+1}</b> ${item}</div>`).join('')}</div>
      ${build.notes.length ? `<p class="build-note">${build.notes.join('<br>')}</p>` : '<p class="build-note">Cuando se detecten rivales, aquí aparecerán los ajustes contra su composición.</p>'}`;
  }

  function renderAll(sync=true) {
    if (sync) syncSlots(); else syncSlots();
    els.modeBadge.textContent = `Modo: ${currentMode()}`;
    els.phaseBadge.textContent = `Fase: ${currentPhase()}`;
    const recs = renderRecommendations();
    renderBuild(recs);
  }

  function resetDraft() {
    allies = Array(5).fill(''); enemies = Array(5).fill('');
    confidence = {ally:Array(5).fill(0),enemy:Array(5).fill(0)};
    manualLocked.clear(); demoIndex = -1;
    setSelectedValues(els.banSelect,[]);
    els.timeline.innerHTML = '';
    $('demoBtn').textContent = 'Modo demo';
    renderAll();
    log('Draft reiniciado.');
  }

  const demoSteps = [
    {label:'Lobby clasificatoria',mode:'clasificatoria',phase:'lobby',allies:['','','','',''],enemies:['','','','',''],bans:[]},
    {label:'Baneos confirmados',mode:'clasificatoria',phase:'baneos',allies:['','','','',''],enemies:['','','','',''],bans:['Angela','Estes','Ling']},
    {label:'Aliados eligen 1: Tigreal',mode:'clasificatoria',phase:'seleccion',allies:['Tigreal','','','',''],enemies:['','','','',''],bans:['Angela','Estes','Ling']},
    {label:'Rivales eligen 2: Fanny y Esmeralda',mode:'clasificatoria',phase:'seleccion',allies:['Tigreal','','','',''],enemies:['Fanny','Esmeralda','','',''],bans:['Angela','Estes','Ling']},
    {label:'Aliados eligen 2: Valir y Bruno',mode:'clasificatoria',phase:'seleccion',allies:['Tigreal','Valir','Bruno','',''],enemies:['Fanny','Esmeralda','','',''],bans:['Angela','Estes','Ling']},
    {label:'Rivales eligen 2: Layla y Yu Zhong',mode:'clasificatoria',phase:'seleccion',allies:['Tigreal','Valir','Bruno','',''],enemies:['Fanny','Esmeralda','Layla','Yu Zhong',''],bans:['Angela','Estes','Ling']},
    {label:'Draft completo: ajuste y build',mode:'clasificatoria',phase:'ajuste',allies:['Tigreal','Valir','Bruno','Khufra','Ruby'],enemies:['Fanny','Esmeralda','Layla','Yu Zhong','Nana'],bans:['Angela','Estes','Ling']}
  ];
  function nextDemo() {
    demoIndex = (demoIndex + 1) % demoSteps.length;
    const step = demoSteps[demoIndex];
    allies = [...step.allies]; enemies = [...step.enemies];
    confidence = {
      ally: allies.map(h=>h?100:0),
      enemy: enemies.map(h=>h?100:0)
    };
    manualLocked.clear();
    els.modeSelect.value = step.mode;
    els.phaseSelect.value = step.phase;
    setSelectedValues(els.banSelect, step.bans);
    addTimeline(step.label);
    $('demoBtn').textContent = demoIndex === demoSteps.length-1 ? 'Reiniciar demo' : 'Siguiente paso demo';
    renderAll();
    log(`Demo: ${step.label}. Observa cómo cambian counters y build.`);
  }

  function learnPortraits() {
    if (!sourceSize()) { log('Carga o comparte una imagen antes de aprender retratos.'); return; }
    let learned = 0;
    [['ally',allies],['enemy',enemies]].forEach(([team,arr])=>{
      arr.forEach((name,i)=>{
        if (!name) return;
        const feature = portraitFeature(rois[`${team}${i}`]);
        if (feature && feature.variance >= 80) { templates[name] = feature; learned++; }
      });
    });
    saveJson('draft-mlbb-templates',templates);
    updateTemplateInfo();
    log(learned ? `Se aprendieron ${learned} retrato(s) desde los puestos asignados.` : 'No se aprendió ningún retrato: asigna héroes a puestos visibles primero.');
  }
  function updateTemplateInfo() {
    const names = Object.keys(templates);
    els.templateInfo.textContent = names.length ? `Retratos aprendidos: ${names.join(', ')}.` : 'Todavía no hay retratos aprendidos.';
  }


  let receiverPoll = null;
  function renderReceiver(status) {
    if (!status) return;
    const detail = status.lastError ? ` ${status.lastError}` : '';
    els.receiverStatus.textContent = `${status.message}${detail}`;
    els.receiverStatus.classList.toggle('error', Boolean(status.lastError));
    els.receiverBtn.disabled = Boolean(status.installing);
    els.receiverBtn.textContent = status.installing
      ? 'Instalando receptor gratuito…'
      : status.running
        ? 'Receptor AirPlay activo'
        : status.installed
          ? 'Iniciar receptor AirPlay gratuito'
          : 'Activar receptor AirPlay gratuito';
    if (status.installing && !receiverPoll) {
      receiverPoll = setInterval(refreshReceiver, 2500);
    }
    if (!status.installing && receiverPoll) {
      clearInterval(receiverPoll);
      receiverPoll = null;
    }
  }
  async function refreshReceiver() {
    try {
      const res = await fetch('/api/receiver/status');
      renderReceiver(await res.json());
    } catch {
      els.receiverStatus.textContent = 'No se pudo comprobar el receptor AirPlay.';
      els.receiverStatus.classList.add('error');
    }
  }
  async function activateReceiver() {
    els.receiverBtn.disabled = true;
    els.receiverStatus.textContent = 'Preparando receptor AirPlay gratuito integrado…';
    try {
      const res = await fetch('/api/receiver/activate', {method:'POST'});
      renderReceiver(await res.json());
      log('Cuando el receptor esté activo, elige «Draft MLBB» en Duplicar pantalla del iPhone.');
    } catch (error) {
      els.receiverBtn.disabled = false;
      els.receiverStatus.textContent = `No se pudo activar el receptor: ${error.message}`;
      els.receiverStatus.classList.add('error');
    }
  }


  async function closeAirServerAndStart() {
    els.closeAirServerBtn.disabled = true;
    els.receiverStatus.textContent = 'Cerrando AirServer e iniciando el receptor gratuito…';
    try {
      const res = await fetch('/api/receiver/close-airserver-and-start', {method:'POST'});
      renderReceiver(await res.json());
    } catch (error) {
      els.receiverStatus.textContent = `No se pudo cerrar AirServer: ${error.message}`;
      els.receiverStatus.classList.add('error');
    } finally {
      els.closeAirServerBtn.disabled = false;
    }
  }

  async function repairDiscovery() {
    els.repairBtn.disabled = true;
    els.receiverStatus.textContent = 'Reparando descubrimiento… acepta la ventana de permiso de Windows si aparece.';
    try {
      const res = await fetch('/api/receiver/repair-discovery', {method:'POST'});
      renderReceiver(await res.json());
    } catch (error) {
      els.receiverStatus.textContent = `No se pudo reparar: ${error.message}`;
      els.receiverStatus.classList.add('error');
    } finally {
      els.repairBtn.disabled = false;
    }
  }

  async function showDiagnostics() {
    els.diagOut.textContent = 'Consultando…';
    try {
      const d = await (await fetch('/api/receiver/diagnostics')).json();
      els.diagOut.textContent =
        `Bonjour: ${d.bonjour}\nRed: ${d.red}\nIPs del PC: ${d.ips.join(', ')}\n` +
        `Procesos:\n${d.procesos.join('\n') || '(ninguno)'}\n` +
        `Puertos en escucha:\n${d.puertos.join('\n') || '(ninguno)'}\n` +
        `Argumentos: ${(d.argumentos||[]).join(' | ') || '(ninguno)'}\nArchivos: ${(d.archivos||[]).join(', ')}\nEventos: ${(d.eventos||[]).join(' | ') || '(ninguno)'}\nRegistro: ${d.registro || '(vacío)'}`;
    } catch (error) { els.diagOut.textContent = `Error: ${error.message}`; }
  }
  els.receiverBtn.addEventListener('click',activateReceiver);
  els.diagBtn.addEventListener('click',showDiagnostics);
  els.repairBtn.addEventListener('click',repairDiscovery);
  els.closeAirServerBtn.addEventListener('click',closeAirServerAndStart);

  let autoCaptureTimer = null;
  let autoFrameBusy = false;
  async function refreshAutoFrame() {
    if (autoFrameBusy) return;
    autoFrameBusy = true;
    try {
      const res = await fetch('/api/frame', {cache:'no-store'});
      if (!res.ok) throw new Error((await res.json()).error || 'Sin captura');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const old = els.image.src;
      els.image.onload = () => { if (old.startsWith('blob:')) URL.revokeObjectURL(old); updateQuality(); };
      els.image.src = url;
      els.stage.classList.add('has-image');
      els.stage.classList.remove('has-video');
    } catch (error) {
      log(`Captura automática: ${error.message}`);
    } finally { autoFrameBusy = false; }
  }
  function toggleAutoCapture() {
    const btn = $('autoCaptureBtn');
    if (autoCaptureTimer) {
      clearInterval(autoCaptureTimer); autoCaptureTimer = null;
      btn.textContent = 'Captura automática del receptor';
      return;
    }
    refreshAutoFrame();
    autoCaptureTimer = setInterval(refreshAutoFrame, 300);
    btn.textContent = 'Detener captura automática';
    log('Captura automática activa: puedes tapar la ventana del receptor, no hace falta verla.');
  }
  $('shareBtn').addEventListener('click',shareScreen);
  $('autoCaptureBtn').addEventListener('click',toggleAutoCapture);
  $('imageInput').addEventListener('change',e=>loadImage(e.target.files[0]));
  $('analyzeBtn').addEventListener('click',analyze);
  $('demoBtn').addEventListener('click',nextDemo);
  $('resetDraftBtn').addEventListener('click',resetDraft);
  $('learnBtn').addEventListener('click',learnPortraits);
  $('resetRoiBtn').addEventListener('click',()=>{rois=defaultRois();saveJson('draft-mlbb-rois',rois);renderRois();log('Recuadros restablecidos.');});
  $('clearTemplatesBtn').addEventListener('click',()=>{templates={};saveJson('draft-mlbb-templates',templates);updateTemplateInfo();log('Retratos aprendidos borrados.');});
  $('calibrateToggle').addEventListener('change',e=>els.stage.classList.toggle('calibrating',e.target.checked));
  $('autoAnalyze').addEventListener('change',e=>{
    clearInterval(autoTimer); autoTimer = null;
    if (e.target.checked) { autoTimer = setInterval(analyze,3000); log('Análisis automático activado cada 3 segundos.'); }
  });
  [els.modeSelect,els.phaseSelect,els.laneSelect,els.ownHeroSelect,els.banSelect,els.favoriteSelect].forEach(el=>el.addEventListener('change',()=>renderAll(false)));

  initControls();
  refreshReceiver();
})();
