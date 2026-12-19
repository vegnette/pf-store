/**
 * PF Store · синхронизация заказов
 * Бесплатный Cloudflare Worker + KV.
 *
 * Что делает:
 *  - принимает заказы из мини-приложения;
 *  - проверяет подпись Telegram initData (HMAC-SHA256);
 *  - отдаёт покупателю только его заказы, менеджеру — все;
 *  - разрешает менеджеру менять статус заказа;
 *  - может присылать уведомление о новом заказе в Telegram.
 *
 * Переменные окружения:
 *  - BOT_TOKEN       — токен бота из @BotFather (секрет);
 *  - MANAGER_IDS     — ID менеджеров через запятую (секрет или vars);
 *  - MANAGER_CHAT_ID — (необязательно) chat_id для уведомлений;
 *  - ORDERS_KV       — привязка KV (см. wrangler.toml).
 */

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400'
};

const MAX_AUTH_AGE_SECONDS = 24 * 60 * 60;
const STORE_URL = 'https://vegnette.github.io/pf-store/';
const WORKER_URL = 'https://pf-store-orders.vegnette.workers.dev';
const MANAGER_USERNAME = 'PF_Store_manager';

// Четыре этапа заказа + отмена. Старые статусы приводим к новым.
const ORDER_STATUSES = ['created', 'manager', 'delivery', 'received', 'canceled'];
const STATUS_ALIASES = {
  awaiting: 'created',
  sent: 'manager',
  delivered: 'received'
};
const ORDER_STATUS_LABELS = {
  created: 'создан',
  manager: 'у менеджера',
  delivery: 'в доставке',
  received: 'получен',
  canceled: 'отменён'
};

// Базовые цены для проверки заказов. Если цена меняется через панель
// менеджера, она сохраняется в product:<id> и имеет приоритет над этой картой.
// При изменении products.json обновите значения здесь и задеплойте Worker.
const BASE_PRICES = { 1: 1500, 2: 1800, 3: 1500, 4: 1800, 5: 4500 };

// Товары, добавленные менеджером из мини-приложения, лежат в KV
// отдельно от статического products.json на GitHub Pages.
const PRODUCT_CATEGORIES = ['watches', 'headphones', 'glasses', 'accessories'];
const PRODUCT_CATEGORY_LABELS = {
  watches: 'часы',
  headphones: 'наушники',
  glasses: 'очки',
  accessories: 'аксессуары'
};
const GIFT_LABELS = { case: 'Чехол', cable: 'Провод', strap: 'Ремешок' };

// Базовые товары из products.json. Нужны боту, чтобы предложить менеджеру
// выбрать товар для отзыва. При изменении products.json обновите названия.
const BASE_PRODUCT_TITLES = {
  1: 'Apple Watch S11 46mm',
  2: 'AirPods Pro 3 LUX 2026',
  3: 'AirPods 4 (ANC)',
  4: 'AirPods Pro 2',
  5: 'Ray-Ban с камерой 4K'
};

const BASE_PRODUCT_CATEGORIES = {
  1: 'watches',
  2: 'headphones',
  3: 'headphones',
  4: 'headphones',
  5: 'glasses'
};

// Черновик отзыва живёт сутки: менеджер успевает выбрать товар.
const PENDING_REVIEW_TTL_SECONDS = 24 * 60 * 60;
const MAX_REVIEW_TEXT = 2000;
const MAX_PRODUCT_IMAGES = 10;
const MAX_PRODUCT_COLORS = 12;
const MAX_MEDIA_BYTES = 2.5 * 1024 * 1024;
// KV хранит значение до 25 МБ, поэтому видео режем на части и отдаём
// range-стримингом. Один кусок — не больше 8 МБ.
const MAX_VIDEO_BYTES = 20 * 1024 * 1024;
const MAX_CHUNKED_VIDEO_BYTES = 120 * 1024 * 1024;
const MAX_VIDEO_CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_VIDEO_CHUNKS = 40;
const MAX_VIDEO_POSTER_BYTES = 300 * 1024;
const MAX_REVIEW_PHOTO_BYTES = 5 * 1024 * 1024;
const MAX_REVIEW_RATING = 5;

// Последний известный снимок витрины. Используется только если KV временно
// недоступен (например, закончилась дневная квота чтения): сайт и мини-приложение
// продолжают работать с этим снимком, а не получают 500 на /catalog и /overrides.
const FALLBACK_STOCK = {
  '1001': 1,
  '1002': 3,
  '1003': 2,
  '1004': 2,
  '1005': 4,
  '1006': 2
};
const FALLBACK_HIDDEN = ['1', '2', '3', '4', '5'];
const FALLBACK_MEDIA_BASE = 'https://pf-store-orders.vegnette.workers.dev/media/';
const FALLBACK_CUSTOM_PRODUCTS = [
  {
    id: 1001,
    category: 'headphones',
    title: 'Airpods 5 ANC',
    price: 1900,
    oldPrice: 3000,
    stock: 1,
    desc: '',
    badges: ['new'],
    images: [
      FALLBACK_MEDIA_BASE + 'efd4ab78-e9b0-409a-b1f5-07bdb87e8c53',
      FALLBACK_MEDIA_BASE + 'b26bf8be-947f-4da1-b342-3b7b2061bdc7'
    ]
  },
  {
    id: 1002,
    category: 'accessories',
    title: 'JBL Flip 7',
    price: 1600,
    oldPrice: 2500,
    stock: 3,
    desc: '',
    badges: ['new'],
    images: [
      FALLBACK_MEDIA_BASE + '7f4db6d5-f4d5-44dd-b1fd-dafd2c982143',
      FALLBACK_MEDIA_BASE + '4e99cfbc-e24b-47b3-9618-5f647b2e5ade'
    ]
  },
  {
    id: 1003,
    category: 'accessories',
    title: 'Power Adapter 20W',
    price: 600,
    oldPrice: 1000,
    stock: 2,
    desc: '',
    badges: ['new'],
    images: [
      FALLBACK_MEDIA_BASE + 'f473a50d-62f1-4574-99c1-a79de0d289ea',
      FALLBACK_MEDIA_BASE + '8a3d78de-484e-47f7-9156-e8d8baaab155'
    ]
  },
  {
    id: 1004,
    category: 'accessories',
    title: 'Magsafe Charger',
    price: 400,
    oldPrice: 800,
    stock: 2,
    desc: '',
    badges: ['new'],
    images: [
      FALLBACK_MEDIA_BASE + '59463b8e-5f1f-41e0-b049-238456c161fc',
      FALLBACK_MEDIA_BASE + 'c3b77b72-5fb0-416a-be59-4a1fa7993379'
    ]
  },
  {
    id: 1005,
    category: 'headphones',
    title: 'Airpods Pro 3 ANC',
    price: 1900,
    oldPrice: 3000,
    stock: 4,
    desc: '',
    badges: ['new'],
    images: [
      FALLBACK_MEDIA_BASE + '3a712626-a650-4544-944c-f4e4679005df'
    ]
  },
  {
    id: 1006,
    category: 'headphones',
    title: 'Samsung Buds 4 Pro',
    price: 1200,
    oldPrice: 2400,
    stock: 2,
    desc: '',
    badges: ['new'],
    images: [
      FALLBACK_MEDIA_BASE + '36033850-c42f-41e8-b8d3-5ad21ac276e9'
    ]
  }
];

// Публичные JSON-ответы витрины кешируем на edge, чтобы опрос из приложения
// и заходы покупателей не жгли квоту KV на каждый запрос.
const STOREFRONT_CACHE_TTL_SECONDS = 1800;
const STOREFRONT_CACHE_VERSION = 3;
const REVIEWS_CACHE_TTL_SECONDS = 600;
const STOREFRONT_PATHS = ['/catalog', '/overrides', '/stock', '/kits'];

// Комплекты — не отдельный склад, а набор товаров из каталога.
// ID начинаются с 2001, чтобы не пересекаться с товарами менеджера (1001+).
const KIT_ID_START = 2001;
const MAX_KIT_COMPONENTS = 20;
const KIT_TOTAL_IMAGES = 9;
const KIT_OWN_IMAGES = 1;

// Напоминание о корзине: не раньше часа и не чаще раза в сутки.
const CART_REMINDER_AFTER_MS = 60 * 60 * 1000;
const CART_REMINDER_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const CART_TTL_SECONDS = 7 * 24 * 60 * 60;

// Бронь: фиксированная предоплата 100 ₽ переводом менеджеру, держим 24 часа.
const RESERVATION_TTL_MS = 24 * 60 * 60 * 1000;
const RESERVATION_DEPOSIT_RUB = 100;
const RESERVATION_TTL_SECONDS = 7 * 24 * 60 * 60;
const PICKUP_ADDRESS = 'Барнаул, Павловский тракт, 307к3';

// Гарантия и напоминания: 14 дней с момента получения, бот пишет за 2 дня.
const WARRANTY_DAYS = 14;
const WARRANTY_REMINDER_DAYS = 2;
const WARRANTY_TTL_SECONDS = 60 * 24 * 60 * 60;
const CONTENT_PLAN_TTL_SECONDS = 180 * 24 * 60 * 60;
const MAX_COST_RUB = 1000000;
const MAX_CRM_NOTE = 1000;
const MAX_CRM_TAGS = 10;
const MAX_CONTENT_TEXT = 3000;
const MAX_CONTENT_TEMPLATE = 4000;
const MAX_AI_PROMPT = 2000;
const BOT_USERNAME = 'PF_Store22_bot';

// Шаблон Telegram-поста по умолчанию. Менеджер может заменить его в ПФ Панели.
const DEFAULT_TG_TEMPLATE = `PF Store на связи 👀

🎄 Собрали новогодние комплекты — и это выгодно!

Вместо 4400₽ за наушники + часы теперь 4000₽.

Вам дешевле, нам считать удобнее 😄

Отличный вариант, чтобы закрыть сразу два подарка одним заказом.

📌 Все ссылки и наличие — в закрепе канала.
💬 Вопросы: @PF_Store_manager`;

const PANEL_SETTINGS_DEFAULT = {
  upsellEnabled: true,
  faqEnabled: true,
  tgTemplate: DEFAULT_TG_TEMPLATE
};

// Рассылка по сегментам: батчами через бесплатный Bot API.
const BROADCAST_BATCH_SIZE = 40;
const BROADCAST_TTL_SECONDS = 7 * 24 * 60 * 60;
const BROADCAST_DRAFT_TTL_SECONDS = 60 * 60;
const BROADCAST_SEGMENTS = [
  { key: 'all', label: 'Все пользователи' },
  { key: 'buyers', label: 'Покупатели' },
  { key: 'inactive30', label: 'Спящие 30+ дней' },
  { key: 'favorites', label: 'С избранным' },
  { key: 'cart', label: 'С корзиной' },
  { key: 'watch', label: 'Ждут поступления' },
  { key: 'cat:headphones', label: 'Покупали наушники' },
  { key: 'cat:watches', label: 'Покупали часы' },
  { key: 'cat:glasses', label: 'Покупали очки' },
  { key: 'cat:accessories', label: 'Покупали аксессуары' }
];

// Защита от спама: один новый заказ на покупателя за 90 секунд.
const NEW_ORDER_COOLDOWN_MS = 90 * 1000;

// --- АНАЛИТИКА ВОРОНКИ ---
// Мини-приложение присылает события пачками, а Worker складывает их в
// дневной агрегат `stats:<дата>`. Это дешевле, чем писать в KV на каждый клик,
// и не хранит ничего лишнего: только счётчики и обезличенные ID посетителей.
const ANALYTICS_EVENTS = [
  'page_open',
  'product_view',
  'add_to_cart',
  'checkout_start',
  'cart_open',
  'favorite_add',
  'review_open',
  'share_product'
];
const FUNNEL_STAGES = ['view', 'cart', 'checkout', 'order'];
const ANALYTICS_STAGE_BY_EVENT = {
  page_open: '',
  product_view: 'view',
  add_to_cart: 'cart',
  checkout_start: 'checkout'
};
const ANALYTICS_TTL_SECONDS = 120 * 24 * 60 * 60;
const ANALYTICS_MAX_EVENTS_PER_BATCH = 40;
const ANALYTICS_MAX_VISITORS_PER_STAGE = 1500;
const ANALYTICS_MAX_PRODUCTS = 200;
const MAX_ANALYTICS_DAYS = 30;

function normalizeStatus(status) {
  const next = STATUS_ALIASES[status] || status;
  return ORDER_STATUSES.includes(next) ? next : 'created';
}

// Тестовые заказы не попадают в историю, отчёт и статистику.
function isTestOrder(order) {
  return Boolean(order) && (order.test === true || /^test/i.test(String(order.id || '')));
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...CORS,
      'Content-Type': 'application/json; charset=utf-8',
      // Правки и новый каталог должны быть видны сразу, без кеша браузера.
      'Cache-Control': 'no-store'
    }
  });
}

function storefrontCacheKey(request) {
  const url = new URL(request.url);
  return new Request(`${url.origin}${url.pathname}?v=${STOREFRONT_CACHE_VERSION}`, { method: 'GET' });
}

async function purgeStorefrontCache(origin) {
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  if (!cache) return;

  await Promise.all(
    STOREFRONT_PATHS.map(path =>
      cache.delete(new Request(`${origin}${path}?v=${STOREFRONT_CACHE_VERSION}`, { method: 'GET' })).catch(() => {})
    )
  );
}

function storefrontHeaders(maxAge = STOREFRONT_CACHE_TTL_SECONDS) {
  return {
    ...CORS,
    'Content-Type': 'application/json; charset=utf-8',
    // Браузер всегда проверяет свежесть, а edge-кеш держит ответ maxAge секунд.
    'Cache-Control': `public, max-age=0, s-maxage=${maxAge}`
  };
}

function fallbackStorefront() {
  const catalog = FALLBACK_CUSTOM_PRODUCTS.map(product => ({
    ...product,
    stock: Number.isFinite(Number(FALLBACK_STOCK[String(product.id)]))
      ? Number(FALLBACK_STOCK[String(product.id)])
      : Number(product.stock) || 0
  })).sort((a, b) => Number(a.id) - Number(b.id));

  return {
    '/catalog': { products: catalog },
    '/overrides': { stock: { ...FALLBACK_STOCK }, products: {}, hidden: [...FALLBACK_HIDDEN] },
    '/stock': { stock: { ...FALLBACK_STOCK } },
    '/kits': { kits: [] }
  };
}

// Собираем витрину один раз: /catalog, /overrides, /stock и /kits делят одни
// и те же чтения KV и один edge-кеш. Так опрос сайта и мини-приложения не
// умножает расход дневной квоты KV.
async function computeStorefront(env) {
  try {
    const stock = await getStockOverrides(env);
    const [custom, products, hidden, kitRecords] = await Promise.all([
      getCustomProducts(env, stock),
      getProductOverrides(env),
      getHiddenProducts(env),
      getKitRecords(env)
    ]);
    custom.sort((a, b) => Number(a.id) - Number(b.id));

    // Комплекты собираем из уже видимых товаров: наличие — минимум по составу,
    // отдельного stock:<kitId> у них нет.
    const componentLookup = buildComponentLookup({
      stock,
      custom,
      productOverrides: products,
      hidden
    });
    const kits = resolveKits(kitRecords, componentLookup)
      .sort((a, b) => Number(a.id) - Number(b.id));

    return {
      '/catalog': { products: custom },
      '/overrides': { stock, products, hidden },
      '/stock': { stock },
      '/kits': { kits }
    };
  } catch (error) {
    console.warn('storefront_fallback', String(error?.message || error));
    return fallbackStorefront();
  }
}

// Публичные ответы витрины (/catalog, /overrides, /stock) отдаём из edge-кеша.
// ?fresh=1 — принудительно обновить и перезаписать кеш (кнопка «Обновить»).
async function serveStorefront(request, ctx, env) {
  const url = new URL(request.url);
  const kind = url.pathname;
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const bypass = url.searchParams.get('fresh') === '1';
  const key = storefrontCacheKey(request);

  if (cache && !bypass) {
    try {
      const hit = await cache.match(key);
      if (hit) return hit;
    } catch (error) {
      // кеш недоступен — читаем KV
    }
  }

  const payloads = await computeStorefront(env);
  const headers = storefrontHeaders();
  const response = new Response(JSON.stringify(payloads[kind] || {}), {
    status: 200,
    headers
  });

  if (cache) {
    const puts = STOREFRONT_PATHS.map(path => {
      const res = path === kind
        ? response.clone()
        : new Response(JSON.stringify(payloads[path] || {}), { status: 200, headers });
      return cache.put(new Request(`${url.origin}${path}?v=${STOREFRONT_CACHE_VERSION}`, { method: 'GET' }), res).catch(() => {});
    });
    const all = Promise.all(puts);
    if (typeof ctx?.waitUntil === 'function') ctx.waitUntil(all);
    else await all;
  }

  return response;
}

async function cachedPublicJson(request, ctx, ttlSeconds, producer) {
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const key = new Request(new URL(request.url).toString(), { method: 'GET' });

  if (cache) {
    try {
      const hit = await cache.match(key);
      if (hit) return hit;
    } catch (error) {
      // кеш недоступен — считаем заново
    }
  }

  const data = await producer();
  const response = new Response(JSON.stringify(data), {
    status: 200,
    headers: {
      ...CORS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': `public, max-age=0, s-maxage=${ttlSeconds}`
    }
  });

  if (cache && typeof ctx?.waitUntil === 'function') {
    ctx.waitUntil(cache.put(key, response.clone()).catch(() => {}));
  }

  return response;
}

async function purgePublicCache(paths) {
  if (typeof caches === 'undefined') return;
  const cache = caches.default;
  await Promise.all(paths.map(path => (
    cache.delete(new Request(`${WORKER_URL}${path}`, { method: 'GET' })).catch(() => {})
  )));
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i += 1) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return result === 0;
}

async function hmac(keyBytes, message) {
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
}

async function verifyInitData(initData, botToken) {
  if (!initData || !botToken) return null;

  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;

  params.delete('hash');

  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');

  const secret = await hmac(new TextEncoder().encode('WebAppData'), botToken);
  const signature = await hmac(new Uint8Array(secret), dataCheckString);
  const hex = [...new Uint8Array(signature)]
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('');

  if (!timingSafeEqual(hex, hash.toLowerCase())) return null;

  const authDate = Number(params.get('auth_date') || 0);
  if (!authDate || Date.now() / 1000 - authDate > MAX_AUTH_AGE_SECONDS) return null;

  try {
    const user = JSON.parse(params.get('user') || '{}');
    return user && user.id ? user : null;
  } catch (error) {
    return null;
  }
}

function botTokens(env) {
  return [env.BOT_TOKEN, env.BOT_TOKEN_MAIN].filter(Boolean);
}

// Подпись initData зависит от бота, через которого открыто мини-приложение.
// Поэтому проверяем токеном админ-бота и, если задан, основного бота магазина.
async function verifyAnyBot(initData, env) {
  for (const token of botTokens(env)) {
    const user = await verifyInitData(initData, token);
    if (user) return user;
  }
  return null;
}

function managerIds(env) {
  return String(env.MANAGER_IDS || '')
    .split(',')
    .map(value => value.trim())
    .filter(Boolean);
}

function isManager(user, env) {
  return Boolean(user) && managerIds(env).includes(String(user.id));
}

async function getOrder(env, id) {
  const order = await env.ORDERS_KV.get(`order:${id}`, 'json');
  if (!order) return null;
  return { ...order, status: normalizeStatus(order.status) };
}

async function putOrder(env, order) {
  await env.ORDERS_KV.put(`order:${order.id}`, JSON.stringify(order));
}

async function listOrders(env) {
  const list = await env.ORDERS_KV.list({ prefix: 'order:' });
  const orders = await Promise.all(
    list.keys.map(key => env.ORDERS_KV.get(key.name, 'json'))
  );
  return orders
    .filter(Boolean)
    .map(order => ({ ...order, status: normalizeStatus(order.status) }));
}

function userOrdersKey(userId) {
  return `userorders:${userId}`;
}

async function addUserOrder(env, userId, orderId) {
  if (!userId || !orderId) return;
  const key = userOrdersKey(userId);
  const stored = await env.ORDERS_KV.get(key, 'json');
  const ids = Array.isArray(stored) ? stored.map(String) : [];
  if (!ids.includes(String(orderId))) {
    ids.push(String(orderId));
    await env.ORDERS_KV.put(key, JSON.stringify(ids.slice(-100)));
  }
}

// Заказы конкретного покупателя по индексу: не читаем все заказы магазина.
// null означает, что индекса ещё нет (старые заказы).
async function listUserOrders(env, userId) {
  const ids = await env.ORDERS_KV.get(userOrdersKey(userId), 'json');
  if (!Array.isArray(ids)) return null;

  const orders = await Promise.all(ids.map(id => getOrder(env, id)));
  return orders.filter(Boolean);
}

async function sendTelegram(env, token, chatId, text, replyMarkup) {
  if (!token || !chatId) return false;

  try {
    const payloadBody = { chat_id: chatId, text, disable_web_page_preview: true };
    if (replyMarkup) payloadBody.reply_markup = replyMarkup;

    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payloadBody)
    });
    const payload = await response.json().catch(() => null);

    if (!response.ok || !payload?.ok) {
      console.error('telegram_send_failed', response.status, payload?.description || 'unknown');
      return false;
    }

    return true;
  } catch (error) {
    console.error('telegram_send_error', error.message);
    return false;
  }
}

// Уведомления менеджеру и покупателю идут от основного бота магазина.
function managerToken(env) {
  return env.BOT_TOKEN_MAIN || env.BOT_TOKEN;
}

// Универсальный вызов Telegram Bot API для callback-кнопок и редактирования.
async function telegramMethod(env, token, method, payload) {
  if (!token) return null;

  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await response.json().catch(() => null);

    if (!response.ok || !data?.ok) {
      console.error(`telegram_${method}_failed`, response.status, data?.description || 'unknown');
      return null;
    }

    return data.result || true;
  } catch (error) {
    console.error(`telegram_${method}_error`, error.message);
    return null;
  }
}

function answerCallback(env, token, callbackId, text, showAlert = false) {
  return telegramMethod(env, token, 'answerCallbackQuery', {
    callback_query_id: callbackId,
    text,
    show_alert: showAlert
  });
}

function editTelegramMessage(env, token, chatId, messageId, text, replyMarkup) {
  if (!chatId || !messageId) return Promise.resolve(null);
  return telegramMethod(env, token, 'editMessageText', {
    chat_id: chatId,
    message_id: messageId,
    text,
    disable_web_page_preview: true,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {})
  });
}

// Оба бота магазина. Отправка «с любого» спасает, если у одного из них
// менеджер не нажал /start или вебхук настроен иначе.
function botTokenList(env) {
  return [...new Set([env.BOT_TOKEN_MAIN, env.BOT_TOKEN].filter(Boolean))];
}

async function sendTelegramAny(env, chatId, text, replyMarkup) {
  for (const token of botTokenList(env)) {
    if (await sendTelegram(env, token, chatId, text, replyMarkup)) return token;
  }
  return '';
}

// Как sendTelegram, но с id сообщения — чтобы потом обновлять бронь.
async function sendTelegramResult(env, chatId, text, replyMarkup) {
  if (!chatId) return { ok: false, messageId: null };

  for (const token of botTokenList(env)) {
    const result = await telegramMethod(env, token, 'sendMessage', {
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {})
    });

    if (result) return { ok: true, messageId: result.message_id || null, token };
  }

  return { ok: false, messageId: null, token: '' };
}

async function answerCallbackAny(env, callbackId, text, showAlert = false) {
  for (const token of botTokenList(env)) {
    const result = await answerCallback(env, token, callbackId, text, showAlert);
    if (result) return true;
  }
  return false;
}

async function editTelegramMessageAny(env, chatId, messageId, text, replyMarkup) {
  for (const token of botTokenList(env)) {
    const result = await editTelegramMessage(env, token, chatId, messageId, text, replyMarkup);
    if (result) return true;
  }
  return false;
}

// Раз в сутки проверяем, что вебхуки обоих ботов смотрят на этот Worker
// и принимают callback_query. Иначе кнопки «выбрать товар» не доходят.
let webhookFixedDate = '';

async function ensureTelegramWebhooks(env, origin) {
  const dateKey = new Date().toISOString().slice(0, 10);
  if (webhookFixedDate === dateKey) return;

  const key = `webhookfix:${dateKey}`;
  const fixed = await env.ORDERS_KV.get(key);
  if (fixed) {
    webhookFixedDate = dateKey;
    return;
  }

  const webhookUrl = `${origin}/telegram`;
  const payload = {
    url: webhookUrl,
    secret_token: env.TG_WEBHOOK_SECRET || undefined,
    allowed_updates: ['message', 'edited_message', 'callback_query'],
    drop_pending_updates: false
  };

  let failed = false;
  const state = [];

  await Promise.all(botTokenList(env).map(async (token, index) => {
    try {
      const me = await (await fetch(`https://api.telegram.org/bot${token}/getMe`)).json();
      if (!me?.ok) {
        // Один из старых токенов может быть отозван — это не повод
        // проверять вебхуки заново на каждом сообщении.
        state.push({ slot: index, username: '', error: me?.description || 'getMe failed' });
        return;
      }

      const info = await (await fetch(`https://api.telegram.org/bot${token}/getWebhookInfo`)).json();
      const current = info?.result || {};
      const allowed = Array.isArray(current.allowed_updates) ? current.allowed_updates : null;
      const needsFix = current.url !== webhookUrl
        || !allowed
        || !allowed.includes('callback_query');

      const entry = {
        slot: index,
        username: me.result?.username || '',
        url: current.url || '',
        allowed,
        fixed: needsFix
      };

      if (needsFix) {
        const response = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const result = await response.json().catch(() => null);
        entry.setOk = Boolean(response.ok && result?.ok);
        if (!entry.setOk) {
          failed = true;
          entry.setError = result?.description || `http_${response.status}`;
        }
      }

      state.push(entry);
    } catch (error) {
      failed = true;
      state.push({ slot: index, error: String(error?.message || error) });
      console.error('webhook_fix_failed', String(error?.message || error));
    }
  }));

  await env.ORDERS_KV.put('webhookstate', JSON.stringify({
    at: new Date().toISOString(),
    state
  }), { expirationTtl: 7 * 24 * 60 * 60 });

  if (!failed) {
    webhookFixedDate = dateKey;
    await env.ORDERS_KV.put(key, '1', { expirationTtl: 2 * 24 * 60 * 60 });
  }
}

// Кнопки, которые менеджер видит прямо под уведомлением о заказе.
function orderActionKeyboard(order) {
  const status = normalizeStatus(order.status);
  const next = {
    created: ['manager', '✅ Принять'],
    manager: ['delivery', '🚚 В доставку'],
    delivery: ['received', '📦 Получен']
  }[status];

  const rows = [];
  if (next) {
    rows.push([{
      text: next[1],
      callback_data: `order:${next[0]}:${order.id}`
    }]);
  }
  if (status !== 'canceled' && status !== 'received') {
    rows.push([{
      text: '❌ Отменить',
      callback_data: `order:canceled:${order.id}`
    }]);
  }
  rows.push([{ text: '🛍 Все заказы', web_app: { url: `${STORE_URL}?view=orders` } }]);

  return { inline_keyboard: rows };
}

// Покупатель получает сообщение при каждом изменении статуса заказа.
async function notifyBuyer(env, order, status) {
  const chatId = order?.user?.id;
  const next = normalizeStatus(status);
  if (!chatId) return false;

  const messages = {
    manager: [
      `✅ Заказ ${order.id} принят`,
      'Менеджер проверит наличие и напишет вам в Telegram.'
    ],
    delivery: [
      `🚚 Заказ ${order.id} передан в доставку`,
      'Скоро свяжемся, чтобы согласовать время и способ получения.'
    ],
    received: [
      `📦 Заказ ${order.id} получен`,
      'Спасибо за покупку! Если что-то понадобится — напишите менеджеру.'
    ],
    canceled: [
      `❌ Заказ ${order.id} отменён`,
      `Если это ошибка, напишите @${MANAGER_USERNAME}.`
    ]
  };

  const message = messages[next];
  if (!message) return false;

  const warrantyLine = next === 'received' && order.warrantyUntil
    ? `Гарантия ${WARRANTY_DAYS} дней — до ${formatBarnaulDate(order.warrantyUntil)}.`
    : '';

  const text = [
    ...message,
    '',
    `Сумма: ${formatMoney(order.total)}`,
    warrantyLine,
    'Статус всегда доступен в магазине.'
  ].filter(Boolean).join('\n');

  return sendTelegram(env, managerToken(env), chatId, text, {
    inline_keyboard: [[{ text: '📦 Мои заказы', web_app: { url: `${STORE_URL}?view=orders` } }]]
  });
}

