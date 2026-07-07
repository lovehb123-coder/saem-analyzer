// =====================================================================
// SEM 나노입자 측정기 (웹 버전) - 순수 JS, 서버/설치 불필요
// =====================================================================

const canvas = document.getElementById('canvas');
const ctx = canvas.getContext('2d');
const hint = document.getElementById('hint');
const statusEl = document.getElementById('status');
const curmsgEl = document.getElementById('curmsg');
const manualScaleInput = document.getElementById('manualScale');
const particleListEl = document.getElementById('particleList');

let photoImg = null;        // Image 객체 (원본, 바 포함 전체)
let currentFileName = '';
let currentPhotoFile = null; // 원본 File 객체 (Cellpose API 전송용)
let W = 0, H = 0;
let grayData = null;        // Uint8ClampedArray, 길이 W*H (그레이스케일)
let barTop = 0;
let calibDebug = null;      // {tickSpanPx, tickXMin, tickXMax, tickY, value}
let nmPerPx = null;

let overlayCanvas = document.createElement('canvas'); // 입자 테두리만 그리는 투명 오프스크린 캔버스
let overlayCtx = null;
let overlayImageData = null;

let particles = [];   // {id, type:'auto'|'line', enabled, areaPx, nm, boundaryIdx:[pixel index...], p1, p2}
let particleById = {};
let nextId = 1;

let mode = 'view';     // 'view' | 'line' | 'calib'
let dragStart = null;

// ---------------------------------------------------------------
// 유틸
// ---------------------------------------------------------------
function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function percentile(sortedArr, p) {
  const idx = (p / 100) * (sortedArr.length - 1);
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  if (lo === hi) return sortedArr[lo];
  return sortedArr[lo] + (sortedArr[hi] - sortedArr[lo]) * (idx - lo);
}

function setStatus(t) { statusEl.textContent = t; }
function setCurMsg(t) { curmsgEl.textContent = t; }

function waitForPaint() {
  // 더블 requestAnimationFrame + 짧은 타임아웃으로 캔버스가 실제로 화면에
  // 그려질 시간을 확보한다 (그 직후 blocking 팝업을 띄우면 그림이 안 보일 수 있음)
  return new Promise(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 50)));
  });
}

// ---------------------------------------------------------------
// 1. 이미지 로드 -> 그레이스케일 배열
// ---------------------------------------------------------------
function loadImageFile(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = reject;
    img.src = url;
  });
}

function imageToGray(img, w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const cx = c.getContext('2d');
  cx.imageSmoothingEnabled = false;
  cx.drawImage(img, 0, 0, w, h);
  const id = cx.getImageData(0, 0, w, h);
  const gray = new Float64Array(w * h);
  for (let i = 0, p = 0; i < id.data.length; i += 4, p++) {
    gray[p] = 0.299 * id.data[i] + 0.587 * id.data[i + 1] + 0.114 * id.data[i + 2];
  }
  return gray;
}

// ---------------------------------------------------------------
// 2. 스케일바 눈금 자동 인식 (숫자는 OCR 없이 사람이 직접 입력)
// ---------------------------------------------------------------
function rowSlice(gray, y, w) {
  return gray.subarray(y * w, y * w + w);
}

function bgStd(rowArr) {
  const sorted = Float64Array.from(rowArr).sort();
  const n = Math.max(1, Math.floor(sorted.length * 0.8));
  let sum = 0;
  for (let i = 0; i < n; i++) sum += sorted[i];
  const mean = sum / n;
  let variance = 0;
  for (let i = 0; i < n; i++) variance += (sorted[i] - mean) ** 2;
  return Math.sqrt(variance / n);
}

function detectBarTop(gray, w, h) {
  const searchFrom = Math.floor(h * 0.90);
  const stds = [];
  for (let y = searchFrom; y < h; y++) stds.push(bgStd(rowSlice(gray, y, w)));
  const contentLevel = median(stds.slice(0, Math.max(1, Math.floor(stds.length / 3))));
  const thresh = Math.max(contentLevel * 0.6, 3.0);
  let run = 0, barTopRel = stds.length;
  for (let i = 0; i < stds.length; i++) {
    if (stds[i] < thresh) {
      run++;
      if (run >= 5) { barTopRel = i - 4; break; }
    } else run = 0;
  }
  return searchFrom + Math.max(barTopRel, 0);
}

function rowHasBright(gray, w, y, thresh) {
  const base = y * w;
  for (let x = 0; x < w; x++) if (gray[base + x] > thresh) return true;
  return false;
}

function brightRowBands(gray, w, h, barTopY) {
  const bands = [];
  let inG = false, start = 0;
  for (let y = barTopY; y < h; y++) {
    const bright = rowHasBright(gray, w, y, 200);
    if (bright && !inG) { start = y - barTopY; inG = true; }
    if (!bright && inG) { bands.push([start, (y - barTopY) - 1]); inG = false; }
  }
  if (inG) bands.push([start, (h - barTopY) - 1]);
  return bands;
}

function colHasBright(gray, w, y0, y1, x, thresh) {
  for (let y = y0; y <= y1; y++) if (gray[y * w + x] > thresh) return true;
  return false;
}

function brightColGroups(gray, w, y0, y1, thresh) {
  const groups = [];
  let inG = false, start = 0;
  for (let x = 0; x < w; x++) {
    const bright = colHasBright(gray, w, y0, y1, x, thresh);
    if (bright && !inG) { start = x; inG = true; }
    if (!bright && inG) { groups.push([start, x - 1]); inG = false; }
  }
  if (inG) groups.push([start, w - 1]);
  return groups;
}

