/* ============================================================
   WAiNK IT · Vehicle Scanner — app.js
   카메라/사진 → 비전 AI(Gemini·OpenAI) → 차종 결과 카드 + 도감
   팬메이드 프로토타입 (GTA6 WAiNK 오마주)
   ============================================================ */
(function () {
  'use strict';

  /* ── 상수 ────────────────────────────────────────────── */
  var LS_SETTINGS = 'waink.settings.v2';
  var LS_COLLECTION = 'waink.collection.v1';
  var MAX_COLLECTION = 60;
  var MAX_EDGE = 1280;
  var THUMB_EDGE = 420;
  /* 모델 1회 시도 한도. 실측 정상 응답은 2~8초, 무응답 모델은 영원히 안 오므로
     13초에서 끊고 다음 모델로 넘어간다(3개 시도 최대 39초). */
  var MODEL_TIMEOUT_MS = 13000;

  var MODELS = {
    /* 2026-11-28 실호출 테스트 결과(실제 차량 사진 1장):
       · gemini-3.8-flash → 5회 모두 실패. 2회는 503(과부하), 3회는 40초 동안 본문 0바이트(무응답 → 화면이 99%에서 멈춘 원인)
       · gemini-3.6-flash → 2.4~7.8초에 정상 응답, 차종 정확(제네시스 GV80 · 신뢰도 98%)
       · gemini-3.5-flash-lite → 1.8초에 정상 응답 (thinkingConfig는 400 오류라 보내지 않음)
       그래서 기본은 3.6-flash, 3.8-flash는 목록에만 남겨 둠(응답이 정상화되면 선택 가능) */
    gemini: ['gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.8-flash'],
    openai: ['gpt-4o-mini', 'gpt-4.1-mini', 'gpt-4o']
  };

  var PROVIDERS = {
    gemini: { label: 'Gemini', model: 'gemini-3.6-flash', hint: 'Google AI Studio에서 무료 키를 받을 수 있어요.' },
    openai: { label: 'OpenAI', model: 'gpt-4o-mini', hint: 'platform.openai.com에서 키를 발급해요. (유료 크레딧 필요)' }
  };

  /* 구세대 Gemini 모델명 → 최신 모델 자동 마이그레이션
     (이미 키를 저장해 둔 사용자가 새로고침만 해도 바로 고쳐지도록) */
  var LEGACY_GEMINI = {
    'gemini-2.5-flash': 'gemini-3.6-flash',
    'gemini-2.5-flash-lite': 'gemini-3.6-flash',
    'gemini-2.5-flash-image': 'gemini-3.6-flash',
    'gemini-2.5-pro': 'gemini-3.6-flash',
    'gemini-2.0-flash': 'gemini-3.6-flash',
    'gemini-2.0-flash-lite': 'gemini-3.6-flash',
    'gemini-1.5-flash': 'gemini-3.6-flash',
    'gemini-1.5-pro': 'gemini-3.6-flash'
  };
  var MIGRATED_MODEL = '';

  /* 2026-11-28 한 번만 실행하는 모델 교정: 응답이 멈춘 gemini-3.8-flash로 저장돼 있으면 3.6-flash로 바꿈.
     플래그를 남기므로, 나중에 사용자가 직접 3.8-flash를 고르면 그 선택은 유지된다. */
  var LS_MODEL_FIX = 'waink.modelfix.20261128';
  var STALLED_MODELS = { 'gemini-3.8-flash': 1 }; /* 현재 무응답이 확인된 모델 */

  /* 응답이 없던 모델을 기억해 두었다가 다음 스캔에서 먼저 시도하지 않음(무응답 12초를 다시 기다리지 않도록) */
  var LS_MODEL_DOWN = 'waink.modeldown.v1';
  function modelDownMap() {
    try { return JSON.parse(localStorage.getItem(LS_MODEL_DOWN) || '{}') || {}; } catch (e) { return {}; }
  }
  function markModelDown(name) {
    if (!name) return;
    try {
      var d = modelDownMap();
      d[name] = Date.now();
      localStorage.setItem(LS_MODEL_DOWN, JSON.stringify(d));
    } catch (e) { /* 저장 실패는 무시 */ }
  }
  function modelRecentlyDown(name) {
    var d = modelDownMap();
    var t = Number(d[name] || 0);
    return !!t && (Date.now() - t) < 20 * 60 * 1000; /* 20분간은 뒤로 미룸 */
  }
  function clearModelDown(name) {
    try {
      var d = modelDownMap();
      if (d[name]) { delete d[name]; localStorage.setItem(LS_MODEL_DOWN, JSON.stringify(d)); }
    } catch (e) { /* 무시 */ }
  }

  function migrateGeminiModel(name) {
    var m = str(name);
    if (!m) return '';
    if (LEGACY_GEMINI[m]) return LEGACY_GEMINI[m];
    if (/^gemini-(1|2)([.\-]|$)/.test(m)) return 'gemini-3.8-flash'; /* 1.x·2.x 계열은 모두 최신으로 */
    return m;
  }

  var PROMPT = [
    '당신은 자동차 식별 전문가입니다. 사진에 나온 자동차 중 가장 크게·중앙에 있는 차량 1대를 식별하세요.',
    '',
    '판단 근거: 전면 그릴 형태, 헤드램프·테일램프 디자인, 차체 실루엣과 비율, 필러와 창문 라인, 휠 디자인, 엠블럼, 번호판 형태(국가 추정용).',
    '',
    '규칙:',
    '- 사진에 차량이 없거나 알아볼 수 없으면 is_vehicle을 false로 하고 나머지 값은 비워 두세요.',
    '- 확신이 없으면 confidence를 낮추고(0~100), alternatives에 헷갈리는 차종을 최대 3개 적으세요.',
    '- 사람 얼굴, 번호판 글자, 촬영 위치 같은 개인정보는 결과에 쓰지 마세요.',
    '- 모든 텍스트 값은 자연스러운 한국어로 작성하세요.',
    '- 출력은 아래 형식의 JSON 객체 하나만. 설명, 인사말, 코드펜스 금지.',
    '',
    '{',
    '  "is_vehicle": true,',
    '  "maker": "제조사 (예: 현대, 기아, BMW)",',
    '  "model": "차종 (예: 아반떼)",',
    '  "generation": "세대명과 연식 범위 (예: CN7, 2020~현재)",',
    '  "year_range": "연식 범위 (예: 2020~2023)",',
    '  "body_class": "차급 (경차/소형/준중형/중형/대형 세단/SUV/쿠페/스포츠카/픽업/밴 중 하나)",',
    '  "confidence": 87,',
    '  "summary": "이 차로 판단한 이유와 특징 2~3문장",',
    '  "cues": ["그릴", "헤드램프", "실루엣"],',
    '  "tags": ["국산", "세단", "가솔린"],',
    '  "alternatives": [{"maker": "", "model": "", "generation": "", "reason": "왜 헷갈리는지 한 줄"}],',
    '  "fun_fact": "이 차에 대한 짧은 상식 한 줄"',
    '}'
  ].join('\n');

  /* ── 데모 데이터 (API 키 없이 체험용) ─────────────────── */
  var DEMO_CARS = [
    {
      maker: '현대', model: '아반떼', generation: 'CN7 · 2020~현재', year_range: '2020~현재',
      body_class: '준중형 세단', confidence: 94, shape: 'sedan',
      summary: '파라메트릭 주얼 그릴과 얇게 뻗은 헤드램프, 패스트백으로 떨어지는 루프라인이 7세대 아반떼의 표식이에요. 1.6 가솔린·LPG·하이브리드까지 같은 차체를 씁니다.',
      cues: ['파라메트릭 주얼 그릴', '가로형 헤드램프', '패스트백 루프'],
      tags: ['국산', '세단', '준중형'],
      alternatives: [
        { maker: '기아', model: 'K3', generation: 'BD · 2018~', reason: '헤드램프가 그릴과 이어지는 모양이 비슷해요.' },
        { maker: '혼다', model: '시빅', generation: '11세대 · 2021~', reason: '낮고 긴 세단 비율이 닮았어요.' }
      ],
      fun_fact: 'CN7은 출시 직후 국내 준중형 세단 판매 1위를 오래 지킨 모델이에요.'
    },
    {
      maker: '기아', model: '쏘렌토', generation: 'MQ4 · 2020~현재', year_range: '2020~현재',
      body_class: '중형 SUV', confidence: 91, shape: 'suv',
      summary: '세로로 긴 타이거 노즈 그릴과 직각에 가까운 보닛, 3열까지 넉넉한 박스형 실루엣이 4세대 쏘렌토의 특징이에요.',
      cues: ['세로형 그릴', '수직 테일램프', '박스형 루프'],
      tags: ['국산', 'SUV', '7인승'],
      alternatives: [
        { maker: '현대', model: '싼타페', generation: 'MX5 · 2023~', reason: '박스형 실루엣과 H자 램프가 헷갈려요.' },
        { maker: '기아', model: '카니발', generation: 'KA4 · 2020~', reason: '같은 회사 패밀리룩을 공유해요.' }
      ],
      fun_fact: '쏘렌토는 2020년 4세대부터 3열 SUV로 완전히 자리 잡았어요.'
    },
    {
      maker: '테슬라', model: '모델 3', generation: '하이랜드 · 2023~현재', year_range: '2023~현재',
      body_class: '중형 세단', confidence: 89, shape: 'sedan',
      summary: '그릴이 거의 없는 매끈한 앞코와 얇은 LED 헤드램프, 유리 지붕으로 이어지는 낮은 루프가 테슬라 모델 3의 인상이에요. 2023년 페이스리프트(하이랜드)는 램프가 더 날카로워졌습니다.',
      cues: ['그릴 없는 앞코', '얇은 LED 램프', '유리 루프'],
      tags: ['전기', '세단', '수입'],
      alternatives: [
        { maker: '테슬라', model: '모델 Y', generation: '2020~', reason: '앞모습이 거의 같고 뒤가 더 높아요.' },
        { maker: '현대', model: '아이오닉 6', generation: 'CE1 · 2022~', reason: '매끈한 전기 세단 실루엣이 비슷해요.' }
      ],
      fun_fact: '모델 3는 전 세계에서 가장 많이 팔린 전기차 중 하나예요.'
    },
    {
      maker: '제네시스', model: 'G80', generation: 'RG3 · 2020~현재', year_range: '2020~현재',
      body_class: '대형 세단', confidence: 88, shape: 'sedan',
      summary: '두 줄로 나뉜 쿼드 램프와 거대한 크레스트 그릴, 낮게 깔린 후륜구동 세단 비율이 3세대 G80의 표식이에요.',
      cues: ['두 줄 쿼드 램프', '크레스트 그릴', '롱 노즈 비율'],
      tags: ['국산', '세단', '프리미엄'],
      alternatives: [
        { maker: '제네시스', model: 'G90', generation: 'RS4 · 2022~', reason: '쿼드 램프가 같고 차체가 더 커요.' },
        { maker: 'BMW', model: '5시리즈', generation: 'G30 · 2016~', reason: '후륜 세단 실루엣이 닮았어요.' }
      ],
      fun_fact: 'G80의 두 줄 램프는 제네시스가 브랜드로 독립한 뒤 만든 시그니처 디자인이에요.'
    },
    {
      maker: 'BMW', model: '5시리즈', generation: 'G60 · 2023~현재', year_range: '2023~현재',
      body_class: '대형 세단', confidence: 85, shape: 'sedan',
      summary: '키드니 그릴이 세로로 커지고 헤드램프가 얇게 갈라진 8세대 5시리즈예요. 옆면의 낮은 벨트라인과 후륜구동 비율이 BMW 특유의 인상을 만듭니다.',
      cues: ['세로로 큰 키드니 그릴', '얇은 헤드램프', '낮은 벨트라인'],
      tags: ['수입', '세단', '프리미엄'],
      alternatives: [
        { maker: 'BMW', model: '7시리즈', generation: 'G70 · 2022~', reason: '얇은 램프와 큰 그릴이 같은 패밀리룩이에요.' },
        { maker: '메르세데스-벤츠', model: 'E클래스', generation: 'W214 · 2023~', reason: '크기와 세그먼트가 같아요.' }
      ],
      fun_fact: 'G60 5시리즈는 처음으로 순수 전기 i5를 함께 내놓은 세대예요.'
    },
    {
      maker: '메르세데스-벤츠', model: 'E클래스', generation: 'W214 · 2024~현재', year_range: '2024~현재',
      body_class: '대형 세단', confidence: 84, shape: 'sedan',
      summary: '삼각별을 닮은 그릴 패턴과 물결처럼 이어지는 헤드램프, 매끈한 3박스 세단 라인이 11세대 E클래스의 특징이에요.',
      cues: ['별 패턴 그릴', '물결형 헤드램프', '3박스 실루엣'],
      tags: ['수입', '세단', '프리미엄'],
      alternatives: [
        { maker: '메르세데스-벤츠', model: 'C클래스', generation: 'W206 · 2021~', reason: '패밀리룩이 같고 차체가 작아요.' },
        { maker: '아우디', model: 'A6', generation: 'C8 · 2018~', reason: '같은 세그먼트의 독일 세단이에요.' }
      ],
      fun_fact: 'E클래스는 벤츠 역사상 가장 많이 팔린 모델 계열이에요.'
    },
    {
      maker: '현대', model: '캐스퍼', generation: 'AX1 · 2021~현재', year_range: '2021~현재',
      body_class: '경차 SUV', confidence: 90, shape: 'boxy',
      summary: '동그란 원형 헤드램프 두 개와 각진 박스형 차체, 짧은 오버행이 캐스퍼의 귀여운 인상을 만들어요.',
      cues: ['원형 헤드램프', '박스형 차체', '짧은 오버행'],
      tags: ['국산', '경차', '도심형'],
      alternatives: [
        { maker: '기아', model: '모닝', generation: 'JA · 2017~', reason: '같은 경차지만 캐스퍼가 더 각졌어요.' },
        { maker: '스즈키', model: '짐니', generation: '4세대 · 2018~', reason: '박스형 오프로더 느낌이 비슷해요.' }
      ],
      fun_fact: '캐스퍼는 현대가 만든 첫 경차 SUV예요.'
    },
    {
      maker: '포르쉐', model: '911', generation: '992 · 2019~현재', year_range: '2019~현재',
      body_class: '스포츠카', confidence: 93, shape: 'coupe',
      summary: '둥근 헤드램프와 앞으로 낮게 떨어지는 보닛, 뒤로 흐르는 패스트백 루프가 911의 60년 된 실루엣이에요.',
      cues: ['원형 헤드램프', '패스트백 루프', '넓은 리어 펜더'],
      tags: ['수입', '스포츠카', '쿠페'],
      alternatives: [
        { maker: '포르쉐', model: '카이맨', generation: '718 · 2016~', reason: '미드십 쿠페라 뒤 비율이 조금 달라요.' },
        { maker: '아우디', model: 'R8', generation: '4S · 2015~', reason: '낮고 넓은 스포츠카 비율이 비슷해요.' }
      ],
      fun_fact: '911은 1963년부터 지금까지 같은 실루엣을 지켜 온 모델이에요.'
    },
    {
      maker: '랜드로버', model: '디펜더', generation: 'L663 · 2020~현재', year_range: '2020~현재',
      body_class: '대형 SUV', confidence: 87, shape: 'suv',
      summary: '직각으로 떨어지는 앞코와 사각 헤드램프, 옆면에 붙은 사다리와 스페어타이어가 디펜더만의 오프로더 인상을 만들어요.',
      cues: ['직각 앞코', '사각 헤드램프', '외장 스페어타이어'],
      tags: ['수입', 'SUV', '오프로더'],
      alternatives: [
        { maker: '지프', model: '랭글러', generation: 'JL · 2018~', reason: '박스형 오프로더 실루엣이 닮았어요.' },
        { maker: '메르세데스-벤츠', model: 'G클래스', generation: 'W463 · 2018~', reason: '각진 차체와 램프 배치가 비슷해요.' }
      ],
      fun_fact: '신형 디펜더는 옛 디펜더의 각진 인상만 남기고 차체를 완전히 새로 설계했어요.'
    },
    {
      maker: 'KG모빌리티', model: '토레스', generation: '2022~현재', year_range: '2022~현재',
      body_class: '중형 SUV', confidence: 86, shape: 'suv',
      summary: '두꺼운 크롬 라인이 그릴과 헤드램프를 가로지르고, 각진 휠 아치와 넓은 어깨선이 토레스의 존재감을 만들어요.',
      cues: ['가로 크롬 라인', '각진 휠 아치', '넓은 어깨선'],
      tags: ['국산', 'SUV', '중형'],
      alternatives: [
        { maker: 'KG모빌리티', model: '티볼리', generation: '2015~', reason: '같은 브랜드의 SUV 패밀리룩이에요.' },
        { maker: '현대', model: '투싼', generation: 'NX4 · 2020~', reason: '각진 SUV 비율이 비슷해요.' }
      ],
      fun_fact: '토레스는 KG모빌리티가 사명을 바꾼 뒤 처음 내놓은 신차예요.'
    }
  ];

  /* ── 유틸 ────────────────────────────────────────────── */
  function $(id) { return document.getElementById(id); }
  function on(el, ev, fn) { if (el) el.addEventListener(ev, fn); }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function str(v) { return typeof v === 'string' ? v.trim() : (typeof v === 'number' ? String(v) : ''); }
  function arr(v) { return Array.isArray(v) ? v : []; }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function clamp(n, a, b) { return Math.max(a, Math.min(b, n)); }

  function AppError(code, message, detail) {
    this.name = 'AppError';
    this.code = code;
    this.message = message;
    this.detail = detail || '';
  }
  AppError.prototype = Object.create(Error.prototype);
  AppError.prototype.constructor = AppError;

  /* ── 저장소 ──────────────────────────────────────────── */
  function loadSettings() {
    var base = {
      provider: 'gemini',
      keys: { gemini: '', openai: '' },
      models: { gemini: PROVIDERS.gemini.model, openai: PROVIDERS.openai.model },
      sound: true,
      demo: false
    };
    try {
      var raw = localStorage.getItem(LS_SETTINGS);
      if (!raw) return base;
      var s = JSON.parse(raw);
      if (s.provider === 'openai' || s.provider === 'gemini') base.provider = s.provider;
      if (s.keys && typeof s.keys === 'object') {
        base.keys.gemini = typeof s.keys.gemini === 'string' ? s.keys.gemini : '';
        base.keys.openai = typeof s.keys.openai === 'string' ? s.keys.openai : '';
      }
      if (s.models && typeof s.models === 'object') {
        var storedGemini = str(s.models.gemini);
        var fixedGemini = migrateGeminiModel(storedGemini);
        if (fixedGemini) base.models.gemini = fixedGemini;
        /* 한 번만: 무응답 중인 모델로 저장돼 있으면 동작하는 모델로 교체 */
        var fixDone = false;
        try { fixDone = localStorage.getItem(LS_MODEL_FIX) === 'done'; } catch (e3) { fixDone = true; }
        if (!fixDone) {
          try { localStorage.setItem(LS_MODEL_FIX, 'done'); } catch (e4) { /* 무시 */ }
          if (STALLED_MODELS[base.models.gemini]) {
            base.models.gemini = PROVIDERS.gemini.model;
            fixedGemini = base.models.gemini;
            MIGRATED_MODEL = base.models.gemini;
          }
        }
        if (str(s.models.openai)) base.models.openai = str(s.models.openai);
        /* 저장된 모델명이 구세대면 localStorage도 바로 새 이름으로 덮어씀 */
        if (storedGemini && fixedGemini && fixedGemini !== storedGemini) {
          MIGRATED_MODEL = fixedGemini;
          s.models.gemini = fixedGemini;
          try { localStorage.setItem(LS_SETTINGS, JSON.stringify(s)); } catch (e2) { /* 저장 실패는 무시 */ }
        }
      }
      base.sound = s.sound !== false;
      base.demo = s.demo === true;
    } catch (e) { /* 손상된 설정은 기본값으로 */ }
    return base;
  }

  function persistSettings() {
    try {
      localStorage.setItem(LS_SETTINGS, JSON.stringify(state.settings));
      return true;
    } catch (e) {
      toast('설정을 저장하지 못했어요. 저장 공간이 가득 찼을 수 있어요.');
      return false;
    }
  }

  function loadCollection() {
    try {
      var raw = localStorage.getItem(LS_COLLECTION);
      var list = raw ? JSON.parse(raw) : [];
      return Array.isArray(list) ? list : [];
    } catch (e) { return []; }
  }

  function persistCollection(list) {
    var attempt = list.slice();
    for (var i = 0; i < 12; i++) {
      try {
        localStorage.setItem(LS_COLLECTION, JSON.stringify(attempt));
        return attempt;
      } catch (e) {
        attempt.pop(); /* 공간이 부족하면 오래된 항목부터 버림 */
      }
    }
    return attempt;
  }

  /* ── 사운드 (Web Audio) ──────────────────────────────── */
  var sound = { ctx: null, muted: false };

  function audioCtx() {
    if (sound.muted) return null;
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try {
      if (!sound.ctx) sound.ctx = new AC();
      if (sound.ctx.state === 'suspended') sound.ctx.resume();
      return sound.ctx;
    } catch (e) { return null; }
  }

  function tone(freq, dur, type, peak, delay, slideTo) {
    var ctx = audioCtx();
    if (!ctx) return;
    var t0 = ctx.currentTime + (delay || 0);
    var osc = ctx.createOscillator();
    var gain = ctx.createGain();
    osc.type = type || 'sine';
    osc.frequency.setValueAtTime(freq, t0);
    if (slideTo) osc.frequency.exponentialRampToValueAtTime(slideTo, t0 + dur);
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(peak || 0.05, t0 + 0.014);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(t0);
    osc.stop(t0 + dur + 0.03);
  }

  var sfx = {
    tap: function () { tone(1500, 0.05, 'square', 0.022, 0); },
    scan: function () {
      tone(180, 1.25, 'sawtooth', 0.05, 0, 1180);
      tone(660, 0.1, 'square', 0.02, 0.18);
      tone(880, 0.09, 'square', 0.02, 0.52);
      tone(1180, 0.09, 'square', 0.02, 0.86);
      tone(1480, 0.11, 'square', 0.022, 1.18);
    },
    success: function () {
      tone(1046, 0.14, 'sine', 0.07, 0);
      tone(1568, 0.26, 'sine', 0.06, 0.11);
      tone(2093, 0.3, 'sine', 0.03, 0.2);
    },
    error: function () {
      tone(240, 0.18, 'sawtooth', 0.05, 0, 140);
      tone(160, 0.26, 'sawtooth', 0.045, 0.16);
    },
    shutter: function () {
      tone(2200, 0.03, 'square', 0.03, 0);
      tone(900, 0.06, 'square', 0.02, 0.035);
    }
  };

  /* ── 상태 ────────────────────────────────────────────── */
  var state = {
    settings: loadSettings(),
    stream: null,
    cameraOn: false,
    facing: 'environment',
    frame: null,        /* 스캔 대상 이미지 dataURL */
    source: 'camera',   /* camera | photo | demo */
    image: null,        /* 결과 카드에 보여줄 이미지 */
    result: null,
    saved: false,
    busy: false,
    firstHintShown: false
  };

  var dom = {};

  /* ── DOM 준비 ────────────────────────────────────────── */
  function cacheDom() {
    dom.app = $('app');
    dom.stage = $('stage');
    dom.video = $('video');
    dom.snapshot = $('snapshot');
    dom.placeholder = $('placeholder');
    dom.phDesc = $('phDesc');
    dom.btnStartCam = $('btnStartCam');
    dom.btnPickFromPlaceholder = $('btnPickFromPlaceholder');
    dom.btnScan = $('btnScan');
    dom.btnGallery = $('btnGallery');
    dom.btnFlip = $('btnFlip');
    dom.btnSound = $('btnSound');
    dom.btnCollection = $('btnCollection');
    dom.btnSettings = $('btnSettings');
    dom.btnDemo = $('btnDemo');
    dom.demoLabel = $('demoLabel');
    dom.colCount = $('colCount');
    dom.chipMode = $('chipMode');
    dom.chipProvider = $('chipProvider');
    dom.hudMeta = $('hudMeta');
    dom.scanStatus = $('scanStatus');
    dom.scanText = $('scanText');
    dom.scanBar = $('scanBar');
    dom.flash = $('flash');
    dom.hint = $('hint');
    dom.fileInput = $('fileInput');
    dom.resultSheet = $('resultSheet');
    dom.resultBody = $('resultBody');
    dom.settingsModal = $('settingsModal');
    dom.collectionModal = $('collectionModal');
    dom.collectionGrid = $('collectionGrid');
    dom.collectionCount = $('collectionCount');
    dom.colEmpty = $('colEmpty');
    dom.toast = $('toast');
    /* 설정 */
    dom.keyInput = $('keyInput');
    dom.modelInput = $('modelInput');
    dom.modelList = $('modelList');
    dom.demoToggle = $('demoToggle');
    dom.keyNote = $('keyNote');
    dom.provGemini = $('provGemini');
    dom.provOpenAI = $('provOpenAI');
    dom.btnEye = $('btnEye');
  }

  /* ── UI 상태 ─────────────────────────────────────────── */
  function setHint(text, isError) {
    if (!dom.hint) return;
    dom.hint.textContent = text || '';
    dom.hint.classList.toggle('is-error', !!isError);
  }

  function setChipMode(label, live) {
    if (!dom.chipMode) return;
    dom.chipMode.innerHTML = '<em></em>' + esc(label);
    dom.chipMode.classList.toggle('is-live', !!live);
  }

  function updateProviderChip() {
    if (!dom.chipProvider) return;
    var hasKey = !!activeKey();
    var label;
    if (state.settings.demo) label = 'DEMO';
    else if (!hasKey) label = 'DEMO';
    else label = PROVIDERS[state.settings.provider].label.toUpperCase() + ' AI';
    dom.chipProvider.textContent = label;
    dom.chipProvider.style.borderColor = (state.settings.demo || !hasKey)
      ? 'rgba(255,176,32,.4)' : 'rgba(0,212,255,.28)';
    dom.chipProvider.style.color = (state.settings.demo || !hasKey) ? '#FFD08A' : '#BFE9FF';

    if (dom.demoLabel) {
      dom.demoLabel.textContent = hasKey ? '데모 결과로 체험하기' : 'API 키 없이 데모로 스캔';
    }
  }

  function activeKey() {
    var p = state.settings.provider;
    return str(state.settings.keys[p]);
  }

  function updateSoundButton() {
    if (!dom.btnSound) return;
    var off = sound.muted;
    dom.btnSound.classList.toggle('is-off', off);
    dom.btnSound.setAttribute('aria-pressed', off ? 'false' : 'true');
    dom.btnSound.setAttribute('aria-label', off ? '효과음 켜기' : '효과음 끄기');
  }

  function toast(msg) {
    if (!dom.toast) return;
    dom.toast.textContent = msg;
    dom.toast.hidden = false;
    /* 강제 리플로우 후 show */
    void dom.toast.offsetWidth;
    dom.toast.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () {
      dom.toast.classList.remove('show');
      setTimeout(function () { dom.toast.hidden = true; }, 260);
    }, 2600);
  }

  function buzz(pattern) {
    if (navigator.vibrate) { try { navigator.vibrate(pattern); } catch (e) { /* 무시 */ } }
  }

  /* ── 카메라 ──────────────────────────────────────────── */
  function cameraSupported() {
    return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  }

  function stopCamera() {
    if (state.stream) {
      state.stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) { /* 무시 */ } });
    }
    state.stream = null;
    state.cameraOn = false;
    if (dom.video) {
      try { dom.video.pause(); } catch (e) { /* 무시 */ }
      dom.video.srcObject = null;
    }
    if (dom.stage) {
      dom.stage.classList.remove('cam-on');
      if (!dom.snapshot || dom.snapshot.hidden) dom.stage.classList.remove('video-mode');
    }
  }

  async function startCamera(facing) {
    if (!cameraSupported()) {
      setHint('이 브라우저에서는 카메라를 쓸 수 없어요. HTTPS 주소이거나 localhost여야 해요.', true);
      toast('카메라를 열 수 없어요 · 사진 업로드를 써 주세요');
      return false;
    }
    stopCamera();
    var wantFace = facing === 'user' ? 'user' : 'environment';
    var constraints = {
      audio: false,
      video: {
        facingMode: { ideal: wantFace },
        width: { ideal: 1920 },
        height: { ideal: 1080 }
      }
    };
    try {
      var stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia(constraints);
      } catch (firstErr) {
        /* 후면 카메라가 없거나 제약이 안 맞으면 기본 카메라로 재시도 */
        if (firstErr && (firstErr.name === 'OverconstrainedError' || firstErr.name === 'NotFoundError')) {
          stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: true });
        } else {
          throw firstErr;
        }
      }
      state.stream = stream;
      state.cameraOn = true;
      state.facing = wantFace;
      dom.video.setAttribute('playsinline', '');
      dom.video.muted = true;
      dom.video.srcObject = stream;
      try { await dom.video.play(); } catch (e) { /* 일부 브라우저는 자동재생 무시 */ }
      dom.stage.classList.add('cam-on', 'video-mode');
      dom.snapshot.hidden = true;
      setChipMode(wantFace === 'user' ? 'LIVE · FRONT' : 'LIVE · REAR', true);
      setHint('차량을 프레임 가운데에 맞추고 WAiNK IT를 누르세요.');
      return true;
    } catch (err) {
      state.cameraOn = false;
      var name = err && err.name ? err.name : '';
      var msg = '카메라를 열지 못했어요.';
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        msg = '카메라 권한이 거부됐어요. 브라우저 주소창 설정에서 카메라를 허용해 주세요.';
      } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        msg = '사용할 수 있는 카메라를 찾지 못했어요. 사진 업로드로 스캔해 보세요.';
      } else if (name === 'NotReadableError' || name === 'TrackStartError') {
        msg = '다른 앱이 카메라를 쓰고 있어요. 그 앱을 닫고 다시 시도해 주세요.';
      } else if (!cameraSupported()) {
        msg = 'HTTPS 주소에서만 카메라를 쓸 수 있어요.';
      }
      setHint(msg, true);
      toast(msg);
      return false;
    }
  }

  async function flipCamera() {
    sfx.tap();
    if (!state.cameraOn) {
      await startCamera(state.facing === 'user' ? 'environment' : 'user');
      return;
    }
    await startCamera(state.facing === 'user' ? 'environment' : 'user');
  }

  /* ── 이미지 처리 ─────────────────────────────────────── */
  function shrink(source, sw, sh, maxEdge, quality) {
    var scale = Math.min(1, maxEdge / Math.max(sw || 1, sh || 1));
    var w = Math.max(1, Math.round((sw || 1) * scale));
    var h = Math.max(1, Math.round((sh || 1) * scale));
    var c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    var ctx = c.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, w, h);
    return c.toDataURL('image/jpeg', quality);
  }

  function captureFromVideo() {
    var v = dom.video;
    if (!v || !v.videoWidth || !v.videoHeight) return null;
    return shrink(v, v.videoWidth, v.videoHeight, MAX_EDGE, 0.86);
  }

  function loadImage(src) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(new AppError('BAD_IMAGE', '이미지를 읽지 못했어요.')); };
      img.src = src;
    });
  }

  function readFileAsDataURL(file) {
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onload = function () { resolve(String(fr.result)); };
      fr.onerror = function () { reject(new AppError('READ_FAIL', '파일을 읽지 못했어요.')); };
      fr.readAsDataURL(file);
    });
  }

  async function showSnapshot(dataUrl) {
    try {
      var img = await loadImage(dataUrl);
      var c = dom.snapshot;
      var scale = Math.min(1, MAX_EDGE / Math.max(img.naturalWidth, img.naturalHeight));
      c.width = Math.round(img.naturalWidth * scale);
      c.height = Math.round(img.naturalHeight * scale);
      var ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0, c.width, c.height);
      c.hidden = false;
      dom.stage.classList.add('video-mode');
    } catch (e) { /* 스냅샷 실패는 치명적이지 않음 */ }
  }

  /* ── 파일 선택 ───────────────────────────────────────── */
  async function handleFile(file) {
    if (!file) return;
    if (!/^image\//.test(file.type)) {
      toast('이미지 파일만 올릴 수 있어요.');
      return;
    }
    if (file.size > 30 * 1024 * 1024) {
      toast('30MB 이하 사진을 골라 주세요.');
      return;
    }
    try {
      var dataUrl = await readFileAsDataURL(file);
      var img = await loadImage(dataUrl);
      var shot = shrink(img, img.naturalWidth, img.naturalHeight, MAX_EDGE, 0.86);
      state.frame = shot;
      state.source = 'photo';
      await showSnapshot(shot);
      setChipMode('PHOTO', false);
      setHint('사진을 불러왔어요. 가운데 WAiNK IT를 눌러 스캔하세요.');
      sfx.shutter();
      buzz(10);
    } catch (e) {
      toast('사진을 열지 못했어요. 다른 사진으로 시도해 주세요.');
    }
  }

  /* ── 스캔 연출 ───────────────────────────────────────── */
  var SCAN_STEPS = [
    { at: 0, text: '차량 윤곽을 분석하는 중…' },
    { at: 0.28, text: '그릴·헤드램프 패턴을 대조하는 중…' },
    { at: 0.55, text: 'WAiNK 데이터베이스에서 찾는 중…' },
    { at: 0.78, text: '세대와 트림을 추정하는 중…' }
  ];

  /* 진행 바가 끝까지 찬 뒤(AI 응답 대기)에 보여 줄 문구 — 경과 초를 함께 표시 */
  var SCAN_WAIT_TEXTS = [
    'AI가 차량을 정밀 분석 중…',
    'AI가 사진 속 단서를 정리하는 중…',
    '거의 다 됐어요. 결과를 정리하는 중…'
  ];

  var scanUI = null;
  function scanNote(text) {
    if (scanUI && scanUI.note) scanUI.note(text);
  }

  function startScanUI(duration) {
    dom.stage.classList.add('is-scanning');
    dom.scanStatus.hidden = false;
    dom.scanBar.style.width = '4%';
    dom.scanText.textContent = SCAN_STEPS[0].text;
    var t0 = Date.now();
    var note = '';
    var stopped = false;

    function paint() {
      if (stopped) return;
      var elapsed = (Date.now() - t0) / 1000;
      var p = clamp((elapsed * 1000) / duration, 0, 1);
      dom.scanBar.style.width = Math.round(4 + p * 96) + '%';
      dom.scanBar.classList.toggle('is-waiting', p >= 1);

      var text;
      if (p >= 1) {
        /* 2초 연출이 끝난 뒤: 멈춘 것처럼 보이지 않게 문구가 바뀌고 경과 초가 올라감 */
        var idx = elapsed < 12 ? 0 : (elapsed < 24 ? 1 : 2);
        text = (note || SCAN_WAIT_TEXTS[idx]) + ' ' + Math.floor(elapsed) + '초';
      } else {
        text = SCAN_STEPS[0].text;
        for (var i = 0; i < SCAN_STEPS.length; i++) {
          if (p >= SCAN_STEPS[i].at) text = SCAN_STEPS[i].text;
        }
      }
      if (dom.scanText.textContent !== text) dom.scanText.textContent = text;
    }

    /* rAF는 백그라운드에서 멈출 수 있어 경과 초는 setInterval로 갱신 */
    var timer = setInterval(paint, 120);
    paint();

    return {
      note: function (text) { note = str(text) || ''; },
      stop: function () {
        stopped = true;
        clearInterval(timer);
        dom.scanBar.classList.remove('is-waiting');
        dom.scanBar.style.width = '100%';
        dom.scanStatus.hidden = true;
        dom.stage.classList.remove('is-scanning');
        dom.scanBar.style.width = '0%';
      }
    };
  }

  /* ── 스캔 실행 ───────────────────────────────────────── */
  async function handleScan(forceDemo) {
    if (state.busy) return;

    var useDemo = !!forceDemo || state.settings.demo || !activeKey();

    /* 1) 스캔할 이미지 확보 (데모는 사진이 없어도 진행) */
    if (!state.frame) {
      if (useDemo) {
        if (state.cameraOn) {
          var demoShot = captureFromVideo();
          if (demoShot) {
            state.frame = demoShot;
            state.source = 'camera';
            await showSnapshot(demoShot);
          }
        }
      } else if (!state.cameraOn) {
        var ok = await startCamera(state.facing);
        if (!ok) return;
        setHint('카메라가 켜졌어요. 차량을 맞춘 뒤 WAiNK IT를 한 번 더 눌러 주세요.');
        return;
      } else {
        var shot = captureFromVideo();
        if (!shot) {
          toast('카메라 화면이 아직 준비되지 않았어요. 잠시 후 다시 시도해 주세요.');
          return;
        }
        state.frame = shot;
        state.source = 'camera';
        await showSnapshot(shot);
        dom.flash.classList.remove('fire');
        void dom.flash.offsetWidth;
        dom.flash.classList.add('fire');
        sfx.shutter();
      }
    }

    if (useDemo && !forceDemo && !state.settings.demo && !state.firstHintShown) {
      state.firstHintShown = true;
      toast('API 키가 없어 데모 결과로 보여드려요 · 설정에서 키를 넣으면 실제 AI가 분석해요');
    }

    state.busy = true;
    state.result = null;
    state.saved = false;
    dom.btnScan.disabled = true;
    dom.btnGallery.disabled = true;
    setHint('스캔 중… 차량을 찾고 있어요.');

    var duration = useDemo ? 2300 : 2000;
    scanUI = startScanUI(duration);
    sfx.scan();
    if (navigator.vibrate) buzz([8, 30, 8]);

    var result = null;
    var failure = null;

    try {
      var work = useDemo
        ? sleep(duration - 150).then(function () { return demoTarget(); })
        : analyzeImage(state.frame);
      var pair = await Promise.all([work, sleep(duration)]);
      result = pair[0];
    } catch (e) {
      failure = e;
      await sleep(Math.max(0, duration - 300));
    }

    if (scanUI) { scanUI.stop(); scanUI = null; }
    state.busy = false;
    dom.btnScan.disabled = false;
    dom.btnGallery.disabled = false;

    if (failure) {
      sfx.error();
      openErrorSheet(failure);
      return;
    }

    state.result = result;
    state.source = useDemo ? 'demo' : (state.source === 'photo' ? 'photo' : 'camera');
    state.image = state.frame || demoArt(result);

    if (!result.isVehicle) {
      openNotVehicleSheet();
      return;
    }

    sfx.success();
    buzz([12, 40, 18]);
    renderResultSheet(result, state.image);
  }

  function demoTarget() {
    var pick = DEMO_CARS[Math.floor(Math.random() * DEMO_CARS.length)];
    var copy = JSON.parse(JSON.stringify(pick));
    copy.isVehicle = true;
    copy.demo = true;
    copy.funFact = copy.fun_fact || '';
    copy.bodyClass = copy.body_class;
    copy.yearRange = copy.year_range;
    return copy;
  }

  /* ── AI 호출 ─────────────────────────────────────────── */
  async function analyzeImage(dataUrl) {
    var provider = state.settings.provider;
    var key = activeKey();
    if (!key) throw new AppError('NO_KEY', 'API 키가 등록되어 있지 않아요. 설정에서 키를 넣거나 데모 모드로 스캔해 주세요.');
    if (provider === 'openai') return normalizeResult(await callOpenAI(dataUrl, key));

    /* 한 모델이 무응답·과부하면 다음 모델로 자동 재시도 (Gemini 3.8-flash 무응답 대응) */
    var chain = geminiChain();
    var tried = [];
    var lastErr = null;
    for (var i = 0; i < chain.length; i++) {
      var model = chain[i];
      if (i > 0) scanNote('AI 응답이 없어 다른 모델로 다시 시도하는 중…');
      try {
        var raw = await callGemini(dataUrl, key, model);
        clearModelDown(model);
        if (i > 0) {
          /* 자동 복구: 다음부터는 응답이 오는 모델로 바로 호출되게 저장.
             단 lite 계열은 '마지막 수단'이라 기본값으로 박아 두지 않음(다음 스캔에서 다시 상위 모델부터 시도) */
          var isLite = /lite/.test(model);
          if (!isLite) {
            state.settings.models.gemini = model;
            persistSettings();
          }
          MIGRATED_MODEL = '';
          toast(isLite
            ? '응답이 없어 ' + model + '로 분석했어요'
            : model + '로 자동 전환했어요 · 이제 스캔이 바로 됩니다');
        }
        return normalizeResult(raw);
      } catch (e) {
        lastErr = e;
        var code = (e && e.code) || 'UNKNOWN';
        tried.push(model + ':' + code);
        if (!RECOVERABLE[code]) break; /* 키 오류·잘못된 요청은 다른 모델도 같으므로 중단 */
        markModelDown(model);
      }
    }
    if (lastErr && tried.length) {
      lastErr.detail = (lastErr.detail ? lastErr.detail + ' · ' : '') + '시도: ' + tried.join(' → ');
    }
    throw lastErr || new AppError('UNKNOWN', 'AI 요청이 실패했어요. 잠시 후 다시 시도해 주세요.');
  }

  /* 재시도할 가치가 있는 실패(모델 무응답·과부하·한도) */
  var RECOVERABLE = {
    TIMEOUT: 1, NETWORK: 1, EMPTY: 1,
    HTTP_500: 1, HTTP_502: 1, HTTP_503: 1, HTTP_504: 1, HTTP_429: 1
  };

  function geminiChain() {
    var primary = migrateGeminiModel(str(state.settings.models.gemini)) || PROVIDERS.gemini.model;
    var chain = [primary];
    arr(MODELS.gemini).forEach(function (m) {
      if (m && chain.indexOf(m) < 0) chain.push(m);
    });
    /* 최근 무응답이었던 모델은 뒤로 미룸 */
    chain.sort(function (a, b) {
      var da = modelRecentlyDown(a) ? 1 : 0;
      var db = modelRecentlyDown(b) ? 1 : 0;
      return da - db;
    });
    return chain.slice(0, 3);
  }

  function splitDataUrl(dataUrl) {
    var m = /^data:([^;,]+);base64,(.+)$/.exec(String(dataUrl || ''));
    if (!m) throw new AppError('BAD_IMAGE', '이미지 형식을 인식하지 못했어요.');
    return { mime: m[1], base64: m[2] };
  }

  async function fetchJson(url, options, timeoutMs) {
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, timeoutMs);
    options.signal = controller.signal;
    try {
      var res = await fetch(url, options);
      var text = await res.text();
      var json = null;
      try { json = text ? JSON.parse(text) : null; } catch (e) { json = null; }
      return { res: res, json: json, text: text };
    } catch (e) {
      if (e && (e.name === 'AbortError' || e.code === 20)) {
        throw new AppError('TIMEOUT', 'AI가 ' + Math.round(timeoutMs / 1000) + '초 안에 응답하지 않았어요. 다른 모델로 다시 시도합니다.', 'no response in ' + timeoutMs + 'ms');
      }
      throw new AppError('NETWORK', '네트워크 오류로 AI에 연결하지 못했어요. 인터넷 연결을 확인해 주세요.', String(e && e.message ? e.message : e));
    } finally {
      clearTimeout(timer);
    }
  }

  function apiError(provider, status, json, rawText) {
    var detail = '';
    if (json && json.error) {
      detail = str(json.error.message) || str(json.error.status) || '';
    } else if (rawText) {
      detail = String(rawText).slice(0, 200);
    }
    var msg;
    if (status === 400) msg = '요청이 거부됐어요. 모델 이름이나 이미지 형식을 확인해 주세요.';
    else if (status === 401 || status === 403) msg = 'API 키가 올바르지 않거나 권한이 없어요. 설정에서 키를 다시 확인해 주세요.';
    else if (status === 404) msg = '모델을 찾지 못했어요. 설정에서 모델 이름을 확인해 주세요.';
    else if (status === 429) msg = '요청 한도(쿼터)를 넘었어요. 잠시 후 다시 시도해 주세요.';
    else if (status >= 500) msg = 'AI 서버가 잠시 불안정해요. 조금 뒤에 다시 시도해 주세요.';
    else msg = 'AI 요청이 실패했어요 (HTTP ' + status + ').';
    return new AppError('HTTP_' + status, msg, detail);
  }

  async function callGemini(dataUrl, key, modelName) {
    var model = str(modelName) || str(state.settings.models.gemini) || PROVIDERS.gemini.model;
    var data = splitDataUrl(dataUrl);
    var gc = {
      /* Gemini 3 계열은 temperature·topP·topK를 무시(향후 400 오류)하므로 보내지 않음 */
      maxOutputTokens: 2048,
      responseMimeType: 'application/json'
    };
    /* 사고(thinking) 토큰은 응답을 수십 초 늦추는 주범이라 끔.
       lite·live·tts 계열은 thinkingConfig 자체를 받지 않아(400) 넣지 않는다. */
    if (!/(lite|live|tts|image)/.test(model)) gc.thinkingConfig = { thinkingBudget: 0 };
    var body = {
      contents: [{
        role: 'user',
        parts: [
          { text: PROMPT },
          { inline_data: { mime_type: data.mime, data: data.base64 } }
        ]
      }],
      generationConfig: gc
    };
    var url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
      encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(key);
    var out = await fetchJson(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }, MODEL_TIMEOUT_MS);

    if (!out.res.ok) throw apiError('gemini', out.res.status, out.json, out.text);
    var json = out.json || {};
    var cand = json.candidates && json.candidates[0];
    if (cand && cand.finishReason && cand.finishReason !== 'STOP' && !(cand.content && cand.content.parts)) {
      throw new AppError('BLOCKED', 'AI가 이 사진의 분석을 거부했어요. 다른 사진으로 시도해 주세요.', 'finishReason: ' + cand.finishReason);
    }
    var text = '';
    if (cand && cand.content && Array.isArray(cand.content.parts)) {
      /* 3.x 모델은 사고(thought) 파트가 섞여 오므로 결과 텍스트만 이어 붙임 */
      text = cand.content.parts
        .filter(function (p) { return p && !p.thought; })
        .map(function (p) { return p.text || ''; })
        .join('');
    }
    if (!text) {
      throw new AppError('EMPTY', 'AI가 결과를 비워서 보냈어요. 다시 시도해 주세요.',
        'finishReason: ' + ((cand && cand.finishReason) || 'UNKNOWN') + ' / ' + JSON.stringify(json).slice(0, 180));
    }
    return parseModelJson(text);
  }

  async function callOpenAI(dataUrl, key) {
    var model = str(state.settings.models.openai) || PROVIDERS.openai.model;
    var body = {
      model: model,
      temperature: 0.15,
      max_tokens: 900,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: '너는 사진 속 차량을 식별하는 전문가다. 설명 없이 JSON만 출력한다.' },
        {
          role: 'user',
          content: [
            { type: 'text', text: PROMPT },
            { type: 'image_url', image_url: { url: dataUrl, detail: 'auto' } }
          ]
        }
      ]
    };
    var out = await fetchJson('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + key
      },
      body: JSON.stringify(body)
    }, 45000);

    if (!out.res.ok) throw apiError('openai', out.res.status, out.json, out.text);
    var json = out.json || {};
    var choice = json.choices && json.choices[0];
    var text = choice && choice.message && choice.message.content ? String(choice.message.content) : '';
    if (!text) throw new AppError('EMPTY', 'AI가 결과를 비워서 보냈어요. 다시 시도해 주세요.');
    return parseModelJson(text);
  }

  function parseModelJson(text) {
    var t = String(text || '').trim();
    t = t.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
    var start = t.indexOf('{');
    var end = t.lastIndexOf('}');
    if (start >= 0 && end > start) t = t.slice(start, end + 1);
    try {
      return JSON.parse(t);
    } catch (e) {
      var fixed = t
        .replace(/[\u201C\u201D]/g, '"')
        .replace(/[\u2018\u2019]/g, "'")
        .replace(/,\s*([}\]])/g, '$1');
      try {
        return JSON.parse(fixed);
      } catch (e2) {
        throw new AppError('BAD_JSON', 'AI 응답을 이해하지 못했어요. 다시 한 번 스캔해 주세요.', t.slice(0, 240));
      }
    }
  }

  function normalizeResult(raw) {
    var r = (raw && typeof raw === 'object') ? raw : {};
    if (!r.model && !r.vehicle && r.result && typeof r.result === 'object') r = r.result;
    if (!r.model && r.vehicle && typeof r.vehicle === 'object') r = Object.assign({}, r, r.vehicle);

    var conf = Number(r.confidence);
    if (!isFinite(conf)) conf = 50;
    if (conf > 0 && conf <= 1) conf = conf * 100;
    conf = clamp(Math.round(conf), 0, 100);

    var alts = arr(r.alternatives).slice(0, 3).map(function (a) {
      if (typeof a === 'string') return { maker: '', model: a, generation: '', reason: '' };
      if (!a || typeof a !== 'object') return null;
      return {
        maker: str(a.maker || a.brand),
        model: str(a.model || a.name),
        generation: str(a.generation || a.year_range),
        reason: str(a.reason || a.why)
      };
    }).filter(function (a) { return a && (a.model || a.maker); });

    var isVehicle = r.is_vehicle !== false && r.isVehicle !== false;
    var maker = str(r.maker || r.manufacturer || r.brand);
    var model = str(r.model || r.name);
    if (!model && !maker) isVehicle = false;

    return {
      isVehicle: isVehicle,
      maker: maker || '제조사 미상',
      model: model || '차종 미상',
      generation: str(r.generation || r.trim || ''),
      yearRange: str(r.year_range || r.yearRange || ''),
      bodyClass: str(r.body_class || r.bodyClass || r.vehicle_class || r.class || ''),
      confidence: conf,
      summary: str(r.summary || r.description || r.notes || ''),
      cues: arr(r.cues).map(str).filter(Boolean).slice(0, 5),
      tags: arr(r.tags).map(str).filter(Boolean).slice(0, 5),
      alternatives: alts,
      funFact: str(r.fun_fact || r.funFact || ''),
      demo: false
    };
  }

  /* ── 데모 아트 (사진 없이 데모 스캔할 때) ────────────── */
  function demoArt(car) {
    var w = 720, h = 480;
    var c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    var ctx = c.getContext('2d');

    var bg = ctx.createLinearGradient(0, 0, w, h);
    bg.addColorStop(0, '#131b2c');
    bg.addColorStop(0.55, '#0a1019');
    bg.addColorStop(1, '#070a11');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    var glow = ctx.createRadialGradient(w * 0.5, h * 0.56, 12, w * 0.5, h * 0.56, w * 0.6);
    glow.addColorStop(0, 'rgba(255,62,157,0.30)');
    glow.addColorStop(0.5, 'rgba(0,212,255,0.10)');
    glow.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, w, h);

    /* 바닥 그리드 */
    ctx.strokeStyle = 'rgba(0,212,255,0.16)';
    ctx.lineWidth = 1;
    for (var i = 0; i <= 14; i++) {
      var y = h * 0.72 + i * i * 0.9;
      if (y > h) break;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }
    for (var j = -8; j <= 8; j++) {
      ctx.beginPath();
      ctx.moveTo(w / 2 + j * 22, h * 0.72);
      ctx.lineTo(w / 2 + j * 78, h);
      ctx.stroke();
    }

    /* 차량 실루엣 */
    var shape = car && car.shape ? car.shape : 'sedan';
    var bw = w * 0.70;
    var x0 = (w - bw) / 2;
    var baseY = h * 0.775;
    var H = h * 0.30;
    var roofRear = 0.30, roofFront = 0.64, roofH = 0.94;
    if (shape === 'suv') { H = h * 0.35; roofRear = 0.25; roofFront = 0.77; roofH = 1.0; }
    else if (shape === 'boxy') { H = h * 0.33; roofRear = 0.20; roofFront = 0.84; roofH = 1.0; }
    else if (shape === 'coupe') { H = h * 0.27; roofRear = 0.33; roofFront = 0.60; roofH = 0.88; }

    var paint = ctx.createLinearGradient(x0, baseY - H, x0 + bw, baseY);
    paint.addColorStop(0, 'rgba(255,62,157,0.92)');
    paint.addColorStop(0.5, 'rgba(168,85,247,0.82)');
    paint.addColorStop(1, 'rgba(0,212,255,0.92)');

    /* 바닥 그림자 */
    ctx.beginPath();
    ctx.ellipse(w / 2, baseY + h * 0.014, bw * 0.52, h * 0.022, 0, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    ctx.fill();

    /* 차체 */
    var roofY = baseY - H * roofH;
    ctx.beginPath();
    ctx.moveTo(x0 + bw * 0.02, baseY);
    ctx.quadraticCurveTo(x0 - bw * 0.01, baseY - H * 0.18, x0 + bw * 0.04, baseY - H * 0.34);
    ctx.quadraticCurveTo(x0 + bw * 0.08, baseY - H * 0.46, x0 + bw * 0.17, baseY - H * 0.48);
    ctx.lineTo(x0 + bw * roofRear, roofY);
    ctx.lineTo(x0 + bw * roofFront, roofY);
    ctx.lineTo(x0 + bw * 0.80, baseY - H * 0.52);
    ctx.quadraticCurveTo(x0 + bw * 0.93, baseY - H * 0.47, x0 + bw * 0.97, baseY - H * 0.30);
    ctx.quadraticCurveTo(x0 + bw, baseY - H * 0.18, x0 + bw * 0.98, baseY);
    ctx.closePath();
    ctx.fillStyle = paint;
    ctx.fill();

    /* 유리 */
    var beltY = baseY - H * 0.56;
    ctx.beginPath();
    ctx.moveTo(x0 + bw * (roofRear + 0.035), beltY);
    ctx.lineTo(x0 + bw * (roofRear + 0.06), roofY + H * 0.09);
    ctx.lineTo(x0 + bw * (roofFront - 0.055), roofY + H * 0.09);
    ctx.lineTo(x0 + bw * (roofFront - 0.02), beltY);
    ctx.closePath();
    ctx.fillStyle = 'rgba(5,10,18,0.82)';
    ctx.fill();

    /* B필러 */
    var midX = x0 + bw * (roofRear + roofFront) / 2;
    ctx.beginPath();
    ctx.moveTo(midX, roofY + H * 0.09);
    ctx.lineTo(midX + bw * 0.012, beltY);
    ctx.strokeStyle = 'rgba(0,212,255,0.35)';
    ctx.lineWidth = 2;
    ctx.stroke();

    /* 바퀴 */
    var wheelR = H * 0.19;
    var wheelY = baseY - wheelR * 0.55;
    [x0 + bw * 0.19, x0 + bw * 0.83].forEach(function (wx) {
      ctx.beginPath();
      ctx.arc(wx, wheelY, wheelR, 0, Math.PI * 2);
      ctx.fillStyle = '#05080e';
      ctx.fill();
      ctx.beginPath();
      ctx.arc(wx, wheelY, wheelR * 0.55, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(0,212,255,0.85)';
      ctx.lineWidth = 2;
      ctx.stroke();
    });

    /* 스캔 브래킷 */
    ctx.strokeStyle = 'rgba(0,212,255,0.75)';
    ctx.lineWidth = 2;
    var m = 26, len = 34;
    [[m, m, 1, 1], [w - m, m, -1, 1], [m, h - m, 1, -1], [w - m, h - m, -1, -1]].forEach(function (p) {
      ctx.beginPath();
      ctx.moveTo(p[0], p[1] + len * p[3]);
      ctx.lineTo(p[0], p[1]);
      ctx.lineTo(p[0] + len * p[2], p[1]);
      ctx.stroke();
    });

    /* 라벨 (오른쪽 위 구석 · 카드 배지와 겹치지 않게) */
    ctx.fillStyle = 'rgba(0,212,255,0.72)';
    ctx.font = '600 13px "SF Mono", ui-monospace, monospace';
    ctx.textAlign = 'right';
    ctx.fillText('WAiNK IT · DEMO TARGET', w - 36, 42);

    return c.toDataURL('image/jpeg', 0.82);
  }


  /* ── 결과 렌더 ───────────────────────────────────────── */
  function confClass(c) { return c >= 80 ? 'high' : (c >= 55 ? 'mid' : 'low'); }

  function renderResultSheet(r, image) {
    var conf = r.confidence;
    var tags = (r.tags || []).map(function (t) {
      var pink = /국산|수입|전기|프리미엄/.test(t);
      return '<span class="pill ' + (pink ? 'pink' : 'plain') + '">' + esc(t) + '</span>';
    }).join('');

    var sub = [r.generation || r.yearRange, r.bodyClass].filter(Boolean).join(' · ');

    var cues = (r.cues && r.cues.length)
      ? '<div class="res-block"><h3 class="block-title">판별 포인트</h3><div class="cue-row">' +
        r.cues.map(function (c) { return '<span class="cue">' + esc(c) + '</span>'; }).join('') +
        '</div></div>'
      : '';

    var alts = (r.alternatives && r.alternatives.length)
      ? '<div class="res-block"><h3 class="block-title">비슷한 후보</h3><div class="alt-list">' +
        r.alternatives.map(function (a, i) {
          var name = [a.maker, a.model].filter(Boolean).join(' ') || '알 수 없음';
          var gen = a.generation ? ' <span style="color:#5A6B80;font-weight:600">' + esc(a.generation) + '</span>' : '';
          return '<div class="alt"><span class="rank">' + (i + 1) + '</span><div class="alt-body">' +
            '<div class="alt-name">' + esc(name) + gen + '</div>' +
            (a.reason ? '<div class="alt-reason">' + esc(a.reason) + '</div>' : '') +
            '</div></div>';
        }).join('') +
        '</div></div>'
      : '';

    var fun = r.funFact
      ? '<div class="funfact"><b>알고 있나요?</b>' + esc(r.funFact) + '</div>'
      : '';

    var note = r.demo
      ? '데모 모드 결과예요. 설정에서 Gemini·OpenAI API 키를 넣으면 실제 사진을 분석해요.'
      : 'AI가 사진만 보고 추정한 결과예요. 실제 차량과 다를 수 있으니 참고용으로 봐 주세요.';

    dom.resultBody.innerHTML =
      '<div class="res-hero">' +
        '<img src="' + esc(image) + '" alt="스캔한 차량" />' +
        '<span class="res-badge"><i></i>SCAN COMPLETE</span>' +
      '</div>' +
      '<div class="res-main">' +
        '<div class="res-eyebrow">' + esc(r.maker) + '</div>' +
        '<div class="res-title-row">' +
          '<h2 class="res-title" id="resultTitle">' + esc(r.model) +
            (sub ? '<small>' + esc(sub) + '</small>' : '') +
          '</h2>' +
          '<div class="conf ' + confClass(conf) + '" style="--p:' + conf + '">' +
            '<span><b>' + conf + '</b><i>MATCH</i></span>' +
          '</div>' +
        '</div>' +
        (tags ? '<div class="res-meta">' + tags + '</div>' : '') +
        (r.summary ? '<p class="res-summary">' + esc(r.summary) + '</p>' : '') +
        cues + alts + fun +
        '<p class="res-note">' + esc(note) + '</p>' +
        '<div class="res-actions">' +
          '<button type="button" class="btn btn-primary" id="resSave">도감에 저장</button>' +
          '<button type="button" class="btn btn-ghost" id="resClose">닫기</button>' +
        '</div>' +
      '</div>';

    openSheet();

    var saveBtn = $('resSave');
    var closeBtn = $('resClose');
    on(saveBtn, 'click', function () { saveCurrentResult(saveBtn); });
    on(closeBtn, 'click', closeResult);
  }

  function openNotVehicleSheet() {
    dom.resultBody.innerHTML =
      '<div class="res-empty">' +
        '<div class="glyph">🛰️</div>' +
        '<h3 id="resultTitle">차량을 찾지 못했어요</h3>' +
        '<p>사진에서 차량을 확실히 알아보지 못했어요.<br />이렇게 다시 시도해 보세요.</p>' +
        '<ul class="tips">' +
          '<li>차량 앞모습이나 뒷모습이 크게 나오게 찍어 주세요.</li>' +
          '<li>그릴·헤드램프가 잘 보이면 정확도가 올라가요.</li>' +
          '<li>너무 멀거나 흔들린 사진은 피해 주세요.</li>' +
        '</ul>' +
        '<div class="row">' +
          '<button type="button" class="btn btn-primary" id="resRetry">다시 스캔</button>' +
          '<button type="button" class="btn btn-ghost" id="resDemo">데모 결과 보기</button>' +
        '</div>' +
      '</div>';
    openSheet();
    on($('resRetry'), 'click', closeResult);
    on($('resDemo'), 'click', function () {
      closeResult();
      setTimeout(function () { runDemoScan(); }, 260);
    });
  }

  function openErrorSheet(err) {
    var e = err || {};
    var msg = e.message || '알 수 없는 오류가 났어요.';
    var detail = e.detail ? String(e.detail) : '';
    if (detail.length > 240) detail = detail.slice(0, 240) + '…';

    dom.resultBody.innerHTML =
      '<div class="res-empty">' +
        '<div class="glyph">📡</div>' +
        '<h3 id="resultTitle">스캔을 마치지 못했어요</h3>' +
        '<p>' + esc(msg) + '</p>' +
        (detail ? '<p class="res-note" style="word-break:break-word">' + esc(detail) + '</p>' : '') +
        '<div class="row">' +
          '<button type="button" class="btn btn-primary" id="resRetry">다시 시도</button>' +
          '<button type="button" class="btn btn-ghost" id="resDemo">데모로 보기</button>' +
          '<button type="button" class="btn btn-ghost" id="resSettings">설정 열기</button>' +
        '</div>' +
      '</div>';
    openSheet();
    on($('resRetry'), 'click', function () { closeResult(); setTimeout(function () { handleScan(false); }, 300); });
    on($('resDemo'), 'click', function () { closeResult(); setTimeout(function () { runDemoScan(); }, 300); });
    on($('resSettings'), 'click', function () { closeResult(); setTimeout(openSettings, 280); });
  }

  function openSheet() {
    dom.resultSheet.hidden = false;
    dom.resultBody.scrollTop = 0;
    document.body.style.overflow = 'hidden';
  }

  function closeResult() {
    dom.resultSheet.hidden = true;
    document.body.style.overflow = '';
    resetStage();
  }

  function resetStage() {
    state.frame = null;
    state.result = null;
    state.image = null;
    state.saved = false;
    dom.snapshot.hidden = true;
    dom.stage.classList.remove('is-scanning');
    if (state.cameraOn) {
      dom.stage.classList.add('cam-on', 'video-mode');
      setChipMode(state.facing === 'user' ? 'LIVE · FRONT' : 'LIVE · REAR', true);
      setHint('차량을 프레임 가운데에 맞추고 WAiNK IT를 누르세요.');
    } else {
      dom.stage.classList.remove('cam-on', 'video-mode');
      setChipMode('STANDBY', false);
      setHint('카메라를 켜거나 사진을 골라 스캔해 보세요.');
    }
  }

  /* ── 도감 저장 ───────────────────────────────────────── */
  async function saveCurrentResult(btn) {
    if (!state.result || state.saved) return;
    if (btn) { btn.disabled = true; btn.textContent = '저장 중…'; }
    try {
      var thumb;
      if (state.image) {
        var img = await loadImage(state.image);
        thumb = shrink(img, img.naturalWidth, img.naturalHeight, THUMB_EDGE, 0.62);
      } else {
        thumb = demoArt(state.result);
      }
      var r = state.result;
      var item = {
        id: 'w' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
        ts: Date.now(),
        maker: r.maker,
        model: r.model,
        generation: r.generation || r.yearRange || '',
        bodyClass: r.bodyClass || '',
        confidence: r.confidence,
        summary: r.summary || '',
        tags: r.tags || [],
        thumb: thumb,
        source: state.source,
        demo: !!r.demo
      };
      var list = loadCollection();
      list.unshift(item);
      if (list.length > MAX_COLLECTION) list = list.slice(0, MAX_COLLECTION);
      var saved = persistCollection(list);
      state.saved = true;
      updateCollectionBadge(saved);
      if (btn) { btn.textContent = '도감에 저장됨 ✓'; }
      sfx.success();
      toast('도감에 저장했어요 · ' + [r.maker, r.model].filter(Boolean).join(' '));
    } catch (e) {
      if (btn) { btn.disabled = false; btn.textContent = '도감에 저장'; }
      toast('저장하지 못했어요. 저장 공간을 확인해 주세요.');
    }
  }

  function updateCollectionBadge(list) {
    var count = (list || loadCollection()).length;
    dom.colCount.textContent = count > 99 ? '99+' : String(count);
    dom.colCount.classList.toggle('zero', count === 0);
    dom.collectionCount.textContent = String(count);
  }

  /* ── 도감 렌더 ───────────────────────────────────────── */
  function renderCollection() {
    var list = loadCollection();
    updateCollectionBadge(list);
    if (!list.length) {
      dom.collectionGrid.innerHTML = '';
      dom.colEmpty.hidden = false;
      return;
    }
    dom.colEmpty.hidden = true;
    dom.collectionGrid.innerHTML = list.map(function (it) {
      var name = esc(it.model || '알 수 없음');
      var maker = esc(it.maker || '');
      var gen = esc(it.generation || it.bodyClass || '');
      return '<article class="col-card" data-id="' + esc(it.id) + '">' +
        '<div class="col-thumb">' +
          (it.thumb ? '<img src="' + esc(it.thumb) + '" alt="' + maker + ' ' + name + '" loading="lazy" />' : '') +
          '<span class="col-conf">' + Math.round(Number(it.confidence) || 0) + '%</span>' +
          (it.demo ? '<span class="col-demo">DEMO</span>' : '') +
          '<button type="button" class="col-del" data-del="' + esc(it.id) + '" aria-label="' + name + ' 삭제">' +
            '<svg viewBox="0 0 24 24"><path d="m6 6 12 12M18 6 6 18"/></svg>' +
          '</button>' +
        '</div>' +
        '<div class="col-info">' +
          '<div class="col-maker">' + maker + '</div>' +
          '<div class="col-name">' + name + '</div>' +
          '<div class="col-gen">' + gen + '</div>' +
        '</div>' +
      '</article>';
    }).join('');
  }

  function deleteCollectionItem(id) {
    var list = loadCollection().filter(function (it) { return it.id !== id; });
    var saved = persistCollection(list);
    renderCollection();
    sfx.tap();
    updateCollectionBadge(saved);
  }

  function clearCollection() {
    if (!loadCollection().length) { toast('도감이 이미 비어 있어요.'); return; }
    if (!window.confirm('도감에 저장한 차량을 모두 지울까요? 되돌릴 수 없어요.')) return;
    try { localStorage.removeItem(LS_COLLECTION); } catch (e) { /* 무시 */ }
    renderCollection();
    toast('도감을 비웠어요.');
  }

  /* ── 모달 열기/닫기 ──────────────────────────────────── */
  function openSettings() {
    var s = state.settings;
    setProviderUI(s.provider);
    dom.demoToggle.checked = !!s.demo;
    openModal(dom.settingsModal);
    sfx.tap();
  }

  function setProviderUI(provider) {
    var p = provider === 'openai' ? 'openai' : 'gemini';
    dom.provGemini.classList.toggle('is-on', p === 'gemini');
    dom.provOpenAI.classList.toggle('is-on', p === 'openai');
    dom.keyInput.value = state.settings.keys[p] || '';
    dom.keyInput.type = 'password';
    dom.btnEye.textContent = '보기';
    dom.modelInput.value = state.settings.models[p] || PROVIDERS[p].model;
    dom.modelList.innerHTML = (MODELS[p] || []).map(function (m) {
      return '<option value="' + esc(m) + '"></option>';
    }).join('');
    dom.keyNote.textContent = PROVIDERS[p].hint + ' 키는 이 브라우저(localStorage)에만 저장돼요.';
    settingsDraftProvider = p;
  }

  var settingsDraftProvider = 'gemini';

  function saveSettingsUI() {
    var p = settingsDraftProvider;
    state.settings.provider = p;
    state.settings.keys[p] = dom.keyInput.value.trim();
    var model = dom.modelInput.value.trim();
    if (p === 'gemini') model = migrateGeminiModel(model) || PROVIDERS.gemini.model;
    state.settings.models[p] = model || PROVIDERS[p].model;
    state.settings.demo = !!dom.demoToggle.checked;
    if (persistSettings()) {
      updateProviderChip();
      closeModal(dom.settingsModal);
      toast('설정을 저장했어요.');
      if (!activeKey() && !state.settings.demo) {
        setHint('키 없이도 데모로 스캔할 수 있어요. 아래 "데모로 스캔"을 눌러 보세요.');
      }
    }
  }

  function openModal(el) {
    el.hidden = false;
    document.body.style.overflow = 'hidden';
  }

  function closeModal(el) {
    el.hidden = true;
    document.body.style.overflow = '';
  }

  function openCollection() {
    renderCollection();
    openModal(dom.collectionModal);
    sfx.tap();
  }

  /* ── 데모 스캔 ───────────────────────────────────────── */
  async function runDemoScan() {
    if (state.busy) return;
    sfx.tap();
    /* 카메라/사진이 있으면 그 이미지를 쓰고, 없으면 데모 아트를 씀 */
    if (!state.frame && state.cameraOn) {
      var shot = captureFromVideo();
      if (shot) { state.frame = shot; await showSnapshot(shot); }
    }
    handleScan(true);
  }

  /* ── 이벤트 연결 ─────────────────────────────────────── */
  function bindEvents() {
    on(dom.btnStartCam, 'click', function () {
      sfx.tap();
      if (!cameraSupported()) { dom.fileInput.click(); return; }
      startCamera(state.facing);
    });
    on(dom.btnPickFromPlaceholder, 'click', function () { sfx.tap(); dom.fileInput.click(); });
    on(dom.btnGallery, 'click', function () { sfx.tap(); dom.fileInput.click(); });
    on(dom.btnFlip, 'click', flipCamera);
    on(dom.btnScan, 'click', function () { sfx.tap(); handleScan(false); });
    on(dom.btnDemo, 'click', runDemoScan);

    on(dom.fileInput, 'change', function (e) {
      var f = e.target.files && e.target.files[0];
      handleFile(f);
      e.target.value = '';
    });

    on(dom.btnSound, 'click', function () {
      sound.muted = !sound.muted;
      state.settings.sound = !sound.muted;
      updateSoundButton();
      persistSettings();
      if (!sound.muted) sfx.tap();
    });

    on(dom.btnSettings, 'click', openSettings);
    on(dom.btnCollection, 'click', openCollection);

    on(dom.provGemini, 'click', function () { setProviderUI('gemini'); sfx.tap(); });
    on(dom.provOpenAI, 'click', function () { setProviderUI('openai'); sfx.tap(); });

    on(dom.btnEye, 'click', function () {
      var showing = dom.keyInput.type === 'text';
      dom.keyInput.type = showing ? 'password' : 'text';
      dom.btnEye.textContent = showing ? '보기' : '숨기기';
    });

    on($('btnSaveSettings'), 'click', saveSettingsUI);

    /* 저장할 때도 구세대 모델명이 들어오면 최신 모델로 바꿔 저장 */
    on(dom.modelInput, 'change', function () {
      var fixed = migrateGeminiModel(dom.modelInput.value);
      if (fixed && fixed !== dom.modelInput.value.trim()) dom.modelInput.value = fixed;
    });

    on($('btnClearKey'), 'click', function () {
      if (!window.confirm(PROVIDERS[settingsDraftProvider].label + ' API 키를 이 브라우저에서 지울까요?')) return;
      state.settings.keys[settingsDraftProvider] = '';
      dom.keyInput.value = '';
      persistSettings();
      updateProviderChip();
      toast('키를 지웠어요.');
    });

    on($('btnCloseSettings'), 'click', function () { closeModal(dom.settingsModal); });
    on(document.querySelector('[data-close-settings]'), 'click', function () { closeModal(dom.settingsModal); });

    on($('btnCloseCollection'), 'click', function () { closeModal(dom.collectionModal); });
    on($('btnCloseCollection2'), 'click', function () { closeModal(dom.collectionModal); });
    on(document.querySelector('[data-close-collection]'), 'click', function () { closeModal(dom.collectionModal); });
    on($('btnClearCollection'), 'click', clearCollection);

    on(dom.resultSheet.querySelector('[data-close-result]'), 'click', closeResult);

    on(dom.collectionGrid, 'click', function (e) {
      var btn = e.target.closest ? e.target.closest('[data-del]') : null;
      if (!btn) return;
      e.stopPropagation();
      var id = btn.getAttribute('data-del');
      var card = btn.closest('.col-card');
      var name = card ? card.querySelector('.col-name') : null;
      if (!window.confirm((name ? name.textContent : '이 차량') + '을(를) 도감에서 지울까요?')) return;
      deleteCollectionItem(id);
    });

    on(document, 'keydown', function (e) {
      if (e.key === 'Escape') {
        if (!dom.resultSheet.hidden) { closeResult(); return; }
        if (!dom.settingsModal.hidden) { closeModal(dom.settingsModal); return; }
        if (!dom.collectionModal.hidden) { closeModal(dom.collectionModal); return; }
      }
      if (e.code === 'Space' && dom.resultSheet.hidden && dom.settingsModal.hidden && dom.collectionModal.hidden) {
        var tag = (e.target && e.target.tagName) || '';
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'BUTTON') return;
        e.preventDefault();
        handleScan(false);
      }
    });

    /* 앱을 벗어나면 카메라를 끔 */
    on(document, 'visibilitychange', function () {
      if (document.hidden) stopCamera();
    });

    window.addEventListener('pagehide', stopCamera);
  }

  /* ── 초기화 ──────────────────────────────────────────── */
  function init() {
    cacheDom();
    sound.muted = !state.settings.sound;
    updateSoundButton();
    updateProviderChip();
    updateCollectionBadge();
    bindEvents();
    setChipMode('STANDBY', false);
    setHint('카메라를 켜거나 사진을 골라 스캔해 보세요.');

    /* 저장돼 있던 구세대 모델명을 자동으로 바꿨으면 한 번 알려 줌 */
    if (MIGRATED_MODEL) {
      setTimeout(function () {
        toast('모델을 ' + MIGRATED_MODEL + '로 자동 업데이트했어요 · 이제 스캔이 다시 됩니다');
      }, 600);
    }

    if (!cameraSupported()) {
      dom.phDesc.innerHTML = '이 브라우저에서는 카메라를 바로 쓸 수 없어요.<br />갤러리 사진으로 스캔해 보세요.';
      dom.btnStartCam.textContent = '사진으로 스캔';
    }

    /* iOS는 사용자 제스처 안에서 오디오를 깨워야 함 */
    var unlock = function () {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (AC && !sound.ctx) {
        try { sound.ctx = new AC(); } catch (e) { /* 무시 */ }
      }
      if (sound.ctx && sound.ctx.state === 'suspended') sound.ctx.resume();
      document.removeEventListener('pointerdown', unlock);
      document.removeEventListener('touchstart', unlock);
    };
    document.addEventListener('pointerdown', unlock, { passive: true });
    document.addEventListener('touchstart', unlock, { passive: true });

    if (location.protocol === 'http:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
      setHint('지금은 HTTPS가 아니라 카메라가 막힐 수 있어요. 사진 업로드는 정상 동작해요.', true);
    }

    /* 홈 화면 바로가기(?view=collection) */
    try {
      if (new URLSearchParams(location.search).get('view') === 'collection') {
        setTimeout(openCollection, 120);
      }
    } catch (e) { /* 무시 */ }

    /* 오프라인 실행 + 홈 화면 설치 조건 (HTTPS 또는 localhost에서만) */
    if ('serviceWorker' in navigator &&
        (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      navigator.serviceWorker.register('sw.js').catch(function () { /* 등록 실패는 무시 */ });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