// Единая точка изменения статуса: даты и служебные поля не расходятся
// между сайтом, Telegram-кнопками и API.
function applyOrderStatus(order, status, by = 'manager') {
  const previous = normalizeStatus(order.status);
  const next = normalizeStatus(status);
  const now = new Date().toISOString();

  order.status = next;
  order.updatedAt = now;
  order.updatedBy = by;

  if ((next === 'manager' || next === 'delivery' || next === 'received') && !order.confirmedAt) {
    order.confirmedAt = now;
  }
  if (next === 'delivery' && !order.shippedAt) order.shippedAt = now;
  if (next === 'received') {
    if (!order.deliveredAt) order.deliveredAt = now;
    if (!order.receivedAt) order.receivedAt = now;
    if (!order.warrantyUntil) {
      order.warrantyUntil = new Date(new Date(order.receivedAt).getTime() + WARRANTY_DAYS * 24 * 60 * 60 * 1000).toISOString();
    }
  }

  return previous;
}


async function notifyManager(env, order) {
  const token = managerToken(env);
  const chatId = env.MANAGER_CHAT_ID || managerIds(env)[0];
  if (!token || !chatId) return false;

  const lines = [
    `🛒 Новый заказ ${order.id}`,
    `Сумма: ${formatMoney(order.total)}`
  ];

  for (const item of order.items) {
    let line = `• ${item.title} × ${item.qty}`;
    // Для комплекта сразу показываем состав: кладовщику не придётся искать его вручную.
    if (Number(item.id) >= KIT_ID_START) {
      const kit = await env.ORDERS_KV.get(kitKey(String(item.id)), 'json');
      if (kit) {
        const parts = [];
        for (const component of (Array.isArray(kit.components) ? kit.components : [])) {
          const componentId = String(component?.productId ?? '').trim();
          if (!/^\d{1,12}$/.test(componentId)) continue;
          let name = BASE_PRODUCT_TITLES[componentId] || `#${componentId}`;
          const custom = await env.ORDERS_KV.get(customKey(componentId), 'json');
          if (custom?.title) name = String(custom.title);
          parts.push(`${name} × ${Math.max(1, Math.round(Number(component?.qty) || 1))}`);
        }
        if (parts.length) line += `\n   └ ${parts.join(' + ')}`;
      }
    }
    lines.push(line);
  }

  if (order.user?.first_name) {
    lines.push(`Покупатель: ${order.user.first_name}${order.user.username ? ` (@${order.user.username})` : ''}`);
  }

  if (order.customer?.name || order.customer?.phone) {
    lines.push(`Контакт: ${[order.customer.name, order.customer.phone].filter(Boolean).join(', ')}`);
  }

  const deliveryLabels = {
    pickup: 'Самовывоз — Барнаул, Павловский тракт, 307к3',
    city: 'Доставка по Барнаулу',
    russia: 'Отправка по России'
  };

  if (order.delivery?.method) {
    lines.push(`Получение: ${deliveryLabels[order.delivery.method] || deliveryLabels.pickup}`);
    if (order.delivery.address) lines.push(`Адрес: ${order.delivery.address}`);
    if (order.delivery.comment) lines.push(`Комментарий: ${order.delivery.comment}`);
  }

  if (order.priceMismatch) {
    lines.push('');
    lines.push(`⚠️ Сумма проверена: на сайте ${formatMoney(order.priceMismatch.receivedTotal)}, по каталогу ${formatMoney(order.priceMismatch.expectedTotal)}.`);
    lines.push('Сверьте цену перед подтверждением.');
  }

  return sendTelegram(env, token, chatId, lines.join('\n'), orderActionKeyboard(order));
}

// --- НАЛИЧИЕ И РУЧНЫЕ ПРАВКИ ТОВАРОВ ---

function stockKey(productId) {
  return `stock:${productId}`;
}

function productKey(productId) {
  return `product:${productId}`;
}

async function getStockOverrides(env) {
  try {
    const list = await env.ORDERS_KV.list({ prefix: 'stock:' });
    const values = await Promise.all(
      list.keys.map(async key => [key.name.slice(6), Number(await env.ORDERS_KV.get(key.name))])
    );

    return Object.fromEntries(values.filter(([, value]) => Number.isFinite(value)));
  } catch (error) {
    console.warn('stock_overrides_fallback', String(error?.message || error));
    return { ...FALLBACK_STOCK };
  }
}

async function getProductOverrides(env) {
  try {
    const list = await env.ORDERS_KV.list({ prefix: 'product:' });
    const values = await Promise.all(
      list.keys.map(async key => [key.name.slice(8), await env.ORDERS_KV.get(key.name, 'json')])
    );

    return Object.fromEntries(values.filter(([, value]) => value && typeof value === 'object'));
  } catch (error) {
    console.warn('product_overrides_fallback', String(error?.message || error));
    return {};
  }
}

// Скрытые базовые товары из products.json: hidden:<id>.
async function getHiddenProducts(env) {
  try {
    const list = await env.ORDERS_KV.list({ prefix: 'hidden:' });
    return list.keys.map(key => key.name.slice(7));
  } catch (error) {
    console.warn('hidden_products_fallback', String(error?.message || error));
    return [...FALLBACK_HIDDEN];
  }
}

// --- ТОВАРЫ, ДОБАВЛЕННЫЕ МЕНЕДЖЕРОМ, И ФОТО В KV ---

function customKey(productId) {
  return `custom:${productId}`;
}

function mediaKey(mediaId) {
  return `media:${mediaId}`;
}

function mediaChunkKey(mediaId, index) {
  return `media:${mediaId}:${index}`;
}

// Удаляем и обычное медиа, и все куски большого видео.
async function deleteMedia(env, mediaId) {
  if (!mediaId) return;

  const stored = await env.ORDERS_KV.getWithMetadata(mediaKey(mediaId));
  const chunks = Number(stored?.metadata?.chunks) || 0;

  if (chunks > 0) {
    await Promise.all(Array.from({ length: chunks }, (_, index) => (
      env.ORDERS_KV.delete(mediaChunkKey(mediaId, index))
    )));
  }

  await env.ORDERS_KV.delete(mediaKey(mediaId));
}

function mediaIdsFromList(list) {
  return (Array.isArray(list) ? list : [])
    .map(item => mediaIdFromUrl(item))
    .filter(Boolean);
}

// Удаляем только те файлы, которые исчезли из товара. Общие с новым
// списком (например, оставшиеся фото) не трогаем.
async function deleteReplacedMedia(env, previous, next) {
  const keep = new Set(mediaIdsFromList(next));
  const remove = mediaIdsFromList(previous).filter(id => !keep.has(id));
  await Promise.all(remove.map(id => deleteMedia(env, id)));
}

// Фото при редактировании: новые приходят data URL, старые — готовыми
// ссылками. Новые сохраняем в KV и получаем обычный /media/<uuid>.
async function prepareEditImages(env, rawImages, origin) {
  const items = Array.isArray(rawImages) ? rawImages.slice(0, MAX_PRODUCT_IMAGES) : [];
  if (!items.length) return { error: 'images_required' };

  const images = [];

  for (const raw of items) {
    const value = String(raw || '').trim();
    if (!value) continue;

    if (/^data:image\//i.test(value)) {
      let bytes;
      try {
        bytes = base64ToBytes(value);
      } catch (error) {
        return { error: 'invalid_image' };
      }

      const contentType = detectImageMime(bytes);
      if (!contentType) return { error: 'invalid_image' };
      if (bytes.length > MAX_MEDIA_BYTES) return { error: 'image_too_large' };

      const mediaId = crypto.randomUUID();
      await env.ORDERS_KV.put(mediaKey(mediaId), bytes, { metadata: { contentType } });
      images.push(`${origin}/media/${mediaId}`);
    } else if (value.length <= 600 && /^(https?:\/\/|\/|\.\/)/i.test(value)) {
      // Уже загруженное фото или картинка из products.json.
      images.push(value);
    } else {
      return { error: 'invalid_image' };
    }
  }

  if (!images.length) return { error: 'images_required' };
  return { images };
}

async function prepareEditPoster(env, rawPoster, origin) {
  const value = String(rawPoster || '').trim();
  if (!value || !/^data:image\//i.test(value)) return '';

  try {
    const bytes = base64ToBytes(value);
    const contentType = detectImageMime(bytes);
    if (!contentType || bytes.length > MAX_VIDEO_POSTER_BYTES) return '';

    const mediaId = crypto.randomUUID();
    await env.ORDERS_KV.put(mediaKey(mediaId), bytes, { metadata: { contentType } });
    return `${origin}/media/${mediaId}`;
  } catch (error) {
    return '';
  }
}

function giftFields(value) {
  const gift = Object.hasOwn(GIFT_LABELS, value) ? value : '';
  const text = gift ? `${GIFT_LABELS[gift]} в подарок` : '';
  return {
    gift,
    gift_short: text,
    gift_desc: text ? `🎁 ${text}!` : ''
  };
}

// Полный список товаров, созданных из мини-приложения. Наличие берём из
// stock:<id>, чтобы правки в панели применялись и к ним.
async function getCustomProducts(env, stockOverrides = null) {
  try {
    const stockMap = stockOverrides || await getStockOverrides(env);
    const list = await env.ORDERS_KV.list({ prefix: 'custom:' });
    const items = await Promise.all(list.keys.map(async key => {
      const product = await env.ORDERS_KV.get(key.name, 'json');
      if (!product || typeof product !== 'object') return null;

      // Наличие берём из общего снимка stock:<id>. Если ключа нет — 0,
      // как и раньше при чтении отдельного stock:<id>.
      const id = String(product.id);
      const hasStock = Object.prototype.hasOwnProperty.call(stockMap, id);
      const stock = hasStock ? Number(stockMap[id]) : 0;
      return {
        ...product,
        stock: Number.isFinite(stock) ? stock : Number(product.stock) || 0
      };
    }));

    return items.filter(Boolean);
  } catch (error) {
    console.warn('custom_products_fallback', String(error?.message || error));
    return FALLBACK_CUSTOM_PRODUCTS.map(product => ({
      ...product,
      stock: Number.isFinite(Number(FALLBACK_STOCK[String(product.id)]))
        ? Number(FALLBACK_STOCK[String(product.id)])
        : Number(product.stock) || 0
    }));
  }
}

// Новые товары получают ID от 1001, чтобы не пересекаться с базовым
// каталогом (1–5) и будущими товарами из products.json.
// Комплекты (kit:) тоже учитываем, чтобы ID не совпали в корзине.
async function nextCustomId(env) {
  const [customList, kitList] = await Promise.all([
    env.ORDERS_KV.list({ prefix: 'custom:' }),
    env.ORDERS_KV.list({ prefix: 'kit:' })
  ]);
  let max = 1000;

  customList.keys.forEach(key => {
    const id = Number(key.name.slice(7));
    if (Number.isFinite(id) && id > max) max = id;
  });
  kitList.keys.forEach(key => {
    const id = Number(key.name.slice(4));
    if (Number.isFinite(id) && id > max) max = id;
  });

  return max + 1;
}

// --- КОМПЛЕКТЫ (наборы из существующих товаров) ---
// Комплект не хранит собственный остаток и не попадает в /catalog: он живёт
// в kit:<id>, а наличие и цена считаются по составу. Поэтому склад/закупка
// (zakup) видят только реальные товары и не задваивают стоимость.

function kitKey(kitId) {
  return `kit:${kitId}`;
}

async function getKitRecords(env) {
  try {
    const list = await env.ORDERS_KV.list({ prefix: 'kit:' });
    const items = await Promise.all(list.keys.map(key => env.ORDERS_KV.get(key.name, 'json')));
    return items.filter(item => item && typeof item === 'object' && item.id != null);
  } catch (error) {
    console.warn('kits_fallback', String(error?.message || error));
    return [];
  }
}

async function nextKitId(env) {
  const [kitList, customList] = await Promise.all([
    env.ORDERS_KV.list({ prefix: 'kit:' }),
    env.ORDERS_KV.list({ prefix: 'custom:' })
  ]);
  let max = KIT_ID_START - 1;

  kitList.keys.forEach(key => {
    const id = Number(key.name.slice(4));
    if (Number.isFinite(id) && id > max) max = id;
  });
  customList.keys.forEach(key => {
    const id = Number(key.name.slice(7));
    if (Number.isFinite(id) && id > max) max = id;
  });

  return max + 1;
}

// Состав комплекта из запроса: только числовые ID товаров и количество 1–99.
function normalizeKitComponents(raw) {
  const items = Array.isArray(raw) ? raw.slice(0, MAX_KIT_COMPONENTS * 2) : [];
  const byId = new Map();

  for (const item of items) {
    const productId = String(item?.productId ?? item?.id ?? '').trim();
    if (!/^\d{1,12}$/.test(productId)) return { error: 'invalid_component' };
    const qty = Math.round(Number(item?.qty));
    if (!Number.isFinite(qty) || qty < 1 || qty > 99) return { error: 'invalid_component' };
    byId.set(productId, Math.min(99, (Number(byId.get(productId)) || 0) + qty));
  }

  if (!byId.size) return { error: 'components_required' };
  if (byId.size > MAX_KIT_COMPONENTS) return { error: 'too_many_components' };

  return {
    components: [...byId.entries()].map(([productId, qty]) => ({ productId, qty }))
  };
}

// Снимок видимых товаров для проверки состава и расчёта наличия комплектов.
// Правила те же, что на витрине: скрытые не участвуют, цена правки — только > 0,
// название правки — только непустое, наличие — только числовое.
function buildComponentLookup({
  stock = {},
  custom = [],
  productOverrides = {},
  hidden = []
} = {}) {
  const stockMap = stock && typeof stock === 'object' ? stock : {};
  const overrides = productOverrides && typeof productOverrides === 'object' ? productOverrides : {};
  const hiddenSet = new Set((Array.isArray(hidden) ? hidden : []).map(String));
  const map = new Map();

  Object.entries(BASE_PRODUCT_TITLES).forEach(([id, fallbackTitle]) => {
    const key = String(id);
    const override = overrides[key] && typeof overrides[key] === 'object' ? overrides[key] : {};
    const overridePrice = Number(override.price);
    const overrideTitle = typeof override.title === 'string' ? override.title.trim() : '';
    const hasStock = Object.prototype.hasOwnProperty.call(stockMap, key);
    const stockNum = hasStock ? Number(stockMap[key]) : NaN;
    const images = Array.isArray(override.images) ? override.images.filter(Boolean) : [];

    map.set(key, {
      id: key,
      title: overrideTitle || String(fallbackTitle || `Товар #${key}`),
      price: Number.isFinite(overridePrice) && overridePrice > 0
        ? overridePrice
        : Number(BASE_PRICES[key]) || 0,
      category: BASE_PRODUCT_CATEGORIES[key] || 'accessories',
      stock: Number.isFinite(stockNum) ? stockNum : 0,
      image: images.length ? String(images[0]) : '',
      images: images.map(String),
      hidden: hiddenSet.has(key),
      base: true
    });
  });

  (Array.isArray(custom) ? custom : []).forEach(product => {
    if (!product || product.id == null || product.kit) return;
    const key = String(product.id);
    const override = overrides[key] && typeof overrides[key] === 'object' ? overrides[key] : {};
    const overridePrice = Number(override.price);
    const overrideTitle = typeof override.title === 'string' ? override.title.trim() : '';
    const hasStock = Object.prototype.hasOwnProperty.call(stockMap, key);
    const stockNum = hasStock ? Number(stockMap[key]) : NaN;
    const overrideImages = Array.isArray(override.images) ? override.images.filter(Boolean) : [];
    const ownImages = Array.isArray(product.images) ? product.images.filter(Boolean) : [];
    const images = overrideImages.length ? overrideImages : ownImages;

    map.set(key, {
      id: key,
      title: overrideTitle || String(product.title || `Товар #${key}`),
      price: Number.isFinite(overridePrice) && overridePrice > 0
        ? overridePrice
        : Number(product.price) || 0,
      category: String(product.category || 'accessories'),
      stock: Number.isFinite(stockNum) ? stockNum : Number(product.stock) || 0,
      image: images.length ? String(images[0]) : '',
      images: images.map(String),
      hidden: hiddenSet.has(key),
      base: false
    });
  });

  return map;
}

// Собираем снимок товаров для проверки состава комплекта из KV.
async function loadComponentLookup(env) {
  const stock = await getStockOverrides(env);
  const [custom, products, hidden] = await Promise.all([
    getCustomProducts(env, stock),
    getProductOverrides(env),
    getHiddenProducts(env)
  ]);
  return buildComponentLookup({ stock, custom, productOverrides: products, hidden });
}

// Превращаем записи kit:<id> в товароподобные карточки с остатком по составу.
// Комплект с удалённым/скрытым товаром помечаем invalid: на витрину он не
// попадает, но менеджер видит его в панели и может починить или удалить.
function resolveKits(records, lookup) {
  return (Array.isArray(records) ? records : [])
    .filter(kit => kit && typeof kit === 'object' && kit.id != null)
    .map(kit => {
      const rawComponents = Array.isArray(kit.components) ? kit.components : [];
      const components = [];
      let available = Infinity;
      let invalid = false;

      rawComponents.forEach(raw => {
        const productId = String(raw?.productId ?? raw?.id ?? '').trim();
        if (!/^\d{1,12}$/.test(productId)) {
          invalid = true;
          return;
        }
        const qty = Math.max(1, Math.min(99, Math.round(Number(raw?.qty) || 1)));
        const info = lookup.get(productId);

        if (!info || info.hidden) {
          invalid = true;
          components.push({
            productId,
            qty,
            title: String(raw?.title || `Товар #${productId}`),
            price: Number(raw?.price) || 0,
            stock: 0,
            image: String(raw?.image || ''),
            category: String(raw?.category || ''),
            available: false
          });
          return;
        }

        const stock = Math.max(0, Math.floor(Number(info.stock) || 0));
        available = Math.min(available, Math.floor(stock / qty));
        components.push({
          productId,
          qty,
          title: info.title,
          price: info.price,
          stock,
          image: info.image,
          category: info.category,
          available: true
        });
      });

      if (!components.length) invalid = true;

      const storedOwnImages = (Array.isArray(kit.images) ? kit.images : [])
        .map(src => String(src || '').trim())
        .filter(Boolean);
      const ownCover = storedOwnImages[0] || '';
      const ownImages = ownCover ? [ownCover] : [];

      // Первое фото — своё (обложка). Дальше по одному фото из каждого товара
      // состава по порядку: второе — от первого товара, третье — от второго и т.д.
      const componentPhotos = [];
      components.forEach(component => {
        if (!component.available) return;
        const info = lookup.get(String(component.productId));
        const first = Array.isArray(info?.images) && info.images.length
          ? String(info.images[0] || '').trim()
          : String(info?.image || '').trim();
        if (!first || first === ownCover || componentPhotos.includes(first)) return;
        componentPhotos.push(first);
      });

      const images = ownCover ? [ownCover] : [];
      componentPhotos.forEach(src => {
        if (images.length >= KIT_TOTAL_IMAGES) return;
        if (!images.includes(src)) images.push(src);
      });

      const stock = invalid ? 0 : Math.max(0, Math.min(999, available === Infinity ? 0 : available));
      const badges = Array.isArray(kit.badges)
        ? kit.badges.filter(badge => badge === 'new' || badge === 'hit')
        : [];

      return {
        ...kit,
        id: Number.isFinite(Number(kit.id)) ? Number(kit.id) : kit.id,
        title: String(kit.title || 'Комплект'),
        price: Number(kit.price) || 0,
        oldPrice: Number(kit.oldPrice) || 0,
        desc: String(kit.desc || ''),
        category: PRODUCT_CATEGORIES.includes(kit.category) ? kit.category : 'accessories',
        images,
        ownImages,
        badges,
        components,
        stock,
        custom: true,
        kit: true,
        invalid
      };
    });
}

// Своё фото комплекта — только первое (обложка). Остальные фото берутся из
// товаров состава при сборке ответа. Загруженные в KV ID запоминаем, чтобы при
// удалении комплекта не тронуть фото товаров.
// Сначала проверяем все файлы, и только потом пишем в KV — без «сирот».
async function prepareKitImages(env, rawImages, origin) {
  const items = Array.isArray(rawImages)
    ? rawImages.map(value => String(value || '').trim()).filter(Boolean).slice(0, KIT_OWN_IMAGES)
    : [];
  const prepared = [];

  for (const value of items) {
    if (/^data:image\//i.test(value)) {
      let bytes;
      try {
        bytes = base64ToBytes(value);
      } catch (error) {
        return { error: 'invalid_image' };
      }

      const contentType = detectImageMime(bytes);
      if (!contentType) return { error: 'invalid_image' };
      if (bytes.length > MAX_MEDIA_BYTES) return { error: 'image_too_large' };
      prepared.push({ bytes, contentType });
    } else if (value.length <= 600 && /^(https?:\/\/|\/|\.\/)/i.test(value)) {
      prepared.push({ url: value });
    } else {
      return { error: 'invalid_image' };
    }
  }

  const images = [];
  const uploadedIds = [];

  for (const item of prepared) {
    if (item.url) {
      images.push(item.url);
      continue;
    }
    const mediaId = crypto.randomUUID();
    await env.ORDERS_KV.put(mediaKey(mediaId), item.bytes, { metadata: { contentType: item.contentType } });
    images.push(`${origin}/media/${mediaId}`);
    uploadedIds.push(mediaId);
  }

  return { images, uploadedIds };
}

function normalizeKitBadges(raw) {
  const list = Array.isArray(raw) ? raw : [];
  return [...new Set(list.filter(badge => badge === 'new' || badge === 'hit'))];
}

// Проверяем состав по тем же видимым товарам, из которых собирается витрина.
// Комплекты и скрытые/удалённые товары в состав не пускаем.
function validateKitComponents(components, lookup) {
  for (const component of components) {
    const info = lookup.get(String(component.productId));
    if (!info) return { error: 'component_missing', productId: String(component.productId) };
    if (info.hidden) return { error: 'component_hidden', productId: String(component.productId) };
  }
  return null;
}

function firstComponentImage(components, lookup) {
  for (const component of components) {
    const image = lookup.get(String(component.productId))?.image;
    if (image) return String(image);
  }
  return '';
}

// --- ОТЗЫВЫ ---
// Отзыв попадает в магазин только одним способом: менеджер пересылает
// боту реальное сообщение клиента. Бот сохраняет автора пересылки, поэтому
// в карточке видно, от кого именно отзыв, а не безымянная «накрутка».

function reviewKey(productId, reviewId) {
  return `review:${productId}:${reviewId}`;
}

function pendingReviewKey(reviewId) {
  return `reviewpending:${reviewId}`;
}

function reviewDraftKey(userId) {
  return `reviewdraft:${userId}`;
}

function reviewRateKey(userId) {
  return `reviewrate:${userId}`;
}

async function listProductReviews(env, productId) {
  const list = await env.ORDERS_KV.list({ prefix: `review:${productId}:` });
  const reviews = await Promise.all(list.keys.map(async key => {
    const review = await env.ORDERS_KV.get(key.name, 'json');
    return review && typeof review === 'object' ? review : null;
  }));

  return reviews
    .filter(Boolean)
    .sort((a, b) => new Date(b.at || 0) - new Date(a.at || 0));
}

async function deleteProductReviews(env, productId) {
  const list = await env.ORDERS_KV.list({ prefix: `review:${productId}:` });
  await Promise.all(list.keys.map(key => env.ORDERS_KV.delete(key.name)));
  await purgePublicCache([`/reviews?product=${productId}`]);
}

async function deleteReviewById(env, reviewId, productId) {
  const review = await env.ORDERS_KV.get(reviewKey(productId, reviewId), 'json');
  if (!review) return null;

  await env.ORDERS_KV.delete(reviewKey(productId, reviewId));
  await purgePublicCache([`/reviews?product=${productId}`]);

  const mediaId = mediaIdFromUrl(review.photo || '');
  if (mediaId) await deleteMedia(env, mediaId);

  return review;
}

// Список товаров для кнопок «к какому товару добавить отзыв».
// Берём базовые названия и товары из KV, скрытые не показываем.
async function reviewProductChoices(env) {
  const hidden = new Set(await getHiddenProducts(env));
  const overrides = await getProductOverrides(env);
  const custom = await getCustomProducts(env);
  const choices = [];

  Object.entries(BASE_PRODUCT_TITLES).forEach(([id, title]) => {
    if (!hidden.has(String(id))) {
      const currentTitle = overrides[String(id)]?.title || title;
      choices.push({ id: String(id), title: currentTitle });
    }
  });

  custom.forEach(product => {
    if (!hidden.has(String(product.id))) {
      choices.push({ id: String(product.id), title: String(product.title || 'Товар') });
    }
  });

  return choices;
}

function extractForwardOrigin(message) {
  const origin = message?.forward_origin;

  if (origin) {
    if (origin.type === 'user' && origin.sender_user) {
      const user = origin.sender_user;
      return {
        author: {
          id: user.id || null,
          name: [user.first_name, user.last_name].filter(Boolean).join(' ') || user.username || 'Клиент',
          username: user.username || ''
        },
        kind: 'user',
        link: ''
      };
    }

    if (origin.type === 'hidden_user') {
      return {
        author: { id: null, name: origin.sender_user_name || 'Клиент', username: '' },
        kind: 'hidden_user',
        link: ''
      };
    }

    if (origin.type === 'channel' && origin.chat) {
      const chat = origin.chat;
      return {
        author: { id: chat.id || null, name: chat.title || 'Канал', username: chat.username || '' },
        kind: 'channel',
        link: chat.username ? `https://t.me/${chat.username}/${origin.message_id || ''}` : ''
      };
    }

    if (origin.type === 'chat' && origin.sender_chat) {
      const chat = origin.sender_chat;
      return {
        author: { id: chat.id || null, name: chat.title || 'Чат', username: chat.username || '' },
        kind: 'chat',
        link: ''
      };
    }
  }

  // Старый формат Bot API — на случай, если Telegram пришлёт его.
  if (message?.forward_from) {
    const user = message.forward_from;
    return {
      author: {
        id: user.id || null,
        name: [user.first_name, user.last_name].filter(Boolean).join(' ') || user.username || 'Клиент',
        username: user.username || ''
      },
      kind: 'user',
      link: ''
    };
  }

  if (message?.forward_sender_name) {
    return {
      author: { id: null, name: message.forward_sender_name, username: '' },
      kind: 'hidden_user',
      link: ''
    };
  }

  if (message?.forward_from_chat) {
    const chat = message.forward_from_chat;
    return {
      author: { id: chat.id || null, name: chat.title || 'Канал', username: chat.username || '' },
      kind: 'channel',
      link: chat.username && message.forward_from_message_id
        ? `https://t.me/${chat.username}/${message.forward_from_message_id}`
        : ''
    };
  }

  return null;
}

function publicReview(review) {
  return {
    id: review.id,
    productId: review.productId,
    text: review.text,
    at: review.at,
    verified: Boolean(review.verified),
    rating: Math.max(0, Math.min(MAX_REVIEW_RATING, Math.round(Number(review.rating) || 0))),
    photo: /^https:\/\/[^ ]+\/media\/[0-9a-f-]{36}$/i.test(String(review.photo || '')) ? review.photo : '',
    author: {
      name: review.author?.name || 'Клиент',
      username: review.author?.username || ''
    },
    source: {
      type: review.source?.type || 'telegram',
      link: review.source?.link || ''
    }
  };
}

function reviewStars(rating) {
  const value = Math.max(0, Math.min(MAX_REVIEW_RATING, Math.round(Number(rating) || 0)));
  return `${'★'.repeat(value)}${'☆'.repeat(MAX_REVIEW_RATING - value)}`;
}

// Скачиваем фото из пересланного сообщения через Bot API.
// Пробуем оба бота: сообщение могло прийти через любой.
async function downloadTelegramPhoto(env, fileId) {
  if (!fileId) return null;

  for (const token of botTokenList(env)) {
    try {
      const info = await (await fetch(
        `https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(fileId)}`
      )).json();
      const filePath = info?.result?.file_path;
      if (!filePath) continue;

      const response = await fetch(`https://api.telegram.org/file/bot${token}/${filePath}`);
      if (!response.ok) continue;

      const bytes = new Uint8Array(await response.arrayBuffer());
      if (!bytes.length || bytes.length > MAX_REVIEW_PHOTO_BYTES) continue;

      const contentType = detectImageMime(bytes);
      if (!contentType) continue;

      return { bytes, contentType };
    } catch (error) {
      // пробуем следующего бота
    }
  }

  return null;
}

function reviewAuthorLabel(author) {
  const name = author?.name || 'Клиент';
  return author?.username ? `${name} (@${author.username})` : name;
}

function truncateText(value, max) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function base64ToBytes(value) {
  const raw = String(value || '').replace(/^data:[^;]+;base64,/, '');
  const binary = atob(raw);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// Тип определяем по сигнатуре файла, а не по словам клиента.
function detectImageMime(bytes) {
  if (!bytes || bytes.length < 12) return '';
  if (bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) return 'image/jpeg';
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) return 'image/png';
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return 'image/webp';
  return '';
}

function detectVideoMime(bytes) {
  if (!bytes || bytes.length < 12) return '';
  // MP4 / MOV: ...ftyp<brand>
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    return brand === 'qt  ' ? 'video/quicktime' : 'video/mp4';
  }
  // WebM: EBML-заголовок.
  if (bytes[0] === 0x1A && bytes[1] === 0x45 && bytes[2] === 0xDF && bytes[3] === 0xA3) {
    return 'video/webm';
  }
  return '';
}