function detectTicks(gray, w, h, barTopY) {
  const bands = brightRowBands(gray, w, h, barTopY);
  if (bands.length === 0) return null;
  bands.sort((a, b) => (a[1] - a[0]) - (b[1] - b[0]));
  const tickBand = bands[0];
  const y0 = barTopY + tickBand[0], y1 = barTopY + tickBand[1];
  const groups = brightColGroups(gray, w, y0, y1, 150);
  const tickGroups = groups.filter(g => (g[1] - g[0] + 1) <= 8);
  if (tickGroups.length < 3) return null;
  const centers = tickGroups.map(g => (g[0] + g[1]) / 2);
  const tickSpanPx = Math.max(...centers) - Math.min(...centers);
  if (tickSpanPx < 10) return null;
  const tickXMin = Math.min(...centers), tickXMax = Math.max(...centers);
  const tickY = barTopY + tickBand[0] + Math.floor((tickBand[1] - tickBand[0]) / 2);
  return { tickSpanPx, tickXMin, tickXMax, tickY };
}

function autoCalibrate(gray, w, h) {
  const bt = detectBarTop(gray, w, h);
  const ticks = detectTicks(gray, w, h, bt);
  return { barTop: bt, ticks };
}

// ---------------------------------------------------------------
// 3. 마스크 PNG -> 연결요소 라벨링 -> 입자 목록
// ---------------------------------------------------------------
function extractParticlesFromLabelSrc(labelSrc) {
  const visited = new Uint8Array(W * barTop);
  const outLabel = new Int32Array(W * H); // 최종 라벨(0=배경, 1..N=개별 입자)
  let nextLabel = 1;
  const newParticles = [];

  const qx = new Int32Array(W * barTop);
  const qy = new Int32Array(W * barTop);

  for (let y = 0; y < barTop; y++) {
    for (let x = 0; x < W; x++) {
      const idx = y * W + x;
      if (visited[idx] || labelSrc[idx] === 0) continue;
      const val = labelSrc[idx];
      // BFS로 같은 값의 연결영역 찾기
      let qHead = 0, qTail = 0;
      qx[qTail] = x; qy[qTail] = y; qTail++;
      visited[idx] = 1;
      let area = 0;
      const pixelIdxs = [];
      while (qHead < qTail) {
        const cx2 = qx[qHead], cy2 = qy[qHead]; qHead++;
        const cidx = cy2 * W + cx2;
        area++;
        pixelIdxs.push(cidx);
        const neighbors = [[cx2 - 1, cy2], [cx2 + 1, cy2], [cx2, cy2 - 1], [cx2, cy2 + 1]];
        for (const [nx, ny] of neighbors) {
          if (nx < 0 || nx >= W || ny < 0 || ny >= barTop) continue;
          const nidx = ny * W + nx;
          if (visited[nidx] || labelSrc[nidx] !== val) continue;
          visited[nidx] = 1;
          qx[qTail] = nx; qy[qTail] = ny; qTail++;
        }
      }
      if (area < 15) continue; // 너무 작은 노이즈 제외
      const lbl = nextLabel++;
      for (const pidx of pixelIdxs) outLabel[pidx] = lbl;
      const diameterPx = 2 * Math.sqrt(area / Math.PI);
      const diameterNm = nmPerPx ? diameterPx * nmPerPx : null;
      newParticles.push({
        id: 0, type: 'auto', enabled: true, areaPx: area, nm: diameterNm,
        _label: lbl, boundaryIdx: []
      });
    }
  }

  // 경계 픽셀 계산 (해당 라벨과 다른 값의 이웃이 있으면 경계)
  const particleByLabel = {};
  for (const p of newParticles) particleByLabel[p._label] = p;
  for (let y = 0; y < barTop; y++) {
    for (let x = 0; x < W; x++) {
      const idx = y * W + x;
      const lbl = outLabel[idx];
      if (lbl === 0) continue;
      let isBoundary = false;
      if (x === 0 || x === W - 1 || y === 0 || y === barTop - 1) isBoundary = true;
      else {
        if (outLabel[idx - 1] !== lbl || outLabel[idx + 1] !== lbl ||
            outLabel[idx - W] !== lbl || outLabel[idx + W] !== lbl) isBoundary = true;
      }
      if (isBoundary) particleByLabel[lbl].boundaryIdx.push(idx);
    }
  }

  // 최종 id 부여 및 등록
  for (const p of newParticles) {
    p.id = nextId++;
    particles.push(p);
    particleById[p.id] = p;
  }

  return outLabel;
}

function loadMaskAndExtractParticles(maskImg) {
  // 마스크를 원본과 동일한 W,H로 리샘플 (라벨값 보존 위해 nearest-neighbor)
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const cx = c.getContext('2d');
  cx.imageSmoothingEnabled = false;
  cx.drawImage(maskImg, 0, 0, W, H);
  const id = cx.getImageData(0, 0, W, H);
  const labelSrc = new Int32Array(W * H); // 원본 회색값(0~255), R채널 기준
  for (let i = 0, p = 0; i < id.data.length; i += 4, p++) {
    labelSrc[p] = id.data[i];
  }
  return extractParticlesFromLabelSrc(labelSrc);
}

let labelArrayGlobal = null; // 클릭 히트테스트용 (배경0, 1..N)

