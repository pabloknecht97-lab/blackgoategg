/* ============================================
   申根随行 v1 — Schengen Go
   离线 PWA · 数据仅存本机
   ============================================ */

// ============================================================
// 1. 常量与状态
// ============================================================
const DB_NAME = 'schengen-go';
const DB_VER = 2;
const PIN_ITERATIONS = 100000;
const TAX_EXPIRY_DAYS = 90; // 退税单有效期

const STATE = {
  currentView: 'home',
  vaultKey: null,        // CryptoKey — 解锁后存在内存中
  vaultUnlocked: false,
  vaultPin: '',          // 当前 PIN 输入缓存
  vaultMode: 'lock',     // 'lock' | 'setup' | 'confirm'
  vaultSetupPin: '',     // 首遍输入缓存
  emergencyCountry: 'germany',
  taxFilter: 'all',
};

// ============================================================
// 2. 工具函数
// ============================================================
function uuid() { return crypto.randomUUID?.() || Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

function uint8ToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function base64ToUint8(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function formatDate(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

function formatCurrency(amount, currency) {
  const sym = currency === 'NOK' ? 'kr' : '€';
  return `${sym}${Number(amount).toFixed(currency === 'NOK' ? 0 : 2)}`;
}

function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = reject;
    r.readAsDataURL(blob);
  });
}

function dataURLToBlob(dataURL) {
  const parts = dataURL.split(',');
  const mime = parts[0].match(/:(.*?);/)[1];
  const raw = atob(parts[1]);
  const buf = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) buf[i] = raw.charCodeAt(i);
  return new Blob([buf], { type: mime });
}

async function readFileAsDataURL(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = reject;
    r.readAsDataURL(file);
  });
}

// ============================================================
// 3. IndexedDB
// ============================================================
function dbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = e => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('settings')) db.createObjectStore('settings', { keyPath: 'key' });
      if (!db.objectStoreNames.contains('documents')) db.createObjectStore('documents', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('taxrefunds')) db.createObjectStore('taxrefunds', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('tollentries')) db.createObjectStore('tollentries', { keyPath: 'id' });
    };
    req.onsuccess = e => resolve(e.target.result);
    req.onerror = e => reject(e.target.error);
  });
}

async function dbGet(store, key) {
  const db = await dbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
    tx.oncomplete = () => db.close();
  });
}

async function dbPut(store, value) {
  const db = await dbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    const req = tx.objectStore(store).put(value);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    tx.oncomplete = () => db.close();
  });
}

async function dbDelete(store, key) {
  const db = await dbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    const req = tx.objectStore(store).delete(key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    tx.oncomplete = () => db.close();
  });
}

async function dbAll(store) {
  const db = await dbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
    tx.oncomplete = () => db.close();
  });
}

async function dbGetSetting(key) {
  const s = await dbGet('settings', key);
  return s ? s.value : null;
}

async function dbSetSetting(key, value) {
  await dbPut('settings', { key, value });
}

// ============================================================
// 4. WebCrypto (PIN + AES-256-GCM)
// ============================================================
async function deriveVaultKey(pin, salt) {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw', enc.encode(pin), 'PBKDF2', false, ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: PIN_ITERATIONS, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function vaultEncrypt(plainBase64) {
  if (!STATE.vaultKey) throw new Error('Vault locked');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const enc = new TextEncoder();
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv }, STATE.vaultKey, enc.encode(plainBase64)
  );
  const combined = new Uint8Array(iv.length + ciphertext.byteLength);
  combined.set(iv);
  combined.set(new Uint8Array(ciphertext), iv.length);
  return uint8ToBase64(combined);
}

async function vaultDecrypt(encryptedBase64) {
  if (!STATE.vaultKey) throw new Error('Vault locked');
  const combined = base64ToUint8(encryptedBase64);
  const iv = combined.slice(0, 12);
  const ciphertext = combined.slice(12);
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv }, STATE.vaultKey, ciphertext
  );
  return new TextDecoder().decode(decrypted);
}

// PIN 设置：生成 salt + 派生 key + 存储验证哈希
async function vaultSetup(pin) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await deriveVaultKey(pin, salt);
  // 加密一段固定明文作为 "验证令牌"
  const verifier = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: new Uint8Array(12).fill(0) },
    key, new TextEncoder().encode('schengen-go-vault-verify')
  );
  await dbSetSetting('vault_salt', uint8ToBase64(salt));
  await dbSetSetting('vault_verifier', uint8ToBase64(new Uint8Array(verifier)));
  STATE.vaultKey = key;
  STATE.vaultUnlocked = true;
}

// PIN 验证：恢复 key 并校验
async function vaultUnlock(pin) {
  const saltB64 = await dbGetSetting('vault_salt');
  const verifierB64 = await dbGetSetting('vault_verifier');
  if (!saltB64 || !verifierB64) return false;

  const salt = Uint8Array.from(atob(saltB64), c => c.charCodeAt(0));
  const storedVerifier = Uint8Array.from(atob(verifierB64), c => c.charCodeAt(0));

  const key = await deriveVaultKey(pin, salt);
  try {
    await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: new Uint8Array(12).fill(0) },
      key, storedVerifier
    );
    STATE.vaultKey = key;
    STATE.vaultUnlocked = true;
    return true;
  } catch { return false; }
}

// 检查是否已设置 PIN
async function vaultIsSetup() {
  return !!(await dbGetSetting('vault_salt'));
}

// 锁定保险柜
function vaultLock() {
  STATE.vaultKey = null;
  STATE.vaultUnlocked = false;
  STATE.vaultPin = '';
  STATE.vaultMode = 'lock';
}

// ============================================================
// 5. 导航
// ============================================================
function navigate(view) {
  // 离开保险柜时自动锁定
  if (STATE.currentView === 'vault' && view !== 'vault') {
    vaultLock();
  }

  STATE.currentView = view;
  document.querySelectorAll('.view').forEach(el => el.classList.remove('active'));
  const target = document.getElementById(`view-${view}`);
  if (target) target.classList.add('active');

  const backBtn = document.getElementById('back-btn');
  if (view === 'home') {
    backBtn.classList.remove('show');
    document.getElementById('app-title').textContent = '申根随行';
  } else {
    backBtn.classList.add('show');
    const titles = { emergency: '应急卡', vault: '证件保险柜', taxrefund: '退税跟踪', toll: '挪威过路费' };
    document.getElementById('app-title').textContent = titles[view] || '申根随行';
  }

  // 渲染各视图
  if (view === 'emergency') renderEmergency();
  else if (view === 'vault') renderVault();
  else if (view === 'taxrefund') renderTaxRefund();
  else if (view === 'toll') renderToll();
  else if (view === 'home') renderHome();

  // 同步 URL hash（刷新后恢复视图，不触发 hashchange）
  if (location.hash.slice(1) !== view) {
    history.replaceState(null, '', `#${view}`);
  }
}

// back 按钮
document.getElementById('back-btn').addEventListener('click', () => navigate('home'));

// hashchange 路由（浏览器前进/后退）
window.addEventListener('hashchange', () => {
  const view = location.hash.slice(1) || 'home';
  if (['home','emergency','vault','taxrefund','toll'].includes(view) && view !== STATE.currentView) {
    navigate(view);
  }
});