function mediaIdFromUrl(value) {
  try {
    const url = new URL(String(value));
    const match = url.pathname.match(/^\/media\/([0-9a-f-]{36})$/i);
    return match ? match[1] : null;
  } catch (error) {
    return null;
  }
}

// Цвета товара: [{ name, hex }]. Название необязательно.
function parseProductColors(value) {
  if (!Array.isArray(value)) return [];

  const colors = [];
  const seen = new Set();

  for (const raw of value.slice(0, MAX_PRODUCT_COLORS)) {
    const hex = String(raw?.hex || '').trim().toLowerCase();
    if (!/^#[0-9a-f]{6}$/.test(hex)) continue;

    const name = String(raw?.name || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    const key = `${hex}|${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    colors.push({ name, hex });
  }

  return colors;
}

function parseByteRange(header, total) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!match) return null;

  let start = match[1] === '' ? null : Number(match[1]);
  let end = match[2] === '' ? null : Number(match[2]);

  if (start === null && end !== null) {
    start = Math.max(0, total - end);
    end = total - 1;
  }
  if (start !== null && end === null) end = total - 1;
  if (start === null) start = 0;

  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) return null;
  return { start, end: Math.min(end, total - 1) };
}

// Куски большого видео кешируем на edge: первый зритель читает KV,
// остальные получают кусок из кеша почти мгновенно.
async function loadMediaChunk(env, ctx, mediaId, index) {
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = new Request(`https://media-cache.pf-store.internal/${mediaId}/${index}`, { method: 'GET' });

  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return new Uint8Array(await hit.arrayBuffer());
    } catch (error) {
      // кеш недоступен — читаем KV
    }
  }

  const value = await env.ORDERS_KV.get(mediaChunkKey(mediaId, index), 'arrayBuffer');
  if (!value) return null;
  const bytes = new Uint8Array(value);

  if (cache && typeof ctx?.waitUntil === 'function') {
    ctx.waitUntil(cache.put(cacheKey, new Response(bytes, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'public, max-age=31536000, immutable'
      }
    })).catch(() => {}));
  }

  return bytes;
}

// Видео, собранное из кусков, отдаём потоком: не держим весь файл
// в памяти и начинаем воспроизведение с первых байтов.
function serveChunkedMedia(request, env, ctx, mediaId, metadata) {
  const total = Math.round(Number(metadata.size));
  const chunkSize = Math.round(Number(metadata.chunkSize));

  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(chunkSize) || chunkSize <= 0) {
    return new Response('Not found', { status: 404, headers: CORS });
  }

  const baseHeaders = {
    ...CORS,
    'Content-Type': metadata.contentType || 'video/mp4',
    'Cache-Control': 'public, max-age=31536000, immutable',
    'X-Content-Type-Options': 'nosniff',
    'Accept-Ranges': 'bytes'
  };

  let start = 0;
  let end = total - 1;
  let status = 200;

  const rangeHeader = request.headers.get('range') || '';
  if (rangeHeader) {
    const range = parseByteRange(rangeHeader, total);
    if (!range) {
      return new Response(null, {
        status: 416,
        headers: { ...baseHeaders, 'Content-Range': `bytes */${total}` }
      });
    }

    start = range.start;
    end = range.end;
    status = 206;
  }

  const headers = { ...baseHeaders, 'Content-Length': String(end - start + 1) };
  if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${total}`;

  const firstChunk = Math.floor(start / chunkSize);
  let chunkIndex = firstChunk;
  let offsetInChunk = start - firstChunk * chunkSize;
  let remaining = end - start + 1;

  const stream = new ReadableStream({
    async pull(controller) {
      if (remaining <= 0) {
        controller.close();
        return;
      }

      let bytes;
      try {
        bytes = await loadMediaChunk(env, ctx, mediaId, chunkIndex);
      } catch (error) {
        controller.error(error);
        return;
      }

      if (!bytes || offsetInChunk >= bytes.byteLength) {
        controller.error(new Error('media_chunk_missing'));
        return;
      }

      const take = Math.min(remaining, bytes.byteLength - offsetInChunk);
      controller.enqueue(bytes.slice(offsetInChunk, offsetInChunk + take));
      remaining -= take;
      offsetInChunk = 0;
      chunkIndex += 1;
    }
  });

  return new Response(stream, { status, headers });
}

// Фото и видео товара: отдаём из KV с годовалым кешем.
// Для видео поддерживаем Range, иначе Safari на iPhone не начнёт воспроизведение.
async function serveMedia(request, env, ctx, mediaId) {
  if (!/^[0-9a-f-]{36}$/i.test(mediaId)) {
    return new Response('Not found', { status: 404, headers: CORS });
  }

  const rangeHeader = request.headers.get('range') || '';
  const cacheKey = new Request(new URL(request.url).toString(), { method: 'GET' });
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheable = !rangeHeader;

  // Сначала смотрим edge-кеш: фото неизменяемые, поэтому повторные показы
  // не должны читать KV и тратить дневную квоту.
  if (cache && cacheable) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
    } catch (error) {
      // кеш недоступен — читаем KV
    }
  }

  let stored = null;
  try {
    stored = await env.ORDERS_KV.getWithMetadata(mediaKey(mediaId), 'arrayBuffer');
  } catch (error) {
    console.warn('media_kv_unavailable', mediaId, String(error?.message || error));
    return new Response('Not found', { status: 404, headers: { ...CORS, 'Cache-Control': 'no-store' } });
  }

  if (!stored?.value && !stored?.metadata) {
    return new Response('Not found', { status: 404, headers: CORS });
  }

  // Новое большое видео: части + range-стриминг.
  if (Number(stored?.metadata?.chunks) > 0) {
    if (!stored.metadata.complete) {
      return new Response('Not found', { status: 404, headers: CORS });
    }
    return serveChunkedMedia(request, env, ctx, mediaId, stored.metadata);
  }

  const bytes = stored?.value;
  if (!bytes) {
    return new Response('Not found', { status: 404, headers: CORS });
  }

  const total = bytes.byteLength ?? bytes.length;
  const baseHeaders = {
    ...CORS,
    'Content-Type': stored?.metadata?.contentType || 'application/octet-stream',
    'Cache-Control': 'public, max-age=31536000, immutable',
    'X-Content-Type-Options': 'nosniff',
    'Accept-Ranges': 'bytes'
  };

  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());

    if (match) {
      let start = match[1] === '' ? null : Number(match[1]);
      let end = match[2] === '' ? null : Number(match[2]);

      if (start === null && end !== null) {
        start = Math.max(0, total - end);
        end = total - 1;
      }
      if (start !== null && end === null) end = total - 1;
      if (start === null) start = 0;

      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
        return new Response(null, {
          status: 416,
          headers: { ...baseHeaders, 'Content-Range': `bytes */${total}` }
        });
      }

      end = Math.min(end, total - 1);
      const chunk = typeof bytes.slice === 'function' ? bytes.slice(start, end + 1) : bytes;

      return new Response(chunk, {
        status: 206,
        headers: {
          ...baseHeaders,
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Content-Length': String(end - start + 1)
        }
      });
    }
  }

  const headers = { ...baseHeaders, 'Content-Length': String(total) };
  const response = new Response(bytes, { headers });

  if (cache && cacheable && typeof ctx?.waitUntil === 'function') {
    ctx.waitUntil(cache.put(cacheKey, response.clone()).catch(() => {}));
  }

  return response;
}

// --- ИЗБРАННОЕ, УВЕДОМЛЕНИЯ О ЦЕНЕ И КАРТОЧКА КЛИЕНТА ---

function favoritesKey(userId) {
  return `fav:${userId}`;
}

function messagesKey(userId) {
  return `msgs:${userId}`;
}

function cartKey(userId) {
  return `cart:${userId}`;
}

function reservationKey(id) {
  return `reserve:${id}`;
}

function broadcastKey(id) {
  return `broadcast:${id}`;
}

function broadcastDraftKey(userId) {
  return `broadcastdraft:${userId}`;
}

function costKey(productId) {
  return `cost:${productId}`;
}

function crmKey(userId) {
  return `crm:${userId}`;
}

function contentKey(id) {
  return `content:${id}`;
}

function settingsKey() {
  return 'settings:panel';
}

function warrantyKey(id) {
  return `warranty:${id}`;
}

function parseCost(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0 || num > MAX_COST_RUB) return null;
  return Math.round(num);
}

async function getCostMap(env) {
  try {
    const list = await env.ORDERS_KV.list({ prefix: 'cost:' });
    const entries = await Promise.all(list.keys.map(async key => {
      const value = parseCost(await env.ORDERS_KV.get(key.name));
      return [key.name.slice('cost:'.length), value];
    }));
    return Object.fromEntries(entries.filter(([, value]) => value !== null));
  } catch (error) {
    console.warn('cost_map_fallback', String(error?.message || error));
    return {};
  }
}

async function setProductCost(env, productId, value) {
  const cost = parseCost(value);
  if (cost === null) return null;
  await env.ORDERS_KV.put(costKey(productId), String(cost));
  return cost;
}

async function getPanelSettings(env) {
  const stored = await env.ORDERS_KV.get(settingsKey(), 'json').catch(() => null);
  return {
    ...PANEL_SETTINGS_DEFAULT,
    ...(stored && typeof stored === 'object' ? stored : {})
  };
}

function extractAiText(payload) {
  let raw = '';
  if (typeof payload === 'string') raw = payload;
  else if (payload && typeof payload === 'object') {
    raw = payload.response
      ?? payload.result?.response
      ?? payload.choices?.[0]?.message?.content
      ?? payload.output_text
      ?? (typeof payload.result === 'string' ? payload.result : '');
  }
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/^```(?:text|markdown)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .replace(/^["«]([\s\S]*)["»]$/, '$1')
    .trim()
    .slice(0, 4000);
}

async function buildContentProductContext(env, productId) {
  const id = String(productId || '').trim();
  if (!/^\d{1,12}$/.test(id)) return '';

  const [custom, override, kit] = await Promise.all([
    env.ORDERS_KV.get(customKey(id), 'json'),
    env.ORDERS_KV.get(productKey(id), 'json'),
    env.ORDERS_KV.get(kitKey(id), 'json')
  ]);

  let title = '';
  let price = 0;
  let oldPrice = 0;
  let desc = '';
  let gift = '';

  if (kit) {
    title = String(kit.title || '');
    price = Number(kit.price) || 0;
    oldPrice = Number(kit.oldPrice) || 0;
    desc = String(kit.desc || '');
  } else if (custom) {
    title = String(custom.title || '');
    price = Number(custom.price) || 0;
    oldPrice = Number(custom.oldPrice) || 0;
    desc = String(custom.desc || '');
    gift = String(custom.gift_short || custom.gift_desc || '');
  } else if (BASE_PRODUCT_TITLES[id] || override) {
    title = String(override?.title || BASE_PRODUCT_TITLES[id] || '');
    price = Number(override?.price) || Number(BASE_PRICES[id]) || 0;
    oldPrice = Number(override?.oldPrice) || 0;
    desc = String(override?.desc || '');
    gift = String(override?.gift_short || override?.gift_desc || '');
  }

  if (!title) return '';

  const lines = [
    `Товар: ${title}`,
    price > 0 ? `Цена: ${formatMoney(price)}` : '',
    oldPrice > price && price > 0 ? `Старая цена: ${formatMoney(oldPrice)} (выгода ${formatMoney(oldPrice - price)})` : '',
    gift ? `Подарок: ${gift.replace('🎁', '').trim()}` : '',
    desc ? `Описание: ${desc.replace(/\s+/g, ' ').slice(0, 900)}` : ''
  ].filter(Boolean);
  return lines.join('\n');
}

async function generateTelegramPostWithAi(env, { template, prompt, productId }) {
  if (!env.AI || typeof env.AI.run !== 'function') return { error: 'ai_unavailable' };

  const context = await buildContentProductContext(env, productId);
  const systemPrompt = [
    'Ты — опытный копирайтер Telegram-канала магазина гаджетов PF Store.',
    'Напиши один готовый пост для Telegram по образцу (шаблону) менеджера и фактам из запроса.',
    'Правила:',
    '- Строго сохраняй структуру, тон, оформление и длину абзацев шаблона: приветствие, эмодзи, короткие абзацы, выгода, финальные строки с закрепом и контактом.',
    '- Используй только факты из запроса и данных товара. Не придумывай цены, скидки, ссылки, даты, характеристики и обещания.',
    '- Если в запросе есть старая и новая цена — понятно покажи выгоду.',
    '- Не добавляй markdown-разметку, заголовки #, пояснения, список вариантов и кавычки вокруг всего текста.',
    '- Пиши на русском, живо и по-человечески, как в шаблоне.',
    '- Верни только текст готового поста.'
  ].join('\n');

  const userPrompt = [
    `ШАБЛОН:\n${String(template || '').slice(0, MAX_CONTENT_TEMPLATE)}`,
    '',
    `ЗАПРОС:\n${String(prompt || '').slice(0, MAX_AI_PROMPT)}`,
    context ? `\nДАННЫЕ ТОВАРА:\n${context}` : ''
  ].join('\n');

  const models = ['@cf/meta/llama-3.1-8b-instruct', '@cf/meta/llama-3.2-3b-instruct'];

  for (const model of models) {
    try {
      const response = await env.AI.run(model, {
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ],
        max_tokens: 800,
        temperature: 0.7
      });
      const text = extractAiText(response);
      if (text.length >= 20) return { text, model };
    } catch (error) {
      console.error('content_ai_model_failed', model, String(error?.message || error));
    }
  }

  return { error: 'ai_failed' };
}

// Пишем уведомление о снижении цены тем, у кого товар в избранном.
async function notifyFavoriters(env, productId, title, previousPrice, nextPrice) {
  if (!Number.isFinite(Number(previousPrice)) || Number(previousPrice) <= Number(nextPrice)) return 0;

  const list = await env.ORDERS_KV.list({ prefix: 'fav:' });
  if (!list.keys.length) return 0;

  const token = managerToken(env);
  const managers = managerIds(env);
  const text = [
    '📉 Цена снизилась на товар из избранного',
    '',
    title,
    `Было ${formatMoney(previousPrice)} · стало ${formatMoney(nextPrice)}`
  ].join('\n');
  const keyboard = {
    inline_keyboard: [[{ text: 'Открыть товар', url: `${STORE_URL}?product=${productId}` }]]
  };

  let sent = 0;
  for (const key of list.keys) {
    const userId = key.name.slice(4);
    if (managers.includes(String(userId))) continue;

    const record = await env.ORDERS_KV.get(key.name, 'json');
    const ids = Array.isArray(record?.ids) ? record.ids.map(String) : [];
    if (!ids.includes(String(productId))) continue;

    if (await sendTelegram(env, token, userId, text, keyboard)) sent += 1;
  }

  return sent;
}

// Короткий журнал переписки покупателя с ботом для карточки клиента.
async function appendCustomerMessage(env, userId, role, text, name) {
  if (!userId || !text) return;

  const key = messagesKey(userId);
  const stored = await env.ORDERS_KV.get(key, 'json');
  const items = Array.isArray(stored?.items) ? stored.items : [];

  items.push({
    role,
    text: String(text).slice(0, 500),
    name: String(name || '').slice(0, 80),
    at: new Date().toISOString()
  });

  await env.ORDERS_KV.put(
    key,
    JSON.stringify({ items: items.slice(-30) }),
    { expirationTtl: 90 * 24 * 60 * 60 }
  );
}

async function notifyWatchers(env, productId, title, price) {
  const list = await env.ORDERS_KV.list({ prefix: `watch:${productId}:` });
  if (!list.keys.length) return 0;

  const text = [
    `🔥 ${title || 'Товар'} снова в наличии${price ? ` — ${price} ₽` : ''}!`,
    'Успейте заказать, пока не разобрали.',
    `https://vegnette.github.io/pf-store/?product=${productId}`
  ].join('\n');

  const token = env.BOT_TOKEN_MAIN || env.BOT_TOKEN;
  let sent = 0;

  for (const key of list.keys) {
    const watcher = await env.ORDERS_KV.get(key.name, 'json');
    if (watcher?.id && await sendTelegram(env, token, watcher.id, text)) sent += 1;
    await env.ORDERS_KV.delete(key.name);
  }

  return sent;
}

// Названия и цены всех видимых товаров — для напоминаний о корзине.
async function buildProductCatalogMap(env) {
  const overrides = await getProductOverrides(env);
  const custom = await getCustomProducts(env);
  const map = new Map();

  Object.entries(BASE_PRODUCT_TITLES).forEach(([id, title]) => {
    const price = Number(overrides[id]?.price) || Number(BASE_PRICES[id]) || 0;
    map.set(String(id), {
      title: String(overrides[id]?.title || title),
      price,
      category: BASE_PRODUCT_CATEGORIES[id] || ''
    });
  });

  custom.forEach(product => {
    const id = String(product.id);
    const price = Number(overrides[id]?.price) || Number(product.price) || 0;
    map.set(id, {
      title: String(overrides[id]?.title || product.title || 'Товар'),
      price,
      category: String(product.category || '')
    });
  });

  // Комплекты тоже умеют лежать в корзине — напоминаниям и рассылкам нужно
  // их название и цена, но в /catalog и склад они по-прежнему не попадают.
  const kits = await getKitRecords(env);
  kits.forEach(kit => {
    const id = String(kit.id);
    map.set(id, {
      title: String(kit.title || 'Комплект'),
      price: Number(kit.price) || 0,
      category: String(kit.category || '')
    });
  });

  return map;
}

// Раз в час: напоминаем о корзинах, которые ждут больше часа.
async function sendCartReminders(env) {
  const list = await env.ORDERS_KV.list({ prefix: 'cart:' });
  if (!list.keys.length) return 0;

  const now = Date.now();
  const managers = managerIds(env);
  const catalog = await buildProductCatalogMap(env);
  const token = env.BOT_TOKEN_MAIN || env.BOT_TOKEN;
  let sent = 0;

  for (const key of list.keys) {
    const userId = key.name.slice(5);
    if (!userId || managers.includes(String(userId))) continue;

    const cart = await env.ORDERS_KV.get(key.name, 'json');
    const items = Array.isArray(cart?.items) ? cart.items : [];

    if (!items.length) {
      await env.ORDERS_KV.delete(key.name);
      continue;
    }

    const at = new Date(cart.at || 0).getTime();
    if (!Number.isFinite(at) || now - at < CART_REMINDER_AFTER_MS) continue;

    const notifiedAt = cart.notifiedAt ? new Date(cart.notifiedAt).getTime() : 0;
    if (notifiedAt && now - notifiedAt < CART_REMINDER_COOLDOWN_MS) continue;

    const lines = ['🛒 Корзина ждёт вас в PF Store', ''];
    let total = 0;
    let count = 0;

    for (const item of items.slice(0, 5)) {
      const info = catalog.get(String(item.id));
      const qty = Math.max(1, Math.min(99, Math.round(Number(item.qty) || 1)));
      if (!info || !info.price) continue;

      total += info.price * qty;
      count += qty;
      lines.push(`• ${info.title} × ${qty} — ${formatMoney(info.price * qty)}`);
    }

    if (!count) {
      await env.ORDERS_KV.delete(key.name);
      continue;
    }

    if (items.length > 5) lines.push(`…и ещё ${items.length - 5} поз.`);
    lines.push('', `Итого: ${formatMoney(total)}`);
    lines.push('Оформите заказ, пока товар не разобрали.');

    const ok = await sendTelegram(env, token, userId, lines.join('\n'), {
      inline_keyboard: [[{
        text: 'Вернуться в корзину',
        web_app: { url: `${STORE_URL}?view=cart` }
      }]]
    });

    // Помечаем попытку даже при ошибке, чтобы не писать каждый час.
    await env.ORDERS_KV.put(
      key.name,
      JSON.stringify({ ...cart, notifiedAt: new Date().toISOString() }),
      { expirationTtl: CART_TTL_SECONDS }
    );

    if (ok) sent += 1;
  }

  return sent;
}

// --- БРОНИ И РАССЫЛКИ ---

function formatBarnaulTime(value) {
  const ms = typeof value === 'number' ? value : new Date(value || 0).getTime();
  if (!Number.isFinite(ms)) return '—';
  const shifted = new Date(ms + 7 * 60 * 60 * 1000);
  return [
    String(shifted.getUTCHours()).padStart(2, '0'),
    String(shifted.getUTCMinutes()).padStart(2, '0')
  ].join(':');
}

function formatBarnaulDateTime(value) {
  const ms = typeof value === 'number' ? value : new Date(value || 0).getTime();
  if (!Number.isFinite(ms)) return '—';
  const shifted = new Date(ms + 7 * 60 * 60 * 1000);
  return [
    String(shifted.getUTCDate()).padStart(2, '0'),
    String(shifted.getUTCMonth() + 1).padStart(2, '0'),
    `${formatBarnaulTime(ms)}`
  ].join('.');
}

function formatBarnaulDate(value) {
  const ms = typeof value === 'number' ? value : new Date(value || 0).getTime();
  if (!Number.isFinite(ms)) return '—';
  const shifted = new Date(ms + 7 * 60 * 60 * 1000);
  return [
    String(shifted.getUTCDate()).padStart(2, '0'),
    String(shifted.getUTCMonth() + 1).padStart(2, '0'),
    shifted.getUTCFullYear()
  ].join('.');
}

async function adjustStock(env, productId, delta) {
  const key = stockKey(productId);
  const raw = await env.ORDERS_KV.get(key);
  if (raw === null) return null;

  const next = Math.max(0, Math.min(999, (Number(raw) || 0) + delta));
  await env.ORDERS_KV.put(key, String(next));
  if (delta) await purgeStorefrontCache(WORKER_URL);
  return next;
}

// Снимаем просроченные брони и возвращаем товар в наличие.
// Заявка без подтверждения живёт 24 часа; активная бронь — 24 часа с оплаты.
async function releaseExpiredReservations(env) {
  const list = await env.ORDERS_KV.list({ prefix: 'reserve:' });
  if (!list.keys.length) return 0;

  const now = Date.now();
  let released = 0;

  for (const key of list.keys) {
    const reservation = await env.ORDERS_KV.get(key.name, 'json');
    if (!reservation || !['pending', 'active'].includes(reservation.status)) continue;

    const expiresAt = reservation.status === 'active'
      ? new Date(reservation.expiresAt || 0).getTime()
      : new Date(reservation.createdAt || 0).getTime() + RESERVATION_TTL_MS;
    if (!Number.isFinite(expiresAt) || expiresAt > now) continue;

    const wasActive = reservation.status === 'active';
    if (wasActive) {
      await adjustStock(env, reservation.productId, 1);
    }
    reservation.status = 'expired';
    reservation.expiredAt = new Date().toISOString();
    await env.ORDERS_KV.put(key.name, JSON.stringify(reservation), {
      expirationTtl: RESERVATION_TTL_SECONDS
    });

    await sendTelegramAny(
      env,
      reservation.user?.id,
      wasActive
        ? `⌛ Бронь на «${reservation.productTitle}» истекла в ${formatBarnaulTime(expiresAt)}. Предоплату вернёт менеджер.`
        : `⌛ Заявка на бронь «${reservation.productTitle}» истекла. Если товар ещё нужен — оформите бронь снова.`
    );

    if (reservation.managerChatId) {
      await sendTelegramAny(
        env,
        reservation.managerChatId,
        `⌛ Бронь истекла: ${reservation.productTitle} — ${reservation.user?.name || 'клиент'}.${wasActive ? ' Товар снова в наличии.' : ''}`
      );
    }

    released += 1;
  }

  return released;
}

function segmentLabel(key) {
  const found = BROADCAST_SEGMENTS.find(segment => segment.key === key);
  if (found) return found.label;
  if (String(key).startsWith('cat:')) return `Покупали ${PRODUCT_CATEGORY_LABELS[String(key).slice(4)] || 'категорию'}`;
  return String(key);
}

async function buildBroadcastAudience(env, segment) {
  const managers = new Set(managerIds(env));
  const ids = [];
  const add = value => {
    const id = String(value || '').trim();
    if (/^\d{1,20}$/.test(id) && !managers.has(id) && !ids.includes(id)) ids.push(id);
  };

  if (segment === 'all') {
    (await listBroadcastUserIds(env)).forEach(add);
    return ids;
  }

  if (segment === 'favorites') {
    (await env.ORDERS_KV.list({ prefix: 'fav:' })).keys.forEach(key => add(key.name.slice(4)));
    return ids;
  }

  if (segment === 'cart') {
    (await env.ORDERS_KV.list({ prefix: 'cart:' })).keys.forEach(key => add(key.name.slice(5)));
    return ids;
  }

  if (segment === 'watch') {
    (await env.ORDERS_KV.list({ prefix: 'watch:' })).keys.forEach(key => add(key.name.split(':').pop()));
    return ids;
  }

  const orders = (await listOrders(env)).filter(order => !isTestOrder(order) && order.user?.id);
  const category = segment.startsWith('cat:') ? segment.slice(4) : '';
  const catalog = category ? await buildProductCatalogMap(env) : null;

  const lastOrderByUser = new Map();
  orders.forEach(order => {
    const id = String(order.user.id);
    const at = new Date(order.createdAt || order.updatedAt || 0).getTime();
    if (!lastOrderByUser.has(id) || at > lastOrderByUser.get(id)) lastOrderByUser.set(id, at);
  });

  orders.forEach(order => {
    const userId = String(order.user.id);
    let matches = false;

    if (segment === 'buyers') {
      matches = true;
    } else if (segment === 'inactive30') {
      const last = lastOrderByUser.get(userId) || 0;
      matches = Date.now() - last > 30 * 24 * 60 * 60 * 1000;
    } else if (category) {
      matches = (order.items || []).some(item => {
        const itemCategory = String(item.category || '') || catalog?.get(String(item.id))?.category || '';
        return itemCategory === category;
      });
    }

    if (matches) add(userId);
  });

  return ids;
}