// ---------------------------------------------------------------
// 4. 렌더링
// ---------------------------------------------------------------
function rebuildOverlay() {
  overlayCanvas.width = W; overlayCanvas.height = H;
  overlayCtx = overlayCanvas.getContext('2d');
  overlayImageData = overlayCtx.createImageData(W, H);
  const data = overlayImageData.data;
  for (const p of particles) {
    if (p.type !== 'auto') continue;
    const [r, g, b] = p.enabled ? [255, 0, 0] : [120, 120, 120];
    for (const idx of p.boundaryIdx) {
      data[idx * 4] = r; data[idx * 4 + 1] = g; data[idx * 4 + 2] = b; data[idx * 4 + 3] = 255;
    }
  }
  overlayCtx.putImageData(overlayImageData, 0, 0);
}

function updateParticlePixels(p) {
  const data = overlayImageData.data;
  const [r, g, b] = p.enabled ? [255, 0, 0] : [120, 120, 120];
  for (const idx of p.boundaryIdx) {
    data[idx * 4] = r; data[idx * 4 + 1] = g; data[idx * 4 + 2] = b; data[idx * 4 + 3] = 255;
  }
  overlayCtx.putImageData(overlayImageData, 0, 0);
}

function render(tempLine) {
  if (!photoImg) return;
  canvas.width = W; canvas.height = H;
  ctx.clearRect(0, 0, W, H);
  ctx.drawImage(photoImg, 0, 0, W, H);
  if (overlayCtx) ctx.drawImage(overlayCanvas, 0, 0);

  // 수동 추가 선(초록)
  for (const p of particles) {
    if (p.type !== 'line') continue;
    ctx.strokeStyle = 'rgb(0,220,80)';
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(p.p1[0], p.p1[1]); ctx.lineTo(p.p2[0], p.p2[1]); ctx.stroke();
  }

  // 스케일 확인용 오버레이
  if (calibDebug) {
    ctx.strokeStyle = 'cyan'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(calibDebug.tickXMin, calibDebug.tickY);
    ctx.lineTo(calibDebug.tickXMax, calibDebug.tickY); ctx.stroke();
    let label;
    if (nmPerPx) label = `인식됨: ${calibDebug.value}nm (nm/px=${nmPerPx.toFixed(4)})`;
    else label = '⚠️ 스케일 값 미입력';
    ctx.font = '14px sans-serif';
    const ty = Math.max(14, calibDebug.tickY - 8);
    const tw = ctx.measureText(label).width;
    ctx.fillStyle = 'black';
    ctx.fillRect(calibDebug.tickXMin - 2, ty - 14, tw + 6, 18);
    ctx.fillStyle = 'cyan';
    ctx.fillText(label, calibDebug.tickXMin, ty);
  }

  if (tempLine) {
    ctx.strokeStyle = 'yellow'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(tempLine[0][0], tempLine[0][1]);
    ctx.lineTo(tempLine[1][0], tempLine[1][1]); ctx.stroke();
    if (nmPerPx) {
      const d = Math.hypot(tempLine[1][0] - tempLine[0][0], tempLine[1][1] - tempLine[0][1]);
      setCurMsg(`📏 ${(d * nmPerPx).toFixed(1)} nm`);
    }
  }
}

function updateParticleListUI() {
  const rows = particles
    .filter(p => p.type !== 'auto' || p.enabled)
    .map(p => {
      const icon = p.type === 'auto' ? '🔴' : '🟢';
      const warn = (p.nm && p.nm > 1000) ? ' ⚠️1um+' : '';
      return `<div>${icon} #${p.id}  ${p.nm ? p.nm.toFixed(1) : '--'} nm${warn}</div>`;
    });
  particleListEl.innerHTML = rows.join('');
}

function updateStats() {
  const valid = particles.filter(p => (p.type !== 'auto' || p.enabled) && p.nm != null);
  const sizes = valid.map(p => p.nm).sort((a, b) => a - b);
  const nExcluded = particles.filter(p => p.type === 'auto' && !p.enabled).length;
  const nManual = particles.filter(p => p.type !== 'auto').length;

  const set = (id, v) => document.getElementById(id).textContent = v;
  if (sizes.length === 0) {
    ['s_n','s_mean','s_sd','s_cv','s_min','s_max','s_d10','s_d50','s_d90'].forEach(id => set(id, '--'));
  } else {
    const n = sizes.length;
    const mean = sizes.reduce((a,b)=>a+b,0)/n;
    const sd = n>1 ? Math.sqrt(sizes.reduce((a,b)=>a+(b-mean)**2,0)/n) : 0;
    set('s_n', n+' 개');
    set('s_mean', mean.toFixed(1)+' nm');
    set('s_sd', n>1 ? sd.toFixed(1)+' nm' : '--');
    set('s_cv', (n>1 && mean>0) ? (sd/mean*100).toFixed(1)+' %' : '--');
    set('s_min', sizes[0].toFixed(1)+' nm');
    set('s_max', sizes[n-1].toFixed(1)+' nm');
    set('s_d10', percentile(sizes,10).toFixed(1)+' nm');
    set('s_d50', percentile(sizes,50).toFixed(1)+' nm');
    set('s_d90', percentile(sizes,90).toFixed(1)+' nm');
  }
  set('s_excluded', nExcluded+' 개');
  set('s_manual', nManual+' 개');
  updateParticleListUI();
}