// ============================================================
// 6. 首页
// ============================================================
// 小玄的问候：根据数据状态说话
function parrotGreeting(docs, taxes, tolls, hasSetup) {
  const active = taxes.filter(t => t.status !== 'received' && t.expiryTs);
  const urgent = active.filter(t => daysUntil(t.expiryTs) <= 14);
  if (urgent.length > 0) return `注意注意！${urgent.length} 张退税单 14 天内到期，离境时一定要先盖章！`;
  const pending = taxes.filter(t => t.status !== 'received').length;
  if (pending > 0) return `${pending} 笔退税还在路上，我帮花花盯着呢，放心玩。`;
  if (!hasSetup || docs.length === 0) return '出发第一课：把护照页存进保险柜，有备无患哦。';
  const tips = [
    '就算断网，这里所有功能都照常能用，放心飞。',
    '应急卡不用解锁，危急时刻直接点开就能拨号。',
    '购物小票别塞口袋，当场拍给我，退税不逾期。',
    '挪威走收费路段随手记一笔，回头和租车套餐比比价。',
  ];
  return tips[new Date().getDate() % tips.length];
}

function parrotSay(text) {
  const bubble = document.getElementById('parrot-bubble');
  if (!bubble) return;
  bubble.textContent = text;
  bubble.style.animation = 'none';
  void bubble.offsetWidth; // reflow，重放气泡弹入
  bubble.style.animation = '';
}

async function renderHome() {
  const qs = document.getElementById('quick-status');
  try {
    const docs = await dbAll('documents');
    const taxes = await dbAll('taxrefunds');
    const tolls = await dbAll('tollentries');
    const pendingTaxes = taxes.filter(t => t.status !== 'received');
    const hasSetup = await vaultIsSetup();
    const tollTotal = tolls.reduce((s, t) => s + (t.estimatedCost || 0), 0);

    parrotSay(parrotGreeting(docs, taxes, tolls, hasSetup));

    document.getElementById('qs-content').innerHTML = `
      <div class="qs-row">🔐 证件保险柜: ${hasSetup ? docs.length + ' 个文件' : '未设置'}</div>
      <div class="qs-row">💰 退税跟踪: ${taxes.length} 单 (${pendingTaxes.length} 进行中)</div>
      <div class="qs-row">🚗 挪威过路费: ${tolls.length} 段 · 约 ${formatCurrency(tollTotal, 'NOK')}</div>
    `;
    qs.classList.remove('hidden');
  } catch {
    qs.classList.add('hidden');
  }
}

// ============================================================
// 7. 应急卡
// ============================================================
const EMERGENCY = {
  germany: {
    label: '🇩🇪 德国',
    numbers: [
      { label: '🚓 报警', number: '110', tel: '110' },
      { label: '🚑 急救 / 🚒 火警', number: '112', tel: '112' },
    ],
    embassy: [
      {
        name: '中国驻德国大使馆',
        address: 'Märkisches Ufer 54, 10179 Berlin',
        phone: '+49-30-27590880',
        tel: '+493027590880',
        hours: '周一至周五 9:00-12:00 (节假日除外)',
        note: '领事保护紧急求助（24h）: +49-30-27590880 → 转接外交部 12308'
      },
      {
        name: '中国驻法兰克福总领事馆',
        address: 'Stresemannallee 19-23, 60596 Frankfurt am Main',
        phone: '+49-69-75085550',
        tel: '+496975085550',
        hours: '周一至周五 9:00-12:00'
      },
      {
        name: '中国驻慕尼黑总领事馆',
        address: 'Romanstr. 107, 80639 München',
        phone: '+49-89-17301618',
        tel: '+498917301618',
        hours: '周一至周五 9:00-12:00'
      },
    ],
    phrases: [
      {
        label: '🏥 医疗',
        items: [
          { en: 'I need a doctor.', local: 'Ich brauche einen Arzt.' },
          { en: 'Please call an ambulance.', local: 'Bitte rufen Sie einen Krankenwagen.' },
          { en: 'I feel sick / I\'m injured.', local: 'Mir ist schlecht / Ich bin verletzt.' },
          { en: 'Where is the nearest hospital?', local: 'Wo ist das nächste Krankenhaus?' },
          { en: 'I\'m allergic to…', local: 'Ich bin allergisch gegen…' },
          { en: 'My insurance is…', local: 'Meine Versicherung ist…' },
        ],
      },
      {
        label: '👮 安全',
        items: [
          { en: 'Call the police!', local: 'Rufen Sie die Polizei!' },
          { en: 'I\'ve been robbed.', local: 'Ich wurde bestohlen.' },
          { en: 'I lost my passport.', local: 'Ich habe meinen Pass verloren.' },
          { en: 'I need help.', local: 'Ich brauche Hilfe.' },
          { en: 'Please write down the address.', local: 'Bitte schreiben Sie die Adresse auf.' },
        ],
      },
      {
        label: '🚆 交通',
        items: [
          { en: 'I missed my train/flight.', local: 'Ich habe meinen Zug/Flug verpasst.' },
          { en: 'Where is the platform?', local: 'Wo ist der Bahnsteig?' },
          { en: 'The train is delayed.', local: 'Der Zug hat Verspätung.' },
          { en: 'I need a taxi.', local: 'Ich brauche ein Taxi.' },
        ],
      },
    ],
  },
  norway: {
    label: '🇳🇴 挪威',
    numbers: [
      { label: '🚓 报警', number: '112', tel: '112' },
      { label: '🚑 急救', number: '113', tel: '113' },
      { label: '🚒 火警', number: '110', tel: '110' },
    ],
    embassy: [
      {
        name: '中国驻挪威大使馆',
        address: 'Holmenveien 5, 0374 Oslo',
        phone: '+47-2249-2052',
        tel: '+4722492052',
        hours: '周一至周五 9:00-11:30 (领事部)',
        note: '领事保护紧急求助: +47-9306-6628（仅限紧急情况）'
      },
    ],
    phrases: [
      {
        label: '🏥 医疗',
        items: [
          { en: 'I need a doctor.', local: 'Jeg trenger en lege.' },
          { en: 'Please call an ambulance.', local: 'Vennligst ring en ambulanse.' },
          { en: 'I feel sick / I\'m injured.', local: 'Jeg føler meg syk / Jeg er skadet.' },
          { en: 'Where is the nearest hospital?', local: 'Hvor er nærmeste sykehus?' },
          { en: 'My insurance is…', local: 'Min forsikring er…' },
        ],
      },
      {
        label: '👮 安全',
        items: [
          { en: 'Call the police!', local: 'Ring politiet!' },
          { en: 'I\'ve been robbed.', local: 'Jeg har blitt ranet.' },
          { en: 'I lost my passport.', local: 'Jeg har mistet passet mitt.' },
          { en: 'I need help.', local: 'Jeg trenger hjelp.' },
        ],
      },
      {
        label: '🚆 交通·户外',
        items: [
          { en: 'I\'m lost. Where is…?', local: 'Jeg har gått meg vill. Hvor er…?' },
          { en: 'I need a taxi.', local: 'Jeg trenger en taxi.' },
          { en: 'Is there a bus to…?', local: 'Går det en buss til…?' },
          { en: 'I\'m cold / I need shelter.', local: 'Jeg fryser / Jeg trenger ly.' },
        ],
      },
    ],
  },
  general: {
    label: '🇪🇺 通用',
    numbers: [
      { label: '🚑 欧洲紧急号码（所有欧盟国）', number: '112', tel: '112' },
      { label: '🌍 外交部全球领事保护热线', number: '+86-10-12308', tel: '+861012308' },
      { label: '📱 外交部 12308 手机版', number: '+86-10-6561-2308', tel: '+861065612308' },
    ],
    embassy: [
      {
        name: '外交部全球领事保护与服务应急中心',
        address: '24 小时在线 · 海外中国公民遇紧急情况可拨打',
        phone: '+86-10-12308',
        tel: '+861012308',
        hours: '24 小时',
        note: '也可通过「中国领事」App 或微信小程序求助'
      },
    ],
    phrases: [
      {
        label: '🆘 通用求助',
        items: [
          { en: 'Help!', local: 'Help! / Hilfe! / Hjelp!' },
          { en: 'I speak Chinese / English.', local: 'I speak Chinese / English.' },
          { en: 'I need to contact the Chinese embassy.', local: 'I need to contact the Chinese embassy.' },
          { en: 'Please write it down.', local: 'Please write it down.' },
        ],
      },
    ],
  },
};

