'use strict';

// ⚠️ ЗАМЕНИ НА СВОЙ ЮЗЕРНЕЙМ (без @)
const TELEGRAM_USERNAME = 'PF_Store_manager';
// Юзернейм бота, через которого открывается мини-приложение (без @).
// Если заполнить, гостю в профиле появится кнопка «Открыть в Telegram».
const TELEGRAM_BOT_USERNAME = 'PF_Store22_bot';
const STORE_NAME = 'PF Store';
const STORE_TIMEZONE = 'Asia/Barnaul';
const STORE_UTC_OFFSET_HOURS = 7;
const STORE_OPEN_HOUR = 10;
const STORE_CLOSE_HOUR = 21;

// Если сюда вставить URL бесплатного Cloudflare Worker,
// избранное будет уходить менеджеру автоматически.
// Пока пусто — работает кнопка «Отправить менеджеру».
const FAVORITES_ENDPOINT = '';

// URL Cloudflare Worker для синхронизации заказов между устройствами.
// Пока пусто — история заказов хранится только на этом устройстве.
const ORDERS_ENDPOINT = 'https://pf-store-orders.vegnette.workers.dev';

// Telegram-аккаунты менеджера. Username — без @.
// ВАЖНО: это только интерфейс. Настоящая защита статусов возможна
// лишь на сервере (Cloudflare Worker), который проверяет initData.
const MANAGER_USERNAMES = ['pf_store_manager'];
const MANAGER_IDS = [5352101935];
const MANAGER_QUERY_PARAM = 'manager';

const CATEGORY_LABELS = {
  watches: 'часы',
  headphones: 'наушники',
  glasses: 'очки',
  accessories: 'аксессуары'
};

const GIFT_LABELS = {
  case: 'Чехол',
  cable: 'Провод',
  strap: 'Ремешок'
};

const NO_PHOTO = './images/no-photo.svg';
const SORT_MODES = ['popular', 'price-asc', 'price-desc', 'discount', 'new'];
const MAX_PRODUCT_PHOTOS = 10;
const KIT_TOTAL_PHOTOS = 9;
const KIT_OWN_PHOTOS = 1;
const MAX_VIDEO_UPLOAD_BYTES = 120 * 1024 * 1024;
// Фиксированная предоплата за бронь — без процентов и комиссий.
const RESERVATION_DEPOSIT_RUB = 100;
// Большое видео грузим кусками: 6 МБ — компромисс между числом запросов
// и тем, чтобы каждый кусок точно влезал в лимит KV.
const VIDEO_CHUNK_SIZE = 6 * 1024 * 1024;

// Напоминание о незавершённом заказе
const CART_SNAPSHOT_KEY = 'pf_cart_snapshot';
const CART_NUDGE_KEY = 'pf_cart_nudge_dismissed';
const HIDDEN_PRODUCTS_KEY = 'pf_hidden_products';
const RESUME_MIN_AGE = 30 * 60 * 1000;
const RESUME_MAX_AGE = 7 * 24 * 60 * 60 * 1000;
const RESUME_SNOOZE = 3 * 24 * 60 * 60 * 1000;

// --- СОСТОЯНИЕ ---
let tg = window.Telegram?.WebApp || null;
let products = [];
// Все комплекты из Worker (включая неполные/невалидные — их видит только
// менеджер в панели правок). В products попадают лишь валидные комплекты.
let kits = [];
let productsLoaded = false;
let stockOverrides = {};
let productOverrides = {};
let hiddenProductIds = [];
let currentCategory = 'all';
let searchQuery = '';
let currentView = 'home';
let currentUser = null;

let cart = [];
let favorites = safeLoadFavorites();
let sortMode = localStorage.getItem('pf_sort') || 'popular';
let filters = { priceMin: null, priceMax: null, inStockOnly: false, kitsOnly: false };
let hasShownQtyDiscountToast = false;
let currentProductId = null;
let confirmCallback = null;
let confirmReturnFocus = null;
let favoritesReportTimer = null;
let deepLinkHandled = false;
let recentIds = [];
let priceDrops = {};
let installPromptEvent = null;
let focusReturnTarget = null;

// --- ПРОМОКОДЫ ---
let myPromoCode = localStorage.getItem('pf_promo_code');
let promoUsed = localStorage.getItem('pf_promo_used') === 'true';
let appliedPromoPercent = Number(localStorage.getItem('pf_promo_applied') || 0);

// --- ЗАКАЗЫ ---
let orders = [];
let isManager = false;
let ordersLoading = false;

// --- МОДАЛЬНЫЕ ОКНА ---
const modalStack = [];
let descRequest = null;

// --- ОТЗЫВЫ ТОВАРА ---
// Кеш по ID товара. Отзывы приходят из Worker и только от менеджера,
// который переслал боту реальное сообщение клиента.
const productReviews = new Map();
const productReviewsRequests = new Map();
let reviewsModalProduct = null;

// --- АНАЛИТИКА ВОРОНКИ ---
// События копятся в очереди и уходят пачками, чтобы не тратить лимит
// запросов и записей KV на каждый клик. Сбой аналитики не влияет на магазин.
const ANALYTICS_TRACK_URL = ORDERS_ENDPOINT ? `${ORDERS_ENDPOINT}/track` : '';
const ANALYTICS_VISITOR_KEY = 'pf_visitor_id';
const ANALYTICS_FLUSH_DELAY = 15000;
const ANALYTICS_MAX_QUEUE = 60;
const analyticsQueue = [];
const analyticsRecent = new Map();
let analyticsTimer = null;
let analyticsReady = false;

// --- ПФ ПАНЕЛЬ (МЕНЕДЖЕР) ---
let managerPanelData = null;
let managerPanelFetchedAt = 0;
let managerPanelLoading = false;
let managerPanelTab = 'overview';
let managerCosts = {};
let diagnosticsData = null;
let diagnosticsFetchedAt = 0;
let diagnosticsLoading = false;
let pfContentProductId = null;
let trafficSource = '';
const TRAFFIC_SOURCE_KEY = 'pf_traffic_source';

// --- ЭФФЕКТЫ ---
let catalogAnimated = false;const soundState = {
  enabled: localStorage.getItem('pf_sound') !== 'off',
  ctx: null
};

// --- КАРУСЕЛЬ БАННЕРОВ ---

const fallbackProducts = [
  { id: 1, category: 'watches', title: 'Apple Watch S11 46mm', price: 1500, oldPrice: 3000, stock: 3, badges: ['hit'], desc_file: './images/Watch 11/1.txt', images: ['./images/Watch 11/1.jpg'], gift_desc: '🎁 Ремешок в подарок!' }
];

// ============================================================
// ХЕЛПЕРЫ
// ============================================================

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[char]));
}

function formatPrice(value) {
  const num = Number(value);
  return `${(Number.isFinite(num) ? Math.round(num) : 0).toLocaleString('ru-RU')} ₽`;
}

// --- АНАЛИТИКА ВОРОНКИ: ОТПРАВКА ---

function getAnalyticsVisitorId() {
  try {
    const stored = localStorage.getItem(ANALYTICS_VISITOR_KEY);
    if (stored && /^[a-f0-9-]{8,36}$/i.test(stored)) return stored;

    const bytes = new Uint8Array(16);
    if (window.crypto?.getRandomValues) window.crypto.getRandomValues(bytes);
    else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);

    const id = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
    localStorage.setItem(ANALYTICS_VISITOR_KEY, id);
    return id;
  } catch (error) {
    return '';
  }
}

function scheduleAnalyticsFlush() {
  if (analyticsTimer) return;
  analyticsTimer = setTimeout(() => {
    analyticsTimer = null;
    flushAnalytics();
  }, ANALYTICS_FLUSH_DELAY);
}

function getTrafficSource() {
  if (trafficSource) return trafficSource;
  try {
    const params = new URLSearchParams(location.search);
    let src = params.get('src') || params.get('utm_source') || '';
    if (!src) {
      const startParam = ensureTelegramApp?.()?.initDataUnsafe?.start_param || '';
      if (startParam && String(startParam).toLowerCase() !== 'manager') src = startParam;
    }
    src = String(src || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
    if (src) {
      trafficSource = src;
      localStorage.setItem(TRAFFIC_SOURCE_KEY, JSON.stringify({ src, at: Date.now() }));
    } else {
      const stored = JSON.parse(localStorage.getItem(TRAFFIC_SOURCE_KEY) || 'null');
      if (stored?.src && Date.now() - Number(stored.at || 0) < 30 * 24 * 60 * 60 * 1000) {
        trafficSource = String(stored.src).slice(0, 40);
      } else {
        trafficSource = 'direct';
      }
    }
  } catch (error) {
    trafficSource = 'direct';
  }
  return trafficSource;
}

function flushAnalytics() {
  if (!ANALYTICS_TRACK_URL || !analyticsQueue.length) return;

  const events = analyticsQueue.splice(0, 40);
  const payload = JSON.stringify({
    visitorId: getAnalyticsVisitorId(),
    initData: tg?.initData || '',
    source: getTrafficSource(),
    events
  });

  try {
    // На закрытии страницы обычный fetch может не успеть — используем beacon.
    if (document.visibilityState === 'hidden' && navigator.sendBeacon) {
      // text/plain — простой CORS-запрос без preflight, его успевают отправить
      // при закрытии вкладки. Worker парсит тело как JSON.
      const blob = new Blob([payload], { type: 'text/plain;charset=UTF-8' });
      if (navigator.sendBeacon(ANALYTICS_TRACK_URL, blob)) return;
    }

    fetch(ANALYTICS_TRACK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
      keepalive: true
    }).catch(() => {});
  } catch (error) {
    // Аналитика не должна мешать покупке.
  }
}

function trackEvent(name, productId = '') {
  if (!ANALYTICS_TRACK_URL || isManager) return;

  const id = productId === null || productId === undefined ? '' : String(productId);

  // Повторные открытия одной карточки в течение минуты — один просмотр.
  if (name === 'product_view') {
    const key = `${name}:${id}`;
    const now = Date.now();
    if (now - (analyticsRecent.get(key) || 0) < 60 * 1000) return;
    analyticsRecent.set(key, now);
    if (analyticsRecent.size > 200) analyticsRecent.clear();
  }

  analyticsQueue.push({ name, productId: id, at: new Date().toISOString() });
  if (analyticsQueue.length > ANALYTICS_MAX_QUEUE) analyticsQueue.shift();
  scheduleAnalyticsFlush();
}

function initAnalytics() {
  if (analyticsReady) return;
  analyticsReady = true;

  getAnalyticsVisitorId();
  getTrafficSource();
  trackEvent('page_open');

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushAnalytics();
  });
  window.addEventListener('pagehide', flushAnalytics);
}

function plural(number, one, few, many) {
  const n = Math.abs(Number(number)) % 100;
  const n1 = n % 10;
  if (n > 10 && n < 20) return many;
  if (n1 > 1 && n1 < 5) return few;
  if (n1 === 1) return one;
  return many;
}

// Единое время магазина: Барнаул, UTC+7, без перехода на летнее время.
function padTime(value) {
  return String(Number(value) || 0).padStart(2, '0');
}

function getStoreDateParts(date = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('ru-RU', {
      timeZone: STORE_TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).formatToParts(date);

    const read = type => {
      const raw = parts.find(part => part.type === type)?.value;
      return raw == null ? NaN : Number(raw);
    };

    const result = {
      year: read('year'),
      month: read('month'),
      day: read('day'),
      hours: read('hour') % 24,
      minutes: read('minute')
    };

    if (Object.values(result).every(Number.isFinite)) return result;
  } catch (error) {
    // Ниже — фиксированный UTC+7, если Intl недоступен.
  }

  const shifted = new Date(date.getTime() + STORE_UTC_OFFSET_HOURS * 60 * 60 * 1000);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hours: shifted.getUTCHours(),
    minutes: shifted.getUTCMinutes()
  };
}

function getStoreMinutes(date = new Date()) {
  const parts = getStoreDateParts(date);
  return parts.hours * 60 + parts.minutes;
}

function getStoreHour(date = new Date()) {
  return getStoreDateParts(date).hours;
}

function isStoreOpen(date = new Date()) {
  const minutes = getStoreMinutes(date);
  return minutes >= STORE_OPEN_HOUR * 60 && minutes < STORE_CLOSE_HOUR * 60;
}

function formatStoreDateTime(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const parts = getStoreDateParts(date);
  return `${padTime(parts.day)}.${padTime(parts.month)}.${parts.year}, ${padTime(parts.hours)}:${padTime(parts.minutes)}`;
}

function formatStoreTime(date = new Date()) {
  const parts = getStoreDateParts(date);
  return `${padTime(parts.hours)}:${padTime(parts.minutes)}`;
}

function getProductImages(product) {
  const images = Array.isArray(product.images) ? product.images.filter(Boolean) : [];
  return images.length ? images : [NO_PHOTO];
}

function getProductColors(product) {
  if (!Array.isArray(product?.colors)) return [];

  const colors = [];
  const seen = new Set();

  product.colors.forEach(color => {
    const hex = String(color?.hex || '').trim().toLowerCase();
    if (!/^#[0-9a-f]{6}$/.test(hex)) return;
    const name = String(color?.name || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    const key = `${hex}|${name}`;
    if (seen.has(key)) return;
    seen.add(key);
    colors.push({ name, hex });
  });

  return colors.slice(0, 12);
}

// Плавный fallback для фото: WebP → JPEG → заглушка.
// Вызывается из onerror="imageFallback(this)" в разметке карточек.
function imageFallback(img) {
  if (!img) return;

  const source = img.currentSrc || img.src || '';
  const step = img.dataset.fallback || '';

  if (source.includes('no-photo.svg') || step === 'none') {
    img.onerror = null;
    return;
  }

  if (step !== 'jpg' && /\.webp(\?.*)?$/i.test(source)) {
    img.dataset.fallback = 'jpg';
    img.src = source.replace(/\.webp(\?.*)?$/i, '.jpg$1');
    return;
  }

  img.dataset.fallback = 'none';
  img.src = NO_PHOTO;
}

function getDiscount(product) {
  if (!product.oldPrice || product.oldPrice <= product.price) return 0;
  return Math.round((1 - product.price / product.oldPrice) * 100);
}

function getBadgesHtml(product) {
  const badges = Array.isArray(product.badges) ? product.badges : [];
  let html = '';
  const discount = getDiscount(product);
  if (product.kit) html += '<span class="badge-tag kit">КОМПЛЕКТ</span>';
  if (discount > 0) html += `<span class="badge-tag discount">-${discount}%</span>`;
  if (badges.includes('new')) html += '<span class="badge-tag new">NEW</span>';
  if (badges.includes('hit')) html += '<span class="badge-tag hit">ХИТ</span>';
  return html;
}

// ============================================================
// ИЗБРАННОЕ
// ============================================================

function safeLoadFavorites() {
  try {
    const parsed = JSON.parse(localStorage.getItem('pf_favorites') || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(Number)
      .filter((id, index, list) => Number.isFinite(id) && list.indexOf(id) === index);
  } catch (error) {
    return [];
  }
}

function saveFavorites() {
  try {
    localStorage.setItem('pf_favorites', JSON.stringify(favorites));
  } catch (error) {
    console.warn('Не удалось сохранить избранное:', error);
  }
  syncFavoritesToWorker();
}

function isFavorite(id) {
  return favorites.some(favoriteId => Number(favoriteId) === Number(id));
}

function getFavoriteProducts() {
  return favorites
    .map(id => products.find(product => Number(product.id) === Number(id)))
    .filter(Boolean);
}

function updateFavoriteBadge() {
  const count = favorites.length;

  const badge = document.getElementById('navFavCount');
  if (badge) {
    badge.textContent = count;
    badge.hidden = count === 0;
  }

  const profileCount = document.getElementById('profileFavCount');
  if (profileCount) {
    profileCount.textContent = count > 0
      ? `${count} ${plural(count, 'товар', 'товара', 'товаров')}`
      : 'Пока пусто';
  }

  const favoritesCount = document.getElementById('favoritesCount');
  if (favoritesCount) {
    favoritesCount.textContent = count;
    favoritesCount.hidden = count === 0;
  }
}

function updateFavoriteUI() {
  document.querySelectorAll('.card-fav').forEach(button => {
    const active = isFavorite(button.dataset.fav);
    const title = button.dataset.title || '';
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
    button.setAttribute('aria-label', active
      ? `Убрать из избранного: ${title}`
      : `Добавить в избранное: ${title}`);
  });

  const productFav = document.getElementById('productFavBtn');
  if (productFav && currentProductId != null) {
    const active = isFavorite(currentProductId);
    productFav.classList.toggle('active', active);
    productFav.setAttribute('aria-pressed', String(active));
    productFav.setAttribute('aria-label', active ? 'Убрать из избранного' : 'Добавить в избранное');
  }

  updateFavoriteBadge();

  if (productsLoaded && currentView === 'favorites') {
    renderFavorites();
  }
}

function animateFavoriteButton(id) {
  document.querySelectorAll(`.card-fav[data-fav="${Number(id)}"]`).forEach(button => {
    button.classList.remove('pop');
    void button.offsetWidth;
    button.classList.add('pop');
  });
}

function animateFavoriteBadge() {
  const badge = document.getElementById('navFavCount');
  if (!badge) return;
  badge.classList.remove('badge-pop');
  void badge.offsetWidth;
  badge.classList.add('badge-pop');
}

// ============================================================
// СЛЕЖЕНИЕ ЗА ЦЕНОЙ ИЗБРАННОГО
// ============================================================

function safeLoadJson(key, fallback) {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) || 'null');
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch (error) {
    return fallback;
  }
}

function savePriceDrops() {
  try {
    localStorage.setItem('pf_price_drops', JSON.stringify(priceDrops));
  } catch (error) {
    // приватный режим может запрещать запись
  }
}

function rememberFavoritePrice(id, price) {
  try {
    const map = safeLoadJson('pf_fav_prices', {});
    map[Number(id)] = Number(price) || 0;
    localStorage.setItem('pf_fav_prices', JSON.stringify(map));
  } catch (error) {
    // не критично
  }
}

function forgetFavoritePrice(id) {
  try {
    const map = safeLoadJson('pf_fav_prices', {});
    delete map[Number(id)];
    localStorage.setItem('pf_fav_prices', JSON.stringify(map));

    if (priceDrops[Number(id)]) {
      delete priceDrops[Number(id)];
      savePriceDrops();
    }
  } catch (error) {
    // не критично
  }
}

// Сравниваем цену при каждом запуске сайта. Показываем бейдж,
// если товар из избранного подешевел с прошлого визита.
function reconcileFavoritePrices() {
  const stored = safeLoadJson('pf_fav_prices', {});
  const nextStored = { ...stored };
  const nextDrops = {};
  let dropsFound = 0;

  favorites.forEach(id => {
    const product = products.find(item => Number(item.id) === Number(id));
    if (!product) return;

    const current = Number(product.price) || 0;
    const previous = Number(stored[id]);

    if (Number.isFinite(previous) && previous > current) {
      nextDrops[id] = previous - current;
      dropsFound += 1;
    }

    nextStored[id] = current;
  });

  // Убираем следы товаров, которых больше нет в избранном
  Object.keys(nextStored).forEach(id => {
    if (!favorites.some(favoriteId => Number(favoriteId) === Number(id))) delete nextStored[id];
  });

  priceDrops = nextDrops;

  try {
    localStorage.setItem('pf_fav_prices', JSON.stringify(nextStored));
  } catch (error) {
    // не критично
  }
  savePriceDrops();

  renderPriceDropHint();
  return dropsFound;
}

function renderPriceDropHint() {
  const hint = document.getElementById('priceDropHint');
  const profileHint = document.getElementById('profilePriceHint');
  const count = Object.keys(priceDrops).length;
  const text = count > 0
    ? `${count === 1 ? 'Подешевел' : 'Подешевели'} ${count} ${plural(count, 'товар', 'товара', 'товаров')}`
    : '';

  if (hint) {
    hint.hidden = count === 0;
    if (count > 0) hint.textContent = `${text} из избранного`;
  }

  if (profileHint) {
    profileHint.hidden = count === 0;
    profileHint.textContent = count > 0 ? `${text} · смотрите в избранном` : '';
  }
}

function notifyPriceDrops(count) {
  if (!count) return;

  const key = `pf_price_notice_${new Date().toISOString().slice(0, 10)}`;
  try {
    if (sessionStorage.getItem(key) === '1') return;
    sessionStorage.setItem(key, '1');
  } catch (error) {
    // нет sessionStorage — покажем один раз за загрузку
  }

  showToast(`📉 Цена снизилась на ${count} ${plural(count, 'товар', 'товара', 'товаров')} из избранного`, 'success');
}

function toggleFavorite(id) {
  const product = products.find(item => Number(item.id) === Number(id));
  if (!product) return;

  const wasFavorite = isFavorite(id);

  if (wasFavorite) {
    favorites = favorites.filter(favoriteId => Number(favoriteId) !== Number(id));
    forgetFavoritePrice(id);
  } else {
    favorites.push(Number(id));
    rememberFavoritePrice(id, product.price);
    trackEvent('favorite_add', id);
  }

  saveFavorites();
  updateFavoriteUI();
  animateFavoriteButton(id);
  animateFavoriteBadge();

  const image = getProductImages(product)[0];

  if (wasFavorite) {
    showNotification({
      title: 'Удалено из избранного',
      text: product.title,
      image,
      type: 'remove',
      icon: '−',
      duration: 2200,
      onClick: openFavorites
    });
    playSound('tap');
    triggerHaptic('selection');
  } else {
    showNotification({
      title: 'Добавлено в избранное',
      text: `${product.title} · ${formatPrice(product.price)}`,
      image,
      type: 'favorite',
      icon: '♥',
      duration: 2600,
      onClick: openFavorites
    });
    playSound('add');
    triggerHaptic('light');
  }

  notifyManagerAboutFavorites(wasFavorite ? 'remove' : 'add', product);
}

function buildFavoritesMessage() {
  const items = getFavoriteProducts();
  if (!items.length) return '';

  const lines = ['Здравствуйте! Меня заинтересовали товары из избранного:'];
  items.forEach(product => {
    lines.push(`• ${product.title} — ${formatPrice(product.price)} (1 шт.)`);
  });
  lines.push('');
  lines.push(`Всего: ${items.length} ${plural(items.length, 'товар', 'товара', 'товаров')} · ${items.length} шт.`);

  if (currentUser?.username) {
    lines.push(`Мой профиль: @${currentUser.username}`);
  } else if (currentUser?.first_name) {
    lines.push(`Меня зовут: ${currentUser.first_name}`);
  }

  return lines.join('\n');
}

function sendFavoritesToManager() {
  if (!favorites.length) {
    showToast('В избранном пока пусто', 'error');
    return;
  }

  const url = `https://t.me/${TELEGRAM_USERNAME}?text=${encodeURIComponent(buildFavoritesMessage())}`;
  openTelegramLink(url);
  playSound('success');
  triggerHaptic('success');
}

// «Оформить всё»: добавляем доступные товары из избранного в корзину
// и сразу открываем оформление. Нет в наличии — пропускаем с пояснением.
function checkoutAllFavorites() {
  const items = getFavoriteProducts();
  if (!items.length) {
    showToast('В избранном пока пусто', 'error');
    return;
  }

  let added = 0;
  let unavailable = 0;

  items.forEach(product => {
    const stock = Number(product.stock) || 0;
    if (stock <= 0) {
      unavailable += 1;
      return;
    }

    const existing = cart.find(item => Number(item.id) === Number(product.id));
    if (existing) {
      existing.qty = Math.min(stock, Number(existing.qty || 1) + 1);
    } else {
      cart.push({ ...product, qty: 1 });
    }
    added += 1;
  });

  if (!added) {
    showToast('Этих товаров сейчас нет в наличии', 'error');
    return;
  }

  saveCart();
  updateUI();

  if (unavailable) {
    showToast(`${unavailable} ${plural(unavailable, 'товар', 'товара', 'товаров')} нет в наличии — добавили остальные`);
  }

  playSound('success');
  triggerHaptic('success');
  openCheckout();
}

// Отправляем избранное в Worker, чтобы бот мог предупредить о снижении цены.
let favoritesSyncTimer = null;

function syncFavoritesToWorker() {
  if (!ORDERS_ENDPOINT) return;

  const initData = ensureTelegramApp()?.initData || '';
  if (!initData) return;

  const payload = JSON.stringify(favorites);
  try {
    if (localStorage.getItem('pf_favorites_synced') === payload) return;
  } catch (error) {
    // localStorage недоступен — просто синхронизируем
  }

  clearTimeout(favoritesSyncTimer);
  favoritesSyncTimer = setTimeout(() => {
    fetch(ORDERS_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'favorites', ids: favorites, initData }),
      keepalive: true
    }).then(response => {
      if (response.ok) {
        try {
          localStorage.setItem('pf_favorites_synced', payload);
        } catch (error) {
          // ignore
        }
      }
    }).catch(() => {
      // синхронизация не должна мешать покупкам
    });
  }, 3000);
}

function notifyManagerAboutFavorites(event, product) {
  if (!FAVORITES_ENDPOINT) return;

  clearTimeout(favoritesReportTimer);
  favoritesReportTimer = setTimeout(() => {
    const items = getFavoriteProducts().map(item => ({
      id: item.id,
      title: item.title,
      price: item.price,
      qty: 1
    }));

    const payload = {
      event,
      product: product ? { id: product.id, title: product.title, price: product.price } : null,
      items,
      count: items.length,
      user: currentUser ? {
        id: currentUser.id,
        first_name: currentUser.first_name,
        last_name: currentUser.last_name,
        username: currentUser.username
      } : null,
      at: new Date().toISOString()
    };

    fetch(FAVORITES_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive: true
    }).catch(() => {
      // уведомление не должно мешать покупкам
    });
  }, 700);
}

function renderFavorites() {
  const grid = document.getElementById('favoritesGrid');
  const empty = document.getElementById('favoritesEmpty');
  const actions = document.getElementById('favoritesActions');
  const summary = document.getElementById('favoritesSummary');
  const totalEl = document.getElementById('favoritesTotal');
  if (!grid || !empty || !actions) return;

  const favoriteProducts = getFavoriteProducts();
  const hasItems = favoriteProducts.length > 0;

  actions.hidden = !hasItems;
  grid.style.display = hasItems ? 'grid' : 'none';
  empty.hidden = hasItems;

  if (summary) summary.hidden = !hasItems;
  if (totalEl) {
    const total = favoriteProducts.reduce((sum, product) => sum + (Number(product.price) || 0), 0);
    totalEl.textContent = formatPrice(total);
  }

  if (!hasItems) {
    grid.innerHTML = '';
    updateFavoriteBadge();
    renderPriceDropHint();
    return;
  }

  grid.innerHTML = favoriteProducts.map(product => buildProductCard(product, {
    priceDrop: priceDrops[product.id] || 0
  })).join('');
  updateFavoriteBadge();
  renderPriceDropHint();
}

function openFavorites() {
  [...modalStack].forEach(modal => closeModal(modal));
  setView('favorites');
}

// ============================================================
// НЕДАВНО ПРОСМОТРЕННЫЕ И ПОХОЖИЕ ТОВАРЫ
// ============================================================

function safeLoadRecent() {
  try {
    const parsed = JSON.parse(localStorage.getItem('pf_recent') || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(Number)
      .filter((id, index, list) => Number.isFinite(id) && list.indexOf(id) === index)
      .slice(0, 8);
  } catch (error) {
    return [];
  }
}

function saveRecent() {
  try {
    localStorage.setItem('pf_recent', JSON.stringify(recentIds));
  } catch (error) {
    // не критично
  }
}

function addRecentProduct(id) {
  const numericId = Number(id);
  if (!Number.isFinite(numericId)) return;

  recentIds = [numericId, ...recentIds.filter(item => Number(item) !== numericId)].slice(0, 8);
  saveRecent();
  renderRecent();
}

function getRecentProducts() {
  return recentIds
    .map(id => products.find(product => Number(product.id) === Number(id)))
    .filter(Boolean)
    .slice(0, 8);
}

function renderRecent() {
  const section = document.getElementById('recentSection');
  const list = document.getElementById('recentList');
  if (!section || !list) return;

  const items = productsLoaded ? getRecentProducts() : [];
  const visible = currentView === 'home' && items.length > 0;

  section.hidden = !visible;
  if (!visible) {
    list.innerHTML = '';
    return;
  }

  list.innerHTML = items.map(product => {
    const image = getProductImages(product)[0];
    return `
      <button type="button" class="recent-card" data-recent="${product.id}"
              aria-label="Открыть товар: ${escapeHtml(product.title)}">
        <img src="${image}" alt="${escapeHtml(product.title)}" width="820" height="820" loading="lazy" decoding="async"
             onerror="imageFallback(this)">
        <span class="recent-card-title">${escapeHtml(product.title)}</span>
        <span class="recent-price">${formatPrice(product.price)}</span>
      </button>`;
  }).join('');
}

function clearRecent() {
  recentIds = [];
  saveRecent();
  renderRecent();
  showToast('История просмотров очищена');
}

function renderSimilar(product) {
  const block = document.getElementById('similarBlock');
  const list = document.getElementById('similarList');
  if (!block || !list || !product) return;

  const sameCategory = products.filter(item =>
    Number(item.id) !== Number(product.id) && item.category === product.category
  );

  const rest = products.filter(item =>
    Number(item.id) !== Number(product.id) && item.category !== product.category
  );

  const rank = item => (Number(item.stock) > 0 ? 0 : 1);
  const sorted = [
    ...sameCategory.sort((a, b) => rank(a) - rank(b) || Number(b.stock) - Number(a.stock)),
    ...rest.sort((a, b) => rank(a) - rank(b) || Number(b.stock) - Number(a.stock))
  ].slice(0, 6);

  block.hidden = sorted.length === 0;
  if (!sorted.length) {
    list.innerHTML = '';
    return;
  }

  list.innerHTML = sorted.map(item => {
    const image = getProductImages(item)[0];
    return `
      <button type="button" class="similar-card" data-similar="${item.id}"
              aria-label="Открыть похожий товар: ${escapeHtml(item.title)}">
        <img src="${image}" alt="${escapeHtml(item.title)}" width="820" height="820" loading="lazy" decoding="async"
             onerror="imageFallback(this)">
        <span class="similar-card-title">${escapeHtml(item.title)}</span>
        <span class="similar-price">${formatPrice(item.price)}</span>
      </button>`;
  }).join('');
}

function clearFavorites() {
  if (!favorites.length) return;

  openConfirm({
    title: 'Очистить избранное?',
    text: `Из избранного будут удалены все товары (${favorites.length}). Это действие нельзя отменить.`,
    confirmText: 'ОЧИСТИТЬ',
    onConfirm: () => {
      favorites = [];
      saveFavorites();
      updateFavoriteUI();
      renderFavorites();
      showToast('Избранное очищено');
      playSound('success');
      triggerHaptic('medium');
    }
  });
}

// ============================================================
// ССЫЛКИ И МЕНЕДЖЕР
// ============================================================

function openTelegramLink(url) {
  if (!url) return;
  try {
    if (tg?.openTelegramLink) {
      tg.openTelegramLink(url);
      return;
    }
  } catch (error) {
    // fallback ниже
  }
  window.open(url, '_blank', 'noopener');
}

function openManagerChat(product, query = '') {
  let text;

  if (query) {
    text = String(query);
  } else if (product) {
    const stock = Number(product.stock) || 0;
    text = stock > 0
      ? `Здравствуйте! Хочу уточнить по товару: ${product.title} — ${formatPrice(product.price)}`
      : `Здравствуйте! Хочу уточнить сроки поставки: ${product.title} — ${formatPrice(product.price)}`;
  } else {
    const search = String(query || '').trim();
    text = search
      ? `Здравствуйте! Искал(а) в каталоге «${search}», но ничего не нашлось. Подскажите, есть ли такой товар?`
      : 'Здравствуйте! Подскажите, пожалуйста, что есть в наличии.';
  }

  openTelegramLink(`https://t.me/${TELEGRAM_USERNAME}?text=${encodeURIComponent(text)}`);
  playSound('tap');
  triggerHaptic('selection');
}

// Бронь: заявка уходит менеджеру, предоплата — переводом, без комиссий.
async function reserveProduct(product) {
  if (product?.kit) {
    showToast('Комплект бронировать нельзя', 'error');
    return;
  }

  const initData = ensureTelegramApp()?.initData || '';
  if (!ORDERS_ENDPOINT || !initData) {
    showToast('Откройте сайт через Telegram, чтобы забронировать', 'error');
    return;
  }

  const button = document.getElementById('reserveBtn');
  const deposit = RESERVATION_DEPOSIT_RUB;
  if (button) {
    button.disabled = true;
    button.textContent = 'ОТПРАВЛЯЕМ…';
  }

  try {
    const response = await fetch(ORDERS_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'reserve', productId: String(product.id), initData })
    });
    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      const messages = {
        out_of_stock: 'Этого товара уже нет в наличии',
        already_reserved: 'Бронь на этот товар уже создана',
        product_missing: 'Товар не найден',
        invalid_product: 'Товар не найден'
      };
      showToast(messages[data.error] || 'Не удалось забронировать', 'error');
      return;
    }

    if (data.already) {
      showToast('Бронь уже создана — менеджер подтвердит оплату', 'error');
      return;
    }

    const amount = Number(data.reservation?.deposit) || deposit;
    showNotification({
      title: 'Бронь создана',
      text: `Предоплата ${formatPrice(amount)} — менеджеру @${TELEGRAM_USERNAME}`,
      type: 'success',
      duration: 5200
    });
    playSound('success');
    triggerHaptic('success');

    setTimeout(() => {
      openManagerChat(product, `Хочу забронировать «${product.title}». Внесу предоплату ${formatPrice(amount)}.`);
    }, 700);
  } catch (error) {
    showToast('Нет связи с сервером', 'error');
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = `ЗАБРОНИРОВАТЬ ЗА ${formatPrice(deposit)}`;
    }
  }
}

async function openStockNotify(product) {
  if (!product) return;

  if (product.kit) {
    showToast('Наличие комплекта зависит от товаров в составе', 'error');
    return;
  }

  const initData = ensureTelegramApp()?.initData || '';

  if (ORDERS_ENDPOINT && initData) {
    try {
      const response = await fetch(ORDERS_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'watch', productId: String(product.id), initData })
      });
      const data = await response.json().catch(() => ({}));

      if (response.ok) {
        playSound('success');
        triggerHaptic('success');
        showToast(
          data.canNotify === false
            ? `Готово! Осталось нажать Start в @${TELEGRAM_BOT_USERNAME} — и мы напишем о поступлении`
            : 'Готово! Напишем, как только товар появится',
          data.canNotify === false ? 'error' : 'success'
        );
        return;
      }
    } catch (error) {
      // ниже — резервный вариант через чат с менеджером
    }
  }

  const url = `${location.origin}${location.pathname}?product=${product.id}`;
  const text = `Здравствуйте! Сообщите, пожалуйста, когда появится в наличии: ${product.title} — ${formatPrice(product.price)}. Ссылка: ${url}`;

  openTelegramLink(`https://t.me/${TELEGRAM_USERNAME}?text=${encodeURIComponent(text)}`);
  playSound('tap');
  triggerHaptic('selection');
  showToast('Запрос открыт в Telegram', 'success');
}

async function loadProductOverrides() {
  if (!ORDERS_ENDPOINT) return;

  try {
    let data = null;
    let response = await fetch(`${ORDERS_ENDPOINT}/overrides`, { headers: { Accept: 'application/json' } });

    if (!response.ok) {
      // Старый Worker без /overrides: продолжаем работать с наличием.
      response = await fetch(`${ORDERS_ENDPOINT}/stock`, { headers: { Accept: 'application/json' } });
      if (!response.ok) return;
    }

    data = await response.json();
    if (data?.stock && typeof data.stock === 'object') stockOverrides = data.stock;
    if (data?.products && typeof data.products === 'object') productOverrides = data.products;
    if (Array.isArray(data?.hidden)) {
      hiddenProductIds = data.hidden.map(String);
      saveHiddenProducts();
    }

    applyProductOverrides();
  } catch (error) {
    // офлайн — остаются значения из products.json
  }
}

// Кешируем удалённые базовые товары, чтобы они не мелькали и не
// открывались по прямой ссылке до ответа Worker.
function loadCachedHiddenProducts() {
  try {
    const stored = JSON.parse(localStorage.getItem(HIDDEN_PRODUCTS_KEY) || '[]');
    hiddenProductIds = Array.isArray(stored) ? stored.map(String) : [];
  } catch (error) {
    hiddenProductIds = [];
  }
}

function saveHiddenProducts() {
  try {
    localStorage.setItem(HIDDEN_PRODUCTS_KEY, JSON.stringify(hiddenProductIds));
  } catch (error) {
    // localStorage может быть недоступен в приватном режиме
  }
}

function filterHiddenProducts() {
  if (!hiddenProductIds.length) return false;

  const hidden = new Set(hiddenProductIds);
  const before = products.length;
  products = products.filter(product => !hidden.has(String(product.id)));
  if (products.length === before) return false;

  reconcileCart();
  reconcileFavorites();
  return true;
}

function applyProductOverrides() {
  let changed = filterHiddenProducts();

  products.forEach(product => {
    // Комплекты приходят с Worker уже с учётом правок и остатка по составу;
    // собственного stock:<kitId> у них нет.
    if (product.kit) return;

    const id = String(product.id);

    const stockValue = stockOverrides[id];
    if (stockValue !== undefined && Number.isFinite(Number(stockValue))) {
      product.stock = Number(stockValue);
      changed = true;
    }

    const override = productOverrides[id];
    if (!override || typeof override !== 'object') return;

    if (typeof override.title === 'string') {
      const title = override.title.trim();
      if (title && title !== product.title) {
        product.title = title;
        product.titleOverridden = true;
        changed = true;
      }
    }

    if (Number.isFinite(Number(override.price)) && Number(override.price) > 0) {
      product.price = Number(override.price);
      changed = true;
    }

    if (override.oldPrice !== undefined && Number.isFinite(Number(override.oldPrice))) {
      product.oldPrice = Number(override.oldPrice);
      changed = true;
    }

    if (typeof override.desc === 'string') {
      const desc = override.desc.trim();
      if (desc) {
        product.desc = desc;
        product.descOverridden = true;
        changed = true;
      } else if (product.descOverridden) {
        delete product.desc;
        delete product.descOverridden;
        changed = true;
      }
    }

    if (Array.isArray(override.images) && override.images.length) {
      product.images = override.images.filter(Boolean);
      changed = true;
    }

    if (override.video !== undefined) {
      product.video = typeof override.video === 'string' ? override.video : '';
      product.videoPoster = typeof override.videoPoster === 'string' ? override.videoPoster : '';
      changed = true;
    }

    if (typeof override.gift === 'string') {
      product.gift = Object.hasOwn(GIFT_LABELS, override.gift) ? override.gift : '';
      product.gift_short = typeof override.gift_short === 'string' ? override.gift_short : '';
      product.gift_desc = typeof override.gift_desc === 'string' ? override.gift_desc : '';
      changed = true;
    }

    if (Array.isArray(override.colors)) {
      product.colors = getProductColors(override);
      product.multiColor = Boolean(override.multiColor);
      changed = true;
    }
  });

  if (!changed) return;

  renderCatalog();
  renderRecent();
  renderFavorites();
  renderResumeBanner();
  updateUI();
  updateFavoriteUI();
  if (currentView === 'edit') renderEditList();
  refreshOpenProductView();
}

function refreshOpenProductView() {
  if (currentProductId == null) return;

  const product = products.find(item => Number(item.id) === Number(currentProductId));
  const modal = document.getElementById('productModal');
  if (!product) {
    // Товар удалили, пока карточка была открыта — закрываем её.
    if (modal?.classList.contains('active')) closeModal(modal);
    currentProductId = null;
    return;
  }
  if (!modal?.classList.contains('active')) return;

  const title = document.getElementById('productTitle');
  const price = document.getElementById('productPrice');
  const oldPrice = document.getElementById('productOldPrice');
  const buyBarPrice = document.getElementById('buyBarPrice');
  const buyBarOldPrice = document.getElementById('buyBarOldPrice');
  const desc = document.getElementById('productDesc');

  if (title) title.textContent = product.title;
  if (price) price.textContent = formatPrice(product.price);
  if (oldPrice) {
    oldPrice.textContent = product.oldPrice && product.oldPrice > product.price
      ? formatPrice(product.oldPrice)
      : '';
  }
  if (buyBarPrice) buyBarPrice.textContent = formatPrice(product.price);
  if (buyBarOldPrice) {
    buyBarOldPrice.textContent = product.oldPrice && product.oldPrice > product.price
      ? formatPrice(product.oldPrice)
      : '';
    buyBarOldPrice.hidden = !buyBarOldPrice.textContent;
  }
  if (desc && product.desc) desc.textContent = product.desc;

  renderProductKitInfo(product);
  renderProductStock(product);
  updateProductSeo(product);
}


function copyText(text) {
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).catch(() => new Promise((resolve, reject) => {
      try {
        fallbackCopy(text, resolve);
      } catch (error) {
        reject(error);
      }
    }));
  }

  return new Promise((resolve, reject) => {
    try {
      fallbackCopy(text, resolve);
    } catch (error) {
      reject(error);
    }
  });
}

function shareProduct(product) {
  if (!product) return;

  trackEvent('share_product', product.id);

  const url = `${location.origin}${location.pathname}?product=${product.id}`;
  const text = `${product.title} — ${formatPrice(product.price)}`;

  playSound('tap');
  triggerHaptic('selection');

  if (tg?.openTelegramLink) {
    const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodeURIComponent(text)}`;
    openTelegramLink(shareUrl);
    return;
  }

  if (navigator.share) {
    navigator.share({ title: product.title, text, url }).catch(() => {});
    return;
  }

  copyText(url)
    .then(() => showToast('Ссылка на товар скопирована', 'success'))
    .catch(() => showToast('Не удалось скопировать ссылку', 'error'));
}

// ============================================================
// НАПОМИНАНИЕ О НЕЗАВЕРШЁННОМ ЗАКАЗЕ
// ============================================================

function saveCartSnapshot() {
  if (!cart.length) return;
  try {
    localStorage.setItem(CART_SNAPSHOT_KEY, JSON.stringify({
      ids: cart.map(item => Number(item.id)),
      at: Date.now()
    }));
  } catch (error) {
    // память браузера может быть недоступна
  }
}

function clearCartSnapshot() {
  try {
    localStorage.removeItem(CART_SNAPSHOT_KEY);
  } catch (error) {
    // ничего страшного
  }
}

function readCartSnapshot() {
  try {
    const data = JSON.parse(localStorage.getItem(CART_SNAPSHOT_KEY) || 'null');
    if (!data || !Array.isArray(data.ids) || !data.ids.length) return null;
    return { ids: data.ids.map(Number), at: Number(data.at) || 0 };
  } catch (error) {
    return null;
  }
}

function renderResumeBanner() {
  const banner = document.getElementById('resumeBanner');
  if (!banner) return;

  const snapshot = readCartSnapshot();
  if (!snapshot || !cart.length) {
    banner.hidden = true;
    return;
  }

  const age = Date.now() - snapshot.at;
  if (age < RESUME_MIN_AGE || age > RESUME_MAX_AGE) {
    banner.hidden = true;
    return;
  }

  let dismissedAt = 0;
  try {
    dismissedAt = Number(localStorage.getItem(CART_NUDGE_KEY)) || 0;
  } catch (error) {
    dismissedAt = 0;
  }
  if (dismissedAt && Date.now() - dismissedAt < RESUME_SNOOZE) {
    banner.hidden = true;
    return;
  }

  const first = cart.find(item => snapshot.ids.includes(Number(item.id))) || cart[0];
  const title = document.getElementById('resumeBannerTitle');
  const sub = document.getElementById('resumeBannerSub');

  if (title) title.textContent = `Вы остановились на ${first.title}`;
  if (sub) {
    const stock = Number(first.stock) || 0;
    sub.textContent = stock > 0 && stock <= 3
      ? `Осталось ${stock} шт. — заказ можно оформить в любое время`
      : 'Заказ можно оформить за пару секунд — в любое время';
  }

  banner.hidden = false;
}

function safeLoadCart() {
  try {
    const parsed = JSON.parse(localStorage.getItem('cart') || '[]');
    cart = Array.isArray(parsed)
      ? parsed.filter(item => item && item.id != null && Number.isFinite(Number(item.qty)))
      : [];
  } catch (error) {
    cart = [];
  }

  if (!SORT_MODES.includes(sortMode)) sortMode = 'popular';
  if (promoUsed && appliedPromoPercent > 0) {
    appliedPromoPercent = 0;
    localStorage.setItem('pf_promo_applied', '0');
  }
}

function saveCart() {
  try {
    localStorage.setItem('cart', JSON.stringify(cart));
  } catch (error) {
    console.warn('Не удалось сохранить корзину:', error);
  }

  scheduleCartSync();
}

// Отправляем корзину в Worker, чтобы бот напомнил о ней, если заказ не оформлен.
let cartSyncTimer = null;

function scheduleCartSync() {
  if (!ORDERS_ENDPOINT) return;
  if (cartSyncTimer) clearTimeout(cartSyncTimer);
  cartSyncTimer = setTimeout(syncCartToWorker, 5000);
}

async function syncCartToWorker() {
  cartSyncTimer = null;
  const initData = ensureTelegramApp()?.initData || '';
  if (!ORDERS_ENDPOINT || !initData) return;

  const items = cart.map(item => ({ id: String(item.id), qty: Number(item.qty) || 1 }));
  const payload = JSON.stringify(items);

  try {
    // Не пишем в KV одно и то же состояние корзины повторно.
    if (localStorage.getItem('pf_cart_synced') === payload) return;

    const response = await fetch(ORDERS_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'cart', initData, items })
    });

    if (response.ok) {
      try {
        localStorage.setItem('pf_cart_synced', payload);
      } catch (error) {
        // ignore
      }
    }
  } catch (error) {
    // напоминание — не критичная функция
  }
}

function triggerHaptic(type = 'light') {
  try {
    const haptics = tg?.HapticFeedback;
    if (haptics) {
      if (type === 'success' || type === 'error' || type === 'warning') {
        haptics.notificationOccurred(type);
      } else if (type === 'selection') {
        haptics.selectionChanged();
      } else {
        haptics.impactOccurred(['light', 'medium', 'heavy'].includes(type) ? type : 'light');
      }
    } else if (navigator.vibrate) {
      const patterns = {
        success: [18, 40, 18],
        error: [40, 60, 40],
        warning: [30, 50, 30],
        selection: 12,
        medium: 35,
        heavy: 50
      };
      navigator.vibrate(patterns[type] || 22);
    }
  } catch (error) {
    // вибрация не критична
  }
}

// ============================================================
// ЗВУКИ (Web Audio, без файлов)
// ============================================================

function getAudioContext() {
  if (!soundState.ctx) {
    const AudioCtor = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtor) return null;
    soundState.ctx = new AudioCtor();
  }
  if (soundState.ctx.state === 'suspended') {
    soundState.ctx.resume().catch(() => {});
  }
  return soundState.ctx;
}

function playTone(freq, duration, { type = 'sine', gain = 0.05, delay = 0, endFreq = null } = {}) {
  const ctx = getAudioContext();
  if (!ctx) return;

  const start = ctx.currentTime + delay;
  const osc = ctx.createOscillator();
  const volume = ctx.createGain();

  osc.type = type;
  osc.frequency.setValueAtTime(freq, start);
  if (endFreq) osc.frequency.exponentialRampToValueAtTime(Math.max(endFreq, 1), start + duration);

  volume.gain.setValueAtTime(0.0001, start);
  volume.gain.exponentialRampToValueAtTime(gain, start + 0.012);
  volume.gain.exponentialRampToValueAtTime(0.0001, start + duration);

  osc.connect(volume);
  volume.connect(ctx.destination);
  osc.start(start);
  osc.stop(start + duration + 0.02);
}

function playSound(name) {
  if (!soundState.enabled) return;
  try {
    if (name === 'tap') {
      playTone(520, 0.055, { gain: 0.032 });
    } else if (name === 'add') {
      playTone(660, 0.09, { gain: 0.05, type: 'triangle' });
      playTone(990, 0.13, { gain: 0.042, type: 'sine', delay: 0.055 });
    } else if (name === 'success') {
      playTone(660, 0.1, { gain: 0.045 });
      playTone(880, 0.12, { gain: 0.045, delay: 0.08 });
      playTone(1100, 0.16, { gain: 0.04, delay: 0.16 });
    } else if (name === 'error') {
      playTone(220, 0.1, { gain: 0.05, type: 'square' });
      playTone(180, 0.14, { gain: 0.04, type: 'square', delay: 0.09 });
    }
  } catch (error) {
    // звук не критичен
  }
}

function updateSoundToggle() {
  const button = document.getElementById('soundToggle');
  if (!button) return;

  button.classList.toggle('muted', !soundState.enabled);
  button.setAttribute('aria-pressed', String(soundState.enabled));
  button.setAttribute('aria-label', soundState.enabled ? 'Выключить звуковые эффекты' : 'Включить звуковые эффекты');
  button.querySelector('.sound-on')?.toggleAttribute('hidden', !soundState.enabled);
  button.querySelector('.sound-off')?.toggleAttribute('hidden', soundState.enabled);
}

function toggleSound() {
  soundState.enabled = !soundState.enabled;
  localStorage.setItem('pf_sound', soundState.enabled ? 'on' : 'off');
  updateSoundToggle();
  if (soundState.enabled) playSound('tap');
  triggerHaptic('selection');
}

// ============================================================
// УВЕДОМЛЕНИЯ В СТИЛЕ IPHONE
// ============================================================

function showNotification({ title, text = '', image = '', type = 'success', icon = '', duration = 2600, onClick = null }) {
  const stack = document.getElementById('notificationStack');
  if (!stack || !title) return;

  while (stack.children.length >= 2) {
    stack.firstElementChild.remove();
  }

  const el = document.createElement('button');
  el.type = 'button';
  el.className = `app-notification ${type}`;
  el.setAttribute('aria-label', [title, text].filter(Boolean).join('. '));
  const iconText = escapeHtml(icon || (type === 'error' ? '!' : '✓'));
  el.innerHTML = `
    <span class="app-notification-media">
      ${image
        ? `<img src="${escapeHtml(image)}" alt="">`
        : `<span class="app-notification-icon">${iconText}</span>`}
    </span>
    <span class="app-notification-body">
      <span class="app-notification-title">${escapeHtml(title)}</span>
      ${text ? `<span class="app-notification-text">${escapeHtml(text)}</span>` : ''}
    </span>
    <span class="app-notification-badge">${iconText}</span>
  `;

  let timer = null;
  const remove = () => {
    clearTimeout(timer);
    el.classList.remove('show');
    el.classList.add('hide');
    setTimeout(() => el.remove(), 220);
  };

  el.addEventListener('click', () => {
    remove();
    if (onClick) onClick();
  }, { once: true });

  stack.appendChild(el);
  requestAnimationFrame(() => el.classList.add('show'));
  timer = setTimeout(remove, duration);
}

// ============================================================
// АВАТАР И ПРИВЕТСТВИЕ
// ============================================================

function getGreetingPhrase() {
  const hour = getStoreHour();
  if (hour >= 5 && hour < 12) return 'Доброе утро';
  if (hour >= 12 && hour < 18) return 'Добрый день';
  if (hour >= 18 && hour < 23) return 'Добрый вечер';
  return 'Доброй ночи';
}

function setAvatar(el, user) {
  if (!el) return;

  const initial = String(user?.first_name || user?.username || 'Г').trim().charAt(0).toUpperCase() || 'Г';
  el.innerHTML = '';

  if (user?.photo_url) {
    const img = document.createElement('img');
    img.alt = user.first_name || 'Аватар';
    img.loading = 'lazy';
    img.decoding = 'async';

    const fallback = () => {
      el.innerHTML = `<span class="avatar-initials">${escapeHtml(initial)}</span>`;
    };

    img.addEventListener('error', fallback, { once: true });
    el.appendChild(img);
    img.src = user.photo_url;

    if (img.complete && img.naturalWidth === 0) fallback();
  } else {
    el.innerHTML = `<span class="avatar-initials">${escapeHtml(initial)}</span>`;
  }
}

function updateGreeting(user) {
  const phrase = getGreetingPhrase();
  const small = document.getElementById('greetingSmall');
  if (small) small.textContent = `${phrase.toUpperCase()},`;

  const nameEl = document.getElementById('tgUserName');
  if (nameEl) nameEl.textContent = user?.first_name ? `${user.first_name.toUpperCase()}!` : 'ГОСТЬ!';

  const logoEl = document.querySelector('.logo');
  if (logoEl) {
    const who = user?.first_name || 'гость';
    logoEl.setAttribute('aria-label', `${phrase}, ${who}! Открыть профиль`);
  }
}

function renderUserProfile(user) {
  if (!user) return;

  currentUser = user;
  updateGreeting(user);
  setAvatar(document.getElementById('headerAvatar'), user);
  setAvatar(document.querySelector('.profile-avatar'), user);

  const fullName = [user.first_name, user.last_name].filter(Boolean).join(' ').trim();
  const profileName = document.getElementById('profileName');
  if (profileName) profileName.textContent = (fullName || user.first_name || 'ПОЛЬЗОВАТЕЛЬ').toUpperCase();

  const sidebarName = document.getElementById('sidebarUserName');
  if (sidebarName) {
    sidebarName.textContent = fullName || user.first_name || (user.username ? `@${user.username}` : 'Пользователь');
  }

  const usernameEl = document.getElementById('profileUsername');
  if (usernameEl) {
    if (user.username) {
      usernameEl.textContent = `@${user.username}`;
      usernameEl.hidden = false;
    } else {
      usernameEl.hidden = true;
    }
  }
}

// ============================================================
// АНИМАЦИЯ «УЛЕТАЕТ В КОРЗИНУ»
// ============================================================

function findCartSource(id) {
  const modalImage = document.querySelector('#productModal.active .product-gallery img');
  if (modalImage) return modalImage;

  const images = document.querySelectorAll(`.card[data-id="${id}"] .img-main img`);
  for (const image of images) {
    if (image.getBoundingClientRect().width > 0) return image;
  }
  return images[0] || null;
}

function flyToCart(source) {
  if (!source) return;
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  const cartIcon = document.getElementById('cartIcon');
  const menuBtn = document.getElementById('menuToggleBtn');
  const image = source.currentSrc || source.src;
  if (!image) return;

  const from = source.getBoundingClientRect();
  let cartRect = cartIcon?.getBoundingClientRect();
  if (!cartRect || !cartRect.width || cartRect.right <= 0 || cartRect.left >= window.innerWidth) {
    cartRect = menuBtn?.getBoundingClientRect();
  }
  const to = cartRect;
  if (!to || !to.width || !from.width || !from.height) return;
  if (from.bottom < 0 || from.top > window.innerHeight || from.right < 0 || from.left > window.innerWidth) return;

  const clone = document.createElement('img');
  clone.src = image;
  clone.alt = '';
  clone.className = 'fly-thumb';
  clone.style.top = `${from.top}px`;
  clone.style.left = `${from.left}px`;
  clone.style.width = `${from.width}px`;
  clone.style.height = `${from.height}px`;
  document.body.appendChild(clone);

  const dx = to.left + to.width / 2 - (from.left + from.width / 2);
  const dy = to.top + to.height / 2 - (from.top + from.height / 2);

  try {
    const animation = clone.animate([
      { transform: 'translate(0, 0) scale(1)', opacity: 1, borderRadius: '12px' },
      { transform: `translate(${dx * 0.55}px, ${dy * 0.35 - 40}px) scale(0.5)`, opacity: 0.9, offset: 0.55 },
      { transform: `translate(${dx}px, ${dy}px) scale(0.1)`, opacity: 0, borderRadius: '50%' }
    ], {
      duration: 520,
      easing: 'cubic-bezier(0.2, 0.7, 0.3, 1)'
    });
    animation.onfinish = () => clone.remove();
  } catch (error) {
    clone.remove();
  }
}

function showToast(message, type = '') {
  const container = document.getElementById('toastContainer');
  if (!container) return;

  while (container.children.length >= 3) {
    container.firstElementChild.remove();
  }

  const toast = document.createElement('div');
  toast.className = 'toast' + (type ? ` ${type}` : '');
  toast.textContent = message;
  container.appendChild(toast);
  setTimeout(() => toast.remove(), 3000);
}

// ============================================================
// МОДАЛЬНЫЕ ОКНА
// ============================================================

const modalFocusReturn = new WeakMap();

function getFocusable(container) {
  if (!container) return [];
  return Array.from(container.querySelectorAll(
    'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
  )).filter(el => el.offsetParent !== null || el === document.activeElement);
}

function openModal(target) {
  const el = typeof target === 'string' ? document.getElementById(target) : target;
  if (!el) return;

  if (!el.classList.contains('active')) {
    modalFocusReturn.set(el, document.activeElement);
  }

  el.classList.add('active');
  el.removeAttribute('aria-hidden');
  if (!modalStack.includes(el)) modalStack.push(el);
  document.body.classList.add('modal-open');
  updateBackButton();

  if (!el.id.startsWith('confirm')) {
    requestAnimationFrame(() => {
      if (!modalStack.length || modalStack[modalStack.length - 1] !== el) return;
      if (el.contains(document.activeElement) && document.activeElement !== document.body) return;
      const focusable = getFocusable(el);
      (focusable[0] || el).focus({ preventScroll: true });
    });
  }
}

function closeModal(target) {
  const el = typeof target === 'string' ? document.getElementById(target) : target;
  if (!el) return;

  const wasActive = el.classList.contains('active');

  el.classList.remove('active');
  el.setAttribute('aria-hidden', 'true');
  if (el.id === 'productModal') {
    el.querySelectorAll('video').forEach(video => video.pause());
  }
  if (el.id === 'reviewsModal') {
    reviewsModalProduct = null;
  }
  const index = modalStack.indexOf(el);
  if (index !== -1) modalStack.splice(index, 1);

  if (!modalStack.length) {
    document.body.classList.remove('modal-open');
  }

  if (el.id === 'confirmModal') {
    confirmCallback = null;
    const returnFocus = confirmReturnFocus;
    confirmReturnFocus = null;
    if (returnFocus && typeof returnFocus.focus === 'function' && document.contains(returnFocus)) {
      setTimeout(() => returnFocus.focus({ preventScroll: true }), 50);
    }
  } else if (wasActive) {
    const returnFocus = modalFocusReturn.get(el);
    if (returnFocus && typeof returnFocus.focus === 'function' && document.contains(returnFocus)) {
      setTimeout(() => returnFocus.focus({ preventScroll: true }), 50);
    }
  }

  if (el.id === 'productModal') {
    resetProductSeo();
    renderRecent();
  }

  updateBackButton();
}

function trapModalFocus(event) {
  if (event.key !== 'Tab' || !modalStack.length) return;

  const top = modalStack[modalStack.length - 1];
  const focusable = getFocusable(top);

  if (!focusable.length) {
    event.preventDefault();
    top.focus({ preventScroll: true });
    return;
  }

  const first = focusable[0];
  const last = focusable[focusable.length - 1];

  if (event.shiftKey) {
    if (document.activeElement === first || !top.contains(document.activeElement)) {
      event.preventDefault();
      last.focus({ preventScroll: true });
    }
  } else if (document.activeElement === last || !top.contains(document.activeElement)) {
    event.preventDefault();
    first.focus({ preventScroll: true });
  }
}

function handleGlobalKeydown(event) {
  if (event.key === 'Escape') {
    const sidebar = document.getElementById('appSidebar');
    if (sidebar?.classList.contains('open')) {
      event.preventDefault();
      closeSidebar();
      return;
    }
    if (modalStack.length) {
      event.preventDefault();
      closeTopModal();
      return;
    }
  }
  trapModalFocus(event);
}

const CONFIRM_ICONS = {
  trash: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path><line x1="10" y1="11" x2="10" y2="17"></line><line x1="14" y1="11" x2="14" y2="17"></line></svg>',
  send: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"></line><polygon points="22 2 15 22 11 13 2 9 22 2"></polygon></svg>'
};

// Брендированное подтверждение действий
function openConfirm({ title, text, confirmText = 'ПОДТВЕРДИТЬ', onConfirm = null, icon = 'trash' }) {
  const modal = document.getElementById('confirmModal');
  if (!modal) {
    if (onConfirm && window.confirm(title || 'Подтвердить действие?')) onConfirm();
    return;
  }

  confirmCallback = onConfirm;
  confirmReturnFocus = document.activeElement;

  const titleEl = document.getElementById('confirmTitle');
  const textEl = document.getElementById('confirmText');
  const okBtn = document.getElementById('confirmOk');
  const iconEl = modal.querySelector('.confirm-icon');

  if (titleEl) titleEl.textContent = title || 'Подтвердить действие?';
  if (textEl) textEl.textContent = text || 'Это действие нельзя отменить.';
  if (okBtn) okBtn.textContent = confirmText;
  if (iconEl) {
    iconEl.innerHTML = CONFIRM_ICONS[icon] || CONFIRM_ICONS.trash;
    iconEl.classList.toggle('send', icon === 'send');
  }

  openModal(modal);
  requestAnimationFrame(() => {
    document.getElementById('confirmCancel')?.focus({ preventScroll: true });
  });
}

function closeConfirm() {
  closeModal('confirmModal');
}

function runConfirm() {
  const callback = confirmCallback;
  closeModal('confirmModal');
  if (callback) callback();
}

function closeTopModal() {
  const top = modalStack[modalStack.length - 1];
  if (top) closeModal(top);
}

function updateBackButton() {
  if (!tg?.BackButton) return;
  try {
    const sidebarOpen = document.getElementById('appSidebar')?.classList.contains('open');
    if (modalStack.length || sidebarOpen) tg.BackButton.show();
    else tg.BackButton.hide();
  } catch (error) {
    // Telegram может не поддерживать BackButton
  }
}

function initBackButton() {
  if (!tg?.BackButton) return;
  try {
    tg.BackButton.onClick(() => {
      const sidebar = document.getElementById('appSidebar');
      if (sidebar?.classList.contains('open')) {
        closeSidebar();
        return;
      }
      closeTopModal();
    });
  } catch (error) {
    // ignore
  }
}

function openCart() {
  trackEvent('cart_open');
  renderCartItems();
  openModal('cartModal');
  playSound('tap');
  triggerHaptic('selection');
}

// ============================================================
// TELEGRAM
// ============================================================

function ensureTelegramApp() {
  if (!tg && window.Telegram?.WebApp) tg = window.Telegram.WebApp;
  return tg;
}

function parseInitDataUser(initData) {
  if (!initData || typeof initData !== 'string') return null;
  try {
    const raw = new URLSearchParams(initData).get('user');
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (error) {
    return null;
  }
}

function readTelegramUser() {
  const app = ensureTelegramApp();
  if (!app) return null;

  const direct = app.initDataUnsafe?.user;
  if (direct && (direct.id || direct.first_name)) return direct;

  const parsed = parseInitDataUser(app.initData);
  if (parsed && (parsed.id || parsed.first_name)) return parsed;

  return null;
}

function isTelegramEnvironment() {
  const app = ensureTelegramApp();
  if (!app) return false;
  if (app.initData) return true;
  const platform = String(app.platform || '').toLowerCase();
  return Boolean(platform) && platform !== 'unknown';
}

function detectManager(user) {
  if (!user) {
    try {
      const params = new URLSearchParams(location.search);
      return params.get(MANAGER_QUERY_PARAM) === '1';
    } catch (error) {
      return false;
    }
  }

  const username = String(user.username || '').toLowerCase();
  if (username && MANAGER_USERNAMES.includes(username)) return true;
  if (MANAGER_IDS.some(id => String(id) === String(user.id))) return true;

  const startParam = ensureTelegramApp()?.initDataUnsafe?.start_param;
  if (String(startParam || '').toLowerCase() === 'manager') return true;

  try {
    return new URLSearchParams(location.search).get(MANAGER_QUERY_PARAM) === '1';
  } catch (error) {
    return false;
  }
}

function setTelegramStatus(state) {
  const el = document.getElementById('profileTelegramLine');
  if (!el) return;
  const hint = document.getElementById('profileTelegramHint');
  if (hint) hint.hidden = state === 'connected';

  el.classList.remove('connected', 'error');

  if (state === 'connected') {
    el.classList.add('connected');
    el.textContent = isManager ? 'Telegram · менеджер' : 'Telegram подключён';
    el.title = currentUser?.username ? `@${currentUser.username}` : 'Профиль Telegram активен';
  } else if (state === 'error') {
    el.classList.add('error');
    el.textContent = 'Telegram не ответил';
    el.title = 'Данные профиля не пришли. Перезапустите мини-приложение.';
  } else {
    el.textContent = TELEGRAM_BOT_USERNAME ? 'Открыть в Telegram' : 'Откройте через Telegram';
    el.title = 'Имя и аватар подтягиваются только в мини-приложении Telegram';
  }
}

function initTelegramBanner() {
  const banner = document.getElementById('tgBanner');
  if (!banner) return;

  const dismissed = localStorage.getItem('pf_tg_banner') === 'off';
  const inTelegram = isTelegramEnvironment() || /Telegram/i.test(navigator.userAgent);

  if (dismissed || inTelegram) {
    banner.hidden = true;
    return;
  }

  const closeBtn = document.getElementById('tgBannerClose');
  if (closeBtn) {
    closeBtn.addEventListener('click', () => {
      banner.hidden = true;
      localStorage.setItem('pf_tg_banner', 'off');
    });
  }

  banner.hidden = false;
}

function applyManagerUI() {
  const roleEl = document.getElementById('profileRole');
  const subtitleEl = document.getElementById('profileSubtitle');
  if (roleEl) roleEl.hidden = !isManager;
  if (subtitleEl) subtitleEl.textContent = isManager ? 'Менеджер PF Store' : 'Покупатель PF Store';

  document.body.classList.toggle('manager-mode', isManager);

  const editTab = document.getElementById('navEditTab');
  if (editTab) editTab.hidden = !isManager;

  const managerSection = document.getElementById('sidebarManagerSection');
  if (managerSection) managerSection.hidden = !isManager;

  const sidebarRoleSub = document.getElementById('sidebarRoleSub');
  if (sidebarRoleSub) sidebarRoleSub.textContent = isManager ? 'Панель менеджера' : 'Меню магазина';

  const sidebarUserName = document.getElementById('sidebarUserName');
  if (sidebarUserName && !currentUser) {
    sidebarUserName.textContent = isManager ? 'Менеджер' : 'Гость';
  }

  ['navFavoritesTab', 'navCartTab', 'navAboutTab'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.hidden = isManager;
  });

  ['profileCartBtn', 'profileFavoritesBtn'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.hidden = isManager;
  });

  if (isManager && ['favorites', 'about'].includes(currentView)) setView('home');
  if (!isManager && currentView === 'edit') setView('home');
  if (isManager) loadManagerInbox();
}

function applyTelegramUser(user) {
  if (!user || !(user.id || user.first_name)) return false;

  currentUser = user;
  isManager = detectManager(user);

  renderUserProfile(user);
  applyManagerUI();
  setTelegramStatus('connected');
  updateOrderBadge();
  return true;
}

function initTelegram() {
  const app = ensureTelegramApp();

  if (!app) {
    isManager = detectManager(null);
    applyManagerUI();
    setTelegramStatus('guest');
    return;
  }

  try {
    app.ready();
    app.expand();
  } catch (error) {
    // ignore
  }

  try {
    app.setHeaderColor?.('#67E9D1');
    app.setBackgroundColor?.('#050505');
  } catch (error) {
    // старые версии Telegram
  }

  const tryResolve = () => {
    const user = readTelegramUser();
    return user ? applyTelegramUser(user) : false;
  };

  if (!tryResolve()) {
    // initData может появиться с задержкой — пробуем несколько раз
    [120, 350, 800, 1600, 2600].forEach(delay => {
      setTimeout(() => {
        if (!currentUser) tryResolve();
      }, delay);
    });

    setTimeout(() => {
      if (!currentUser) {
        setTelegramStatus(isTelegramEnvironment() ? 'error' : 'guest');
        isManager = detectManager(null);
        applyManagerUI();
      }
    }, 3200);
  }

  initBackButton();
}

// ============================================================
// ЗАКАЗЫ
// ============================================================

const ORDER_STATUS_LABELS = {
  created: 'СОЗДАН',
  manager: 'У МЕНЕДЖЕРА',
  delivery: 'В ДОСТАВКЕ',
  received: 'ПОЛУЧЕН',
  canceled: 'ОТМЕНЁН'
};

// Старые статусы (до 4 этапов) продолжают приходить из истории и из KV.
const ORDER_STATUS_MIGRATION = {
  awaiting: 'created',
  sent: 'manager',
  delivered: 'received'
};

function normalizeOrderStatus(status) {
  const normalized = ORDER_STATUS_MIGRATION[status] || status;
  return ORDER_STATUS_LABELS[normalized] ? normalized : 'created';
}

function isTestOrder(order) {
  return Boolean(order) && (order.test === true || /^test/i.test(String(order.id || '')));
}


function safeLoadOrders() {
  try {
    const parsed = JSON.parse(localStorage.getItem('pf_orders') || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(order => order && order.id && Array.isArray(order.items))
      .map(order => ({
        ...order,
        status: normalizeOrderStatus(order.status)
      }));
  } catch (error) {
    return [];
  }
}

function saveOrders() {
  try {
    localStorage.setItem('pf_orders', JSON.stringify(orders));
  } catch (error) {
    // история не критична для покупки
  }
}

function formatOrderDate(value) {
  return formatStoreDateTime(value);
}

function createOrderRecord(totals, items, customer = null) {
  const now = new Date();

  return {
    id: `PF-${now.getTime().toString(36).toUpperCase().slice(-5)}`,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    status: 'created',
    items: items.map(item => ({
      id: Number(item.id),
      title: String(item.title || ''),
      price: Number(item.price) || 0,
      qty: Number(item.qty) || 1,
      stock: Number(item.stock) || 0,
      gift: item.gift_desc ? String(item.gift_desc) : ''
    })),
    subtotal: totals.subtotal,
    qtyDiscount: totals.qtyDiscountAmount || 0,
    promoCode: appliedPromoPercent > 0 ? myPromoCode : '',
    promoPercent: appliedPromoPercent,
    promoDiscount: totals.promoDiscountAmount || 0,
    total: totals.total,
    source: getTrafficSource(),
    customer: customer ? {
      name: String(customer.name || '').trim(),
      phone: String(customer.phone || '').trim()
    } : null,
    delivery: customer ? {
      method: ['pickup', 'city', 'russia'].includes(customer.delivery) ? customer.delivery : 'pickup',
      address: String(customer.address || '').trim(),
      comment: String(customer.comment || '').trim()
    } : null,
    user: currentUser ? {
      id: currentUser.id ?? null,
      username: currentUser.username || '',
      first_name: currentUser.first_name || ''
    } : null
  };
}

function buildOrderMessage(order) {
  const lines = [`Здравствуйте! Хочу оформить заказ ${order.id} в ${STORE_NAME}.`];

  if (order.user?.first_name || order.user?.username) {
    const who = [
      order.user.first_name,
      order.user.username ? `@${order.user.username}` : ''
    ].filter(Boolean).join(' · ');
    lines.push(`Покупатель: ${who}`);
  }

  if (order.customer?.name || order.customer?.phone) {
    const contact = [order.customer.name, order.customer.phone].filter(Boolean).join(', ');
    lines.push(`Контакт: ${contact}`);
  }

  lines.push('');

  order.items.forEach(item => {
    lines.push(`• ${item.title}${Number(item.stock) <= 0 ? ' (под заказ)' : ''}`);
    lines.push(`  ${item.qty} шт. × ${formatPrice(item.price)} = ${formatPrice(item.price * item.qty)}`);
    if (item.gift) {
      lines.push(`  🎁 Подарок: ${String(item.gift).replace('🎁', '').trim()}`);
    }
  });

  lines.push('');

  if (order.qtyDiscount > 0) {
    lines.push(`Скидка за количество (5%): -${formatPrice(order.qtyDiscount)}`);
  }
  if (order.promoPercent > 0) {
    lines.push(`Промокод ${order.promoCode} (-${order.promoPercent}%): -${formatPrice(order.promoDiscount)}`);
  }

  lines.push(`Итого: ${formatPrice(order.total)}`);

  const deliveryMethod = order.delivery?.method;
  if (deliveryMethod === 'city') {
    lines.push('Получение: доставка по Барнаулу — бесплатно');
    lines.push(order.delivery.address ? `Адрес: ${order.delivery.address}` : 'Адрес уточню в чате');
  } else if (deliveryMethod === 'russia') {
    lines.push('Получение: отправка по России');
    lines.push(order.delivery.address ? `Город и адрес: ${order.delivery.address}` : 'Город и адрес уточню в чате');
    lines.push('Стоимость доставки подтвердите, пожалуйста, в чате.');
  } else if (deliveryMethod === 'pickup') {
    lines.push(`Получение: самовывоз — Барнаул, Павловский тракт, 307к3 (${STORE_OPEN_HOUR}:00–${STORE_CLOSE_HOUR}:00)`);
  } else {
    lines.push(`Самовывоз: Барнаул, Павловский тракт, 307к3 (${STORE_OPEN_HOUR}:00–${STORE_CLOSE_HOUR}:00)`);
  }

  if (order.delivery?.comment) {
    lines.push(`Комментарий: ${order.delivery.comment}`);
  }

  lines.push('Подтвердите, пожалуйста, наличие и удобное время выдачи.');

  return lines.join('\n');
}

function orderTelegramUrl(order) {
  const text = order.message || buildOrderMessage(order);
  return `https://t.me/${TELEGRAM_USERNAME}?text=${encodeURIComponent(text)}`;
}

function syncOrder(order) {
  if (!ORDERS_ENDPOINT || !order) return;

  fetch(ORDERS_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: 'order',
      order,
      source: getTrafficSource(),
      initData: ensureTelegramApp()?.initData || ''
    }),
    keepalive: true
  }).catch(() => {
    // синхронизация не должна мешать оформлению
  });
}

function syncOrderStatus(order) {
  if (!ORDERS_ENDPOINT || !order) return;

  fetch(ORDERS_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: 'status',
      id: order.id,
      status: order.status,
      initData: ensureTelegramApp()?.initData || ''
    }),
    keepalive: true
  }).catch(() => {
    // статус останется локальным до следующей синхронизации
  });
}

async function loadOrdersFromServer() {
  if (!ORDERS_ENDPOINT || ordersLoading) return;

  const initData = ensureTelegramApp()?.initData || '';
  // Без мини-приложения Telegram сервер не отдаст заказы — не шлём лишний запрос.
  if (!initData) return;

  ordersLoading = true;

  try {
    const url = new URL(ORDERS_ENDPOINT, location.href);
    url.searchParams.set('initData', initData);

    const response = await fetch(url.toString(), {
      method: 'GET',
      headers: { Accept: 'application/json' }
    });
    if (!response.ok) return;

    const data = await response.json();
    const remote = Array.isArray(data?.orders) ? data.orders : [];
    if (!remote.length) return;

    const byId = new Map(orders.map(order => [order.id, order]));
    remote.forEach(order => {
      if (!order?.id || !Array.isArray(order.items)) return;
      order.status = normalizeOrderStatus(order.status);
      const local = byId.get(order.id);
      const remoteTime = new Date(order.updatedAt || order.createdAt || 0).getTime();
      const localTime = new Date(local?.updatedAt || local?.createdAt || 0).getTime();
      if (!local || remoteTime >= localTime) byId.set(order.id, order);
    });

    orders = [...byId.values()];
    saveOrders();
    updateOrderBadge();
    if (document.getElementById('ordersModal')?.classList.contains('active')) renderOrders();
  } catch (error) {
    // офлайн — остаётся локальная история
  } finally {
    ordersLoading = false;
  }
}

function updateOrderBadge() {
  const el = document.getElementById('profileOrdersCount');
  if (!el) return;

  const realOrders = orders.filter(order => !isTestOrder(order));

  if (!realOrders.length) {
    el.textContent = 'Пока нет заказов';
    el.classList.remove('warn');
    return;
  }

  const awaiting = realOrders.filter(order => normalizeOrderStatus(order.status) === 'created').length;
  const total = realOrders.length;
  el.textContent = awaiting > 0
    ? `${total} ${plural(total, 'заказ', 'заказа', 'заказов')} · ${awaiting} ждёт подтверждения`
    : `${total} ${plural(total, 'заказ', 'заказа', 'заказов')}`;
  el.classList.toggle('warn', awaiting > 0);
}

// ── Карточка клиента для менеджера ──────────────────────────

function getCustomerOrders(userId) {
  return orders
    .filter(order => String(order.user?.id) === String(userId))
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
}

function renderCustomerOrderRows(list) {
  if (!list.length) return '<div class="customer-empty">Заказов ещё не было.</div>';

  return list.slice(0, 8).map(order => {
    const status = normalizeOrderStatus(order.status);
    return `<div class="customer-row">
      <div class="customer-row-main">
        <div class="customer-row-title">${escapeHtml(order.id)}${isTestOrder(order) ? ' · тест' : ''}</div>
        <div class="customer-row-sub">${formatOrderDate(order.createdAt)}</div>
      </div>
      <div class="customer-row-value">${formatPrice(order.total)}</div>
      <div class="customer-row-status">${escapeHtml(ORDER_STATUS_LABELS[status] || status)}</div>
    </div>`;
  }).join('');
}

function renderCustomerFavorites(ids) {
  const list = (Array.isArray(ids) ? ids : [])
    .map(id => products.find(product => Number(product.id) === Number(id)))
    .filter(Boolean);

  if (!list.length) {
    return '<div class="customer-empty">Избранное пусто или ещё не синхронизировано с ботом.</div>';
  }

  return list.map(product => `<div class="customer-row">
    <div class="customer-row-main">
      <div class="customer-row-title">${escapeHtml(product.title)}</div>
      <div class="customer-row-sub">${Number(product.stock) > 0 ? 'в наличии' : 'нет в наличии'}</div>
    </div>
    <div class="customer-row-value">${formatPrice(product.price)}</div>
  </div>`).join('');
}

function renderCustomerMessages(messages) {
  const list = Array.isArray(messages) ? messages.slice(-20) : [];
  if (!list.length) return '<div class="customer-empty">Сообщений боту пока не было.</div>';

  return list.map(message => {
    const at = message.at ? new Date(message.at) : null;
    const time = at && !Number.isNaN(at.getTime())
      ? at.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
      : '';
    const who = message.role === 'manager' ? 'Менеджер' : 'Клиент';
    return `<div class="customer-message">${escapeHtml(String(message.text || ''))}<time>${who}${time ? ` · ${time}` : ''}</time></div>`;
  }).join('');
}

async function loadCustomerCardData(userId) {
  const initData = ensureTelegramApp()?.initData || '';
  if (!ORDERS_ENDPOINT || !initData) return {};

  try {
    const response = await fetch(ORDERS_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'customer', userId: String(userId), initData })
    });
    if (!response.ok) return {};
    return await response.json();
  } catch (error) {
    return {};
  }
}

async function openCustomerCard(user) {
  const bodyEl = document.getElementById('customerBody');
  const subtitle = document.getElementById('customerSubtitle');
  if (!bodyEl || !user?.id) return;

  const customerOrders = getCustomerOrders(user.id);
  const activeOrders = customerOrders.filter(order => !isTestOrder(order) && normalizeOrderStatus(order.status) !== 'canceled');
  const total = activeOrders.reduce((sum, order) => sum + (Number(order.total) || 0), 0);
  const name = [user.first_name, user.last_name].filter(Boolean).join(' ')
    || (user.username ? `@${user.username}` : 'Клиент');
  const initials = String(name).replace('@', '').trim().slice(0, 1).toUpperCase() || '?';

  if (subtitle) subtitle.textContent = `ID ${user.id}${user.username ? ` · @${user.username}` : ''}`;

  bodyEl.innerHTML = `
    <div class="customer-hero">
      <div class="customer-avatar" aria-hidden="true">${escapeHtml(initials)}</div>
      <div>
        <div class="customer-name">${escapeHtml(name)}</div>
        <div class="customer-meta">${customerOrders.length
          ? `${customerOrders.length} ${plural(customerOrders.length, 'заказ', 'заказа', 'заказов')} · ${formatPrice(total)} без отменённых`
          : 'Заказов пока нет'}</div>
      </div>
    </div>
    <div class="customer-actions">
      ${user.username
        ? `<a class="customer-btn customer-btn--primary" href="https://t.me/${encodeURIComponent(user.username)}" target="_blank" rel="noopener">Написать в Telegram</a>`
        : '<span class="customer-btn">Нет @username</span>'}
      <button type="button" class="customer-btn" data-customer-orders>Все заказы</button>
    </div>
    <div class="customer-stats">
      <div class="customer-stat"><span>Заказов</span><strong>${customerOrders.length}</strong></div>
      <div class="customer-stat"><span>Сумма</span><strong>${formatPrice(total)}</strong></div>
    </div>
    <section>
      <div class="customer-section-title">История заказов</div>
      <div class="customer-list">${renderCustomerOrderRows(customerOrders)}</div>
    </section>
    <section>
      <div class="customer-section-title">Избранное</div>
      <div class="customer-list" id="customerFavorites"><div class="customer-loading">Загружаем…</div></div>
    </section>
    <section>
      <div class="customer-section-title">Переписка с ботом</div>
      <div class="customer-messages" id="customerMessages"><div class="customer-loading">Загружаем…</div></div>
    </section>`;

  openModal('customerModal');
  playSound('tap');
  triggerHaptic('selection');

  const data = await loadCustomerCardData(user.id);

  const favoritesEl = document.getElementById('customerFavorites');
  if (favoritesEl) favoritesEl.innerHTML = renderCustomerFavorites(data.favorites);

  const messagesEl = document.getElementById('customerMessages');
  if (messagesEl) messagesEl.innerHTML = renderCustomerMessages(data.messages);
}

function openOrders() {
  renderOrders();
  openModal('ordersModal');
  playSound('tap');
  triggerHaptic('selection');
  if (ORDERS_ENDPOINT) loadOrdersFromServer();
}

function renderOrderActions(order) {
  const id = escapeHtml(order.id);
  const status = normalizeOrderStatus(order.status);
  const actions = [];
  const btn = (action, label, primary = false) => `
    <button type="button" class="order-action-btn${primary ? ' primary' : ''}"
      data-order-action="${action}" data-order-id="${id}">${label}</button>`;

  if (status === 'created') {
    if (isManager) {
      actions.push(btn('manager', 'Принять', true));
    } else {
      actions.push(btn('sent', 'Я отправил', true));
      actions.push(btn('resend', 'Открыть Telegram'));
    }
  } else if (status === 'manager') {
    actions.push(btn('reorder', 'Повторить заказ'));
    if (isManager) {
      actions.push(btn('delivery', 'В доставку', true));
    } else {
      actions.push(btn('resend', 'Написать менеджеру'));
    }
  } else if (status === 'delivery') {
    actions.push(btn('reorder', 'Повторить заказ'));
    if (isManager) {
      actions.push(btn('received', 'Получен', true));
    } else {
      actions.push(btn('resend', 'Написать менеджеру'));
    }
  } else if (status === 'received') {
    actions.push(btn('reorder', 'Повторить заказ'));
    actions.push(btn('resend', 'Написать менеджеру'));
  } else if (status === 'canceled') {
    actions.push(btn('reorder', 'Повторить заказ'));
  }

  if (isManager && status !== 'canceled') {
    actions.push(btn('canceled', 'Отменить'));
  }

  if (isManager && isTestOrder(order)) {
    actions.push(btn('delete', 'Удалить тестовый'));
  }

  return actions.length ? `<div class="order-actions">${actions.join('')}</div>` : '';
}

function renderOrderTimeline(order) {
  const status = normalizeOrderStatus(order.status);
  if (status === 'canceled') return '';

  const progress = { created: 1, manager: 2, delivery: 3, received: 4 }[status] ?? 1;
  const currentIndex = progress - 1;
  const steps = ['Создан', 'У менеджера', 'Доставка', 'Получен'].map((label, index) => {
    let state = '';
    if (index < currentIndex) state = 'done';
    else if (index === currentIndex) state = status === 'received' ? 'done' : 'current';
    return { label, state };
  });

  return `<div class="order-timeline ${status}" aria-label="Этапы заказа: ${steps.map(step => step.label).join(', ')}">
    ${steps.map((step, index) => `
      <div class="order-step ${step.state}" style="--step-index:${index}">
        <span class="order-step-dot" aria-hidden="true"></span>
        <span class="order-step-label">${step.label}</span>
      </div>`).join('')}
  </div>`;
}

function renderOrderDelivery(order) {
  const method = order.delivery?.method;
  if (!method) return '';

  const labels = {
    pickup: 'Самовывоз · Барнаул, Павловский тракт, 307к3',
    city: 'Доставка по Барнаулу · бесплатно',
    russia: 'Отправка по России · стоимость подтвердит менеджер'
  };

  const parts = [labels[method] || labels.pickup];
  if (order.delivery.address) parts.push(order.delivery.address);
  if (order.delivery.comment) parts.push(`Комментарий: ${order.delivery.comment}`);

  return `<div class="order-delivery">${escapeHtml(parts.join(' · '))}</div>`;
}

function renderOrders() {
  const body = document.getElementById('ordersBody');
  if (!body) return;

  const subtitle = document.getElementById('ordersSubtitle');
  if (subtitle) subtitle.textContent = isManager ? 'Панель менеджера' : 'История заказов';

  const list = orders
    .filter(order => isManager || !isTestOrder(order))
    .sort((a, b) => {
      const aTime = new Date(a.createdAt || 0).getTime();
      const bTime = new Date(b.createdAt || 0).getTime();
      return bTime - aTime;
    });

  const toolbar = `
    <div class="orders-toolbar${isManager ? ' manager' : ''}">
      <span>${isManager
        ? (ORDERS_ENDPOINT
          ? 'Все заказы магазина · меняйте этапы заказа'
          : 'Заказы на этом устройстве · меняйте этапы заказа')
        : (ORDERS_ENDPOINT
          ? 'Статусы синхронизируются с менеджером'
          : 'Статус заказа подтверждается вручную')}</span>
      <span class="orders-toolbar-badge">${isManager ? 'МЕНЕДЖЕР' : (ORDERS_ENDPOINT ? 'ОНЛАЙН' : 'ЛОКАЛЬНО')}</span>
    </div>`;

  if (!list.length) {
    body.innerHTML = `${toolbar}
      <div class="orders-empty">
        <div class="orders-empty-icon" aria-hidden="true">📦</div>
        <div class="orders-empty-title">Заказов пока нет</div>
        <p class="orders-empty-text">Оформите заказ — он появится здесь, и вы сможете следить за этапами: создан, у менеджера, доставка, получен.</p>
        <button type="button" class="empty-reset" data-order-action="shop">ПЕРЕЙТИ К ПОКУПКАМ</button>
      </div>`;
    return;
  }

  body.innerHTML = toolbar + list.map(order => {
    const status = normalizeOrderStatus(order.status);
    const discountLines = [];

    if (order.qtyDiscount > 0) {
      discountLines.push(`<div class="order-discount-line"><span>Скидка за количество</span><span>-${formatPrice(order.qtyDiscount)}</span></div>`);
    }
    if (order.promoPercent > 0) {
      discountLines.push(`<div class="order-discount-line"><span>Промокод ${escapeHtml(order.promoCode || '')}</span><span>-${formatPrice(order.promoDiscount)}</span></div>`);
    }

    const buyer = isManager && order.user
      ? [order.user.first_name, order.user.username ? `@${order.user.username}` : ''].filter(Boolean).join(' · ')
      : '';

    return `
      <article class="order-card">
        <div class="order-card-head">
          <div class="order-id-block">
            <div class="order-id-row">
              <span class="order-id">${escapeHtml(order.id)}</span>
              <button type="button" class="order-copy-btn" data-order-action="copy" data-order-id="${escapeHtml(order.id)}"
                      aria-label="Скопировать номер заказа ${escapeHtml(order.id)}" title="Скопировать номер">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>
              </button>
            </div>
            <div class="order-date">${formatOrderDate(order.createdAt)}${order.cancelNote ? ` · ${escapeHtml(order.cancelNote)}` : ''}</div>
          </div>
          <span class="order-status ${status}">${ORDER_STATUS_LABELS[status]}</span>
        </div>
        ${isManager && isTestOrder(order) ? '<div class="order-test-note">Тестовый заказ · не входит в историю и отчёт</div>' : ''}
        ${renderOrderTimeline(order)}
        <div class="order-items">
          ${order.items.map(item => `
            <div class="order-item-line">
              <span>${escapeHtml(item.title)} × ${item.qty}</span>
              <span>${formatPrice(Number(item.price) * Number(item.qty))}</span>
            </div>`).join('')}
        </div>
        ${discountLines.length ? `<div class="order-discounts">${discountLines.join('')}</div>` : ''}
        <div class="order-total-row"><span>Итого</span><strong>${formatPrice(order.total)}</strong></div>
        ${renderOrderDelivery(order)}
        ${buyer ? `<div class="order-buyer">Покупатель: ${escapeHtml(buyer)}</div>` : ''}
        ${isManager && order.user?.id ? `<button type="button" class="order-customer-btn" data-order-action="customer"
          data-user-id="${escapeHtml(String(order.user.id))}"
          data-user-name="${escapeHtml(order.user.first_name || '')}"
          data-user-username="${escapeHtml(order.user.username || '')}">Карточка клиента ›</button>` : ''}
        ${renderOrderActions(order)}
      </article>`;
  }).join('') + `
    <div class="orders-local-note">${isManager
      ? (ORDERS_ENDPOINT
        ? 'Заказы синхронизируются с Cloudflare Worker. История сохраняется полностью: отменённые и полученные заказы остаются в списке.'
        : 'Панель работает на этом устройстве. Для синхронизации между устройствами подключите ORDERS_ENDPOINT — инструкция в папке worker.')
      : (ORDERS_ENDPOINT
        ? 'История синхронизируется с сервером. Этапы заказа: создан → у менеджера → доставка → получен.'
        : 'История хранится на этом устройстве. Этапы заказа: создан → у менеджера → доставка → получен.')}</div>`;
}

function askOrderConfirmation(orderId) {
  const order = orders.find(item => item.id === orderId);
  if (!order || normalizeOrderStatus(order.status) !== 'created') return;
  if (document.getElementById('confirmModal')?.classList.contains('active')) return;

  openConfirm({
    title: 'Сообщение отправлено?',
    text: `Заказ ${order.id} пока сохранён как «создан». Нажмите «Я ОТПРАВИЛ» только если сообщение действительно ушло менеджеру. Если нет — заказ останется в профиле, и его можно отправить позже.`,
    confirmText: 'Я ОТПРАВИЛ',
    icon: 'send',
    onConfirm: () => markOrderSent(order.id)
  });
}

function markOrderSent(orderId) {
  const order = orders.find(item => item.id === orderId);
  if (!order) return;
  if (normalizeOrderStatus(order.status) === 'manager') {
    showToast('Заказ уже у менеджера');
    return;
  }

  const now = new Date().toISOString();
  order.status = 'manager';
  order.confirmedAt = now;
  order.updatedAt = now;
  order.confirmedBy = 'user';
  saveOrders();
  syncOrder(order);

  // Промокод считается использованным только после подтверждения отправки
  if (order.promoPercent > 0) {
    promoUsed = true;
    localStorage.setItem('pf_promo_used', 'true');
  }
  appliedPromoPercent = 0;
  localStorage.setItem('pf_promo_applied', '0');

  // Убираем из корзины только позиции этого заказа
  order.items.forEach(line => {
    const cartItem = cart.find(item => Number(item.id) === Number(line.id));
    if (!cartItem) return;
    cartItem.qty -= Number(line.qty) || 0;
    if (cartItem.qty <= 0) cart = cart.filter(item => item !== cartItem);
  });

  if (!cart.length) hasShownQtyDiscountToast = false;
  saveCart();
  clearCartSnapshot();
  updateUI();
  renderOrders();
  updateOrderBadge();

  showToast('Заказ отмечен как отправленный', 'success');
  playSound('success');
  triggerHaptic('success');
  showNotification({
    title: 'Отправлено менеджеру',
    text: `${order.id} · ${formatPrice(order.total)}`,
    type: 'order',
    duration: 3200
  });
}

function setOrderStatus(orderId, status) {
  if (!isManager) {
    showToast('Доступно только менеджеру', 'error');
    return;
  }

  const nextStatus = normalizeOrderStatus(status);
  if (!ORDER_STATUS_LABELS[nextStatus]) return;

  const order = orders.find(item => item.id === orderId);
  if (!order || normalizeOrderStatus(order.status) === nextStatus) return;

  const now = new Date().toISOString();
  order.status = nextStatus;
  order.updatedAt = now;
  order.updatedBy = currentUser?.username || currentUser?.first_name || 'manager';

  if ((nextStatus === 'manager' || nextStatus === 'delivery' || nextStatus === 'received') && !order.confirmedAt) {
    order.confirmedAt = now;
  }
  if (nextStatus === 'delivery' && !order.shippedAt) order.shippedAt = now;
  if (nextStatus === 'received') {
    if (!order.deliveredAt) order.deliveredAt = now;
    if (!order.receivedAt) order.receivedAt = now;
  }

  saveOrders();
  syncOrderStatus(order);
  renderOrders();
  updateOrderBadge();
  renderCartItems();
  showToast(`Статус: ${ORDER_STATUS_LABELS[nextStatus].toLowerCase()}`, 'success');
  playSound('success');
  triggerHaptic('success');
}

function deleteTestOrder(orderId) {
  if (!isManager) return;

  const order = orders.find(item => item.id === orderId);
  if (!order || !isTestOrder(order)) {
    showToast('Удалять можно только тестовые заказы', 'error');
    return;
  }

  openConfirm({
    title: 'Удалить тестовый заказ?',
    text: `Заказ ${order.id} будет удалён навсегда и не попадёт в историю и отчёт.`,
    confirmText: 'УДАЛИТЬ',
    icon: 'trash',
    onConfirm: async () => {
      orders = orders.filter(item => item.id !== orderId);
      saveOrders();
      renderOrders();
      updateOrderBadge();

      const initData = ensureTelegramApp()?.initData || '';
      if (ORDERS_ENDPOINT && initData) {
        try {
          await fetch(ORDERS_ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'delete', id: orderId, initData })
          });
        } catch (error) {
          // локально уже удалён; сервер можно почистить позже
        }
      }

      showToast('Тестовый заказ удалён', 'success');
    }
  });
}

function resendOrder(orderId) {
  const order = orders.find(item => item.id === orderId);
  if (!order) return;

  openTelegramLink(orderTelegramUrl(order));
  playSound('tap');
  triggerHaptic('selection');
  showToast('Сообщение открыто в Telegram', 'success');

  if (normalizeOrderStatus(order.status) === 'created') {
    setTimeout(() => askOrderConfirmation(order.id), 600);
  }
}

function reorder(orderId) {
  const order = orders.find(item => item.id === orderId);
  if (!order) return;

  let added = 0;

  order.items.forEach(line => {
    const product = products.find(item => Number(item.id) === Number(line.id));
    if (!product) return;

    const stock = Number(product.stock) || 0;
    const maxQty = stock > 0 ? stock : 99;
    const existing = cart.find(item => Number(item.id) === Number(product.id));

    if (existing) {
      existing.qty = Math.min(existing.qty + Number(line.qty), maxQty);
    } else {
      cart.push({ ...product, qty: Math.min(Number(line.qty) || 1, maxQty) });
    }
    added += 1;
  });

  if (!added) {
    showToast('Товары из заказа больше недоступны', 'error');
    return;
  }

  saveCart();
  updateUI();
  closeModal('ordersModal');
  openCart();
  showToast('Товары добавлены в корзину', 'success');
}

// ============================================================
// ПРОМОКОДЫ
// ============================================================

function generatePromoCode() {
  if (myPromoCode) return;

  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let randomPart = '';
  for (let i = 0; i < 4; i++) {
    randomPart += chars.charAt(Math.floor(Math.random() * chars.length));
  }

  myPromoCode = `PF5-${randomPart}`;
  localStorage.setItem('pf_promo_code', myPromoCode);
}

function applyPromo() {
  if (promoUsed) {
    showToast('Промокод уже был использован', 'error');
    playSound('error');
    triggerHaptic('error');
    return;
  }
  if (appliedPromoPercent > 0) {
    showToast('Промокод уже применён', 'error');
    playSound('error');
    triggerHaptic('error');
    return;
  }

  const input = document.getElementById('promoInput');
  if (!input) return;

  const code = input.value.trim().toUpperCase();
  if (!code) {
    showToast('Введите промокод', 'error');
    playSound('error');
    triggerHaptic('error');
    return;
  }

  if (code === myPromoCode || code === 'START') {
    appliedPromoPercent = 5;
    localStorage.setItem('pf_promo_applied', '5');
    input.value = '';
    renderCartItems();
    updateCartBadge();
    showToast('Промокод применён: −5%', 'success');
    playSound('success');
    triggerHaptic('success');
  } else {
    showToast('Неверный промокод', 'error');
    playSound('error');
    triggerHaptic('error');
  }
}

function removePromo() {
  appliedPromoPercent = 0;
  localStorage.setItem('pf_promo_applied', '0');
  renderCartItems();
  updateCartBadge();
  showToast('Промокод убран');
  playSound('tap');
  triggerHaptic('selection');
}

function copyPromoCode(code) {
  const done = () => showToast('Промокод скопирован!', 'success');

  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(code).then(done).catch(() => fallbackCopy(code, done));
  } else {
    fallbackCopy(code, done);
  }
}

function fallbackCopy(text, done) {
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand('copy');
    textarea.remove();
    done();
  } catch (error) {
    showToast('Не удалось скопировать', 'error');
  }
}

// ============================================================
// ЗАГРУЗКА ТОВАРОВ
// ============================================================

async function loadProducts() {
  const skeleton = document.getElementById('skeletonLoader');
  const catalog = document.getElementById('catalog');
  if (!catalog) return;

  if (skeleton) skeleton.style.display = 'grid';
  catalog.style.display = 'none';

  let loadedFromJson = false;

  try {
    const res = await fetch('./products.json');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const data = await res.json();
    if (!Array.isArray(data)) throw new Error('Неверный формат products.json');

    products = data;
    loadedFromJson = true;
  } catch (error) {
    console.warn('Ошибка загрузки каталога, используются тестовые данные:', error);
    products = [...fallbackProducts];
  } finally {
    productsLoaded = true;

    // Товары, добавленные менеджером, лежат в Cloudflare KV. Подмешиваем
    // их к products.json до отрисовки, чтобы карточки сразу попали в каталог.
    await loadCustomProducts();
    await loadKits();

    // Удалённые базовые товары не показываем даже до ответа Worker.
    loadCachedHiddenProducts();
    filterHiddenProducts();

    if (loadedFromJson) {
      reconcileCart();
      reconcileFavorites();
    }

    const drops = reconcileFavoritePrices();
    syncFavoritesToWorker();

    if (skeleton) skeleton.style.display = 'none';
    catalog.style.display = 'grid';

    renderCatalog();
    renderAboutCategories();
    renderRecent();
    renderResumeBanner();
    updateCategoryVisibility();
    updateUI();
    updateFavoriteUI();
    updateStoreStatus();
    handleDeepLink();
    loadProductOverrides();
    if (currentView === 'edit') renderEditList();
    if (managerPanelData) renderPfContentGenerator(managerPanelData);

    if (drops > 0) {
      notifyPriceDrops(drops);
    }
  }
}

function reconcileFavorites() {
  const validIds = new Set(products.map(product => Number(product.id)));
  const next = favorites.filter(id => validIds.has(Number(id)));

  if (next.length !== favorites.length) {
    favorites = next;
    saveFavorites();
  }
}

// Товары, созданные менеджером из мини-приложения.
async function loadCustomProducts() {
  if (!ORDERS_ENDPOINT) return;

  try {
    const response = await fetch(`${ORDERS_ENDPOINT}/catalog`, {
      headers: { Accept: 'application/json' },
      cache: 'no-store'
    });
    if (!response.ok) return;

    const data = await response.json();
    const items = Array.isArray(data?.products) ? data.products : [];
    if (!items.length) return;

    const base = products.filter(product => !product.custom);
    const known = new Set(base.map(product => String(product.id)));
    const custom = items
      .filter(item => item && item.id != null && !known.has(String(item.id)))
      .map(normalizeCustomProduct);

    products = [...base, ...custom];
  } catch (error) {
    // офлайн — остаётся базовый каталог
  }
}

function normalizeCustomProduct(item) {
  const product = { ...item };
  product.id = Number(item.id);
  product.price = Number(item.price) || 0;
  product.oldPrice = Number(item.oldPrice) || 0;
  product.stock = Number(item.stock) || 0;
  product.images = Array.isArray(item.images) ? item.images.filter(Boolean) : [];
  product.video = typeof item.video === 'string' ? item.video : '';
  product.videoPoster = typeof item.videoPoster === 'string' ? item.videoPoster : '';
  product.colors = getProductColors(item);
  product.multiColor = Boolean(item.multiColor);
  product.badges = Array.isArray(item.badges) ? item.badges : [];
  product.custom = true;
  return product;
}

// Комплект с Worker: товароподобная карточка + снимок состава. Остаток уже
// посчитан сервером как минимум по составу, цена — с учётом правок товаров.
function normalizeKit(item) {
  if (!item || item.id == null) return null;

  const idNum = Number(item.id);
  const components = (Array.isArray(item.components) ? item.components : [])
    .filter(component => component && component.productId != null)
    .map(component => ({
      productId: String(component.productId),
      qty: Math.max(1, Math.min(99, Math.round(Number(component.qty) || 1))),
      title: String(component.title || `Товар #${component.productId}`),
      price: Number(component.price) || 0,
      stock: Math.max(0, Number(component.stock) || 0),
      image: typeof component.image === 'string' ? component.image : '',
      category: String(component.category || ''),
      available: component.available !== false
    }));

  return {
    ...item,
    id: Number.isFinite(idNum) ? idNum : item.id,
    title: String(item.title || 'Комплект'),
    price: Number(item.price) || 0,
    oldPrice: Number(item.oldPrice) || 0,
    stock: Math.max(0, Number(item.stock) || 0),
    desc: String(item.desc || ''),
    category: String(item.category || 'accessories'),
    images: Array.isArray(item.images) ? item.images.filter(Boolean) : [],
    ownImages: Array.isArray(item.ownImages) ? item.ownImages.filter(Boolean) : [],
    badges: Array.isArray(item.badges)
      ? item.badges.filter(badge => badge === 'new' || badge === 'hit')
      : [],
    components,
    custom: true,
    kit: true,
    invalid: Boolean(item.invalid)
  };
}

// Комплекты не лежат в /catalog: держим их отдельным списком и подмешиваем
// валидные к products, чтобы карточки, корзина, избранное и поиск работали
// как с обычными товарами.
function applyKitsToProducts() {
  const base = products.filter(product => !product.kit);
  const validKits = kits.filter(kit => !kit.invalid).map(kit => ({ ...kit }));
  products = [...base, ...validKits];
  refreshKitFilterOption();
  reconcileCart();
}

async function loadKits() {
  // Сначала возвращаем уже известные комплекты (если каталог перезагрузили
  // без сети) — затем обновляем их с Worker.
  applyKitsToProducts();
  if (!ORDERS_ENDPOINT) return;

  try {
    const response = await fetch(`${ORDERS_ENDPOINT}/kits`, {
      headers: { Accept: 'application/json' },
      cache: 'no-store'
    });
    if (!response.ok) return;

    const data = await response.json();
    if (!Array.isArray(data?.kits)) return;

    kits = data.kits.map(normalizeKit).filter(Boolean);
    applyKitsToProducts();
  } catch (error) {
    // офлайн — остаются прежние комплекты
  }
}

// Короткая строка состава для карточки и модалки: «Товар × 2 + Товар».
function kitSummary(product) {
  const components = Array.isArray(product?.components) ? product.components : [];
  if (!components.length) return '';
  return components
    .map(component => `${component.title || `Товар #${component.productId}`}${Number(component.qty) > 1 ? ` × ${component.qty}` : ''}`)
    .join(' + ');
}

// Сколько стоят товары комплекта по отдельности (по актуальным ценам витрины).
// Если у какого-то товара нет цены, выгоду не показываем — лучше промолчать,
// чем нарисовать покупателю неверную экономию.
function kitComponentsTotal(product) {
  const components = Array.isArray(product?.components) ? product.components : [];
  if (!components.length) return 0;

  let total = 0;
  for (const component of components) {
    const price = Number(component?.price) || 0;
    if (!Number.isFinite(price) || price <= 0) return 0;
    const qty = Math.max(1, Math.min(99, Math.round(Number(component?.qty) || 1)));
    total += Math.round(price) * qty;
  }
  return total;
}

function kitSavings(product) {
  if (!product?.kit) return 0;
  const total = kitComponentsTotal(product);
  const price = Math.max(0, Math.round(Number(product.price) || 0));
  return total > price ? total - price : 0;
}

function refreshKitFilterOption() {
  const group = document.getElementById('kitsOnlyGroup');
  const checkbox = document.getElementById('kitsOnly');
  const hasKits = products.some(product => Boolean(product.kit));

  if (group) group.hidden = !hasKits;
  if (!hasKits && filters.kitsOnly) {
    filters.kitsOnly = false;
    if (checkbox) checkbox.checked = false;
    updateFilterBadge();
  }
}

function updateCategoryVisibility() {
  const available = new Set(products.map(product => product.category));

  document.querySelectorAll('.cat-pill').forEach(button => {
    const category = button.dataset.cat;
    if (!category || category === 'all') return;
    button.hidden = !available.has(category);
  });

  if (currentCategory !== 'all' && !available.has(currentCategory)) {
    currentCategory = 'all';
    document.querySelectorAll('.cat-pill').forEach(button => {
      button.classList.toggle('active', button.dataset.cat === 'all');
    });
    renderCatalog();
  }
}

// Живой статус магазина по барнаульскому времени (10:00–21:00)
function updateStoreStatus() {
  const chip = document.getElementById('storeStatusChip');
  const text = document.getElementById('storeStatusText');
  const sub = document.getElementById('storeStatusSub');
  const open = isStoreOpen();

  if (chip && text) {
    const minutes = getStoreMinutes();
    const timeLeft = STORE_CLOSE_HOUR * 60 - minutes;

    chip.classList.toggle('closed', !open);

    if (open) {
      text.textContent = timeLeft <= 60
        ? `ОТКРЫТО ЕЩЁ ${timeLeft} МИН · БАРНАУЛ`
        : `ОТКРЫТО ДО ${STORE_CLOSE_HOUR}:00 · БАРНАУЛ`;
      if (sub) sub.textContent = 'Заказать можно в любое время';
    } else {
      text.textContent = `ЗАКРЫТО · ПРИМЕМ ЗАКАЗ В ${STORE_OPEN_HOUR}:00`;
      if (sub) sub.textContent = 'Оформить можно сейчас — примем в работу в 10:00';
    }
  }

  const nowEl = document.getElementById('pickupNow');
  if (nowEl) {
    const time = formatStoreTime();
    nowEl.textContent = open
      ? `Сейчас в Барнауле ${time} · открыто до ${STORE_CLOSE_HOUR}:00`
      : `Сейчас в Барнауле ${time} · откроемся в ${STORE_OPEN_HOUR}:00`;
    nowEl.classList.toggle('closed', !open);
  }

  const closedHint = document.getElementById('checkoutClosedHint');
  if (closedHint) {
    closedHint.classList.toggle('is-open', open);
    closedHint.textContent = open
      ? 'Магазин открыт — ответим в течение дня. Заказать можно в любое время.'
      : `Сейчас закрыто (${formatStoreTime()} по Барнаулу). Заказ можно оформить в любое время — менеджер примет его в работу после ${STORE_OPEN_HOUR}:00.`;
  }
}

function updateScrollProgress() {
  const bar = document.getElementById('scrollProgress');
  if (!bar) return;

  const doc = document.documentElement;
  const max = doc.scrollHeight - window.innerHeight;
  const progress = max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0;
  bar.style.width = `${progress * 100}%`;
}

function handleDeepLink() {
  if (deepLinkHandled) return;
  deepLinkHandled = true;

  let productId = null;
  try {
    productId = Number(new URLSearchParams(location.search).get('product'));
  } catch (error) {
    return;
  }

  if (!Number.isFinite(productId) || productId <= 0) return;

  const product = products.find(item => Number(item.id) === productId);
  if (!product) return;

  setTimeout(() => openProduct(product.id), 320);
}

function reconcileCart() {
  const next = [];

  cart.forEach(item => {
    const product = products.find(p => Number(p.id) === Number(item.id));
    if (!product) return;

    const stock = Number(product.stock) || 0;
    const maxQty = stock > 0 ? stock : 99;
    const qty = Math.max(1, Math.min(Number(item.qty) || 1, maxQty));

    next.push({ ...product, qty });
  });

  cart = next;
  saveCart();
}

// ============================================================
// ВИТРИНА
// ============================================================

function getFilteredProducts() {
  let list = [...products];

  if (currentCategory !== 'all') {
    list = list.filter(p => p.category === currentCategory);
  }

  const query = searchQuery.trim().toLowerCase();
  if (query) {
    list = list.filter(p => {
      const title = String(p.title || '').toLowerCase();
      const category = String(p.category || '').toLowerCase();
      const categoryRu = CATEGORY_LABELS[p.category] || '';
      const badges = Array.isArray(p.badges) ? p.badges : [];
      const badgeText = badges.includes('hit') ? 'хит' : '';
      const newText = badges.includes('new') ? 'новинка' : '';
      const kitText = p.kit ? 'комплект набор' : '';
      return title.includes(query) || category.includes(query) || categoryRu.includes(query) ||
        badgeText.includes(query) || newText.includes(query) || kitText.includes(query);
    });
  }

  if (filters.priceMin != null) list = list.filter(p => Number(p.price) >= filters.priceMin);
  if (filters.priceMax != null) list = list.filter(p => Number(p.price) <= filters.priceMax);
  if (filters.inStockOnly) list = list.filter(p => Number(p.stock) > 0);
  if (filters.kitsOnly) list = list.filter(p => Boolean(p.kit));

  list.sort((a, b) => {
    switch (sortMode) {
      case 'price-asc':
        return Number(a.price) - Number(b.price);
      case 'price-desc':
        return Number(b.price) - Number(a.price);
      case 'discount':
        return getDiscount(b) - getDiscount(a) || Number(b.stock) - Number(a.stock);
      case 'new': {
        const aNew = (Array.isArray(a.badges) ? a.badges : []).includes('new') ? 1 : 0;
        const bNew = (Array.isArray(b.badges) ? b.badges : []).includes('new') ? 1 : 0;
        return bNew - aNew || Number(b.stock) - Number(a.stock);
      }
      default: {
        const aInStock = Number(a.stock) > 0 ? 1 : 0;
        const bInStock = Number(b.stock) > 0 ? 1 : 0;
        return bInStock - aInStock || Number(b.stock) - Number(a.stock) || getDiscount(b) - getDiscount(a);
      }
    }
  });

  return list;
}

function buildProductCard(product, options = {}) {
  const images = getProductImages(product);
  const img1 = images[0];
  const subImages = images.slice(1, 3);
  const stock = Number(product.stock) || 0;
  const isOutOfStock = stock <= 0;
  const active = isFavorite(product.id);
  const safeTitle = escapeHtml(product.title);
  const priceDrop = Number(options.priceDrop) || 0;
  const showAdd = options.showAdd !== false;
  const giftShort = product.gift_short
    ? String(product.gift_short).trim()
    : (product.gift_desc ? String(product.gift_desc).replace('🎁', '').trim() : '');
  const colors = getProductColors(product);
  const colorsHtml = colors.length
    ? `<div class="card-colors" aria-label="Доступные цвета">${colors.map(color => `
        <span class="color-dot" style="--dot: ${escapeHtml(color.hex)}"
              title="${escapeHtml(color.name || color.hex)}"
              aria-label="${escapeHtml(color.name || color.hex)}"></span>`).join('')}</div>`
    : '';
  const kitSummaryText = product.kit ? kitSummary(product) : '';
  const kitSave = product.kit ? kitSavings(product) : 0;
  const kitHtml = product.kit
    ? `<div class="card-kit" title="${escapeHtml(kitSummaryText)}">${escapeHtml(kitSummaryText || 'Набор из товаров каталога')}</div>${kitSave > 0 ? `<div class="card-kit-save">Выгода ${formatPrice(kitSave)}</div>` : ''}`
    : '';

  let stockHtml;
  if (product.kit) {
    stockHtml = isOutOfStock
      ? '<span class="card-stock out-of-stock">Сейчас не собрать</span>'
      : `<span class="card-stock${stock <= 5 ? ' low-stock' : ''}">Можно собрать: ${stock} компл.</span>`;
  } else if (isOutOfStock) {
    stockHtml = '<span class="card-stock out-of-stock">Нет в наличии</span>';
  } else if (stock <= 5) {
    stockHtml = `<span class="card-stock low-stock">Осталось ${stock} шт.</span>`;
  } else {
    stockHtml = `<span class="card-stock">В наличии: ${stock} шт.</span>`;
  }

  const subImagesHtml = subImages.length
    ? `<div class="img-sub-row ${subImages.length === 1 ? 'single' : ''}">
         ${subImages.map((src, index) => `
           <div class="img-sub">
             <img src="${src}" alt="${safeTitle} — фото ${index + 2}" width="820" height="820" loading="lazy" decoding="async"
                  onerror="imageFallback(this)">
           </div>`).join('')}
       </div>`
    : '';

  return `
    <div class="card ${isOutOfStock ? 'card-out-of-stock' : ''}" data-id="${product.id}">
      <button type="button" class="card-hitbox" aria-label="Открыть товар: ${safeTitle}"></button>
      <div class="card-image-wrapper">
        <div class="card-badges">${getBadgesHtml(product)}${product.video ? '<span class="badge-tag video">▶ ВИДЕО</span>' : ''}${priceDrop > 0 ? `<span class="badge-tag price-drop" title="Было ${formatPrice(product.price + priceDrop)}">ПОДЕШЕВЕЛ</span>` : ''}</div>
        <button type="button" class="card-fav ${active ? 'active' : ''}" data-fav="${product.id}"
                data-title="${safeTitle}" aria-pressed="${active}"
                aria-label="${active ? 'Убрать из избранного' : 'Добавить в избранное'}: ${safeTitle}">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"></path></svg>
        </button>
        <div class="img-main">
          <img src="${img1}" alt="${safeTitle}" width="820" height="820" loading="lazy" decoding="async"
               onerror="imageFallback(this)">
        </div>
        ${subImagesHtml}
      </div>

      <div class="card-body">
        <div class="card-title">${safeTitle}</div>
        ${kitHtml}
        ${colorsHtml}
        <div class="card-price-block">
          <span class="card-price">${formatPrice(product.price)}</span>
          ${product.oldPrice && product.oldPrice > product.price ? `<span class="card-old-price">${formatPrice(product.oldPrice)}</span>` : ''}
        </div>
        ${stockHtml}
        <div class="card-trust">
          <span class="card-trust-item" title="Проверено при получении">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>
            Проверено
          </span>
          <span class="card-trust-item" title="Гарантия 14 дней">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path><polyline points="9 12 11 14 15 10"></polyline></svg>
            14 дней
          </span>
        </div>
        ${giftShort
          ? `<span class="card-gift" title="${escapeHtml(giftShort)}">🎁 ${escapeHtml(giftShort)}</span>`
          : '<span class="card-gift card-gift--placeholder" aria-hidden="true"></span>'}
        ${showAdd
          ? `<button class="card-btn" data-add="${product.id}">
               ${isOutOfStock ? 'ПОД ЗАКАЗ' : 'В КОРЗИНУ'}
             </button>`
          : ''}
      </div>
    </div>`;
}

function renderCatalog() {
  const catalog = document.getElementById('catalog');
  if (!catalog || !productsLoaded) return;

  const filtered = getFilteredProducts();

  if (!filtered.length) {
    catalog.innerHTML = buildEmptyCatalogHtml();
    return;
  }

  catalog.innerHTML = filtered.map(product => buildProductCard(product, { showAdd: false })).join('');
  animateCatalogCards();
}

// «О нас»: шаги покупки ведут туда, где действие происходит.
// Если плавный скролл недоступен (встроенный браузер, экономия движения) —
// через мгновение переходим к цели без анимации, чтобы шаг не «не работал».
function scrollToElement(el) {
  if (!el) return;
  const reduced = prefersReducedMotion();

  el.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
  if (reduced) return;

  setTimeout(() => {
    if (Math.abs(el.getBoundingClientRect().top) > 8) {
      el.scrollIntoView({ behavior: 'auto', block: 'start' });
    }
  }, 420);
}

function scrollToAboutSection(id) {
  scrollToElement(document.getElementById(id));
}

function handleAboutStep(step) {
  playSound('tap');
  triggerHaptic('selection');

  if (step === 'catalog') {
    setView('home');
    setTimeout(() => {
      scrollToElement(document.getElementById('catalog'));
      document.getElementById('searchInput')?.focus({ preventScroll: true });
    }, 220);
    return;
  }

  if (step === 'manager') {
    openTelegramLink(`https://t.me/${TELEGRAM_USERNAME}`);
    return;
  }

  if (step === 'check') {
    scrollToAboutSection('aboutTrust');
    return;
  }

  if (step === 'warranty') {
    scrollToAboutSection('aboutWarranty');
  }
}

// «О нас»: живые счётчики категорий вместо статичных подписей
function renderAboutCategories() {
  document.querySelectorAll('[data-about-count]').forEach(el => {
    const key = el.dataset.aboutCount;
    const count = products.filter(product => product.category === key).length;
    el.textContent = count
      ? `${count} ${plural(count, 'товар', 'товара', 'товаров')}`
      : 'пока нет';
  });
}

// Пустой результат — не тупик: менеджер, сброс и ближайшие товары
function buildEmptyCatalogHtml() {
  const query = searchQuery.trim();
  const suggestions = products.filter(product => Number(product.stock) > 0).slice(0, 4);

  const chips = Object.entries(CATEGORY_LABELS)
    .filter(([key]) => products.some(product => product.category === key))
    .map(([key, label]) => `<button type="button" class="empty-chip" data-empty-cat="${key}">${escapeHtml(label)}</button>`)
    .join('');

  const suggest = suggestions.map(product => {
    const image = getProductImages(product)[0] || NO_PHOTO;
    return `<button type="button" class="empty-suggest-item" data-empty-product="${product.id}">
      <img src="${image}" alt="" loading="lazy" decoding="async" onerror="imageFallback(this)">
      <span class="empty-suggest-name">${escapeHtml(product.title)}</span>
      <span class="empty-suggest-price">${formatPrice(product.price)}</span>
    </button>`;
  }).join('');

  return `
    <div class="catalog-empty">
      <div class="catalog-empty-icon" aria-hidden="true">🔎</div>
      <div class="catalog-empty-title">${query ? `По запросу «${escapeHtml(query)}» пусто` : 'Ничего не найдено'}</div>
      <p>${query
        ? 'Возможно, товар называется иначе. Напишите менеджеру — подскажем наличие и привезём под заказ.'
        : 'Попробуйте изменить запрос или сбросить фильтры.'}</p>
      <div class="empty-actions">
        <button type="button" class="empty-manager" data-empty-manager="1">НАПИСАТЬ МЕНЕДЖЕРУ</button>
        <button type="button" class="empty-reset" onclick="resetAllFilters()">СБРОСИТЬ ФИЛЬТРЫ</button>
      </div>
      ${chips ? `<div class="empty-chips">${chips}</div>` : ''}
      ${suggest ? `<div class="empty-suggest-title">Может подойти</div><div class="empty-suggest-list">${suggest}</div>` : ''}
    </div>`;
}

function animateCatalogCards() {
  if (catalogAnimated) return;
  catalogAnimated = true;

  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  document.querySelectorAll('#catalog .card').forEach((card, index) => {
    card.classList.add('card-enter');
    card.style.setProperty('--card-delay', `${Math.min(index, 5) * 55}ms`);
    card.addEventListener('animationend', () => {
      card.classList.remove('card-enter');
      card.style.removeProperty('--card-delay');
    }, { once: true });
  });
}

function updateFilterBadge() {
  const badge = document.getElementById('filterBadge');
  const button = document.getElementById('filterBtn');
  if (!badge || !button) return;

  let count = 0;
  if (filters.priceMin != null) count++;
  if (filters.priceMax != null) count++;
  if (filters.inStockOnly) count++;
  if (filters.kitsOnly) count++;

  badge.hidden = count === 0;
  badge.textContent = count;
  button.classList.toggle('active', count > 0);
}

function resetAllFilters() {
  filters = { priceMin: null, priceMax: null, inStockOnly: false, kitsOnly: false };
  currentCategory = 'all';
  searchQuery = '';

  const priceMin = document.getElementById('priceMin');
  const priceMax = document.getElementById('priceMax');
  const inStockOnly = document.getElementById('inStockOnly');
  const kitsOnly = document.getElementById('kitsOnly');
  const searchInput = document.getElementById('searchInput');
  const searchClear = document.getElementById('searchClear');

  if (priceMin) priceMin.value = '';
  if (priceMax) priceMax.value = '';
  if (inStockOnly) inStockOnly.checked = false;
  if (kitsOnly) kitsOnly.checked = false;
  if (searchInput) searchInput.value = '';
  if (searchClear) searchClear.classList.remove('active');

  document.querySelectorAll('.cat-pill').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.cat === 'all');
  });

  updateFilterBadge();
  renderCatalog();
  closeModal('filterModal');
}

function selectCategory(category) {
  currentCategory = category === 'all' ? 'all' : (currentCategory === category ? 'all' : category);

  document.querySelectorAll('.cat-pill').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.cat === currentCategory);
  });

  if (currentCategory !== 'all') {
    searchQuery = '';
    const input = document.getElementById('searchInput');
    const clear = document.getElementById('searchClear');
    if (input) input.value = '';
    if (clear) clear.classList.remove('active');
  }

  renderCatalog();
  playSound('tap');
  triggerHaptic('selection');
}

function openLightbox(src, alt) {
  const image = document.getElementById('lightbox-img');
  if (!image) return;
  image.src = src;
  image.alt = alt || 'Фото товара';
  openModal('lightbox');
}

function closeLightbox() {
  closeModal('lightbox');
}

// ============================================================
// ОТЗЫВЫ ТОВАРА
// ============================================================

function updateProductReviewsButton(productId, count) {
  if (String(currentProductId) !== String(productId)) return;

  const countEl = document.getElementById('productReviewsCount');
  if (countEl) countEl.textContent = String(count);

  const btn = document.getElementById('productReviewsBtn');
  if (btn) {
    btn.classList.toggle('has-reviews', count > 0);
    btn.setAttribute('aria-label', `Отзывы о товаре: ${count}`);
  }
}

async function fetchProductReviews(productId, { force = false } = {}) {
  const key = String(productId);

  if (!force && productReviews.has(key)) return productReviews.get(key);

  if (!ORDERS_ENDPOINT) {
    productReviews.set(key, []);
    return [];
  }

  if (productReviewsRequests.has(key)) return productReviewsRequests.get(key);

  const request = fetch(`${ORDERS_ENDPOINT}/reviews?product=${encodeURIComponent(key)}`, {
    headers: { Accept: 'application/json' }
  })
    .then(response => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.json();
    })
    .then(data => {
      const reviews = Array.isArray(data?.reviews) ? data.reviews : [];
      productReviews.set(key, reviews);
      return reviews;
    })
    .catch(() => productReviews.get(key) || [])
    .finally(() => {
      productReviewsRequests.delete(key);
    });

  productReviewsRequests.set(key, request);
  return request;
}

function refreshProductReviews(productId, { force = true } = {}) {
  const key = String(productId);
  const cached = productReviews.get(key);
  updateProductReviewsButton(key, Array.isArray(cached) ? cached.length : 0);

  fetchProductReviews(key, { force }).then(reviews => {
    updateProductReviewsButton(key, reviews.length);

    if (
      reviewsModalProduct &&
      String(reviewsModalProduct.id) === key &&
      document.getElementById('reviewsModal')?.classList.contains('active')
    ) {
      renderProductReviewsModal(key, reviews);
    }
  });
}

function formatReviewDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
}

function reviewInitials(name) {
  const initials = String(name || 'Клиент')
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map(part => part[0] || '')
    .join('')
    .toUpperCase();

  return initials || 'К';
}

function renderReviewStars(rating) {
  const value = Math.max(0, Math.min(5, Math.round(Number(rating) || 0)));
  if (!value) return '';

  return `<div class="product-review-stars" aria-label="Оценка ${value} из 5">${'★'.repeat(value)}<span>${'☆'.repeat(5 - value)}</span></div>`;
}

function renderReviewCard(review) {
  const author = review?.author || {};
  const name = author.name || 'Клиент';
  const username = author.username ? `@${author.username}` : '';
  const date = formatReviewDate(review?.at);
  const sourceLink = /^https:\/\/t\.me\//i.test(review?.source?.link || '')
    ? review.source.link
    : '';
  const photo = /^https:\/\/[^ ]+\/media\/[0-9a-f-]{36}$/i.test(String(review?.photo || ''))
    ? review.photo
    : '';

  return `
    <article class="product-review-card">
      ${isManager ? `
        <button type="button" class="product-review-delete"
                data-review-delete="${escapeHtml(review.id)}"
                data-review-product="${escapeHtml(review.productId)}"
                aria-label="Удалить отзыв" title="Удалить отзыв">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>
        </button>` : ''}
      <div class="product-review-head">
        <div class="product-review-avatar" aria-hidden="true">${escapeHtml(reviewInitials(name))}</div>
        <div class="product-review-author">
          <div class="product-review-name">${escapeHtml(name)}</div>
          <div class="product-review-meta">
            <span>${username ? escapeHtml(username) : 'клиент магазина'}</span>
            ${date ? `<span>·</span><time datetime="${escapeHtml(review.at || '')}">${escapeHtml(date)}</time>` : ''}
          </div>
          ${renderReviewStars(review?.rating)}
        </div>
      </div>
      <div class="product-review-badge">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path></svg>
        ${review?.verified ? 'Проверенный отзыв из Telegram' : 'Отзыв из Telegram'}
      </div>
      <p class="product-review-text">${escapeHtml(review?.text || '')}</p>
      ${photo ? `
        <button type="button" class="product-review-photo-btn"
                onclick="openLightbox('${escapeHtml(photo)}', 'Фото отзыва')">
          <img class="product-review-photo" src="${escapeHtml(photo)}" alt="Фото из отзыва"
               loading="lazy" decoding="async" onerror="imageFallback(this)">
        </button>` : ''}
      ${sourceLink ? `<a class="product-review-source" href="${escapeHtml(sourceLink)}" target="_blank" rel="noopener">Открыть источник в Telegram</a>` : ''}
    </article>`;
}

function deleteProductReview(button) {
  const reviewId = button?.dataset.reviewDelete;
  const productId = button?.dataset.reviewProduct;
  if (!reviewId || !productId) return;

  openConfirm({
    title: 'Удалить отзыв?',
    text: 'Отзыв и прикреплённое фото исчезнут у всех покупателей. Восстановить не получится.',
    confirmText: 'УДАЛИТЬ',
    onConfirm: async () => {
      const initData = ensureTelegramApp()?.initData || '';
      if (!ORDERS_ENDPOINT || !initData) {
        showToast('Откройте сайт через Telegram, чтобы удалять отзывы', 'error');
        return;
      }

      try {
        const response = await fetch(ORDERS_ENDPOINT, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'review-delete',
            reviewId,
            productId,
            initData
          })
        });

        if (!response.ok) {
          showToast('Не удалось удалить отзыв', 'error');
          return;
        }

        const key = String(productId);
        const next = (productReviews.get(key) || [])
          .filter(review => String(review.id) !== String(reviewId));
        productReviews.set(key, next);
        updateProductReviewsButton(key, next.length);

        if (
          reviewsModalProduct &&
          String(reviewsModalProduct.id) === key &&
          document.getElementById('reviewsModal')?.classList.contains('active')
        ) {
          renderProductReviewsModal(key, next);
        }

        playSound('success');
        triggerHaptic('success');
        showToast('Отзыв удалён', 'success');
      } catch (error) {
        showToast('Нет связи с сервером', 'error');
      }
    }
  });
}

function renderProductReviewsModal(productId, reviews, { loading = false } = {}) {
  const body = document.getElementById('reviewsBody');
  if (!body) return;

  if (loading && !reviews.length) {
    body.innerHTML = '<div class="product-reviews-loading">Загружаем отзывы…</div>';
    return;
  }

  if (!reviews.length) {
    body.innerHTML = `
      <div class="product-reviews-empty">
        <div class="product-reviews-empty-icon" aria-hidden="true">💬</div>
        <div class="product-reviews-empty-title">Пока нет отзывов</div>
        <p>Здесь появятся только настоящие отзывы клиентов. Менеджер добавляет их, пересылая боту сообщение из Telegram — автор и текст сохраняются.</p>
      </div>`;
    return;
  }

  const rated = reviews.filter(review => Number(review?.rating) > 0);
  const averageRating = rated.length
    ? rated.reduce((sum, review) => sum + Number(review.rating), 0) / rated.length
    : 0;

  body.innerHTML = `
    <div class="product-reviews-summary">
      <span class="product-reviews-summary-count">${reviews.length}</span>
      <span>${plural(reviews.length, 'отзыв', 'отзыва', 'отзывов')} от клиентов</span>
      ${rated.length ? `<span class="product-reviews-average">${averageRating.toFixed(1).replace('.', ',')} ★</span>` : ''}
    </div>
    <div class="product-reviews-list">
      ${reviews.map(renderReviewCard).join('')}
    </div>
    <div class="product-reviews-trust">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path><path d="m9 12 2 2 4-4"></path></svg>
      <span>Отзывы добавляет менеджер только пересылкой реального сообщения из Telegram. Поэтому в карточке видно, от кого отзыв.</span>
    </div>`;
}

function openProductReviews(product) {
  if (!product) return;

  trackEvent('review_open', product.id);

  reviewsModalProduct = product;

  const subtitle = document.getElementById('reviewsSubtitle');
  if (subtitle) subtitle.textContent = product.title;

  const cached = productReviews.get(String(product.id));
  renderProductReviewsModal(product.id, Array.isArray(cached) ? cached : [], {
    loading: !Array.isArray(cached)
  });

  openModal('reviewsModal');
  playSound('tap');
  triggerHaptic('selection');

  fetchProductReviews(product.id, { force: true }).then(reviews => {
    if (!reviewsModalProduct || String(reviewsModalProduct.id) !== String(product.id)) return;

    updateProductReviewsButton(product.id, reviews.length);

    if (document.getElementById('reviewsModal')?.classList.contains('active')) {
      renderProductReviewsModal(product.id, reviews);
    }
  });
}

// ============================================================
// АНАЛИТИКА ВОРОНКИ (МЕНЕДЖЕР)
// ============================================================

function analyticsPct(value) {
  return `${Math.max(0, Math.min(100, Math.round(Number(value) || 0)))}%`;
}

function formatAnalyticsDayKey(dateKey) {
  const parts = String(dateKey || '').split('-');
  return parts.length === 3 ? `${parts[2]}.${parts[1]}` : String(dateKey || '');
}

function renderAnalytics(stats) {
  const body = document.getElementById('analyticsBody');
  if (!body) return;

  const funnel = stats?.funnel || {};
  const conversion = stats?.conversion || {};
  const events = stats?.events || {};
  const daily = Array.isArray(stats?.daily) ? stats.daily : [];
  const stages = [
    { key: 'view', icon: '👀', label: 'Смотрели товар' },
    { key: 'cart', icon: '🛒', label: 'Добавили в корзину' },
    { key: 'checkout', icon: '📝', label: 'Начали оформление' },
    { key: 'order', icon: '✅', label: 'Оформили заказ' }
  ];
  const maxStage = Math.max(1, ...stages.map(stage => Number(funnel[stage.key]) || 0));
  const rates = [
    ['Просмотр → корзина', conversion.viewToCart],
    ['Корзина → оформление', conversion.cartToCheckout],
    ['Оформление → заказ', conversion.checkoutToOrder],
    ['Просмотр → заказ', conversion.viewToOrder]
  ];
  const top = (Array.isArray(stats?.products) ? stats.products : []).slice(0, 5).map(item => {
    const product = products.find(entry => String(entry.id) === String(item.id));
    return {
      title: product?.title || `Товар ${item.id}`,
      view: Number(item.view) || 0,
      cart: Number(item.cart) || 0,
      order: Number(item.order) || 0
    };
  });
  const sources = Array.isArray(stats?.sources) ? stats.sources : [];

  const hasData = (Number(funnel.view) || 0) > 0
    || (Number(events.order_created) || 0) > 0
    || (Number(events.page_open) || 0) > 0
    || sources.length > 0;

  if (!hasData) {
    body.innerHTML = `
      <div class="analytics-empty">
        <div class="analytics-empty-icon">📊</div>
        <div class="analytics-empty-title">Пока нет данных</div>
        <p>Откройте пару карточек товара и добавьте что-нибудь в корзину — цифры появятся здесь в течение минуты.</p>
      </div>
      <button type="button" class="analytics-refresh" data-analytics-refresh>ОБНОВИТЬ</button>
    `;
    return;
  }

  body.innerHTML = `
    <div class="analytics-period">
      Воронка за ${Number(stats?.period?.days) || 7} дн.
      <span>${escapeHtml(formatAnalyticsDayKey(stats?.period?.from))} — ${escapeHtml(formatAnalyticsDayKey(stats?.period?.to))}</span>
    </div>
    <div class="analytics-stages">
      ${stages.map(stage => {
        const value = Number(funnel[stage.key]) || 0;
        const width = Math.max(4, Math.round((value / maxStage) * 100));
        return `
          <div class="analytics-stage">
            <div class="analytics-stage-head">
              <span class="analytics-stage-label">${stage.icon} ${escapeHtml(stage.label)}</span>
              <span class="analytics-stage-value">${value}</span>
            </div>
            <div class="analytics-stage-track">
              <span class="analytics-stage-fill" style="width:${width}%"></span>
            </div>
          </div>`;
      }).join('')}
    </div>
    <div class="analytics-rates">
      ${rates.map(([label, value]) => `
        <div class="analytics-rate">
          <span class="analytics-rate-value">${analyticsPct(value)}</span>
          <span class="analytics-rate-label">${escapeHtml(label)}</span>
        </div>`).join('')}
    </div>
    ${sources.length ? `
      <div class="analytics-section-title">ИСТОЧНИКИ / КАНАЛ</div>
      <div class="analytics-sources">
        ${sources.map(item => `
          <div class="analytics-source">
            <div>
              <div class="analytics-source-name">${escapeHtml(item.source || 'direct')}</div>
              <div class="analytics-source-meta">${Number(item.visits) || 0} визитов · ${Number(item.orders) || 0} заказов · ${analyticsPct(item.conversion)}</div>
            </div>
            <div class="analytics-source-values">${formatPrice(Number(item.revenue) || 0)}</div>
          </div>`).join('')}
      </div>` : ''}
    <div class="analytics-section-title">ПО ДНЯМ</div>
    <div class="analytics-days">
      ${daily.map(day => `
        <div class="analytics-day">
          <span class="analytics-day-date">${escapeHtml(formatAnalyticsDayKey(day.date))}</span>
          <span class="analytics-day-stats">👀 ${Number(day.funnel?.view) || 0} · 🛒 ${Number(day.funnel?.cart) || 0} · ✅ ${Number(day.funnel?.order) || 0}</span>
        </div>`).join('')}
    </div>
    ${top.length ? `
      <div class="analytics-section-title">ТОП ТОВАРОВ</div>
      <div class="analytics-top">
        ${top.map((item, index) => `
          <div class="analytics-top-item">
            <span class="analytics-top-rank">${index + 1}</span>
            <div class="analytics-top-info">
              <div class="analytics-top-title">${escapeHtml(item.title)}</div>
              <div class="analytics-top-meta">${item.view} ${plural(item.view, 'просмотр', 'просмотра', 'просмотров')} · ${item.cart} в корзине · ${item.order} ${plural(item.order, 'заказ', 'заказа', 'заказов')}</div>
            </div>
          </div>`).join('')}
      </div>` : ''}
    <button type="button" class="analytics-refresh" data-analytics-refresh>ОБНОВИТЬ</button>
  `;
}

async function loadAnalytics() {
  const body = document.getElementById('analyticsBody');
  if (body) body.innerHTML = '<div class="analytics-loading">Считаем воронку…</div>';

  try {
    const initData = encodeURIComponent(tg?.initData || '');
    const response = await fetch(`${ORDERS_ENDPOINT}/stats?days=7&initData=${initData}`, { cache: 'no-store' });
    if (!response.ok) throw new Error(`stats_${response.status}`);
    renderAnalytics(await response.json());
  } catch (error) {
    if (body) {
      body.innerHTML = `
        <div class="analytics-empty">
          <div class="analytics-empty-icon">🔒</div>
          <div class="analytics-empty-title">Аналитика недоступна</div>
          <p>Она открывается только менеджеру из Telegram-бота. Запустите магазин кнопкой в боте и попробуйте снова.</p>
        </div>`;
    }
  }
}

function openAnalytics() {
  if (!isManager) {
    showToast('Аналитика доступна только менеджеру', 'error');
    return;
  }

  openModal('analyticsModal');
  playSound('tap');
  triggerHaptic('selection');
  loadAnalytics();
}

// ============================================================
// ИНБОКС И ИСТОРИЯ ДЕЙСТВИЙ (МЕНЕДЖЕР)
// ============================================================

let inboxFetchedAt = 0;
let inboxLoading = false;

function inboxTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('ru-RU', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function renderManagerInbox(data) {
  const grid = document.getElementById('inboxGrid');
  if (!grid) return;

  const orders = data?.orders || {};
  const reservations = data?.reservations || {};
  const reviews = data?.reviews || {};
  const messages = data?.messages || {};
  const stock = data?.stock || {};
  const total = Number(data?.total) || 0;

  const badge = document.getElementById('navEditBadge');
  if (badge) {
    badge.textContent = String(total);
    badge.hidden = total <= 0;
  }

  const reservationsCount = Number(reservations.pending || 0) + Number(reservations.active || 0);
  const hasAnything = Number(orders.count) || reservationsCount || Number(reviews.count) || Number(messages.count) || Number(stock.count);

  if (!hasAnything) {
    grid.innerHTML = '<div class="inbox-empty">Всё спокойно — новых задач нет.</div>';
    return;
  }

  const orderLines = (orders.latest || []).map(order => `
    <div class="inbox-line">
      <span>${escapeHtml(order.name || 'Покупатель')}</span>
      <b>${formatPrice(order.total)}</b>
    </div>`).join('');

  const reservationLines = (reservations.latest || []).map(item => `
    <div class="inbox-line">
      <span>${escapeHtml(item.title || 'Товар')}</span>
      <b>${item.status === 'pending' ? 'ждёт оплату' : 'активна'}</b>
    </div>`).join('');

  const reviewLines = (reviews.latest || []).map(item => `
    <div class="inbox-line">
      <span>${escapeHtml(item.productTitle)} · ${escapeHtml(item.author)}</span>
      <b>${item.rating ? `${item.rating}★` : '—'}</b>
    </div>`).join('');

  const messageLines = (messages.latest || []).map(item => `
    <div class="inbox-line">
      <span>${escapeHtml(item.name)}</span>
      <b>${escapeHtml(String(item.text || '').slice(0, 34))}</b>
    </div>`).join('');

  const stockLines = (stock.latest || []).map(item => `
    <button type="button" class="inbox-stock" data-inbox-product="${escapeHtml(item.id)}">
      <span>${escapeHtml(item.title)}</span>
      <b>${item.stock} шт.</b>
    </button>`).join('');

  grid.innerHTML = `
    <button type="button" class="inbox-card ${Number(orders.count) ? 'hot' : ''}" data-inbox-orders>
      <span class="inbox-card-top">
        <span class="inbox-card-title">Заказы</span>
        <span class="inbox-count">${Number(orders.count) || 0}</span>
      </span>
      <span class="inbox-card-hint">${Number(orders.count) ? 'Ждут подтверждения' : 'Нет новых'}</span>
      ${orderLines}
    </button>

    <div class="inbox-card ${Number(reservations.pending) ? 'hot' : ''}">
      <span class="inbox-card-top">
        <span class="inbox-card-title">Брони</span>
        <span class="inbox-count">${reservationsCount}</span>
      </span>
      <span class="inbox-card-hint">Оплата: ${Number(reservations.pending) || 0} · активные: ${Number(reservations.active) || 0}</span>
      ${reservationLines}
    </div>

    <div class="inbox-card">
      <span class="inbox-card-top">
        <span class="inbox-card-title">Отзывы</span>
        <span class="inbox-count">${Number(reviews.count) || 0}</span>
      </span>
      <span class="inbox-card-hint">За 7 дней</span>
      ${reviewLines}
    </div>

    <div class="inbox-card">
      <span class="inbox-card-top">
        <span class="inbox-card-title">Сообщения</span>
        <span class="inbox-count">${Number(messages.count) || 0}</span>
      </span>
      <span class="inbox-card-hint">За 48 часов</span>
      ${messageLines}
    </div>

    <div class="inbox-card inbox-card--wide ${Number(stock.count) ? 'hot' : ''}">
      <span class="inbox-card-top">
        <span class="inbox-card-title">Остатки</span>
        <span class="inbox-count">${Number(stock.count) || 0}</span>
      </span>
      <span class="inbox-card-hint">1 шт. или меньше</span>
      ${stockLines}
    </div>
  `;
}

async function loadManagerInbox(force = false) {
  const grid = document.getElementById('inboxGrid');
  if (!grid || !isManager) return;

  if (!ORDERS_ENDPOINT) {
    grid.innerHTML = '<div class="inbox-empty">Инбокс доступен менеджеру из Telegram.</div>';
    return;
  }

  // Не дёргаем Worker чаще раза в 15 секунд: кнопка «Обновить» делает force.
  if (!force && grid.dataset.loaded === '1' && Date.now() - Number(inboxFetchedAt) < 15000) return;
  if (inboxLoading) return;

  inboxLoading = true;
  grid.innerHTML = '<div class="inbox-loading">Загружаем…</div>';

  try {
    const initData = encodeURIComponent(tg?.initData || '');
    const response = await fetch(`${ORDERS_ENDPOINT}/inbox?initData=${initData}`, { cache: 'no-store' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    renderManagerInbox(await response.json());
    inboxFetchedAt = Date.now();
    grid.dataset.loaded = '1';
  } catch (error) {
    grid.innerHTML = '<div class="inbox-empty">Не удалось загрузить инбокс.</div>';
  } finally {
    inboxLoading = false;
  }
}

function renderHistory(actions) {
  const body = document.getElementById('historyBody');
  if (!body) return;

  if (!actions.length) {
    body.innerHTML = '<div class="analytics-empty"><div class="analytics-empty-icon">🧾</div><div class="analytics-empty-title">Пока пусто</div><p>Здесь появятся действия менеджеров: правки товаров, заказы, брони, отзывы и рассылки.</p></div>';
    return;
  }

  body.innerHTML = `<div class="history-list">${actions.map(action => `
    <div class="history-item">
      <span class="history-dot history-dot--${escapeHtml(action.type || 'other')}" aria-hidden="true"></span>
      <span class="history-info">
        <span class="history-summary">${escapeHtml(action.summary || '')}</span>
        <span class="history-meta">${escapeHtml(action.actor?.name || action.actor?.username || 'Менеджер')} · ${escapeHtml(inboxTime(action.at))}</span>
      </span>
    </div>`).join('')}</div>`;
}

async function loadHistory() {
  const body = document.getElementById('historyBody');
  if (!body || !isManager) return;

  body.innerHTML = '<div class="analytics-loading">Загружаем историю…</div>';

  try {
    const initData = encodeURIComponent(tg?.initData || '');
    const response = await fetch(`${ORDERS_ENDPOINT}/actions?initData=${initData}`, { cache: 'no-store' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    renderHistory(Array.isArray(data?.actions) ? data.actions : []);
  } catch (error) {
    body.innerHTML = '<div class="analytics-empty"><div class="analytics-empty-icon">🔒</div><div class="analytics-empty-title">История недоступна</div><p>Откройте магазин через бота от имени менеджера.</p></div>';
  }
}

function openHistory() {
  if (!isManager) {
    showToast('История доступна только менеджеру', 'error');
    return;
  }

  openModal('historyModal');
  playSound('tap');
  triggerHaptic('selection');
  loadHistory();
}

// ============================================================
// ПФ ПАНЕЛЬ (МЕНЕДЖЕР)
// ============================================================

async function pfApiPost(payload) {
  const initData = ensureTelegramApp()?.initData || tg?.initData || '';
  const response = await fetch(ORDERS_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, initData })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || `HTTP ${response.status}`);
    error.code = data.error || '';
    throw error;
  }
  return data;
}

function pfErrorMessage(error) {
  const labels = {
    manager_only: 'Нет прав менеджера',
    invalid_cost: 'Проверьте закупочную цену',
    invalid_user: 'Не выбран клиент',
    invalid_date: 'Укажите дату и время',
    invalid_content: 'Не удалось удалить запись',
    invalid_reservation: 'Бронь не найдена',
    not_found: 'Запись не найдена',
    already_processed: 'Бронь уже обработана',
    out_of_stock: 'Товар уже распродан',
    not_active: 'Бронь не активна',
    kit_cost_derived: 'Закупка комплекта считается по составу',
    prompt_required: 'Напишите запрос для нейросети',
    template_required: 'Загрузите или вставьте шаблон поста',
    ai_unavailable: 'Нейросеть пока не подключена на Worker',
    ai_failed: 'Нейросеть не ответила — попробуйте ещё раз',
    ai_empty: 'Нейросеть вернула пустой ответ'
  };
  return labels[error?.code] || 'Не удалось выполнить действие';
}

function updateCostInputsFromPanel() {
  document.querySelectorAll('[data-edit-field="cost"]').forEach(input => {
    if (document.activeElement === input) return;
    const card = input.closest('[data-edit-id]');
    const id = card?.dataset.editId;
    if (!id || managerCosts[id] === undefined) return;
    input.value = Number(managerCosts[id]) || 0;
  });
}

function renderPfOverview(data) {
  const box = document.getElementById('pfOverviewQuick');
  if (!box || !data) return;

  const overview = data.overview || {};
  const finance = data.finance || {};
  const today = finance.today || {};
  const week = finance.week || {};

  box.innerHTML = `
    <div class="pf-stats-grid">
      <div class="pf-stat">
        <div class="pf-stat-label">Выручка сегодня</div>
        <div class="pf-stat-value">${formatPrice(today.revenue || 0)}</div>
        <div class="pf-stat-sub">${Number(today.orders) || 0} заказов · прибыль ${formatPrice(today.profit || 0)}</div>
      </div>
      <div class="pf-stat">
        <div class="pf-stat-label">Прибыль за 7 дней</div>
        <div class="pf-stat-value ${Number(week.profit) < 0 ? 'bad' : 'good'}">${formatPrice(week.profit || 0)}</div>
        <div class="pf-stat-sub">выручка ${formatPrice(week.revenue || 0)} · маржа ${Number(week.margin) || 0}%</div>
      </div>
      <div class="pf-stat">
        <div class="pf-stat-label">Новые заказы</div>
        <div class="pf-stat-value ${Number(overview.newOrders) ? 'warn' : ''}">${Number(overview.newOrders) || 0}</div>
        <div class="pf-stat-sub">ждут подтверждения</div>
      </div>
      <div class="pf-stat">
        <div class="pf-stat-label">Брони 24 часа</div>
        <div class="pf-stat-value ${Number(overview.pendingReservations) ? 'warn' : ''}">${(Number(overview.pendingReservations) || 0) + (Number(overview.activeReservations) || 0)}</div>
        <div class="pf-stat-sub">ждут оплату: ${Number(overview.pendingReservations) || 0} · активны: ${Number(overview.activeReservations) || 0}</div>
      </div>
      <div class="pf-stat">
        <div class="pf-stat-label">Клиенты</div>
        <div class="pf-stat-value">${Number(overview.customers) || 0}</div>
        <div class="pf-stat-sub">в CRM lite</div>
      </div>
      <div class="pf-stat">
        <div class="pf-stat-label">Низкий остаток</div>
        <div class="pf-stat-value ${Number(overview.lowStock) ? 'warn' : ''}">${Number(overview.lowStock) || 0}</div>
        <div class="pf-stat-sub">позиций ≤ 1 шт.</div>
      </div>
      <div class="pf-stat">
        <div class="pf-stat-label">Гарантия</div>
        <div class="pf-stat-value ${Number(overview.warrantiesSoon) ? 'warn' : ''}">${Number(overview.warrantiesSoon) || 0}</div>
        <div class="pf-stat-sub">скоро заканчивается</div>
      </div>
      <div class="pf-stat">
        <div class="pf-stat-label">Контент</div>
        <div class="pf-stat-value">${Number(overview.contentUpcoming) || 0}</div>
        <div class="pf-stat-sub">публикаций в плане</div>
      </div>
    </div>
    <div class="pf-meta">Закупка на складе: <strong>${formatPrice(finance.stockCost || 0)}</strong> · в рознице: <strong>${formatPrice(finance.stockRetail || 0)}</strong> · потенциал: <strong>${formatPrice(finance.stockPotentialProfit || 0)}</strong></div>
    <div class="pf-actions">
      <button type="button" class="pf-btn pf-btn--small" data-pf-jump="customers">Клиенты</button>
      <button type="button" class="pf-btn pf-btn--small" data-pf-jump="reservations">Брони</button>
      <button type="button" class="pf-btn pf-btn--small" data-pf-jump="content">Контент</button>
      <button type="button" class="pf-btn pf-btn--small" data-pf-jump="money">Деньги</button>
      <button type="button" class="pf-btn pf-btn--small" data-pf-jump="diagnostics">Диагностика</button>
    </div>`;
}

function renderPfCustomers(data) {
  const list = document.getElementById('pfCustomersList');
  if (!list) return;

  if (!data) {
    list.innerHTML = '<div class="pf-loading">Загружаем клиентов…</div>';
    return;
  }

  const query = String(document.getElementById('pfCustomerSearch')?.value || '').trim().toLowerCase();
  const all = Array.isArray(data.customers) ? data.customers : [];
  const filtered = !query ? all : all.filter(customer => [
    customer.name,
    customer.username,
    customer.phone,
    customer.id,
    (customer.tags || []).join(' '),
    customer.note
  ].some(value => String(value || '').toLowerCase().includes(query)));

  if (!filtered.length) {
    list.innerHTML = `<div class="pf-empty">${all.length ? 'По запросу ничего не найдено.' : 'Клиентов пока нет. Они появятся после первых заказов, сообщений боту или добавлений в избранное.'}</div>`;
    return;
  }

  list.innerHTML = filtered.slice(0, 80).map(customer => `
    <article class="pf-card pf-customer-card" data-customer-id="${escapeHtml(customer.id)}">
      <div class="pf-card-head">
        <div>
          <div class="pf-card-title">${escapeHtml(customer.name)}</div>
          <div class="pf-card-sub">${customer.username ? `@${escapeHtml(customer.username)} · ` : ''}ID ${escapeHtml(customer.id)}${customer.phone ? ` · ${escapeHtml(customer.phone)}` : ''}</div>
        </div>
        <button type="button" class="pf-btn pf-btn--small" data-pf-customer-open="${escapeHtml(customer.id)}">Карточка</button>
      </div>
      <div class="pf-meta">
        Заказов: <strong>${Number(customer.orders) || 0}</strong> · Сумма: <strong>${formatPrice(customer.total || 0)}</strong>${customer.favoritesCount ? ` · В избранном: ${Number(customer.favoritesCount)}` : ''}${customer.lastOrderAt ? ` · Последний: ${escapeHtml(inboxTime(customer.lastOrderAt))}` : ''}
      </div>
      ${(customer.tags || []).length ? `<div class="pf-row pf-tags-row">${customer.tags.map(tag => `<span class="pf-chip pf-chip--accent">${escapeHtml(tag)}</span>`).join('')}</div>` : ''}
      ${customer.note ? `<div class="pf-meta">Заметка: ${escapeHtml(customer.note)}</div>` : ''}
      <details>
        <summary>Заметка и теги</summary>
        <form class="pf-customer-form" data-crm-form data-user-id="${escapeHtml(customer.id)}">
          <label class="pf-field"><span>ТЕГИ (ЧЕРЕЗ ЗАПЯТУЮ)</span>
            <input type="text" data-crm-tags maxlength="300" value="${escapeHtml((customer.tags || []).join(', '))}" placeholder="vip, постоянный, опт">
          </label>
          <label class="pf-field pf-field--wide"><span>ЗАМЕТКА</span>
            <textarea rows="3" data-crm-note maxlength="1000" placeholder="Что важно помнить о клиенте">${escapeHtml(customer.note || '')}</textarea>
          </label>
          <button type="submit" class="pf-btn pf-btn--primary pf-btn--small">СОХРАНИТЬ</button>
        </form>
      </details>
    </article>`).join('');
}

async function saveCrmForm(form) {
  const userId = form?.dataset.userId;
  if (!userId || !ORDERS_ENDPOINT) return;
  const button = form.querySelector('button[type="submit"]');
  const tags = form.querySelector('[data-crm-tags]')?.value || '';
  const note = form.querySelector('[data-crm-note]')?.value || '';
  if (button) {
    button.disabled = true;
    button.textContent = 'СОХРАНЯЕМ…';
  }
  try {
    const data = await pfApiPost({ type: 'crm-update', userId, tags, note });
    if (managerPanelData?.customers) {
      const customer = managerPanelData.customers.find(item => String(item.id) === String(userId));
      if (customer) {
        customer.tags = Array.isArray(data.customer?.tags) ? data.customer.tags : [];
        customer.note = String(data.customer?.note || '');
        customer.crmUpdatedAt = data.customer?.updatedAt || new Date().toISOString();
      }
    }
    renderPfCustomers(managerPanelData);
    showToast('Клиент сохранён', 'success');
    playSound('success');
    triggerHaptic('success');
  } catch (error) {
    showToast(pfErrorMessage(error), 'error');
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = 'СОХРАНИТЬ';
    }
  }
}

function renderPfReservations(data) {
  const box = document.getElementById('pfReservationsList');
  if (!box) return;

  if (!data) {
    box.innerHTML = '<div class="pf-loading">Загружаем брони…</div>';
    return;
  }

  const items = Array.isArray(data.reservations) ? data.reservations : [];
  if (!items.length) {
    box.innerHTML = '<div class="pf-empty">Активных броней нет. Новые заявки появятся здесь и в боте.</div>';
    return;
  }

  box.innerHTML = items.map(item => `
    <article class="pf-card">
      <div class="pf-card-head">
        <div>
          <div class="pf-card-title">${escapeHtml(item.productTitle)}</div>
          <div class="pf-card-sub">${escapeHtml(item.user?.name || 'Клиент')}${item.user?.username ? ` · @${escapeHtml(item.user.username)}` : ''} · ${formatPrice(item.price)}</div>
        </div>
        <span class="pf-chip ${item.status === 'active' ? 'pf-chip--accent' : 'pf-chip--warn'}">${item.status === 'active' ? 'АКТИВНА' : 'ЖДЁТ ОПЛАТУ'}</span>
      </div>
      <div class="pf-meta">
        Депозит: <strong>${formatPrice(item.deposit)}</strong> · ${item.status === 'active' ? 'до' : 'заявка истекает'} ${escapeHtml(inboxTime(item.expiresAt))} · осталось ${Number(item.hoursLeft) || 0} ч
      </div>
      <div class="pf-actions">
        ${item.status === 'pending' ? `<button type="button" class="pf-btn pf-btn--primary pf-btn--small" data-reservation-action="confirm" data-reservation-id="${escapeHtml(item.id)}">ОПЛАТА ПОЛУЧЕНА</button>` : ''}
        ${item.status === 'active' ? `<button type="button" class="pf-btn pf-btn--primary pf-btn--small" data-reservation-action="complete" data-reservation-id="${escapeHtml(item.id)}">ВЫДАНО</button>` : ''}
        <button type="button" class="pf-btn pf-btn--danger pf-btn--small" data-reservation-action="cancel" data-reservation-id="${escapeHtml(item.id)}">ОТМЕНИТЬ</button>
      </div>
    </article>`).join('');
}

async function applyPanelReservation(reservationId, action, button) {
  if (!ORDERS_ENDPOINT) return;
  if (button) button.disabled = true;
  try {
    await pfApiPost({ type: 'reservation', reservationId, action });
    showToast(action === 'confirm' ? 'Оплата принята — бронь на 24 часа' : (action === 'complete' ? 'Товар выдан, гарантия 14 дней' : 'Бронь отменена'), 'success');
    playSound('success');
    triggerHaptic('success');
    await fetchManagerPanel(true);
    loadManagerInbox(true);
  } catch (error) {
    showToast(pfErrorMessage(error), 'error');
  } finally {
    if (button) button.disabled = false;
  }
}

function handlePanelReservationClick(button) {
  const reservationId = button.dataset.reservationId;
  const action = button.dataset.reservationAction;
  if (!reservationId || !action) return;

  if (action === 'cancel') {
    openConfirm({
      title: 'Отменить бронь?',
      text: 'Товар вернётся в наличие, покупатель получит уведомление. Предоплату вернёт менеджер.',
      confirmText: 'ОТМЕНИТЬ БРОНЬ',
      icon: 'trash',
      onConfirm: () => applyPanelReservation(reservationId, action, button)
    });
    return;
  }
  applyPanelReservation(reservationId, action, button);
}

function channelSourceInputValue() {
  const input = document.getElementById('pfContentSource');
  const raw = String(input?.value || 'tg').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return raw || 'direct';
}

function buildChannelLink(to) {
  const source = channelSourceInputValue();
  if (!ORDERS_ENDPOINT) {
    return to.startsWith('product:')
      ? `${location.origin}${location.pathname}?product=${to.split(':')[1]}&src=${source}`
      : `${location.origin}${location.pathname}?src=${source}`;
  }
  return `${ORDERS_ENDPOINT}/go?src=${encodeURIComponent(source)}&to=${encodeURIComponent(to)}`;
}

function generateProductContent(product, source, productLink) {
  const title = String(product?.title || 'Товар');
  const price = Number(product?.price) || 0;
  const oldPrice = Number(product?.oldPrice) || 0;
  const priceLine = oldPrice > price && price > 0
    ? `${formatPrice(price)} вместо ${formatPrice(oldPrice)}`
    : formatPrice(price);
  const gift = String(product?.gift_short || product?.gift_desc || '').replace('🎁', '').trim();
  const rawDesc = String(product?.desc || '').trim();
  const desc = rawDesc ? rawDesc.slice(0, 900) : '';
  const kitParts = product?.kit ? (product.components || []).map(c => `${c.title} × ${c.qty || 1}`).join(' + ') : '';
  const storeLink = buildChannelLink('store');
  const link = productLink || buildChannelLink(`product:${product?.id || ''}`);

  const tgLines = [
    `🔥 ${title}`,
    priceLine,
    kitParts ? `В комплекте: ${kitParts}` : '',
    gift ? `🎁 Подарок: ${gift}` : '',
    '',
    desc,
    '',
    '✅ Гарантия 14 дней · проверка при получении',
    '🚚 Доставка по России и самовывоз в Барнауле',
    `Заказать: ${link}`
  ].filter((line, index, arr) => line !== '' || (arr[index - 1] !== '' && arr[index + 1] !== ''));

  const avito = [
    title,
    `Цена: ${formatPrice(price)}`,
    kitParts ? `Комплект: ${kitParts}` : '',
    gift ? `Подарок: ${gift}` : '',
    '',
    desc.slice(0, 1500),
    '',
    'Самовывоз: Барнаул, Павловский тракт, 307к3',
    'Отправка по России через Авито Доставку.',
    'Гарантия 14 дней, проверка при получении.'
  ].filter(Boolean).join('\n');

  const story = [
    title,
    priceLine,
    gift ? `🎁 ${gift}` : 'Гарантия 14 дней',
    'Заказывай в PF Store',
    storeLink
  ].join('\n');

  const reel = [
    'Сценарий клипа · 9:16 · 15–20 секунд',
    '0–3 с: крупный план товара — «' + title + '»',
    '3–8 с: детали или видео — «' + priceLine + '»',
    gift ? '8–12 с: подарок — «' + gift + '»' : '8–12 с: гарантия 14 дней и проверка при получении',
    '12–16 с: «Заказать в PF Store»',
    '',
    'СУБТИТРЫ · SRT',
    '1',
    '00:00:00,000 --> 00:00:03,000',
    title,
    '2',
    '00:00:03,000 --> 00:00:08,000',
    priceLine,
    '3',
    '00:00:08,000 --> 00:00:12,000',
    gift ? `Подарок: ${gift}` : 'Гарантия 14 дней',
    '4',
    '00:00:12,000 --> 00:00:16,000',
    'Заказать в PF Store'
  ].join('\n');

  return { telegram: tgLines.join('\n'), avito, story, reel, link, source };
}

function syncPfTemplateFromPanel(data) {
  const input = document.getElementById('pfTemplateText');
  if (!input) return;
  const saved = String(data?.settings?.tgTemplate || '').trim();
  if (!input.value.trim() && saved) input.value = saved;
}

function setPfAiStatus(text, busy = false) {
  const el = document.getElementById('pfAiStatus');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('is-busy', Boolean(busy));
}

function updatePfAiButtons() {
  const result = String(document.getElementById('pfAiResult')?.value || '').trim();
  const copyBtn = document.getElementById('pfAiCopy');
  const planBtn = document.getElementById('pfAiToPlan');
  if (copyBtn) copyBtn.disabled = !result;
  if (planBtn) planBtn.disabled = !result;
}

function setPfAiResult(text) {
  const result = document.getElementById('pfAiResult');
  if (result) result.value = String(text || '');
  updatePfAiButtons();
}

async function handlePfTemplateFile(input) {
  const file = input?.files?.[0];
  if (!file) return;

  if (file.size > 200 * 1024) {
    showToast('Файл шаблона больше 200 КБ — выберите текстовый файл', 'error');
    input.value = '';
    return;
  }

  try {
    let text = await file.text();
    text = String(text || '').replace(/\r\n/g, '\n').trim();
    if (!text) {
      showToast('Файл пустой', 'error');
      input.value = '';
      return;
    }
    const truncated = text.length > 4000;
    text = text.slice(0, 4000);
    const templateInput = document.getElementById('pfTemplateText');
    if (templateInput) templateInput.value = text;
    const nameEl = document.getElementById('pfTemplateFileName');
    if (nameEl) nameEl.textContent = `${file.name}${truncated ? ' · обрезано до 4000 символов' : ''}`;
    showToast(truncated ? 'Шаблон загружен (текст обрезан до 4000 символов)' : 'Шаблон загружен', 'success');
    playSound('success');
    triggerHaptic('success');
  } catch (error) {
    showToast('Не удалось прочитать файл шаблона', 'error');
  } finally {
    input.value = '';
  }
}

async function savePfTemplate() {
  const input = document.getElementById('pfTemplateText');
  const button = document.getElementById('pfTemplateSave');
  if (!input || !ORDERS_ENDPOINT) return;
  const template = String(input.value || '').trim().slice(0, 4000);
  if (!template) {
    showToast('Вставьте или загрузите шаблон поста', 'error');
    input.focus();
    return;
  }
  if (button) {
    button.disabled = true;
    button.textContent = 'СОХРАНЯЕМ…';
  }
  try {
    const data = await pfApiPost({ type: 'settings', tgTemplate: template });
    if (managerPanelData) {
      managerPanelData.settings = { ...(managerPanelData.settings || {}), ...(data.settings || {}) };
    }
    showToast('Шаблон сохранён', 'success');
    playSound('success');
    triggerHaptic('success');
    setPfAiStatus('Шаблон сохранён — нейросеть будет писать посты по нему');
  } catch (error) {
    showToast(pfErrorMessage(error), 'error');
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = 'СОХРАНИТЬ ШАБЛОН';
    }
  }
}

function fillPfAiPromptFromProduct() {
  const select = document.getElementById('pfContentProduct');
  const product = products.find(item => String(item.id) === String(select?.value || pfContentProductId))
    || (managerPanelData?.products || []).find(item => String(item.id) === String(select?.value || pfContentProductId));
  const promptInput = document.getElementById('pfAiPrompt');
  if (!product || !promptInput) {
    showToast('Сначала выберите товар в генераторе ниже', 'error');
    return;
  }

  const price = Number(product.price) || 0;
  const oldPrice = Number(product.oldPrice) || 0;
  const gift = String(product.gift_short || product.gift_desc || '').replace('🎁', '').trim();
  const kitParts = product.kit ? (product.components || []).map(item => `${item.title} × ${item.qty || 1}`).join(' + ') : '';
  const desc = String(product.desc || '').replace(/\s+/g, ' ').trim().slice(0, 300);

  const lines = [
    product.kit
      ? `Сделали новый комплект: ${product.title}.`
      : `Сделали новый товар: ${product.title}.`,
    oldPrice > price && price > 0
      ? `Теперь вместо ${oldPrice}₽ будет ${price}₽ — выгода ${oldPrice - price}₽.`
      : (price > 0 ? `Цена: ${price}₽.` : ''),
    kitParts ? `В комплекте: ${kitParts}.` : '',
    gift ? `Подарок: ${gift}.` : '',
    desc ? `${desc}.` : '',
    'Напиши пост для Telegram в стиле шаблона.'
  ].filter(Boolean);

  promptInput.value = lines.join('\n');
  promptInput.focus();
  showToast('Запрос заполнен из товара — можно дополнить', 'success');
  playSound('tap');
  triggerHaptic('selection');
}

async function generateAiPost() {
  const templateInput = document.getElementById('pfTemplateText');
  const promptInput = document.getElementById('pfAiPrompt');
  const resultInput = document.getElementById('pfAiResult');
  const button = document.getElementById('pfAiGenerate');
  if (!templateInput || !promptInput || !resultInput || !ORDERS_ENDPOINT) return;

  const template = String(templateInput.value || '').trim().slice(0, 4000);
  const prompt = String(promptInput.value || '').trim().slice(0, 2000);

  if (!template) {
    showToast('Загрузите или вставьте шаблон поста', 'error');
    templateInput.focus();
    return;
  }
  if (prompt.length < 3) {
    showToast('Напишите запрос для нейросети', 'error');
    promptInput.focus();
    return;
  }

  const productId = String(document.getElementById('pfContentProduct')?.value || pfContentProductId || '');
  if (button) {
    button.disabled = true;
    button.textContent = 'ПИШЕМ ПОСТ…';
  }
  setPfAiStatus('Нейросеть пишет пост по шаблону…', true);

  try {
    const data = await pfApiPost({ type: 'content-ai', template, prompt, productId });
    if (!data?.text) {
      const error = new Error('empty');
      error.code = 'ai_empty';
      throw error;
    }
    setPfAiResult(data.text);
    setPfAiStatus(`Готово · ${data.model || 'нейросеть'} · текст можно отредактировать`);
    showToast('Пост готов!', 'success');
    playSound('success');
    triggerHaptic('success');
  } catch (error) {
    const aiError = ['ai_unavailable', 'ai_failed', 'ai_empty'].includes(error?.code);
    const product = products.find(item => String(item.id) === String(productId))
      || (managerPanelData?.products || []).find(item => String(item.id) === String(productId));

    if (aiError && product) {
      const fallback = generateProductContent(product, channelSourceInputValue());
      setPfAiResult(fallback.telegram);
      setPfAiStatus('Нейросеть недоступна — собрали обычный пост по товару. Его можно отредактировать.');
      showToast('ИИ недоступен — использован обычный генератор', 'error');
    } else if (aiError) {
      setPfAiStatus('Нейросеть недоступна. Попробуйте позже или выберите товар для обычного поста.');
      showToast(pfErrorMessage(error), 'error');
    } else {
      setPfAiStatus('');
      showToast(pfErrorMessage(error), 'error');
    }
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = 'НАПИСАТЬ ПОСТ НЕЙРОСЕТЬЮ';
    }
    document.getElementById('pfAiStatus')?.classList.remove('is-busy');
  }
}

function moveAiPostToPlan() {
  const result = String(document.getElementById('pfAiResult')?.value || '').trim();
  if (!result) {
    showToast('Сначала сгенерируйте пост', 'error');
    return;
  }
  const titleInput = document.getElementById('pfPlanTitle');
  const textInput = document.getElementById('pfPlanText');
  const kindInput = document.getElementById('pfPlanKind');
  const product = products.find(item => String(item.id) === String(pfContentProductId));
  if (titleInput) titleInput.value = product?.title || 'Пост для Telegram';
  if (textInput) textInput.value = result.slice(0, 3000);
  if (kindInput) kindInput.value = 'post';
  document.getElementById('pfPlanDate')?.focus();
  showToast('Пост перенесён в календарь — выберите дату и время', 'success');
  playSound('tap');
  triggerHaptic('selection');
}

function renderPfContentTexts() {
  const select = document.getElementById('pfContentProduct');
  if (!select) return;
  const product = products.find(item => String(item.id) === String(select.value))
    || (managerPanelData?.products || []).find(item => String(item.id) === String(select.value));
  if (!product) return;

  pfContentProductId = select.value;
  const source = channelSourceInputValue();
  const content = generateProductContent(product, source);

  const linkInput = document.getElementById('pfContentStoreLink');
  if (linkInput) linkInput.value = buildChannelLink('store');

  const map = {
    pfGenTelegram: content.telegram,
    pfGenAvito: content.avito,
    pfGenStory: content.story,
    pfGenReel: content.reel
  };
  Object.entries(map).forEach(([id, value]) => {
    const field = document.getElementById(id);
    if (field) field.value = value;
  });
}

function renderPfContentGenerator(data) {
  const host = document.getElementById('pfContentGenerator');
  if (!host) return;

  const items = (products.length ? products : (data?.products || []))
    .filter(product => product && !product.invalid);
  if (!items.length) {
    host.innerHTML = '<div class="pf-empty">Сначала добавьте товар в каталог — здесь появятся готовые тексты.</div>';
    return;
  }

  const selected = items.find(product => String(product.id) === String(pfContentProductId)) || items[0];
  pfContentProductId = String(selected.id);
  const source = getTrafficSource() === 'direct' ? 'tg' : getTrafficSource();

  host.innerHTML = `
    <div class="pf-card pf-gen-controls">
      <label class="pf-field"><span>ТОВАР ДЛЯ КОНТЕНТА</span>
        <select id="pfContentProduct">
          ${items.map(product => `<option value="${escapeHtml(String(product.id))}"${String(product.id) === String(selected.id) ? ' selected' : ''}>${escapeHtml(product.title)} · ${formatPrice(product.price)}${product.kit ? ' · комплект' : ''}</option>`).join('')}
        </select>
      </label>
      <div class="pf-form-grid">
        <label class="pf-field"><span>МЕТКА ИСТОЧНИКА</span>
          <input id="pfContentSource" type="text" maxlength="40" value="${escapeHtml(source)}" placeholder="tg, avito, vk, story">
        </label>
        <label class="pf-field"><span>ССЫЛКА НА МАГАЗИН</span>
          <input id="pfContentStoreLink" type="text" readonly value="${escapeHtml(buildChannelLink('store'))}">
        </label>
      </div>
      <p class="pf-card-sub">Ссылка с меткой источника считается в аналитике и воронке канала. Для Авито ссылку не вставляем — там она не нужна.</p>
    </div>
    <div class="pf-gen-card">
      <div class="pf-gen-head"><span class="pf-gen-title">ПОСТ TELEGRAM</span><button type="button" class="pf-btn pf-btn--small" data-copy-target="pfGenTelegram">КОПИРОВАТЬ</button></div>
      <textarea id="pfGenTelegram" class="pf-gen-text" readonly></textarea>
    </div>
    <div class="pf-gen-card">
      <div class="pf-gen-head"><span class="pf-gen-title">ОБЪЯВЛЕНИЕ АВИТО</span><button type="button" class="pf-btn pf-btn--small" data-copy-target="pfGenAvito">КОПИРОВАТЬ</button></div>
      <textarea id="pfGenAvito" class="pf-gen-text" readonly></textarea>
    </div>
    <div class="pf-gen-card">
      <div class="pf-gen-head"><span class="pf-gen-title">СТОРИС</span><button type="button" class="pf-btn pf-btn--small" data-copy-target="pfGenStory">КОПИРОВАТЬ</button></div>
      <textarea id="pfGenStory" class="pf-gen-text pf-gen-text--short" readonly></textarea>
    </div>
    <div class="pf-gen-card">
      <div class="pf-gen-head"><span class="pf-gen-title">КЛИП + СУБТИТРЫ (SRT)</span><button type="button" class="pf-btn pf-btn--small" data-copy-target="pfGenReel">КОПИРОВАТЬ</button></div>
      <textarea id="pfGenReel" class="pf-gen-text" readonly></textarea>
      <p class="pf-card-sub">Нарежьте ролик бесплатно в галерее/Telegram и вставьте субтитры по таймкодам — без платных сервисов.</p>
    </div>
    <div class="pf-actions">
      <button type="button" class="pf-btn pf-btn--primary pf-btn--small" data-content-to-plan>ПЕРЕНЕСТИ В КАЛЕНДАРЬ</button>
    </div>`;

  renderPfContentTexts();
}

function renderPfContentPlan(data) {
  const list = document.getElementById('pfContentPlanList');
  if (!list) return;

  if (!data) {
    list.innerHTML = '<div class="pf-loading">Загружаем календарь…</div>';
    return;
  }

  const plans = Array.isArray(data.contentPlan) ? [...data.contentPlan] : [];
  if (!plans.length) {
    list.innerHTML = '<div class="pf-empty">Календарь пуст. Сгенерируйте текст выше и запланируйте публикацию.</div>';
    return;
  }

  const kindLabels = { post: 'Пост Telegram', story: 'Сторис', reel: 'Клип / Reels', avito: 'Авито', reminder: 'Напоминание' };
  const now = Date.now();

  list.innerHTML = plans
    .sort((a, b) => new Date(b.remindAt || 0) - new Date(a.remindAt || 0))
    .map(item => {
      const sent = Boolean(item.sentAt);
      const overdue = !sent && new Date(item.remindAt || 0).getTime() < now;
      const textId = `pfPlanText-${item.id}`;
      return `
        <article class="pf-card pf-plan-card ${sent ? 'pf-plan-card--sent' : ''}">
          <div class="pf-card-head">
            <div>
              <div class="pf-plan-date">${escapeHtml(formatStoreDateTime(item.remindAt))}</div>
              <div class="pf-card-title">${escapeHtml(item.title || 'Публикация')}</div>
              <div class="pf-card-sub">${escapeHtml(kindLabels[item.kind] || item.kind || 'Пост')}${item.productTitle ? ` · ${escapeHtml(item.productTitle)}` : ''}</div>
            </div>
            <span class="pf-chip ${sent ? '' : 'pf-chip--accent'}">${sent ? 'ОТПРАВЛЕНО' : (overdue ? 'ПРОСРОЧЕНО' : 'ЗАПЛАНИРОВАНО')}</span>
          </div>
          ${item.text ? `<textarea id="${escapeHtml(textId)}" class="pf-gen-text pf-gen-text--short" readonly>${escapeHtml(item.text)}</textarea>` : ''}
          <div class="pf-actions">
            ${item.text ? `<button type="button" class="pf-btn pf-btn--small" data-copy-target="${escapeHtml(textId)}">КОПИРОВАТЬ</button>` : ''}
            <button type="button" class="pf-btn pf-btn--danger pf-btn--small" data-plan-delete="${escapeHtml(item.id)}">УДАЛИТЬ</button>
          </div>
        </article>`;
    }).join('');
}

async function addContentPlanItem() {
  if (!ORDERS_ENDPOINT) return;
  const titleInput = document.getElementById('pfPlanTitle');
  const kindInput = document.getElementById('pfPlanKind');
  const dateInput = document.getElementById('pfPlanDate');
  const textInput = document.getElementById('pfPlanText');
  const button = document.getElementById('pfPlanAdd');

  const dateValue = String(dateInput?.value || '').trim();
  const remindDate = dateValue ? new Date(dateValue) : null;
  if (!remindDate || Number.isNaN(remindDate.getTime())) {
    showToast('Укажите дату и время публикации', 'error');
    dateInput?.focus();
    return;
  }

  const product = products.find(item => String(item.id) === String(pfContentProductId));
  const title = String(titleInput?.value || '').trim() || product?.title || 'Публикация';
  const text = String(textInput?.value || '').trim();

  if (button) {
    button.disabled = true;
    button.textContent = 'ДОБАВЛЯЕМ…';
  }

  try {
    const data = await pfApiPost({
      type: 'content-add',
      title,
      kind: kindInput?.value || 'post',
      remindAt: remindDate.toISOString(),
      text,
      productId: product ? String(product.id) : '',
      productTitle: product?.title || ''
    });
    if (managerPanelData) {
      managerPanelData.contentPlan = Array.isArray(managerPanelData.contentPlan) ? managerPanelData.contentPlan : [];
      managerPanelData.contentPlan.push(data.item);
      renderPfContentPlan(managerPanelData);
      if (managerPanelData.overview) managerPanelData.overview.contentUpcoming = (Number(managerPanelData.overview.contentUpcoming) || 0) + 1;
      renderPfOverview(managerPanelData);
    }
    if (titleInput) titleInput.value = '';
    if (textInput) textInput.value = '';
    if (dateInput) dateInput.value = '';
    showToast('Добавлено в контент-календарь', 'success');
    playSound('success');
    triggerHaptic('success');
  } catch (error) {
    showToast(pfErrorMessage(error), 'error');
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = 'ДОБАВИТЬ В КАЛЕНДАРЬ';
    }
  }
}

async function deleteContentPlanItem(itemId, button) {
  if (!itemId || !ORDERS_ENDPOINT) return;
  if (button) button.disabled = true;
  try {
    await pfApiPost({ type: 'content-delete', id: itemId });
    if (managerPanelData?.contentPlan) {
      managerPanelData.contentPlan = managerPanelData.contentPlan.filter(item => String(item.id) !== String(itemId));
      renderPfContentPlan(managerPanelData);
      if (managerPanelData.overview) managerPanelData.overview.contentUpcoming = managerPanelData.contentPlan.filter(item => !item.sentAt).length;
      renderPfOverview(managerPanelData);
    }
    showToast('Удалено из календаря', 'success');
  } catch (error) {
    showToast(pfErrorMessage(error), 'error');
    if (button) button.disabled = false;
  }
}

function renderPfCalc() {
  const result = document.getElementById('pfCalcResult');
  if (!result) return;
  const cost = Math.max(0, Number(document.getElementById('pfCalcCost')?.value) || 0);
  const price = Math.max(0, Number(document.getElementById('pfCalcPrice')?.value) || 0);
  const minMargin = Math.max(0, Math.min(95, Number(document.getElementById('pfCalcMargin')?.value) || 0));

  if (!price) {
    result.innerHTML = 'Укажите цену продажи — покажем максимальную скидку.';
    return;
  }

  const profit = price - cost;
  const marginNow = price > 0 ? (profit / price) * 100 : 0;
  const breakEven = price > 0 ? Math.max(0, (profit / price) * 100) : 0;
  const minPrice = minMargin <= 0 ? cost : cost / (1 - minMargin / 100);
  const maxDiscount = Math.max(0, price - minPrice);
  const maxDiscountPct = price > 0 ? Math.max(0, Math.min(100, (maxDiscount / price) * 100)) : 0;
  const round1 = value => Math.round(value * 10) / 10;

  const lines = [
    `<div>Сейчас: прибыль <strong>${formatPrice(profit)}</strong> · маржа <strong>${round1(marginNow)}%</strong></div>`,
    `<div>Безубыточная скидка: <strong>${round1(breakEven)}%</strong> (${formatPrice(Math.max(0, price - cost))})</div>`,
    cost > 0
      ? `<div class="pf-calc-main">Макс. скидка при марже ${round1(minMargin)}%: ${formatPrice(maxDiscount)} · ${round1(maxDiscountPct)}%</div><div>Минимальная цена: <strong>${formatPrice(Math.min(price, minPrice))}</strong></div>`
      : '<div class="pf-calc-bad">Укажите закупочную цену — без неё нельзя посчитать безопасную скидку.</div>',
    profit < 0 ? '<div class="pf-calc-bad">Сейчас цена ниже закупки — продажа в минус.</div>' : ''
  ];
  result.innerHTML = lines.filter(Boolean).join('');
}

function fillPfCalcFromProduct(productId) {
  const product = (managerPanelData?.products || []).find(item => String(item.id) === String(productId));
  if (!product) return;
  const costInput = document.getElementById('pfCalcCost');
  const priceInput = document.getElementById('pfCalcPrice');
  if (costInput) costInput.value = Number(product.cost) || 0;
  if (priceInput) priceInput.value = Number(product.price) || 0;
  renderPfCalc();
}

function renderPfMoney(data) {
  const box = document.getElementById('pfMoney');
  if (!box) return;

  if (!data) {
    box.innerHTML = '<div class="pf-loading">Считаем деньги…</div>';
    return;
  }

  const finance = data.finance || {};
  const periods = [
    ['Сегодня', finance.today],
    ['7 дней', finance.week],
    ['Этот месяц', finance.month],
    ['Всё время', finance.all]
  ];
  const productRows = Array.isArray(data.products) ? data.products : [];
  const costRows = productRows.filter(item => !item.kit).sort((a, b) => (Number(b.stock) || 0) - (Number(a.stock) || 0));
  const calcOptions = productRows.map(item => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.title)}${item.kit ? ' · комплект' : ''}</option>`).join('');
  const recent = Array.isArray(finance.recentOrders) ? finance.recentOrders : [];

  box.innerHTML = `
    <div class="pf-stats-grid">
      ${periods.map(([label, period]) => `
        <div class="pf-stat">
          <div class="pf-stat-label">${label}</div>
          <div class="pf-stat-value ${Number(period?.profit) < 0 ? 'bad' : ''}">${formatPrice(period?.profit || 0)}</div>
          <div class="pf-stat-sub">выручка ${formatPrice(period?.revenue || 0)} · закупка ${formatPrice(period?.cost || 0)} · маржа ${Number(period?.margin) || 0}% · ${Number(period?.orders) || 0} зак.</div>
        </div>`).join('')}
      <div class="pf-stat">
        <div class="pf-stat-label">Закупка на складе</div>
        <div class="pf-stat-value">${formatPrice(finance.stockCost || 0)}</div>
        <div class="pf-stat-sub">в рознице ${formatPrice(finance.stockRetail || 0)} · потенциал ${formatPrice(finance.stockPotentialProfit || 0)}</div>
      </div>
    </div>

    <div class="pf-card">
      <div class="pf-card-title">Калькулятор максимальной скидки</div>
      <p class="pf-card-sub">Показывает, какую скидку можно дать, чтобы не уйти ниже нужной маржи.</p>
      <label class="pf-field"><span>ТОВАР</span><select id="pfCalcProduct">${calcOptions || '<option value="">Нет товаров</option>'}</select></label>
      <div class="pf-form-grid">
        <label class="pf-field"><span>ЗАКУПКА, ₽</span><input id="pfCalcCost" type="number" min="0" max="1000000" step="1" inputmode="numeric" value="0"></label>
        <label class="pf-field"><span>ЦЕНА ПРОДАЖИ, ₽</span><input id="pfCalcPrice" type="number" min="0" max="1000000" step="1" inputmode="numeric" value="0"></label>
        <label class="pf-field"><span>МИН. МАРЖА, %</span><input id="pfCalcMargin" type="number" min="0" max="95" step="1" inputmode="numeric" value="20"></label>
      </div>
      <div id="pfCalcResult" class="pf-calc-result"></div>
    </div>

    <div class="pf-card">
      <div class="pf-card-title">Закупка и маржа по товарам</div>
      <p class="pf-card-sub">Закупочные цены не попадают на витрину и видны только менеджеру. Для комплекта закупка считается по составу.</p>
      <div class="pf-cost-list">
        ${costRows.length ? costRows.map(item => `
          <div class="pf-cost-row" data-cost-row="${escapeHtml(item.id)}">
            <div class="pf-cost-info">
              <div class="pf-cost-name">${escapeHtml(item.title)}</div>
              <div class="pf-cost-meta">цена ${formatPrice(item.price)} · маржа ${formatPrice(item.marginRub)} (${Number(item.marginPct) || 0}%) · остаток ${Number(item.stock) || 0} шт.</div>
            </div>
            <input class="pf-cost-input" type="number" min="0" max="1000000" step="1" inputmode="numeric" data-money-cost="${escapeHtml(item.id)}" value="${Number(item.cost) || 0}" aria-label="Закупка ${escapeHtml(item.title)}">
            <button type="button" class="pf-btn pf-btn--small" data-cost-save="${escapeHtml(item.id)}">OK</button>
          </div>`).join('') : '<div class="pf-empty">Нет товаров в каталоге.</div>'}
      </div>
    </div>

    <div class="pf-card">
      <div class="pf-card-title">Последние заказы</div>
      <div class="pf-list">
        ${recent.length ? recent.map(order => `
          <div class="pf-cost-row">
            <div class="pf-cost-info">
              <div class="pf-cost-name">${escapeHtml(order.id)} · ${formatPrice(order.total)}</div>
              <div class="pf-cost-meta">${escapeHtml(formatStoreDateTime(order.createdAt))} · закупка ${formatPrice(order.cost)} · прибыль ${formatPrice(order.profit)}</div>
              <div class="pf-meta">${escapeHtml((order.items || []).join(', '))}</div>
            </div>
          </div>`).join('') : '<div class="pf-empty">Заказов пока нет.</div>'}
      </div>
    </div>`;

  const select = document.getElementById('pfCalcProduct');
  if (select) select.value = productRows.some(item => String(item.id) === String(pfContentProductId))
    ? String(pfContentProductId)
    : (select.value || productRows[0]?.id || '');
  fillPfCalcFromProduct(select?.value);
  renderPfCalc();
}

async function saveCostFromMoney(button) {
  const productId = button?.dataset.costSave;
  const row = button?.closest('[data-cost-row]');
  const input = row?.querySelector('[data-money-cost]');
  if (!productId || !input || !ORDERS_ENDPOINT) return;

  const cost = Math.max(0, Math.min(1000000, Math.round(Number(input.value) || 0)));
  const name = row.querySelector('.pf-cost-name')?.textContent || `Товар ${productId}`;
  button.disabled = true;
  button.textContent = '…';
  try {
    await pfApiPost({ type: 'cost', productId, cost, title: name });
    managerCosts[String(productId)] = cost;
    showToast('Закупка сохранена', 'success');
    await fetchManagerPanel(true);
    updateCostInputsFromPanel();
  } catch (error) {
    showToast(pfErrorMessage(error), 'error');
    button.disabled = false;
    button.textContent = 'OK';
  }
}

function renderPfSettings(data) {
  const box = document.getElementById('pfBotSettings');
  if (!box || !data) return;
  const settings = data.settings || {};
  box.innerHTML = `
    <label class="pf-toggle">
      <span>
        <span class="pf-toggle-title">Апсейл-бот</span>
        <span class="pf-toggle-sub">После нового заказа бот предложит покупателю подходящий товар из каталога.</span>
      </span>
      <input type="checkbox" data-setting-toggle="upsellEnabled" ${settings.upsellEnabled !== false ? 'checked' : ''}>
    </label>
    <label class="pf-toggle">
      <span>
        <span class="pf-toggle-title">Автоответы на частые вопросы</span>
        <span class="pf-toggle-sub">Доставка, гарантия, самовывоз, оплата, наличие. В группе отвечает при упоминании бота.</span>
      </span>
      <input type="checkbox" data-setting-toggle="faqEnabled" ${settings.faqEnabled !== false ? 'checked' : ''}>
    </label>`;
}

async function savePfSettings() {
  if (!ORDERS_ENDPOINT) return;
  const upsellEnabled = Boolean(document.querySelector('[data-setting-toggle="upsellEnabled"]')?.checked);
  const faqEnabled = Boolean(document.querySelector('[data-setting-toggle="faqEnabled"]')?.checked);
  try {
    const data = await pfApiPost({ type: 'settings', upsellEnabled, faqEnabled });
    if (managerPanelData) managerPanelData.settings = data.settings || { upsellEnabled, faqEnabled };
    showToast('Настройки бота сохранены', 'success');
    playSound('success');
  } catch (error) {
    showToast(pfErrorMessage(error), 'error');
    if (managerPanelData) renderPfSettings(managerPanelData);
  }
}

function renderDiagnostics(data) {
  const box = document.getElementById('pfDiagnostics');
  if (!box) return;

  if (!data) {
    box.innerHTML = '<div class="pf-loading">Проверяем системы…</div>';
    return;
  }

  const overallLabels = { ok: 'ВСЁ РАБОТАЕТ', warn: 'ЕСТЬ ЗАМЕЧАНИЯ', fail: 'ЕСТЬ ОШИБКИ' };
  box.innerHTML = `
    <div class="pf-diag-head">
      <span class="pf-diag-badge ${escapeHtml(data.overall || 'warn')}">${escapeHtml(overallLabels[data.overall] || 'ПРОВЕРЕНО')}</span>
      <span class="pf-card-sub">${escapeHtml(inboxTime(data.checkedAt))}</span>
    </div>
    <div class="pf-checks">
      ${(Array.isArray(data.checks) ? data.checks : []).map(check => `
        <div class="pf-check ${escapeHtml(check.status || 'warn')}">
          <span class="pf-check-dot" aria-hidden="true"></span>
          <div class="pf-check-info">
            <div class="pf-check-label">${escapeHtml(check.label || check.key || 'Проверка')}</div>
            <div class="pf-check-detail">${escapeHtml(check.detail || '')}</div>
          </div>
        </div>`).join('')}
    </div>
    <div class="pf-actions">
      <button type="button" class="pf-btn pf-btn--small" data-diagnostics-refresh>ПРОВЕРИТЬ СНОВА</button>
    </div>`;
}

async function loadDiagnostics(force = false) {
  const box = document.getElementById('pfDiagnostics');
  if (!box || !isManager) return;
  if (!ORDERS_ENDPOINT) {
    box.innerHTML = '<div class="pf-empty">Диагностика доступна из Telegram-бота.</div>';
    return;
  }

  if (!force && diagnosticsData && Date.now() - diagnosticsFetchedAt < 30000) {
    renderDiagnostics(diagnosticsData);
    return;
  }
  if (diagnosticsLoading) return;

  diagnosticsLoading = true;
  box.innerHTML = '<div class="pf-loading">Проверяем системы…</div>';
  try {
    const initData = encodeURIComponent(ensureTelegramApp()?.initData || tg?.initData || '');
    const response = await fetch(`${ORDERS_ENDPOINT}/diagnostics?initData=${initData}`, { cache: 'no-store' });
    if (!response.ok) throw new Error(`diagnostics_${response.status}`);
    diagnosticsData = await response.json();
    diagnosticsFetchedAt = Date.now();
    renderDiagnostics(diagnosticsData);
  } catch (error) {
    box.innerHTML = '<div class="pf-empty">Не удалось выполнить диагностику. Откройте панель из Telegram-бота.</div>';
  } finally {
    diagnosticsLoading = false;
  }
}

async function fetchManagerPanel(force = false) {
  if (!isManager || !ORDERS_ENDPOINT) return null;
  if (!force && managerPanelData && Date.now() - managerPanelFetchedAt < 15000) return managerPanelData;
  if (managerPanelLoading) return managerPanelData;

  managerPanelLoading = true;
  try {
    const initData = encodeURIComponent(ensureTelegramApp()?.initData || tg?.initData || '');
    const response = await fetch(`${ORDERS_ENDPOINT}/panel?initData=${initData}`, { cache: 'no-store' });
    if (!response.ok) throw new Error(`panel_${response.status}`);
    const data = await response.json();
    managerPanelData = data;
    managerPanelFetchedAt = Date.now();
    managerCosts = data.costs && typeof data.costs === 'object' ? data.costs : {};

    renderPfOverview(data);
    renderPfCustomers(data);
    renderPfReservations(data);
    renderPfContentGenerator(data);
    renderPfContentPlan(data);
    renderPfMoney(data);
    renderPfSettings(data);
    syncPfTemplateFromPanel(data);
    updateCostInputsFromPanel();
    return data;
  } catch (error) {
    if (!managerPanelData) {
      const errors = {
        pfOverviewQuick: '<div class="pf-empty">Не удалось загрузить сводку. Откройте панель из Telegram-бота.</div>',
        pfCustomersList: '<div class="pf-empty">Клиенты недоступны. Откройте панель из Telegram-бота.</div>',
        pfReservationsList: '<div class="pf-empty">Брони недоступны. Откройте панель из Telegram-бота.</div>',
        pfContentPlanList: '<div class="pf-empty">Календарь недоступен. Откройте панель из Telegram-бота.</div>',
        pfMoney: '<div class="pf-empty">Деньги недоступны. Откройте панель из Telegram-бота.</div>',
        pfBotSettings: '<div class="pf-empty">Настройки недоступны.</div>'
      };
      Object.entries(errors).forEach(([id, html]) => {
        const el = document.getElementById(id);
        if (el) el.innerHTML = html;
      });
    }
    return null;
  } finally {
    managerPanelLoading = false;
  }
}

const PF_TAB_LABELS = {
  overview: 'Обзор',
  products: 'Товары',
  customers: 'Клиенты',
  reservations: 'Брони',
  content: 'Контент',
  money: 'Деньги',
  diagnostics: 'Диагностика'
};

function setPfTab(tab, force = false) {
  const valid = ['overview', 'products', 'customers', 'reservations', 'content', 'money', 'diagnostics'];
  const next = valid.includes(tab) ? tab : 'overview';
  managerPanelTab = next;

  document.querySelectorAll('[data-pf-tab]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.pfTab === next);
  });
  const currentSection = document.getElementById('pfCurrentSection');
  if (currentSection) currentSection.textContent = PF_TAB_LABELS[next] || 'Обзор';
  document.querySelectorAll('[data-pf-pane]').forEach(pane => {
    pane.hidden = pane.dataset.pfPane !== next;
  });

  if (next === 'overview') {
    loadManagerInbox(force);
    if (managerPanelData) renderPfOverview(managerPanelData);
    fetchManagerPanel(force);
  } else if (next === 'products') {
    renderEditList();
    if (managerPanelData) updateCostInputsFromPanel();
    else fetchManagerPanel(force);
  } else if (next === 'diagnostics') {
    if (managerPanelData) renderPfSettings(managerPanelData);
    else fetchManagerPanel(force);
    loadDiagnostics(force);
  } else {
    if (managerPanelData) {
      if (next === 'customers') renderPfCustomers(managerPanelData);
      if (next === 'reservations') renderPfReservations(managerPanelData);
      if (next === 'content') {
        syncPfTemplateFromPanel(managerPanelData);
        renderPfContentGenerator(managerPanelData);
        renderPfContentPlan(managerPanelData);
      }
      if (next === 'money') renderPfMoney(managerPanelData);
    } else {
      fetchManagerPanel(force);
    }
    fetchManagerPanel(force);
  }
}

function initPfTabs() {
  document.getElementById('pfTabs')?.addEventListener('click', event => {
    const button = event.target.closest('[data-pf-tab]');
    if (!button) return;
    const tab = button.dataset.pfTab;
    managerPanelTab = tab;
    closeSidebar();
    if (currentView !== 'edit') setView('edit');
    else setPfTab(tab);
    playSound('tap');
    triggerHaptic('selection');
  });

  document.querySelectorAll('[data-pf-refresh]').forEach(button => {
    button.addEventListener('click', () => {
      const tab = managerPanelTab;
      if (tab === 'diagnostics') {
        fetchManagerPanel(true);
        loadDiagnostics(true);
      } else if (tab === 'overview') {
        loadManagerInbox(true);
        fetchManagerPanel(true);
      } else if (tab === 'products') {
        fetchManagerPanel(true);
      } else {
        fetchManagerPanel(true);
      }
      playSound('tap');
    });
  });

  const viewEdit = document.getElementById('view-edit');
  viewEdit?.addEventListener('click', async event => {
    if (event.target.closest('#pfAiGenerate')) {
      generateAiPost();
      return;
    }
    if (event.target.closest('#pfAiFillProduct')) {
      fillPfAiPromptFromProduct();
      return;
    }
    if (event.target.closest('#pfTemplateSave')) {
      savePfTemplate();
      return;
    }
    if (event.target.closest('#pfAiCopy')) {
      const text = String(document.getElementById('pfAiResult')?.value || '').trim();
      if (!text) return;
      try {
        await copyText(text);
        showToast('Пост скопирован', 'success');
        triggerHaptic('success');
      } catch (error) {
        showToast('Не удалось скопировать', 'error');
      }
      return;
    }
    if (event.target.closest('#pfAiToPlan')) {
      moveAiPostToPlan();
      return;
    }

    const copyBtn = event.target.closest('[data-copy-target]');
    if (copyBtn) {
      const target = document.getElementById(copyBtn.dataset.copyTarget);
      const text = target ? (target.value ?? target.textContent ?? '') : '';
      if (!text) return;
      try {
        await copyText(text);
        showToast('Скопировано', 'success');
        triggerHaptic('success');
      } catch (error) {
        showToast('Не удалось скопировать', 'error');
      }
      return;
    }

    const jumpBtn = event.target.closest('[data-pf-jump]');
    if (jumpBtn) {
      setPfTab(jumpBtn.dataset.pfJump);
      return;
    }

    const reservationBtn = event.target.closest('[data-reservation-action]');
    if (reservationBtn) {
      handlePanelReservationClick(reservationBtn);
      return;
    }

    const planDeleteBtn = event.target.closest('[data-plan-delete]');
    if (planDeleteBtn) {
      deleteContentPlanItem(planDeleteBtn.dataset.planDelete, planDeleteBtn);
      return;
    }

    const contentToPlanBtn = event.target.closest('[data-content-to-plan]');
    if (contentToPlanBtn) {
      const product = products.find(item => String(item.id) === String(pfContentProductId));
      const titleInput = document.getElementById('pfPlanTitle');
      const textInput = document.getElementById('pfPlanText');
      const kindInput = document.getElementById('pfPlanKind');
      if (titleInput && product) titleInput.value = product.title;
      if (textInput) textInput.value = document.getElementById('pfGenTelegram')?.value || '';
      if (kindInput) kindInput.value = 'post';
      document.getElementById('pfPlanDate')?.focus();
      showToast('Текст перенесён — выберите дату и время', 'success');
      return;
    }

    const customerOpen = event.target.closest('[data-pf-customer-open]');
    if (customerOpen) {
      const customer = (managerPanelData?.customers || []).find(item => String(item.id) === String(customerOpen.dataset.pfCustomerOpen));
      if (!customer) return;
      if (ORDERS_ENDPOINT && !orders.length) await loadOrdersFromServer();
      openCustomerCard({
        id: Number(customer.id) || customer.id,
        first_name: customer.name || '',
        username: customer.username || ''
      });
      return;
    }

    const costSave = event.target.closest('[data-cost-save]');
    if (costSave) {
      saveCostFromMoney(costSave);
      return;
    }

    const diagnosticsRefresh = event.target.closest('[data-diagnostics-refresh]');
    if (diagnosticsRefresh) {
      loadDiagnostics(true);
    }
  });

  viewEdit?.addEventListener('submit', event => {
    const form = event.target.closest('[data-crm-form]');
    if (!form) return;
    event.preventDefault();
    saveCrmForm(form);
  });

  viewEdit?.addEventListener('change', event => {
    const target = event.target;
    if (target.id === 'pfTemplateFile') {
      handlePfTemplateFile(target);
      return;
    }
    if (target.matches('[data-setting-toggle]')) {
      savePfSettings();
      return;
    }
    if (target.id === 'pfContentProduct') {
      pfContentProductId = target.value;
      renderPfContentTexts();
      return;
    }
    if (target.id === 'pfCalcProduct') {
      fillPfCalcFromProduct(target.value);
    }
  });

  viewEdit?.addEventListener('input', event => {
    const target = event.target;
    if (target.id === 'pfAiResult') {
      updatePfAiButtons();
      return;
    }
    if (target.id === 'pfTemplateText') {
      const nameEl = document.getElementById('pfTemplateFileName');
      if (nameEl) nameEl.textContent = '';
      return;
    }
    if (target.id === 'pfContentSource') {
      renderPfContentTexts();
      return;
    }
    if (['pfCalcCost', 'pfCalcPrice', 'pfCalcMargin'].includes(target.id)) {
      renderPfCalc();
      return;
    }
    if (target.id === 'pfCustomerSearch') {
      if (managerPanelData) renderPfCustomers(managerPanelData);
    }
  });

  document.getElementById('pfPlanAdd')?.addEventListener('click', addContentPlanItem);
}

// ============================================================
// КАРТОЧКА ТОВАРА
// ============================================================
function openProduct(id) {
  const product = products.find(p => Number(p.id) === Number(id));
  if (!product) return;

  trackEvent('product_view', product.id);

  playSound('tap');
  triggerHaptic('selection');

  const modal = document.getElementById('productModal');
  const scroller = modal?.querySelector('.product-modal');
  const gallery = document.getElementById('productGallery');
  const dotsContainer = document.getElementById('galleryDots');
  const thumbsContainer = document.getElementById('galleryThumbs');
  const counter = document.getElementById('galleryCounter');
  const badges = document.getElementById('productBadges');
  const descEl = document.getElementById('productDesc');
  if (!modal || !gallery || !dotsContainer || !counter || !badges || !descEl) return;

  const images = getProductImages(product);
  const hasVideo = Boolean(product.video);
  const slides = [
    ...(hasVideo ? [{ type: 'video', src: product.video, poster: product.videoPoster || images[0] || '' }] : []),
    ...images.map(src => ({ type: 'image', src }))
  ];
  const videoIndex = hasVideo ? 0 : -1;

  // Галерея: видео — первый слайд, дальше фото.
  gallery.innerHTML = slides.map((slide, index) => {
    if (slide.type === 'video') {
      return `
        <div class="product-slide product-slide--video">
          <video controls playsinline webkit-playsinline preload="metadata"
                 poster="${escapeHtml(slide.poster)}" data-index="${index}">
            <source src="${escapeHtml(slide.src)}">
          </video>
        </div>`;
    }

    const photoNumber = index + 1 - (hasVideo ? 1 : 0);
    return `
      <div class="product-slide">
        <img src="${escapeHtml(slide.src)}" alt="${escapeHtml(product.title)} — фото ${photoNumber}"
             width="820" height="820" loading="${index === 0 ? 'eager' : 'lazy'}" decoding="async" data-index="${index}"
             onerror="imageFallback(this)">
      </div>`;
  }).join('');

  gallery.querySelectorAll('.product-slide img').forEach(img => {
    img.addEventListener('click', () => openLightbox(img.src, img.alt));
  });

  dotsContainer.innerHTML = slides.length > 1
    ? slides.map((slide, index) => {
        const label = slide.type === 'video' ? 'Видео' : `Фото ${index + 1 - (hasVideo ? 1 : 0)}`;
        return `<button type="button" class="gallery-dot ${index === 0 ? 'active' : ''}" data-index="${index}" aria-label="${label}"></button>`;
      }).join('')
    : '';

  counter.hidden = slides.length <= 1;
  counter.textContent = slides.length > 1 ? `1 / ${slides.length}` : '';

  // Миниатюры под галереей — включая видео.
  if (thumbsContainer) {
    thumbsContainer.hidden = slides.length <= 1;
    thumbsContainer.innerHTML = slides.length > 1
      ? slides.map((slide, index) => {
          const poster = slide.type === 'video' ? slide.poster : slide.src;
          const label = slide.type === 'video' ? 'Видео' : `Фото ${index + 1 - (hasVideo ? 1 : 0)}`;
          return `
            <button type="button" class="gallery-thumb ${index === 0 ? 'active' : ''} ${slide.type === 'video' ? 'gallery-thumb--video' : ''}" data-index="${index}"
                    role="tab" aria-selected="${index === 0}" aria-label="${label}">
              ${poster ? `<img src="${escapeHtml(poster)}" alt="" width="820" height="820" loading="lazy" decoding="async"
                   onerror="imageFallback(this)">` : ''}
              ${slide.type === 'video' ? '<span class="gallery-thumb-play" aria-hidden="true">▶</span>' : ''}
            </button>`;
        }).join('')
      : '';
  }

  const dots = Array.from(dotsContainer.querySelectorAll('.gallery-dot'));
  const thumbs = thumbsContainer ? Array.from(thumbsContainer.querySelectorAll('.gallery-thumb')) : [];
  const videos = Array.from(gallery.querySelectorAll('video'));
  let currentIndex = 0;

  gallery.onscroll = () => {
    const width = gallery.clientWidth || 1;
    const index = Math.max(0, Math.min(slides.length - 1, Math.round(gallery.scrollLeft / width)));
    if (index !== currentIndex) {
      currentIndex = index;
      if (index !== videoIndex) videos.forEach(video => video.pause());
      if (thumbsContainer && thumbs[index]) {
        const thumb = thumbs[index];
        thumbsContainer.scrollTo({
          left: thumb.offsetLeft - (thumbsContainer.clientWidth - thumb.clientWidth) / 2,
          behavior: 'smooth'
        });
      }
    }
    dots.forEach((dot, i) => dot.classList.toggle('active', i === index));
    thumbs.forEach((thumb, i) => {
      thumb.classList.toggle('active', i === index);
      thumb.setAttribute('aria-selected', String(i === index));
    });
    if (slides.length > 1) counter.textContent = `${index + 1} / ${slides.length}`;
  };

  dots.forEach(dot => {
    dot.addEventListener('click', () => {
      const index = Number(dot.dataset.index);
      gallery.scrollTo({ left: gallery.clientWidth * index, behavior: 'smooth' });
    });
  });

  thumbs.forEach(thumb => {
    thumb.addEventListener('click', () => {
      const index = Number(thumb.dataset.index);
      gallery.scrollTo({ left: gallery.clientWidth * index, behavior: 'smooth' });
    });
  });

  // Основная информация
  badges.innerHTML = getBadgesHtml(product);
  document.getElementById('productTitle').textContent = product.title;
  document.getElementById('productPrice').textContent = formatPrice(product.price);

  const oldPriceEl = document.getElementById('productOldPrice');
  oldPriceEl.textContent = product.oldPrice && product.oldPrice > product.price ? formatPrice(product.oldPrice) : '';

  renderProductStock(product);
  renderProductKitInfo(product);

  renderProductColors(product);
  renderProductGift(product);

  currentProductId = Number(product.id);
  addRecentProduct(product.id);
  renderSimilar(product);
  updateProductSeo(product);

  const reviewsBtn = document.getElementById('productReviewsBtn');
  if (reviewsBtn) reviewsBtn.onclick = () => openProductReviews(product);
  refreshProductReviews(product.id, { force: false });

  const reserveBtn = document.getElementById('reserveBtn');
  const reserveHint = document.getElementById('reserveHint');
  if (reserveBtn) {
    const stock = Number(product.stock) || 0;
    const deposit = RESERVATION_DEPOSIT_RUB;
    // Комплект — не отдельная складская единица: бронь и подписка на остаток
    // к нему не применяются.
    reserveBtn.hidden = Boolean(product.kit) || stock <= 0;
    reserveBtn.textContent = `ЗАБРОНИРОВАТЬ ЗА ${formatPrice(deposit)}`;
    reserveBtn.onclick = () => reserveProduct(product);
    if (reserveHint) reserveHint.hidden = Boolean(product.kit) || stock <= 0;
  }

  const managerBtn = document.getElementById('askManagerBtn');
  if (managerBtn) managerBtn.onclick = () => openManagerChat(product);

  const shareBtn = document.getElementById('productShareBtn');
  if (shareBtn) shareBtn.onclick = () => shareProduct(product);

  updateFavoriteUI();

  const addToCartBtn = document.getElementById('addToCart');
  if (addToCartBtn) {
    addToCartBtn.onclick = () => {
      if (addToCart(product.id)) closeModal(modal);
    };
  }

  // Закреплённая панель покупки
  const buyBarPrice = document.getElementById('buyBarPrice');
  const buyBarOldPrice = document.getElementById('buyBarOldPrice');
  const buyBarAdd = document.getElementById('buyBarAdd');
  if (buyBarPrice) buyBarPrice.textContent = formatPrice(product.price);
  if (buyBarOldPrice) {
    buyBarOldPrice.textContent = product.oldPrice && product.oldPrice > product.price
      ? formatPrice(product.oldPrice)
      : '';
    buyBarOldPrice.hidden = !buyBarOldPrice.textContent;
  }
  if (buyBarAdd) {
    const outOfStock = (Number(product.stock) || 0) <= 0;
    buyBarAdd.textContent = outOfStock ? 'ПОД ЗАКАЗ' : 'В КОРЗИНУ';
    buyBarAdd.onclick = () => {
      if (addToCart(product.id)) closeModal(modal);
    };
  }

  const stockNotifyBtn = document.getElementById('stockNotifyBtn');
  if (stockNotifyBtn) stockNotifyBtn.onclick = () => openStockNotify(product);

  // Описание загружаем в фоне, чтобы карточка открывалась мгновенно
  if (descRequest) descRequest.abort();
  const controller = new AbortController();
  descRequest = controller;

  descEl.innerHTML = '<div class="skeleton-text" style="width: 90%;"></div><div class="skeleton-text" style="width: 100%;"></div><div class="skeleton-text" style="width: 80%;"></div><div class="skeleton-text" style="width: 60%;"></div>';

  if (product.desc) {
    descEl.textContent = product.desc;
  } else if (product.desc_file) {
    fetch(product.desc_file, { signal: controller.signal })
      .then(response => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.text();
      })
      .then(text => {
        if (descRequest !== controller) return;
        descEl.textContent = text.trim() || 'Описание скоро появится...';
      })
      .catch(error => {
        if (error.name === 'AbortError' || descRequest !== controller) return;
        descEl.textContent = 'Описание скоро появится...';
      });
  } else {
    descEl.textContent = 'Описание скоро появится...';
  }

  openModal(modal);
  if (scroller) scroller.scrollTop = 0;
  gallery.scrollLeft = 0;

  requestAnimationFrame(() => {
    if (scroller) scroller.scrollTop = 0;
    gallery.scrollLeft = 0;
    window.updateProductBuyBar?.();
  });
}

function renderProductKitInfo(product) {
  const el = document.getElementById('productKitInfo');
  const linksEl = document.getElementById('productKitLinks');

  if (!product?.kit) {
    if (el) {
      el.hidden = true;
      el.innerHTML = '';
    }

    // Обычный товар: если он входит в готовый комплект, предлагаем готовый
    // набор — это перелинковка витрины и повод купить больше одного товара.
    if (linksEl) {
      const productId = String(product?.id ?? '');
      const matching = productId
        ? products.filter(item => item.kit && !item.invalid && Number(item.stock) > 0 &&
            (Array.isArray(item.components) ? item.components : []).some(component => String(component.productId) === productId))
        : [];

      if (!matching.length) {
        linksEl.hidden = true;
        linksEl.innerHTML = '';
      } else {
        const anySavings = matching.some(item => kitSavings(item) > 0);
        linksEl.hidden = false;
        linksEl.innerHTML = `
          <div class="product-kit-title">${anySavings ? 'ВЫГОДНЕЕ В КОМПЛЕКТЕ' : 'ЕСТЬ В КОМПЛЕКТЕ'}</div>
          <div class="product-kit-links">
            ${matching.map(item => {
              const save = kitSavings(item);
              const meta = [formatPrice(item.price), save > 0 ? `выгода ${formatPrice(save)}` : ''].filter(Boolean).join(' · ');
              return `
                <button type="button" class="product-kit-link" data-open-kit="${escapeHtml(String(item.id))}">
                  <span class="product-kit-link-title">${escapeHtml(item.title)}</span>
                  <span class="product-kit-link-meta">${escapeHtml(meta)}</span>
                </button>`;
            }).join('')}
          </div>`;
      }
    }
    return;
  }

  if (linksEl) {
    linksEl.hidden = true;
    linksEl.innerHTML = '';
  }
  if (!el) return;

  const components = Array.isArray(product.components) ? product.components : [];
  const componentsTotal = kitComponentsTotal(product);
  const savings = kitSavings(product);
  const benefitHtml = savings > 0
    ? `<div class="product-kit-total">
         <span>По отдельности: ${formatPrice(componentsTotal)}</span>
         <b>Выгода ${formatPrice(savings)}</b>
       </div>`
    : '';

  el.hidden = false;
  el.innerHTML = `
    <div class="product-kit-title">В СОСТАВЕ КОМПЛЕКТА</div>
    <ul class="product-kit-list">
      ${components.map(component => {
        const qty = Math.max(1, Math.round(Number(component.qty) || 1));
        return `
        <li>
          <span>${escapeHtml(component.title || 'Товар')}</span>
          <span class="product-kit-qty">${qty} шт.</span>
        </li>`;
      }).join('')}
    </ul>
    ${benefitHtml}`;
}

function renderProductStock(product) {
  const stockEl = document.getElementById('productStock');
  if (!stockEl || !product) return;

  const stock = Number(product.stock) || 0;

  if (stock > 0) {
    stockEl.textContent = product.kit ? `МОЖНО СОБРАТЬ: ${stock} КОМПЛ.` : `В НАЛИЧИИ: ${stock} ШТ.`;
    stockEl.className = 'product-stock-status' + (stock <= 5 ? ' low' : '');
  } else {
    stockEl.textContent = 'НЕТ В НАЛИЧИИ — ДОСТУПЕН ПОД ЗАКАЗ';
    stockEl.className = 'product-stock-status out';
  }

  const addToCartBtn = document.getElementById('addToCart');
  if (addToCartBtn) {
    addToCartBtn.textContent = stock > 0 ? 'В КОРЗИНУ' : 'ЗАКАЗАТЬ ПОД ЗАКАЗ';
    addToCartBtn.style.opacity = stock > 0 ? '1' : '0.85';
  }

  const stockNotifyBtn = document.getElementById('stockNotifyBtn');
  if (stockNotifyBtn) stockNotifyBtn.hidden = Boolean(product.kit) || stock > 0;

  renderStockEditor(product);
}

function renderStockEditor(product) {
  const editor = document.getElementById('stockEditor');
  if (!editor) return;

  editor.hidden = !isManager || !ORDERS_ENDPOINT || Boolean(product?.kit);
  if (editor.hidden) return;

  const valueEl = document.getElementById('stockValue');
  const minus = document.getElementById('stockMinus');
  const plus = document.getElementById('stockPlus');
  if (!valueEl || !minus || !plus) return;

  let value = Math.max(0, Number(product.stock) || 0);
  valueEl.textContent = String(value);

  const apply = async next => {
    const previous = value;
    value = Math.max(0, Math.min(99, next));
    valueEl.textContent = String(value);
    product.stock = value;
    stockOverrides[String(product.id)] = value;
    renderProductStock(product);

    const saved = await saveProductStock(product, value);
    if (!saved) {
      value = previous;
      product.stock = previous;
      stockOverrides[String(product.id)] = previous;
      renderProductStock(product);
    }
  };

  minus.onclick = () => apply(value - 1);
  plus.onclick = () => apply(value + 1);
}

async function saveProductStock(product, stock) {
  const initData = ensureTelegramApp()?.initData || '';

  if (!ORDERS_ENDPOINT || !initData) {
    showToast('Откройте сайт через Telegram, чтобы менять наличие', 'error');
    return false;
  }

  try {
    const response = await fetch(ORDERS_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'stock',
        productId: String(product.id),
        stock,
        title: product.title,
        price: product.price,
        initData
      })
    });
    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      showToast(data.error === 'manager_only' ? 'Нет прав менеджера' : 'Не удалось сохранить наличие', 'error');
      return false;
    }

    const hint = document.getElementById('stockEditorHint');
    if (hint) {
      hint.textContent = data.notified
        ? `Уведомление о поступлении получили: ${data.notified}`
        : 'Когда наличие станет больше нуля, подписчики получат сообщение.';
    }

    playSound('success');
    triggerHaptic('success');
    showToast(stock > 0 ? `Наличие обновлено: ${stock} шт.` : 'Товар помечен как отсутствующий', 'success');

    // Остаток комплектов зависит от остатков состава — обновляем их с Worker.
    await loadKits();
    renderCatalog();
    return true;
  } catch (error) {
    showToast('Нет связи с сервером', 'error');
    return false;
  }
}

// ============================================================
// РЕЖИМ МЕНЕДЖЕРА: РЕДАКТИРОВАНИЕ КАТАЛОГА
// ============================================================

// Превью справа: как карточка выглядит для покупателя.
let editPreviewTimer = null;

// Фото нового товара до отправки: сжатые data URL (JPEG).
let pendingProductPhotos = [];

// Видео нового товара: файл грузится кусками уже при сохранении.
let pendingProductVideoFile = null;
let pendingProductVideoPreview = '';
let pendingProductVideoPoster = '';
let pendingProductVideoMediaId = '';

// Черновики правки медиа конкретного товара в панели менеджера.
const editVideoFiles = new Map();
const editVideoPreviews = new Map();
const editVideoPosters = new Map();
const editVideoRemoved = new Set();

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('read_failed'));
    reader.readAsDataURL(file);
  });
}

function formatVideoSize(bytes) {
  const mb = Number(bytes) / (1024 * 1024);
  if (!Number.isFinite(mb) || mb <= 0) return '0 МБ';
  return `${mb >= 10 ? Math.round(mb) : mb.toFixed(1).replace('.', ',')} МБ`;
}

function renderPendingVideo(progress = null) {
  const container = document.querySelector('[data-create-video]');
  if (!container) return;

  if (!pendingProductVideoFile) {
    container.innerHTML = '';
    return;
  }

  const uploading = Number.isFinite(progress);
  const percent = uploading ? Math.max(2, Math.min(100, Math.round(progress))) : 0;

  container.innerHTML = `
    <div class="edit-video">
      <video src="${pendingProductVideoPreview}" controls playsinline preload="metadata"
             ${pendingProductVideoPoster ? `poster="${pendingProductVideoPoster}"` : ''}></video>
      <button type="button" data-create-video-remove aria-label="Удалить видео">✕</button>
      <span class="edit-video-size">${formatVideoSize(pendingProductVideoFile.size)}${uploading ? ` · ${percent}%` : ''}</span>
      ${uploading ? `<span class="edit-video-progress"><i style="width:${percent}%"></i></span>` : ''}
    </div>
  `;
}

function resetPendingVideo() {
  pendingProductVideoFile = null;
  pendingProductVideoMediaId = '';
  pendingProductVideoPoster = '';
  if (pendingProductVideoPreview) URL.revokeObjectURL(pendingProductVideoPreview);
  pendingProductVideoPreview = '';
  renderPendingVideo();
}

// Первый кадр ролика — как обложка в сторис: карточка показывает картинку,
// пока видео ещё не загрузилось.
function extractVideoPoster(file) {
  return new Promise(resolve => {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    let finished = false;
    const timer = setTimeout(() => finish(''), 5000);

    function finish(value) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      video.removeAttribute('src');
      URL.revokeObjectURL(url);
      resolve(value);
    }

    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.onerror = () => finish('');
    video.onloadeddata = () => {
      try {
        video.currentTime = Math.min(0.3, Math.max(0.01, (video.duration || 1) / 3));
      } catch (error) {
        finish('');
      }
    };
    video.onseeked = () => {
      try {
        const sourceWidth = video.videoWidth || 720;
        const width = Math.min(720, sourceWidth);
        const height = Math.round(width * (video.videoHeight || sourceWidth) / sourceWidth);
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        canvas.getContext('2d').drawImage(video, 0, 0, width, height);
        finish(canvas.toDataURL('image/jpeg', 0.72));
      } catch (error) {
        finish('');
      }
    };
    video.src = url;
  });
}

async function uploadVideoInChunks(file, onProgress) {
  const initData = ensureTelegramApp()?.initData || '';
  if (!ORDERS_ENDPOINT || !initData) throw new Error('Откройте сайт через Telegram');

  const chunks = Math.max(1, Math.ceil(file.size / VIDEO_CHUNK_SIZE));
  if (chunks > 40) throw new Error('Видео слишком большое');

  const mediaId = crypto.randomUUID();

  for (let index = 0; index < chunks; index += 1) {
    const start = index * VIDEO_CHUNK_SIZE;
    const blob = file.slice(start, Math.min(file.size, start + VIDEO_CHUNK_SIZE));
    const params = new URLSearchParams({
      initData,
      id: mediaId,
      index: String(index),
      total: String(chunks),
      size: String(file.size),
      type: file.type || 'video/mp4'
    });

    const response = await fetch(`${ORDERS_ENDPOINT}/media-upload?${params}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: blob
    });

    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      const messages = {
        video_too_large: 'Видео больше 120 МБ — обрежьте ролик',
        invalid_video: 'Видео не подходит — нужно MP4, MOV или WebM',
        invalid_init_data: 'Откройте сайт через Telegram',
        manager_only: 'Нет прав менеджера'
      };
      throw new Error(messages[data.error] || 'Не удалось загрузить видео');
    }

    onProgress?.(Math.round(((index + 1) / chunks) * 100));
  }

  return mediaId;
}

async function handleCreateVideo(input) {
  const file = input?.files?.[0];
  if (!file) return;

  if (!file.type.startsWith('video/')) {
    showToast('Выберите видеофайл', 'error');
    input.value = '';
    return;
  }

  if (file.size > MAX_VIDEO_UPLOAD_BYTES) {
    showToast('Видео больше 120 МБ — обрежьте ролик', 'error');
    input.value = '';
    return;
  }

  resetPendingVideo();
  pendingProductVideoFile = file;
  pendingProductVideoPreview = URL.createObjectURL(file);
  renderPendingVideo();
  input.value = '';

  // Постер не блокирует выбор видео: если кадр не получился, покажем фото товара.
  extractVideoPoster(file).then(poster => {
    if (pendingProductVideoFile !== file || !poster) return;
    pendingProductVideoPoster = poster;
    renderPendingVideo();
  }).catch(() => {});
}

function renderPendingPhotos() {
  const container = document.querySelector('[data-create-photos]');
  if (!container) return;

  container.innerHTML = pendingProductPhotos.map((src, index) => `
    <div class="edit-photo">
      <img src="${src}" alt="Фото ${index + 1}">
      <button type="button" data-create-photo-remove="${index}" aria-label="Удалить фото ${index + 1}">✕</button>
    </div>
  `).join('');
}

function loadImageElement(src) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('image_load_failed'));
    image.src = src;
  });
}

// Сжимаем фото на телефоне, чтобы не гнать в Cloudflare тяжёлые файлы.
async function preparePhoto(file) {
  const dataUrl = await fileToDataUrl(file);

  try {
    const image = await loadImageElement(dataUrl);
    const width = image.naturalWidth || image.width;
    const height = image.naturalHeight || image.height;
    const maxSide = 1280;
    const scale = Math.min(1, maxSide / Math.max(width, height));
    const targetWidth = Math.max(1, Math.round(width * scale));
    const targetHeight = Math.max(1, Math.round(height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const context = canvas.getContext('2d');
    if (!context) return dataUrl;

    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, targetWidth, targetHeight);
    context.drawImage(image, 0, 0, targetWidth, targetHeight);

    return canvas.toDataURL('image/jpeg', 0.82);
  } catch (error) {
    return dataUrl;
  }
}

async function handleCreatePhotos(input) {
  const files = Array.from(input?.files || []);
  if (!files.length) return;

  const free = MAX_PRODUCT_PHOTOS - pendingProductPhotos.length;
  if (free <= 0) {
    showToast(`Можно добавить не больше ${MAX_PRODUCT_PHOTOS} фото`, 'error');
    input.value = '';
    return;
  }

  const selected = files.slice(0, free);
  if (files.length > free) showToast(`Можно добавить не больше ${MAX_PRODUCT_PHOTOS} фото`, 'error');

  for (const file of selected) {
    if (!file.type.startsWith('image/')) continue;
    try {
      pendingProductPhotos.push(await preparePhoto(file));
    } catch (error) {
      showToast('Не удалось прочитать фото', 'error');
    }
  }

  input.value = '';
  renderPendingPhotos();
}

async function createProductFromForm(button) {
  const form = button.closest('[data-edit-create]');
  if (!form) return;

  const field = name => form.querySelector(`[data-create-field="${name}"]`)?.value;
  const statusEl = form.querySelector('[data-create-status]');

  const title = String(field('title') || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const price = Math.round(Number(field('price')));
  const oldPrice = Math.max(0, Math.round(Number(field('oldPrice')) || 0));
  const stock = Math.max(0, Math.min(999, Math.round(Number(field('stock')) || 0)));
  const cost = Math.max(0, Math.min(1000000, Math.round(Number(field('cost')) || 0)));
  const category = String(field('category') || 'accessories');
  const gift = Object.hasOwn(GIFT_LABELS, field('gift')) ? field('gift') : '';
  const desc = String(field('desc') || '').trim().slice(0, 4000);

  if (title.length < 2) {
    showToast('Название: минимум 2 символа', 'error');
    form.querySelector('[data-create-field="title"]')?.focus();
    return;
  }

  if (!Number.isFinite(price) || price <= 0) {
    showToast('Цена должна быть больше нуля', 'error');
    form.querySelector('[data-create-field="price"]')?.focus();
    return;
  }

  if (oldPrice > 0 && oldPrice <= price) {
    showToast('Старая цена должна быть больше новой', 'error');
    form.querySelector('[data-create-field="oldPrice"]')?.focus();
    return;
  }

  if (!pendingProductPhotos.length) {
    showToast('Добавьте хотя бы одно фото', 'error');
    return;
  }

  const initData = ensureTelegramApp()?.initData || '';
  if (!ORDERS_ENDPOINT || !initData) {
    showToast('Откройте сайт через Telegram, чтобы добавлять товары', 'error');
    return;
  }

  button.disabled = true;
  button.textContent = 'ДОБАВЛЯЮ…';
  if (statusEl) statusEl.textContent = 'Загружаем фото…';

  try {
    // Большое видео грузим до создания товара: кусками, с прогрессом.
    // Если видео уже загружено (повторная попытка), не тратим трафик снова.
    if (pendingProductVideoFile && !pendingProductVideoMediaId) {
      if (statusEl) statusEl.textContent = 'Загружаем видео…';
      pendingProductVideoMediaId = await uploadVideoInChunks(pendingProductVideoFile, percent => {
        button.textContent = `ВИДЕО ${percent}%`;
        if (statusEl) statusEl.textContent = `Загружаем видео… ${percent}%`;
        renderPendingVideo(percent);
      });
      renderPendingVideo(100);
    }

    const response = await fetch(ORDERS_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'product-create',
        initData,
        title,
        price,
        oldPrice,
        stock,
        cost,
        category,
        gift,
        desc,
        images: pendingProductPhotos,
        videoMediaId: pendingProductVideoMediaId,
        videoPoster: pendingProductVideoPoster,
        ...readColorEditor(form)
      })
    });
    const data = await response.json().catch(() => ({}));

    if (!response.ok || !data.product) {
      const messages = {
        manager_only: 'Нет прав менеджера',
        invalid_title: 'Название: от 2 до 120 символов',
        invalid_price: 'Проверьте цену',
        invalid_old_price: 'Проверьте старую цену',
        invalid_cost: 'Проверьте закупочную цену',
        images_required: 'Добавьте хотя бы одно фото',
        invalid_image: 'Фото не подходит — выберите JPG, PNG или WebP',
        image_too_large: 'Фото слишком большое — попробуйте другое',
        invalid_video: 'Видео не подходит — выберите MP4, MOV или WebM',
        video_too_large: 'Видео больше 120 МБ — обрежьте ролик'
      };
      showToast(messages[data.error] || 'Не удалось добавить товар', 'error');
      return;
    }

    const product = normalizeCustomProduct(data.product);
    product.cost = cost;
    managerCosts[String(product.id)] = cost;
    products = products.filter(item => String(item.id) !== String(product.id));
    products.push(product);
    pendingProductPhotos = [];
    resetPendingVideo();

    renderCatalog();
    renderRecent();
    updateCategoryVisibility();
    renderEditList();
    updateUI();

    playSound('success');
    triggerHaptic('success');
    showToast('Товар добавлен в каталог', 'success');
  } catch (error) {
    const message = /[А-Яа-я]/.test(String(error?.message || '')) ? error.message : 'Нет связи с сервером';
    showToast(message, 'error');
  } finally {
    button.disabled = false;
    button.textContent = 'ДОБАВИТЬ ТОВАР';
  }
}

async function deleteCustomProduct(button) {
  const card = button.closest('[data-edit-id]');
  if (!card) return;

  const product = products.find(item => String(item.id) === card.dataset.editId);
  if (!product) return;

  const initData = ensureTelegramApp()?.initData || '';
  if (!ORDERS_ENDPOINT || !initData) {
    showToast('Откройте сайт через Telegram, чтобы удалять товары', 'error');
    return;
  }

  button.disabled = true;

  try {
    const response = await fetch(ORDERS_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'product-delete',
        productId: String(product.id),
        initData
      })
    });
    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      showToast(data.error === 'manager_only' ? 'Нет прав менеджера' : 'Не удалось удалить товар', 'error');
      return;
    }

    products = products.filter(item => String(item.id) !== String(product.id));
    cart = cart.filter(item => String(item.id) !== String(product.id));
    favorites = favorites.filter(id => String(id) !== String(product.id));
    if (!product.custom && !hiddenProductIds.includes(String(product.id))) {
      hiddenProductIds.push(String(product.id));
      saveHiddenProducts();
    }
    saveCart();
    saveFavorites();

    // Комплект, в составе которого был этот товар, станет невалидным.
    await loadKits();

    renderCatalog();
    renderRecent();
    renderFavorites();
    updateCategoryVisibility();
    updateUI();
    updateFavoriteUI();
    renderEditList();

    playSound('success');
    triggerHaptic('success');
    showToast('Товар удалён', 'success');
  } catch (error) {
    showToast('Нет связи с сервером', 'error');
  } finally {
    button.disabled = false;
  }
}

function readEditCardProduct(card, product) {
  const field = name => card.querySelector(`[data-edit-field="${name}"]`)?.value;
  const preview = { ...product };

  const title = String(field('title') || '').replace(/\s+/g, ' ').trim();
  if (title) preview.title = title;

  const price = Math.round(Number(field('price')));
  if (Number.isFinite(price) && price > 0) preview.price = price;
  preview.oldPrice = Math.max(0, Math.round(Number(field('oldPrice')) || 0));
  preview.stock = Math.max(0, Math.min(999, Math.round(Number(field('stock')) || 0)));
  preview.desc = String(field('desc') || '').trim();

  const category = field('category');
  if (category && CATEGORY_LABELS[category]) preview.category = category;

  return preview;
}

function renderEditPreview(product) {
  const preview = document.getElementById('editPreview');
  if (!preview || !window.matchMedia('(min-width: 980px)').matches) return;

  if (!product) {
    preview.innerHTML = '<div class="edit-preview-kicker">Превью</div><div class="edit-preview-note">Выберите товар, чтобы увидеть карточку.</div>';
    return;
  }

  const desc = typeof product.desc === 'string' ? product.desc.trim() : '';

  preview.innerHTML = `
    <div class="edit-preview-kicker">Глазами покупателя</div>
    <div class="edit-preview-title">${escapeHtml(product.title)}</div>
    <div class="edit-preview-card">${buildProductCard(product, { showAdd: true })}</div>
    ${desc ? `<div class="edit-preview-desc">${escapeHtml(desc)}</div>` : ''}
    <p class="edit-preview-note">Так карточка выглядит в каталоге. Превью обновляется, пока вы правите поля.</p>`;
}

function updateEditPreview(card) {
  if (!card) return;

  const product = products.find(item => String(item.id) === card.dataset.editId);
  if (!product) return;

  clearTimeout(editPreviewTimer);
  editPreviewTimer = setTimeout(() => {
    renderEditPreview(readEditCardProduct(card, product));
  }, 120);
}

function colorRowHtml(color = {}) {
  const hex = /^#[0-9a-f]{6}$/i.test(String(color.hex || ''))
    ? String(color.hex).toLowerCase()
    : '#000000';
  const name = String(color.name || '').replace(/\s+/g, ' ').trim().slice(0, 40);

  return `
    <div class="edit-color-row" data-color-row>
      <input type="color" class="edit-color-pick" data-color-hex value="${hex}" aria-label="Выбрать цвет">
      <input type="text" class="edit-color-name" data-color-name maxlength="40"
             value="${escapeHtml(name)}" placeholder="Название цвета (необязательно)">
      <button type="button" class="edit-color-remove" data-color-remove aria-label="Убрать цвет">✕</button>
    </div>`;
}

function colorEditorHtml(colors = [], multiColor = false) {
  const list = getProductColors({ colors }).map(colorRowHtml).join('');

  return `
    <div class="edit-colors" data-colors-editor>
      <div class="edit-colors-title">ЦВЕТА</div>
      <label class="edit-colors-toggle">
        <input type="checkbox" data-colors-multi ${multiColor ? 'checked' : ''}>
        <span>РАЗНЫЕ ЦВЕТА?</span>
      </label>
      <div class="edit-colors-list" data-colors-list>${list}</div>
      <button type="button" class="edit-color-add" data-color-add>＋ ДОБАВИТЬ ЦВЕТ</button>
      <span class="edit-colors-hint">Выберите цвет (RGB) и при желании укажите название.</span>
    </div>`;
}

function readColorEditor(scope) {
  const editor = scope?.querySelector('[data-colors-editor]');
  if (!editor) return { colors: [], multiColor: false };

  const multiColor = Boolean(editor.querySelector('[data-colors-multi]')?.checked);
  const colors = [];
  const seen = new Set();

  editor.querySelectorAll('[data-color-row]').forEach(row => {
    const hex = String(row.querySelector('[data-color-hex]')?.value || '').toLowerCase();
    if (!/^#[0-9a-f]{6}$/.test(hex)) return;
    const name = String(row.querySelector('[data-color-name]')?.value || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 40);
    const key = `${hex}|${name}`;
    if (seen.has(key) || colors.length >= 12) return;
    seen.add(key);
    colors.push({ name, hex });
  });

  return { colors, multiColor };
}

function addColorRow(editor) {
  const list = editor?.querySelector('[data-colors-list]');
  if (!list) return;

  if (list.querySelectorAll('[data-color-row]').length >= 12) {
    showToast('Максимум 12 цветов', 'error');
    return;
  }

  list.insertAdjacentHTML('beforeend', colorRowHtml());
}

function editVideoBlockHtml(product) {
  const id = String(product.id);
  const removed = editVideoRemoved.has(id);
  const file = editVideoFiles.get(id);
  const source = removed ? '' : (editVideoPreviews.get(id) || product.video || '');
  const poster = removed
    ? ''
    : (editVideoPosters.get(id) || product.videoPoster || getProductImages(product)[0] || '');

  if (!source) {
    return `
      <label class="edit-video-add">
        <input type="file" accept="video/*" data-edit-video-input>
        <span class="edit-video-icon" aria-hidden="true">🎬</span>
        <span>ДОБАВИТЬ ВИДЕО</span>
      </label>`;
  }

  return `
    <div class="edit-video">
      <video src="${escapeHtml(source)}" ${poster ? `poster="${escapeHtml(poster)}"` : ''}
             controls playsinline preload="metadata"></video>
      <button type="button" data-edit-video-remove aria-label="Удалить видео">✕</button>
      ${file ? `<span class="edit-video-size">${formatVideoSize(file.size)}</span>` : ''}
    </div>`;
}

function renderEditVideoBlock(card) {
  const product = products.find(item => String(item.id) === card?.dataset.editId);
  const host = card?.querySelector('[data-edit-video]');
  if (!product || !host) return;
  host.innerHTML = editVideoBlockHtml(product);
}

function appendEditImage(grid, src) {
  if (!grid) return;
  const item = document.createElement('div');
  item.className = 'edit-media-item';
  item.dataset.editImage = '';
  item.innerHTML = `
    <img src="${escapeHtml(src)}" alt="" loading="lazy" decoding="async"
         onerror="imageFallback(this)">
    <button type="button" data-edit-image-remove aria-label="Удалить фото">✕</button>`;

  const addLabel = grid.querySelector('.edit-media-add');
  if (addLabel) grid.insertBefore(item, addLabel);
  else grid.appendChild(item);
}

async function handleEditPhotos(input) {
  const card = input.closest('[data-edit-id]');
  const grid = card?.querySelector('[data-edit-photos]');
  if (!grid) return;

  const free = MAX_PRODUCT_PHOTOS - grid.querySelectorAll('[data-edit-image]').length;
  if (free <= 0) {
    showToast(`Можно добавить не больше ${MAX_PRODUCT_PHOTOS} фото`, 'error');
    input.value = '';
    return;
  }

  const files = Array.from(input.files || []).slice(0, free);
  if (!files.length) return;

  for (const file of files) {
    if (!file.type.startsWith('image/')) continue;
    try {
      appendEditImage(grid, await preparePhoto(file));
    } catch (error) {
      showToast('Не удалось прочитать фото', 'error');
    }
  }

  input.value = '';
}

async function handleEditVideo(input) {
  const card = input.closest('[data-edit-id]');
  const product = products.find(item => String(item.id) === card?.dataset.editId);
  if (!card || !product) return;

  const file = input.files?.[0];
  input.value = '';
  if (!file) return;

  if (!file.type.startsWith('video/')) {
    showToast('Выберите видеофайл', 'error');
    return;
  }

  if (file.size > MAX_VIDEO_UPLOAD_BYTES) {
    showToast('Видео больше 120 МБ — обрежьте ролик', 'error');
    return;
  }

  const id = String(product.id);
  const oldPreview = editVideoPreviews.get(id);
  if (oldPreview) URL.revokeObjectURL(oldPreview);

  editVideoFiles.set(id, file);
  editVideoPreviews.set(id, URL.createObjectURL(file));
  editVideoPosters.delete(id);
  editVideoRemoved.delete(id);
  renderEditVideoBlock(card);

  extractVideoPoster(file).then(poster => {
    if (editVideoFiles.get(id) !== file || !poster) return;
    editVideoPosters.set(id, poster);
    renderEditVideoBlock(card);
  }).catch(() => {});
}

function resetEditMediaDrafts() {
  editVideoPreviews.forEach(url => URL.revokeObjectURL(url));
  editVideoFiles.clear();
  editVideoPreviews.clear();
  editVideoPosters.clear();
  editVideoRemoved.clear();
}

// ============================================================
// РЕЖИМ МЕНЕДЖЕРА: КОМПЛЕКТЫ
// ============================================================

function kitCategoryOptionsHtml(selected = 'accessories') {
  return Object.entries(CATEGORY_LABELS)
    .map(([value, label]) => `<option value="${value}"${value === selected ? ' selected' : ''}>${escapeHtml(label)}</option>`)
    .join('');
}

function kitComponentOptionsHtml() {
  const available = products.filter(product => !product.kit);
  if (!available.length) return '<option value="">Нет доступных товаров</option>';

  return '<option value="">Выберите товар…</option>' + available.map(product => {
    const stock = Number(product.stock) || 0;
    return `<option value="${escapeHtml(String(product.id))}">${escapeHtml(product.title)} · ${stock > 0 ? `${stock} шт.` : 'под заказ'} · ${formatPrice(Number(product.price) || 0)}</option>`;
  }).join('');
}

function kitComponentRowHtml(component) {
  const available = component.available !== false;
  const stock = Math.max(0, Number(component.stock) || 0);
  const meta = [
    available ? `в наличии: ${stock} шт.` : 'недоступен',
    Number(component.price) > 0 ? formatPrice(Number(component.price)) : ''
  ].filter(Boolean).join(' · ');
  const qty = Math.max(1, Math.min(99, Math.round(Number(component.qty) || 1)));

  return `
    <div class="kit-comp-row${available ? '' : ' kit-comp-row--bad'}" data-kit-component-row data-product-id="${escapeHtml(String(component.productId ?? ''))}"${available ? '' : ' data-kit-component-bad'}>
      <div class="kit-comp-info">
        <span class="kit-comp-title">${escapeHtml(String(component.title || `Товар #${component.productId}`))}</span>
        <span class="kit-comp-meta">${escapeHtml(meta)}</span>
      </div>
      <input type="number" class="kit-comp-qty" data-kit-component-qty min="1" max="99" step="1" inputmode="numeric"
             value="${qty}" aria-label="Количество">
      <button type="button" class="kit-comp-remove" data-kit-component-remove aria-label="Убрать товар из комплекта">✕</button>
    </div>`;
}

function kitComponentsEditorHtml(components = []) {
  const list = Array.isArray(components) ? components : [];
  return `
    <div class="edit-field edit-field--wide kit-components-field">
      <span>СОСТАВ КОМПЛЕКТА</span>
      <div class="kit-components" data-kit-components>
        ${list.map(kitComponentRowHtml).join('')}
      </div>
      <div class="kit-comp-add">
        <select data-kit-component-select aria-label="Товар для комплекта">${kitComponentOptionsHtml()}</select>
        <button type="button" class="kit-comp-add-btn" data-kit-add-component>＋ ДОБАВИТЬ</button>
      </div>
      <span class="edit-colors-hint">Наличие считается по составу: минимум из остатков, делённых на количество. До 20 позиций, количество 1–99.</span>
    </div>`;
}

function kitPhotosGridHtml(kit = null) {
  const own = Array.isArray(kit?.ownImages) && kit.ownImages[0]
    ? [String(kit.ownImages[0])]
    : [];

  const ownHtml = own.map(src => `
      <div class="edit-media-item" data-kit-image>
        <img src="${escapeHtml(src)}" alt="" loading="lazy" decoding="async"
             onerror="imageFallback(this)">
        <button type="button" data-kit-image-remove aria-label="Удалить фото">✕</button>
      </div>`).join('');

  return `
    <div class="edit-media-grid" data-kit-photos>
      ${ownHtml}
      <label class="edit-media-add" data-kit-cover-add ${own.length ? 'hidden' : ''}>
        <input type="file" accept="image/*" data-kit-photos-input>
        <span class="edit-media-plus" aria-hidden="true">＋</span>
      </label>
    </div>`;
}

function kitCreateFormHtml() {
  return `
    <section class="edit-create edit-kit-create" data-kit-create>
      <div class="edit-create-title">Новый комплект</div>
      <p class="edit-create-sub">Набор из уже существующих товаров. Покупатель увидит отдельную карточку с бейджем «КОМПЛЕКТ», а склад и закупка посчитают только товары в составе.</p>

      <div class="edit-media">
        ${kitPhotosGridHtml(null)}
        <div class="edit-kit-photo-hint">ФОТО №1 · ВАШЕ<br>Загрузите одно главное фото. Дальше по одному фото от каждого товара состава: №2 от первого, №3 от второго и так далее — всего до 9.</div>
      </div>

      <label class="edit-field edit-field--title">
        <span>НАЗВАНИЕ КОМПЛЕКТА</span>
        <input type="text" maxlength="120" data-kit-field="title" enterkeyhint="done"
               autocapitalize="sentences" placeholder="Например, Набор в дорогу: наушники + колонка">
      </label>

      <div class="edit-grid edit-grid--kit-create">
        <label class="edit-field">
          <span>ЦЕНА, ₽</span>
          <input type="number" min="1" max="1000000" step="1" inputmode="numeric"
                 data-kit-field="price" placeholder="0">
        </label>
        <label class="edit-field">
          <span>СТАРАЯ ЦЕНА, ₽</span>
          <input type="number" min="0" max="1000000" step="1" inputmode="numeric"
                 data-kit-field="oldPrice" value="0">
        </label>
      </div>

      <label class="edit-field edit-field--wide">
        <span>КАТЕГОРИЯ</span>
        <select data-kit-field="category">${kitCategoryOptionsHtml('accessories')}</select>
      </label>

      <div class="edit-badges-field">
        <span>БЕЙДЖИ</span>
        <label><input type="checkbox" data-kit-badge value="new"> NEW</label>
        <label><input type="checkbox" data-kit-badge value="hit"> ХИТ</label>
      </div>

      ${kitComponentsEditorHtml([])}

      <div class="kit-auto-block">
        <div class="kit-auto-title">ФОТО ИЗ СОСТАВА · ПО ОДНОМУ ОТ ТОВАРА</div>
        <div class="kit-auto-photos" data-kit-auto-photos></div>
      </div>

      <label class="edit-field edit-field--wide">
        <span>ОПИСАНИЕ</span>
        <textarea rows="4" maxlength="4000" data-kit-field="desc"
                  placeholder="Что входит и для кого набор"></textarea>
      </label>

      <div class="edit-actions">
        <button type="button" class="edit-save" data-kit-create-save>ДОБАВИТЬ КОМПЛЕКТ</button>
        <span class="edit-status" data-kit-status></span>
      </div>
    </section>`;
}

function kitEditCardHtml(kit) {
  const cover = getProductImages(kit)[0] || NO_PHOTO;
  const stock = Number(kit.stock) || 0;
  const badges = Array.isArray(kit.badges) ? kit.badges : [];
  const statusText = kit.invalid
    ? 'состав неполный — не показывается покупателям'
    : (stock > 0 ? `можно собрать ${stock} шт.` : 'нет в наличии');

  return `
    <article class="edit-card edit-kit-card${kit.invalid ? ' edit-kit-card--invalid' : ''}" data-kit-id="${kit.id}">
      <div class="edit-card-head">
        <img src="${escapeHtml(cover)}" alt="" width="72" height="72" loading="lazy" decoding="async"
             onerror="imageFallback(this)">
        <div class="edit-card-heading">
          <div class="edit-card-title">${escapeHtml(kit.title)} <span class="kit-inline-badge">КОМПЛЕКТ</span></div>
          <div class="edit-card-meta" data-kit-meta>ID ${kit.id} · ${escapeHtml(CATEGORY_LABELS[kit.category] || kit.category || '')} · ${statusText}</div>
        </div>
      </div>

      <div class="edit-media">
        ${kitPhotosGridHtml(kit)}
        <div class="edit-kit-photo-hint">ФОТО №1 · ВАШЕ<br>Дальше по одному фото от каждого товара состава: №2 от первого, №3 от второго и так далее — всего до 9.</div>
      </div>

      <label class="edit-field edit-field--title">
        <span>НАЗВАНИЕ КОМПЛЕКТА</span>
        <input type="text" maxlength="120" data-kit-field="title" enterkeyhint="done"
               autocapitalize="sentences" value="${escapeHtml(kit.title)}">
      </label>

      <div class="edit-grid">
        <label class="edit-field">
          <span>ЦЕНА, ₽</span>
          <input type="number" min="1" max="1000000" step="1" inputmode="numeric"
                 data-kit-field="price" value="${Number(kit.price) || 0}">
        </label>
        <label class="edit-field">
          <span>СТАРАЯ ЦЕНА, ₽</span>
          <input type="number" min="0" max="1000000" step="1" inputmode="numeric"
                 data-kit-field="oldPrice" value="${Number(kit.oldPrice) || 0}">
        </label>
        <div class="edit-field edit-field--readonly">
          <span>ОСТАТОК</span>
          <div class="edit-kit-stock">${stock > 0 ? `${stock} шт.` : '0 шт.'}</div>
        </div>
      </div>

      <label class="edit-field edit-field--wide">
        <span>КАТЕГОРИЯ</span>
        <select data-kit-field="category">${kitCategoryOptionsHtml(kit.category)}</select>
      </label>

      <div class="edit-badges-field">
        <span>БЕЙДЖИ</span>
        <label><input type="checkbox" data-kit-badge value="new"${badges.includes('new') ? ' checked' : ''}> NEW</label>
        <label><input type="checkbox" data-kit-badge value="hit"${badges.includes('hit') ? ' checked' : ''}> ХИТ</label>
      </div>

      ${kitComponentsEditorHtml(kit.components)}

      <div class="kit-auto-block">
        <div class="kit-auto-title">ФОТО ИЗ СОСТАВА · ПО ОДНОМУ ОТ ТОВАРА</div>
        <div class="kit-auto-photos" data-kit-auto-photos></div>
      </div>

      <label class="edit-field edit-field--wide">
        <span>ОПИСАНИЕ</span>
        <textarea rows="5" maxlength="4000" data-kit-field="desc">${escapeHtml(kit.desc || '')}</textarea>
      </label>

      <div class="edit-actions">
        <button type="button" class="edit-save" data-kit-save>СОХРАНИТЬ</button>
        <button type="button" class="edit-duplicate" data-kit-duplicate>КОПИРОВАТЬ</button>
        <button type="button" class="edit-delete" data-kit-delete>УДАЛИТЬ</button>
        <span class="edit-status" data-kit-status></span>
      </div>
    </article>`;
}

function addKitComponent(scope) {
  const select = scope?.querySelector('[data-kit-component-select]');
  const list = scope?.querySelector('[data-kit-components]');
  if (!select || !list) return;

  const productId = String(select.value || '').trim();
  if (!productId) {
    showToast('Выберите товар из списка', 'error');
    return;
  }

  const rows = [...list.querySelectorAll('[data-kit-component-row]')];
  const existing = rows.find(row => String(row.dataset.productId) === productId);
  if (existing) {
    const qtyInput = existing.querySelector('[data-kit-component-qty]');
    if (qtyInput) qtyInput.value = String(Math.min(99, (Number(qtyInput.value) || 1) + 1));
    select.value = '';
    return;
  }

  if (rows.length >= 20) {
    showToast('В комплекте максимум 20 позиций', 'error');
    return;
  }

  const product = products.find(item => String(item.id) === productId && !item.kit);
  if (!product) return;

  list.insertAdjacentHTML('beforeend', kitComponentRowHtml({
    productId: product.id,
    qty: 1,
    title: product.title,
    price: product.price,
    stock: product.stock,
    available: true
  }));
  select.value = '';
  renderKitAutoPhotos(scope);
}

function readKitComponents(scope) {
  return [...(scope?.querySelectorAll('[data-kit-component-row]') || [])].map(row => {
    const qtyInput = row.querySelector('[data-kit-component-qty]');
    const qty = Math.max(1, Math.min(99, Math.round(Number(qtyInput?.value) || 1)));
    if (qtyInput) qtyInput.value = String(qty);
    return {
      productId: String(row.dataset.productId || '').trim(),
      qty
    };
  }).filter(item => /^\d{1,12}$/.test(item.productId));
}

function readKitFields(scope) {
  const field = name => scope.querySelector(`[data-kit-field="${name}"]`)?.value;
  const category = String(field('category') || 'accessories');
  const badges = [...scope.querySelectorAll('[data-kit-badge]:checked')]
    .map(input => input.value)
    .filter(value => value === 'new' || value === 'hit');
  const images = [...scope.querySelectorAll('[data-kit-image] img')]
    .map(img => img.getAttribute('src'))
    .filter(Boolean);

  return {
    title: String(field('title') || '').replace(/\s+/g, ' ').trim().slice(0, 120),
    price: Math.round(Number(field('price'))),
    oldPrice: Math.max(0, Math.round(Number(field('oldPrice')) || 0)),
    desc: String(field('desc') || '').trim().slice(0, 4000),
    category: CATEGORY_LABELS[category] ? category : 'accessories',
    badges,
    components: readKitComponents(scope),
    images
  };
}

function validateKitFields(payload) {
  if (payload.title.length < 2) {
    return { error: 'Название: минимум 2 символа', field: 'title' };
  }
  if (!Number.isFinite(payload.price) || payload.price <= 0) {
    return { error: 'Цена должна быть больше нуля', field: 'price' };
  }
  if (payload.oldPrice > 0 && payload.oldPrice <= payload.price) {
    return { error: 'Старая цена должна быть больше новой', field: 'oldPrice' };
  }
  if (!payload.components.length) {
    return { error: 'Добавьте хотя бы один товар в комплект' };
  }
  return null;
}

const KIT_ERROR_MESSAGES = {
  manager_only: 'Нет прав менеджера',
  invalid_title: 'Название: от 2 до 120 символов',
  invalid_price: 'Проверьте цену',
  invalid_old_price: 'Проверьте старую цену',
  components_required: 'Добавьте хотя бы один товар в комплект',
  too_many_components: 'В комплекте максимум 20 позиций',
  invalid_component: 'Проверьте количество и состав комплекта',
  invalid_components: 'Проверьте состав комплекта',
  component_missing: 'Товар из состава больше не продаётся — уберите его из комплекта',
  component_hidden: 'Товар из состава скрыт — уберите его из комплекта',
  images_required: 'Добавьте фото комплекта или товар с фото в состав',
  invalid_image: 'Фото не подходит — выберите JPG, PNG или WebP',
  image_too_large: 'Фото слишком большое — попробуйте другое',
  kit_missing: 'Комплект не найден — обновите список'
};

function kitErrorMessage(error) {
  return KIT_ERROR_MESSAGES[error] || 'Не удалось сохранить комплект';
}

async function handleKitPhotos(input) {
  const scope = input.closest('[data-kit-create], [data-kit-id]');
  const grid = scope?.querySelector('[data-kit-photos]');
  if (!grid) return;

  if (grid.querySelectorAll('[data-kit-image]').length >= KIT_OWN_PHOTOS) {
    showToast('У комплекта только одно своё фото — №1', 'error');
    input.value = '';
    return;
  }

  const file = Array.from(input.files || [])[0];
  input.value = '';
  if (!file || !file.type.startsWith('image/')) return;

  try {
    const src = await preparePhoto(file);
    const item = document.createElement('div');
    item.className = 'edit-media-item';
    item.dataset.kitImage = '';
    item.innerHTML = `
      <img src="${src}" alt="" loading="lazy" decoding="async"
           onerror="imageFallback(this)">
      <button type="button" data-kit-image-remove aria-label="Удалить фото">✕</button>`;

    const addLabel = grid.querySelector('[data-kit-cover-add]');
    if (addLabel) {
      grid.insertBefore(item, addLabel);
      addLabel.hidden = true;
    } else {
      grid.appendChild(item);
    }

    renderKitAutoPhotos(scope);
  } catch (error) {
    showToast('Не удалось прочитать фото', 'error');
  }
}

// Остальные 8 фото (или 9, если своё не загружено) показываем из фото товаров
// в составе. Это только предпросмотр — на сервере они собираются так же.
function renderKitAutoPhotos(scope) {
  const container = scope?.querySelector('[data-kit-auto-photos]');
  if (!container) return;

  const ownCount = scope.querySelector('[data-kit-photos] [data-kit-image]') ? 1 : 0;
  const limit = KIT_TOTAL_PHOTOS - ownCount;
  const componentIds = [...scope.querySelectorAll('[data-kit-component-row]')]
    .map(row => String(row.dataset.productId || ''));

  const photos = [];
  componentIds.forEach(id => {
    const product = products.find(item => String(item.id) === String(id) && !item.kit);
    if (!product) return;

    // Берём только первое фото товара: №2 от первого товара, №3 от второго и т.д.
    const first = getProductImages(product).find(src => src && src !== NO_PHOTO);
    if (!first || photos.includes(first)) return;
    photos.push(first);
  });

  const shown = photos.slice(0, limit);
  if (!shown.length) {
    container.innerHTML = `<div class="kit-auto-empty">Добавьте товары в составе — их фото появятся здесь (до ${limit} шт.).</div>`;
    return;
  }

  container.innerHTML = `
    ${shown.map((src, index) => `
      <div class="edit-media-item edit-media-item--auto" title="Фото ${ownCount + index + 1} — из состава">
        <img src="${escapeHtml(src)}" alt="" loading="lazy" decoding="async"
             onerror="imageFallback(this)">
        <span class="kit-auto-num">${ownCount + index + 1}</span>
      </div>`).join('')}
    ${shown.length < limit ? `<div class="kit-auto-empty">Ещё ${limit - shown.length} фото не хватает — добавьте товары с фото.</div>` : ''}
  `;
}

async function createKitFromForm(button) {
  const scope = button.closest('[data-kit-create]');
  if (!scope) return;

  const payload = readKitFields(scope);
  const problem = validateKitFields(payload);
  if (problem) {
    showToast(problem.error, 'error');
    if (problem.field) scope.querySelector(`[data-kit-field="${problem.field}"]`)?.focus();
    return;
  }

  const initData = ensureTelegramApp()?.initData || '';
  if (!ORDERS_ENDPOINT || !initData) {
    showToast('Откройте сайт через Telegram, чтобы добавлять комплекты', 'error');
    return;
  }

  const statusEl = scope.querySelector('[data-kit-status]');
  button.disabled = true;
  button.textContent = 'ДОБАВЛЯЮ…';
  if (statusEl) statusEl.textContent = 'Сохраняем…';

  try {
    const response = await fetch(ORDERS_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'kit-create', initData, ...payload })
    });
    const data = await response.json().catch(() => ({}));

    if (!response.ok || !data.kit) {
      showToast(kitErrorMessage(data.error), 'error');
      if (statusEl) statusEl.textContent = '';
      return;
    }

    await loadKits();
    renderCatalog();
    renderRecent();
    updateCategoryVisibility();
    updateUI();
    renderEditList();

    playSound('success');
    triggerHaptic('success');
    showToast('Комплект добавлен в каталог', 'success');
  } catch (error) {
    showToast('Нет связи с сервером', 'error');
  } finally {
    button.disabled = false;
    button.textContent = 'ДОБАВИТЬ КОМПЛЕКТ';
  }
}

async function saveKitFromEditCard(button) {
  const card = button.closest('[data-kit-id]');
  const kitId = String(card?.dataset.kitId || '').trim();
  const kit = kits.find(item => String(item.id) === kitId);
  if (!card || !kit) return;

  const payload = readKitFields(card);
  const problem = validateKitFields(payload);
  if (problem) {
    showToast(problem.error, 'error');
    if (problem.field) card.querySelector(`[data-kit-field="${problem.field}"]`)?.focus();
    return;
  }

  const initData = ensureTelegramApp()?.initData || '';
  if (!ORDERS_ENDPOINT || !initData) {
    showToast('Откройте сайт через Telegram, чтобы сохранять изменения', 'error');
    return;
  }

  const statusEl = card.querySelector('[data-kit-status]');
  button.disabled = true;
  button.textContent = 'СОХРАНЯЮ…';
  if (statusEl) statusEl.textContent = '';

  try {
    const response = await fetch(ORDERS_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'kit', productId: kitId, initData, ...payload })
    });
    const data = await response.json().catch(() => ({}));

    if (!response.ok || !data.kit) {
      showToast(kitErrorMessage(data.error), 'error');
      return;
    }

    await loadKits();
    renderCatalog();
    renderRecent();
    renderFavorites();
    renderResumeBanner();
    updateCategoryVisibility();
    updateUI();
    updateFavoriteUI();
    refreshOpenProductView();
    renderEditList();

    playSound('success');
    triggerHaptic('success');
    showToast('Комплект обновлён', 'success');
  } catch (error) {
    showToast('Нет связи с сервером', 'error');
  } finally {
    button.disabled = false;
    button.textContent = 'СОХРАНИТЬ';
  }
}

async function deleteKit(button) {
  const card = button.closest('[data-kit-id]');
  const kitId = String(card?.dataset.kitId || '').trim();
  const kit = kits.find(item => String(item.id) === kitId);
  if (!card || !kit) return;

  const initData = ensureTelegramApp()?.initData || '';
  if (!ORDERS_ENDPOINT || !initData) {
    showToast('Откройте сайт через Telegram, чтобы удалять комплекты', 'error');
    return;
  }

  button.disabled = true;

  try {
    const response = await fetch(ORDERS_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'kit-delete', kitId, initData })
    });
    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      showToast(kitErrorMessage(data.error), 'error');
      return;
    }

    kits = kits.filter(item => String(item.id) !== kitId);
    products = products.filter(item => String(item.id) !== kitId);
    cart = cart.filter(item => String(item.id) !== kitId);
    favorites = favorites.filter(id => String(id) !== kitId);
    saveCart();
    saveFavorites();

    await loadKits();
    renderCatalog();
    renderRecent();
    renderFavorites();
    updateCategoryVisibility();
    updateUI();
    updateFavoriteUI();
    refreshOpenProductView();
    renderEditList();

    playSound('success');
    triggerHaptic('success');
    showToast('Комплект удалён', 'success');
  } catch (error) {
    showToast('Нет связи с сервером', 'error');
  } finally {
    button.disabled = false;
  }
}

// «Копировать» у комплекта: переносим поля, состав и своё фото в форму
// нового комплекта. Фото товаров из состава подтянутся сами, а своё фото
// превращаем в data URL, чтобы у копии в KV был отдельный файл.
async function cloneKitToCreateForm(button) {
  const card = button.closest('[data-kit-id]');
  const kitId = String(card?.dataset.kitId || '').trim();
  const kit = kits.find(item => String(item.id) === kitId);
  const scope = document.querySelector('[data-kit-create]');
  if (!kit || !scope) return;

  const field = name => scope.querySelector(`[data-kit-field="${name}"]`);
  const titleField = field('title');

  button.disabled = true;
  let skipped = 0;
  let photoSkipped = false;

  try {
    if (titleField) titleField.value = `Копия: ${kit.title}`.slice(0, 120).trim();
    if (field('price')) field('price').value = String(Number(kit.price) || 0);
    if (field('oldPrice')) field('oldPrice').value = String(Number(kit.oldPrice) || 0);
    if (field('desc')) field('desc').value = String(kit.desc || '');
    if (field('category')) {
      field('category').value = CATEGORY_LABELS[kit.category] ? kit.category : 'accessories';
    }

    const kitBadges = Array.isArray(kit.badges) ? kit.badges : [];
    scope.querySelectorAll('[data-kit-badge]').forEach(input => {
      input.checked = kitBadges.includes(input.value);
    });

    const list = scope.querySelector('[data-kit-components]');
    if (list) list.innerHTML = '';
    (Array.isArray(kit.components) ? kit.components : []).forEach(component => {
      const product = products.find(item => !item.kit && String(item.id) === String(component.productId));
      if (!product || !list) {
        skipped += 1;
        return;
      }
      list.insertAdjacentHTML('beforeend', kitComponentRowHtml({
        productId: product.id,
        qty: Math.max(1, Math.min(99, Math.round(Number(component.qty) || 1))),
        title: product.title,
        price: product.price,
        stock: product.stock,
        available: true
      }));
    });

    const grid = scope.querySelector('[data-kit-photos]');
    const addLabel = scope.querySelector('[data-kit-cover-add]');
    if (grid) {
      grid.querySelectorAll('[data-kit-image]').forEach(item => item.remove());
      if (addLabel) addLabel.hidden = false;

      const own = Array.isArray(kit.ownImages) ? String(kit.ownImages[0] || '') : '';
      if (own) {
        let src = /^data:image\//i.test(own) ? own : '';
        if (!src) {
          try {
            const response = await fetch(own, { cache: 'force-cache' });
            if (response.ok) {
              const blob = await response.blob();
              if (blob.type.startsWith('image/')) src = await fileToDataUrl(blob);
            }
          } catch (error) {
            src = '';
          }
        }

        if (src) {
          const item = document.createElement('div');
          item.className = 'edit-media-item';
          item.dataset.kitImage = '';
          item.innerHTML = `
            <img src="${src}" alt="" loading="lazy" decoding="async"
                 onerror="imageFallback(this)">
            <button type="button" data-kit-image-remove aria-label="Удалить фото">✕</button>`;
          if (addLabel) {
            grid.insertBefore(item, addLabel);
            addLabel.hidden = true;
          } else {
            grid.appendChild(item);
          }
        } else {
          photoSkipped = true;
        }
      }
    }
  } finally {
    button.disabled = false;
  }

  renderKitAutoPhotos(scope);
  const statusEl = scope.querySelector('[data-kit-status]');
  const notices = [];
  if (skipped) notices.push(`из состава недоступно: ${skipped}`);
  if (photoSkipped) notices.push('своё фото не скопировано — загрузите заново');
  if (statusEl) {
    statusEl.textContent = notices.length
      ? `${notices.join('; ')} — проверьте копию`
      : `Заполнено из комплекта #${kit.id} — проверьте и добавьте`;
  }

  scope.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' });
  setTimeout(() => titleField?.focus({ preventScroll: true }), 350);
  playSound('tap');
  triggerHaptic('selection');
  showToast(
    notices.length ? 'Копия неполная — проверьте форму' : 'Комплект скопирован в форму нового',
    notices.length ? 'error' : 'success'
  );
}

function renderEditList() {
  const container = document.getElementById('editList');
  if (!container) return;

  resetEditMediaDrafts();

  if (!productsLoaded) {
    container.innerHTML = '<div class="edit-loading">Загружаем каталог…</div>';
    return;
  }

  const categoryOptions = Object.entries(CATEGORY_LABELS)
    .map(([value, label]) => `<option value="${value}">${escapeHtml(label)}</option>`)
    .join('');

  const giftOptions = Object.entries(GIFT_LABELS)
    .map(([value, label]) => `<option value="${value}">${escapeHtml(label)}</option>`)
    .join('');

  const createForm = `
    <section class="edit-create" data-edit-create>
      <div class="edit-create-title">Новый товар</div>
      <p class="edit-create-sub">Добавьте фото, название, цену и наличие — карточка сразу появится в каталоге у покупателей.</p>

      <div class="edit-photos">
        <label class="edit-photo-add">
          <input type="file" accept="image/*" multiple data-create-photos-input>
          <span class="edit-photo-plus" aria-hidden="true">＋</span>
          <span>ФОТО</span>
        </label>
        <div class="edit-photos-grid" data-create-photos></div>
      </div>

      <div class="edit-video-block">
        <label class="edit-video-add">
          <input type="file" accept="video/*" data-create-video-input>
          <span class="edit-video-icon" aria-hidden="true">🎬</span>
          <span>ВИДЕО · НЕОБЯЗАТЕЛЬНО</span>
        </label>
        <div class="edit-video-preview" data-create-video></div>
      </div>
      <p class="edit-video-hint">Ролик до 120 МБ — покупатель увидит товар в движении. Видео загружается при сохранении, с прогрессом.</p>

      <label class="edit-field edit-field--title">
        <span>НАЗВАНИЕ</span>
        <input type="text" maxlength="120" data-create-field="title" enterkeyhint="done"
               autocapitalize="sentences" placeholder="Например, Apple Watch S11 46mm">
      </label>

      <div class="edit-grid">
        <label class="edit-field">
          <span>ЦЕНА, ₽</span>
          <input type="number" min="1" max="1000000" step="1" inputmode="numeric"
                 data-create-field="price" placeholder="0">
        </label>
        <label class="edit-field">
          <span>СТАРАЯ ЦЕНА, ₽</span>
          <input type="number" min="0" max="1000000" step="1" inputmode="numeric"
                 data-create-field="oldPrice" value="0">
        </label>
        <label class="edit-field">
          <span>НАЛИЧИЕ, ШТ.</span>
          <input type="number" min="0" max="999" step="1" inputmode="numeric"
                 data-create-field="stock" value="1">
        </label>
        <label class="edit-field">
          <span>ЗАКУПКА, ₽</span>
          <input type="number" min="0" max="1000000" step="1" inputmode="numeric"
                 data-create-field="cost" value="0">
        </label>
      </div>

      <label class="edit-field edit-field--wide">
        <span>КАТЕГОРИЯ</span>
        <select data-create-field="category">${categoryOptions}</select>
      </label>

      <label class="edit-field edit-field--wide">
        <span>ПОДАРОК</span>
        <select data-create-field="gift">
          <option value="">Без подарка</option>
          ${giftOptions}
        </select>
      </label>

      ${colorEditorHtml([], false)}

      <label class="edit-field edit-field--wide">
        <span>ОПИСАНИЕ</span>
        <textarea rows="5" maxlength="4000" data-create-field="desc"
                  placeholder="Что важно знать о товаре"></textarea>
      </label>

      <div class="edit-actions">
        <button type="button" class="edit-save" data-create-save>ДОБАВИТЬ ТОВАР</button>
        <span class="edit-status" data-create-status></span>
      </div>
    </section>`;

  const cards = products.filter(product => !product.kit).map(product => {
    const image = getProductImages(product)[0] || NO_PHOTO;
    const images = getProductImages(product);
    const desc = typeof product.desc === 'string' ? product.desc : '';
    const stock = Number(product.stock) || 0;
    const customNote = product.custom ? ' · добавлен с телефона' : '';

    const imagesHtml = images.map((src, index) => `
      <div class="edit-media-item" data-edit-image>
        <img src="${escapeHtml(src)}" alt="" loading="lazy" decoding="async"
             onerror="imageFallback(this)">
        <button type="button" data-edit-image-remove aria-label="Удалить фото ${index + 1}">✕</button>
      </div>`).join('');

    const giftSelect = `<option value="">Без подарка</option>` + Object.entries(GIFT_LABELS)
      .map(([value, label]) => `<option value="${value}"${product.gift === value ? ' selected' : ''}>${escapeHtml(label)}</option>`)
      .join('');

    return `
      <article class="edit-card" data-edit-id="${product.id}">
        <div class="edit-card-head">
          <img src="${image}" alt="" width="72" height="72" loading="lazy" decoding="async"
               onerror="imageFallback(this)">
          <div class="edit-card-heading">
            <div class="edit-card-title">${escapeHtml(product.title)}</div>
            <div class="edit-card-meta" data-edit-meta>
              ID ${product.id} · ${escapeHtml(CATEGORY_LABELS[product.category] || product.category || '')} ·
              ${stock > 0 ? `в наличии ${stock} шт.` : 'нет в наличии'}${customNote}
            </div>
          </div>
        </div>

        <div class="edit-media">
          <div class="edit-media-grid" data-edit-photos>
            ${imagesHtml}
            <label class="edit-media-add">
              <input type="file" accept="image/*" multiple data-edit-photos-input>
              <span class="edit-media-plus" aria-hidden="true">＋</span>
            </label>
          </div>
          <div class="edit-media-video" data-edit-video>${editVideoBlockHtml(product)}</div>
        </div>

        <label class="edit-field edit-field--title">
          <span>НАЗВАНИЕ</span>
          <input type="text" maxlength="120" data-edit-field="title" enterkeyhint="done"
                 autocapitalize="sentences" value="${escapeHtml(product.title)}"
                 placeholder="Название товара">
        </label>

        <div class="edit-grid">
          <label class="edit-field">
            <span>ЦЕНА, ₽</span>
            <input type="number" min="1" max="1000000" step="1" inputmode="numeric"
                   data-edit-field="price" value="${Number(product.price) || 0}">
          </label>
          <label class="edit-field">
            <span>СТАРАЯ ЦЕНА, ₽</span>
            <input type="number" min="0" max="1000000" step="1" inputmode="numeric"
                   data-edit-field="oldPrice" value="${Number(product.oldPrice) || 0}">
          </label>
          <label class="edit-field">
            <span>НАЛИЧИЕ, ШТ.</span>
            <input type="number" min="0" max="999" step="1" inputmode="numeric"
                   data-edit-field="stock" value="${stock}">
          </label>
          <label class="edit-field">
            <span>ЗАКУПКА, ₽</span>
            <input type="number" min="0" max="1000000" step="1" inputmode="numeric"
                   data-edit-field="cost" value="${Number(managerCosts[String(product.id)] ?? product.cost ?? 0) || 0}">
          </label>
        </div>

        ${product.custom ? `
        <label class="edit-field edit-field--wide">
          <span>КАТЕГОРИЯ</span>
          <select data-edit-field="category">
            ${Object.entries(CATEGORY_LABELS).map(([value, label]) =>
              `<option value="${value}"${product.category === value ? ' selected' : ''}>${escapeHtml(label)}</option>`
            ).join('')}
          </select>
        </label>` : ''}

        <label class="edit-field edit-field--wide">
          <span>ПОДАРОК</span>
          <select data-edit-field="gift">${giftSelect}</select>
        </label>

        ${colorEditorHtml(getProductColors(product), Boolean(product.multiColor))}

        <label class="edit-field edit-field--wide">
          <span>ОПИСАНИЕ</span>
          <textarea rows="6" maxlength="4000" data-edit-field="desc"
                    placeholder="Загружаем описание…">${escapeHtml(desc)}</textarea>
        </label>

        <div class="edit-actions">
          <button type="button" class="edit-save" data-edit-save>СОХРАНИТЬ</button>
          <button type="button" class="edit-delete" data-edit-delete>УДАЛИТЬ</button>
          <span class="edit-status" data-edit-status></span>
        </div>
      </article>`;
  }).join('');

  const kitCards = kits.length
    ? kits.map(kitEditCardHtml).join('')
    : '<div class="edit-kits-empty">Комплектов пока нет. Соберите первый из товаров каталога.</div>';

  const kitSection = `
    <section class="edit-kits" aria-label="Комплекты">
      <div class="edit-kits-head">
        <div class="edit-kits-title">КОМПЛЕКТЫ</div>
        <p class="edit-kits-sub">Наборы из товаров каталога. Не создают новый склад: остаток считается по составу, а склад и закупка видят только товары внутри.</p>
      </div>
      ${kitCreateFormHtml()}
      ${kitCards}
    </section>`;

  container.innerHTML = createForm + cards + kitSection;
  container.querySelectorAll('[data-kit-create], [data-kit-id]').forEach(scope => renderKitAutoPhotos(scope));
  renderPendingPhotos();
  renderPendingVideo();

  // Если ручной правки ещё нет — показываем текст из desc_file.
  container.querySelectorAll('[data-edit-id]').forEach(card => {
    const product = products.find(item => String(item.id) === card.dataset.editId);
    if (!product || product.desc || !product.desc_file) return;

    const textarea = card.querySelector('[data-edit-field="desc"]');
    if (!textarea) return;

    fetch(product.desc_file)
      .then(response => response.ok ? response.text() : '')
      .then(text => {
        if (!textarea.value.trim() && text.trim()) textarea.value = text.trim();
      })
      .catch(() => {
        // описание останется пустым — менеджер может ввести своё
      });
  });

  // По умолчанию показываем в превью первый товар.
  const firstCard = container.querySelector('[data-edit-id]');
  if (firstCard) {
    const firstProduct = products.find(item => String(item.id) === firstCard.dataset.editId);
    if (firstProduct) renderEditPreview(readEditCardProduct(firstCard, firstProduct));
  }
}

async function saveProductData(product, payload) {
  const initData = ensureTelegramApp()?.initData || '';

  if (!ORDERS_ENDPOINT || !initData) {
    showToast('Откройте сайт через Telegram, чтобы сохранять изменения', 'error');
    return null;
  }

  try {
    const response = await fetch(ORDERS_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'product',
        productId: String(product.id),
        initData,
        ...payload
      })
    });
    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      const messages = {
        manager_only: 'Нет прав менеджера',
        invalid_title: 'Название: от 2 до 120 символов',
        invalid_price: 'Проверьте цену',
        invalid_old_price: 'Проверьте старую цену',
        invalid_cost: 'Проверьте закупочную цену',
        invalid_product: 'Товар не найден',
        invalid_image: 'Фото не подходит — выберите JPG, PNG или WebP',
        image_too_large: 'Фото слишком большое — попробуйте другое',
        invalid_video: 'Видео не подходит — выберите MP4, MOV или WebM'
      };
      showToast(messages[data.error] || 'Не удалось сохранить товар', 'error');
      return null;
    }

    return data;
  } catch (error) {
    showToast('Нет связи с сервером', 'error');
    return null;
  }
}

async function saveProductFromEditCard(button) {
  const card = button.closest('[data-edit-id]');
  if (!card) return;

  const product = products.find(item => String(item.id) === card.dataset.editId);
  if (!product) return;

  const titleInput = card.querySelector('[data-edit-field="title"]');
  const priceInput = card.querySelector('[data-edit-field="price"]');
  const oldPriceInput = card.querySelector('[data-edit-field="oldPrice"]');
  const stockInput = card.querySelector('[data-edit-field="stock"]');
  const costInput = card.querySelector('[data-edit-field="cost"]');
  const descInput = card.querySelector('[data-edit-field="desc"]');
  const categoryInput = card.querySelector('[data-edit-field="category"]');
  const giftInput = card.querySelector('[data-edit-field="gift"]');
  const statusEl = card.querySelector('[data-edit-status]');

  const title = String(titleInput?.value || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const price = Math.round(Number(priceInput?.value));
  const oldPrice = Math.max(0, Math.round(Number(oldPriceInput?.value) || 0));
  const stock = Math.max(0, Math.min(999, Math.round(Number(stockInput?.value) || 0)));
  const cost = Math.max(0, Math.min(1000000, Math.round(Number(costInput?.value) || 0)));
  const desc = String(descInput?.value || '').trim().slice(0, 4000);
  const category = categoryInput && CATEGORY_LABELS[categoryInput.value] ? categoryInput.value : '';
  const gift = giftInput && Object.hasOwn(GIFT_LABELS, giftInput.value) ? giftInput.value : '';
  const images = [...card.querySelectorAll('[data-edit-image] img')]
    .map(img => img.getAttribute('src'))
    .filter(Boolean);

  if (title.length < 2) {
    showToast('Название: минимум 2 символа', 'error');
    titleInput?.focus();
    return;
  }

  if (!Number.isFinite(price) || price <= 0) {
    showToast('Цена должна быть больше нуля', 'error');
    priceInput?.focus();
    return;
  }

  if (oldPrice > 0 && oldPrice <= price) {
    showToast('Старая цена должна быть больше новой', 'error');
    oldPriceInput?.focus();
    return;
  }

  if (!images.length) {
    showToast('Оставьте хотя бы одно фото', 'error');
    return;
  }

  const productId = String(product.id);
  const videoFile = editVideoFiles.get(productId);
  const removeVideo = editVideoRemoved.has(productId);
  const previousStock = Number(product.stock) || 0;

  button.disabled = true;
  button.textContent = 'СОХРАНЯЮ…';
  if (statusEl) statusEl.textContent = '';

  let videoMediaId = '';
  let videoPoster = '';

  if (!removeVideo && videoFile) {
    if (statusEl) statusEl.textContent = 'Загружаем видео…';
    try {
      videoMediaId = await uploadVideoInChunks(videoFile, percent => {
        button.textContent = `ВИДЕО ${percent}%`;
        if (statusEl) statusEl.textContent = `Загружаем видео… ${percent}%`;
      });
      videoPoster = editVideoPosters.get(productId) || '';
    } catch (error) {
      button.disabled = false;
      button.textContent = 'СОХРАНИТЬ';
      const message = /[А-Яа-я]/.test(String(error?.message || ''))
        ? error.message
        : 'Не удалось загрузить видео';
      showToast(message, 'error');
      return;
    }
  }

  const data = await saveProductData(product, {
    title,
    price,
    oldPrice,
    stock,
    cost,
    desc,
    category,
    previousStock,
    images,
    gift,
    ...readColorEditor(card),
    ...(videoMediaId ? { videoMediaId, videoPoster } : {}),
    ...(removeVideo ? { removeVideo: true } : {})
  });

  button.disabled = false;
  button.textContent = 'СОХРАНИТЬ';
  if (!data) return;

  const saved = data.product && typeof data.product === 'object' ? data.product : {};

  product.title = title;
  product.price = price;
  product.oldPrice = oldPrice;
  product.stock = stock;
  product.cost = cost;
  managerCosts[productId] = cost;
  if (category) product.category = category;
  if (desc) {
    product.desc = desc;
    product.descOverridden = true;
  } else {
    delete product.desc;
    delete product.descOverridden;
  }

  product.images = Array.isArray(saved.images) && saved.images.length ? saved.images : images;
  if (removeVideo) {
    product.video = '';
    product.videoPoster = '';
  } else if (videoMediaId) {
    product.video = typeof saved.video === 'string' ? saved.video : product.video;
    product.videoPoster = typeof saved.videoPoster === 'string' ? saved.videoPoster : '';
  }

  if (giftInput) {
    product.gift = typeof saved.gift === 'string' ? saved.gift : gift;
    product.gift_short = typeof saved.gift_short === 'string' ? saved.gift_short : '';
    product.gift_desc = typeof saved.gift_desc === 'string' ? saved.gift_desc : '';
  }

  const editedColors = readColorEditor(card);
  product.colors = Array.isArray(saved.colors) ? getProductColors(saved) : editedColors.colors;
  product.multiColor = typeof saved.multiColor === 'boolean' ? saved.multiColor : editedColors.multiColor;

  // Новые фото теперь лежат в /media — подменяем тяжёлые data URL в превью.
  const imageNodes = card.querySelectorAll('[data-edit-image] img');
  product.images.forEach((src, index) => {
    if (imageNodes[index] && imageNodes[index].getAttribute('src') !== src) {
      imageNodes[index].setAttribute('src', src);
    }
  });

  // Для товаров из мини-приложения правка уже лежит в custom:<id>,
  // поэтому локальное наложение не нужно — иначе оно переживёт перезагрузку.
  if (product.custom) {
    delete productOverrides[productId];
  } else {
    const override = {
      title,
      price,
      oldPrice,
      desc,
      images: product.images,
      gift: product.gift || '',
      gift_short: product.gift_short || '',
      gift_desc: product.gift_desc || '',
      colors: product.colors || [],
      multiColor: Boolean(product.multiColor)
    };

    if (videoMediaId || removeVideo) {
      override.video = product.video || '';
      override.videoPoster = product.videoPoster || '';
    }

    productOverrides[productId] = override;
  }
  stockOverrides[productId] = stock;

  // Черновик видео больше не нужен: в карточке уже сохранённый ролик.
  const preview = editVideoPreviews.get(productId);
  if (preview) URL.revokeObjectURL(preview);
  editVideoFiles.delete(productId);
  editVideoPreviews.delete(productId);
  editVideoPosters.delete(productId);
  editVideoRemoved.delete(productId);
  renderEditVideoBlock(card);

  const cardTitle = card.querySelector('.edit-card-title');
  if (cardTitle) cardTitle.textContent = title;

  const meta = card.querySelector('[data-edit-meta]');
  if (meta) {
    const customNote = product.custom ? ' · добавлен с телефона' : '';
    meta.textContent = `ID ${product.id} · ${CATEGORY_LABELS[product.category] || product.category || ''} · ${stock > 0 ? `в наличии ${stock} шт.` : 'нет в наличии'}${customNote}`;
  }
  if (statusEl) {
    statusEl.textContent = data.notified
      ? `Сохранено · уведомлено ${data.notified}`
      : 'Сохранено';
  }

  // Правка названия/цены/фото товара влияет на комплекты, где он в составе.
  await loadKits();

  renderCatalog();
  renderRecent();
  renderFavorites();
  renderResumeBanner();
  updateUI();
  updateFavoriteUI();
  refreshOpenProductView();
  updateEditPreview(card);

  playSound('success');
  triggerHaptic('success');
  showToast('Товар обновлён', 'success');
}



function renderProductColors(product) {
  const el = document.getElementById('productColors');
  if (!el) return;

  const colors = getProductColors(product);
  if (!colors.length) {
    el.hidden = true;
    el.innerHTML = '';
    return;
  }

  el.hidden = false;
  el.innerHTML = `
    <span class="product-color-label">Цвет:</span>
    <span class="product-color-dots">
      ${colors.map((color, index) => `
        <button type="button" class="product-color-dot ${index === 0 ? 'active' : ''}"
                data-product-color="${index}"
                style="--dot:${escapeHtml(color.hex)}"
                title="${escapeHtml(color.name || color.hex)}"
                aria-label="${escapeHtml(color.name || color.hex)}"></button>`).join('')}
    </span>
    <span class="product-color-name" id="productColorName">${escapeHtml(colors[0].name || '')}</span>`;

  el.querySelectorAll('[data-product-color]').forEach(button => {
    button.addEventListener('click', () => {
      el.querySelectorAll('.product-color-dot').forEach(dot => dot.classList.remove('active'));
      button.classList.add('active');
      const color = colors[Number(button.dataset.productColor)];
      const nameEl = el.querySelector('#productColorName');
      if (nameEl) nameEl.textContent = color?.name || '';
    });
  });
}

function renderProductGift(product) {
  const giftEl = document.getElementById('productGift');
  if (!giftEl) return;

  if (!product.gift_desc) {
    giftEl.hidden = true;
    giftEl.innerHTML = '';
    return;
  }

  const giftImages = Array.isArray(product.gift_images) ? product.gift_images.filter(Boolean) : [];
  const giftText = String(product.gift_desc).replace('🎁', '').trim();

  giftEl.hidden = false;
  giftEl.innerHTML = `
    ${giftImages[0]
      ? `<img src="${giftImages[0]}" alt="Подарок к покупке" loading="lazy" decoding="async"
              onerror="imageFallback(this)">`
      : '<span class="gift-emoji" aria-hidden="true">🎁</span>'}
    <div>
      <div class="gift-title">ПОДАРОК К ПОКУПКЕ</div>
      <div class="gift-text">${escapeHtml(giftText)}</div>
    </div>`;

  const giftImage = giftEl.querySelector('img');
  if (giftImage) {
    giftImage.addEventListener('click', () => openLightbox(giftImage.src, 'Подарок к покупке'));
  }
}

// ============================================================
// КОРЗИНА
// ============================================================

function addToCart(id) {
  const product = products.find(p => Number(p.id) === Number(id));
  if (!product) return false;

  const stock = Number(product.stock) || 0;
  const existing = cart.find(item => Number(item.id) === Number(id));
  const source = findCartSource(id);
  const image = getProductImages(product)[0];

  if (existing) {
    if (stock > 0 && existing.qty >= stock) {
      showNotification({ title: `Максимум ${stock} шт.`, text: 'Больше нет в наличии', image, type: 'error', duration: 2200 });
      playSound('error');
      triggerHaptic('error');
      return false;
    }
    if (stock <= 0 && existing.qty >= 99) {
      showNotification({ title: 'Максимум 99 шт.', text: 'Больше нельзя добавить под заказ', image, type: 'error', duration: 2200 });
      playSound('error');
      triggerHaptic('error');
      return false;
    }
    existing.qty += 1;
  } else {
    cart.push({ ...product, qty: 1 });
  }

  saveCart();
  updateUI();

  flyToCart(source);
  playSound('add');
  triggerHaptic('light');

  const isOrder = stock <= 0;
  showNotification({
    title: isOrder ? 'Добавлено под заказ' : 'Добавлено в корзину',
    text: `${product.title} · ${formatPrice(product.price)}`,
    image,
    type: 'success',
    duration: isOrder ? 3000 : 2600,
    onClick: openCart
  });

  const badge = document.getElementById('navCartCount');
  if (badge) {
    badge.classList.remove('badge-pop');
    void badge.offsetWidth;
    badge.classList.add('badge-pop');
  }

  const cartIcon = document.getElementById('cartIcon');
  if (cartIcon) {
    cartIcon.classList.add('cart-bounce');
    setTimeout(() => cartIcon.classList.remove('cart-bounce'), 500);
  }

  trackEvent('add_to_cart', product.id);

  return true;
}

function updateQty(id, delta) {
  const item = cart.find(x => Number(x.id) === Number(id));
  if (!item) return;

  const product = products.find(p => Number(p.id) === Number(id));
  const stock = product ? Number(product.stock) || 0 : Number(item.stock) || 0;
  const maxQty = stock > 0 ? stock : 99;

  if (delta > 0 && item.qty >= maxQty) {
    showToast(stock > 0 ? `Максимум ${maxQty} шт.` : 'Максимум 99 шт.', 'error');
    return;
  }

  item.qty += delta;
  if (item.qty <= 0) {
    cart = cart.filter(x => Number(x.id) !== Number(id));
  }

  saveCart();
  updateUI();
  playSound('tap');
  triggerHaptic('selection');
}

function getCartTotals() {
  const subtotal = cart.reduce((sum, item) => sum + Number(item.price) * item.qty, 0);
  const hasQtyDiscount = cart.some(item => item.qty >= 2);
  const qtyDiscountPercent = hasQtyDiscount ? 5 : 0;
  const qtyDiscountAmount = Math.round(subtotal * qtyDiscountPercent / 100);
  const promoDiscountAmount = Math.round(subtotal * appliedPromoPercent / 100);
  const total = Math.max(0, subtotal - qtyDiscountAmount - promoDiscountAmount);

  return {
    subtotal,
    hasQtyDiscount,
    qtyDiscountPercent,
    qtyDiscountAmount,
    promoDiscountAmount,
    total
  };
}

function updateCartBadge() {
  const count = cart.reduce((sum, item) => sum + item.qty, 0);

  const badge = document.getElementById('navCartCount');
  if (badge) {
    badge.textContent = count;
    badge.hidden = count === 0;
  }

  const profileCartCount = document.getElementById('profileCartCount');
  if (profileCartCount) {
    profileCartCount.textContent = count > 0
      ? `${count} ${plural(count, 'товар', 'товара', 'товаров')}`
      : 'Пока пусто';
  }

  const profilePromoCount = document.getElementById('profilePromoCount');
  if (profilePromoCount) {
    if (promoUsed) profilePromoCount.textContent = 'Использован';
    else if (appliedPromoPercent > 0) profilePromoCount.textContent = 'Применён';
    else profilePromoCount.textContent = myPromoCode ? '1 активный' : 'Нет активных';
  }
}

function updateUI() {
  updateCartBadge();
  renderCartItems();
  updateOrderBadge();
}

function renderCartItems() {
  const container = document.getElementById('cartItems');
  if (!container) return;

  const totals = getCartTotals();

  if (!cart.length) {
    container.innerHTML = `
      <div class="empty-cart">
        <div class="empty-cart-icon" aria-hidden="true">🛒</div>
        <div class="empty-cart-title">Корзина пуста</div>
        <p class="empty-cart-text">Добавьте товары из каталога — доставка по городу бесплатно.</p>
        <button class="empty-reset" onclick="closeModal('cartModal'); setView('home');">ПЕРЕЙТИ К ПОКУПКАМ</button>
      </div>`;
    hasShownQtyDiscountToast = false;
  } else {
    container.innerHTML = cart.map(item => {
      const product = products.find(p => Number(p.id) === Number(item.id));
      const stock = product ? Number(product.stock) || 0 : Number(item.stock) || 0;
      const maxQty = stock > 0 ? stock : 99;
      const images = getProductImages(item);
      const giftText = item.gift_desc ? String(item.gift_desc).replace('🎁', '').trim() : '';

      return `
        <div class="cart-item">
          <img src="${images[0]}" alt="${escapeHtml(item.title)}" width="820" height="820" loading="lazy" decoding="async"
               onerror="imageFallback(this)">
          <div class="cart-item-info">
            <div class="cart-item-title">
              ${escapeHtml(item.title)}
              ${stock <= 0 ? '<span class="cart-item-preorder">(под заказ)</span>' : ''}
            </div>
            <div class="cart-item-price-row">
              <span class="cart-item-price">${formatPrice(item.price)}</span>
              <span class="cart-item-line-total">${formatPrice(Number(item.price) * Number(item.qty))}</span>
            </div>
            ${giftText ? `<div class="cart-item-gift">🎁 Подарок: ${escapeHtml(giftText)}</div>` : ''}
            <div class="cart-item-controls">
              <button class="qty-btn" onclick="updateQty(${item.id}, -1)" aria-label="Уменьшить количество">−</button>
              <span class="qty-value">${item.qty}</span>
              <button class="qty-btn" onclick="updateQty(${item.id}, 1)" ${item.qty >= maxQty ? 'disabled' : ''} aria-label="Увеличить количество">+</button>
            </div>
          </div>
        </div>`;
    }).join('');

    if (totals.hasQtyDiscount && !hasShownQtyDiscountToast) {
      showToast('🔥 Скидка 5% за 2+ шт. применена!', 'success');
      hasShownQtyDiscountToast = true;
    }
  }

  const setText = (id, value) => {
    const el = document.getElementById(id);
    if (el) el.textContent = value;
  };

  setText('subtotal', formatPrice(totals.subtotal));
  setText('delivery', 'БЕСПЛАТНО');
  setText('totalPrice', formatPrice(totals.total));

  const cartCount = cart.reduce((sum, item) => sum + item.qty, 0);
  const headerCount = document.getElementById('cartHeaderCount');
  if (headerCount) {
    headerCount.textContent = cart.length
      ? `${cartCount} ${plural(cartCount, 'товар', 'товара', 'товаров')} · ${formatPrice(totals.total)}`
      : 'Пока пусто';
  }

  const promoRow = document.getElementById('promoDiscountRow');
  const promoApplyRow = document.getElementById('promoApplyRow');
  const promoAmount = document.getElementById('promoDiscountAmount');
  const promoApplied = appliedPromoPercent > 0 && totals.subtotal > 0;

  if (promoRow) promoRow.style.display = promoApplied ? 'flex' : 'none';
  if (promoApplyRow) promoApplyRow.style.display = promoApplied ? 'none' : 'flex';
  if (promoAmount) promoAmount.textContent = `-${formatPrice(totals.promoDiscountAmount)}`;

  const qtyRow = document.getElementById('qtyDiscountRow');
  const qtyHint = document.getElementById('qtyDiscountHint');
  const qtyAmount = document.getElementById('qtyDiscountAmount');

  if (totals.hasQtyDiscount) {
    if (qtyRow) qtyRow.style.display = 'flex';
    if (qtyHint) qtyHint.style.display = 'none';
    if (qtyAmount) qtyAmount.textContent = `-${formatPrice(totals.qtyDiscountAmount)}`;
  } else {
    if (qtyRow) qtyRow.style.display = 'none';
    if (qtyHint) qtyHint.style.display = cart.length ? 'block' : 'none';
  }

  const checkoutBtn = document.getElementById('checkoutBtn');
  const clearCartBtn = document.getElementById('clearCartBtn');
  if (checkoutBtn) checkoutBtn.disabled = cart.length === 0;
  if (clearCartBtn) clearCartBtn.disabled = cart.length === 0;

  const pendingOrder = orders.find(order => !isTestOrder(order) && normalizeOrderStatus(order.status) === 'created');
  const pendingHint = document.getElementById('pendingOrderHint');
  const pendingId = document.getElementById('pendingOrderId');
  if (pendingHint) pendingHint.hidden = !pendingOrder;
  if (pendingOrder && pendingId) pendingId.textContent = pendingOrder.id;
}

function clearCart() {
  if (!cart.length) {
    showToast('Корзина уже пуста', 'error');
    return;
  }

  const count = cart.reduce((sum, item) => sum + item.qty, 0);

  openConfirm({
    title: 'Очистить корзину?',
    text: `Из корзины будут удалены все товары (${count} ${plural(count, 'штука', 'штуки', 'штук')}). Это действие нельзя отменить.`,
    confirmText: 'ОЧИСТИТЬ',
    onConfirm: () => {
      cart = [];
      hasShownQtyDiscountToast = false;
      saveCart();
      updateUI();
      showToast('Корзина очищена');
      triggerHaptic('medium');
    }
  });
}

function orderMatchesCart(order) {
  if (!order || !Array.isArray(order.items) || order.items.length !== cart.length) return false;

  return cart.every(item => {
    const line = order.items.find(entry => Number(entry.id) === Number(item.id));
    return Boolean(line)
      && Number(line.qty) === Number(item.qty)
      && Number(line.price) === Number(item.price);
  });
}

function getCheckoutCustomer() {
  return safeLoadJson('pf_customer', {});
}

function renderCheckoutSummary() {
  const summary = document.getElementById('checkoutSummary');
  if (!summary) return;

  const totals = getCartTotals();
  const count = cart.reduce((sum, item) => sum + Number(item.qty || 0), 0);
  const discount = (totals.qtyDiscountAmount || 0) + (totals.promoDiscountAmount || 0);
  const method = document.querySelector('input[name="delivery"]:checked')?.value || 'pickup';

  const deliveryNote = method === 'pickup'
    ? 'Самовывоз бесплатно · Павловский тракт, 307к3'
    : method === 'city'
      ? 'Доставка по Барнаулу бесплатно'
      : 'Доставку по России подтвердит менеджер';

  summary.innerHTML = `
    <div class="checkout-summary-line">
      <span>${count} ${plural(count, 'товар', 'товара', 'товаров')}</span>
      <strong>${formatPrice(totals.total)}</strong>
    </div>
    <div class="checkout-summary-note">
      ${discount > 0 ? `Скидки: −${formatPrice(discount)} · ` : ''}${deliveryNote}
    </div>`;
}

function updateCheckoutAddressField() {
  const field = document.getElementById('checkoutAddressField');
  const address = document.getElementById('checkoutAddress');
  if (!field || !address) return;

  const method = document.querySelector('input[name="delivery"]:checked')?.value || 'pickup';
  field.hidden = method === 'pickup';
  address.required = method === 'russia';
  address.placeholder = method === 'city'
    ? 'Адрес в Барнауле (можно уточнить в чате)'
    : 'Город, улица, дом, квартира или пункт выдачи';
}

function clearCheckoutError() {
  const error = document.getElementById('checkoutError');
  if (error) {
    error.hidden = true;
    error.textContent = '';
  }
}

function showCheckoutError(message, field) {
  const error = document.getElementById('checkoutError');
  if (error) {
    error.textContent = message;
    error.hidden = false;
  }

  [document.getElementById('checkoutName'), document.getElementById('checkoutPhone'), document.getElementById('checkoutAddress')]
    .forEach(el => el?.classList.remove('invalid'));

  if (field) {
    field.classList.add('invalid');
    field.focus();
    triggerHaptic('error');
  }
  playSound('error');
}

function formatPhoneInput(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits[0] === '8') digits = `7${digits.slice(1)}`;
  if (digits[0] !== '7') digits = `7${digits}`;
  digits = digits.slice(0, 11);

  const rest = digits.slice(1);
  let result = '+7';
  if (rest.length) result += ` (${rest.slice(0, 3)}`;
  if (rest.length >= 3) result += ')';
  if (rest.length > 3) result += ` ${rest.slice(3, 6)}`;
  if (rest.length > 6) result += `-${rest.slice(6, 8)}`;
  if (rest.length > 8) result += `-${rest.slice(8, 10)}`;
  return result;
}

function prefillCheckoutForm() {
  const saved = getCheckoutCustomer();
  const name = document.getElementById('checkoutName');
  const phone = document.getElementById('checkoutPhone');
  const address = document.getElementById('checkoutAddress');
  const comment = document.getElementById('checkoutComment');

  if (name && !name.value) name.value = saved.name || currentUser?.first_name || '';
  if (phone && !phone.value) phone.value = formatPhoneInput(saved.phone || '');
  if (address && !address.value) address.value = saved.address || '';
  if (comment) comment.value = '';

  const method = ['city', 'russia'].includes(saved.delivery) ? saved.delivery : 'pickup';
  const radio = document.querySelector(`input[name="delivery"][value="${method}"]`);
  if (radio) radio.checked = true;

  updateCheckoutAddressField();
  clearCheckoutError();
  [name, phone, address].forEach(el => el?.classList.remove('invalid'));
  renderCheckoutQuick();
}

function maskPhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  if (digits.length < 4) return String(value || '');

  const normalized = digits[0] === '8' ? `7${digits.slice(1)}` : (digits[0] === '7' ? digits : `7${digits}`);
  const code = normalized.slice(1, 4);
  const tail = normalized.slice(-2);
  return `+7 ${code} ···-${tail}`;
}

function renderCheckoutQuick() {
  const button = document.getElementById('checkoutQuick');
  const subtitle = document.getElementById('checkoutQuickSub');
  if (!button) return;

  const saved = getCheckoutCustomer();
  const digits = String(saved.phone || '').replace(/\D/g, '');
  const hasOrder = orders.some(order => !isTestOrder(order));
  const show = Boolean(saved.name && digits.length >= 10 && hasOrder && cart.length);

  button.hidden = !show;
  if (!show) return;

  const method = ['city', 'russia'].includes(saved.delivery) ? saved.delivery : 'pickup';
  const labels = {
    pickup: 'самовывоз',
    city: 'доставка по Барнаулу',
    russia: 'отправка по России'
  };

  if (subtitle) {
    subtitle.textContent = `${String(saved.name).trim()} · ${maskPhone(saved.phone)} · ${labels[method]}`;
  }
}

function applyQuickCheckout() {
  const saved = getCheckoutCustomer();
  const name = document.getElementById('checkoutName');
  const phone = document.getElementById('checkoutPhone');
  const address = document.getElementById('checkoutAddress');

  if (name) name.value = saved.name || currentUser?.first_name || '';
  if (phone) phone.value = formatPhoneInput(saved.phone || '');
  if (address) address.value = saved.address || '';

  const method = ['city', 'russia'].includes(saved.delivery) ? saved.delivery : 'pickup';
  const radio = document.querySelector(`input[name="delivery"][value="${method}"]`);
  if (radio) radio.checked = true;

  updateCheckoutAddressField();
  renderCheckoutSummary();
  clearCheckoutError();

  const submit = document.querySelector('.checkout-submit');
  if (submit) {
    submit.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'center' });
    submit.classList.remove('checkout-submit--pulse');
    void submit.offsetWidth;
    submit.classList.add('checkout-submit--pulse');
    setTimeout(() => submit.classList.remove('checkout-submit--pulse'), 900);
  }

  playSound('tap');
  triggerHaptic('selection');
}

function openCheckout() {
  if (!cart.length) {
    showToast('Корзина пуста', 'error');
    return;
  }

  renderCheckoutSummary();
  prefillCheckoutForm();
  updateStoreStatus();
  saveCartSnapshot();

  trackEvent('checkout_start');

  closeModal('cartModal');
  openModal('checkoutModal');

  playSound('tap');
  triggerHaptic('selection');

  setTimeout(() => document.getElementById('checkoutName')?.focus(), 160);
}

function submitCheckout(event) {
  event?.preventDefault();

  if (!cart.length) {
    closeModal('checkoutModal');
    showToast('Корзина пуста', 'error');
    return;
  }

  const nameEl = document.getElementById('checkoutName');
  const phoneEl = document.getElementById('checkoutPhone');
  const addressEl = document.getElementById('checkoutAddress');
  const commentEl = document.getElementById('checkoutComment');

  const name = String(nameEl?.value || '').trim();
  const phone = String(phoneEl?.value || '').trim();
  const phoneDigits = phone.replace(/\D/g, '');
  const method = document.querySelector('input[name="delivery"]:checked')?.value || 'pickup';
  const address = String(addressEl?.value || '').trim();
  const comment = String(commentEl?.value || '').trim();

  if (name.length < 2) {
    showCheckoutError('Укажите имя — так менеджеру будет проще к вам обратиться.', nameEl);
    return;
  }

  if (phoneDigits.length < 10 || phoneDigits.length > 15) {
    showCheckoutError('Проверьте телефон: нужно от 10 до 15 цифр.', phoneEl);
    return;
  }

  if (method === 'russia' && address.length < 5) {
    showCheckoutError('Для отправки по России укажите город и адрес или пункт выдачи.', addressEl);
    return;
  }

  clearCheckoutError();

  const customer = { name, phone, delivery: method, address, comment };

  try {
    localStorage.setItem('pf_customer', JSON.stringify({
      name,
      phone,
      delivery: method,
      address,
      updatedAt: new Date().toISOString()
    }));
  } catch (error) {
    // данные просто не сохранятся для следующего раза
  }

  closeModal('checkoutModal');
  checkout(customer);
}

function checkout(customer = null) {
  if (!cart.length) {
    showToast('Корзина пуста', 'error');
    return false;
  }

  const totals = getCartTotals();
  const items = cart.map(item => ({ ...item }));

  // Если такой же заказ уже ждёт подтверждения — не плодим дубли.
  let order = orders.find(entry => !isTestOrder(entry) && normalizeOrderStatus(entry.status) === 'created' && orderMatchesCart(entry));

  if (!order) {
    // Старые неотправленные черновики помечаем отменёнными, а не удаляем:
    // так история остаётся честной, а промокод не применяется дважды.
    const superseded = orders.filter(entry => !isTestOrder(entry) && normalizeOrderStatus(entry.status) === 'created');
    if (superseded.length) {
      const now = new Date().toISOString();
      orders = orders.map(entry => {
        if (isTestOrder(entry) || normalizeOrderStatus(entry.status) !== 'created') return entry;
        return {
          ...entry,
          status: 'canceled',
          updatedAt: now,
          cancelNote: 'Заменён новым заказом'
        };
      });
      superseded.forEach(entry => syncOrderStatus({ ...entry, status: 'canceled' }));
    }

    order = createOrderRecord(totals, items, customer);
    order.message = buildOrderMessage(order);
    orders.unshift(order);
  } else if (customer) {
    // Повторное оформление того же состава: обновляем контакты и способ получения.
    order.customer = {
      name: String(customer.name || '').trim(),
      phone: String(customer.phone || '').trim()
    };
    order.delivery = {
      method: ['pickup', 'city', 'russia'].includes(customer.delivery) ? customer.delivery : 'pickup',
      address: String(customer.address || '').trim(),
      comment: String(customer.comment || '').trim()
    };
    order.updatedAt = new Date().toISOString();
    order.message = buildOrderMessage(order);
  }

  saveOrders();
  syncOrder(order);
  updateOrderBadge();
  renderOrders();
  renderCartItems();

  openTelegramLink(orderTelegramUrl(order));

  playSound('tap');
  triggerHaptic('medium');

  showNotification({
    title: 'Подтвердите отправку',
    text: `${order.id} · ${formatPrice(order.total)}`,
    type: 'order',
    duration: 4200,
    onClick: openOrders
  });

  // Заказ не считается отправленным, пока пользователь не подтвердит это
  setTimeout(() => askOrderConfirmation(order.id), 600);
  return true;
}

// ============================================================
// ИНФО-МОДАЛКА
// ============================================================

function openInfoModal(type) {
  const modal = document.getElementById('infoModal');
  const body = document.getElementById('infoModalBody');
  if (!modal || !body) return;

  playSound('tap');
  triggerHaptic('selection');

  if (type === 'delivery') {
    body.innerHTML = `
      <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" stroke-width="2" style="margin-bottom:16px;" aria-hidden="true"><rect x="1" y="3" width="15" height="13"></rect><polygon points="16 8 20 8 23 11 23 16 16 16 16 8"></polygon><circle cx="5.5" cy="18.5" r="2.5"></circle><circle cx="18.5" cy="18.5" r="2.5"></circle></svg>
      <div class="info-title">Доставка</div>
      <div class="info-text">
        Отправляем заказы в день оплаты.<br><br>
        <b>СДЭК:</b> 2–5 дней по РФ.<br>
        <b>Почта России:</b> 3–7 дней по РФ.<br>
        <b>Boxberry:</b> 2–4 дня по РФ.<br><br>
        По городу Барнаул доставка <b>БЕСПЛАТНО</b>.<br><br>
        <b>Самовывоз:</b> Барнаул, Павловский тракт, 307к3.
      </div>
      <button class="info-btn" onclick="closeModal('infoModal')">ПОНЯТНО</button>
    `;
  } else if (type === 'promo') {
    if (promoUsed) {
      body.innerHTML = `
        <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="var(--danger)" stroke-width="2" style="margin-bottom:16px;" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><line x1="15" y1="9" x2="9" y2="15"></line><line x1="9" y1="9" x2="15" y2="15"></line></svg>
        <div class="info-title" style="color: var(--danger)">Уже использован</div>
        <div class="info-text">Вы уже применили свой промокод на первый заказ.</div>
        <button class="info-btn" onclick="closeModal('infoModal')">ЗАКРЫТЬ</button>
      `;
      openModal(modal);
      return;
    }

    body.innerHTML = `
      <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" stroke-width="2" style="margin-bottom:16px;" aria-hidden="true"><path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"></path><line x1="4" y1="22" x2="4" y2="15"></line></svg>
      <div class="info-title">Скидка 5%</div>
      <div class="info-text">Скидка действует на первый заказ. Введите код в корзине перед оформлением.</div>
      <button class="info-btn" id="getPromoBtn">ПОЛУЧИТЬ ПРОМОКОД</button>
      <div id="promoResult" style="margin-top: 20px; font-size: 24px; font-weight: 900; color: var(--accent); letter-spacing: 2px; cursor: pointer;" title="Нажмите, чтобы скопировать" role="button" tabindex="0"></div>
      <div class="promo-copy-hint" id="promoCopyHint" hidden>Нажмите на код, чтобы скопировать</div>
    `;

    const btn = document.getElementById('getPromoBtn');
    const result = document.getElementById('promoResult');
    const hint = document.getElementById('promoCopyHint');

    const reveal = () => {
      result.textContent = myPromoCode;
      btn.style.display = 'none';
      if (hint) hint.hidden = false;
      result.onclick = () => copyPromoCode(myPromoCode);
      result.onkeydown = event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          copyPromoCode(myPromoCode);
        }
      };
    };

    if (btn) btn.onclick = reveal;
  } else if (type === 'gifts') {
    body.innerHTML = `
      <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" stroke-width="2" style="margin-bottom:16px;" aria-hidden="true"><polyline points="20 12 20 22 4 22 4 12"></polyline><rect x="2" y="7" width="20" height="5"></rect><line x1="12" y1="22" x2="12" y2="7"></line><path d="M12 7H7.5a2.5 2.5 0 0 1 0-5C11 2 12 7 12 7z"></path><path d="M12 7h4.5a2.5 2.5 0 0 0 0-5C13 2 12 7 12 7z"></path></svg>
      <div class="info-title">Подарки</div>
      <div class="info-text">
        При покупке наушников — <b>кабель 60W</b> в подарок.<br><br>
        При покупке часов — <b>ремешок Milanese</b> в подарок.<br><br>
        Подарок добавляется к заказу автоматически.
      </div>
      <button class="info-btn" onclick="closeModal('infoModal')">МНЕ НРАВИТСЯ!</button>
    `;
  } else if (type === 'install') {
    body.innerHTML = `
      <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" stroke-width="2" style="margin-bottom:16px;" aria-hidden="true"><rect x="5" y="2" width="14" height="20" rx="2"></rect><line x1="12" y1="18" x2="12.01" y2="18"></line></svg>
      <div class="info-title">Установить PF Store</div>
      <div class="info-text">
        <b>Android / Chrome:</b> меню ⋮ → «Установить приложение» или «Добавить на главный экран».<br><br>
        <b>iPhone / Safari:</b> кнопка «Поделиться» → «На экран “Домой”».<br><br>
        После установки магазин открывается с главного экрана как обычное приложение.
      </div>
      <button class="info-btn" onclick="closeModal('infoModal')">ПОНЯТНО</button>
    `;
  }

  openModal(modal);
}

// ============================================================
// SEO: ДИНАМИЧЕСКИЕ МЕТА-ТЕГИ
// ============================================================

const DEFAULT_SEO = {
  title: 'PF Store — электроника с проверкой перед покупкой',
  description: 'PF Store — часы, наушники, очки и аксессуары. Гарантия 14 дней, проверка товара перед покупкой, бесплатная доставка по Барнаулу и отправка по всей России.',
  image: './images/og-cover.jpg'
};

function absoluteUrl(path) {
  try {
    return new URL(path, location.href).href;
  } catch (error) {
    return path;
  }
}

function setMeta(id, value) {
  const el = document.getElementById(id);
  if (el) el.setAttribute('content', value);
}

function getProductSeoDescription(product) {
  const raw = String(product.desc || product.gift_desc || '').replace(/\s+/g, ' ').trim();
  if (raw) return raw.slice(0, 155);

  return `${product.title} — ${formatPrice(product.price)} в PF Store. Проверка при получении, гарантия 14 дней, самовывоз в Барнауле и отправка по России.`;
}

function updateProductSeo(product) {
  if (!product) return;

  const title = `${product.title} — купить в PF Store, Барнаул`;
  const description = getProductSeoDescription(product);
  const images = getProductImages(product);
  const image = absoluteUrl(images[0]);
  const url = `${location.origin}${location.pathname}?product=${product.id}`;

  document.title = title;
  setMeta('metaDescription', description);
  setMeta('ogTitle', title);
  setMeta('ogDescription', description);
  setMeta('ogImage', image);
  setMeta('ogUrl', url);
  setMeta('twitterTitle', title);
  setMeta('twitterDescription', description);
  setMeta('twitterImage', image);

  const canonical = document.getElementById('canonicalLink');
  if (canonical) canonical.setAttribute('href', url);

  const stock = Number(product.stock) || 0;
  const data = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: product.title,
    image: images.map(absoluteUrl),
    description,
    sku: String(product.id),
    brand: { '@type': 'Brand', name: 'PF Store' },
    offers: {
      '@type': 'Offer',
      url,
      priceCurrency: 'RUB',
      price: Number(product.price) || 0,
      itemCondition: 'https://schema.org/NewCondition',
      availability: stock > 0 ? 'https://schema.org/InStock' : 'https://schema.org/PreOrder',
      seller: { '@type': 'Organization', name: 'PF Store' }
    }
  };

  let script = document.getElementById('productJsonLd');
  if (!script) {
    script = document.createElement('script');
    script.type = 'application/ld+json';
    script.id = 'productJsonLd';
    document.head.appendChild(script);
  }
  script.textContent = JSON.stringify(data);
}

function resetProductSeo() {
  document.title = DEFAULT_SEO.title;
  setMeta('metaDescription', DEFAULT_SEO.description);
  setMeta('ogTitle', DEFAULT_SEO.title);
  setMeta('ogDescription', DEFAULT_SEO.description);
  setMeta('ogImage', absoluteUrl(DEFAULT_SEO.image));
  setMeta('ogUrl', absoluteUrl('./'));
  setMeta('twitterTitle', DEFAULT_SEO.title);
  setMeta('twitterDescription', DEFAULT_SEO.description);
  setMeta('twitterImage', absoluteUrl(DEFAULT_SEO.image));

  const canonical = document.getElementById('canonicalLink');
  if (canonical) canonical.setAttribute('href', absoluteUrl('./'));

  document.getElementById('productJsonLd')?.remove();
}

// ============================================================
// PWA
// ============================================================

function updateInstallButton() {
  const btn = document.getElementById('profileInstallBtn');
  if (!btn) return;

  const standalone = window.matchMedia('(display-mode: standalone)').matches
    || navigator.standalone === true;
  const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const inTelegram = isTelegramEnvironment();

  btn.hidden = standalone || inTelegram || (!installPromptEvent && !isIos);
}

function initPwa() {
  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    installPromptEvent = event;
    updateInstallButton();
  });

  window.addEventListener('appinstalled', () => {
    installPromptEvent = null;
    updateInstallButton();
    showToast('PF Store установлен на главный экран', 'success');
  });

  updateInstallButton();

  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    const hadController = Boolean(navigator.serviceWorker.controller);
    let reloadingForUpdate = false;

    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloadingForUpdate) return;
      reloadingForUpdate = true;
      location.reload();
    });

    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' })
        .then(registration => {
          const checkForUpdate = () => registration.update().catch(() => {});
          checkForUpdate();
          document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') checkForUpdate();
          });
        })
        .catch(error => {
          console.warn('Service worker не зарегистрирован:', error);
        });
    });
  }
}

async function promptInstall() {
  if (!installPromptEvent) {
    openInfoModal('install');
    return;
  }

  const event = installPromptEvent;
  installPromptEvent = null;
  updateInstallButton();

  try {
    await event.prompt();
    const choice = await event.userChoice;
    if (choice?.outcome === 'accepted') {
      showToast('Спасибо! Приложение установлено', 'success');
    }
  } catch (error) {
    openInfoModal('install');
  }
}

// ============================================================
// ВИДЫ
// ============================================================

function openSidebar() {
  const sidebar = document.getElementById('appSidebar');
  if (!sidebar || sidebar.classList.contains('open')) return;
  sidebar.classList.add('open');
  sidebar.setAttribute('aria-hidden', 'false');
  document.body.classList.add('sidebar-open');
  document.getElementById('menuToggleBtn')?.setAttribute('aria-expanded', 'true');
  updateBackButton();
  requestAnimationFrame(() => {
    document.getElementById('sidebarClose')?.focus({ preventScroll: true });
  });
}

function closeSidebar() {
  const sidebar = document.getElementById('appSidebar');
  if (!sidebar || !sidebar.classList.contains('open')) return;
  const focusInside = sidebar.contains(document.activeElement);
  sidebar.classList.remove('open');
  sidebar.setAttribute('aria-hidden', 'true');
  document.body.classList.remove('sidebar-open');
  const toggle = document.getElementById('menuToggleBtn');
  if (toggle) toggle.setAttribute('aria-expanded', 'false');
  updateBackButton();
  if (focusInside) toggle?.focus({ preventScroll: true });
}

function initSidebar() {
  document.getElementById('menuToggleBtn')?.addEventListener('click', () => {
    openSidebar();
    playSound('tap');
    triggerHaptic('selection');
  });
  document.getElementById('pfOpenSidebarBtn')?.addEventListener('click', () => {
    openSidebar();
    playSound('tap');
    triggerHaptic('selection');
  });
  document.getElementById('sidebarClose')?.addEventListener('click', closeSidebar);
  document.getElementById('sidebarOverlay')?.addEventListener('click', closeSidebar);
}

function setView(view) {
  if (view === 'edit' && !isManager) return;
  if (isManager && ['favorites', 'about'].includes(view)) return;
  if (!['home', 'about', 'profile', 'favorites', 'edit'].includes(view)) return;

  closeSidebar();
  currentView = view;
  playSound('tap');
  triggerHaptic('selection');

  const viewHome = document.getElementById('view-home');
  const viewProfile = document.getElementById('view-profile');
  const viewAbout = document.getElementById('view-about');
  const viewFavorites = document.getElementById('view-favorites');
  const viewEdit = document.getElementById('view-edit');
  const searchWrap = document.getElementById('searchWrapper');
  const categories = document.getElementById('categories');
  const controls = document.querySelector('.controls');
  const header = document.getElementById('mainHeader');

  const views = {
    home: viewHome,
    about: viewAbout,
    profile: viewProfile,
    favorites: viewFavorites,
    edit: viewEdit
  };
  Object.entries(views).forEach(([name, el]) => {
    if (el) el.style.display = name === view ? 'block' : 'none';
  });

  if (searchWrap) searchWrap.style.display = view === 'home' ? 'block' : 'none';
  if (categories) categories.style.display = view === 'home' ? 'flex' : 'none';
  if (controls) controls.style.display = view === 'home' ? 'flex' : 'none';

  const navMap = {
    home: 'navHome',
    about: 'navAboutTab',
    profile: 'navProfileTab',
    favorites: 'navFavoritesTab',
    edit: 'navEditTab'
  };

  ['navHome', 'navCartTab', 'navAboutTab', 'navProfileTab', 'navFavoritesTab', 'navEditTab'].forEach(id => {
    document.getElementById(id)?.classList.remove('active');
  });
  document.getElementById(navMap[view])?.classList.add('active');
  if (view !== 'edit') {
    document.querySelectorAll('[data-pf-tab]').forEach(btn => btn.classList.remove('active'));
  }

  if (header) header.classList.remove('hidden');

  if (view === 'favorites') renderFavorites();
  if (view === 'edit') {
    setPfTab(managerPanelTab);
  }
  if (view === 'home') renderResumeBanner();
  if (view === 'home' && productsLoaded) renderCatalog();
  renderRecent();

  window.scrollTo(0, 0);
  syncHeaderHeight();
  requestAnimationFrame(syncHeaderHeight);
  updateScrollProgress();
}

function syncHeaderHeight() {
  const header = document.getElementById('mainHeader');
  if (!header) return;
  document.documentElement.style.setProperty('--header-h', `${header.offsetHeight}px`);
}

// ============================================================
// СОБЫТИЯ
// ============================================================

function bindEvents() {
  initSidebar();
  initPfTabs();

  // Звук
  document.getElementById('soundToggle')?.addEventListener('click', toggleSound);

  // Навигация в боковой панели
  document.getElementById('navHome')?.addEventListener('click', () => {
    closeSidebar();
    setView('home');
  });
  document.getElementById('navEditTab')?.addEventListener('click', () => {
    closeSidebar();
    setView('edit');
  });
  document.getElementById('navAboutTab')?.addEventListener('click', () => {
    closeSidebar();
    setView('about');
  });
  document.getElementById('navProfileTab')?.addEventListener('click', () => {
    closeSidebar();
    setView('profile');
  });
  document.getElementById('navFavoritesTab')?.addEventListener('click', () => {
    closeSidebar();
    openFavorites();
  });
  document.getElementById('navCartTab')?.addEventListener('click', () => {
    closeSidebar();
    openCart();
  });

  // «О нас» → категория в каталоге
  document.querySelectorAll('[data-about-cat]').forEach(btn => {
    btn.addEventListener('click', () => {
      const category = btn.dataset.aboutCat;
      if (!category) return;
      setView('home');
      currentCategory = 'all';
      selectCategory(category);
      document.getElementById('catalog')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });

  // «О нас» → кликабельные шаги покупки
  document.querySelectorAll('[data-about-step]').forEach(btn => {
    btn.addEventListener('click', () => handleAboutStep(btn.dataset.aboutStep));
  });

  // Избранное → оформить всё
  document.getElementById('favoritesBuyBtn')?.addEventListener('click', checkoutAllFavorites);

  // Статус магазина: заказ можно оставить в любое время
  document.getElementById('storeStatusAction')?.addEventListener('click', () => {
    if (cart.length) {
      openCart();
      return;
    }

    const text = isStoreOpen()
      ? 'Здравствуйте! Хочу оставить заказ. Подскажите, что есть в наличии.'
      : `Здравствуйте! Хочу оставить заказ. Магазин закрыт — прошу принять его в работу с ${STORE_OPEN_HOUR}:00.`;
    openTelegramLink(`https://t.me/${TELEGRAM_USERNAME}?text=${encodeURIComponent(text)}`);
    playSound('tap');
    triggerHaptic('selection');
  });

  // Профиль
  document.getElementById('myPromoBtn')?.addEventListener('click', () => openInfoModal('promo'));

  document.querySelectorAll('.profile-item[role="button"]').forEach(item => {
    item.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        item.click();
      }
    });
  });

  const telegramLine = document.getElementById('profileTelegramLine');
  telegramLine?.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      telegramLine.click();
    }
  });
  document.getElementById('profileOrdersBtn')?.addEventListener('click', openOrders);
  document.getElementById('profileCartBtn')?.addEventListener('click', openCart);
  document.getElementById('profileFavoritesBtn')?.addEventListener('click', openFavorites);
  document.getElementById('profileTelegramLine')?.addEventListener('click', () => {
    if (currentUser) return;
    if (TELEGRAM_BOT_USERNAME) {
      openTelegramLink(`https://t.me/${TELEGRAM_BOT_USERNAME}?startapp`);
      return;
    }
    showToast('Имя и аватар — только в мини-приложении Telegram', 'error');
  });
  document.getElementById('profileManagerBtn')?.addEventListener('click', () => {
    const url = `https://t.me/${TELEGRAM_USERNAME}`;
    if (tg?.openTelegramLink) tg.openTelegramLink(url);
    else window.open(url, '_blank', 'noopener');
  });

  // Режим менеджера: сохранение, добавление и удаление товара
  document.getElementById('editList')?.addEventListener('click', event => {
    const saveButton = event.target.closest('[data-edit-save]');
    if (saveButton) {
      saveProductFromEditCard(saveButton);
      return;
    }

    const createButton = event.target.closest('[data-create-save]');
    if (createButton) {
      createProductFromForm(createButton);
      return;
    }

    // Комплекты: сохранить правку карточки или создать новый.
    const kitSaveButton = event.target.closest('[data-kit-save]');
    if (kitSaveButton) {
      saveKitFromEditCard(kitSaveButton);
      return;
    }

    const kitCreateButton = event.target.closest('[data-kit-create-save]');
    if (kitCreateButton) {
      createKitFromForm(kitCreateButton);
      return;
    }

    const kitDuplicateButton = event.target.closest('[data-kit-duplicate]');
    if (kitDuplicateButton) {
      cloneKitToCreateForm(kitDuplicateButton);
      return;
    }

    const kitDeleteButton = event.target.closest('[data-kit-delete]');
    if (kitDeleteButton) {
      const card = kitDeleteButton.closest('[data-kit-id]');
      const kit = kits.find(item => String(item.id) === String(card?.dataset.kitId || ''));
      if (!kit) return;

      openConfirm({
        title: 'Удалить комплект?',
        text: `«${kit.title}» исчезнет из каталога. Товары в его составе останутся на месте.`,
        confirmText: 'УДАЛИТЬ',
        onConfirm: () => deleteKit(kitDeleteButton)
      });
      return;
    }

    const kitAddComponent = event.target.closest('[data-kit-add-component]');
    if (kitAddComponent) {
      addKitComponent(kitAddComponent.closest('[data-kit-create], [data-kit-id]'));
      return;
    }

    const kitRemoveComponent = event.target.closest('[data-kit-component-remove]');
    if (kitRemoveComponent) {
      const scope = kitRemoveComponent.closest('[data-kit-create], [data-kit-id]');
      kitRemoveComponent.closest('[data-kit-component-row]')?.remove();
      if (scope) renderKitAutoPhotos(scope);
      return;
    }

    const kitRemoveImage = event.target.closest('[data-kit-image-remove]');
    if (kitRemoveImage) {
      const scope = kitRemoveImage.closest('[data-kit-create], [data-kit-id]');
      kitRemoveImage.closest('[data-kit-image]')?.remove();
      const addLabel = scope?.querySelector('[data-kit-cover-add]');
      if (addLabel) addLabel.hidden = false;
      if (scope) renderKitAutoPhotos(scope);
      return;
    }

    const removePhoto = event.target.closest('[data-create-photo-remove]');
    if (removePhoto) {
      pendingProductPhotos.splice(Number(removePhoto.dataset.createPhotoRemove), 1);
      renderPendingPhotos();
      return;
    }

    const removeVideo = event.target.closest('[data-create-video-remove]');
    if (removeVideo) {
      resetPendingVideo();
      return;
    }

    const colorAdd = event.target.closest('[data-color-add]');
    if (colorAdd) {
      addColorRow(colorAdd.closest('[data-colors-editor]'));
      return;
    }

    const colorRemove = event.target.closest('[data-color-remove]');
    if (colorRemove) {
      colorRemove.closest('[data-color-row]')?.remove();
      return;
    }

    const removeEditPhoto = event.target.closest('[data-edit-image-remove]');
    if (removeEditPhoto) {
      removeEditPhoto.closest('[data-edit-image]')?.remove();
      return;
    }

    const removeEditVideo = event.target.closest('[data-edit-video-remove]');
    if (removeEditVideo) {
      const card = removeEditVideo.closest('[data-edit-id]');
      const productId = card?.dataset.editId;
      if (!card || !productId) return;

      const preview = editVideoPreviews.get(productId);
      if (preview) URL.revokeObjectURL(preview);
      editVideoFiles.delete(productId);
      editVideoPreviews.delete(productId);
      editVideoPosters.delete(productId);
      editVideoRemoved.add(productId);
      renderEditVideoBlock(card);
      return;
    }

    const deleteButton = event.target.closest('[data-edit-delete]');
    if (deleteButton) {
      const card = deleteButton.closest('[data-edit-id]');
      const product = products.find(item => String(item.id) === card?.dataset.editId);
      if (!product) return;

      openConfirm({
        title: 'Удалить товар?',
        text: `«${product.title}» исчезнет из каталога у всех покупателей. Это действие нельзя отменить.`,
        confirmText: 'УДАЛИТЬ',
        onConfirm: () => deleteCustomProduct(deleteButton)
      });
    }
  });

  // Режим менеджера: фото и видео нового товара
  document.getElementById('editList')?.addEventListener('change', event => {
    const photoInput = event.target.closest('[data-create-photos-input]');
    if (photoInput) {
      handleCreatePhotos(photoInput);
      return;
    }

    const videoInput = event.target.closest('[data-create-video-input]');
    if (videoInput) {
      handleCreateVideo(videoInput);
      return;
    }

    const colorsMulti = event.target.closest('[data-colors-multi]');
    if (colorsMulti) {
      const editor = colorsMulti.closest('[data-colors-editor]');
      const rows = editor ? [...editor.querySelectorAll('[data-color-row]')] : [];
      if (colorsMulti.checked) {
        if (!rows.length) addColorRow(editor);
      } else if (rows.length > 1) {
        rows.slice(1).forEach(row => row.remove());
      }
      return;
    }

    const editPhotosInput = event.target.closest('[data-edit-photos-input]');
    if (editPhotosInput) {
      handleEditPhotos(editPhotosInput);
      return;
    }

    const kitPhotosInput = event.target.closest('[data-kit-photos-input]');
    if (kitPhotosInput) {
      handleKitPhotos(kitPhotosInput);
      return;
    }

    const kitQtyInput = event.target.closest('[data-kit-component-qty]');
    if (kitQtyInput) {
      kitQtyInput.value = String(Math.max(1, Math.min(99, Math.round(Number(kitQtyInput.value) || 1))));
      return;
    }

    const editVideoInput = event.target.closest('[data-edit-video-input]');
    if (editVideoInput) handleEditVideo(editVideoInput);
  });

  // Режим менеджера: превью справа обновляется при вводе
  const editList = document.getElementById('editList');
  editList?.addEventListener('input', event => {
    const card = event.target.closest('[data-edit-id]');
    if (card) updateEditPreview(card);
  });
  editList?.addEventListener('focusin', event => {
    const card = event.target.closest('[data-edit-id]');
    if (card) updateEditPreview(card);
  });

  // Заказы
  document.getElementById('closeOrders')?.addEventListener('click', () => closeModal('ordersModal'));  document.getElementById('ordersBody')?.addEventListener('click', event => {
    const button = event.target.closest('[data-order-action]');
    if (!button) return;

    const action = button.dataset.orderAction;
    const orderId = button.dataset.orderId;

    if (action === 'shop') {
      closeModal('ordersModal');
      setView('home');
      return;
    }
    if (action === 'copy') {
      copyText(orderId)
        .then(() => showToast('Номер заказа скопирован', 'success'))
        .catch(() => showToast('Не удалось скопировать номер', 'error'));
      return;
    }
    if (action === 'sent') {
      askOrderConfirmation(orderId);
      return;
    }
    if (action === 'resend') {
      resendOrder(orderId);
      return;
    }
    if (action === 'reorder') {
      reorder(orderId);
      return;
    }
    if (action === 'delete') {
      deleteTestOrder(orderId);
      return;
    }
    if (action === 'customer') {
      openCustomerCard({
        id: button.dataset.userId,
        first_name: button.dataset.userName || '',
        username: button.dataset.userUsername || ''
      });
      return;
    }
    if (action === 'manager' || action === 'delivery' || action === 'received' || action === 'canceled') {
      setOrderStatus(orderId, action);
    }
  });

  // Карточка клиента: закрытие и переход ко всем заказам
  document.getElementById('closeCustomer')?.addEventListener('click', () => closeModal('customerModal'));
  document.getElementById('customerBody')?.addEventListener('click', event => {
    if (!event.target.closest('[data-customer-orders]')) return;
    closeModal('customerModal');
    openOrders();
  });

  // Карта самовывоза: iframe подключается только после нажатия
  document.getElementById('pickupMapBtn')?.addEventListener('click', () => {
    const container = document.getElementById('pickupMap');
    if (!container) return;

    const address = 'Барнаул, Павловский тракт, 307к3';
    const src = `https://yandex.ru/map-widget/v1/?text=${encodeURIComponent(address)}&z=16`;
    container.innerHTML = `<iframe src="${src}" title="Карта: ${address}" loading="lazy" allowfullscreen referrerpolicy="no-referrer-when-downgrade"></iframe>`;
    playSound('tap');
    triggerHaptic('selection');
  });

  // Избранное
  document.getElementById('sendFavoritesBtn')?.addEventListener('click', sendFavoritesToManager);
  document.getElementById('clearFavoritesBtn')?.addEventListener('click', clearFavorites);
  document.getElementById('favoritesEmptyBtn')?.addEventListener('click', () => setView('home'));
  document.getElementById('productFavBtn')?.addEventListener('click', () => {
    if (currentProductId != null) toggleFavorite(currentProductId);
  });
  document.getElementById('productShareBtn')?.addEventListener('click', () => {
    const product = products.find(item => Number(item.id) === Number(currentProductId));
    if (product) shareProduct(product);
  });

  // Подтверждение действий
  document.getElementById('confirmCancel')?.addEventListener('click', closeConfirm);
  document.getElementById('confirmOk')?.addEventListener('click', runConfirm);

  // Напоминание о незавершённом заказе
  document.getElementById('resumeBannerBtn')?.addEventListener('click', () => {
    playSound('tap');
    triggerHaptic('selection');
    openCheckout();
  });
  document.getElementById('resumeBannerClose')?.addEventListener('click', () => {
    try {
      localStorage.setItem(CART_NUDGE_KEY, String(Date.now()));
    } catch (error) {
      // скроем только на этот раз
    }
    const banner = document.getElementById('resumeBanner');
    if (banner) banner.hidden = true;
    playSound('tap');
  });

  // Промокод
  document.getElementById('applyPromoBtn')?.addEventListener('click', applyPromo);
  document.getElementById('promoInput')?.addEventListener('keydown', event => {
    if (event.key === 'Enter') applyPromo();
  });

  // Категории
  document.querySelectorAll('.cat-pill').forEach(button => {
    button.addEventListener('click', () => selectCategory(button.dataset.cat));
  });

  // Поиск
  const searchInput = document.getElementById('searchInput');
  const searchClear = document.getElementById('searchClear');

  searchInput?.addEventListener('input', event => {
    searchQuery = event.target.value;
    searchClear?.classList.toggle('active', searchQuery.length > 0);

    if (searchQuery.trim() && currentCategory !== 'all') {
      currentCategory = 'all';
      document.querySelectorAll('.cat-pill').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.cat === 'all');
      });
    }

    renderCatalog();
  });

  searchClear?.addEventListener('click', () => {
    if (searchInput) searchInput.value = '';
    searchQuery = '';
    searchClear.classList.remove('active');
    document.getElementById('searchWrapper')?.classList.remove('has-value');
    renderCatalog();
    searchInput?.focus();
  });

  // Закрытие модалок
  document.getElementById('closeCart')?.addEventListener('click', () => closeModal('cartModal'));
  document.getElementById('closeProduct')?.addEventListener('click', () => closeModal('productModal'));
  document.getElementById('closeReviews')?.addEventListener('click', () => closeModal('reviewsModal'));
  document.getElementById('reviewsBody')?.addEventListener('click', event => {
    const deleteButton = event.target.closest('[data-review-delete]');
    if (deleteButton) deleteProductReview(deleteButton);
  });
  document.getElementById('closeAnalytics')?.addEventListener('click', () => closeModal('analyticsModal'));
  document.getElementById('openAnalyticsBtn')?.addEventListener('click', openAnalytics);
  document.getElementById('closeHistory')?.addEventListener('click', () => closeModal('historyModal'));
  document.getElementById('openHistoryBtn')?.addEventListener('click', openHistory);
  document.getElementById('inboxRefreshBtn')?.addEventListener('click', () => loadManagerInbox(true));
  document.getElementById('inboxGrid')?.addEventListener('click', event => {
    if (event.target.closest('[data-inbox-orders]')) {
      openOrders();
      return;
    }

    const stockButton = event.target.closest('[data-inbox-product]');
    if (!stockButton) return;

    const card = document.querySelector(`.edit-card[data-edit-id="${stockButton.dataset.inboxProduct}"]`);
    if (!card) return;

    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    card.classList.add('inbox-flash');
    setTimeout(() => card.classList.remove('inbox-flash'), 1600);
  });
  document.getElementById('analyticsBody')?.addEventListener('click', event => {
    if (event.target.closest('[data-analytics-refresh]')) loadAnalytics();
  });
  document.getElementById('closeInfo')?.addEventListener('click', () => closeModal('infoModal'));
  document.getElementById('closeFilter')?.addEventListener('click', () => closeModal('filterModal'));

  // Панель покупки: прячем, когда основная кнопка уже видна
  const buyBarEl = document.getElementById('productBuyBar');
  const productScroller = document.querySelector('.product-modal');
  const mainAddBtn = document.getElementById('addToCart');
  if (buyBarEl && productScroller && mainAddBtn) {
    const updateBuyBar = () => {
      if (document.getElementById('productModal')?.classList.contains('active') === false) return;
      const barHeight = buyBarEl.offsetHeight || 68;
      const rect = mainAddBtn.getBoundingClientRect();
      const ctaVisible = rect.top > 0 && rect.bottom < window.innerHeight - barHeight;
      buyBarEl.classList.toggle('is-hidden', ctaVisible);
    };
    productScroller.addEventListener('scroll', updateBuyBar, { passive: true });
    window.addEventListener('resize', updateBuyBar);
    window.updateProductBuyBar = updateBuyBar;
  }

  // Клик по фону модалки
  document.querySelectorAll('.modal').forEach(modal => {
    modal.addEventListener('click', event => {
      if (event.target === modal) closeModal(modal);
    });
  });

  // Escape и удержание фокуса внутри модалок
  document.addEventListener('keydown', handleGlobalKeydown);

  // Оформление заказа
  document.getElementById('checkoutBtn')?.addEventListener('click', openCheckout);
  document.getElementById('checkoutForm')?.addEventListener('submit', submitCheckout);
  document.getElementById('checkoutQuick')?.addEventListener('click', applyQuickCheckout);

  // Маска телефона: +7 (999) 000-00-00
  const phoneInput = document.getElementById('checkoutPhone');
  phoneInput?.addEventListener('input', event => {
    const input = event.target;
    const formatted = formatPhoneInput(input.value);
    if (input.value === formatted) return;
    input.value = formatted;
    input.setSelectionRange(formatted.length, formatted.length);
  });
  phoneInput?.addEventListener('blur', () => {
    if (phoneInput.value.replace(/\D/g, '').length <= 1) phoneInput.value = '';
  });

  document.getElementById('closeCheckout')?.addEventListener('click', () => closeModal('checkoutModal'));
  document.querySelectorAll('input[name="delivery"]').forEach(radio => {
    radio.addEventListener('change', () => {
      updateCheckoutAddressField();
      renderCheckoutSummary();
    });
  });
  document.getElementById('clearCartBtn')?.addEventListener('click', clearCart);
  document.getElementById('pendingOrderHint')?.addEventListener('click', () => {
    closeModal('cartModal');
    openOrders();
  });

  // Недавно просмотренные
  document.getElementById('recentList')?.addEventListener('click', event => {
    const card = event.target.closest('[data-recent]');
    if (!card) return;
    openProduct(Number(card.dataset.recent));
  });
  document.getElementById('clearRecentBtn')?.addEventListener('click', clearRecent);

  // Похожие товары
  document.getElementById('similarList')?.addEventListener('click', event => {
    const card = event.target.closest('[data-similar]');
    if (!card) return;
    openProduct(Number(card.dataset.similar));
  });

  // Переход из обычного товара в комплект, в который он входит
  document.getElementById('productKitLinks')?.addEventListener('click', event => {
    const button = event.target.closest('[data-open-kit]');
    if (!button) return;
    const kit = products.find(item => item.kit && String(item.id) === String(button.dataset.openKit));
    if (!kit) return;
    playSound('tap');
    triggerHaptic('selection');
    openProduct(kit.id);
  });

  // Установка приложения
  document.getElementById('profileInstallBtn')?.addEventListener('click', promptInstall);

  // Фильтры
  document.getElementById('filterBtn')?.addEventListener('click', () => openModal('filterModal'));

  document.getElementById('resetFilters')?.addEventListener('click', () => {
    const priceMin = document.getElementById('priceMin');
    const priceMax = document.getElementById('priceMax');
    const inStockOnly = document.getElementById('inStockOnly');
    const kitsOnly = document.getElementById('kitsOnly');

    if (priceMin) priceMin.value = '';
    if (priceMax) priceMax.value = '';
    if (inStockOnly) inStockOnly.checked = false;
    if (kitsOnly) kitsOnly.checked = false;

    filters = { priceMin: null, priceMax: null, inStockOnly: false, kitsOnly: false };
    updateFilterBadge();
    renderCatalog();
    closeModal('filterModal');
  });

  document.getElementById('applyFilters')?.addEventListener('click', () => {
    const priceMin = document.getElementById('priceMin');
    const priceMax = document.getElementById('priceMax');
    const inStockOnly = document.getElementById('inStockOnly');
    const kitsOnly = document.getElementById('kitsOnly');

    const minValue = priceMin ? parseFloat(priceMin.value) : NaN;
    const maxValue = priceMax ? parseFloat(priceMax.value) : NaN;

    filters.priceMin = Number.isFinite(minValue) ? minValue : null;
    filters.priceMax = Number.isFinite(maxValue) ? maxValue : null;

    if (filters.priceMin != null && filters.priceMax != null && filters.priceMin > filters.priceMax) {
      [filters.priceMin, filters.priceMax] = [filters.priceMax, filters.priceMin];
      if (priceMin) priceMin.value = filters.priceMin;
      if (priceMax) priceMax.value = filters.priceMax;
    }

    filters.inStockOnly = Boolean(inStockOnly?.checked);
    filters.kitsOnly = Boolean(kitsOnly?.checked) && products.some(product => Boolean(product.kit));

    updateFilterBadge();
    renderCatalog();
    closeModal('filterModal');
    playSound('tap');
    triggerHaptic('selection');
  });

  // Сортировка
  const sortSelect = document.getElementById('sortSelect');
  if (sortSelect) {
    sortSelect.value = sortMode;
    sortSelect.addEventListener('change', event => {
      sortMode = SORT_MODES.includes(event.target.value) ? event.target.value : 'popular';
      localStorage.setItem('pf_sort', sortMode);
      renderCatalog();
      playSound('tap');
      triggerHaptic('selection');
    });
  }

  // Карточки каталога и избранного (делегирование)
  const handleProductGridClick = event => {
    const emptyManager = event.target.closest('[data-empty-manager]');
    if (emptyManager) {
      openManagerChat(null, searchQuery);
      return;
    }

    const emptyCategory = event.target.closest('[data-empty-cat]');
    if (emptyCategory) {
      selectCategory(emptyCategory.dataset.emptyCat);
      return;
    }

    const emptyProduct = event.target.closest('[data-empty-product]');
    if (emptyProduct) {
      openProduct(Number(emptyProduct.dataset.emptyProduct));
      return;
    }

    const favButton = event.target.closest('.card-fav');
    if (favButton) {
      toggleFavorite(Number(favButton.dataset.fav));
      return;
    }

    const addButton = event.target.closest('.card-btn');
    if (addButton) {
      const added = addToCart(Number(addButton.dataset.add));
      if (added) pulseAddButton(addButton, addButton.textContent.trim() === 'ПОД ЗАКАЗ');
      return;
    }

    const card = event.target.closest('.card');
    if (card) openProduct(Number(card.dataset.id));
  };

  const catalog = document.getElementById('catalog');
  catalog?.addEventListener('click', handleProductGridClick);

  catalog?.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const card = event.target.closest('.card');
    if (card && event.target === card) {
      event.preventDefault();
      openProduct(Number(card.dataset.id));
    }
  });

  document.getElementById('favoritesGrid')?.addEventListener('click', handleProductGridClick);

  // Скрытие шапки при скролле
  let lastScrollTop = 0;
  let scrollTicking = false;

  window.addEventListener('scroll', () => {
    if (scrollTicking) return;
    scrollTicking = true;

    requestAnimationFrame(() => {
      scrollTicking = false;
      updateScrollProgress();

      const header = document.getElementById('mainHeader');
      if (!header || document.body.classList.contains('modal-open')) return;

      const scrollTop = window.scrollY || document.documentElement.scrollTop;
      if (scrollTop > lastScrollTop && scrollTop > 60) header.classList.add('hidden');
      else header.classList.remove('hidden');

      lastScrollTop = Math.max(0, scrollTop);
    });
  }, { passive: true });

  updateScrollProgress();
  updateStoreStatus();

  // Пересчёт статуса раз в минуту и только на видимой вкладке
  let statusTimer = null;
  const startStatusTimer = () => {
    if (statusTimer) return;
    statusTimer = setInterval(updateStoreStatus, 60000);
  };
  const stopStatusTimer = () => {
    if (!statusTimer) return;
    clearInterval(statusTimer);
    statusTimer = null;
  };
  startStatusTimer();
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopStatusTimer();
      return;
    }
    updateStoreStatus();
    startStatusTimer();
  });

  // Свайп вниз для закрытия карточки товара
  const productModalContent = document.querySelector('.product-modal');
  if (productModalContent) {
    let touchStartY = 0;
    let touchStartX = 0;
    let tracking = false;

    productModalContent.addEventListener('touchstart', event => {
      tracking = productModalContent.scrollTop <= 0;
      if (tracking) {
        touchStartY = event.changedTouches[0].screenY;
        touchStartX = event.changedTouches[0].screenX;
      }
    }, { passive: true });

    productModalContent.addEventListener('touchend', event => {
      if (!tracking) return;
      tracking = false;

      const deltaY = event.changedTouches[0].screenY - touchStartY;
      const deltaX = event.changedTouches[0].screenX - touchStartX;

      if (deltaY > 90 && Math.abs(deltaX) < 60) {
        closeModal('productModal');
      }
    }, { passive: true });
  }

  // Пересчёт высоты шапки
  window.addEventListener('resize', syncHeaderHeight);
  window.addEventListener('orientationchange', () => setTimeout(syncHeaderHeight, 150));

  if (document.fonts?.ready) {
    document.fonts.ready.then(syncHeaderHeight).catch(() => {});
  }
}

// ============================================================
// СТАРТ
// ============================================================

safeLoadCart();
generatePromoCode();
orders = safeLoadOrders();
recentIds = safeLoadRecent();
priceDrops = safeLoadJson('pf_price_drops', {});

// ============================================================
// ОРГАНИЧНЫЕ АНИМАЦИИ
// ============================================================

const SEARCH_HINTS = ['ПОИСК', 'НАУШНИКИ', 'СМАРТФОНЫ', 'ЧАСЫ', 'КОЛОНКИ', 'АКСЕССУАРЫ', 'ПРОВОДА'];

function prefersReducedMotion() {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

// Ротация подсказок поиска — как в Aceternity Placeholders and Vanish Input.
function initSearchMotion() {
  const input = document.getElementById('searchInput');
  const wrapper = document.getElementById('searchWrapper');
  const rotator = document.getElementById('searchRotator');
  if (!input || !wrapper || !rotator) return;

  let index = 0;
  let swapTimer = null;

  const syncValue = () => wrapper.classList.toggle('has-value', input.value.length > 0);
  syncValue();
  input.addEventListener('input', syncValue);

  if (prefersReducedMotion()) return;

  const tick = () => {
    if (document.hidden || input.value || document.activeElement === input) return;
    rotator.classList.add('is-swapping');
    swapTimer = window.setTimeout(() => {
      index = (index + 1) % SEARCH_HINTS.length;
      rotator.textContent = SEARCH_HINTS[index];
      rotator.classList.remove('is-swapping');
    }, 260);
  };

  const timer = window.setInterval(tick, 3600);
  window.addEventListener('pagehide', () => {
    window.clearInterval(timer);
    window.clearTimeout(swapTimer);
  }, { once: true });
}

// Мягкий блик по карточке вслед за курсором — как spotlight в Aceternity.
function initCardSpotlight() {
  if (prefersReducedMotion()) return;
  if (!window.matchMedia('(hover: hover) and (pointer: fine)').matches) return;

  let frame = null;
  let lastEvent = null;

  document.addEventListener('pointermove', event => {
    const card = event.target.closest?.('.card');
    if (!card) return;
    lastEvent = { card, x: event.clientX, y: event.clientY };
    if (frame) return;
    frame = window.requestAnimationFrame(() => {
      frame = null;
      if (!lastEvent) return;
      const rect = lastEvent.card.getBoundingClientRect();
      lastEvent.card.style.setProperty('--mx', `${lastEvent.x - rect.left}px`);
      lastEvent.card.style.setProperty('--my', `${lastEvent.y - rect.top}px`);
    });
  }, { passive: true });
}

// Секции проявляются мягко, без «врезания» и без влияния на работу страницы.
function initSectionReveal() {
  if (prefersReducedMotion() || !('IntersectionObserver' in window)) return;

  const targets = document.querySelectorAll(
    '.trust-marquee, .about-section, .about-cta'
  );
  if (!targets.length) return;

  const observer = new IntersectionObserver(entries => {
    entries.forEach(entry => {
      if (!entry.isIntersecting) return;
      entry.target.classList.add('is-visible');
      observer.unobserve(entry.target);
    });
  }, { rootMargin: '0px 0px -6% 0px', threshold: 0.06 });

  targets.forEach(el => {
    el.classList.add('reveal');
    observer.observe(el);
  });
}

// Кнопка «Добавлено» с коротким подтверждением на месте — состояние, а не вспышка.
function pulseAddButton(button, isOrder = false) {
  if (!button) return;
  const label = button.textContent;
  button.classList.add('is-added');
  button.textContent = isOrder ? 'ПОД ЗАКАЗ ✓' : 'ДОБАВЛЕНО ✓';
  window.setTimeout(() => {
    button.classList.remove('is-added');
    button.textContent = label;
  }, 1500);
}

// Бегущая строка гарантий: дублируем ленту для бесшовной прокрутки
function initTrustMarquee() {
  const track = document.querySelector('.trust-marquee-track');
  const group = track?.querySelector('.trust-marquee-group');
  if (!track || !group || track.children.length > 1) return;

  const clone = group.cloneNode(true);
  clone.setAttribute('aria-hidden', 'true');
  clone.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'));
  track.appendChild(clone);
}

document.addEventListener('DOMContentLoaded', () => {
  updateGreeting(null);
  updateSoundToggle();
  initTelegram();
  initTelegramBanner();
  initPwa();
  initAnalytics();
  initSearchMotion();
  initTrustMarquee();
  initCardSpotlight();
  initSectionReveal();
  bindEvents();
  syncHeaderHeight();
  updateFilterBadge();
  updateFavoriteBadge();
  updateScrollProgress();
  updateStoreStatus();
  updateOrderBadge();
  applyManagerUI();
  updateUI();
  resetProductSeo();
  renderRecent();
  renderResumeBanner();
  document.querySelectorAll('.modal').forEach(modal => {
    if (!modal.classList.contains('active')) modal.setAttribute('aria-hidden', 'true');
  });
  loadProducts();
  loadOrdersFromServer();

  try {
    const params = new URLSearchParams(location.search);
    const shortcutView = params.get('view');
    const hasProduct = Boolean(params.get('product'));

    if (!hasProduct && shortcutView === 'cart') {
      setTimeout(openCart, 500);
    } else if (!hasProduct && shortcutView === 'orders') {
      setTimeout(openOrders, 500);
    } else if (!hasProduct && shortcutView === 'edit') {
      setTimeout(() => { if (isManager) setView('edit'); }, 600);
    }
  } catch (error) {
    // некорректная ссылка не должна мешать загрузке
  }

  window.addEventListener('load', () => {
    syncHeaderHeight();
    initTelegram();
    initTelegramBanner();
  });
});

// Функции, которые вызываются из разметки
Object.assign(window, {
  setView,
  openInfoModal,
  openCart,
  openFavorites,
  openLightbox,
  closeLightbox,
  closeModal,
  updateQty,
  removePromo,
  resetAllFilters,
  imageFallback
});