// ---------------------------------------------------------------
// 5. 이벤트 핸들러
// ---------------------------------------------------------------
document.getElementById('btnPhoto').onclick = () => document.getElementById('filePhoto').click();
document.getElementById('fileMask').addEventListener('change', onMaskSelected);
document.getElementById('filePhoto').addEventListener('change', onPhotoSelected);
document.getElementById('btnMask').onclick = () => document.getElementById('fileMask').click();
document.getElementById('btnOpenCellpose').onclick = () => {
  window.open('https://www.cellpose.org', '_blank');
};
async function onPhotoSelected(e) {
  const file = e.target.files[0];
  if (!file) return;
  currentFileName = file.name;
  currentPhotoFile = file;
  setStatus('⏳ 눈금 자동 인식 중...');
  const img = await loadImageFile(file);
  photoImg = img;
  W = img.naturalWidth; H = img.naturalHeight;
  grayData = imageToGray(img, W, H);

  const calib = autoCalibrate(grayData, W, H);
  barTop = calib.barTop;
  particles = []; particleById = {}; nextId = 1;
  overlayCtx = null;

  hint.style.display = 'none';
  canvas.width = W; canvas.height = H;

  if (calib.ticks) {
    calibDebug = calib.ticks;
    render();
    await waitForPaint(); // 사진이 화면에 실제로 그려질 시간을 확보한 뒤 팝업을 띄운다
    const val = window.prompt(
      `사진 우측 하단 스케일바에 적힌 값(nm)을 입력해주세요.\n(눈금 자동 인식 완료: 폭 ${calib.ticks.tickSpanPx.toFixed(0)}px)`,
      '');
    const num = parseFloat(val);
    if (val && !isNaN(num) && num > 0) {
      nmPerPx = num / calib.ticks.tickSpanPx;
      calibDebug.value = num;
      setStatus(`✅ 스케일: ${num}nm 입력됨 (nm/px=${nmPerPx.toFixed(4)})  |  ② 이제 마스크 PNG를 열어주세요.`);
      document.getElementById('btnMask').disabled = false;
    } else {
      setStatus('⚠️ 스케일 값이 입력되지 않았어요 - [🔄 스케일 수동보정] 이용하세요.');
    }
  } else {
    calibDebug = null;
    setStatus('⚠️ 눈금 자동 인식 실패 - [🔄 스케일 수동보정] 이용하세요.');
    alert('스케일바 눈금을 자동으로 찾지 못했어요.\n입력창에 nm 값을 넣고 [🔄 스케일 수동보정]으로 스케일바를 드래그해주세요.');
  }
  render();
  updateStats();
}

async function onMaskSelected(e) {
  const file = e.target.files[0];
  if (!file) return;
  if (!nmPerPx) { alert('스케일이 아직 설정되지 않았어요.'); return; }
  setStatus('⏳ 마스크 분석 중...');
  const img = await loadImageFile(file);
  await new Promise(r => setTimeout(r, 10)); // UI 업데이트용 짧은 대기
  labelArrayGlobal = loadMaskAndExtractParticles(img);
  rebuildOverlay();
  setStatus(`✅ 마스크 로드 완료: 입자 ${particles.filter(p=>p.type==='auto').length}개 검출`);
  render();
  updateStats();
}

// 모드 버튼
const btnView = document.getElementById('btnView');
const btnLine = document.getElementById('btnLine');
const btnCalib = document.getElementById('btnCalib');
function refreshModeButtons() {
  btnView.className = mode === 'view' ? 'mode-active' : '';
  btnLine.className = mode === 'line' ? 'mode-active' : '';
}
btnView.onclick = () => { mode = 'view'; refreshModeButtons(); setCurMsg('빨간 입자를 클릭하면 꺼집니다.'); };
btnLine.onclick = () => { mode = 'line'; refreshModeButtons(); setCurMsg('놓친 입자 위를 드래그해서 지름을 추가하세요.'); };
btnCalib.onclick = () => {
  if (!photoImg) return;
  mode = 'calib';
  refreshModeButtons();
  setCurMsg('스케일바 위를 드래그하면 입력값(nm) 기준으로 재보정됩니다.');
};

function canvasCoords(e) {
  const rect = canvas.getBoundingClientRect();
  const scaleX = canvas.width / rect.width;
  const scaleY = canvas.height / rect.height;
  return [(e.clientX - rect.left) * scaleX, (e.clientY - rect.top) * scaleY];
}

canvas.addEventListener('mousedown', (e) => {
  if (!photoImg) return;
  const [x, y] = canvasCoords(e);
  if (mode === 'view') {
    toggleParticleAt(Math.floor(x), Math.floor(y));
  } else {
    dragStart = [x, y];
  }
});
canvas.addEventListener('mousemove', (e) => {
  if (!photoImg || !dragStart) return;
  const [x, y] = canvasCoords(e);
  render([dragStart, [x, y]]);
});
canvas.addEventListener('mouseup', (e) => {
  if (!photoImg || !dragStart) return;
  const [x, y] = canvasCoords(e);
  if (mode === 'line') finishLine(dragStart, [x, y]);
  else if (mode === 'calib') finishCalib(dragStart, [x, y]);
  dragStart = null;
  render();
});