function setEmergencyCountry(country) {
  STATE.emergencyCountry = country;
  document.querySelectorAll('.country-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.country === country);
  });
  renderEmergency();
}

function renderEmergency() {
  const data = EMERGENCY[STATE.emergencyCountry];
  if (!data) return;

  // 号码
  const numList = document.getElementById('emerg-numbers-list');
  numList.innerHTML = data.numbers.map(n => `
    <div class="emerg-number">
      <span class="num-label">${n.label}</span>
      <a href="tel:${n.tel}" class="num-value">${n.number}</a>
    </div>
  `).join('');

  // 使馆
  const embList = document.getElementById('emerg-embassy-list');
  embList.innerHTML = data.embassy.map(e => `
    <div class="embassy-card">
      <div class="emb-name">${e.name}</div>
      <div class="emb-detail">${e.address}</div>
      <div class="emb-detail">📞 <a href="tel:${e.tel}">${e.phone}</a></div>
      <div class="emb-detail">🕐 ${e.hours || ''}</div>
      ${e.note ? `<div class="emb-detail" style="margin-top:4px;font-size:12px;color:var(--warning)">${e.note}</div>` : ''}
    </div>
  `).join('');

  // 短语
  const phraseContainer = document.getElementById('phrase-cards');
  phraseContainer.innerHTML = data.phrases.map((group, gi) => `
    <div class="phrase-card">
      <div class="phrase-card-header" onclick="togglePhrase(${gi})">
        <span>${group.label}</span>
        <span>▼</span>
      </div>
      <div class="phrase-card-body" id="phrase-body-${gi}">
        ${group.items.map(p => `
          <div class="phrase-item">
            <div class="phrase-local">${p.local}</div>
            <div class="phrase-en">${p.en}</div>
          </div>
        `).join('')}
      </div>
    </div>
  `).join('');
}

function togglePhrase(index) {
  const body = document.getElementById(`phrase-body-${index}`);
  if (body) body.classList.toggle('open');
}

function sosAlert() {
  const btn = document.getElementById('sos-btn');
  btn.classList.remove('sos-pulse');
  void btn.offsetWidth; // reflow
  btn.classList.add('sos-pulse');

  // 关键号码
  const data = EMERGENCY[STATE.emergencyCountry];
  const primary = data.numbers[0];
  if (confirm(`⚠️ SOS 紧急求助\n\n是否拨打 ${primary.label}  ${primary.number}？\n\n点击「确定」拨出\n点击「取消」查看所有号码`)) {
    document.location.href = `tel:${primary.tel}`;
  } else {
    // 滚动到号码区
    document.getElementById('emerg-numbers').scrollIntoView({ behavior: 'smooth' });
  }
}

// ============================================================
// 8. 证件保险柜
// ============================================================
async function renderVault() {
  const lockEl = document.getElementById('vault-lock');
  const contentEl = document.getElementById('vault-content');
  const pinPad = document.getElementById('vault-pin-pad');
  const setupBtn = document.getElementById('vault-setup-btn');

  const hasSetup = await vaultIsSetup();

  if (!hasSetup) {
    // 首次：设置 PIN
    STATE.vaultMode = 'setup';
    STATE.vaultPin = '';
    STATE.vaultSetupPin = '';
    lockEl.classList.remove('hidden');
    contentEl.classList.add('hidden');
    document.getElementById('vault-lock-msg').textContent = '设个 4-6 位数字 PIN，以后只有花花能开箱';
    setupBtn.classList.add('hidden');
    renderPinPad();
    updatePinDots();
    return;
  }

  if (STATE.vaultUnlocked) {
    lockEl.classList.add('hidden');
    contentEl.classList.remove('hidden');
    await renderVaultContent();
  } else {
    STATE.vaultMode = 'lock';
    STATE.vaultPin = '';
    lockEl.classList.remove('hidden');
    contentEl.classList.add('hidden');
    document.getElementById('vault-lock-msg').textContent = '保险柜由我看着呢，输 PIN 才让花花开箱';
    setupBtn.classList.remove('hidden');
    renderPinPad();
    updatePinDots();
  }
}

function renderPinPad() {
  const pad = document.getElementById('vault-pin-pad');
  // 4 行：1-3 / 4-6 / 7-9 / ⌫ 0 ✓
  const keys = [
    1,2,3,
    4,5,6,
    7,8,9,
    '⌫',0,'✓'
  ];
  pad.innerHTML = keys.map(k => {
    if (k === '⌫') return `<div class="pin-key clear" onclick="vaultPinInput('⌫')">⌫</div>`;
    if (k === '✓') return `<div class="pin-key" style="font-size:18px;color:var(--success)" onclick="vaultPinConfirm()">✓</div>`;
    return `<div class="pin-key" onclick="vaultPinInput(${k})">${k}</div>`;
  }).join('');
}

function updatePinDots() {
  const dots = document.querySelectorAll('#vault-pin-dots .dot');
  dots.forEach((d, i) => {
    d.classList.toggle('filled', i < STATE.vaultPin.length);
    d.classList.remove('error');
  });
}

function vaultPinInput(value) {
  if (value === '⌫') {
    STATE.vaultPin = STATE.vaultPin.slice(0, -1);
  } else {
    if (STATE.vaultPin.length >= 6) return;
    STATE.vaultPin += String(value);
  }
  updatePinDots();
}

function vaultPinConfirm() {
  if (STATE.vaultPin.length < 4) return; // 至少 4 位
  if (STATE.vaultMode === 'setup') {
    vaultSetupFirstEntry();
  } else if (STATE.vaultMode === 'confirm') {
    vaultSetupConfirm();
  } else {
    vaultAttemptUnlock();
  }
}

async function vaultSetupFirstEntry() {
  STATE.vaultSetupPin = STATE.vaultPin;
  STATE.vaultPin = '';
  STATE.vaultMode = 'confirm';
  document.getElementById('vault-lock-msg').textContent = '再次输入确认';
  updatePinDots();
}

async function vaultSetupConfirm() {
  if (STATE.vaultPin === STATE.vaultSetupPin) {
    try {
      await vaultSetup(STATE.vaultPin);
      document.getElementById('vault-lock-msg').textContent = '✅ 设置成功';
      setTimeout(() => renderVault(), 500);
    } catch (e) {
      document.getElementById('vault-lock-msg').textContent = '❌ 设置失败，请重试';
      STATE.vaultMode = 'setup';
      STATE.vaultPin = '';
      STATE.vaultSetupPin = '';
      setTimeout(() => renderVault(), 1000);
    }
  } else {
    document.getElementById('vault-lock-msg').textContent = '❌ PIN 不匹配，重新设置';
    STATE.vaultMode = 'setup';
    STATE.vaultPin = '';
    STATE.vaultSetupPin = '';
    setTimeout(() => renderVault(), 1000);
  }
}

async function vaultAttemptUnlock() {
  const ok = await vaultUnlock(STATE.vaultPin);
  if (ok) {
    renderVault();
  } else {
    const dots = document.querySelectorAll('#vault-pin-dots .dot');
    dots.forEach(d => d.classList.add('error'));
    document.getElementById('vault-lock-msg').textContent = '❌ 不对哦，再想想？';
    STATE.vaultPin = '';
    setTimeout(() => {
      updatePinDots();
      document.getElementById('vault-lock-msg').textContent = '保险柜由我看着呢，输 PIN 才让花花开箱';
    }, 800);
  }
}