async function processBroadcastJob(env, jobId) {
  const key = broadcastKey(jobId);
  const job = await env.ORDERS_KV.get(key, 'json');
  if (!job || !Array.isArray(job.userIds) || !job.userIds.length) return null;

  const start = Number(job.index) || 0;
  const batch = job.userIds.slice(start, start + BROADCAST_BATCH_SIZE);
  if (!batch.length) {
    await env.ORDERS_KV.delete(key);
    return job;
  }

  const token = env.BOT_TOKEN_MAIN || env.BOT_TOKEN;
  const keyboard = {
    inline_keyboard: [[{ text: 'Открыть магазин', web_app: { url: STORE_URL } }]]
  };

  let sent = 0;
  let failed = 0;

  await Promise.all(batch.map(async userId => {
    if (await sendTelegram(env, token, userId, job.text, keyboard)) sent += 1;
    else failed += 1;
  }));

  job.index = start + batch.length;
  job.sent = (Number(job.sent) || 0) + sent;
  job.failed = (Number(job.failed) || 0) + failed;

  if (job.index >= job.userIds.length) {
    await env.ORDERS_KV.delete(key);
    await sendTelegramAny(
      env,
      job.managerId,
      `📣 Рассылка завершена.\nСегмент: ${segmentLabel(job.segment)}\nОтправлено: ${job.sent}\nОшибок: ${job.failed}`
    );
  } else {
    await env.ORDERS_KV.put(key, JSON.stringify(job), {
      expirationTtl: BROADCAST_TTL_SECONDS
    });
  }

  return job;
}

async function processBroadcasts(env) {
  const list = await env.ORDERS_KV.list({ prefix: 'broadcast:' });
  for (const key of list.keys) {
    await processBroadcastJob(env, key.name.slice('broadcast:'.length));
  }
}

async function reservationsReply(env) {
  const list = await env.ORDERS_KV.list({ prefix: 'reserve:' });
  const active = [];

  for (const key of list.keys) {
    const reservation = await env.ORDERS_KV.get(key.name, 'json');
    if (!reservation || !['pending', 'active'].includes(reservation.status)) continue;
    active.push(reservation);
  }

  if (!active.length) return '🔒 Активных броней нет.';

  active.sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
  const lines = ['🔒 Брони'];

  active.slice(0, 15).forEach(reservation => {
    const status = reservation.status === 'active'
      ? `до ${formatBarnaulTime(reservation.expiresAt)}`
      : 'ждёт предоплату';
    lines.push(`• ${reservation.productTitle} — ${reservation.user?.name || 'клиент'}, ${status}, депозит ${formatMoney(reservation.deposit)}`);
  });

  if (active.length > 15) lines.push(`…и ещё ${active.length - 15}`);
  return lines.join('\n');
}

// --- ИНБОКС И ИСТОРИЯ ДЕЙСТВИЙ ---

async function logManagerAction(env, actor, type, summary) {
  if (!actor?.id) return;

  try {
    const at = new Date().toISOString();
    const id = crypto.randomUUID();
    await env.ORDERS_KV.put(`action:${at}:${id}`, JSON.stringify({
      id,
      at,
      type,
      summary,
      actor: {
        id: actor.id,
        name: actor.first_name || actor.name || '',
        username: actor.username || ''
      }
    }), { expirationTtl: 90 * 24 * 60 * 60 });
  } catch (error) {
    console.error('action_log_failed', String(error?.message || error));
  }
}

async function listManagerActions(env, limit = 50) {
  const list = await env.ORDERS_KV.list({ prefix: 'action:' });
  const names = list.keys.map(key => key.name).sort().reverse().slice(0, limit);
  const actions = await Promise.all(names.map(name => env.ORDERS_KV.get(name, 'json')));
  return actions.filter(Boolean);
}

async function buildManagerInbox(env) {
  const now = Date.now();
  const orders = (await listOrders(env)).filter(order => !isTestOrder(order));
  const newOrders = orders
    .filter(order => normalizeStatus(order.status) === 'created')
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

  const reservations = [];
  const reserveList = await env.ORDERS_KV.list({ prefix: 'reserve:' });
  for (const key of reserveList.keys) {
    const reservation = await env.ORDERS_KV.get(key.name, 'json');
    if (reservation && ['pending', 'active'].includes(reservation.status)) reservations.push(reservation);
  }
  const pendingReservations = reservations.filter(item => item.status === 'pending');
  const activeReservations = reservations.filter(item => item.status === 'active');

  const reviewList = await env.ORDERS_KV.list({ prefix: 'review:' });
  const reviews = (await Promise.all(reviewList.keys.map(key => env.ORDERS_KV.get(key.name, 'json'))))
    .filter(Boolean)
    .sort((a, b) => new Date(b.at || 0) - new Date(a.at || 0));
  const recentReviews = reviews.filter(review => now - new Date(review.at || 0).getTime() < 7 * 24 * 60 * 60 * 1000);

  const catalog = await buildProductCatalogMap(env);
  const hidden = new Set(await getHiddenProducts(env));
  const lowStock = [];
  const stockList = await env.ORDERS_KV.list({ prefix: 'stock:' });
  for (const key of stockList.keys) {
    const productId = key.name.slice('stock:'.length);
    if (hidden.has(productId)) continue;
    const stock = Number(await env.ORDERS_KV.get(key.name));
    if (!Number.isFinite(stock)) continue;
    if (stock > 1) continue;

    const info = catalog.get(productId);
    lowStock.push({
      id: productId,
      title: info?.title || `Товар ${productId}`,
      stock
    });
  }
  lowStock.sort((a, b) => a.stock - b.stock);

  const messages = [];
  const messageList = await env.ORDERS_KV.list({ prefix: 'msgs:' });
  for (const key of messageList.keys) {
    const record = await env.ORDERS_KV.get(key.name, 'json');
    const items = Array.isArray(record?.items) ? record.items : [];
    const buyerMessage = [...items].reverse().find(item => item.role === 'buyer');
    if (!buyerMessage) continue;
    const at = new Date(buyerMessage.at || 0).getTime();
    if (!Number.isFinite(at) || now - at > 48 * 60 * 60 * 1000) continue;
    messages.push({
      userId: key.name.slice('msgs:'.length),
      name: buyerMessage.name || 'Клиент',
      text: buyerMessage.text || '',
      at: buyerMessage.at
    });
  }
  messages.sort((a, b) => new Date(b.at || 0) - new Date(a.at || 0));

  const titles = new Map(
    [...catalog.entries()].map(([id, info]) => [String(id), info.title])
  );

  return {
    orders: {
      count: newOrders.length,
      latest: newOrders.slice(0, 3).map(order => ({
        id: order.id,
        total: Number(order.total) || 0,
        name: order.customer?.name || order.user?.first_name || 'Покупатель',
        at: order.createdAt || order.updatedAt
      }))
    },
    reservations: {
      pending: pendingReservations.length,
      active: activeReservations.length,
      latest: reservations
        .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
        .slice(0, 3)
        .map(reservation => ({
          id: reservation.id,
          title: reservation.productTitle,
          name: reservation.user?.name || 'Клиент',
          status: reservation.status,
          deposit: reservation.deposit,
          expiresAt: reservation.expiresAt
        }))
    },
    reviews: {
      count: recentReviews.length,
      latest: recentReviews.slice(0, 3).map(review => ({
        id: review.id,
        productId: review.productId,
        productTitle: titles.get(String(review.productId)) || `Товар ${review.productId}`,
        author: review.author?.name || 'Клиент',
        rating: Number(review.rating) || 0,
        text: review.text
      }))
    },
    messages: {
      count: messages.length,
      latest: messages.slice(0, 3)
    },
    stock: {
      count: lowStock.length,
      latest: lowStock.slice(0, 5)
    },
    total: newOrders.length + pendingReservations.length + lowStock.length
  };
}

// --- ПФ ПАНЕЛЬ: КЛИЕНТЫ, ФИНАНСЫ, БРОНИ, КОНТЕНТ, ДИАГНОСТИКА ---

async function readJsonEntries(env, prefix) {
  const list = await env.ORDERS_KV.list({ prefix });
  const items = await Promise.all(list.keys.map(key => env.ORDERS_KV.get(key.name, 'json')));
  return list.keys.map((key, index) => ({ key: key.name, value: items[index] })).filter(item => item.value);
}

const CRM_TAGS_DEFAULT = ['vip', 'постоянный', 'новый', 'опт', 'отзыв', 'долг'];