function toggleParticleAt(x, y) {
  if (!labelArrayGlobal || y < 0 || y >= barTop || x < 0 || x >= W) return;
  const lbl = labelArrayGlobal[y * W + x];
  if (lbl === 0) return;
  const p = particles.find(pp => pp._label === lbl && pp.type === 'auto');
  if (!p) return;
  p.enabled = !p.enabled;
  updateParticlePixels(p);
  setCurMsg(`#${p.id} ${p.enabled ? '켜짐' : '꺼짐'}`);
  render();
  updateStats();
}

function finishLine(p1, p2) {
  const pxLen = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
  if (pxLen < 3) return;
  if (!nmPerPx) { alert('스케일이 아직 설정되지 않았어요.'); return; }
  const nm = pxLen * nmPerPx;
  const p = { id: nextId++, type: 'line', enabled: true, nm, p1, p2 };
  particles.push(p);
  updateStats();
}

function finishCalib(p1, p2) {
  const pxLen = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
  if (pxLen < 3) return;
  const val = parseFloat(manualScaleInput.value);
  if (!val || val <= 0) { alert('수동 스케일 입력값이 올바르지 않아요.'); return; }
  nmPerPx = val / pxLen;
  if (calibDebug) calibDebug.value = val;
  setStatus(`✅ 수동 보정 완료 (nm/px=${nmPerPx.toFixed(4)})`);
  mode = 'view'; refreshModeButtons();
  updateStats();
}

document.getElementById('btnUndo').onclick = () => {
  for (let i = particles.length - 1; i >= 0; i--) {
    if (particles[i].type !== 'auto') { particles.splice(i, 1); render(); updateStats(); return; }
  }
  alert('자동 검출 입자는 취소가 아니라 클릭해서 꺼주세요.');
};

// ---------------------------------------------------------------
// 6. 저장 (PNG / 엑셀)
// ---------------------------------------------------------------
const COL_BG = '#1a1a2e', COL_PANEL = '#0d1117', COL_BLUE = '#4fc3f7',
      COL_ORANGE = '#ff7043', COL_YELLOW = '#ffeb3b', COL_GREEN = '#a5d6a7',
      COL_TEXT = '#ffffff', COL_SUB = '#b0bec5', COL_AXIS = '#cfd8dc';

function getStatsSummary() {
  const valid = particles.filter(p => (p.type !== 'auto' || p.enabled) && p.nm != null);
  const sizes = valid.map(p => p.nm); // 원래 추가된 순서 유지 (막대그래프용)
  const sorted = [...sizes].sort((a, b) => a - b);
  const n = sorted.length;
  const mean = sorted.reduce((a, b) => a + b, 0) / n;
  const sd = n > 1 ? Math.sqrt(sorted.reduce((a, b) => a + (b - mean) ** 2, 0) / n) : 0;
  return {
    sizes, sorted, n, mean, sd,
    median: median(sorted),
    cv: mean > 0 ? sd / mean * 100 : 0,
    min: sorted[0], max: sorted[n - 1],
    d10: percentile(sorted, 10), d50: percentile(sorted, 50), d90: percentile(sorted, 90),
    nExcluded: particles.filter(p => p.type === 'auto' && !p.enabled).length,
    nManual: particles.filter(p => p.type !== 'auto').length,
  };
}

function drawPanelBg(rc, x, y, w, h) {
  rc.fillStyle = COL_PANEL;
  rc.fillRect(x, y, w, h);
}

function drawTitle(rc, text, cx, y) {
  rc.fillStyle = COL_TEXT;
  rc.font = 'bold 20px sans-serif';
  rc.textAlign = 'center';
  rc.fillText(text, cx, y);
  rc.textAlign = 'left';
}

// 히스토그램 + 정규분포 곡선
function drawHistogramPanel(rc, x, y, w, h, stat) {
  drawPanelBg(rc, x, y, w, h);
  drawTitle(rc, '입도 분포', x + w / 2, y + 26);
  const plotX = x + 55, plotY = y + 45, plotW = w - 80, plotH = h - 90;
  const xMax = Math.max(200, stat.mean + 3 * stat.sd);
  const nBins = Math.min(20, Math.max(6, Math.floor(stat.n / 3)));
  const binW = xMax / nBins;
  const bins = new Array(nBins).fill(0);
  for (const v of stat.sorted) {
    if (v >= xMax) continue;
    const bi = Math.min(nBins - 1, Math.floor(v / binW));
    bins[bi]++;
  }
  const density = bins.map(c => c / (stat.n * binW));
  const yMax = Math.max(...density) * 1.15;

  // 축
  rc.strokeStyle = COL_AXIS; rc.lineWidth = 1;
  rc.beginPath(); rc.moveTo(plotX, plotY); rc.lineTo(plotX, plotY + plotH); rc.lineTo(plotX + plotW, plotY + plotH); rc.stroke();

  // 막대
  rc.fillStyle = COL_BLUE;
  for (let i = 0; i < nBins; i++) {
    const bx = plotX + (i / nBins) * plotW;
    const bw = plotW / nBins - 1;
    const bh = (density[i] / yMax) * plotH;
    rc.fillRect(bx, plotY + plotH - bh, bw, bh);
  }

  // 정규분포 곡선
  rc.strokeStyle = COL_ORANGE; rc.lineWidth = 2.5; rc.beginPath();
  for (let i = 0; i <= 100; i++) {
    const xv = (i / 100) * xMax;
    const pdf = (1 / (stat.sd * Math.sqrt(2 * Math.PI))) * Math.exp(-0.5 * ((xv - stat.mean) / stat.sd) ** 2);
    const px = plotX + (xv / xMax) * plotW;
    const py = plotY + plotH - (pdf / yMax) * plotH;
    if (i === 0) rc.moveTo(px, py); else rc.lineTo(px, py);
  }
  rc.stroke();

  // 평균선
  const meanX = plotX + (stat.mean / xMax) * plotW;
  rc.strokeStyle = COL_YELLOW; rc.setLineDash([6, 4]); rc.lineWidth = 1.5;
  rc.beginPath(); rc.moveTo(meanX, plotY); rc.lineTo(meanX, plotY + plotH); rc.stroke();
  rc.setLineDash([]);

  // x축 눈금
  rc.fillStyle = COL_AXIS; rc.font = '12px sans-serif'; rc.textAlign = 'center';
  for (let v = 0; v <= xMax; v += Math.ceil(xMax / 8 / 25) * 25) {
    const px = plotX + (v / xMax) * plotW;
    rc.fillText(String(v), px, plotY + plotH + 18);
  }
  rc.textAlign = 'left';

  // 범례
  rc.fillStyle = '#2a2a4e'; rc.fillRect(x + w - 170, y + 40, 150, 46);
  rc.fillStyle = COL_ORANGE; rc.font = '12px sans-serif';
  rc.fillText(`mu=${stat.mean.toFixed(1)}nm`, x + w - 160, y + 58);
  rc.fillText(`sigma=${stat.sd.toFixed(1)}nm`, x + w - 160, y + 76);
}