async function vaultSetupMode() {
  // 已有 PIN → 先验证旧 PIN 才能重设
  if (await vaultIsSetup()) {
    STATE.vaultMode = 'lock';
    STATE.vaultPin = '';
    document.getElementById('vault-lock-msg').textContent = '先输一次现在的 PIN，我得确认是花花本人';
    updatePinDots();
  } else {
    STATE.vaultMode = 'setup';
    STATE.vaultPin = '';
    document.getElementById('vault-lock-msg').textContent = '设个 4-6 位数字 PIN，按 ✓ 告诉我';
    updatePinDots();
  }
}

async function renderVaultContent() {
  const docs = await dbAll('documents');
  document.getElementById('vault-count').textContent = `${docs.length} 个证件`;
  const list = document.getElementById('vault-list');
  const empty = document.getElementById('vault-empty');

  if (docs.length === 0) {
    list.innerHTML = '';
    empty.classList.remove('hidden');
    return;
  }
  empty.classList.add('hidden');

  list.innerHTML = docs.map(d => {
    const typeLabels = { passport: '护照', visa: '签证', insurance: '保险单', other: '其他' };
    return `
      <div class="vault-item" onclick="vaultView('${d.id}')">
        <div class="vi-thumb" style="background:var(--surface-hover);display:flex;align-items:center;justify-content:center;font-size:32px">
          ${d.type === 'passport' ? '🛂' : d.type === 'visa' ? '📋' : d.type === 'insurance' ? '📄' : '📎'}
        </div>
        <div class="vi-info">
          <div class="vi-title">${d.title}</div>
          <div class="vi-date">${formatDate(d.createdAt)}</div>
          <span class="vi-badge">${typeLabels[d.type] || d.type}</span>
        </div>
      </div>
    `;
  }).join('');
}

async function vaultAdd() {
  const hasSetup = await vaultIsSetup();
  if (!hasSetup || !STATE.vaultUnlocked) return;

  modalOpen(`
    <div class="modal-title">添加证件</div>
    <div class="modal-field">
      <label>名称</label>
      <input id="m-vault-title" placeholder="e.g. 护照信息页" maxlength="50">
    </div>
    <div class="modal-field">
      <label>类型</label>
      <select id="m-vault-type">
        <option value="passport">🛂 护照</option>
        <option value="visa">📋 签证页</option>
        <option value="insurance">📄 保险单</option>
        <option value="other">📎 其他</option>
      </select>
    </div>
    <div class="modal-field">
      <label>拍照</label>
      <div class="photo-input-wrapper">
        <button class="btn-secondary" onclick="document.getElementById('m-vault-photo').click()">📷 拍摄</button>
        <button class="btn-secondary" onclick="document.getElementById('m-vault-gallery').click()">🖼 选择</button>
      </div>
      <img id="m-vault-preview" class="photo-preview hidden">
      <input type="file" id="m-vault-photo" accept="image/*" capture="environment" style="display:none" onchange="vaultPhotoSelected(event)">
      <input type="file" id="m-vault-gallery" accept="image/*" style="display:none" onchange="vaultPhotoSelected(event)">
    </div>
    <div class="modal-actions">
      <button class="btn-secondary" onclick="modalClose()">取消</button>
      <button class="btn-primary" onclick="vaultSave()">保存</button>
    </div>
  `);
}

let vaultPendingPhoto = null;

function vaultPhotoSelected(e) {
  const file = e.target.files[0];
  if (!file) return;
  readFileAsDataURL(file).then(url => {
    vaultPendingPhoto = url;
    const preview = document.getElementById('m-vault-preview');
    preview.src = url;
    preview.classList.remove('hidden');
  });
}