function normalizeCrmTags(raw) {
  const list = Array.isArray(raw) ? raw : String(raw || '').split(',');
  const seen = new Set();
  const tags = [];
  list.forEach(tag => {
    const value = String(tag || '').replace(/[#,]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 30);
    if (!value) return;
    const key = value.toLowerCase();
    if (seen.has(key) || tags.length >= MAX_CRM_TAGS) return;
    seen.add(key);
    tags.push(value);
  });
  return tags;
}

async function buildCustomersList(env, orders) {
  const map = new Map();
  const ensure = id => {
    const key = String(id);
    let customer = map.get(key);
    if (!customer) {
      customer = {
        id: key,
        name: '',
        username: '',
        phone: '',
        orders: 0,
        canceled: 0,
        total: 0,
        lastOrderAt: null,
        lastItems: [],
        tags: [],
        note: '',
        favoritesCount: 0,
        warrantyUntil: null
      };
      map.set(key, customer);
    }
    return customer;
  };

  const sortedOrders = [...orders].sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
  sortedOrders.forEach(order => {
    if (!order || isTestOrder(order)) return;
    const id = String(order.user?.id || '');
    if (!/^\d{1,20}$/.test(id)) return;
    const customer = ensure(id);
    const name = order.customer?.name
      || [order.user?.first_name, order.user?.last_name].filter(Boolean).join(' ')
      || '';
    if (name) customer.name = name;
    if (order.user?.username) customer.username = String(order.user.username);
    if (order.customer?.phone) customer.phone = String(order.customer.phone);
    const status = normalizeStatus(order.status);
    if (status === 'canceled') {
      customer.canceled += 1;
    } else {
      customer.orders += 1;
      customer.total += Number(order.total) || 0;
    }
    const at = order.createdAt || order.updatedAt || null;
    if (at && (!customer.lastOrderAt || new Date(at) >= new Date(customer.lastOrderAt))) {
      customer.lastOrderAt = at;
      customer.lastItems = (order.items || []).slice(0, 5).map(item => String(item.title || 'Товар'));
    }
    if (order.warrantyUntil && (!customer.warrantyUntil || new Date(order.warrantyUntil) > new Date(customer.warrantyUntil))) {
      customer.warrantyUntil = order.warrantyUntil;
    }
  });

  const users = await readJsonEntries(env, 'user:');
  users.forEach(({ key, value }) => {
    const id = key.slice('user:'.length);
    if (!/^\d{1,20}$/.test(id)) return;
    const customer = ensure(id);
    const profile = value || {};
    const name = [profile.name, profile.first_name, profile.last_name].filter(Boolean).join(' ').trim();
    if (name && !customer.name) customer.name = name;
    if (profile.username && !customer.username) customer.username = String(profile.username);
  });

  const crmRecords = await readJsonEntries(env, 'crm:');
  crmRecords.forEach(({ key, value }) => {
    const id = key.slice('crm:'.length);
    if (!/^\d{1,20}$/.test(id)) return;
    const customer = ensure(id);
    customer.tags = normalizeCrmTags(value?.tags);
    customer.note = String(value?.note || '').slice(0, MAX_CRM_NOTE);
    customer.crmUpdatedAt = value?.updatedAt || null;
  });

  const favorites = await readJsonEntries(env, 'fav:');
  favorites.forEach(({ key, value }) => {
    const id = key.slice('fav:'.length);
    if (!/^\d{1,20}$/.test(id)) return;
    const customer = ensure(id);
    customer.favoritesCount = Array.isArray(value?.ids) ? value.ids.length : 0;
    if (!customer.name && value?.name) customer.name = String(value.name);
    if (!customer.username && value?.username) customer.username = String(value.username);
  });

  return [...map.values()]
    .map(customer => ({
      ...customer,
      name: customer.name || (customer.username ? `@${customer.username}` : `Клиент ${customer.id}`)
    }))
    .sort((a, b) => (
      new Date(b.lastOrderAt || 0) - new Date(a.lastOrderAt || 0)
      || b.total - a.total
      || String(a.id).localeCompare(String(b.id))
    ))
    .slice(0, 150);
}

async function collectReservations(env) {
  const entries = await readJsonEntries(env, 'reserve:');
  const now = Date.now();
  return entries
    .map(({ value }) => value)
    .filter(item => item && ['pending', 'active'].includes(item.status))
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
    .slice(0, 100)
    .map(item => {
      const createdMs = new Date(item.createdAt || 0).getTime();
      const expiresAt = item.status === 'active'
        ? item.expiresAt
        : new Date(createdMs + RESERVATION_TTL_MS).toISOString();
      const leftMs = new Date(expiresAt).getTime() - now;
      return {
        id: item.id,
        productId: item.productId,
        productTitle: item.productTitle || 'Товар',
        price: Number(item.price) || 0,
        deposit: Number(item.deposit) || 0,
        status: item.status,
        createdAt: item.createdAt,
        expiresAt,
        hoursLeft: Math.max(0, Math.round((leftMs / (60 * 60 * 1000)) * 10) / 10),
        user: {
          id: item.user?.id || '',
          name: item.user?.name || 'Клиент',
          username: item.user?.username || ''
        }
      };
    });
}

async function collectWarranties(env) {
  const entries = await readJsonEntries(env, 'warranty:');
  const now = Date.now();
  return entries
    .map(({ value }) => value)
    .filter(record => record && record.until)
    .map(record => {
      const untilMs = new Date(record.until).getTime();
      return {
        id: record.id,
        userId: record.userId,
        titles: Array.isArray(record.titles) ? record.titles : [],
        until: record.until,
        remindedAt: record.remindedAt || null,
        daysLeft: Number.isFinite(untilMs) ? Math.ceil((untilMs - now) / (24 * 60 * 60 * 1000)) : 0
      };
    })
    .filter(record => new Date(record.until).getTime() >= now - 7 * 24 * 60 * 60 * 1000)
    .sort((a, b) => new Date(a.until) - new Date(b.until))
    .slice(0, 100);
}

async function collectContentPlan(env) {
  const entries = await readJsonEntries(env, 'content:');
  return entries
    .map(({ value }) => value)
    .filter(item => item && item.id)
    .sort((a, b) => new Date(a.remindAt || 0) - new Date(b.remindAt || 0))
    .slice(0, 120);
}

function financeSummary(list) {
  const active = list.filter(order => normalizeStatus(order.status) !== 'canceled');
  const revenue = active.reduce((sum, order) => sum + (Number(order.total) || 0), 0);
  const cost = active.reduce((sum, order) => sum + (Number(order._cost) || 0), 0);
  const profit = revenue - cost;
  return {
    orders: active.length,
    revenue: Math.round(revenue),
    cost: Math.round(cost),
    profit: Math.round(profit),
    margin: revenue > 0 ? Math.round((profit / revenue) * 1000) / 10 : 0,
    avgCheck: active.length ? Math.round(revenue / active.length) : 0
  };
}

async function buildPanelData(env, days = 7) {
  const now = Date.now();
  const todayStart = barnaulDayRange(now).start;
  const weekStart = now - 7 * 24 * 60 * 60 * 1000;
  const monthKey = barnaulDateKey(now).slice(0, 7);

  const [ordersRaw, reservations, costs, settings, contentPlan, warranties, productOverrides, stock, hidden, custom, kitRecords] = await Promise.all([
    listOrders(env),
    collectReservations(env),
    getCostMap(env),
    getPanelSettings(env),
    collectContentPlan(env),
    collectWarranties(env),
    getProductOverrides(env),
    getStockOverrides(env),
    getHiddenProducts(env),
    getCustomProducts(env),
    getKitRecords(env)
  ]);

  const orders = ordersRaw.filter(order => !isTestOrder(order));
  const hiddenSet = new Set(hidden.map(String));
  const kitCost = new Map();
  kitRecords.forEach(kit => {
    const cost = (Array.isArray(kit.components) ? kit.components : []).reduce((sum, component) => {
      const id = String(component?.productId ?? component?.id ?? '');
      const qty = Math.max(1, Math.round(Number(component?.qty) || 1));
      return sum + (Number(costs[id]) || 0) * qty;
    }, 0);
    kitCost.set(String(kit.id), cost);
  });

  const itemUnitCost = item => {
    const id = String(item?.id ?? '');
    if (kitCost.has(id)) return kitCost.get(id);
    return Number(costs[id]) || 0;
  };

  const ordersWithCost = orders.map(order => ({
    ...order,
    _cost: (Array.isArray(order.items) ? order.items : []).reduce((sum, item) => {
      const qty = Math.max(1, Math.round(Number(item?.qty) || 1));
      return sum + itemUnitCost(item) * qty;
    }, 0)
  }));

  const todayOrders = ordersWithCost.filter(order => new Date(order.createdAt || 0).getTime() >= todayStart);
  const weekOrders = ordersWithCost.filter(order => new Date(order.createdAt || 0).getTime() >= weekStart);
  const monthOrders = ordersWithCost.filter(order => barnaulDateKey(new Date(order.createdAt || 0).getTime()).slice(0, 7) === monthKey);

  const lookup = buildComponentLookup({ stock, custom, productOverrides, hidden });
  const resolvedKits = resolveKits(kitRecords, lookup);

  const productRows = [];
  Object.entries(BASE_PRODUCT_TITLES).forEach(([id, fallbackTitle]) => {
    if (hiddenSet.has(String(id))) return;
    const override = productOverrides[id] && typeof productOverrides[id] === 'object' ? productOverrides[id] : {};
    const price = Number(override.price) > 0 ? Number(override.price) : Number(BASE_PRICES[id]) || 0;
    const cost = Number(costs[id]) || 0;
    const stockQty = Number.isFinite(Number(stock[id])) ? Number(stock[id]) : 0;
    productRows.push({
      id: String(id), title: String(override.title || fallbackTitle), category: BASE_PRODUCT_CATEGORIES[id] || 'accessories',
      price, cost, stock: stockQty, kit: false, visible: true,
      marginRub: price - cost, marginPct: price > 0 ? Math.round(((price - cost) / price) * 1000) / 10 : 0,
      maxDiscountPct: price > 0 ? Math.max(0, Math.round(((price - cost) / price) * 1000) / 10) : 0
    });
  });
  custom.forEach(product => {
    if (!product || product.kit) return;
    const id = String(product.id);
    if (hiddenSet.has(id)) return;
    const override = productOverrides[id] && typeof productOverrides[id] === 'object' ? productOverrides[id] : {};
    const price = Number(override.price) > 0 ? Number(override.price) : Number(product.price) || 0;
    const cost = Number(costs[id]) || 0;
    const stockQty = Number(product.stock) || 0;
    productRows.push({
      id, title: String(override.title || product.title || 'Товар'), category: String(product.category || 'accessories'),
      price, cost, stock: stockQty, kit: false, visible: true,
      marginRub: price - cost, marginPct: price > 0 ? Math.round(((price - cost) / price) * 1000) / 10 : 0,
      maxDiscountPct: price > 0 ? Math.max(0, Math.round(((price - cost) / price) * 1000) / 10) : 0
    });
  });
  resolvedKits.forEach(kit => {
    if (kit.invalid) return;
    const id = String(kit.id);
    const price = Number(kit.price) || 0;
    const cost = Number(kitCost.get(id)) || 0;
    productRows.push({
      id, title: kit.title, category: kit.category, price, cost, stock: Number(kit.stock) || 0, kit: true, visible: true,
      marginRub: price - cost, marginPct: price > 0 ? Math.round(((price - cost) / price) * 1000) / 10 : 0,
      maxDiscountPct: price > 0 ? Math.max(0, Math.round(((price - cost) / price) * 1000) / 10) : 0
    });
  });

  const stockRows = productRows.filter(item => !item.kit && item.stock > 0);
  const stockCost = stockRows.reduce((sum, item) => sum + item.cost * item.stock, 0);
  const stockRetail = stockRows.reduce((sum, item) => sum + item.price * item.stock, 0);

  const customers = await buildCustomersList(env, orders);
  const newOrders = orders.filter(order => normalizeStatus(order.status) === 'created').length;
  const pendingReservations = reservations.filter(item => item.status === 'pending').length;
  const activeReservations = reservations.filter(item => item.status === 'active').length;
  const lowStock = productRows.filter(item => !item.kit && item.stock <= 1).length;
  const warrantiesSoon = warranties.filter(item => item.daysLeft <= WARRANTY_REMINDER_DAYS && item.daysLeft >= 0).length;
  const contentUpcoming = contentPlan.filter(item => !item.sentAt && new Date(item.remindAt || 0).getTime() >= now - 60 * 60 * 1000).length;
  const weekFinance = financeSummary(weekOrders);

  return {
    generatedAt: new Date().toISOString(),
    settings,
    costs,
    overview: {
      newOrders,
      pendingReservations,
      activeReservations,
      lowStock,
      customers: customers.length,
      warrantiesSoon,
      contentUpcoming,
      revenueWeek: weekFinance.revenue,
      profitWeek: weekFinance.profit
    },
    reservations,
    warranties,
    contentPlan,
    customers,
    products: productRows,
    finance: {
      today: financeSummary(todayOrders),
      week: weekFinance,
      month: financeSummary(monthOrders),
      all: financeSummary(ordersWithCost),
      stockCost: Math.round(stockCost),
      stockRetail: Math.round(stockRetail),
      stockPotentialProfit: Math.round(stockRetail - stockCost),
      recentOrders: ordersWithCost
        .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
        .slice(0, 15)
        .map(order => ({
          id: order.id,
          createdAt: order.createdAt,
          status: normalizeStatus(order.status),
          total: Number(order.total) || 0,
          cost: Math.round(Number(order._cost) || 0),
          profit: Math.round((Number(order.total) || 0) - (Number(order._cost) || 0)),
          items: (order.items || []).map(item => `${item.title} × ${item.qty}`).slice(0, 5)
        }))
    }
  };
}

async function buildDiagnostics(env, origin) {
  const checks = [];
  const token = managerToken(env);

  let kvOk = true;
  const started = Date.now();
  try {
    await env.ORDERS_KV.get('webhookstate');
  } catch (error) {
    kvOk = false;
  }
  checks.push({
    key: 'kv',
    label: 'Cloudflare KV',
    status: kvOk ? 'ok' : 'fail',
    detail: kvOk ? `Чтение работает · ${Date.now() - started} мс` : 'KV недоступен'
  });

  const hasMain = Boolean(env.BOT_TOKEN_MAIN);
  const hasKvBinding = Boolean(env.ORDERS_KV);
  const managerCount = managerIds(env).length;
  checks.push({
    key: 'env',
    label: 'Секреты и доступы',
    status: hasMain && hasKvBinding && managerCount > 0 ? 'ok' : 'fail',
    detail: `BOT_TOKEN_MAIN: ${hasMain ? 'есть' : 'нет'} · KV: ${hasKvBinding ? 'есть' : 'нет'} · менеджеров: ${managerCount}`
  });

  if (token) {
    try {
      const response = await fetch(`https://api.telegram.org/bot${token}/getMe`);
      const data = await response.json().catch(() => null);
      if (data?.ok) {
        checks.push({
          key: 'bot',
          label: 'Telegram-бот',
          status: 'ok',
          detail: data.result?.username ? `@${data.result.username}` : 'Отвечает'
        });
      } else {
        checks.push({
          key: 'bot',
          label: 'Telegram-бот',
          status: 'fail',
          detail: data?.description || `HTTP ${response.status}`
        });
      }
    } catch (error) {
      checks.push({ key: 'bot', label: 'Telegram-бот', status: 'fail', detail: 'Нет связи с Bot API' });
    }

    try {
      const response = await fetch(`https://api.telegram.org/bot${token}/getWebhookInfo`);
      const data = await response.json().catch(() => null);
      const info = data?.result || {};
      const expected = `${origin}/telegram`;
      const url = String(info.url || '');
      const updates = Array.isArray(info.allowed_updates) ? info.allowed_updates : [];
      let status = 'ok';
      let detail = 'Вебхук настроен';
      if (!url) {
        status = 'warn';
        detail = 'Вебхук ещё не установлен — придёт первое сообщение и настроится';
      } else if (url !== expected) {
        status = 'warn';
        detail = `Вебхук смотрит на ${url}`;
      } else if (updates.length && !updates.includes('callback_query')) {
        status = 'warn';
        detail = 'Вебхук не принимает callback_query — кнопки могут не работать';
      }
      if (info.last_error_message) {
        status = 'warn';
        detail = `Последняя ошибка: ${String(info.last_error_message).slice(0, 80)}`;
      }
      checks.push({ key: 'webhook', label: 'Вебхук Telegram', status, detail });
    } catch (error) {
      checks.push({ key: 'webhook', label: 'Вебхук Telegram', status: 'warn', detail: 'Не удалось проверить' });
    }
  } else {
    checks.push({ key: 'bot', label: 'Telegram-бот', status: 'fail', detail: 'Нет токена' });
  }

  try {
    const [customList, kitList] = await Promise.all([
      env.ORDERS_KV.list({ prefix: 'custom:' }),
      env.ORDERS_KV.list({ prefix: 'kit:' })
    ]);
    checks.push({
      key: 'catalog',
      label: 'Каталог и комплекты',
      status: 'ok',
      detail: `товаров: ${customList.keys.length} · комплектов: ${kitList.keys.length}`
    });
  } catch (error) {
    checks.push({ key: 'catalog', label: 'Каталог и комплекты', status: 'warn', detail: 'Не удалось посчитать' });
  }

  checks.push({
    key: 'cache',
    label: 'Кеш витрины',
    status: 'ok',
    detail: `Версия v${STOREFRONT_CACHE_VERSION} · TTL ${Math.round(STOREFRONT_CACHE_TTL_SECONDS / 60)} мин`
  });

  const aiReady = Boolean(env.AI && typeof env.AI.run === 'function');
  checks.push({
    key: 'ai',
    label: 'Нейросеть для постов',
    status: aiReady ? 'ok' : 'warn',
    detail: aiReady
      ? 'Cloudflare Workers AI подключён · бесплатный дневной лимит'
      : 'Не подключён — работает обычный генератор по товару'
  });

  checks.push({
    key: 'cron',
    label: 'Расписание',
    status: 'ok',
    detail: 'Брони и рассылки каждые 15 мин · контент и корзины каждый час · отчёт и гарантия в 21:00'
  });

  const overall = checks.some(item => item.status === 'fail')
    ? 'fail'
    : (checks.some(item => item.status === 'warn') ? 'warn' : 'ok');

  return { checkedAt: new Date().toISOString(), overall, checks };
}

// Постоянная база пользователей бота для рассылки о новых товарах.
async function registerBotUser(env, userId, profile = {}) {
  const id = String(userId || '').trim();
  if (!/^\d+$/.test(id)) return;

  const name = String(profile.first_name || '').slice(0, 80);
  const username = String(profile.username || '').slice(0, 80);
  const key = `user:${id}`;

  // Не перезаписываем запись на каждое сообщение: чтение дешевле записи KV.
  const existing = await env.ORDERS_KV.get(key, 'json');
  if (existing && String(existing.name || '') === name && String(existing.username || '') === username) {
    return;
  }

  await env.ORDERS_KV.put(key, JSON.stringify({
    id: Number(id),
    name,
    username,
    at: new Date().toISOString()
  }));
}

// Собираем аудиторию из всех мест, где остаётся ID покупателя:
// сообщения боту, избранное, подписки на наличие и заказы.
async function listBroadcastUserIds(env) {
  const ids = new Set();

  for (const prefix of ['user:', 'fav:', 'msgs:']) {
    const list = await env.ORDERS_KV.list({ prefix });
    for (const key of list.keys) {
      const id = key.name.slice(prefix.length);
      if (/^\d+$/.test(id)) ids.add(id);
    }
  }

  const watches = await env.ORDERS_KV.list({ prefix: 'watch:' });
  for (const key of watches.keys) {
    const id = key.name.split(':').pop();
    if (/^\d+$/.test(id)) ids.add(id);
  }

  const orders = await listOrders(env);
  for (const order of orders) {
    const id = String(order.user?.id || '');
    if (/^\d+$/.test(id)) ids.add(id);
  }

  for (const id of managerIds(env)) ids.delete(String(id));

  return [...ids];
}

async function broadcastNewProduct(env, product) {
  const token = managerToken(env);
  if (!token || !product?.id) return 0;

  const ids = await listBroadcastUserIds(env);
  if (!ids.length) return 0;

  const lines = [
    '🆕 Новый товар в PF Store',
    '',
    String(product.title || 'Новый товар'),
    `${formatMoney(product.price)}${Number(product.oldPrice) > Number(product.price) ? ` · было ${formatMoney(product.oldPrice)}` : ''}`,
    product.gift_short ? `🎁 ${product.gift_short}` : '',
    Number(product.stock) > 0 ? 'В наличии' : 'Под заказ'
  ].filter(Boolean);

  const text = lines.join('\n');
  const keyboard = {
    inline_keyboard: [[{ text: 'Открыть товар', url: `${STORE_URL}?product=${product.id}` }]]
  };

  let sent = 0;
  for (let index = 0; index < ids.length; index += 20) {
    const chunk = ids.slice(index, index + 20);
    const results = await Promise.all(
      chunk.map(userId => sendTelegram(env, token, userId, text, keyboard))
    );
    sent += results.filter(Boolean).length;
  }

  return sent;
}

// --- ГАРАНТИЯ, АПСЕЙЛ И АВТООТВЕТЫ ---

async function scheduleWarranty(env, { id, userId, titles, until }) {
  if (!id || !userId || !until) return null;
  const record = {
    id: String(id),
    userId: String(userId),
    titles: (Array.isArray(titles) ? titles : []).map(title => String(title || 'Товар')).slice(0, 20),
    until,
    remindedAt: null,
    createdAt: new Date().toISOString()
  };
  await env.ORDERS_KV.put(warrantyKey(id), JSON.stringify(record), {
    expirationTtl: WARRANTY_TTL_SECONDS
  });
  return record;
}

async function scheduleOrderWarranty(env, order) {
  if (!order || isTestOrder(order)) return null;
  if (normalizeStatus(order.status) !== 'received' || !order.user?.id || !order.warrantyUntil) return null;
  return scheduleWarranty(env, {
    id: order.id,
    userId: order.user.id,
    titles: (order.items || []).map(item => item.title || 'Товар'),
    until: order.warrantyUntil
  });
}

async function scheduleReservationWarranty(env, reservation) {
  if (!reservation?.user?.id) return null;
  const deliveredAt = reservation.completedAt || new Date().toISOString();
  const until = new Date(new Date(deliveredAt).getTime() + WARRANTY_DAYS * 24 * 60 * 60 * 1000).toISOString();
  return scheduleWarranty(env, {
    id: `res:${reservation.id}`,
    userId: reservation.user.id,
    titles: [reservation.productTitle || 'Товар'],
    until
  });
}

// Раз в сутки: напоминаем покупателю, что гарантия заканчивается через 2 дня.
async function sendWarrantyReminders(env) {
  const list = await env.ORDERS_KV.list({ prefix: 'warranty:' });
  if (!list.keys.length) return 0;

  const now = Date.now();
  const token = managerToken(env);
  let sent = 0;

  for (const key of list.keys) {
    const record = await env.ORDERS_KV.get(key.name, 'json');
    if (!record || record.remindedAt || !record.userId) continue;

    const untilMs = new Date(record.until || 0).getTime();
    if (!Number.isFinite(untilMs)) continue;
    const daysLeft = (untilMs - now) / (24 * 60 * 60 * 1000);
    if (daysLeft > WARRANTY_REMINDER_DAYS || daysLeft < -0.5) continue;

    const titles = Array.isArray(record.titles) && record.titles.length
      ? record.titles.join(', ')
      : 'покупку';
    const ok = await sendTelegram(
      env,
      token,
      record.userId,
      [
        `⏳ Гарантия на ${titles} заканчивается ${formatBarnaulDate(untilMs)}.`,
        `Если заметили проблему — напишите менеджеру @${MANAGER_USERNAME} до окончания срока.`,
        '',
        'PF Store · гарантия 14 дней'
      ].join('\n'),
      { inline_keyboard: [[{ text: 'Написать менеджеру', url: `https://t.me/${MANAGER_USERNAME}` }]] }
    );

    // Помечаем даже при ошибке отправки, чтобы не писать покупателю ежедневно.
    record.remindedAt = new Date().toISOString();
    await env.ORDERS_KV.put(key.name, JSON.stringify(record), {
      expirationTtl: WARRANTY_TTL_SECONDS
    });
    if (ok) sent += 1;
  }

  return sent;
}

async function sendUpsellOffer(env, order) {
  if (!order || isTestOrder(order) || !order.user?.id) return false;
  const settings = await getPanelSettings(env);
  if (!settings.upsellEnabled) return false;

  const token = managerToken(env);
  if (!token) return false;

  const items = Array.isArray(order.items) ? order.items : [];
  const inOrder = new Set(items.map(item => String(item.id)));
  const custom = await getCustomProducts(env);
  const candidates = custom
    .filter(product => product && !product.kit && Number(product.stock) > 0
      && Number(product.price) > 0 && !inOrder.has(String(product.id)))
    .sort((a, b) => {
      const aAccessory = a.category === 'accessories' ? 0 : 1;
      const bAccessory = b.category === 'accessories' ? 0 : 1;
      return aAccessory - bAccessory || Number(a.price) - Number(b.price);
    });

  const product = candidates[0];
  if (!product) return false;

  const text = [
    `💡 К заказу ${order.id} часто берут вместе:`,
    '',
    `«${product.title}» — ${formatMoney(product.price)}${Number(product.oldPrice) > Number(product.price) ? ` (было ${formatMoney(product.oldPrice)})` : ''}`,
    'Посмотрите в каталоге — можно добавить отдельным заказом.'
  ].join('\n');

  return sendTelegram(env, token, order.user.id, text, {
    inline_keyboard: [[{
      text: 'Посмотреть товар',
      web_app: { url: `${STORE_URL}?product=${product.id}&src=upsell` }
    }]]
  });
}

const FAQ_RULES = [
  {
    test: /(доставк|отправ|сдэк|почт|boxberry|пункт выдачи)/i,
    answer: [
      '🚚 Доставка PF Store:',
      '• Барнаул — бесплатно, самовывоз: Павловский тракт, 307к3',
      '• По России — Авито Доставка (СДЭК, Почта России, Boxberry)',
      'Точную стоимость и сроки подтвердит менеджер.'
    ].join('\n')
  },
  {
    test: /(гарант|брак|возврат|замен|сломал)/i,
    answer: [
      '🛡 Гарантия PF Store — 14 дней с момента получения.',
      'При заводском браке заменим товар. Напишите менеджеру, опишите проблему и приложите фото/видео.'
    ].join('\n')
  },
  {
    test: /(самовывоз|адрес|где забрать|где находитесь|барнаул)/i,
    answer: [
      `📍 Самовывоз: ${PICKUP_ADDRESS}.`,
      'Заберите в рабочее время или договоритесь с менеджером об отправке.'
    ].join('\n')
  },
  {
    test: /(оплат|предоплат|перевод|карт|сбп|наличн)/i,
    answer: [
      '💳 Оплата без комиссий и платёжных шлюзов: перевод менеджеру (СБП/карта) или наличными при самовывозе.',
      'Для брони — предоплата 100 ₽, после получения оплаты менеджер закрепляет товар на 24 часа.'
    ].join('\n')
  },
  {
    test: /(наличи|есть ли|поступ|когда будет|остал)/i,
    answer: [
      '📦 Наличие и цена всегда актуальны в каталоге мини-приложения.',
      'Если товара нет — откройте карточку и нажмите «Сообщить о поступлении», бот напишет, когда товар вернётся.'
    ].join('\n')
  }
];

async function getFaqAnswer(env, message, sender) {
  if (!message || isManager(sender, env)) return '';
  const settings = await getPanelSettings(env);
  if (!settings.faqEnabled) return '';

  const raw = String(message.text || '').trim();
  if (!raw || raw.startsWith('/')) return '';

  const isPrivate = (message.chat?.type || 'private') === 'private';
  const mention = new RegExp(`@${BOT_USERNAME}`, 'i').test(raw);
  const repliedToBot = Boolean(message.reply_to_message?.from?.is_bot);
  if (!isPrivate && !mention && !repliedToBot) return '';

  const rule = FAQ_RULES.find(item => item.test.test(raw));
  if (!rule) return '';

  return `${rule.answer}\n\nПо вопросам: @${MANAGER_USERNAME}`;
}

async function sendContentReminders(env) {
  const list = await env.ORDERS_KV.list({ prefix: 'content:' });
  if (!list.keys.length) return 0;

  const now = Date.now();
  const chatId = env.MANAGER_CHAT_ID || managerIds(env)[0];
  const token = managerToken(env);
  if (!chatId || !token) return 0;

  let sent = 0;
  for (const key of list.keys) {
    const record = await env.ORDERS_KV.get(key.name, 'json');
    if (!record || record.sentAt) continue;
    const remindMs = new Date(record.remindAt || 0).getTime();
    if (!Number.isFinite(remindMs) || remindMs > now) continue;

    const lines = [
      `⏰ Контент по плану: ${record.title || 'публикация'}`,
      record.productTitle ? `Товар: ${record.productTitle}` : '',
      '',
      String(record.text || '').slice(0, MAX_CONTENT_TEXT)
    ].filter(Boolean);
    const ok = await sendTelegram(env, token, chatId, lines.join('\n'), {
      inline_keyboard: [[{ text: 'Открыть ПФ Панель', web_app: { url: `${STORE_URL}?manager=1` } }]]
    });
    record.sentAt = new Date().toISOString();
    await env.ORDERS_KV.put(key.name, JSON.stringify(record), {
      expirationTtl: CONTENT_PLAN_TTL_SECONDS
    });
    if (ok) sent += 1;
  }

  return sent;
}

// --- ОТЧЁТ ЗА ДЕНЬ ---

function barnaulDayRange(now = Date.now()) {
  const offset = 7 * 60 * 60 * 1000;
  const shifted = new Date(now + offset);
  const start = Date.UTC(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth(),
    shifted.getUTCDate()
  ) - offset;

  return { start, end: start + 24 * 60 * 60 * 1000 };
}

function formatMoney(value) {
  return `${Math.round(Number(value) || 0).toLocaleString('ru-RU')} ₽`;
}

// --- АНАЛИТИКА ВОРОНКИ: ХРАНЕНИЕ И АГРЕГАЦИЯ ---

// Дата в часовом поясе магазина (Барнаул, UTC+7): день начинается в 00:00.
function barnaulDateKey(now = Date.now()) {
  const shifted = new Date(now + 7 * 60 * 60 * 1000);
  return [
    shifted.getUTCFullYear(),
    String(shifted.getUTCMonth() + 1).padStart(2, '0'),
    String(shifted.getUTCDate()).padStart(2, '0')
  ].join('-');
}

function analyticsDayKey(dateKey) {
  return `stats:${dateKey}`;
}

function normalizeAnalyticsVisitor(value) {
  const raw = String(value || '').trim();
  if (/^tg:\d{1,20}$/.test(raw)) return raw;
  if (/^anon:[a-f0-9-]{8,36}$/i.test(raw)) return raw.toLowerCase();
  return '';
}

function normalizeSourceKey(value) {
  const raw = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return raw || 'direct';
}

function normalizeAnalyticsDay(value, dateKey) {
  const day = value && typeof value === 'object' ? value : {};
  const events = day.events && typeof day.events === 'object' ? day.events : {};
  const products = day.products && typeof day.products === 'object' ? day.products : {};
  const users = day.users && typeof day.users === 'object' ? day.users : {};
  const rawSources = day.sources && typeof day.sources === 'object' ? day.sources : {};

  const cleanUsers = {};
  FUNNEL_STAGES.forEach(stage => {
    const list = Array.isArray(users[stage]) ? users[stage].map(String) : [];
    cleanUsers[stage] = list.slice(0, ANALYTICS_MAX_VISITORS_PER_STAGE);
  });

  const cleanSources = {};
  Object.entries(rawSources).slice(0, 40).forEach(([source, entry]) => {
    const key = normalizeSourceKey(source);
    const current = cleanSources[key] || { visits: 0, orders: 0, revenue: 0 };
    current.visits += Math.max(0, Number(entry?.visits) || 0);
    current.orders += Math.max(0, Number(entry?.orders) || 0);
    current.revenue += Math.max(0, Number(entry?.revenue) || 0);
    cleanSources[key] = current;
  });

  return {
    date: dateKey,
    events,
    products,
    users: cleanUsers,
    sources: cleanSources,
    updatedAt: day.updatedAt || null
  };
}

function trimAnalyticsProducts(day) {
  const ids = Object.keys(day.products);
  if (ids.length <= ANALYTICS_MAX_PRODUCTS) return;

  const keep = ids
    .sort((a, b) => (Number(day.products[b]?.view) || 0) - (Number(day.products[a]?.view) || 0))
    .slice(0, ANALYTICS_MAX_PRODUCTS);

  day.products = keep.reduce((acc, id) => {
    acc[id] = day.products[id];
    return acc;
  }, {});
}

function addAnalyticsVisitor(day, stage, visitor) {
  if (!stage || !visitor) return;
  const list = day.users[stage];
  if (!Array.isArray(list) || list.includes(visitor)) return;
  if (list.length >= ANALYTICS_MAX_VISITORS_PER_STAGE) return;
  list.push(visitor);
}

function bumpAnalyticsEvent(day, name) {
  day.events[name] = (Number(day.events[name]) || 0) + 1;
}

function bumpAnalyticsProduct(day, productId, stage) {
  if (!/^\d{1,12}$/.test(productId)) return;
  const entry = day.products[productId] || { view: 0, cart: 0, order: 0 };
  entry[stage] = (Number(entry[stage]) || 0) + 1;
  day.products[productId] = entry;
}

function bumpAnalyticsSource(day, source, field, amount = 1) {
  const key = normalizeSourceKey(source);
  const entry = day.sources[key] || { visits: 0, orders: 0, revenue: 0 };
  entry[field] = Math.max(0, (Number(entry[field]) || 0) + (Number(amount) || 0));
  day.sources[key] = entry;
}

async function saveAnalyticsDay(env, day) {
  day.updatedAt = new Date().toISOString();
  trimAnalyticsProducts(day);
  await env.ORDERS_KV.put(
    analyticsDayKey(day.date),
    JSON.stringify(day),
    { expirationTtl: ANALYTICS_TTL_SECONDS }
  );
}

// Принять пачку событий из мини-приложения. Возвращает число учтённых.
async function recordAnalytics(env, events, visitorId, source = 'direct') {
  if (!Array.isArray(events) || !events.length) return { ok: true, accepted: 0 };

  const dateKey = barnaulDateKey();
  const stored = await env.ORDERS_KV.get(analyticsDayKey(dateKey), 'json');
  const day = normalizeAnalyticsDay(stored, dateKey);
  const visitor = normalizeAnalyticsVisitor(visitorId);
  const trafficSource = normalizeSourceKey(source);
  let accepted = 0;

  events.slice(0, ANALYTICS_MAX_EVENTS_PER_BATCH).forEach(raw => {
    const name = String(raw?.name || '');
    if (!ANALYTICS_EVENTS.includes(name)) return;

    const productId = String(raw?.productId || '').trim();
    bumpAnalyticsEvent(day, name);
    addAnalyticsVisitor(day, ANALYTICS_STAGE_BY_EVENT[name], visitor);

    if (name === 'page_open') bumpAnalyticsSource(day, trafficSource, 'visits');
    if (name === 'product_view') bumpAnalyticsProduct(day, productId, 'view');
    if (name === 'add_to_cart') bumpAnalyticsProduct(day, productId, 'cart');

    accepted += 1;
  });

  if (accepted) await saveAnalyticsDay(env, day);
  return { ok: true, accepted, date: dateKey };
}

// Заказ учитываем на сервере: клиент может закрыть страницу раньше, чем
// отправит событие, а заказ в KV уже лежит.
async function recordOrderAnalytics(env, order) {
  const dateKey = barnaulDateKey();
  const stored = await env.ORDERS_KV.get(analyticsDayKey(dateKey), 'json');
  const day = normalizeAnalyticsDay(stored, dateKey);

  bumpAnalyticsEvent(day, 'order_created');
  addAnalyticsVisitor(day, 'order', order.user?.id ? `tg:${order.user.id}` : '');
  bumpAnalyticsSource(day, order.source || 'direct', 'orders', 1);
  bumpAnalyticsSource(day, order.source || 'direct', 'revenue', Number(order.total) || 0);

  (order.items || []).forEach(item => {
    bumpAnalyticsProduct(day, String(item.id || ''), 'order');
  });

  await saveAnalyticsDay(env, day);
}

function analyticsConversion(funnel) {
  const percent = (part, total) => {
    if (!total) return 0;
    return Math.max(0, Math.min(100, Math.round((part / total) * 100)));
  };

  return {
    viewToCart: percent(funnel.cart, funnel.view),
    cartToCheckout: percent(funnel.checkout, funnel.cart),
    checkoutToOrder: percent(funnel.order, funnel.checkout),
    viewToOrder: percent(funnel.order, funnel.view)
  };
}

// Собрать воронку за N дней: уникальные посетители по этапам + счётчики.
async function loadAnalyticsRange(env, days = 7, now = Date.now()) {
  const total = Math.min(MAX_ANALYTICS_DAYS, Math.max(1, Math.round(Number(days) || 7)));
  const dayKeys = [];

  for (let index = total - 1; index >= 0; index -= 1) {
    dayKeys.push(barnaulDateKey(now - index * 24 * 60 * 60 * 1000));
  }

  const stored = await Promise.all(dayKeys.map(async dateKey => {
    const value = await env.ORDERS_KV.get(analyticsDayKey(dateKey), 'json');
    return normalizeAnalyticsDay(value, dateKey);
  }));

  const visitors = {};
  FUNNEL_STAGES.forEach(stage => { visitors[stage] = new Set(); });

  const events = {};
  const products = {};
  const sources = {};

  const daily = stored.map(day => {
    FUNNEL_STAGES.forEach(stage => {
      (day.users[stage] || []).forEach(visitor => visitors[stage].add(visitor));
    });

    Object.entries(day.events || {}).forEach(([name, count]) => {
      events[name] = (Number(events[name]) || 0) + (Number(count) || 0);
    });

    Object.entries(day.products || {}).forEach(([id, entry]) => {
      const current = products[id] || { id, view: 0, cart: 0, order: 0 };
      current.view += Number(entry?.view) || 0;
      current.cart += Number(entry?.cart) || 0;
      current.order += Number(entry?.order) || 0;
      products[id] = current;
    });

    Object.entries(day.sources || {}).forEach(([source, entry]) => {
      const current = sources[source] || { source, visits: 0, orders: 0, revenue: 0 };
      current.visits += Number(entry?.visits) || 0;
      current.orders += Number(entry?.orders) || 0;
      current.revenue += Number(entry?.revenue) || 0;
      sources[source] = current;
    });

    const dayFunnel = {};
    FUNNEL_STAGES.forEach(stage => {
      dayFunnel[stage] = (day.users[stage] || []).length;
    });

    return {
      date: day.date,
      funnel: dayFunnel,
      conversion: analyticsConversion(dayFunnel),
      events: day.events || {},
      sources: day.sources || {}
    };
  });

  const funnel = {};
  FUNNEL_STAGES.forEach(stage => { funnel[stage] = visitors[stage].size; });

  const topProducts = Object.values(products)
    .sort((a, b) => (b.view + b.cart * 3 + b.order * 5) - (a.view + a.cart * 3 + a.order * 5))
    .slice(0, 12);

  const topSources = Object.values(sources)
    .map(item => ({
      ...item,
      conversion: item.visits ? Math.max(0, Math.min(100, Math.round((item.orders / item.visits) * 100))) : 0
    }))
    .sort((a, b) => (b.orders - a.orders) || (b.visits - a.visits))
    .slice(0, 20);

  return {
    period: {
      days: total,
      from: dayKeys[0],
      to: dayKeys[dayKeys.length - 1]
    },
    funnel,
    conversion: analyticsConversion(funnel),
    events,
    products: topProducts,
    sources: topSources,
    daily
  };
}

function analyticsFunnelLines(stats) {
  const funnel = stats.funnel || {};
  const conversion = stats.conversion || analyticsConversion(funnel);

  return [
    `👀 Смотрели товары: ${funnel.view || 0}`,
    `🛒 Добавили в корзину: ${funnel.cart || 0} (${conversion.viewToCart}%)`,
    `📝 Начали оформление: ${funnel.checkout || 0} (${conversion.cartToCheckout}%)`,
    `✅ Оформили заказ: ${funnel.order || 0} (${conversion.checkoutToOrder}%)`,
    `🎯 Из просмотра в заказ: ${conversion.viewToOrder}%`
  ];
}

async function sendDailyReport(env) {
  if (!env.BOT_TOKEN || !env.MANAGER_CHAT_ID) return;

  const { start, end } = barnaulDayRange();
  const orders = await listOrders(env);
  const today = orders.filter(order => {
    if (isTestOrder(order)) return false;
    const time = new Date(order.createdAt || order.updatedAt || 0).getTime();
    return time >= start && time < end;
  });

  // Воронку берём за тот же день, что и заказы.
  const stats = await loadAnalyticsRange(env, 1, start + 12 * 60 * 60 * 1000);

  const day = new Date(start + 7 * 60 * 60 * 1000);
  const date = [
    String(day.getUTCDate()).padStart(2, '0'),
    String(day.getUTCMonth() + 1).padStart(2, '0'),
    day.getUTCFullYear()
  ].join('.');

  if (!today.length) {
    const lines = [`📊 ${date}`, 'Заказов сегодня не было.'];

    if ((stats.funnel?.view || 0) > 0) {
      lines.push('', 'Воронка за день:', ...analyticsFunnelLines(stats));
    }

    await sendTelegram(env, managerToken(env), env.MANAGER_CHAT_ID, lines.join('\n'));
    return;
  }

  const canceled = today.filter(order => order.status === 'canceled');
  const active = today.filter(order => order.status !== 'canceled');
  const revenue = active.reduce((sum, order) => sum + (Number(order.total) || 0), 0);
  const awaiting = active.filter(order => order.status === 'created').length;

  const items = new Map();
  active.forEach(order => {
    (order.items || []).forEach(item => {
      const title = item.title || 'Товар';
      items.set(title, (items.get(title) || 0) + (Number(item.qty) || 1));
    });
  });
  const top = [...items.entries()].sort((a, b) => b[1] - a[1])[0];

  const lines = [
    `📊 Итоги дня · ${date}`,
    `Заказов: ${today.length}${canceled.length ? ` (отменено: ${canceled.length})` : ''}`,
    `Выручка: ${formatMoney(revenue)}`,
    `Средний чек: ${formatMoney(active.length ? revenue / active.length : 0)}`
  ];

  if (top) lines.push(`Топ товар: ${top[0]} × ${top[1]}`);
  if (awaiting) lines.push(`Ждут подтверждения: ${awaiting}`);

  lines.push('', 'Воронка за день:', ...analyticsFunnelLines(stats));

  await sendTelegram(env, managerToken(env), env.MANAGER_CHAT_ID, lines.join('\n'));
}

// --- ПРОВЕРКА ЦЕН И АНТИСПАМ ---

async function validateOrderPricing(env, order) {
  const overrides = await getProductOverrides(env);
  let subtotal = 0;
  let mismatch = false;
  let hasQtyDiscount = false;

  order.items = await Promise.all(order.items.map(async item => {
    const id = String(item.id);
    const qty = Math.max(1, Math.min(999, Math.round(Number(item.qty) || 1)));
    const clientPrice = Math.round(Number(item.price) || 0);
    const override = overrides[id];

    let expected = override && Number.isFinite(Number(override.price))
      ? Number(override.price)
      : null;

    if (expected === null) {
      // Товары, добавленные менеджером, живут в custom:<id>.
      const custom = await env.ORDERS_KV.get(customKey(id), 'json');
      if (custom && Number.isFinite(Number(custom.price))) expected = Number(custom.price);
    }

    if (expected === null && Number(id) >= KIT_ID_START) {
      // Комплект: цена хранится в kit:<id>, собственного остатка нет.
      const kit = await env.ORDERS_KV.get(kitKey(id), 'json');
      if (kit && Number.isFinite(Number(kit.price))) expected = Number(kit.price);
    }

    if (expected === null && Number.isFinite(Number(BASE_PRICES[id]))) {
      expected = Number(BASE_PRICES[id]);
    }

    if (!Number.isFinite(expected)) {
      subtotal += clientPrice * qty;
      return { ...item, qty };
    }

    if (Math.abs(clientPrice - expected) > 0.5) mismatch = true;
    if (qty >= 2) hasQtyDiscount = true;
    subtotal += expected * qty;
    return { ...item, qty, price: expected };
  }));

  const qtyDiscount = hasQtyDiscount ? Math.round(subtotal * 0.05) : 0;
  const promoPercent = Math.max(0, Math.min(5, Number(order.promoPercent) || 0));
  const promoDiscount = Math.round(subtotal * promoPercent / 100);
  const total = Math.max(0, subtotal - qtyDiscount - promoDiscount);

  if (Math.abs((Number(order.total) || 0) - total) > 1) mismatch = true;

  return { subtotal, qtyDiscount, promoDiscount, total, mismatch };
}

async function orderRateLimit(env, userId, orderId) {
  const key = `rate:${userId}`;
  const now = Date.now();
  const last = await env.ORDERS_KV.get(key, 'json');
  const elapsed = last ? now - Number(last.at || 0) : Infinity;

  if (last && elapsed < NEW_ORDER_COOLDOWN_MS && String(last.orderId) !== String(orderId)) {
    return Math.ceil((NEW_ORDER_COOLDOWN_MS - elapsed) / 1000);
  }

  await env.ORDERS_KV.put(
    key,
    JSON.stringify({ at: now, orderId: String(orderId) }),
    { expirationTtl: 180 }
  );

  return 0;
}

async function savePendingReview(env, reviewId, productId) {
  if (!reviewId || !productId) return { error: 'invalid' };

  const pending = await env.ORDERS_KV.get(pendingReviewKey(reviewId), 'json');
  if (!pending) return { error: 'expired' };

  const choices = await reviewProductChoices(env);
  const product = choices.find(item => String(item.id) === String(productId));
  if (!product) return { error: 'product_missing' };

  const review = {
    id: pending.id || reviewId,
    productId: String(productId),
    text: String(pending.text || '').slice(0, MAX_REVIEW_TEXT),
    author: pending.author || { name: 'Клиент', username: '' },
    source: pending.source || {},
    addedBy: pending.addedBy || {},
    at: new Date().toISOString(),
    verified: true,
    rating: 0
  };

  // Если клиент приложил фото — сохраняем его рядом с отзывом.
  if (pending.photoFileId) {
    const photo = await downloadTelegramPhoto(env, pending.photoFileId);
    if (photo) {
      const mediaId = crypto.randomUUID();
      await env.ORDERS_KV.put(mediaKey(mediaId), photo.bytes, {
        metadata: { contentType: photo.contentType }
      });
      review.photo = `${WORKER_URL}/media/${mediaId}`;
    }
  }

  await env.ORDERS_KV.put(reviewKey(review.productId, review.id), JSON.stringify(review));
  await purgePublicCache([`/reviews?product=${review.productId}`]);
  await env.ORDERS_KV.delete(pendingReviewKey(reviewId));

  const managerId = pending.addedBy?.id;
  if (managerId) {
    await env.ORDERS_KV.delete(reviewDraftKey(managerId));
    await env.ORDERS_KV.put(
      reviewRateKey(managerId),
      JSON.stringify({ reviewId: review.id, productId: review.productId }),
      { expirationTtl: PENDING_REVIEW_TTL_SECONDS }
    );
  }

  return { ok: true, review, product };
}

async function setReviewRating(env, reviewId, productId, value) {
  const rating = Math.max(0, Math.min(MAX_REVIEW_RATING, Math.round(Number(value) || 0)));
  const review = await env.ORDERS_KV.get(reviewKey(productId, reviewId), 'json');
  if (!review) return { error: 'not_found' };

  review.rating = rating;
  await env.ORDERS_KV.put(reviewKey(productId, reviewId), JSON.stringify(review));
  await purgePublicCache([`/reviews?product=${productId}`]);
  return { ok: true, review, rating };
}

async function handleReviewRating(env, query, reviewId, productId, value) {
  const from = query.from || {};

  if (!isManager(from, env)) {
    await answerCallbackAny(env, query.id, 'Нет прав менеджера', true);
    return;
  }

  const result = await setReviewRating(env, reviewId, productId, value);
  if (!result.ok) {
    await answerCallbackAny(env, query.id, 'Отзыв не найден', true);
    return;
  }

  await env.ORDERS_KV.delete(reviewRateKey(from.id));
  await answerCallbackAny(env, query.id, `Оценка: ${result.rating}/${MAX_REVIEW_RATING}`);

  const choices = await reviewProductChoices(env);
  const product = choices.find(item => String(item.id) === String(productId));
  const title = product?.title || `Товар ${productId}`;

  await editTelegramMessageAny(
    env,
    query.message?.chat?.id,
    query.message?.message_id,
    [
      `✅ Отзыв к товару «${title}» сохранён.`,
      `Оценка клиента: ${reviewStars(result.rating)} (${result.rating}/${MAX_REVIEW_RATING})`
    ].join('\n'),
    { inline_keyboard: [] }
  );
}

// Оценка цифрой в ответ на «Оцените от 1 до 5».
async function handleReviewRatingReply(env, message, sender, value) {
  const draft = await env.ORDERS_KV.get(reviewRateKey(sender.id), 'json');
  if (!draft?.reviewId) return false;
  if (value < 1 || value > MAX_REVIEW_RATING) return false;

  const result = await setReviewRating(env, draft.reviewId, draft.productId, value);
  await env.ORDERS_KV.delete(reviewRateKey(sender.id));

  if (!result.ok) {
    await sendTelegramAny(env, message.chat.id, 'Отзыв не найден. Перешлите сообщение клиента заново.');
    return true;
  }

  await sendTelegramAny(
    env,
    message.chat.id,
    `Оценка ${result.rating}/${MAX_REVIEW_RATING} сохранена: ${reviewStars(result.rating)}`
  );
  return true;
}

async function handleReviewDelete(env, query, reviewId, productId) {
  const from = query.from || {};

  if (!isManager(from, env)) {
    await answerCallbackAny(env, query.id, 'Нет прав менеджера', true);
    return;
  }

  const review = await deleteReviewById(env, reviewId, productId);
  if (!review) {
    await answerCallbackAny(env, query.id, 'Отзыв уже удалён', true);
    return;
  }

  await answerCallbackAny(env, query.id, 'Отзыв удалён');
  await logManagerAction(
    env,
    from,
    'review',
    `Удалил отзыв: «${truncateText(review.text, 60)}» — ${review.author?.name || 'Клиент'}`
  );

  const choices = await reviewProductChoices(env);
  const product = choices.find(item => String(item.id) === String(productId));
  const title = product?.title || `Товар ${productId}`;

  await editTelegramMessageAny(
    env,
    query.message?.chat?.id,
    query.message?.message_id,
    `🗑 Отзыв к товару «${title}» удалён.`,
    { inline_keyboard: [] }
  );
}

async function adminReviewsData(env) {
  const list = await env.ORDERS_KV.list({ prefix: 'review:' });
  const reviews = (await Promise.all(
    list.keys.map(key => env.ORDERS_KV.get(key.name, 'json'))
  ))
    .filter(Boolean)
    .sort((a, b) => new Date(b.at || 0) - new Date(a.at || 0))
    .slice(0, 10);

  if (!reviews.length) return { text: '🧾 Отзывов пока нет.', keyboard: { inline_keyboard: [] } };

  const choices = await reviewProductChoices(env);
  const titles = new Map(choices.map(item => [String(item.id), item.title]));
  const lines = ['🧾 Последние отзывы'];
  const rows = [];

  reviews.forEach(review => {
    const title = titles.get(String(review.productId)) || `Товар ${review.productId}`;
    const rating = Number(review.rating) > 0 ? `${review.rating}★` : 'без оценки';
    lines.push(`• ${truncateText(title, 32)} — ${review.author?.name || 'Клиент'}, ${rating}`);
    rows.push([{
      text: `🗑 ${truncateText(title, 40)}`,
      callback_data: `rdel:${review.id}:${review.productId}`
    }]);
  });

  lines.push('', 'Нажмите кнопку, чтобы удалить отзыв.');
  return { text: lines.join('\n'), keyboard: { inline_keyboard: rows } };
}

async function handleReviewSelection(env, query, reviewId, productId) {
  const from = query.from || {};

  if (!isManager(from, env)) {
    await answerCallbackAny(env, query.id, 'Нет прав менеджера', true);
    return;
  }

  const result = await savePendingReview(env, reviewId, productId);

  if (result.error === 'expired') {
    await answerCallbackAny(env, query.id, 'Отзыв устарел. Перешлите сообщение клиента заново.', true);
    return;
  }

  if (result.error === 'product_missing') {
    await answerCallbackAny(env, query.id, 'Товар не найден или удалён', true);
    return;
  }

  if (!result.ok) {
    await answerCallbackAny(env, query.id, 'Не удалось выбрать товар', true);
    return;
  }

  const { review, product } = result;
  await answerCallbackAny(env, query.id, `Отзыв добавлен: ${product.title}`);

  const ratingKeyboard = {
    inline_keyboard: [
      [1, 2, 3, 4, 5].map(value => ({
        text: `${value}★`,
        callback_data: `rrate:${review.id}:${review.productId}:${value}`
      })),
      [{ text: '🗑 Удалить отзыв', callback_data: `rdel:${review.id}:${review.productId}` }]
    ]
  };

  const confirmation = [
    `✅ Отзыв добавлен к товару «${product.title}».`,
    `Автор: ${reviewAuthorLabel(review.author)}.`,
    review.photo ? 'Фото клиента прикреплено.' : '',
    'Оцените отзыв от 1 до 5 — или ответьте цифрой.'
  ].filter(Boolean).join('\n');

  await editTelegramMessageAny(
    env,
    query.message?.chat?.id,
    query.message?.message_id,
    confirmation,
    ratingKeyboard
  );
}

async function handleForwardedReview(env, message, sender, forwarded) {
  const token = managerToken(env);
  const chatId = message.chat.id;
  const reviewText = String(message.text || message.caption || '').trim();

  // Не даём добавить в отзывы собственное сообщение менеджера или бота:
  // это защита от «накрутки» своими же текстами.
  if (forwarded.author?.id && isManager({ id: forwarded.author.id }, env)) {
    await sendTelegram(
      env,
      token,
      chatId,
      'Это ваше собственное сообщение. Перешлите боту сообщение клиента — тогда автор отзыва сохранится.'
    );
    return;
  }

  if (!reviewText) {
    await sendTelegram(
      env,
      token,
      chatId,
      'В пересланном сообщении нет текста. Перешлите текстовый отзыв клиента или добавьте подпись к фото.'
    );
    return;
  }

  const choices = await reviewProductChoices(env);
  if (!choices.length) {
    await sendTelegram(env, token, chatId, 'В каталоге нет товаров, к которым можно добавить отзыв.');
    return;
  }

  const reviewId = crypto.randomUUID();
  const productIds = choices.slice(0, 40).map(product => String(product.id));
  const photoSizes = Array.isArray(message.photo) ? message.photo : [];
  const document = message.document;
  const documentIsImage = document && String(document.mime_type || '').startsWith('image/');
  const photoFileId = photoSizes.length
    ? String(photoSizes[photoSizes.length - 1]?.file_id || '')
    : (documentIsImage ? String(document.file_id || '') : '');

  const pending = {
    id: reviewId,
    text: reviewText.slice(0, MAX_REVIEW_TEXT),
    author: forwarded.author,
    source: {
      type: forwarded.kind || 'telegram',
      link: forwarded.link || '',
      chatId,
      messageId: message.message_id,
      date: message.date || null
    },
    addedBy: {
      id: sender.id || null,
      name: sender.first_name || '',
      username: sender.username || ''
    },
    productIds,
    photoFileId,
    createdAt: new Date().toISOString()
  };

  await env.ORDERS_KV.put(
    pendingReviewKey(reviewId),
    JSON.stringify(pending),
    { expirationTtl: PENDING_REVIEW_TTL_SECONDS }
  );

  // Резервный способ на случай, если кнопки не доходят: ответ номером.
  if (sender.id) {
    await env.ORDERS_KV.put(
      reviewDraftKey(sender.id),
      JSON.stringify({ reviewId, productIds, createdAt: pending.createdAt }),
      { expirationTtl: PENDING_REVIEW_TTL_SECONDS }
    );
  }

  const keyboard = {
    inline_keyboard: choices.slice(0, 40).map(product => [{
      text: truncateText(product.title, 48),
      callback_data: `rvsel:${reviewId}:${product.id}`
    }])
  };

  const numbered = choices.slice(0, 12).map((product, index) => (
    `${index + 1}. ${truncateText(product.title, 48)}`
  ));

  const prompt = [
    '📝 Отзыв из Telegram',
    `Автор: ${reviewAuthorLabel(forwarded.author)}`,
    forwarded.kind === 'user'
      ? 'Сообщение переслано из личного чата — автор настоящий.'
      : 'Сообщение переслано из Telegram.',
    ...(photoFileId ? ['Фото клиента прикрепим к отзыву.'] : []),
    '',
    `«${truncateText(reviewText, 500)}»`,
    '',
    'К какому товару добавить отзыв?',
    'Нажмите кнопку — или ответьте номером товара:',
    ...numbered
  ].join('\n');

  await sendTelegramAny(env, chatId, prompt, keyboard);
}

// Резервный выбор товара обычным сообщением с номером.
async function handleReviewNumberReply(env, message, sender, index) {
  const draft = await env.ORDERS_KV.get(reviewDraftKey(sender.id), 'json');
  if (!draft?.reviewId) return false;

  const productIds = Array.isArray(draft.productIds) ? draft.productIds.map(String) : [];
  const productId = productIds[index - 1];

  if (!productId) {
    await sendTelegramAny(env, message.chat.id, `Нет товара с номером ${index}. Выберите номер из списка.`);
    return true;
  }

  const result = await savePendingReview(env, draft.reviewId, productId);

  if (result.error === 'expired') {
    await sendTelegramAny(env, message.chat.id, 'Отзыв устарел. Перешлите сообщение клиента заново.');
    return true;
  }

  if (!result.ok) {
    await sendTelegramAny(env, message.chat.id, 'Товар не найден или удалён. Перешлите отзыв заново.');
    return true;
  }

  await sendTelegramAny(env, message.chat.id, [
    `✅ Отзыв добавлен к товару «${result.product.title}».`,
    `Автор: ${reviewAuthorLabel(result.review.author)}.`,
    result.review.photo ? 'Фото клиента прикреплено.' : '',
    'Оцените отзыв от 1 до 5 — кнопкой или цифрой.'
  ].filter(Boolean).join('\n'), {
    inline_keyboard: [
      [1, 2, 3, 4, 5].map(value => ({
        text: `${value}★`,
        callback_data: `rrate:${result.review.id}:${result.review.productId}:${value}`
      })),
      [{ text: '🗑 Удалить отзыв', callback_data: `rdel:${result.review.id}:${result.review.productId}` }]
    ]
  });

  return true;
}

async function applyReservationAction(env, reservationId, action, actor, options = {}) {
  const key = reservationKey(reservationId);
  const reservation = await env.ORDERS_KV.get(key, 'json');
  if (!reservation) return { ok: false, error: 'not_found' };

  const managerChatId = reservation.managerChatId || options.chatId;
  const managerMessageId = reservation.managerMessageId || options.messageId;

  if (action === 'confirm') {
    if (reservation.status !== 'pending') return { ok: false, error: 'already_processed' };

    const stockRaw = await env.ORDERS_KV.get(stockKey(reservation.productId));
    if (!(Number(stockRaw) > 0)) return { ok: false, error: 'out_of_stock' };

    await adjustStock(env, reservation.productId, -1);
    reservation.status = 'active';
    reservation.confirmedAt = new Date().toISOString();
    reservation.expiresAt = new Date(Date.now() + RESERVATION_TTL_MS).toISOString();

    await env.ORDERS_KV.put(key, JSON.stringify(reservation), {
      expirationTtl: RESERVATION_TTL_SECONDS
    });

    if (managerChatId && managerMessageId) {
      await editTelegramMessageAny(
        env,
        managerChatId,
        managerMessageId,
        [
          '✅ Бронь активна',
          reservation.productTitle,
          `Покупатель: ${reservation.user?.name || 'клиент'}`,
          `До: ${formatBarnaulDateTime(reservation.expiresAt)}`,
          `Депозит: ${formatMoney(reservation.deposit)}`
        ].join('\n'),
        {
          inline_keyboard: [
            [{ text: '✅ Выдано', callback_data: `res:${reservation.id}:complete` }],
            [{ text: '✖ Отменить', callback_data: `res:${reservation.id}:cancel` }]
          ]
        }
      );
    }

    await sendTelegramAny(
      env,
      reservation.user?.id,
      [
        `✅ Предоплата получена. «${reservation.productTitle}» забронирован до ${formatBarnaulDateTime(reservation.expiresAt)}.`,
        `Забрать: ${PICKUP_ADDRESS}.`,
        'Если не успеваете — напишите менеджеру, предоплату вернём.'
      ].join('\n'),
      { inline_keyboard: [[{ text: 'Написать менеджеру', url: `https://t.me/${MANAGER_USERNAME}` }]] }
    );

    await logManagerAction(
      env,
      actor,
      'reservation',
      `Бронь «${reservation.productTitle}»: оплата получена (${formatMoney(reservation.deposit)})`
    );

    return { ok: true, reservation, message: 'Оплата принята, бронь активна' };
  }

  if (action === 'cancel') {
    if (!['pending', 'active'].includes(reservation.status)) return { ok: false, error: 'already_processed' };

    if (reservation.status === 'active') {
      await adjustStock(env, reservation.productId, 1);
    }

    reservation.status = 'canceled';
    reservation.canceledAt = new Date().toISOString();
    await env.ORDERS_KV.put(key, JSON.stringify(reservation), {
      expirationTtl: RESERVATION_TTL_SECONDS
    });

    if (managerChatId && managerMessageId) {
      await editTelegramMessageAny(
        env,
        managerChatId,
        managerMessageId,
        `❌ Бронь отменена\n${reservation.productTitle}\nПокупатель: ${reservation.user?.name || 'клиент'}`,
        { inline_keyboard: [] }
      );
    }
    await sendTelegramAny(
      env,
      reservation.user?.id,
      `❌ Бронь на «${reservation.productTitle}» отменена. Предоплату вернёт менеджер.`
    );

    await logManagerAction(env, actor, 'reservation', `Бронь «${reservation.productTitle}»: отменена`);
    return { ok: true, reservation, message: 'Бронь отменена' };
  }

  if (action === 'complete') {
    if (reservation.status !== 'active') return { ok: false, error: 'not_active' };

    reservation.status = 'completed';
    reservation.completedAt = new Date().toISOString();
    await env.ORDERS_KV.put(key, JSON.stringify(reservation), {
      expirationTtl: RESERVATION_TTL_SECONDS
    });

    const warranty = await scheduleReservationWarranty(env, reservation);

    if (managerChatId && managerMessageId) {
      await editTelegramMessageAny(
        env,
        managerChatId,
        managerMessageId,
        `✅ Товар выдан\n${reservation.productTitle}\nПокупатель: ${reservation.user?.name || 'клиент'}`,
        { inline_keyboard: [] }
      );
    }
    await sendTelegramAny(
      env,
      reservation.user?.id,
      [
        `✅ ${reservation.productTitle} выдан. Спасибо за покупку!`,
        warranty?.until ? `Гарантия ${WARRANTY_DAYS} дней — до ${formatBarnaulDate(warranty.until)}.` : ''
      ].filter(Boolean).join('\n')
    );

    await logManagerAction(env, actor, 'reservation', `Бронь «${reservation.productTitle}»: выдана`);
    return { ok: true, reservation, message: 'Товар выдан' };
  }

  return { ok: false, error: 'bad_action' };
}

const RESERVATION_ERROR_LABELS = {
  not_found: 'Бронь не найдена',
  already_processed: 'Эта бронь уже обработана',
  out_of_stock: 'Товар уже распродан',
  not_active: 'Бронь не активна',
  bad_action: 'Неизвестное действие'
};

async function handleReservationAction(env, query, reservationId, action) {
  const from = query.from || {};

  if (!isManager(from, env)) {
    await answerCallbackAny(env, query.id, 'Нет прав менеджера', true);
    return;
  }

  const result = await applyReservationAction(env, reservationId, action, from, {
    chatId: query.message?.chat?.id,
    messageId: query.message?.message_id
  });

  if (!result.ok) {
    await answerCallbackAny(env, query.id, RESERVATION_ERROR_LABELS[result.error] || 'Не удалось', true);
    return;
  }

  await answerCallbackAny(env, query.id, result.message || 'Готово');
}




async function handleBroadcastSegment(env, query, segment) {
  const from = query.from || {};

  if (!isManager(from, env)) {
    await answerCallbackAny(env, query.id, 'Нет прав менеджера', true);
    return;
  }

  const userIds = await buildBroadcastAudience(env, segment);
  if (!userIds.length) {
    await answerCallbackAny(env, query.id, 'В сегменте нет получателей', true);
    return;
  }

  await env.ORDERS_KV.put(
    broadcastDraftKey(from.id),
    JSON.stringify({ segment, userIds, createdAt: new Date().toISOString() }),
    { expirationTtl: BROADCAST_DRAFT_TTL_SECONDS }
  );

  await answerCallbackAny(env, query.id, `Получателей: ${userIds.length}`);
  await sendTelegramAny(
    env,
    query.message?.chat?.id || from.id,
    [
      `📣 Рассылка: ${segmentLabel(segment)}`,
      `Получателей: ${userIds.length}`,
      '',
      'Отправьте текст сообщения одним сообщением. Для отмены — /cancel.'
    ].join('\n')
  );
}

async function startBroadcast(env, message, sender, draft, text) {
  const clean = String(text || '').trim().slice(0, 3500);
  if (!clean) return false;

  const userIds = Array.isArray(draft.userIds)
    ? draft.userIds.map(String).filter(id => /^\d{1,20}$/.test(id))
    : [];

  if (!userIds.length) {
    await env.ORDERS_KV.delete(broadcastDraftKey(sender.id));
    await sendTelegramAny(env, message.chat.id, 'В сегменте нет получателей.');
    return true;
  }

  const id = crypto.randomUUID();
  await env.ORDERS_KV.put(broadcastKey(id), JSON.stringify({
    id,
    text: clean,
    userIds,
    index: 0,
    sent: 0,
    failed: 0,
    segment: draft.segment,
    managerId: sender.id,
    createdAt: new Date().toISOString()
  }), { expirationTtl: BROADCAST_TTL_SECONDS });

  await env.ORDERS_KV.delete(broadcastDraftKey(sender.id));
  await sendTelegramAny(
    env,
    message.chat.id,
    `📣 Рассылка запущена: ${userIds.length} получателей. Отчёт придёт после завершения.`
  );

  await logManagerAction(
    env,
    sender,
    'broadcast',
    `Рассылка «${segmentLabel(draft.segment)}»: ${userIds.length} получателей`
  );

  await processBroadcastJob(env, id);
  return true;
}

async function handleCallbackQuery(env, query) {
  const token = managerToken(env);
  const from = query.from || {};
  const data = String(query.data || '');
  const parts = data.split(':');
  const prefix = parts[0];
  const nextStatus = parts[1];
  const orderId = parts.slice(2).join(':');

  if (prefix === 'rrate') {
    await handleReviewRating(env, query, parts[1] || '', parts[2] || '', parts[3] || '');
    return;
  }

  if (prefix === 'res') {
    await handleReservationAction(env, query, parts[1] || '', parts[2] || '');
    return;
  }

  if (prefix === 'seg') {
    await handleBroadcastSegment(env, query, parts.slice(1).join(':'));
    return;
  }

  if (prefix === 'rdel') {
    await handleReviewDelete(env, query, parts[1] || '', parts[2] || '');
    return;
  }

  if (prefix === 'rvsel') {
    await handleReviewSelection(env, query, parts[1] || '', parts.slice(2).join(':'));
    return;
  }

  if (prefix !== 'order' || !orderId) {
    await answerCallback(env, token, query.id, 'Неизвестная команда', true);
    return;
  }

  if (!isManager(from, env)) {
    await answerCallback(env, token, query.id, 'Нет прав менеджера', true);
    return;
  }

  const order = await getOrder(env, orderId);
  if (!order) {
    await answerCallback(env, token, query.id, 'Заказ не найден', true);
    return;
  }

  const status = STATUS_ALIASES[nextStatus] || nextStatus;
  if (!ORDER_STATUSES.includes(status)) {
    await answerCallback(env, token, query.id, 'Неизвестный статус', true);
    return;
  }

  const previousStatus = normalizeStatus(order.status);
  if (previousStatus === status) {
    await answerCallback(env, token, query.id, `Уже ${ORDER_STATUS_LABELS[status]}`);
    return;
  }

  applyOrderStatus(order, status, from.username || from.first_name || 'manager');
  await putOrder(env, order);
  await scheduleOrderWarranty(env, order);
  await answerCallback(env, token, query.id, `Статус: ${ORDER_STATUS_LABELS[status]}`);
  await notifyBuyer(env, order, status);

  await logManagerAction(
    env,
    from,
    'order',
    `Заказ ${order.id}: ${ORDER_STATUS_LABELS[previousStatus]} → ${ORDER_STATUS_LABELS[status]}`
  );

  const marker = '\n\n──────────\n';
  const baseText = String(query.message?.text || `Заказ ${order.id}`);
  const text = `${baseText.split(marker)[0]}${marker}Статус: ${ORDER_STATUS_LABELS[status].toUpperCase()}`;
  await editTelegramMessage(
    env,
    token,
    query.message?.chat?.id,
    query.message?.message_id,
    text,
    orderActionKeyboard(order)
  );
}

async function topProductsReply(env, days = 7) {
  const stats = await loadAnalyticsRange(env, days);
  const choices = await reviewProductChoices(env);
  const titles = new Map(choices.map(item => [String(item.id), item.title]));
  const products = (stats.products || []).slice(0, 6);

  if (!products.length) {
    return '📈 Пока нет данных по товарам. Откройте пару карточек и добавьте товары в корзину.';
  }

  const lines = [`📈 Топ товаров за ${stats.period.days} дн.`];

  products.forEach((item, index) => {
    const title = titles.get(String(item.id)) || `Товар ${item.id}`;
    const toCart = item.view ? Math.round((item.cart / item.view) * 100) : 0;
    const toOrder = item.cart ? Math.round((item.order / item.cart) * 100) : 0;
    lines.push(`${index + 1}. ${title}`);
    lines.push(`   👀 ${item.view} → 🛒 ${item.cart} (${toCart}%) → ✅ ${item.order} (${toOrder}%)`);
  });

  lines.push('', ...analyticsFunnelLines(stats));
  return lines.join('\n');
}

async function handleTelegramUpdate(env, update) {
  if (update.callback_query) {
    await handleCallbackQuery(env, update.callback_query);
    return;
  }

  const message = update.message || update.edited_message;
  if (!message || !message.chat?.id) return;

  const text = String(message.text || '').trim();
  const command = text.startsWith('/')
    ? text.slice(1).split(/[\s@]/)[0].toLowerCase()
    : '';

  // Журнал переписки для карточки клиента в панели менеджера.
  const sender = message.from || {};
  const senderId = sender.id || message.chat.id;
  if (senderId && !sender.is_bot) {
    await registerBotUser(env, senderId, sender);
  }

  // Отзывы: менеджер пересылает боту реальное сообщение клиента.
  // Бот сохраняет автора пересылки и предлагает выбрать товар.
  const forwarded = extractForwardOrigin(message);
  if (forwarded && isManager(sender, env)) {
    await handleForwardedReview(env, message, sender, forwarded);
    return;
  }

  // Рассылка: после выбора сегмента менеджер отправляет текст сообщения.
  // Числа не перехватываем — они нужны для выбора товара/оценки в отзывах.
  if (isManager(sender, env) && text && !text.startsWith('/') && !/^\d{1,2}$/.test(text)) {
    const broadcastDraft = await env.ORDERS_KV.get(broadcastDraftKey(sender.id), 'json');
    if (broadcastDraft) {
      const handled = await startBroadcast(env, message, sender, broadcastDraft, text);
      if (handled) return;
    }
  }

  // Если кнопки не нажимаются, менеджер может ответить номером товара.
  if (isManager(sender, env) && /^\d{1,2}$/.test(text)) {
    const handledProduct = await handleReviewNumberReply(env, message, sender, Number(text));
    if (handledProduct) return;

    const handledRating = await handleReviewRatingReply(env, message, sender, Number(text));
    if (handledRating) return;
  }

  if (text && senderId && !sender.is_bot) {
    await appendCustomerMessage(
      env,
      senderId,
      isManager(sender, env) ? 'manager' : 'buyer',
      text,
      sender.first_name || ''
    );
  }

  const openStoreKeyboard = {
    inline_keyboard: [
      [{ text: '🛍 Открыть магазин', web_app: { url: STORE_URL } }],
      [{ text: '📦 Мои заказы', web_app: { url: `${STORE_URL}?view=orders` } }]
    ]
  };

  const ordersKeyboard = {
    inline_keyboard: [[{ text: '📦 Мои заказы', web_app: { url: `${STORE_URL}?view=orders` } }]]
  };

  // Автоответы на частые вопросы покупателей и комментарии в группе (при упоминании бота).
  if (text && !command && !sender.is_bot) {
    const faqAnswer = await getFaqAnswer(env, message, sender).catch(() => '');
    if (faqAnswer) {
      await sendTelegram(env, managerToken(env), message.chat.id, faqAnswer, openStoreKeyboard);
      return;
    }
  }

  let reply;
  let keyboard = openStoreKeyboard;

  if (command === 'start') {
    reply = [
      'Добро пожаловать в PF Store 👋',
      '',
      'Здесь можно посмотреть каталог, оформить заказ и следить за статусом.',
      'Откройте магазин кнопкой ниже — так вы увидите свои заказы и сможете получать уведомления.'
    ].join('\n');
  } else if (command === 'catalog') {
    reply = 'Каталог и актуальные цены — в мини-приложении. Откройте его кнопкой ниже.';
  } else if (command === 'orders') {
    reply = 'Ваши заказы и статусы доставки — в мини-приложении. Откройте кнопкой ниже.';
    keyboard = ordersKeyboard;
  } else if (command === 'stats' && isManager(sender, env)) {
    const today = await loadAnalyticsRange(env, 1);
    const week = await loadAnalyticsRange(env, 7);

    reply = [
      '📊 Воронка магазина',
      '',
      'Сегодня:',
      ...analyticsFunnelLines(today),
      '',
      'За 7 дней:',
      ...analyticsFunnelLines(week)
    ].join('\n');
  } else if (command === 'top' && isManager(sender, env)) {
    const days = Math.min(30, Math.max(1, Math.round(Number(String(text).split(/\s+/)[1]) || 7)));
    reply = await topProductsReply(env, days);
  } else if ((command === 'send' || command === 'broadcast') && isManager(sender, env)) {
    const rows = [];
    for (let index = 0; index < BROADCAST_SEGMENTS.length; index += 2) {
      rows.push(BROADCAST_SEGMENTS.slice(index, index + 2).map(segment => ({
        text: segment.label,
        callback_data: `seg:${segment.key}`
      })));
    }

    reply = '📣 Кому отправить сообщение? Выберите сегмент:';
    keyboard = { inline_keyboard: rows };
  } else if (command === 'reserves' && isManager(sender, env)) {
    reply = await reservationsReply(env);
  } else if (command === 'reviews' && isManager(sender, env)) {
    const data = await adminReviewsData(env);
    reply = data.text;
    keyboard = data.keyboard;
  } else if (command === 'cancel' && isManager(sender, env)) {
    await env.ORDERS_KV.delete(broadcastDraftKey(sender.id));
    reply = 'Черновик рассылки отменён.';
  } else {
    const helpLines = [
      'Помогу с заказом:',
      `• Написать менеджеру: @${MANAGER_USERNAME}`,
      '• Открыть магазин — кнопка ниже.',
      '',
      'Команды: /start — магазин, /catalog — каталог, /orders — заказы, /help — помощь.'
    ];

    if (isManager(sender, env)) {
      helpLines.push(
        '',
        'Менеджеру: /stats — воронка, /top — топ товаров, /send — рассылка по сегменту, /reserves — брони, /reviews — последние отзывы с удалением. Чтобы добавить отзыв, перешлите боту сообщение клиента.'
      );
    }

    reply = helpLines.join('\n');
  }

  await sendTelegram(env, managerToken(env), message.chat.id, reply, keyboard);
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    const url = new URL(request.url);

    // Webhook основного бота: приветствие и кнопка магазина.
    if (url.pathname === '/telegram' && request.method === 'POST') {
      const secret = request.headers.get('x-telegram-bot-api-secret-token') || '';
      if (!env.TG_WEBHOOK_SECRET || secret !== env.TG_WEBHOOK_SECRET) {
        return json({ error: 'forbidden' }, 403);
      }

      // Раз в сутки чиним вебхуки: без callback_query кнопки не работают.
      await ensureTelegramWebhooks(env, url.origin).catch(() => {});

      const update = await request.json().catch(() => null);
      if (update) {
        try {
          await handleTelegramUpdate(env, update);
        } catch (error) {
          console.error('telegram_update_failed', String(error?.stack || error));
          return json({ error: 'update_failed' }, 500);
        }
      }
      return json({ ok: true });
    }

    // События воронки из мини-приложения. initData не обязателен: сайт
    // открывается и вне Telegram, тогда посетитель считается анонимным.
    if (url.pathname === '/track' && request.method === 'POST') {
      const origin = request.headers.get('Origin') || '';
      const allowedOrigin = !origin
        || origin === 'https://vegnette.github.io'
        || origin === 'https://pf-store-orders.vegnette.workers.dev'
        || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);

      if (!allowedOrigin) return json({ error: 'forbidden' }, 403);

      // sendBeacon на закрытии страницы шлёт text/plain без preflight,
      // поэтому читаем тело как текст и парсим сами.
      const raw = await request.text().catch(() => '');
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch (error) { body = null; }
      if (!body || !Array.isArray(body.events)) return json({ error: 'invalid_events' }, 400);

      const initData = String(body.initData || '');
      const user = initData ? await verifyAnyBot(initData, env) : null;
      const visitorId = user?.id ? `tg:${user.id}` : `anon:${String(body.visitorId || '')}`;
      const source = normalizeSourceKey(body.source || 'direct');

      try {
        return json(await recordAnalytics(env, body.events, visitorId, source));
      } catch (error) {
        return json({ ok: false }, 200);
      }
    }

    // Короткие ссылки для канала/Авито/сторис: считаем источник через ?src=
    // уже на витрине, а здесь просто перенаправляем без лишних записей KV.
    if (url.pathname === '/go' && request.method === 'GET') {
      const source = normalizeSourceKey(url.searchParams.get('src') || 'direct');
      const to = String(url.searchParams.get('to') || 'store').trim();
      let target = `${STORE_URL}?src=${encodeURIComponent(source)}`;
      const productMatch = /^product:(\d{1,12})$/i.exec(to);
      if (productMatch) {
        target = `${STORE_URL}?product=${productMatch[1]}&src=${encodeURIComponent(source)}`;
      } else if (/^view:(orders|cart)$/i.test(to)) {
        target = `${STORE_URL}?view=${to.split(':')[1].toLowerCase()}&src=${encodeURIComponent(source)}`;
      }
      return Response.redirect(target, 302);
    }


    // Загрузка большого видео кусками: по одному куску до 8 МБ.
    // Так обходим лимит KV в 25 МБ на значение и не шлём base64 (+33%).
    if (url.pathname === '/media-upload' && request.method === 'POST') {
      const initData = url.searchParams.get('initData') || '';
      const user = await verifyAnyBot(initData, env);
      if (!user) return json({ error: 'invalid_init_data' }, 401);
      if (!isManager(user, env)) return json({ error: 'manager_only' }, 403);

      const mediaId = String(url.searchParams.get('id') || '');
      const index = Math.round(Number(url.searchParams.get('index')));
      const total = Math.round(Number(url.searchParams.get('total')));
      const size = Math.round(Number(url.searchParams.get('size')));

      if (!/^[0-9a-f-]{36}$/i.test(mediaId)) return json({ error: 'invalid_media' }, 400);
      if (!Number.isFinite(total) || total < 1 || total > MAX_VIDEO_CHUNKS) {
        return json({ error: 'invalid_chunks' }, 400);
      }
      if (!Number.isFinite(index) || index < 0 || index >= total) {
        return json({ error: 'invalid_chunk' }, 400);
      }
      if (!Number.isFinite(size) || size <= 0 || size > MAX_CHUNKED_VIDEO_BYTES) {
        return json({ error: 'video_too_large' }, 413);
      }

      const chunk = await request.arrayBuffer().catch(() => null);
      if (!chunk || !chunk.byteLength) return json({ error: 'empty_chunk' }, 400);
      if (chunk.byteLength > MAX_VIDEO_CHUNK_BYTES) return json({ error: 'chunk_too_large' }, 413);

      const stored = await env.ORDERS_KV.getWithMetadata(mediaKey(mediaId));
      let metadata = stored?.metadata || null;

      if (index === 0) {
        const contentType = detectVideoMime(new Uint8Array(chunk, 0, Math.min(16, chunk.byteLength)));
        if (!contentType) return json({ error: 'invalid_video' }, 400);
        if (Math.ceil(size / chunk.byteLength) !== total) {
          return json({ error: 'invalid_chunks' }, 400);
        }

        metadata = {
          contentType,
          size,
          chunkSize: chunk.byteLength,
          chunks: total,
          complete: false
        };
        await env.ORDERS_KV.put(mediaKey(mediaId), '', { metadata });
      } else if (!metadata?.chunks) {
        return json({ error: 'start_with_first_chunk' }, 400);
      }

      await env.ORDERS_KV.put(mediaChunkKey(mediaId, index), chunk);

      let complete = false;
      if (index === total - 1) {
        const uploaded = await env.ORDERS_KV.list({ prefix: `${mediaKey(mediaId)}:` });
        if (uploaded.keys.length === total) {
          complete = true;
          await env.ORDERS_KV.put(mediaKey(mediaId), '', {
            metadata: { ...metadata, complete: true }
          });
        }
      }

      return json({ ok: true, index, complete, chunks: total });
    }

    // Публичные ручные правки и каталог: наличие, цена, описание, скрытые и
    // созданные менеджером товары. Все три ответа собираются из одного снимка.
    if ((url.pathname === '/stock' || url.pathname === '/overrides' || url.pathname === '/catalog' || url.pathname === '/kits') && request.method === 'GET') {
      return serveStorefront(request, ctx, env);
    }

    // Ручной запуск дневного отчёта (ключ задаётся секретом REPORT_KEY).
    if (url.pathname === '/run-report' && request.method === 'POST') {
      const key = request.headers.get('x-report-key') || '';
      if (!env.REPORT_KEY || key !== env.REPORT_KEY) return json({ error: 'forbidden' }, 403);
      await sendDailyReport(env);
      return json({ ok: true });
    }

    // Публичные отзывы по товару. В магазине показываем только отзывы,
    // добавленные менеджером пересылкой реального сообщения в Telegram.
    if (url.pathname === '/reviews' && request.method === 'GET') {
      const productId = String(url.searchParams.get('product') || '').trim();
      if (!/^\d{1,12}$/.test(productId)) return json({ reviews: [], count: 0 });

      return cachedPublicJson(request, ctx, REVIEWS_CACHE_TTL_SECONDS, async () => {
        const reviews = await listProductReviews(env, productId);
        const rated = reviews.filter(review => Number(review.rating) > 0);
        const averageRating = rated.length
          ? Math.round((rated.reduce((sum, review) => sum + Number(review.rating), 0) / rated.length) * 10) / 10
          : 0;

        return {
          reviews: reviews.map(publicReview),
          count: reviews.length,
          averageRating,
          ratedCount: rated.length
        };
      });
    }

    // Аналитика воронки — только менеджеру.
    if (url.pathname === '/stats' && request.method === 'GET') {
      const initData = url.searchParams.get('initData') || '';
      const user = await verifyAnyBot(initData, env);
      if (!user) return json({ error: 'invalid_init_data' }, 401);
      if (!isManager(user, env)) return json({ error: 'manager_only' }, 403);

      const days = Math.min(MAX_ANALYTICS_DAYS, Math.max(1, Math.round(Number(url.searchParams.get('days')) || 7)));
      return json(await loadAnalyticsRange(env, days));
    }

    // Единый инбокс менеджера: заказы, брони, отзывы, сообщения, остатки.
    if (url.pathname === '/inbox' && request.method === 'GET') {
      const initData = url.searchParams.get('initData') || '';
      const user = await verifyAnyBot(initData, env);
      if (!user) return json({ error: 'invalid_init_data' }, 401);
      if (!isManager(user, env)) return json({ error: 'manager_only' }, 403);

      return json(await buildManagerInbox(env));
    }

    // История действий менеджеров.
    if (url.pathname === '/actions' && request.method === 'GET') {
      const initData = url.searchParams.get('initData') || '';
      const user = await verifyAnyBot(initData, env);
      if (!user) return json({ error: 'invalid_init_data' }, 401);
      if (!isManager(user, env)) return json({ error: 'manager_only' }, 403);

      return json({ actions: await listManagerActions(env, 50) });
    }

    // Единая ПФ Панель: заказы/деньги, клиенты, брони, контент, гарантия.
    if (url.pathname === '/panel' && request.method === 'GET') {
      const initData = url.searchParams.get('initData') || '';
      const user = await verifyAnyBot(initData, env);
      if (!user) return json({ error: 'invalid_init_data' }, 401);
      if (!isManager(user, env)) return json({ error: 'manager_only' }, 403);

      const days = Math.min(MAX_ANALYTICS_DAYS, Math.max(1, Math.round(Number(url.searchParams.get('days')) || 7)));
      return json(await buildPanelData(env, days));
    }

    // Самодиагностика: KV, бот, вебхук, каталог, кеш и расписание.
    if (url.pathname === '/diagnostics' && request.method === 'GET') {
      const initData = url.searchParams.get('initData') || '';
      const user = await verifyAnyBot(initData, env);
      if (!user) return json({ error: 'invalid_init_data' }, 401);
      if (!isManager(user, env)) return json({ error: 'manager_only' }, 403);

      return json(await buildDiagnostics(env, url.origin));
    }

    // Фото товара из KV: /media/<uuid>. Отдаём с длинным кешем.
    if (url.pathname.startsWith('/media/') && request.method === 'GET') {
      return serveMedia(request, env, ctx, url.pathname.slice('/media/'.length));
    }

    if (request.method === 'GET') {
      const initData = url.searchParams.get('initData') || '';
      const user = await verifyAnyBot(initData, env);
      if (!user) return json({ error: 'invalid_init_data' }, 401);

      const manager = isManager(user, env);
      let visible;

      if (manager) {
        visible = await listOrders(env);
      } else {
        const indexed = await listUserOrders(env, user.id);
        if (indexed) {
          visible = indexed.filter(order => !isTestOrder(order) && String(order.user?.id) === String(user.id));
        } else {
          const allOrders = await listOrders(env);
          visible = allOrders.filter(order => !isTestOrder(order) && String(order.user?.id) === String(user.id));
          // Создаём индекс один раз, чтобы больше не читать все заказы магазина.
          await env.ORDERS_KV.put(userOrdersKey(user.id), JSON.stringify(visible.map(order => order.id)));
        }
      }

      visible.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

      return json({ orders: visible, manager });
    }

    if (request.method !== 'POST') {
      return json({ error: 'method_not_allowed' }, 405);
    }

    let body;
    try {
      body = await request.json();
    } catch (error) {
      return json({ error: 'invalid_json' }, 400);
    }

    const user = await verifyAnyBot(body.initData || '', env);
    if (!user) return json({ error: 'invalid_init_data' }, 401);

    const manager = isManager(user, env);

    // Подписка на поступление товара
    if (body.type === 'watch') {
      const productId = String(body.productId || '').trim();
      if (!productId) return json({ error: 'invalid_product' }, 400);

      await env.ORDERS_KV.put(
        `watch:${productId}:${user.id}`,
        JSON.stringify({
          id: user.id,
          name: user.first_name || '',
          username: user.username || '',
          at: new Date().toISOString()
        })
      );

      const canNotify = await sendTelegram(
        env,
        env.BOT_TOKEN_MAIN || env.BOT_TOKEN,
        user.id,
        '🔔 Хорошо! Напишем, как только товар снова появится в наличии.'
      );

      return json({ ok: true, canNotify });
    }

    // Синхронизация избранного: нужно, чтобы бот предупредил о снижении цены.
    if (body.type === 'favorites') {
      const ids = Array.isArray(body.ids)
        ? body.ids.map(id => String(id)).filter(id => /^\d{1,12}$/.test(id)).slice(0, 50)
        : [];

      await env.ORDERS_KV.put(
        favoritesKey(user.id),
        JSON.stringify({
          ids,
          at: new Date().toISOString(),
          name: user.first_name || '',
          username: user.username || ''
        })
      );

      return json({ ok: true, count: ids.length });
    }

    // Корзина покупателя: по ней бот напомнит, если заказ не оформлен.
    if (body.type === 'cart') {
      const items = Array.isArray(body.items)
        ? body.items
          .map(item => ({
            id: String(item?.id || ''),
            qty: Math.max(1, Math.min(99, Math.round(Number(item?.qty) || 1)))
          }))
          .filter(item => /^\d{1,12}$/.test(item.id))
          .slice(0, 50)
        : [];

      if (!items.length) {
        await env.ORDERS_KV.delete(cartKey(user.id));
        return json({ ok: true, count: 0 });
      }

      await env.ORDERS_KV.put(
        cartKey(user.id),
        JSON.stringify({
          items,
          at: new Date().toISOString(),
          name: user.first_name || '',
          username: user.username || ''
        }),
        { expirationTtl: CART_TTL_SECONDS }
      );

      return json({ ok: true, count: items.length });
    }

    // Бронь товара: предоплата переводом менеджеру, без платёжных шлюзов.
    if (body.type === 'reserve') {
      const productId = String(body.productId || '').trim();
      if (!/^\d{1,12}$/.test(productId)) return json({ error: 'invalid_product' }, 400);

      // Комплект — не отдельная складская единица: бронировать его нельзя.
      const reservedKit = await env.ORDERS_KV.get(kitKey(productId), 'json');
      if (reservedKit) return json({ error: 'kit_not_reservable' }, 400);

      const catalog = await buildProductCatalogMap(env);
      const info = catalog.get(productId);
      if (!info?.price) return json({ error: 'product_missing' }, 404);

      const stockRaw = await env.ORDERS_KV.get(stockKey(productId));
      const stock = Number(stockRaw);
      if (!Number.isFinite(stock) || stock <= 0) return json({ error: 'out_of_stock' }, 409);

      // Одна активная бронь на товар у покупателя — чтобы не плодить заявки.
      const list = await env.ORDERS_KV.list({ prefix: 'reserve:' });
      for (const key of list.keys) {
        const existing = await env.ORDERS_KV.get(key.name, 'json');
        if (
          existing
          && ['pending', 'active'].includes(existing.status)
          && String(existing.user?.id) === String(user.id)
          && String(existing.productId) === productId
        ) {
          return json({
            ok: true,
            already: true,
            reservation: {
              id: existing.id,
              deposit: existing.deposit,
              status: existing.status,
              expiresAt: existing.expiresAt
            }
          });
        }
      }

      const id = crypto.randomUUID();
      const deposit = RESERVATION_DEPOSIT_RUB;
      const managerChatId = env.MANAGER_CHAT_ID || managerIds(env)[0];
      const reservation = {
        id,
        productId,
        productTitle: info.title,
        price: info.price,
        deposit,
        user: {
          id: user.id,
          name: [user.first_name, user.last_name].filter(Boolean).join(' ') || user.username || 'Клиент',
          username: user.username || ''
        },
        status: 'pending',
        createdAt: new Date().toISOString(),
        expiresAt: null,
        managerChatId
      };

      await env.ORDERS_KV.put(reservationKey(id), JSON.stringify(reservation), {
        expirationTtl: RESERVATION_TTL_SECONDS
      });

      const text = [
        '🔒 Заявка на бронь',
        '',
        `Товар: ${info.title}`,
        `Цена: ${formatMoney(info.price)}`,
        `Предоплата: ${formatMoney(deposit)}`,
        `Покупатель: ${reservation.user.name}${reservation.user.username ? ` (@${reservation.user.username})` : ''}`,
        '',
        'Подтвердите получение предоплаты — товар снимется с продажи на 24 часа.'
      ].join('\n');

      const keyboard = {
        inline_keyboard: [
          [{ text: '✅ Оплата получена', callback_data: `res:${id}:confirm` }],
          [{ text: '✖ Отменить', callback_data: `res:${id}:cancel` }]
        ]
      };

      const sent = await sendTelegramResult(env, managerChatId, text, keyboard);
      if (sent.messageId) {
        reservation.managerMessageId = sent.messageId;
        await env.ORDERS_KV.put(reservationKey(id), JSON.stringify(reservation), {
          expirationTtl: RESERVATION_TTL_SECONDS
        });
      }

      return json({
        ok: true,
        reservation: {
          id,
          deposit,
          status: 'pending'
        }
      });
    }

    // Удаление отзыва менеджером из мини-приложения.
    if (body.type === 'review-delete') {
      if (!manager) return json({ error: 'manager_only' }, 403);

      const reviewId = String(body.reviewId || '').trim();
      const productId = String(body.productId || '').trim();
      if (!/^[0-9a-f-]{36}$/i.test(reviewId) || !/^\d{1,12}$/.test(productId)) {
        return json({ error: 'invalid_review' }, 400);
      }

      const review = await deleteReviewById(env, reviewId, productId);
      if (!review) return json({ error: 'not_found' }, 404);

      await logManagerAction(
        env,
        user,
        'review',
        `Удалил отзыв: «${truncateText(review.text, 60)}» — ${review.author?.name || 'Клиент'}`
      );

      return json({ ok: true });
    }

    // Карточка клиента: избранное и переписка (только менеджер).
    if (body.type === 'customer') {
      if (!manager) return json({ error: 'manager_only' }, 403);

      const userId = String(body.userId || '').trim();
      if (!userId) return json({ error: 'invalid_user' }, 400);

      const favorites = await env.ORDERS_KV.get(favoritesKey(userId), 'json');
      const messages = await env.ORDERS_KV.get(messagesKey(userId), 'json');

      return json({
        userId,
        favorites: Array.isArray(favorites?.ids) ? favorites.ids : [],
        favoritesUpdatedAt: favorites?.at || null,
        messages: Array.isArray(messages?.items) ? messages.items : []
      });
    }

    // Закупочная цена товара (только для менеджера). Хранится отдельно от
    // публичного каталога, чтобы не утекала покупателям.
    if (body.type === 'cost') {
      if (!manager) return json({ error: 'manager_only' }, 403);

      const productId = String(body.productId || '').trim();
      if (!/^\d{1,12}$/.test(productId)) return json({ error: 'invalid_product' }, 400);
      if (await env.ORDERS_KV.get(kitKey(productId), 'json')) {
        return json({ error: 'kit_cost_derived' }, 400);
      }

      const cost = parseCost(body.cost);
      if (cost === null) return json({ error: 'invalid_cost' }, 400);

      await env.ORDERS_KV.put(costKey(productId), String(cost));
      await logManagerAction(
        env,
        user,
        'product',
        `Закупка «${String(body.title || `Товар ${productId}`)}»: ${formatMoney(cost)}`
      );
      return json({ ok: true, productId, cost });
    }

    // Настройки ПФ Панели: апсейл-бот и автоответы.
    if (body.type === 'settings') {
      if (!manager) return json({ error: 'manager_only' }, 403);

      const current = await getPanelSettings(env);
      const next = { ...current };
      if (typeof body.upsellEnabled === 'boolean') next.upsellEnabled = body.upsellEnabled;
      if (typeof body.faqEnabled === 'boolean') next.faqEnabled = body.faqEnabled;
      const templateUpdated = typeof body.tgTemplate === 'string';
      if (templateUpdated) {
        next.tgTemplate = body.tgTemplate.trim().slice(0, MAX_CONTENT_TEMPLATE);
      }
      await env.ORDERS_KV.put(settingsKey(), JSON.stringify(next));
      await logManagerAction(
        env,
        user,
        'settings',
        templateUpdated && body.upsellEnabled === undefined && body.faqEnabled === undefined
          ? 'Обновил шаблон Telegram-постов'
          : `Настройки: апсейл ${next.upsellEnabled ? 'вкл' : 'выкл'}, автоответы ${next.faqEnabled ? 'вкл' : 'выкл'}${templateUpdated ? ', шаблон постов' : ''}`
      );
      return json({ ok: true, settings: next });
    }

    // Подтверждение/отмена/выдача брони из ПФ Панели (то же, что кнопки в боте).
    if (body.type === 'reservation') {
      if (!manager) return json({ error: 'manager_only' }, 403);

      const reservationId = String(body.reservationId || '').trim();
      const action = String(body.action || '').trim();
      if (!/^[0-9a-f-]{36}$/i.test(reservationId)) return json({ error: 'invalid_reservation' }, 400);

      const result = await applyReservationAction(env, reservationId, action, user, {});
      if (!result.ok) {
        return json({ error: result.error }, result.error === 'not_found' ? 404 : 400);
      }
      return json({ ok: true, reservation: result.reservation });
    }

    // CRM lite: заметка и теги клиента.
    if (body.type === 'crm-update') {
      if (!manager) return json({ error: 'manager_only' }, 403);

      const userId = String(body.userId || '').trim();
      if (!/^\d{1,20}$/.test(userId)) return json({ error: 'invalid_user' }, 400);

      const existing = (await env.ORDERS_KV.get(crmKey(userId), 'json')) || {};
      const note = String(body.note !== undefined ? body.note : (existing.note || '')).trim().slice(0, MAX_CRM_NOTE);
      const tags = normalizeCrmTags(body.tags !== undefined ? body.tags : existing.tags);
      const now = new Date().toISOString();
      const record = {
        userId,
        note,
        tags,
        createdAt: existing.createdAt || now,
        updatedAt: now,
        updatedBy: user.username || user.first_name || 'manager'
      };
      await env.ORDERS_KV.put(crmKey(userId), JSON.stringify(record));
      await logManagerAction(
        env,
        user,
        'crm',
        `CRM клиента ${userId}: ${tags.length ? `теги ${tags.join(', ')}` : 'заметка'}`
      );
      return json({ ok: true, customer: record });
    }

    // Генерация Telegram-поста нейросетью по загруженному шаблону и запросу.
    // Использует бесплатный дневной лимит Cloudflare Workers AI.
    if (body.type === 'content-ai') {
      if (!manager) return json({ error: 'manager_only' }, 403);

      const prompt = String(body.prompt || '').trim().slice(0, MAX_AI_PROMPT);
      if (prompt.length < 3) return json({ error: 'prompt_required' }, 400);

      const settings = await getPanelSettings(env);
      const template = String(
        body.template !== undefined ? body.template : (settings.tgTemplate || DEFAULT_TG_TEMPLATE)
      ).trim().slice(0, MAX_CONTENT_TEMPLATE);
      if (!template) return json({ error: 'template_required' }, 400);

      const productId = /^\d{1,12}$/.test(String(body.productId || '')) ? String(body.productId) : '';
      const generated = await generateTelegramPostWithAi(env, { template, prompt, productId });
      if (generated.error) return json({ error: generated.error }, generated.error === 'ai_unavailable' ? 503 : 502);

      await logManagerAction(env, user, 'content', 'Сгенерировал Telegram-пост нейросетью по шаблону');
      return json({ ok: true, text: generated.text, model: generated.model });
    }

    // Контент-календарь: запланированная публикация/напоминание менеджеру.
    if (body.type === 'content-add') {
      if (!manager) return json({ error: 'manager_only' }, 403);

      const remindMs = new Date(body.remindAt || 0).getTime();
      if (!Number.isFinite(remindMs)) return json({ error: 'invalid_date' }, 400);

      const title = String(body.title || '').replace(/\s+/g, ' ').trim().slice(0, 160) || 'Публикация';
      const textValue = String(body.text || '').trim().slice(0, MAX_CONTENT_TEXT);
      const kind = ['post', 'story', 'reel', 'avito', 'reminder'].includes(body.kind) ? body.kind : 'post';
      const productId = /^\d{1,12}$/.test(String(body.productId || '')) ? String(body.productId) : '';
      const id = crypto.randomUUID();
      const record = {
        id,
        title,
        text: textValue,
        kind,
        productId,
        productTitle: String(body.productTitle || '').slice(0, 160),
        remindAt: new Date(remindMs).toISOString(),
        createdAt: new Date().toISOString(),
        createdBy: user.username || user.first_name || 'manager',
        sentAt: null
      };
      await env.ORDERS_KV.put(contentKey(id), JSON.stringify(record), {
        expirationTtl: CONTENT_PLAN_TTL_SECONDS
      });
      await logManagerAction(
        env,
        user,
        'content',
        `Контент-план: «${title}» на ${formatBarnaulDateTime(record.remindAt)}`
      );
      return json({ ok: true, item: record });
    }

    if (body.type === 'content-delete') {
      if (!manager) return json({ error: 'manager_only' }, 403);
      const id = String(body.id || '').trim();
      if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ error: 'invalid_content' }, 400);
      const existing = await env.ORDERS_KV.get(contentKey(id), 'json');
      if (!existing) return json({ error: 'not_found' }, 404);
      await env.ORDERS_KV.delete(contentKey(id));
      await logManagerAction(env, user, 'content', `Убрал из контент-плана «${existing.title || 'публикация'}»`);
      return json({ ok: true });
    }

    // Изменение наличия менеджером
    if (body.type === 'stock') {
      if (!manager) return json({ error: 'manager_only' }, 403);

      const productId = String(body.productId || '').trim();
      if (!productId) return json({ error: 'invalid_product' }, 400);

      // У комплекта нет собственного остатка — он считается по составу.
      const stockKit = await env.ORDERS_KV.get(kitKey(productId), 'json');
      if (stockKit) return json({ error: 'kit_stock_derived' }, 400);

      const stock = Math.max(0, Math.min(999, Math.round(Number(body.stock) || 0)));
      const previousStockValue = await env.ORDERS_KV.get(stockKey(productId));
      await env.ORDERS_KV.put(stockKey(productId), String(stock));

      const notified = stock > 0
        ? await notifyWatchers(env, productId, String(body.title || ''), Number(body.price) || 0)
        : 0;

      await logManagerAction(
        env,
        user,
        'stock',
        `Наличие «${String(body.title || `Товар ${productId}`)}»: ${previousStockValue ?? '—'} → ${stock}`
      );

      await purgeStorefrontCache(url.origin);

      return json({ stock, notified });
    }

    // Комплект из существующих товаров: не отдельный склад и не попадает в /catalog.
    if (body.type === 'kit-create') {
      if (!manager) return json({ error: 'manager_only' }, 403);

      const title = String(body.title || '').replace(/\s+/g, ' ').trim().slice(0, 120);
      const price = Math.round(Number(body.price));
      const oldPrice = Math.round(Number(body.oldPrice) || 0);
      const desc = String(body.desc || '').trim().slice(0, 4000);
      const category = PRODUCT_CATEGORIES.includes(body.category) ? body.category : 'accessories';

      if (title.length < 2) return json({ error: 'invalid_title' }, 400);
      if (!Number.isFinite(price) || price <= 0 || price > 1000000) {
        return json({ error: 'invalid_price' }, 400);
      }
      if (!Number.isFinite(oldPrice) || oldPrice < 0 || oldPrice > 1000000) {
        return json({ error: 'invalid_old_price' }, 400);
      }

      const normalized = normalizeKitComponents(body.components);
      if (normalized.error) return json({ error: normalized.error }, 400);

      const lookup = await loadComponentLookup(env);
      const invalidComponent = validateKitComponents(normalized.components, lookup);
      if (invalidComponent) return json(invalidComponent, 400);

      const origin = new URL(request.url).origin;
      const prepared = await prepareKitImages(env, body.images, origin);
      if (prepared.error) return json({ error: prepared.error }, 400);

      // Свои фото необязательны, но без фото в составе комплект публиковать нельзя.
      if (!prepared.images.length && !firstComponentImage(normalized.components, lookup)) {
        return json({ error: 'images_required' }, 400);
      }

      const id = await nextKitId(env);
      const now = new Date().toISOString();
      const kit = {
        id,
        title,
        price,
        oldPrice,
        desc,
        category,
        images: prepared.images,
        badges: normalizeKitBadges(body.badges),
        components: normalized.components,
        custom: true,
        kit: true,
        createdAt: now,
        updatedAt: now,
        createdBy: user.username || user.first_name || 'manager'
      };

      await env.ORDERS_KV.put(kitKey(id), JSON.stringify(kit));
      await logManagerAction(env, user, 'kit', `Создал комплект «${title}» — ${formatMoney(price)}`);
      await purgeStorefrontCache(origin);

      return json({ kit: resolveKits([kit], lookup)[0] });
    }

    // Правка комплекта: состав, цена, текст, бейджи и необязательные свои фото.
    if (body.type === 'kit') {
      if (!manager) return json({ error: 'manager_only' }, 403);

      const kitId = String(body.productId || body.kitId || '').trim();
      if (!/^\d{1,12}$/.test(kitId)) return json({ error: 'invalid_product' }, 400);

      const existing = await env.ORDERS_KV.get(kitKey(kitId), 'json');
      if (!existing) return json({ error: 'kit_missing' }, 404);

      const title = String(body.title || '').replace(/\s+/g, ' ').trim().slice(0, 120);
      const price = Math.round(Number(body.price));
      const oldPrice = Math.round(Number(body.oldPrice) || 0);
      const desc = String(body.desc || '').trim().slice(0, 4000);

      if (title.length < 2) return json({ error: 'invalid_title' }, 400);
      if (!Number.isFinite(price) || price <= 0 || price > 1000000) {
        return json({ error: 'invalid_price' }, 400);
      }
      if (!Number.isFinite(oldPrice) || oldPrice < 0 || oldPrice > 1000000) {
        return json({ error: 'invalid_old_price' }, 400);
      }

      let components = existing.components;
      if (body.components !== undefined) {
        const normalizedInput = normalizeKitComponents(body.components);
        if (normalizedInput.error) return json({ error: normalizedInput.error }, 400);
        components = normalizedInput.components;
      }

      const normalized = normalizeKitComponents(components);
      if (normalized.error) return json({ error: 'invalid_components' }, 400);

      const lookup = await loadComponentLookup(env);
      const invalidComponent = validateKitComponents(normalized.components, lookup);
      if (invalidComponent) return json(invalidComponent, 400);

      const origin = new URL(request.url).origin;
      const previousImages = Array.isArray(existing.images) ? existing.images : [];
      let nextImages = previousImages;
      let imagesChanged = false;

      if (body.images !== undefined) {
        if (!Array.isArray(body.images)) return json({ error: 'invalid_image' }, 400);
        const prepared = await prepareKitImages(env, body.images, origin);
        if (prepared.error) return json({ error: prepared.error }, 400);
        nextImages = prepared.images;
        imagesChanged = true;
      }

      if (!nextImages.length && !firstComponentImage(normalized.components, lookup)) {
        return json({ error: 'images_required' }, 400);
      }

      const now = new Date().toISOString();
      const author = user.username || user.first_name || 'manager';
      const updated = {
        ...existing,
        id: existing.id,
        title,
        price,
        oldPrice,
        desc,
        category: PRODUCT_CATEGORIES.includes(body.category)
          ? body.category
          : (PRODUCT_CATEGORIES.includes(existing.category) ? existing.category : 'accessories'),
        images: nextImages,
        badges: Array.isArray(body.badges)
          ? normalizeKitBadges(body.badges)
          : normalizeKitBadges(existing.badges),
        components: normalized.components,
        custom: true,
        kit: true,
        updatedAt: now,
        updatedBy: author
      };

      await env.ORDERS_KV.put(kitKey(kitId), JSON.stringify(updated));
      if (imagesChanged) await deleteReplacedMedia(env, previousImages, nextImages);

      const changes = [];
      if (Number(existing.price) !== price) {
        changes.push(`цена ${formatMoney(existing.price)} → ${formatMoney(price)}`);
      }
      if (JSON.stringify(existing.components || []) !== JSON.stringify(normalized.components)) {
        changes.push('состав');
      }
      if (imagesChanged) changes.push('фото');

      await logManagerAction(
        env,
        user,
        'kit',
        `Изменил комплект «${title}»${changes.length ? `: ${changes.join(', ')}` : ''}`
      );
      await purgeStorefrontCache(origin);

      return json({ kit: resolveKits([updated], lookup)[0] });
    }

    // Удаление комплекта: чистим только его собственные фото, товары не трогаем.
    if (body.type === 'kit-delete') {
      if (!manager) return json({ error: 'manager_only' }, 403);

      const kitId = String(body.kitId || body.productId || '').trim();
      if (!/^\d{1,12}$/.test(kitId)) return json({ error: 'invalid_product' }, 400);

      const existing = await env.ORDERS_KV.get(kitKey(kitId), 'json');
      if (!existing) return json({ error: 'kit_missing' }, 404);

      await deleteReplacedMedia(env, Array.isArray(existing.images) ? existing.images : [], []);
      await env.ORDERS_KV.delete(kitKey(kitId));

      const watches = await env.ORDERS_KV.list({ prefix: `watch:${kitId}:` });
      await Promise.all(watches.keys.map(key => env.ORDERS_KV.delete(key.name)));
      await deleteProductReviews(env, kitId);

      await logManagerAction(env, user, 'kit', `Удалил комплект «${existing.title || `#${kitId}`}» навсегда`);
      await purgeStorefrontCache(new URL(request.url).origin);

      return json({ ok: true });
    }

    // Новый товар из мини-приложения: фото сохраняем в KV и отдаём через /media/.
    if (body.type === 'product-create') {
      if (!manager) return json({ error: 'manager_only' }, 403);

      const title = String(body.title || '').replace(/\s+/g, ' ').trim().slice(0, 120);
      const price = Math.round(Number(body.price));
      const oldPrice = Math.round(Number(body.oldPrice) || 0);
      const stock = Math.max(0, Math.min(999, Math.round(Number(body.stock) || 0)));
      const desc = String(body.desc || '').trim().slice(0, 4000);
      const category = PRODUCT_CATEGORIES.includes(body.category) ? body.category : 'accessories';
      const gift = Object.hasOwn(GIFT_LABELS, body.gift) ? body.gift : '';
      const giftText = gift ? `${GIFT_LABELS[gift]} в подарок` : '';
      const colors = parseProductColors(body.colors);
      const multiColor = Boolean(body.multiColor);
      const rawImages = Array.isArray(body.images) ? body.images.slice(0, MAX_PRODUCT_IMAGES) : [];
      const hasCost = body.cost !== undefined;
      const costValue = hasCost ? parseCost(body.cost) : null;
      if (hasCost && costValue === null) return json({ error: 'invalid_cost' }, 400);

      if (title.length < 2) return json({ error: 'invalid_title' }, 400);
      if (!Number.isFinite(price) || price <= 0 || price > 1000000) {
        return json({ error: 'invalid_price' }, 400);
      }
      if (!Number.isFinite(oldPrice) || oldPrice < 0 || oldPrice > 1000000) {
        return json({ error: 'invalid_old_price' }, 400);
      }
      if (!rawImages.length) return json({ error: 'images_required' }, 400);

      const origin = new URL(request.url).origin;

      // Сначала проверяем все файлы и только потом пишем в KV, чтобы при
      // ошибке не оставлять «осиротевшие» фото и видео.
      const preparedImages = rawImages.map(raw => {
        try {
          const bytes = base64ToBytes(raw);
          return { bytes, contentType: detectImageMime(bytes) };
        } catch (error) {
          return { bytes: null, contentType: '' };
        }
      });

      if (preparedImages.some(item => !item.contentType)) {
        return json({ error: 'invalid_image' }, 400);
      }
      if (preparedImages.some(item => item.bytes.length > MAX_MEDIA_BYTES)) {
        return json({ error: 'image_too_large' }, 400);
      }

      // Видео, уже загруженное кусками через /media-upload. Проверяем, что
      // запись целая и это действительно видео, а не подставной ID.
      let uploadedVideo = '';
      if (typeof body.videoMediaId === 'string' && body.videoMediaId.trim()) {
        const mediaId = body.videoMediaId.trim();
        if (!/^[0-9a-f-]{36}$/i.test(mediaId)) return json({ error: 'invalid_video' }, 400);

        const meta = (await env.ORDERS_KV.getWithMetadata(mediaKey(mediaId)))?.metadata;
        if (!meta?.chunks || !meta.complete || !String(meta.contentType || '').startsWith('video/')) {
          return json({ error: 'invalid_video' }, 400);
        }

        uploadedVideo = `${origin}/media/${mediaId}`;
      }

      // Короткое видео старым способом (data URL) — на случай кеша клиента.
      let preparedVideo = null;
      if (typeof body.video === 'string' && body.video.trim()) {
        let bytes;
        try {
          bytes = base64ToBytes(body.video);
        } catch (error) {
          return json({ error: 'invalid_video' }, 400);
        }

        const contentType = detectVideoMime(bytes);
        if (!contentType) return json({ error: 'invalid_video' }, 400);
        if (bytes.length > MAX_VIDEO_BYTES) return json({ error: 'video_too_large' }, 400);
        preparedVideo = { bytes, contentType };
      }

      // Постер — первый кадр видео с телефона. Необязателен, но с ним
      // карточка показывает картинку сразу, пока грузится сам ролик.
      let preparedPoster = null;
      if (typeof body.videoPoster === 'string' && body.videoPoster.trim()) {
        try {
          const bytes = base64ToBytes(body.videoPoster);
          const contentType = detectImageMime(bytes);
          if (contentType && bytes.length <= MAX_VIDEO_POSTER_BYTES) {
            preparedPoster = { bytes, contentType };
          }
        } catch (error) {
          // битый постер просто игнорируем
        }
      }

      const images = [];
      for (const item of preparedImages) {
        const mediaId = crypto.randomUUID();
        await env.ORDERS_KV.put(mediaKey(mediaId), item.bytes, { metadata: { contentType: item.contentType } });
        images.push(`${origin}/media/${mediaId}`);
      }

      // Видео необязательно: короткий ролик с телефона.
      let video = uploadedVideo;
      if (!video && preparedVideo) {
        const mediaId = crypto.randomUUID();
        await env.ORDERS_KV.put(mediaKey(mediaId), preparedVideo.bytes, { metadata: { contentType: preparedVideo.contentType } });
        video = `${origin}/media/${mediaId}`;
      }

      let videoPoster = '';
      if (preparedPoster) {
        const mediaId = crypto.randomUUID();
        await env.ORDERS_KV.put(mediaKey(mediaId), preparedPoster.bytes, {
          metadata: { contentType: preparedPoster.contentType }
        });
        videoPoster = `${origin}/media/${mediaId}`;
      }

      const id = await nextCustomId(env);
      const now = new Date().toISOString();
      const product = {
        id,
        category,
        title,
        price,
        oldPrice,
        stock,
        desc,
        images,
        video,
        videoPoster,
        colors,
        multiColor,
        badges: ['new'],
        gift,
        gift_short: giftText,
        gift_desc: giftText ? `🎁 ${giftText}!` : '',
        custom: true,
        createdAt: now,
        updatedAt: now,
        createdBy: user.username || user.first_name || 'manager'
      };

      await env.ORDERS_KV.put(customKey(id), JSON.stringify(product));
      await env.ORDERS_KV.put(stockKey(id), String(stock));
      if (hasCost) await setProductCost(env, id, costValue);

      // Рассылка покупателям о новом товаре. В продакшене не задерживает
      // ответ менеджеру, в тестах без ctx выполняется сразу.
      const broadcast = broadcastNewProduct(env, product).catch(error => {
        console.error('broadcast_failed', error.message);
        return 0;
      });
      if (typeof ctx?.waitUntil === 'function') ctx.waitUntil(broadcast);
      else await broadcast;

      await logManagerAction(env, user, 'product', `Добавил товар «${title}» — ${formatMoney(price)}`);
      await purgeStorefrontCache(url.origin);

      return json({ product: { ...product, ...(hasCost ? { cost: costValue } : {}) } });
    }

    // Удаление товара с витрины. Созданный в мини-приложении удаляем
    // полностью, базовый из products.json — навсегда блокируем через hidden:<id>
    // и вычищаем все ручные правки и подписки.
    if (body.type === 'product-delete') {
      if (!manager) return json({ error: 'manager_only' }, 403);

      const productId = String(body.productId || '').trim();
      if (!productId) return json({ error: 'invalid_product' }, 400);

      // Комплект удаляется только через kit-delete, чтобы не оставить kit:<id> без фото-учёта.
      const deleteKit = await env.ORDERS_KV.get(kitKey(productId), 'json');
      if (deleteKit) return json({ error: 'is_kit' }, 400);

      const watches = await env.ORDERS_KV.list({ prefix: `watch:${productId}:` });

      const custom = await env.ORDERS_KV.get(customKey(productId), 'json');
      if (!custom) {
        await env.ORDERS_KV.put(`hidden:${productId}`, '1');
        await env.ORDERS_KV.delete(stockKey(productId));
        await env.ORDERS_KV.delete(productKey(productId));
        await env.ORDERS_KV.delete(costKey(productId));
        await Promise.all(watches.keys.map(key => env.ORDERS_KV.delete(key.name)));
        await deleteProductReviews(env, productId);
        await logManagerAction(
          env,
          user,
          'product',
          `Убрал базовый товар «${BASE_PRODUCT_TITLES[productId] || `#${productId}`}» с витрины`
        );
        await purgeStorefrontCache(url.origin);
        return json({ ok: true, hidden: true });
      }

      const images = Array.isArray(custom.images) ? custom.images : [];
      await Promise.all(images.map(async image => {
        const mediaId = mediaIdFromUrl(image);
        if (mediaId) await deleteMedia(env, mediaId);
      }));

      const videoMediaId = mediaIdFromUrl(custom.video || '');
      if (videoMediaId) await deleteMedia(env, videoMediaId);

      const posterMediaId = mediaIdFromUrl(custom.videoPoster || '');
      if (posterMediaId) await deleteMedia(env, posterMediaId);

      await env.ORDERS_KV.delete(customKey(productId));
      await env.ORDERS_KV.delete(stockKey(productId));
      await env.ORDERS_KV.delete(productKey(productId));
      await env.ORDERS_KV.delete(costKey(productId));
      await Promise.all(watches.keys.map(key => env.ORDERS_KV.delete(key.name)));
      await deleteProductReviews(env, productId);

      await logManagerAction(env, user, 'product', `Удалил товар «${custom.title || `#${productId}`}» навсегда`);
      await purgeStorefrontCache(url.origin);

      return json({ ok: true });
    }

    // Правка товара: текст, цена, наличие, описание, фото, видео и подарок.
    if (body.type === 'product') {
      if (!manager) return json({ error: 'manager_only' }, 403);

      const productId = String(body.productId || '').trim();
      const title = String(body.title || '').replace(/\s+/g, ' ').trim().slice(0, 120);
      const price = Math.round(Number(body.price));
      const oldPrice = Math.round(Number(body.oldPrice) || 0);
      const stock = Math.max(0, Math.min(999, Math.round(Number(body.stock) || 0)));
      const desc = String(body.desc || '').trim().slice(0, 4000);
      const previousStock = Number(body.previousStock);
      const hasCost = body.cost !== undefined;
      const costValue = hasCost ? parseCost(body.cost) : null;
      if (hasCost && costValue === null) return json({ error: 'invalid_cost' }, 400);

      if (!productId) return json({ error: 'invalid_product' }, 400);

      // Комплект правится только через type: 'kit' — у него другой состав полей.
      const editingKit = await env.ORDERS_KV.get(kitKey(productId), 'json');
      if (editingKit) return json({ error: 'is_kit' }, 400);

      if (title.length < 2) return json({ error: 'invalid_title' }, 400);
      if (!Number.isFinite(price) || price <= 0 || price > 1000000) {
        return json({ error: 'invalid_price' }, 400);
      }
      if (!Number.isFinite(oldPrice) || oldPrice < 0 || oldPrice > 1000000) {
        return json({ error: 'invalid_old_price' }, 400);
      }

      const now = new Date().toISOString();
      const author = user.username || user.first_name || 'manager';
      const origin = new URL(request.url).origin;

      // Товар, созданный из мини-приложения, правим прямо в custom:<id>,
      // а не через наложение правки на products.json.
      const custom = await env.ORDERS_KV.get(customKey(productId), 'json');
      const previousOverride = custom ? null : await env.ORDERS_KV.get(productKey(productId), 'json');

      // Новые фото сохраняем в KV, уже загруженные оставляем ссылками.
      let nextImages = null;
      if (Array.isArray(body.images)) {
        const prepared = await prepareEditImages(env, body.images, origin);
        if (prepared.error) return json({ error: prepared.error }, 400);
        nextImages = prepared.images;
      }

      // Видео: заменить, удалить или оставить прежним.
      const previousVideo = custom ? (custom.video || '') : (previousOverride?.video || '');
      const previousPoster = custom ? (custom.videoPoster || '') : (previousOverride?.videoPoster || '');
      let nextVideo = previousVideo;
      let nextPoster = previousPoster;
      let videoChanged = false;

      if (body.removeVideo === true) {
        nextVideo = '';
        nextPoster = '';
        videoChanged = true;
      } else if (typeof body.videoMediaId === 'string' && body.videoMediaId.trim()) {
        const mediaId = body.videoMediaId.trim();
        if (!/^[0-9a-f-]{36}$/i.test(mediaId)) return json({ error: 'invalid_video' }, 400);

        const meta = (await env.ORDERS_KV.getWithMetadata(mediaKey(mediaId)))?.metadata;
        if (!meta?.chunks || !meta.complete || !String(meta.contentType || '').startsWith('video/')) {
          return json({ error: 'invalid_video' }, 400);
        }

        nextVideo = `${origin}/media/${mediaId}`;
        nextPoster = '';
        videoChanged = true;
      }

      if (nextVideo && typeof body.videoPoster === 'string' && body.videoPoster.trim()) {
        const poster = await prepareEditPoster(env, body.videoPoster, origin);
        if (poster) {
          nextPoster = poster;
          videoChanged = true;
        }
      }

      const gift = typeof body.gift === 'string' ? giftFields(body.gift) : null;
      const colorsUpdate = (body.colors !== undefined || body.multiColor !== undefined)
        ? { colors: parseProductColors(body.colors), multiColor: Boolean(body.multiColor) }
        : null;

      if (custom) {
        const previousPrice = Number(custom.price) > 0 ? Number(custom.price) : price;
        const updated = {
          ...custom,
          title,
          price,
          oldPrice,
          desc,
          updatedAt: now,
          updatedBy: author
        };

        if (PRODUCT_CATEGORIES.includes(body.category)) updated.category = body.category;
        if (nextImages) updated.images = nextImages;
        if (videoChanged) {
          updated.video = nextVideo;
          updated.videoPoster = nextPoster;
        }
        if (gift) Object.assign(updated, gift);
        if (colorsUpdate) Object.assign(updated, colorsUpdate);

        await env.ORDERS_KV.put(customKey(productId), JSON.stringify(updated));
        await env.ORDERS_KV.put(stockKey(productId), String(stock));
        if (hasCost) await setProductCost(env, productId, costValue);

        await Promise.all([
          nextImages ? deleteReplacedMedia(env, custom.images, nextImages) : null,
          videoChanged
            ? deleteReplacedMedia(env, [previousVideo, previousPoster], [nextVideo, nextPoster])
            : null
        ].filter(Boolean));

        const backInStock = stock > 0 && Number.isFinite(previousStock) && previousStock <= 0;
        const notified = backInStock
          ? await notifyWatchers(env, productId, title, price)
          : 0;
        const priceDropNotified = await notifyFavoriters(env, productId, title, previousPrice, price);

        const changes = [];
        if (Number(custom.price) !== price) {
          changes.push(`цена ${formatMoney(custom.price)} → ${formatMoney(price)}`);
        }
        if (Number.isFinite(previousStock) && Number(previousStock) !== stock) {
          changes.push(`остаток ${previousStock} → ${stock}`);
        }
        if (nextImages) changes.push('фото');
        if (videoChanged) changes.push('видео');
        if (gift) changes.push('подарок');
        if (colorsUpdate) changes.push('цвета');
        if (hasCost) changes.push(`закупка ${formatMoney(costValue)}`);

        await logManagerAction(
          env,
          user,
          'product',
          `Изменил «${title}»${changes.length ? `: ${changes.join(', ')}` : ''}`
        );

        return json({
          product: { ...updated, stock, images: updated.images || custom.images || [], ...(hasCost ? { cost: costValue } : {}) },
          notified,
          priceDropNotified
        });
      }

      const previousPrice = Number(previousOverride?.price) > 0
        ? Number(previousOverride.price)
        : BASE_PRICES[productId];

      const product = {
        title,
        price,
        oldPrice,
        desc,
        updatedAt: now,
        updatedBy: author
      };

      if (nextImages) product.images = nextImages;
      if (videoChanged) {
        product.video = nextVideo;
        product.videoPoster = nextPoster;
      }
      if (gift) Object.assign(product, gift);
      if (colorsUpdate) Object.assign(product, colorsUpdate);

      await env.ORDERS_KV.put(productKey(productId), JSON.stringify(product));
      await env.ORDERS_KV.put(stockKey(productId), String(stock));
      if (hasCost) await setProductCost(env, productId, costValue);

      await Promise.all([
        nextImages ? deleteReplacedMedia(env, previousOverride?.images, nextImages) : null,
        videoChanged
          ? deleteReplacedMedia(env, [previousVideo, previousPoster], [nextVideo, nextPoster])
          : null
      ].filter(Boolean));

      // Подписчиков беспокоим только если товар реально вернулся в наличие.
      const backInStock = stock > 0 && Number.isFinite(previousStock) && previousStock <= 0;
      const notified = backInStock
        ? await notifyWatchers(env, productId, title, price)
        : 0;

      // Снижение цены — повод написать тем, у кого товар в избранном.
      const priceDropNotified = await notifyFavoriters(env, productId, title, previousPrice, price);

      const changes = [];
      if (Number(previousPrice) !== price) {
        changes.push(`цена ${formatMoney(previousPrice)} → ${formatMoney(price)}`);
      }
      if (Number.isFinite(previousStock) && Number(previousStock) !== stock) {
        changes.push(`остаток ${previousStock} → ${stock}`);
      }
      if (nextImages) changes.push('фото');
      if (videoChanged) changes.push('видео');
      if (gift) changes.push('подарок');
      if (colorsUpdate) changes.push('цвета');
      if (hasCost) changes.push(`закупка ${formatMoney(costValue)}`);

      await logManagerAction(
        env,
        user,
        'product',
        `Изменил «${title}»${changes.length ? `: ${changes.join(', ')}` : ''}`
      );

      await purgeStorefrontCache(url.origin);

      return json({ product: { ...product, stock, ...(hasCost ? { cost: costValue } : {}) }, notified, priceDropNotified });
    }

    // Смена статуса менеджером
    if (body.type === 'status') {
      if (!manager) return json({ error: 'manager_only' }, 403);

      const order = await getOrder(env, body.id);
      if (!order) return json({ error: 'not_found' }, 404);

      const status = STATUS_ALIASES[body.status] || body.status;
      if (!ORDER_STATUSES.includes(status)) return json({ error: 'bad_status' }, 400);
      const previousStatus = normalizeStatus(order.status);
      if (previousStatus === status) return json({ order });

      applyOrderStatus(order, status, user.username || user.first_name || 'manager');
      await putOrder(env, order);
      await scheduleOrderWarranty(env, order);
      await notifyBuyer(env, order, status);

      await logManagerAction(
        env,
        user,
        'order',
        `Заказ ${order.id}: ${ORDER_STATUS_LABELS[previousStatus]} → ${ORDER_STATUS_LABELS[status]}`
      );

      return json({ order });
    }

    // Удаление тестового заказа менеджером.
    if (body.type === 'delete') {
      if (!manager) return json({ error: 'manager_only' }, 403);

      const order = await getOrder(env, body.id);
      if (!order) return json({ error: 'not_found' }, 404);
      if (!isTestOrder(order)) return json({ error: 'test_only' }, 403);

      await env.ORDERS_KV.delete(`order:${order.id}`);
      return json({ ok: true });
    }

    // Создание или обновление заказа
    const order = body.order;
    if (!order || !order.id || !Array.isArray(order.items)) {
      return json({ error: 'invalid_order' }, 400);
    }

    order.user = order.user || {};
    order.updatedAt = order.updatedAt || new Date().toISOString();
    order.createdAt = order.createdAt || order.updatedAt;

    if (!manager) {
      order.user.id = user.id;
      order.user.username = user.username || '';
      order.user.first_name = user.first_name || '';
      order.source = normalizeSourceKey(body.source || order.source || 'direct');
    }

    const existing = await getOrder(env, order.id);
    if (existing && !manager) {
      if (String(existing.user?.id) !== String(user.id)) {
        return json({ error: 'forbidden' }, 403);
      }
      // После того как менеджер принял заказ, покупатель его не редактирует.
      if (normalizeStatus(existing.status) !== 'created') {
        return json({ error: 'order_locked' }, 409);
      }
    }

    const isNew = !existing;

    if (!manager && isNew) {
      const retryAfter = await orderRateLimit(env, user.id, order.id);
      if (retryAfter > 0) {
        return json({ error: 'too_fast', retryAfter }, 429);
      }
    }

    if (!manager) {
      // Покупатель может только подтвердить отправку своего заказа.
      const currentStatus = existing ? normalizeStatus(existing.status) : 'created';
      const nextStatus = normalizeStatus(order.status || currentStatus);
      if (nextStatus !== currentStatus) {
        if (!(currentStatus === 'created' && nextStatus === 'manager')) {
          return json({ error: 'status_manager_only' }, 403);
        }
      }
      order.status = existing ? nextStatus : 'created';

      // Цены и итог проверяем по каталогу и ручным правкам менеджера.
      const pricing = await validateOrderPricing(env, order);
      const receivedTotal = Number(order.total) || 0;
      order.subtotal = pricing.subtotal;
      order.qtyDiscount = pricing.qtyDiscount;
      order.promoDiscount = pricing.promoDiscount;
      order.total = pricing.total;
      if (pricing.mismatch) {
        order.priceMismatch = {
          expectedTotal: pricing.total,
          receivedTotal,
          at: new Date().toISOString()
        };
      }
    } else {
      order.status = normalizeStatus(order.status);
    }

    await putOrder(env, order);

    if (isNew && order.user?.id) {
      await addUserOrder(env, order.user.id, order.id);
    }

    if (normalizeStatus(order.status) === 'received') {
      await scheduleOrderWarranty(env, order);
    }

    if (isNew && !manager && !isTestOrder(order)) {
      // Заказ уже сохранён: сбой уведомления или аналитики не должен
      // превращать успешное оформление в ошибку.
      await Promise.allSettled([
        notifyManager(env, order),
        recordOrderAnalytics(env, order),
        sendUpsellOffer(env, order),
        order.user?.id ? env.ORDERS_KV.delete(cartKey(order.user.id)) : Promise.resolve()
      ]);
    }

    return json({ order });
  },

  async scheduled(event, env, ctx) {
    // Вебхуки, брони и рассылки — каждые 15 минут; корзины и контент — раз в час.
    ctx.waitUntil(ensureTelegramWebhooks(env, WORKER_URL).catch(() => {}));
    ctx.waitUntil(releaseExpiredReservations(env).catch(() => {}));
    ctx.waitUntil(processBroadcasts(env).catch(() => {}));

    if (event.cron === '0 * * * *') {
      ctx.waitUntil(sendCartReminders(env).catch(() => {}));
      ctx.waitUntil(sendContentReminders(env).catch(() => {}));
    }

    if (event.cron === '0 14 * * *') {
      ctx.waitUntil(sendDailyReport(env));
      ctx.waitUntil(sendWarrantyReminders(env).catch(() => {}));
    }
  }
};