// 누적분포(CDF)
function drawCdfPanel(rc, x, y, w, h, stat) {
  drawPanelBg(rc, x, y, w, h);
  drawTitle(rc, '누적 분포(CDF)', x + w / 2, y + 26);
  const plotX = x + 55, plotY = y + 45, plotW = w - 80, plotH = h - 90;
  const xMin = stat.sorted[0], xMax = stat.sorted[stat.n - 1];
  const xRange = Math.max(1, xMax - xMin);

  rc.strokeStyle = COL_AXIS; rc.lineWidth = 1;
  rc.beginPath(); rc.moveTo(plotX, plotY); rc.lineTo(plotX, plotY + plotH); rc.lineTo(plotX + plotW, plotY + plotH); rc.stroke();

  rc.strokeStyle = COL_GREEN; rc.lineWidth = 2.5; rc.beginPath();
  stat.sorted.forEach((v, i) => {
    const px = plotX + ((v - xMin) / xRange) * plotW;
    const py = plotY + plotH - ((i + 1) / stat.n * 100 / 100) * plotH;
    if (i === 0) rc.moveTo(px, py); else rc.lineTo(px, py);
  });
  rc.stroke();

  const marks = [['D10', stat.d10, '#ef9a9a'], ['D50', stat.d50, '#ffcc80'], ['D90', stat.d90, '#80cbc4']];
  rc.font = '12px sans-serif';
  for (const [lbl, v, col] of marks) {
    const px = plotX + ((v - xMin) / xRange) * plotW;
    rc.strokeStyle = col; rc.setLineDash([3, 3]); rc.lineWidth = 1.2;
    rc.beginPath(); rc.moveTo(px, plotY); rc.lineTo(px, plotY + plotH); rc.stroke();
    rc.setLineDash([]);
    rc.fillStyle = col; rc.fillText(`${lbl}=${v.toFixed(1)}nm`, px + 4, plotY + 20);
  }
  rc.fillStyle = COL_AXIS; rc.textAlign = 'center';
  for (let i = 0; i <= 4; i++) {
    const v = xMin + (xRange * i / 4);
    const px = plotX + (i / 4) * plotW;
    rc.fillText(v.toFixed(0), px, plotY + plotH + 18);
  }
  rc.textAlign = 'left';
}