async function vaultSave() {
  const title = document.getElementById('m-vault-title').value.trim();
  const type = document.getElementById('m-vault-type').value;
  if (!title) { alert('请输入名称'); return; }

  try {
    let encryptedPhoto = null;
    if (vaultPendingPhoto) {
      const raw = vaultPendingPhoto.split(',')[1]; // 去掉 data:...;base64, 前缀
      encryptedPhoto = await vaultEncrypt(raw);
    }

    const doc = {
      id: uuid(),
      title,
      type,
      hasPhoto: !!encryptedPhoto,
      encryptedData: encryptedPhoto,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await dbPut('documents', doc);
    vaultPendingPhoto = null;
    modalClose();
    renderVault();
  } catch (e) {
    alert('保存失败: ' + e.message);
  }
}

async function vaultView(id) {
  const doc = await dbGet('documents', id);
  if (!doc) return;

  const typeLabels = { passport: '🛂 护照', visa: '📋 签证', insurance: '📄 保险单', other: '📎 其他' };

  let photoHtml = '';
  if (doc.hasPhoto && doc.encryptedData && STATE.vaultUnlocked) {
    try {
      const decrypted = await vaultDecrypt(doc.encryptedData);
      const dataUrl = `data:image/jpeg;base64,${decrypted}`;
      photoHtml = `<img src="${dataUrl}" style="width:100%;border-radius:8px;cursor:zoom-in" onclick="imageViewerOpen('${dataUrl}')" alt="${doc.title}">`;
    } catch { photoHtml = '<p style="color:var(--danger)">解密失败</p>'; }
  } else if (doc.hasPhoto) {
    photoHtml = '<p style="color:var(--text-secondary)">请先解锁保险柜</p>';
  } else {
    photoHtml = '<p style="color:var(--text-tertiary)">无照片</p>';
  }

  modalOpen(`
    <div class="modal-title">${doc.title}</div>
    <p style="font-size:14px;color:var(--text-secondary);margin-bottom:12px">${typeLabels[doc.type] || doc.type} · ${formatDate(doc.createdAt)}</p>
    ${photoHtml}
    <div class="modal-actions" style="margin-top:16px">
      <button class="btn-danger" onclick="vaultDeleteConfirm('${doc.id}')">🗑 删除</button>
      <button class="btn-secondary" onclick="modalClose()">关闭</button>
    </div>
  `);
}

async function vaultDeleteConfirm(id) {
  if (!confirm('确定删除此证件？不可恢复。')) return;
  await dbDelete('documents', id);
  modalClose();
  renderVault();
}

// ============================================================
// 9. 退税跟踪（增强版：到期提醒 + 退税单号 + 汇率参考）
// ============================================================
function calcTaxExpiry(purchaseDate) {
  const d = new Date(purchaseDate);
  d.setDate(d.getDate() + TAX_EXPIRY_DAYS);
  return d.getTime();
}

function daysUntil(ts) {
  return Math.ceil((ts - Date.now()) / 86400000);
}

async function renderTaxRefund() {
  const items = await dbAll('taxrefunds');
  items.sort((a, b) => (a.expiryTs || 0) - (b.expiryTs || 0)); // 按到期日升序

  document.getElementById('tax-count').textContent = `${items.length} 张退税单`;
  const list = document.getElementById('tax-list');
  const empty = document.getElementById('tax-empty');

  // 汇总
  const total = items.reduce((s, i) => s + Number(i.amount), 0);
  const received = items.filter(i => i.status === 'received').reduce((s, i) => s + Number(i.amount), 0);
  const pending = items.filter(i => i.status !== 'received').length;
  document.getElementById('tax-total').textContent = total > 0 ? formatCurrency(total, items.find(i => true)?.currency || 'EUR') : '€0';
  document.getElementById('tax-received').textContent = received > 0 ? formatCurrency(received, items.find(i => true)?.currency || 'EUR') : '€0';
  document.getElementById('tax-pending').textContent = `${pending} 笔`;

  // 到期预警
  const expiryBar = document.getElementById('tax-expiry-warn');
  const expiryText = document.getElementById('tax-expiry-text');
  const active = items.filter(i => i.status !== 'received' && i.expiryTs);
  const urgent = active.filter(i => daysUntil(i.expiryTs) <= 14);
  const warned = active.filter(i => daysUntil(i.expiryTs) > 14 && daysUntil(i.expiryTs) <= 30);

  if (urgent.length > 0) {
    expiryBar.className = 'tax-expiry-bar urgent';
    expiryText.textContent = `${urgent.length} 张退税单将在 14 天内过期，请尽快在离境时盖章！`;
    expiryBar.classList.remove('hidden');
  } else if (warned.length > 0) {
    expiryBar.className = 'tax-expiry-bar warning';
    expiryText.textContent = `${warned.length} 张退税单将在 30 天内到期`;
    expiryBar.classList.remove('hidden');
  } else {
    expiryBar.classList.add('hidden');
  }

  if (items.length === 0) {
    list.innerHTML = '';
    empty.classList.remove('hidden');
    return;
  }
  empty.classList.add('hidden');

  const statusIcons = { pending: '🟡', stamped: '🔵', submitted: '🟣', received: '✅' };
  const statusLabels = { pending: '待盖章', stamped: '已盖章', submitted: '已投递', received: '已到账' };
  const companyIcons = { 'Global Blue': '🌐', Planet: '🪐', 'Premier Tax Free': '💎', Innova: '🔬', Other: '📄' };

  list.innerHTML = items.map(item => {
    const dd = item.expiryTs ? daysUntil(item.expiryTs) : null;
    let expiryHtml = '';
    if (dd !== null && item.status !== 'received') {
      if (dd <= 0) expiryHtml = `<div class="ti-expiry urgent">⚠️ 已过期 ${Math.abs(dd)} 天</div>`;
      else if (dd <= 14) expiryHtml = `<div class="ti-expiry urgent">⏳ ${dd} 天后到期</div>`;
      else if (dd <= 30) expiryHtml = `<div class="ti-expiry warning">${dd} 天后到期</div>`;
      else expiryHtml = `<div class="ti-expiry ok">${dd} 天有效</div>`;
    }
    return `
      <div class="tax-item" onclick="taxDetail('${item.id}')">
        <div class="ti-icon ${item.status}">${statusIcons[item.status] || '📄'}</div>
        <div class="ti-body">
          <div class="ti-store">${item.storeName}</div>
          <div class="ti-meta">${companyIcons[item.taxRefundCompany] || '📄'} ${item.taxRefundCompany} · ${formatDate(item.purchaseDate)}</div>
          <span class="status-badge ${item.status}">${statusLabels[item.status] || item.status}</span>
          ${expiryHtml}
        </div>
        <div class="ti-amount">${formatCurrency(item.amount, item.currency)}</div>
      </div>
    `;
  }).join('');
}

async function taxAdd() {
  modalOpen(`
    <div class="modal-title">添加退税单</div>
    <div class="modal-field">
      <label>商店名称</label>
      <input id="m-tax-store" placeholder="e.g. Galeria Kaufhof" maxlength="60">
    </div>
    <div class="modal-field">
      <label>退税单号</label>
      <input id="m-tax-receipt" placeholder="退税单上的编号（可选）" maxlength="40">
    </div>
    <div style="display:flex;gap:10px">
      <div class="modal-field" style="flex:1">
        <label>购物金额</label>
        <input id="m-tax-amount" type="number" step="0.01" min="0" placeholder="0.00">
      </div>
      <div class="modal-field" style="flex:0 0 90px">
        <label>货币</label>
        <select id="m-tax-currency">
          <option value="EUR">€ EUR</option>
          <option value="NOK">kr NOK</option>
        </select>
      </div>
    </div>
    <div class="modal-field">
      <label>退税公司</label>
      <select id="m-tax-company">
        <option value="Global Blue">🌐 Global Blue</option>
        <option value="Planet">🪐 Planet</option>
        <option value="Premier Tax Free">💎 Premier Tax Free</option>
        <option value="Innova">🔬 Innova</option>
        <option value="Other">📄 其他</option>
      </select>
    </div>
    <div class="modal-field">
      <label>退款方式</label>
      <select id="m-tax-method">
        <option value="credit_card">💳 信用卡退税</option>
        <option value="cash">💶 机场现金</option>
        <option value="alipay">📱 支付宝</option>
        <option value="other">❓ 其他</option>
      </select>
    </div>
    <div class="modal-field">
      <label>购买日期</label>
      <input id="m-tax-date" type="date">
    </div>
    <div class="modal-field">
      <label>备注（退税单号、海关章位置等）</label>
      <textarea id="m-tax-notes" placeholder="e.g. 法兰克福机场 T1 海关" maxlength="200"></textarea>
    </div>
    <div class="modal-field">
      <label>拍照留存（可选）</label>
      <div class="photo-input-wrapper">
        <button class="btn-secondary" onclick="document.getElementById('m-tax-photo').click()">📷 拍照</button>
      </div>
      <img id="m-tax-preview" class="photo-preview hidden">
      <input type="file" id="m-tax-photo" accept="image/*" capture="environment" style="display:none" onchange="taxPhotoSelected(event)">
    </div>
    <div class="modal-actions">
      <button class="btn-secondary" onclick="modalClose()">取消</button>
      <button class="btn-primary" onclick="taxSave()">保存</button>
    </div>
  `);

  document.getElementById('m-tax-date').value = formatDate(Date.now());
}

let taxPendingPhoto = null;

function taxPhotoSelected(e) {
  const file = e.target.files[0];
  if (!file) return;
  readFileAsDataURL(file).then(url => {
    taxPendingPhoto = url;
    const preview = document.getElementById('m-tax-preview');
    preview.src = url;
    preview.classList.remove('hidden');
  });
}

async function taxSave() {
  const store = document.getElementById('m-tax-store').value.trim();
  const receiptNo = document.getElementById('m-tax-receipt').value.trim();
  const amount = parseFloat(document.getElementById('m-tax-amount').value);
  const currency = document.getElementById('m-tax-currency').value;
  const company = document.getElementById('m-tax-company').value;
  const refundMethod = document.getElementById('m-tax-method').value;
  const date = document.getElementById('m-tax-date').value;
  const notes = document.getElementById('m-tax-notes').value.trim();

  if (!store) { alert('请输入商店名称'); return; }
  if (!amount || amount <= 0) { alert('请输入有效金额'); return; }
  if (!date) { alert('请选择购买日期'); return; }

  try {
    let photoData = null;
    if (taxPendingPhoto) {
      photoData = taxPendingPhoto;
    }

    const item = {
      id: uuid(),
      storeName: store,
      receiptNo,
      amount,
      currency,
      taxRefundCompany: company,
      refundMethod,
      purchaseDate: date,
      expiryTs: calcTaxExpiry(date),
      status: 'pending',
      notes,
      hasPhoto: !!photoData,
      photoData,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await dbPut('taxrefunds', item);
    taxPendingPhoto = null;
    modalClose();
    renderTaxRefund();
  } catch (e) {
    alert('保存失败: ' + e.message);
  }
}

async function taxDetail(id) {
  const item = await dbGet('taxrefunds', id);
  if (!item) return;

  const statusLabels = { pending: '🟡 待海关盖章', stamped: '🔵 已盖章', submitted: '🟣 已投递', received: '✅ 已到账' };
  const nextStatus = { pending: 'stamped', stamped: 'submitted', submitted: 'received' };
  const methodLabels = { credit_card: '💳 信用卡', cash: '💶 机场现金', alipay: '📱 支付宝', other: '❓ 其他' };

  let photoHtml = '';
  if (item.hasPhoto && item.photoData) {
    photoHtml = `<img src="${item.photoData}" style="width:100%;border-radius:8px;cursor:zoom-in;margin-top:8px" onclick="imageViewerOpen('${item.photoData}')">`;
  }

  let expiryHtml = '';
  if (item.expiryTs && item.status !== 'received') {
    const dd = daysUntil(item.expiryTs);
    if (dd <= 0) expiryHtml = `<p style="color:var(--danger);font-size:13px;margin-bottom:8px">⚠️ 已过期 ${Math.abs(dd)} 天</p>`;
    else if (dd <= 14) expiryHtml = `<p style="color:var(--danger);font-size:13px;margin-bottom:8px">⏳ ${dd} 天后到期，请尽快盖章！</p>`;
    else expiryHtml = `<p style="color:var(--text-secondary);font-size:13px;margin-bottom:8px">有效期至 ${formatDate(item.expiryTs)}（${dd} 天）</p>`;
  }

  // 汇率提醒
  let rateHtml = '';
  if (item.status === 'submitted' || item.status === 'received') {
    rateHtml = `
      <div style="background:rgba(217,119,6,.1);border-radius:8px;padding:10px;margin-top:8px;font-size:12px;color:var(--warning)">
        💡 汇率提示：退税到信用卡按当天汇率结算，机场现金通常扣手续费。
        ${item.refundMethod === 'cash' ? '现金即时到账，适合小额退税。' : '信用卡到账较慢（2-4 周），但汇率可能更优。'}
        建议到账后核对金额。
      </div>
    `;
  }

  modalOpen(`
    <div class="modal-title">${item.storeName}</div>
    <div style="font-size:24px;font-weight:700;margin-bottom:4px">${formatCurrency(item.amount, item.currency)}</div>
    <p style="font-size:14px;color:var(--text-secondary);margin-bottom:12px">
      ${item.taxRefundCompany} · ${formatDate(item.purchaseDate)}
      ${item.receiptNo ? `· 单号 ${item.receiptNo}` : ''}
      <br>退款方式: ${methodLabels[item.refundMethod] || item.refundMethod}
    </p>
    <p style="margin-bottom:8px">${statusLabels[item.status] || item.status}</p>
    ${expiryHtml}
    ${item.notes ? `<p style="font-size:13px;color:var(--text-secondary);margin-bottom:8px">📝 ${item.notes}</p>` : ''}
    ${photoHtml}
    ${rateHtml}
    <div class="modal-actions" style="flex-wrap:wrap">
      ${nextStatus[item.status] ? `<button class="btn-primary" onclick="taxAdvanceStatus('${item.id}')">➡️ ${statusLabels[nextStatus[item.status]].replace(/^[^\s]+\s/,'')}</button>` : ''}
      <button class="btn-danger" onclick="taxDeleteConfirm('${item.id}')">🗑 删除</button>
      <button class="btn-secondary" onclick="modalClose()">关闭</button>
    </div>
  `);
}

async function taxAdvanceStatus(id) {
  const item = await dbGet('taxrefunds', id);
  if (!item) return;
  const next = { pending: 'stamped', stamped: 'submitted', submitted: 'received' };
  if (!next[item.status]) return;

  // 当推进到 submitted 时，显示汇率提醒
  if (next[item.status] === 'submitted') {
    const ok = confirm(`汇率提醒：退税到信用卡按当天汇率结算。
机场现金立即到手但扣手续费。

确定已投递并推进状态？`);
    if (!ok) return;
  }

  item.status = next[item.status];
  item.updatedAt = Date.now();
  await dbPut('taxrefunds', item);
  modalClose();
  renderTaxRefund();
}

async function taxDeleteConfirm(id) {
  if (!confirm('确定删除此退税单？')) return;
  await dbDelete('taxrefunds', id);
  modalClose();
  renderTaxRefund();
}

// ============================================================
// 10. 挪威过路费追踪
// ============================================================

// 挪威常见收费路段数据（2026 年，轻型车基准价，含 AutoPASS 折扣）
const NORWAY_TOLL_ROADS = [
  // --- 城市环 ---
  {
    id: 'oslo-ring',
    name: 'Oslo Toll Ring (Fjellinjen)',
    type: 'city_ring',
    city: 'Oslo',
    price: { ice: 45, ev: 23 },
    rushPrice: { ice: 55, ev: 28 },
    hasRush: true,
    rushNote: '工作日 6:30-9:00, 15:00-17:00（7 月除外）',
    note: '每小时只计费一次',
  },
  {
    id: 'bergen-ring',
    name: 'Bergen Toll Ring (Ferde)',
    type: 'city_ring',
    city: 'Bergen',
    price: { ice: 38, ev: 15 },
    rushPrice: { ice: 65, ev: 24 },
    hasRush: true,
    rushNote: '工作日 7:00-9:00, 15:00-17:00',
    note: '含 AutoPASS 20% 折扣',
  },
  {
    id: 'trondheim-ring',
    name: 'Trondheim Toll Ring',
    type: 'city_ring',
    city: 'Trondheim',
    price: { ice: 35, ev: 14 },
    rushPrice: { ice: 48, ev: 19 },
    hasRush: true,
    rushNote: '工作日 7:00-9:00, 15:00-17:00',
    note: '',
  },
  {
    id: 'forde-ring',
    name: 'Førde Toll Ring',
    type: 'city_ring',
    city: 'Førde',
    price: { ice: 38, ev: 24 },
    rushPrice: null,
    hasRush: false,
    rushNote: '',
    note: '周一至周五 6:00-18:00，仅进城方向。月上限 30 次。',
  },
  // --- 高速公路全程 ---
  {
    id: 'e6-oslo-trondheim',
    name: 'E6 Oslo — Trondheim（全程）',
    type: 'highway',
    city: '全程',
    price: { ice: 373, ev: 186 },
    rushPrice: null,
    hasRush: false,
    rushNote: '',
    note: '含多个收费点，约 550km',
  },
  {
    id: 'e18-horten-stavanger',
    name: 'E18 Horten — Stavanger（全程）',
    type: 'highway',
    city: '全程',
    price: { ice: 126, ev: 63 },
    rushPrice: null,
    hasRush: false,
    rushNote: '',
    note: '南海岸线',
  },
  {
    id: 'e39-stavanger-alesund',
    name: 'E39 Stavanger — Ålesund（含渡轮）',
    type: 'highway',
    city: '全程',
    price: { ice: 832, ev: 416 },
    rushPrice: null,
    hasRush: false,
    rushNote: '',
    note: '含汽车渡轮费用，西海岸主线',
  },
  {
    id: 'e6-ostfold',
    name: 'E6 Østfold（Svinesund — Moss）',
    type: 'highway',
    city: 'Østfold',
    price: { ice: 78, ev: 39 },
    rushPrice: null,
    hasRush: false,
    rushNote: '',
    note: '含 Svinesund 桥',
  },
  // --- 隧道与桥梁 ---
  {
    id: 'ryfast',
    name: 'Ryfast Tunnel（Stavanger）',
    type: 'tunnel',
    city: 'Stavanger',
    price: { ice: 80, ev: 40 },
    rushPrice: { ice: 100, ev: 50 },
    hasRush: true,
    rushNote: '工作日高峰',
    note: '世界最长海底隧道',
  },
  {
    id: 'hardanger-bridge',
    name: 'Hardanger Bridge',
    type: 'tunnel',
    city: 'E134',
    price: { ice: 150, ev: 75 },
    rushPrice: null,
    hasRush: false,
    rushNote: '',
    note: '单次通行',
  },
  {
    id: 'atlanterhavstunnelen',
    name: 'Atlanterhavstunnelen',
    type: 'tunnel',
    city: 'Kristiansund',
    price: { ice: 140, ev: 70 },
    rushPrice: null,
    hasRush: false,
    rushNote: '',
    note: '大西洋海底隧道',
  },
  {
    id: 'halogaland-bridge',
    name: 'Hålogaland Bridge（Narvik）',
    type: 'tunnel',
    city: 'Narvik',
    price: { ice: 110, ev: 55 },
    rushPrice: null,
    hasRush: false,
    rushNote: '',
    note: 'E6 上',
  },
  {
    id: 'finnoy-tunnel',
    name: 'Finnøy Tunnel',
    type: 'tunnel',
    city: 'Rogaland',
    price: { ice: 150, ev: 75 },
    rushPrice: null,
    hasRush: false,
    rushNote: '',
    note: '',
  },
  // --- 渡轮（AutoPASS 自动扣费） ---
  {
    id: 'ferry-e39',
    name: 'E39 汽车渡轮（单次）',
    type: 'ferry',
    city: 'E39沿线',
    price: { ice: 120, ev: 60 },
    rushPrice: null,
    hasRush: false,
    rushNote: '',
    note: '典型价格，因航线而异',
  },
];

// 租车公司过路费套餐参考
const RENTAL_PACKAGES = [
  { company: 'Hertz', daily: 89, note: '无限次，含管理费' },
  { company: 'Sixt', daily: 99, note: '无限次，含管理费' },
  { company: 'Avis', daily: 89, note: '无限次' },
  { company: 'Europcar', daily: 79, note: '无限次' },
  { company: 'AutoPASS 自购', daily: 35, note: '仅租 tag，过路费另计（可省 20%）' },
];

const TOLL_TYPE_ICONS = { city_ring: '🏙️', highway: '🛣️', tunnel: '⛰️', ferry: '⛴️' };

async function renderToll() {
  const entries = await dbAll('tollentries');
  entries.sort((a, b) => b.createdAt - a.createdAt);

  const list = document.getElementById('toll-list');
  const empty = document.getElementById('toll-empty');

  // 计算总额
  const total = entries.reduce((s, e) => s + (e.estimatedCost || 0), 0);
  const crossings = entries.reduce((s, e) => s + (e.crossings || 1), 0);

  document.getElementById('toll-total').textContent = formatCurrency(total || 0, 'NOK');
  document.getElementById('toll-count').textContent = `${entries.length} 段`;

  // 租车套餐对比
  const vsPackage = document.getElementById('toll-vs-package');
  const tripDays = promptTripDays();
  if (tripDays > 0 && total > 0) {
    const cheapest = Math.min(...RENTAL_PACKAGES.filter(p => p.company !== 'AutoPASS 自购').map(p => p.daily));
    const autopassTag = RENTAL_PACKAGES.find(p => p.company === 'AutoPASS 自购');
    const packageCost = cheapest * tripDays;
    const diff = packageCost - total;
    if (diff > 50) {
      vsPackage.textContent = `省${formatCurrency(diff, 'NOK')}`;
      vsPackage.className = 'ts-value ts-save';
    } else if (diff < -50) {
      vsPackage.textContent = `多花${formatCurrency(Math.abs(diff), 'NOK')}`;
      vsPackage.className = 'ts-value ts-lose';
    } else {
      vsPackage.textContent = '≈ 持平';
      vsPackage.className = 'ts-value';
    }
  } else {
    vsPackage.textContent = '添加路段';
    vsPackage.className = 'ts-value ts-warn';
  }

  if (entries.length === 0) {
    list.innerHTML = '';
    empty.classList.remove('hidden');
    document.getElementById('toll-compare-section').classList.add('hidden');
    return;
  }
  empty.classList.add('hidden');

  list.innerHTML = entries.map(e => {
    const road = NORWAY_TOLL_ROADS.find(r => r.id === e.roadId);
    const icon = TOLL_TYPE_ICONS[road?.type] || '🚗';
    return `
      <div class="toll-item" onclick="tollDetail('${e.id}')">
        <div class="ti-row1">
          <div class="ti-icon ${road?.type || 'city_ring'}">${icon}</div>
          <div class="ti-body">
            <div class="ti-road">${e.roadName}</div>
            <div class="ti-meta">${e.crossings} 次 · ${e.vehicleType === 'ev' ? '⚡电动车' : '⛽燃油车'}${e.isRush ? ' · 🕐高峰' : ''}</div>
          </div>
          <div class="ti-amount">${formatCurrency(e.estimatedCost, 'NOK')}</div>
        </div>
        ${e.notes ? `<div class="ti-row2">📝 ${e.notes}</div>` : ''}
      </div>
    `;
  }).join('');

  // 渲染对比表
  renderTollComparison(total, tripDays);
}

function promptTripDays() {
  const stored = localStorage.getItem('schengen_trip_days');
  if (stored) return parseInt(stored, 10) || 0;
  return 0;
}

function renderTollComparison(actualTotal, tripDays) {
  const section = document.getElementById('toll-compare-section');
  if (tripDays <= 0 || actualTotal <= 0) {
    section.classList.add('hidden');
    return;
  }
  section.classList.remove('hidden');

  const content = document.getElementById('toll-compare-content');
  const cheapestPackage = Math.min(...RENTAL_PACKAGES.filter(p => p.company !== 'AutoPASS 自购').map(p => p.daily));
  const autopassTag = RENTAL_PACKAGES.find(p => p.company === 'AutoPASS 自购');

  content.innerHTML = `
    <table class="toll-compare-table">
      <tr><th>方案</th><th>${tripDays} 天费用</th><th>vs 实际</th></tr>
      ${RENTAL_PACKAGES.map(p => {
        const cost = p.daily * tripDays;
        const diff = cost - actualTotal;
        const cls = diff > 50 ? 'save' : diff < -50 ? 'lose' : '';
        const label = diff > 50 ? `省 ${formatCurrency(diff, 'NOK')}` :
                      diff < -50 ? `多花 ${formatCurrency(Math.abs(diff), 'NOK')}` : '≈ 持平';
        return `<tr>
          <td>${p.company}${p.company === 'AutoPASS 自购' ? ' ⭐' : ''}</td>
          <td class="highlight">${formatCurrency(cost, 'NOK')}</td>
          <td class="${cls}">${label}</td>
        </tr>`;
      }).join('')}
    </table>
    <div style="margin-top:8px;display:flex;gap:8px;align-items:center">
      <button class="btn-secondary" style="font-size:12px;padding:6px 12px" onclick="tollSetDays()">📅 修改行程天数</button>
    </div>
    <div class="toll-compare-note">
      出租公司套餐含无限次过路+管理费。AutoPASS tag 另租约 35 NOK/天，过路费按实际 8 折另计。
      数据基于 2026 年公开费率估算，实际费用可能因路线、时段和车辆类型而异。
    </div>
  `;
}

function tollSetDays() {
  const current = promptTripDays() || 7;
  const input = prompt(`您的挪威自驾行程共几天？\n（用于估算租车套餐总价）`, current);
  if (input === null) return;
  const days = parseInt(input, 10);
  if (!days || days < 1) { alert('请输入有效天数'); return; }
  localStorage.setItem('schengen_trip_days', String(days));
  renderToll();
}

async function tollAdd() {
  const currentDays = promptTripDays();
  const daysHtml = currentDays > 0
    ? `<p style="font-size:13px;color:var(--text-secondary);margin-bottom:12px">当前行程: ${currentDays} 天 · <a href="#" onclick="tollSetDays();return false" style="color:var(--primary)">修改</a></p>`
    : `<p style="font-size:13px;color:var(--warning);margin-bottom:12px">⚠️ 建议先设置行程天数，用于套餐对比 · <a href="#" onclick="tollSetDays();return false" style="color:var(--primary)">设置</a></p>`;

  const roadOptions = NORWAY_TOLL_ROADS.map(r => {
    const icon = TOLL_TYPE_ICONS[r.type] || '';
    const priceInfo = `ICE ${formatCurrency(r.price.ice, 'NOK')} / EV ${formatCurrency(r.price.ev, 'NOK')}`;
    return `<option value="${r.id}">${icon} ${r.name} — ${priceInfo}</option>`;
  }).join('');

  modalOpen(`
    <div class="modal-title">添加过路段</div>
    ${daysHtml}
    <div class="modal-field">
      <label>收费路段</label>
      <select id="m-toll-road" onchange="tollRoadChanged()">${roadOptions}</select>
    </div>
    <div id="m-toll-road-info" style="font-size:12px;color:var(--text-secondary);margin-bottom:12px;padding:8px;background:var(--bg);border-radius:8px"></div>
    <div class="modal-field">
      <label>通行次数</label>
      <input id="m-toll-crossings" type="number" min="1" max="100" value="1">
    </div>
    <div class="modal-field">
      <label>车辆类型</label>
      <select id="m-toll-vehicle">
        <option value="ice">⛽ 燃油车 / 混动</option>
        <option value="ev">⚡ 电动车</option>
      </select>
    </div>
    <div class="modal-field">
      <label>时段</label>
      <select id="m-toll-rush">
        <option value="normal">🕐 普通时段</option>
        <option value="rush">🔴 高峰时段</option>
      </select>
    </div>
    <div class="modal-field">
      <label>备注（可选）</label>
      <textarea id="m-toll-notes" placeholder="e.g. 进出奥斯陆各一次" maxlength="100"></textarea>
    </div>
    <div class="modal-actions">
      <button class="btn-secondary" onclick="modalClose()">取消</button>
      <button class="btn-primary" onclick="tollSave()">保存</button>
    </div>
  `);
  tollRoadChanged();
}

function tollRoadChanged() {
  const id = document.getElementById('m-toll-road').value;
  const road = NORWAY_TOLL_ROADS.find(r => r.id === id);
  const info = document.getElementById('m-toll-road-info');
  if (!road) { info.textContent = ''; return; }
  const rushNote = road.hasRush ? `· 🕐高峰 ${road.rushPrice.ice}/${road.rushPrice.ev} NOK` : '';
  info.innerHTML = `
    <strong>${road.name}</strong> (${road.city})<br>
    基准价: ICE ${road.price.ice} NOK / EV ${road.price.ev} NOK ${rushNote}<br>
    ${road.note ? `📌 ${road.note}` : ''}
  `;
  // 更新高峰选项可用性
  const rushSelect = document.getElementById('m-toll-rush');
  rushSelect.disabled = !road.hasRush;
  if (!road.hasRush) rushSelect.value = 'normal';
}

async function tollSave() {
  const roadId = document.getElementById('m-toll-road').value;
  const road = NORWAY_TOLL_ROADS.find(r => r.id === roadId);
  if (!road) { alert('请选择路段'); return; }

  const crossings = parseInt(document.getElementById('m-toll-crossings').value, 10);
  if (!crossings || crossings < 1) { alert('请输入有效次数'); return; }

  const vehicleType = document.getElementById('m-toll-vehicle').value;
  const isRush = document.getElementById('m-toll-rush').value === 'rush';
  const notes = document.getElementById('m-toll-notes').value.trim();

  // 计算费用
  let unitPrice;
  if (isRush && road.hasRush) {
    unitPrice = vehicleType === 'ev' ? road.rushPrice.ev : road.rushPrice.ice;
  } else {
    unitPrice = vehicleType === 'ev' ? road.price.ev : road.price.ice;
  }
  const estimatedCost = unitPrice * crossings;

  const entry = {
    id: uuid(),
    roadId: road.id,
    roadName: road.name,
    vehicleType,
    isRush,
    crossings,
    unitPrice,
    estimatedCost,
    notes,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  await dbPut('tollentries', entry);

  // 如果还没设置行程天数，提示
  if (!promptTripDays()) {
    setTimeout(() => {
      if (confirm('📅 是否设置自驾行程天数？设置后可以对比租车套餐是否划算。')) {
        tollSetDays();
      }
    }, 300);
  }

  modalClose();
  renderToll();
}

async function tollDetail(id) {
  const entry = await dbGet('tollentries', id);
  if (!entry) return;

  const road = NORWAY_TOLL_ROADS.find(r => r.id === entry.roadId);
  const vehicleLabel = entry.vehicleType === 'ev' ? '⚡电动车' : '⛽燃油车';
  const timeLabel = entry.isRush ? '🔴高峰' : '🕐普通时段';
  const icon = TOLL_TYPE_ICONS[road?.type] || '🚗';

  modalOpen(`
    <div class="modal-title">${icon} ${entry.roadName}</div>
    <div style="font-size:24px;font-weight:700;margin-bottom:8px">${formatCurrency(entry.estimatedCost, 'NOK')}</div>
    <p style="font-size:14px;color:var(--text-secondary);margin-bottom:4px">
      ${entry.crossings} 次 × ${formatCurrency(entry.unitPrice, 'NOK')}/次
    </p>
    <p style="font-size:14px;color:var(--text-secondary);margin-bottom:4px">
      ${vehicleLabel} · ${timeLabel}
    </p>
    ${road?.note ? `<p style="font-size:13px;color:var(--text-tertiary);margin-top:4px">📌 ${road.note}</p>` : ''}
    ${entry.notes ? `<p style="font-size:13px;color:var(--text-secondary);margin-top:8px">📝 ${entry.notes}</p>` : ''}
    <div class="modal-actions">
      <button class="btn-danger" onclick="tollDeleteConfirm('${entry.id}')">🗑 删除</button>
      <button class="btn-secondary" onclick="modalClose()">关闭</button>
    </div>
  `);
}

async function tollDeleteConfirm(id) {
  if (!confirm('确定删除此过路记录？')) return;
  await dbDelete('tollentries', id);
  modalClose();
  renderToll();
}

// ============================================================
// 11. 模态框系统
// ============================================================
function modalOpen(html) {
  document.getElementById('modal-body').innerHTML = html;
  document.getElementById('modal-overlay').classList.remove('hidden');
}

function modalClose() {
  document.getElementById('modal-overlay').classList.add('hidden');
  // 清除图片待存
  vaultPendingPhoto = null;
  taxPendingPhoto = null;
}

// ============================================================
// 12. 图片查看器
// ============================================================
function imageViewerOpen(src) {
  document.getElementById('iv-img').src = src;
  document.getElementById('image-viewer').classList.remove('hidden');
}

function imageViewerClose() {
  document.getElementById('image-viewer').classList.add('hidden');
  document.getElementById('iv-img').src = '';
}

// ============================================================
// 13. 标签栏键盘支持
// ============================================================
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    if (!document.getElementById('image-viewer').classList.contains('hidden')) {
      imageViewerClose();
    } else if (!document.getElementById('modal-overlay').classList.contains('hidden')) {
      modalClose();
    }
  }
});

// ============================================================
// 14. 初始化
// ============================================================
async function init() {
  // 注册 Service Worker
  if ('serviceWorker' in navigator) {
    try {
      await navigator.serviceWorker.register('./sw.js');
      console.log('SW registered');
    } catch (e) {
      console.warn('SW registration failed:', e);
    }
  }

  // 从 hash 恢复视图
  const view = location.hash.slice(1) || 'home';
  if (['home','emergency','vault','taxrefund','toll'].includes(view)) {
    navigate(view);
  } else {
    navigate('home');
  }
}

document.addEventListener('DOMContentLoaded', init);