// 박스플롯
function drawBoxPanel(rc, x, y, w, h, stat) {
  drawPanelBg(rc, x, y, w, h);
  drawTitle(rc, 'Box Plot', x + w / 2, y + 26);
  const plotX = x + 55, plotY = y + 45, plotW = w - 80, plotH = h - 90;
  const yMin = stat.min * 0.9, yMax = stat.max * 1.05;
  const yRange = yMax - yMin;
  const toY = v => plotY + plotH - ((v - yMin) / yRange) * plotH;

  rc.strokeStyle = COL_AXIS; rc.lineWidth = 1;
  rc.beginPath(); rc.moveTo(plotX, plotY); rc.lineTo(plotX, plotY + plotH); rc.lineTo(plotX + plotW, plotY + plotH); rc.stroke();

  const q1 = percentile(stat.sorted, 25), q3 = percentile(stat.sorted, 75);
  const iqr = q3 - q1;
  const loWhisk = Math.max(stat.min, q1 - 1.5 * iqr);
  const hiWhisk = Math.min(stat.max, q3 + 1.5 * iqr);
  const cx = plotX + plotW / 2, boxW = plotW * 0.3;

  // 점(개별 측정값) - 지터
  rc.fillStyle = 'rgba(144,202,249,0.6)';
  stat.sorted.forEach(v => {
    const jitter = (Math.random() - 0.5) * boxW * 0.8;
    rc.beginPath(); rc.arc(cx + jitter, toY(v), 3, 0, Math.PI * 2); rc.fill();
  });

  // 박스
  rc.fillStyle = COL_BLUE;
  rc.fillRect(cx - boxW / 2, toY(q3), boxW, toY(q1) - toY(q3));
  rc.strokeStyle = '#333'; rc.lineWidth = 1; rc.strokeRect(cx - boxW / 2, toY(q3), boxW, toY(q1) - toY(q3));

  // 중앙값 선
  rc.strokeStyle = COL_YELLOW; rc.lineWidth = 2.5;
  rc.beginPath(); rc.moveTo(cx - boxW / 2, toY(stat.median)); rc.lineTo(cx + boxW / 2, toY(stat.median)); rc.stroke();

  // 위스커
  rc.strokeStyle = COL_AXIS; rc.lineWidth = 1.2;
  rc.beginPath(); rc.moveTo(cx, toY(q3)); rc.lineTo(cx, toY(hiWhisk)); rc.stroke();
  rc.beginPath(); rc.moveTo(cx, toY(q1)); rc.lineTo(cx, toY(loWhisk)); rc.stroke();
  rc.beginPath(); rc.moveTo(cx - boxW / 4, toY(hiWhisk)); rc.lineTo(cx + boxW / 4, toY(hiWhisk)); rc.stroke();
  rc.beginPath(); rc.moveTo(cx - boxW / 4, toY(loWhisk)); rc.lineTo(cx + boxW / 4, toY(loWhisk)); rc.stroke();

  rc.fillStyle = COL_AXIS; rc.textAlign = 'center';
  rc.fillText('입자', cx, plotY + plotH + 20);
  rc.textAlign = 'left';

  // y축 눈금 숫자
  rc.fillStyle = COL_AXIS; rc.font = '12px sans-serif'; rc.textAlign = 'right';
  const yTickStep = niceStep(yRange / 6);
  for (let v = Math.ceil(yMin / yTickStep) * yTickStep; v <= yMax; v += yTickStep) {
    const py = toY(v);
    rc.fillText(v.toFixed(0), plotX - 8, py + 4);
    rc.strokeStyle = '#333'; rc.beginPath(); rc.moveTo(plotX - 3, py); rc.lineTo(plotX, py); rc.stroke();
  }
  rc.textAlign = 'left';
}

function niceStep(rough) {
  if (rough <= 0) return 1;
  const mag = Math.pow(10, Math.floor(Math.log10(rough)));
  const norm = rough / mag;
  let step;
  if (norm < 1.5) step = 1; else if (norm < 3) step = 2; else if (norm < 7) step = 5; else step = 10;
  return step * mag;
}

// 측정값 순서 막대그래프
function drawBarPanel(rc, x, y, w, h, stat) {
  drawPanelBg(rc, x, y, w, h);
  drawTitle(rc, '측정값 순서', x + w / 2, y + 26);
  const plotX = x + 55, plotY = y + 45, plotW = w - 80, plotH = h - 90;
  const yMax = stat.max * 1.1;

  rc.strokeStyle = COL_AXIS; rc.lineWidth = 1;
  rc.beginPath(); rc.moveTo(plotX, plotY); rc.lineTo(plotX, plotY + plotH); rc.lineTo(plotX + plotW, plotY + plotH); rc.stroke();

  rc.fillStyle = COL_BLUE;
  const bw = plotW / stat.n;
  stat.sizes.forEach((v, i) => {
    const bh = (v / yMax) * plotH;
    rc.fillRect(plotX + i * bw, plotY + plotH - bh, Math.max(1, bw - 0.5), bh);
  });

  const meanY = plotY + plotH - (stat.mean / yMax) * plotH;
  rc.strokeStyle = COL_YELLOW; rc.setLineDash([6, 4]); rc.lineWidth = 1.5;
  rc.beginPath(); rc.moveTo(plotX, meanY); rc.lineTo(plotX + plotW, meanY); rc.stroke();
  rc.setLineDash([]);
  rc.fillStyle = COL_YELLOW; rc.font = '12px sans-serif';
  rc.fillText(`평균 ${stat.mean.toFixed(1)}nm`, plotX + 6, meanY - 6);

  // y축 눈금 숫자
  rc.font = '12px sans-serif'; rc.textAlign = 'right'; rc.fillStyle = COL_AXIS;
  const yTickStep = niceStep(yMax / 6);
  for (let v = 0; v <= yMax; v += yTickStep) {
    const py = plotY + plotH - (v / yMax) * plotH;
    rc.fillText(v.toFixed(0), plotX - 8, py + 4);
  }
  // x축 눈금 숫자(측정 순번)
  rc.textAlign = 'center';
  const xTickStep = niceStep(stat.n / 6);
  for (let i = 0; i <= stat.n; i += xTickStep) {
    const px = plotX + (i / stat.n) * plotW;
    rc.fillText(String(i), px, plotY + plotH + 18);
  }
  rc.textAlign = 'left';
}

// 통계 요약 텍스트
function drawStatsPanel(rc, x, y, w, h, stat) {
  drawPanelBg(rc, x, y, w, h);
  let ty = y + 40;
  rc.fillStyle = COL_BLUE; rc.font = 'bold 20px sans-serif';
  rc.fillText('통계 요약', x + 20, ty); ty += 34;
  const rows = [
    ['측정 개수', `${stat.n} 개`], ['클릭제외', `${stat.nExcluded} 개`], ['수동추가', `${stat.nManual} 개`],
    ['', ''],
    ['평균', `${stat.mean.toFixed(1)} nm`], ['중앙값', `${stat.median.toFixed(1)} nm`],
    ['표준편차', `${stat.sd.toFixed(1)} nm`], ['CV', `${stat.cv.toFixed(1)} %`],
    ['D10', `${stat.d10.toFixed(1)} nm`], ['D50', `${stat.d50.toFixed(1)} nm`], ['D90', `${stat.d90.toFixed(1)} nm`],
  ];
  rc.font = '15px sans-serif';
  for (const [k, v] of rows) {
    if (!k && !v) { ty += 14; continue; }
    rc.fillStyle = COL_SUB; rc.fillText(k, x + 24, ty);
    rc.fillStyle = COL_TEXT; rc.font = 'bold 15px sans-serif';
    rc.fillText(v, x + 170, ty);
    rc.font = '15px sans-serif';
    ty += 28;
  }
}

function buildReportCanvas() {
  const stat = getStatsSummary();
  const RW = 2260, RH = 1290; // 리포트 전체 크기
  const rc0 = document.createElement('canvas');
  rc0.width = RW; rc0.height = RH;
  const rc = rc0.getContext('2d');
  rc.fillStyle = COL_BG; rc.fillRect(0, 0, RW, RH);

  rc.fillStyle = COL_TEXT; rc.font = 'bold 30px sans-serif'; rc.textAlign = 'center';
  rc.fillText(`SEM 입도 분석 | ${currentFileName || ''}`, RW / 2, 40);
  rc.textAlign = 'left';

  const marginTop = 60, gap = 20;
  const colW = (RW - gap * 4) / 3;
  const rowH = (RH - marginTop - gap * 3) / 2;

  // 패널1: 원본 이미지(측정결과)
  const p1x = gap, p1y = marginTop;
  drawPanelBg(rc, p1x, p1y, colW, rowH);
  drawTitle(rc, '검출 결과 (빨강=자동, 초록=수동)', p1x + colW / 2, p1y + 26);
  const imgAreaX = p1x + 10, imgAreaY = p1y + 40, imgAreaW = colW - 20, imgAreaH = rowH - 50;
  const scaleImg = Math.min(imgAreaW / W, imgAreaH / H);
  const dw = W * scaleImg, dh = H * scaleImg;
  rc.drawImage(canvas, imgAreaX + (imgAreaW - dw) / 2, imgAreaY + (imgAreaH - dh) / 2, dw, dh);

  drawHistogramPanel(rc, p1x + colW + gap, marginTop, colW, rowH, stat);
  drawCdfPanel(rc, p1x + 2 * (colW + gap), marginTop, colW, rowH, stat);
  drawBoxPanel(rc, gap, marginTop + rowH + gap, colW, rowH, stat);
  drawBarPanel(rc, gap + colW + gap, marginTop + rowH + gap, colW, rowH, stat);
  drawStatsPanel(rc, gap + 2 * (colW + gap), marginTop + rowH + gap, colW, rowH, stat);

  return rc0;
}

document.getElementById('btnSavePng').onclick = () => {
  if (!photoImg) return;
  const valid = particles.filter(p => (p.type !== 'auto' || p.enabled) && p.nm != null);
  if (valid.length < 3) { alert('유효한 측정값이 3개 이상 필요합니다.'); return; }
  render();
  const reportCanvas = buildReportCanvas();
  const link = document.createElement('a');
  link.download = 'sem_result.png';
  link.href = reportCanvas.toDataURL('image/png');
  link.click();
};

document.getElementById('btnSaveXlsx').onclick = () => {
  const valid = particles.filter(p => (p.type !== 'auto' || p.enabled) && p.nm != null);
  if (valid.length < 3) { alert('유효한 측정값이 3개 이상 필요합니다.'); return; }
  const sizes = valid.map(p => p.nm).sort((a, b) => a - b);

  const n = sizes.length;
  const mean = sizes.reduce((a,b)=>a+b,0)/n;
  const sd = Math.sqrt(sizes.reduce((a,b)=>a+(b-mean)**2,0)/n);

  const dataRows = [['No.', '입자 크기(nm)', '검출방식']];
  valid.forEach(p => dataRows.push([p.id, Number(p.nm.toFixed(2)), p.type === 'auto' ? '마스크자동' : '수동-선']));

  const statRows = [
    ['통계 요약', ''],
    ['평균(nm)', Number(mean.toFixed(2))],
    ['중앙값(nm)', Number(median(sizes).toFixed(2))],
    ['표준편차(nm)', Number(sd.toFixed(2))],
    ['CV(%)', Number((sd/mean*100).toFixed(2))],
    ['최솟값(nm)', Number(sizes[0].toFixed(2))],
    ['최댓값(nm)', Number(sizes[n-1].toFixed(2))],
    ['D10(nm)', Number(percentile(sizes,10).toFixed(2))],
    ['D50(nm)', Number(percentile(sizes,50).toFixed(2))],
    ['D90(nm)', Number(percentile(sizes,90).toFixed(2))],
    ['측정 개수', n],
    ['제외됨', particles.filter(p=>p.type==='auto'&&!p.enabled).length],
    ['수동추가', particles.filter(p=>p.type!=='auto').length],
  ];

  const wb = XLSX.utils.book_new();
  const ws1 = XLSX.utils.aoa_to_sheet(dataRows);
  const ws2 = XLSX.utils.aoa_to_sheet(statRows);
  XLSX.utils.book_append_sheet(wb, ws1, '입도 데이터');
  XLSX.utils.book_append_sheet(wb, ws2, '통계 요약');
  XLSX.writeFile(wb, 'sem_particle_data.xlsx');
};
