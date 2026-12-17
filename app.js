'use strict';

const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
process.env.TZ ||= 'Asia/Tashkent';

const crypto = require('node:crypto');
const fs = require('node:fs');
const express = require('express');
const mongoose = require('mongoose');
const { Telegraf, Telegram, session } = require('telegraf');
const {
  isActiveMember,
  findPostableChannel,
  findPostableChat,
  verifyTelegramInitData,
  buildMiniAppStatistics,
  POLLING_LEASE_KEY,
  POLLING_LEASE_DURATION_MS,
  POLLING_LEASE_RENEW_INTERVAL_MS,
  createLeaseExpiry,
  getLeaseRetryDelay
} = require('./channel');

// ============================================================================
// 1. Sozlamalar
// ============================================================================

const BOT_TOKEN = process.env.BOT_TOKEN;
if (!BOT_TOKEN) throw new Error('BOT_TOKEN is missing. Copy .env.example to .env and add the token.');
const MONGODB_URI = process.env.MONGODB_URI;
if (!MONGODB_URI) throw new Error('MONGODB_URI is missing. Add the MongoDB connection string to .env.');

const PORT = Number(process.env.PORT) || 3000;
const ADMIN_IDS = new Set(
  String(process.env.ADMIN_IDS || '7669387254')
    .split(',')
    .map((value) => Number(value.trim()))
    .filter((value) => Number.isSafeInteger(value) && value > 0)
);
if (!ADMIN_IDS.size) throw new Error('ADMIN_IDS must contain at least one Telegram user ID.');

const BOT_TIMEZONE = 'Asia/Tashkent';
const USE_CUSTOM_EMOJI = !/^(0|false|off|no)$/i.test(process.env.CUSTOM_EMOJI || '');
const WEB_APP_URL = resolveWebAppUrl();

const LIMITS = Object.freeze({
  freeChannels: 1,
  freePostsPerDay: 3,
  caption: 1024,
  text: 4096,
  buttonText: 64,
  buttonsPerRow: 8,
  buttonRows: 20,
  templates: 20,
  defaultPremiumPrice: 50,
  maxPremiumPrice: 10000
});
const DAY_MS = 24 * 60 * 60 * 1000;
const MAIN_CONFIG_KEY = 'main_config';
const COUNTER_KEY = 'personal_id_counter';
const FIRST_PERSONAL_ID = 1728000;
const CONFIG_TTL_MS = 15000;
const SUBSCRIPTION_CACHE_MS = 5 * 60 * 1000;
const CHAT_REQUEST_IDS = Object.freeze({ channel: 73101, group: 73102 });
const BUTTON_STYLES = new Set(['primary', 'success', 'danger']);

function resolveWebAppUrl() {
  const explicit = process.env.WEB_APP_URL?.trim();
  const renderUrl = process.env.RENDER_EXTERNAL_URL?.trim();
  const value = explicit || (renderUrl ? `${renderUrl.replace(/\/+$/, '')}/app` : '');
  if (!value) return '';
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`WEB_APP_URL is not a valid URL: ${value}`);
  }
  if (url.protocol !== 'https:') throw new Error('WEB_APP_URL must be an HTTPS address.');
  return url.toString();
}

// ============================================================================
// 2. Premium emoji va tugma uslublari
// ============================================================================

const EMOJIS = Object.freeze({
  phone: { emoji: '📱', id: '5407025283456835913' },
  note: { emoji: '📝', id: '5370546867786523009' },
  announce: { emoji: '📢', id: '5972335630644943766' },
  stats: { emoji: '📊', id: '5431577498364158238' },
  user: { emoji: '👤', id: '5316727448644103237' },
  premium: { emoji: '💎', id: '5393396291369725822' },
  help: { emoji: '❓', id: '5424642182743088988' },
  add: { emoji: '➕', id: '5258108352008823107' },
  delete: { emoji: '🗑', id: '5258130763148172425' },
  back: { emoji: '⬅️', id: '5971875759906626201' },
  link: { emoji: '🔗', id: '5395499356465968344' },
  send: { emoji: '📤', id: '5972094476821208559' },
  cancel: { emoji: '❌', id: '5391126096211110962' },
  blue: { emoji: '🔵', id: '5231031220317484418' },
  green: { emoji: '🟢', id: '5231365622176184397' },
  red: { emoji: '🔴', id: '5228752542598464650' },
  megaphone: { emoji: '📣', id: '5260268501515377807' },
  growth: { emoji: '📈', id: '5258391025281408576' },
  lock: { emoji: '🔒', id: '4904500559203009298' },
  blocked: { emoji: '🚫', id: '5393391124524067990' },
  done: { emoji: '✅', id: '5971815857997750999' },
  image: { emoji: '🖼', id: '5971957540378910955' },
  write: { emoji: '✍️', id: '5470060791883374114' },
  payment: { emoji: '💳', id: '5974575468974705730' },
  settings: { emoji: '⚙️', id: '5974411495713294659' },
  search: { emoji: '🔍', id: '5231012545799666522' },
  message: { emoji: '💬', id: '5393314064220843793' }
});
const EMOJI_BY_ID = new Map(Object.values(EMOJIS).map((item) => [item.id, item]));

// Telegram custom emoji yoki tugma rangini rad etsa, bir muddat oddiy formatga o‘tamiz.
const FALLBACK_PAUSE_MS = 6 * 60 * 60 * 1000;
let customEmojiPausedUntil = 0;
let buttonStylesPausedUntil = 0;
const customEmojiEnabled = () => USE_CUSTOM_EMOJI && Date.now() >= customEmojiPausedUntil;
const buttonStylesEnabled = () => Date.now() >= buttonStylesPausedUntil;

/** HTML xabar uchun emoji: premium custom emoji yoki oddiy emoji. */
function e(key) {
  const item = EMOJIS[key];
  if (!item) return '';
  return customEmojiEnabled() ? `<tg-emoji emoji-id="${item.id}">${item.emoji}</tg-emoji>` : item.emoji;
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"]/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;'
  })[char]);
}

// --- Xabar bezaklari -------------------------------------------------------

const compact = (lines) => lines.flat().filter((line) => line !== null && line !== undefined && line !== false);
/** Ma’lumotlar bloki (Telegram blockquote). */
const quote = (...lines) => `<blockquote>${compact(lines).join('\n')}</blockquote>`;
/** Uzun ro‘yxatlar uchun yig‘iladigan blok. */
const expandable = (...lines) => `<blockquote expandable>${compact(lines).join('\n')}</blockquote>`;
/** Xabarni qismlardan yig‘adi: bo‘sh qismlar tashlab yuboriladi, qismlar orasida bo‘sh qator. */
const card = (...blocks) => compact(blocks).join('\n\n');

function progressBar(value, total, size = 10) {
  const ratio = total > 0 ? Math.min(1, Math.max(0, value / total)) : 0;
  const filled = Math.round(ratio * size);
  return `${'▰'.repeat(filled)}${'▱'.repeat(size - filled)}`;
}

function stepBadge(current, total = 3) {
  return `<i>${current}-qadam / ${total}</i>  ${'●'.repeat(current)}${'○'.repeat(total - current)}`;
}

function apiDescription(error) {
  return String(error?.response?.description || error?.description || error?.message || '');
}

function mapButtons(markup, transform) {
  if (!markup || typeof markup !== 'object') return undefined;
  let found = false;
  const result = { ...markup };
  for (const key of ['keyboard', 'inline_keyboard']) {
    if (!Array.isArray(result[key])) continue;
    found = true;
    result[key] = result[key].map((row) => (Array.isArray(row)
      ? row.map((button) => (button && typeof button === 'object' ? transform(button) : button))
      : row));
  }
  return found ? result : undefined;
}

function stripCustomEmoji(payload) {
  let changed = false;
  const result = { ...payload };
  for (const key of ['text', 'caption']) {
    if (typeof result[key] !== 'string') continue;
    const replaced = result[key].replace(/<tg-emoji\s+emoji-id="\d+">([^<]*)<\/tg-emoji>/g, '$1');
    if (replaced !== result[key]) {
      result[key] = replaced;
      changed = true;
    }
  }
  for (const key of ['entities', 'caption_entities']) {
    if (!Array.isArray(result[key])) continue;
    const filtered = result[key].filter((entity) =>
      !(entity?.type === 'custom_emoji' && EMOJI_BY_ID.has(String(entity.custom_emoji_id))));
    if (filtered.length !== result[key].length) {
      result[key] = filtered;
      changed = true;
    }
  }
  const markup = mapButtons(result.reply_markup, (button) => {
    if (!button.icon_custom_emoji_id) return button;
    const { icon_custom_emoji_id: iconId, ...rest } = button;
    const item = EMOJI_BY_ID.get(String(iconId));
    changed = true;
    return item && typeof rest.text === 'string' ? { ...rest, text: `${item.emoji} ${rest.text}` } : rest;
  });
  if (markup) result.reply_markup = markup;
  return changed ? result : null;
}

function stripButtonStyles(payload) {
  let changed = false;
  const markup = mapButtons(payload.reply_markup, (button) => {
    if (!('style' in button)) return button;
    const { style, ...rest } = button;
    changed = true;
    return rest;
  });
  return changed ? { ...payload, reply_markup: markup } : null;
}

function formattingFallback(error, payload) {
  if (error?.response?.error_code !== 400 || !payload || typeof payload !== 'object') return null;
  const description = apiDescription(error);
  if (/emoji|DOCUMENT_INVALID/i.test(description)) {
    const fallback = stripCustomEmoji(payload);
    if (fallback) customEmojiPausedUntil = Date.now() + FALLBACK_PAUSE_MS;
    return fallback;
  }
  if (/style/i.test(description)) {
    const fallback = stripButtonStyles(payload);
    if (fallback) buttonStylesPausedUntil = Date.now() + FALLBACK_PAUSE_MS;
    return fallback;
  }
  return null;
}

// Telegraf har bir update uchun yangi Telegram obyektini yaratadi, shuning uchun
// fallback prototipga qo‘yiladi: ctx.reply ham, bot.telegram ham undan foydalanadi.
const originalCallApi = Telegram.prototype.callApi;
Telegram.prototype.callApi = async function callApiWithFallback(method, payload, options) {
  let candidate = payload;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await originalCallApi.call(this, method, candidate, options);
    } catch (error) {
      const fallback = attempt < 2 ? formattingFallback(error, candidate) : null;
      if (!fallback) throw error;
      console.warn(`Telegram ${method}: formatlash rad etildi, oddiy variant yuborilmoqda.`, apiDescription(error));
      candidate = fallback;
    }
  }
};

// ============================================================================
// 3. Admin sozlay oladigan xabar va tugma matnlari
// ============================================================================

const MESSAGE_OPTIONS = [
  {
    id: 'welcome',
    label: 'Xush kelibsiz xabari',
    text: 'Assalomu alaykum! Kanal postlarini boshqarish botiga xush kelibsiz.',
    variants: ['Xush kelibsiz! Botimizga marhamat.', 'Assalomu alaykum! Bot xizmatga tayyor.']
  },
  {
    id: 'preview',
    label: 'Post preview tasdiqlash xabari',
    text: 'Preview tayyor. Yuborishni tasdiqlaysizmi?',
    variants: ['Post ko‘rib chiqishga tayyor. Yuborilsinmi?', 'Post tayyor. Davom etamizmi?']
  },
  {
    id: 'post_missing',
    label: 'Post ma’lumoti topilmaganda',
    text: 'Post ma’lumotlari topilmadi. Postni qaytadan yarating.',
    legacyFind: 'Post ma\'lumotlari topilmadi.',
    variants: ['Post ma’lumoti mavjud emas.', 'Post topilmadi. Qaytadan urinib ko‘ring.']
  },
  {
    id: 'channel_missing',
    label: 'Kanal topilmaganda',
    text: 'Kanal topilmadi.',
    variants: ['Kanal yoki guruh topilmadi.', 'Tanlangan kanal mavjud emas.']
  },
  {
    id: 'cancelled',
    label: 'Amal bekor qilinganda',
    text: 'Amal bekor qilindi.',
    variants: ['Jarayon bekor qilindi.', 'Bekor qilindi. Boshqa amalni tanlashingiz mumkin.']
  },
  {
    id: 'technical_error',
    label: 'Texnik xatolik xabari',
    text: 'Texnik xatolik yuz berdi. Qaytadan urinib ko‘ring.',
    legacyFind: 'Texnik xatolik yuz berdi. Qaytadan urinib ko\'ring.',
    variants: ['Xatolik yuz berdi. Iltimos, qayta urinib ko‘ring.', 'Hozircha amal bajarilmadi. Keyinroq urinib ko‘ring.']
  },
  {
    id: 'menu_hint',
    label: 'Menyu tanlash eslatmasi',
    text: 'Kerakli amalni pastki menyudan tanlang.',
    variants: ['Davom etish uchun menyudan amalni tanlang.', 'Quyidagi tugmalardan birini bosing.']
  },
  {
    id: 'already_premium',
    label: 'Premium faol bo‘lgandagi xabar',
    text: 'Siz allaqachon premium tarifga egasiz.',
    variants: ['Premium tarifingiz allaqachon faol.', 'Siz Premium foydalanuvchisiz.']
  },
  {
    id: 'subscription_success',
    label: 'Obuna tasdiqlangandagi xabar',
    text: 'Obuna tasdiqlandi. Botdan foydalanishingiz mumkin.',
    variants: ['Obunangiz tasdiqlandi. Botdan foydalanishni boshlang.', 'Hammasi tayyor! Botdan foydalanishingiz mumkin.']
  },
  {
    id: 'post_sent',
    label: 'Post yuborilgandagi xabar',
    text: 'Post muvaffaqiyatli yuborildi.',
    legacyFind: 'kanalga muvaffaqiyatli yuborildi.',
    legacyVariants: ['kanalga post yuborildi.', 'kanalga post joylandi.'],
    variants: ['Post kanalga yuborildi.', 'Post kanalga joylandi.']
  }
];

const BUTTON_OPTIONS = [
  { id: 'create_post', label: 'Post yaratish', emoji: 'write', style: 'success', variants: ['Yangi post', 'Post boshlash'] },
  { id: 'channels', label: 'Kanallarim', emoji: 'announce', style: 'primary', variants: ['Kanallar va guruhlar', 'Ulangan kanallar'] },
  { id: 'add_channel', label: 'Kanal yoki guruh ulash', emoji: 'add', style: 'success', variants: ['Kanal ulash', 'Guruh ulash'] },
  { id: 'statistics', label: 'Post statistikasi', emoji: 'stats', style: 'primary', variants: ['Statistika', 'Natijalar'] },
  { id: 'profile', label: 'Profilim', emoji: 'user', style: 'primary', variants: ['Mening profilim', 'Hisobim'] },
  { id: 'premium', label: 'Premium', emoji: 'premium', style: 'success', variants: ['Premium tarif', 'Premium olish'] },
  { id: 'help', label: 'Yordam', emoji: 'help', style: 'primary', variants: ['Yordam olish', 'Qo‘llanma'] },
  { id: 'back', label: 'Orqaga', emoji: 'back', style: null, variants: ['Ortga qaytish', 'Oldingi menyu'] },
  { id: 'cancel', label: 'Bekor qilish', emoji: 'cancel', style: 'danger', variants: ['Jarayonni bekor qilish', 'To‘xtatish'] },
  { id: 'confirm', label: 'Tasdiqlash', emoji: 'done', style: 'success', variants: ['Ha, tasdiqlayman', 'Davom etish'] },
  { id: 'preview', label: 'Preview', emoji: 'search', style: 'primary', variants: ['Ko‘rib chiqish', 'Postni ko‘rish'] },
  { id: 'publish', label: 'Postni yuborish', emoji: 'send', style: 'success', variants: ['Hozir yuborish', 'Postni joylash'] },
  {
    id: 'add_link',
    label: 'Havolali tugma qo‘shish',
    legacyFind: 'Havolali tugma qo\'shish',
    emoji: 'link',
    style: 'primary',
    variants: ['Havola tugmasi qo‘shish', 'Tugma qo‘shish']
  }
];
const MESSAGE_BY_ID = new Map(MESSAGE_OPTIONS.map((option) => [option.id, option]));
const BUTTON_BY_ID = new Map(BUTTON_OPTIONS.map((option) => [option.id, option]));
const MENU_IDS = ['create_post', 'channels', 'statistics', 'profile', 'premium', 'help'];
const ADMIN_MENU_LABEL = 'Admin panel';
const COLOR_NAMES = { primary: 'ko‘k', success: 'yashil', danger: 'qizil', none: 'rangsiz' };

// ============================================================================
// 4. MongoDB
// ============================================================================

mongoose.set('strictQuery', true);

const userSchema = new mongoose.Schema({
  telegramId: { type: Number, unique: true, required: true },
  username: { type: String, default: '' },
  nickname: { type: String, default: '' },
  referredBy: { type: Number, default: null },
  joinedAt: { type: Date, default: Date.now },
  personalId: { type: Number, index: true },
  language: { type: String, default: 'uz' },
  channels: { type: Array, default: [] },
  premium: { type: Boolean, default: false },
  premiumPurchasedAt: { type: Date, default: null },
  telegramPaymentChargeIds: { type: [String], default: [] },
  postLog: { type: Array, default: [] },
  templates: { type: Array, default: [] },
  publishedPosts: { type: Number, default: 0 },
  publishedChannels: { type: Number, default: 0 },
  lastPublishedAt: { type: Date, default: null },
  postStats: { type: Array, default: [] },
  blocked: { type: Boolean, default: false }
}, { versionKey: false });

const botConfigSchema = new mongoose.Schema({
  configKey: { type: String, default: MAIN_CONFIG_KEY, unique: true },
  channels: { type: Array, default: [] },
  settings: { type: mongoose.Schema.Types.Mixed, default: {} },
  stats: { type: mongoose.Schema.Types.Mixed, default: {} },
  seq: { type: Number },
  leaseOwner: { type: String },
  leaseExpiresAt: { type: Date }
}, { versionKey: false, minimize: false });

const User = mongoose.models.User || mongoose.model('User', userSchema);
const BotConfig = mongoose.models.BotConfig || mongoose.model('BotConfig', botConfigSchema);
const botInstanceId = crypto.randomUUID();

const mongoReady = mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
mongoReady.catch(() => {}); // xatolik startBot() ichida qayta ishlanadi

// --- Bot sozlamalari keshi -------------------------------------------------

const config = {
  premiumStarsPrice: LIMITS.defaultPremiumPrice,
  ui: { messages: {}, buttons: {} },
  requiredChannels: [],
  stats: { postsSent: 0, broadcastsSent: 0 },
  loadedAt: 0
};

function normalizePrice(value) {
  const price = Number(value);
  return Number.isSafeInteger(price) && price > 0 && price <= LIMITS.maxPremiumPrice ? price : LIMITS.defaultPremiumPrice;
}

function applyConfigDocument(doc) {
  const settings = doc?.settings && typeof doc.settings === 'object' ? doc.settings : {};
  const ui = settings.ui && typeof settings.ui === 'object' ? settings.ui : {};
  config.premiumStarsPrice = normalizePrice(settings.premiumStarsPrice);
  config.ui = {
    messages: ui.messages && typeof ui.messages === 'object' ? { ...ui.messages } : {},
    buttons: ui.buttons && typeof ui.buttons === 'object' ? { ...ui.buttons } : {}
  };
  config.requiredChannels = Array.isArray(doc?.channels) ? doc.channels.filter((channel) => channel?.id) : [];
  config.stats = {
    postsSent: Number(doc?.stats?.postsSent) || 0,
    broadcastsSent: Number(doc?.stats?.broadcastsSent) || 0
  };
  config.loadedAt = Date.now();
}

async function refreshConfig(force = false) {
  if (!force && Date.now() - config.loadedAt < CONFIG_TTL_MS) return config;
  applyConfigDocument(await BotConfig.findOne({ configKey: MAIN_CONFIG_KEY }).lean());
  return config;
}

async function updateConfig(update, filter = {}) {
  const result = await BotConfig.updateOne({ configKey: MAIN_CONFIG_KEY, ...filter }, update);
  await refreshConfig(true);
  return result;
}

function incrementStats(fields) {
  const inc = Object.fromEntries(Object.entries(fields).map(([key, value]) => [`stats.${key}`, value]));
  return BotConfig.updateOne({ configKey: MAIN_CONFIG_KEY }, { $inc: inc })
    .catch((error) => console.error('Statistikani yangilab bo‘lmadi:', error.message));
}

function msg(id) {
  const option = MESSAGE_BY_ID.get(id);
  const index = config.ui.messages[id];
  return (Number.isInteger(index) && option.variants[index]) || option.text;
}

function label(id) {
  const option = BUTTON_BY_ID.get(id);
  const index = config.ui.buttons[id]?.variant;
  return (Number.isInteger(index) && option.variants[index]) || option.label;
}

function styleOf(id) {
  const color = config.ui.buttons[id]?.color;
  if (color === 'none') return null;
  if (BUTTON_STYLES.has(color)) return color;
  return BUTTON_BY_ID.get(id).style;
}

// --- Eski ma’lumotlarni ko‘chirish ----------------------------------------

function readLegacyJson() {
  const candidates = ['/opt/render/project/src/data/data.json', path.join(__dirname, 'data.json')];
  for (const file of candidates) {
    try {
      if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      console.warn(`${file} faylini o‘qib bo‘lmadi:`, error.message);
    }
  }
  return null;
}

function uniqueChannels(list) {
  const seen = new Set();
  return list.filter((channel) => {
    if (!channel?.id || seen.has(String(channel.id))) return false;
    seen.add(String(channel.id));
    return true;
  });
}

function convertLegacyOverrides(legacy) {
  const ui = { messages: {}, buttons: {} };
  for (const rule of Array.isArray(legacy?.messages) ? legacy.messages : []) {
    const option = MESSAGE_OPTIONS.find((item) => (item.legacyFind || item.text) === rule?.find);
    const index = option ? (option.legacyVariants || option.variants).indexOf(rule.replace) : -1;
    if (index >= 0) ui.messages[option.id] = index;
  }
  for (const rule of Array.isArray(legacy?.buttons) ? legacy.buttons : []) {
    const option = BUTTON_OPTIONS.find((item) => (item.legacyFind || item.label) === rule?.find);
    if (!option) continue;
    const index = option.variants.indexOf(rule.replace);
    ui.buttons[option.id] = {
      variant: index >= 0 ? index : null,
      color: BUTTON_STYLES.has(rule.color) ? rule.color : 'none'
    };
  }
  return ui;
}

async function migrateLegacyData() {
  let doc = await BotConfig.findOne({ configKey: MAIN_CONFIG_KEY }).lean();
  if (!doc) {
    const legacy = readLegacyJson();
    const userCount = await User.estimatedDocumentCount();
    if (legacy?.users && userCount === 0) {
      const operations = Object.entries(legacy.users)
        .filter(([telegramId]) => Number.isSafeInteger(Number(telegramId)))
        .map(([telegramId, account]) => ({
          updateOne: {
            filter: { telegramId: Number(telegramId) },
            update: {
              $setOnInsert: {
                channels: Array.isArray(account?.channels) ? account.channels : [],
                joinedAt: account?.joinedAt ? new Date(account.joinedAt) : new Date()
              }
            },
            upsert: true
          }
        }));
      if (operations.length) await User.bulkWrite(operations, { ordered: false });
    }
    const legacySettings = legacy?.settings || {};
    await BotConfig.create({
      configKey: MAIN_CONFIG_KEY,
      channels: uniqueChannels([...(legacySettings.requiredChannels || []), legacySettings.requiredChannel]),
      settings: { premiumStarsPrice: LIMITS.defaultPremiumPrice, ui: { messages: {}, buttons: {} } },
      stats: {
        postsSent: Number(legacy?.stats?.postsSent) || 0,
        broadcastsSent: Number(legacy?.stats?.broadcastsSent) || 0
      }
    });
    doc = await BotConfig.findOne({ configKey: MAIN_CONFIG_KEY }).lean();
  }

  const settings = doc.settings && typeof doc.settings === 'object' ? doc.settings : {};
  const $set = {};
  const $unset = {};
  if (!doc.channels?.length) {
    const legacyChannels = uniqueChannels([
      ...(Array.isArray(settings.requiredChannels) ? settings.requiredChannels : []),
      settings.requiredChannel
    ]);
    if (legacyChannels.length) $set.channels = legacyChannels;
  }
  if ('requiredChannels' in settings) $unset['settings.requiredChannels'] = 1;
  if ('requiredChannel' in settings) $unset['settings.requiredChannel'] = 1;
  if (settings.interfaceOverrides) {
    $set['settings.ui'] = convertLegacyOverrides(settings.interfaceOverrides);
    $unset['settings.interfaceOverrides'] = 1;
  }
  if (normalizePrice(settings.premiumStarsPrice) !== settings.premiumStarsPrice) {
    $set['settings.premiumStarsPrice'] = normalizePrice(settings.premiumStarsPrice);
  }
  const update = {};
  if (Object.keys($set).length) update.$set = $set;
  if (Object.keys($unset).length) update.$unset = $unset;
  if (Object.keys(update).length) {
    await BotConfig.updateOne({ configKey: MAIN_CONFIG_KEY }, update);
    console.log('Eski sozlamalar yangi formatga ko‘chirildi.');
  }

  const top = await User.findOne({ personalId: { $type: 'number' } })
    .sort({ personalId: -1 }).select('personalId').lean();
  await BotConfig.updateOne(
    { configKey: COUNTER_KEY },
    { $max: { seq: Math.max(Number(top?.personalId) || 0, FIRST_PERSONAL_ID - 1) } },
    { upsert: true }
  );
}

// --- Foydalanuvchilar ------------------------------------------------------

async function nextPersonalId() {
  const counter = await BotConfig.findOneAndUpdate(
    { configKey: COUNTER_KEY },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after' }
  ).lean();
  return counter.seq;
}

async function ensureUser(from, referredBy = null) {
  const telegramId = Number(from.id);
  let account = await User.findOneAndUpdate(
    { telegramId },
    {
      $set: {
        username: from.username || '',
        nickname: [from.first_name, from.last_name].filter(Boolean).join(' '),
        blocked: false
      },
      $setOnInsert: {
        joinedAt: new Date(),
        referredBy: Number.isSafeInteger(referredBy) && referredBy !== telegramId ? referredBy : null
      }
    },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
  ).lean();

  if (!Number.isSafeInteger(account.personalId)) {
    const personalId = await nextPersonalId();
    account = await User.findOneAndUpdate(
      { telegramId, $or: [{ personalId: { $exists: false } }, { personalId: null }] },
      { $set: { personalId } },
      { returnDocument: 'after' }
    ).lean() || await User.findOne({ telegramId }).lean();
  }
  return account;
}

function getAccount(telegramId) {
  return User.findOne({ telegramId: Number(telegramId) }).lean();
}

function statusError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function postsInLastDay(account, now = Date.now()) {
  return (account?.postLog || []).filter((timestamp) => Number(timestamp) > now - DAY_MS).length;
}

function remainingFreePosts(account) {
  return Math.max(0, LIMITS.freePostsPerDay - postsInLastDay(account));
}

function sameChatId(left, right) {
  return String(left) === String(right);
}

const FREE_CHANNEL_LIMIT_TEXT =
  `Bepul tarifda faqat ${LIMITS.freeChannels} ta kanal yoki guruh ulash mumkin. Ko‘proq chat uchun Premium oling.`;
const FREE_POST_LIMIT_TEXT =
  `Bepul tarifda 24 soat ichida ${LIMITS.freePostsPerDay} ta post yuborish mumkin. Cheklovsiz yuborish uchun Premium oling.`;

/** Kanalni atomik qo‘shadi (bot va Mini App uchun umumiy). */
async function addChannelToAccount(telegramId, channel) {
  const account = await getAccount(telegramId);
  if (!account) throw statusError('Avval botda /start buyrug‘ini bosing.', 404);
  const channels = account.channels || [];
  if (channels.some((item) => sameChatId(item.id, channel.id))) {
    throw statusError('Bu kanal yoki guruh allaqachon ulangan.', 409);
  }
  if (!account.premium && channels.length >= LIMITS.freeChannels) throw statusError(FREE_CHANNEL_LIMIT_TEXT, 403);

  const filter = { telegramId: account.telegramId, 'channels.id': { $nin: [channel.id, String(channel.id)] } };
  if (!account.premium) {
    filter.$expr = { $lt: [{ $size: { $ifNull: ['$channels', []] } }, LIMITS.freeChannels] };
  }
  const result = await User.updateOne(filter, { $push: { channels: { ...channel, addedAt: new Date() } } });
  if (!result.modifiedCount) throw statusError('Chatni ulab bo‘lmadi. Ro‘yxatni yangilab, qayta urinib ko‘ring.', 409);
  return (await getAccount(account.telegramId)).channels || [];
}

async function removeChannelFromAccount(telegramId, channelId) {
  await User.updateOne(
    { telegramId: Number(telegramId) },
    { $pull: { channels: { id: { $in: [Number(channelId), String(channelId)] } } } }
  );
  return (await getAccount(telegramId))?.channels || [];
}

// ============================================================================
// 5. Yordamchi funksiyalar
// ============================================================================

const MEDIA_NAMES = { photo: 'Rasm', video: 'Video', animation: 'GIF', document: 'Hujjat', text: 'Matn' };
const MEDIA_EMOJI = { photo: 'image', video: 'image', animation: 'image', document: 'note', text: 'write' };

function formatDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('uz-UZ', { timeZone: BOT_TIMEZONE, dateStyle: 'medium', timeStyle: 'short' });
}

function truncate(value, max) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function chatName(channel) {
  return channel?.title || channel?.username || String(channel?.id ?? '');
}

function isAdminId(id) {
  return ADMIN_IDS.has(Number(id));
}

function isAdmin(ctx) {
  return isAdminId(ctx.from?.id);
}

function hasPremiumAccess(ctx) {
  return isAdmin(ctx) || Boolean(ctx.state.account?.premium);
}

function premiumPrice() {
  return config.premiumStarsPrice;
}

function startOfTodayInTashkent() {
  const offset = 5 * 60 * 60 * 1000; // Toshkent: UTC+5, yozgi vaqt yo‘q
  const local = new Date(Date.now() + offset);
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - offset);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isNotModified(error) {
  return /message is not modified/i.test(apiDescription(error));
}

function normalizeChannelUsername(value) {
  const trimmed = String(value || '').trim()
    .replace(/^https?:\/\/(?:www\.)?(?:t|telegram)\.me\//i, '')
    .replace(/\/.*$/, '');
  return trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
}

function normalizeUrl(value) {
  let candidate = String(value || '').trim();
  if (/^(?:t\.me|telegram\.me|www\.)/i.test(candidate)) candidate = `https://${candidate}`;
  try {
    const url = new URL(candidate);
    if (!['http:', 'https:', 'tg:'].includes(url.protocol)) return null;
    if (url.protocol !== 'tg:' && !url.hostname.includes('.')) return null;
    return url.toString();
  } catch {
    return null;
  }
}

// Tugma matni boshidagi emoji(lar)ni olib tashlaydi: "✍️ Post yaratish" → "Post yaratish".
const LEADING_EMOJI_RE = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|️|‍|\s)+/u;
function normalizeLabel(value) {
  return String(value || '').replace(LEADING_EMOJI_RE, '').trim().toLocaleLowerCase('uz');
}

function labelsOf(id) {
  const option = BUTTON_BY_ID.get(id);
  return [option.label, option.legacyFind, ...option.variants].filter(Boolean).map(normalizeLabel);
}

function matchMenu(text) {
  const normalized = normalizeLabel(text);
  if (!normalized) return null;
  if (normalized === normalizeLabel(ADMIN_MENU_LABEL)) return 'admin';
  const current = MENU_IDS.find((id) => normalizeLabel(label(id)) === normalized);
  if (current) return current;
  const legacy = { 'post yuborish': 'create_post', "kanallar ro'yxati": 'channels' };
  return MENU_IDS.find((id) => labelsOf(id).includes(normalized)) || legacy[normalized] || null;
}

function isCancelText(text) {
  return labelsOf('cancel').includes(normalizeLabel(text));
}

// ============================================================================
// 6. Klaviaturalar
// ============================================================================

function decorateButton(button, emojiKey, style) {
  const result = { ...button };
  const item = EMOJIS[emojiKey];
  if (item) {
    if (customEmojiEnabled()) result.icon_custom_emoji_id = item.id;
    else result.text = `${item.emoji} ${result.text}`;
  }
  if (style && buttonStylesEnabled()) result.style = style;
  return result;
}

function btn(text, data, { emoji, style } = {}) {
  return decorateButton({ text, callback_data: data }, emoji, style);
}

function urlBtn(text, url, { emoji, style } = {}) {
  return decorateButton({ text, url }, emoji, style);
}

function webAppBtn(text, { emoji = 'phone', style = 'primary' } = {}) {
  return WEB_APP_URL ? decorateButton({ text, web_app: { url: WEB_APP_URL } }, emoji, style) : null;
}

function uiBtn(id, data) {
  return btn(label(id), data, { emoji: BUTTON_BY_ID.get(id).emoji, style: styleOf(id) });
}

function inline(rows) {
  return {
    reply_markup: {
      inline_keyboard: rows
        .map((row) => (Array.isArray(row) ? row : [row]).filter(Boolean))
        .filter((row) => row.length)
    }
  };
}

function mainMenu(ctx) {
  const key = (id) => decorateButton({ text: label(id) }, BUTTON_BY_ID.get(id).emoji, styleOf(id));
  const keyboard = [
    [key('create_post'), key('channels')],
    [key('statistics'), key('profile')],
    [key('premium'), key('help')]
  ];
  if (isAdmin(ctx)) keyboard.push([decorateButton({ text: ADMIN_MENU_LABEL }, 'settings', 'danger')]);
  return {
    reply_markup: {
      keyboard,
      resize_keyboard: true,
      is_persistent: true,
      input_field_placeholder: 'Menyudan amalni tanlang'
    }
  };
}

function chatPickerKeyboard() {
  const channelRights = { can_manage_chat: true, can_post_messages: true };
  const groupRights = { can_manage_chat: true };
  return {
    reply_markup: {
      keyboard: [
        [decorateButton({
          text: 'Kanal tanlash',
          request_chat: {
            request_id: CHAT_REQUEST_IDS.channel,
            chat_is_channel: true,
            user_administrator_rights: channelRights,
            bot_administrator_rights: channelRights,
            request_title: true,
            request_username: true
          }
        }, 'announce', 'primary')],
        [decorateButton({
          text: 'Guruh tanlash',
          request_chat: {
            request_id: CHAT_REQUEST_IDS.group,
            chat_is_channel: false,
            user_administrator_rights: groupRights,
            bot_administrator_rights: groupRights,
            bot_is_member: true,
            request_title: true,
            request_username: true
          }
        }, 'message', 'primary')],
        [decorateButton({ text: label('cancel') }, 'cancel', 'danger')]
      ],
      resize_keyboard: true,
      one_time_keyboard: true,
      input_field_placeholder: 'Chatni tanlang yoki @username yuboring'
    }
  };
}

const premiumUpsellButton = () => btn(`${premiumPrice()} Stars — Premium olish`, 'buy_premium', { emoji: 'premium', style: 'success' });

// ============================================================================
// 7. Javob yuborish
// ============================================================================

function htmlOptions(extra = {}) {
  return { parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...extra };
}

function reply(ctx, text, extra = {}) {
  return ctx.reply(text, htmlOptions(extra));
}

/** Callback tugmasidan kelganda xabarni tahrirlaydi, aks holda yangi xabar yuboradi. */
async function show(ctx, text, extra = {}) {
  const markup = extra.reply_markup;
  const canEdit = typeof ctx.callbackQuery?.message?.text === 'string' && (!markup || markup.inline_keyboard);
  if (canEdit) {
    try {
      return await ctx.editMessageText(text, htmlOptions(extra));
    } catch (error) {
      if (isNotModified(error)) return null;
    }
  }
  return reply(ctx, text, extra);
}

function clearInlineKeyboard(ctx) {
  if (!ctx.callbackQuery?.message) return Promise.resolve();
  return ctx.editMessageReplyMarkup(undefined).catch(() => {});
}

function answer(ctx, text, alert = false) {
  if (!ctx.callbackQuery) return Promise.resolve();
  return ctx.answerCbQuery(text, alert ? { show_alert: true } : undefined);
}

function resetSession(ctx) {
  ctx.session = {};
}

// ============================================================================
// 8. Telegraf bot va middleware’lar
// ============================================================================

const bot = new Telegraf(BOT_TOKEN, { handlerTimeout: 120000 });

async function reportHandlerError(ctx, error) {
  console.error(`Update ${ctx?.updateType} failed:`, apiDescription(error), error?.stack || '');
  if (ctx?.preCheckoutQuery) {
    await ctx.answerPreCheckoutQuery(false, 'To‘lovni tekshirishda xatolik yuz berdi. Qayta urinib ko‘ring.').catch(() => {});
    return;
  }
  if (ctx?.callbackQuery) await ctx.answerCbQuery().catch(() => {});
  if (ctx?.chat?.type === 'private') {
    await reply(ctx, `${e('cancel')} ${esc(msg('technical_error'))}`).catch(() => {});
  }
}

bot.use(async (ctx, next) => {
  try {
    await next();
  } catch (error) {
    await reportHandlerError(ctx, error);
  }
});

// Faqat shaxsiy chatdagi xabar/tugmalar va to‘lov so‘rovlari qayta ishlanadi.
// Bot ulangan guruhlardagi oddiy yozishmalarga javob bermaydi.
bot.use(async (ctx, next) => {
  if (ctx.updateType === 'pre_checkout_query') return next();
  if (!['message', 'callback_query'].includes(ctx.updateType)) return undefined;
  if (!ctx.from || ctx.from.is_bot) return undefined;
  if (ctx.chat?.type !== 'private') {
    if (ctx.callbackQuery) await ctx.answerCbQuery().catch(() => {});
    return undefined;
  }
  return next();
});

bot.use(session({ defaultSession: () => ({}) }));

// Callback query’ga har doim javob qaytariladi (Telegram’dagi "soat" belgisi qolmasligi uchun).
bot.use(async (ctx, next) => {
  if (!ctx.callbackQuery) return next();
  let answered = false;
  const originalAnswer = ctx.answerCbQuery.bind(ctx);
  ctx.answerCbQuery = (...args) => {
    if (answered) return Promise.resolve(true);
    answered = true;
    return originalAnswer(...args).catch((error) => console.warn('Callback javobi yuborilmadi:', apiDescription(error)));
  };
  try {
    await next();
  } finally {
    if (!answered) await ctx.answerCbQuery();
  }
});

bot.use(async (ctx, next) => {
  await refreshConfig();
  if (ctx.updateType !== 'pre_checkout_query') {
    const payload = /^\/start(?:@\w+)?\s+(\d{1,15})\b/.exec(ctx.message?.text || '')?.[1];
    ctx.state.account = await ensureUser(ctx.from, payload ? Number(payload) : null);
  }
  return next();
});

// --- Majburiy obuna -------------------------------------------------------

const subscriptionCache = new Map();

async function getMissingSubscriptions(telegram, userId) {
  const missing = [];
  for (const channel of config.requiredChannels) {
    try {
      const member = await telegram.getChatMember(channel.id, userId);
      if (!isActiveMember(member)) missing.push(channel);
    } catch (error) {
      const description = apiDescription(error);
      if (/user not found|participant/i.test(description)) {
        missing.push(channel);
      } else {
        // Bot kanalda admin bo‘lmasa, foydalanuvchilarni bloklab qo‘ymaslik uchun tekshiruv o‘tkazib yuboriladi.
        console.warn(`Majburiy obuna tekshirilmadi (${channel.username || channel.id}):`, description);
      }
    }
  }
  return missing;
}

function subscriptionPrompt(missing) {
  const text = card(
    `${e('lock')} <b>Obuna talab qilinadi</b>`,
    'Botdan foydalanish uchun quyidagi kanallarga obuna bo‘ling:',
    quote(missing.map((channel) => `${e('announce')} <b>${esc(chatName(channel))}</b>`)),
    '<i>Obuna bo‘lgach, «Obunani tekshirish» tugmasini bosing</i> 👇'
  );
  const rows = missing
    .filter((channel) => channel.username)
    .map((channel) => [urlBtn(truncate(chatName(channel), 40), `https://t.me/${channel.username.replace(/^@/, '')}`, {
      emoji: 'announce',
      style: 'primary'
    })]);
  rows.push([btn('Obunani tekshirish', 'check_sub', { emoji: 'done', style: 'success' })]);
  return { text, extra: inline(rows) };
}

bot.use(async (ctx, next) => {
  if (ctx.updateType === 'pre_checkout_query' || isAdmin(ctx) || ctx.message?.successful_payment) return next();
  if (!config.requiredChannels.length || ['check_sub', 'check_subscription'].includes(ctx.callbackQuery?.data)) return next();
  if ((subscriptionCache.get(ctx.from.id) || 0) > Date.now()) return next();

  const missing = await getMissingSubscriptions(ctx.telegram, ctx.from.id);
  if (!missing.length) {
    if (subscriptionCache.size > 5000) {
      for (const [id, expiresAt] of subscriptionCache) if (expiresAt <= Date.now()) subscriptionCache.delete(id);
    }
    subscriptionCache.set(ctx.from.id, Date.now() + SUBSCRIPTION_CACHE_MS);
    return next();
  }
  await answer(ctx, 'Avval majburiy kanallarga obuna bo‘ling.', true);
  const prompt = subscriptionPrompt(missing);
  return reply(ctx, prompt.text, prompt.extra);
});

bot.action(['check_sub', 'check_subscription'], async (ctx) => {
  const missing = await getMissingSubscriptions(ctx.telegram, ctx.from.id);
  if (missing.length) {
    await answer(ctx, 'Hali barcha kanallarga obuna bo‘lmagansiz.', true);
    const prompt = subscriptionPrompt(missing);
    return show(ctx, prompt.text, prompt.extra);
  }
  subscriptionCache.set(ctx.from.id, Date.now() + SUBSCRIPTION_CACHE_MS);
  await answer(ctx, 'Obuna tasdiqlandi!');
  await ctx.deleteMessage().catch(() => clearInlineKeyboard(ctx));
  return reply(ctx, `${e('done')} ${esc(msg('subscription_success'))}`, mainMenu(ctx));
});

// ============================================================================
// 9. Asosiy bo‘limlar
// ============================================================================

function sendWelcome(ctx) {
  const account = ctx.state.account;
  const firstSteps = (account.channels || []).length
    ? null
    : card(
      `${e('link')} <b>Birinchi qadam</b>`,
      quote(
        '<b>1.</b> Botni kanal yoki guruhingizga <b>administrator</b> qilib qo‘shing',
        `<b>2.</b> «${esc(label('channels'))}» orqali chatni ulang`,
        `<b>3.</b> «${esc(label('create_post'))}» — va post tayyor!`
      )
    );
  const text = card(
    `${e('phone')} <b>${esc(msg('welcome'))}</b>`,
    'Kanal va guruhlaringiz uchun rasm, video va rangli tugmali chiroyli postlarni bir necha soniyada tayyorlang.',
    quote(
      `${e('write')} <b>${esc(label('create_post'))}</b> — yangi post`,
      `${e('announce')} <b>${esc(label('channels'))}</b> — chatlarni ulash`,
      `${e('stats')} <b>${esc(label('statistics'))}</b> — natijalar`,
      `${e('premium')} <b>${esc(label('premium'))}</b> — cheklovsiz imkoniyatlar`
    ),
    firstSteps,
    '<i>Boshlash uchun pastdagi menyudan tanlang</i> 👇'
  );
  return reply(ctx, text, mainMenu(ctx));
}

function helpText(ctx) {
  const commands = [
    '/post — yangi post yaratish',
    '/channels — kanal va guruhlar',
    '/stats — post statistikasi',
    '/profile — profil',
    '/premium — Premium tarif',
    '/cancel — joriy amalni bekor qilish',
    '/help — qo‘llanma',
    isAdmin(ctx) ? '/admin — admin panel' : null
  ];
  return card(
    `${e('help')} <b>Qo‘llanma</b>`,
    `<b>Qanday boshlanadi?</b>\n${quote(
      '<b>1.</b> Botni kanal yoki guruhga <b>administrator</b> qiling (kanalda «Post yuborish» huquqi bilan)',
      `<b>2.</b> «${esc(label('channels'))}» → «${esc(label('add_channel'))}» orqali chatni tanlang`,
      `<b>3.</b> «${esc(label('create_post'))}» → media → matn → tugmalar → yuborish`
    )}`,
    `${e('note')} <b>Buyruqlar</b>\n${expandable(commands)}`,
    `<b>Tariflar</b>\n${quote(
      `${e('lock')} <b>Bepul</b> — ${LIMITS.freeChannels} ta chat, 24 soatda ${LIMITS.freePostsPerDay} ta post, rasm va matn`,
      `${e('premium')} <b>Premium</b> — cheksiz chat va postlar, video/GIF/hujjat, shablonlar, statistika`
    )}`,
    '<i>Chat ulashda muammo bo‘lsa, bot va siz o‘sha chatda administrator ekaningizni tekshiring.</i>'
  );
}

function showHelp(ctx) {
  const miniApp = webAppBtn('Mini App’ni ochish');
  return reply(ctx, helpText(ctx), miniApp ? inline([[miniApp]]) : mainMenu(ctx));
}

function quotaLine(account) {
  const left = remainingFreePosts(account);
  return `${e('send')} Postlar (24 soat): ${progressBar(left, LIMITS.freePostsPerDay)} <b>${left}/${LIMITS.freePostsPerDay}</b> qoldi`;
}

function profileText(ctx, account) {
  const premium = Boolean(account.premium);
  const channels = account.channels || [];
  const name = esc(account.nickname || ctx.from.first_name || 'Foydalanuvchi');
  return card(
    `${e('user')} <b>Profilim</b>`,
    quote(
      `<b>${name}</b>${account.username ? ` · @${esc(account.username)}` : ''}`,
      `Botdagi ID: <code>${esc(account.personalId ?? '—')}</code>`,
      `Telegram ID: <code>${ctx.from.id}</code>`,
      `A’zo bo‘lgan: ${esc(formatDate(account.joinedAt))}`
    ),
    premium
      ? `${e('premium')} <b>Tarif: Premium</b>\n${quote(
        `${e('announce')} Ulangan chatlar: <b>${channels.length}</b> · cheksiz`,
        `${e('send')} Postlar: <b>cheklanmagan</b>`,
        account.premiumPurchasedAt ? `${e('done')} Faollashgan: ${esc(formatDate(account.premiumPurchasedAt))}` : null
      )}`
      : `${e('lock')} <b>Tarif: Bepul</b>\n${quote(
        `${e('announce')} Ulangan chatlar: <b>${channels.length}/${LIMITS.freeChannels}</b>`,
        quotaLine(account)
      )}`
  );
}

function showProfile(ctx) {
  const account = ctx.state.account;
  const rows = [];
  if (!account.premium) rows.push([premiumUpsellButton()]);
  rows.push([webAppBtn('Mini App’ni ochish')]);
  const keyboard = inline(rows);
  return reply(ctx, profileText(ctx, account), keyboard.reply_markup.inline_keyboard.length ? keyboard : mainMenu(ctx));
}

const PREMIUM_FEATURES = () => [
  `${e('send')} Cheklanmagan postlar`,
  `${e('announce')} Cheklanmagan kanal va guruhlar`,
  `${e('write')} Bir postni bir nechta chatga yuborish`,
  `${e('image')} Video, GIF va hujjat postlari`,
  `${e('add')} Tugmalarni yonma-yon joylash`,
  `${e('note')} Post shablonlari`,
  `${e('stats')} Batafsil statistika`
];

function premiumText(account) {
  if (account?.premium) {
    return card(
      `${e('premium')} <b>Premium faol</b>`,
      'Barcha imkoniyatlar siz uchun ochiq. Rahmat!',
      quote(PREMIUM_FEATURES()),
      account.premiumPurchasedAt ? `<i>Faollashgan: ${esc(formatDate(account.premiumPurchasedAt))}</i>` : null
    );
  }
  return card(
    `${e('premium')} <b>Premium tarif</b>`,
    '<i>Bir martalik to‘lov — muddatsiz foydalanish</i>',
    quote(PREMIUM_FEATURES()),
    `${e('payment')} Narxi: <b>${premiumPrice()} ⭐ Telegram Stars</b>`,
    'Premium olish uchun pastdagi tugmani bosing 👇'
  );
}

function showPremium(ctx) {
  const account = ctx.state.account;
  return show(ctx, premiumText(account), account.premium ? {} : inline([[premiumUpsellButton()]]));
}

function statsText(account) {
  const records = [...(account.postStats || [])]
    .sort((left, right) => new Date(right.publishedAt || 0) - new Date(left.publishedAt || 0))
    .slice(0, 10);
  const names = new Map((account.channels || []).map((channel) => [String(channel.id), chatName(channel)]));
  const recent = records.length
    ? expandable(records.map((record) => {
      const chats = (record.channelIds || []).map((id) => names.get(String(id)) || String(id)).join(', ');
      return `${e(MEDIA_EMOJI[record.mediaType] || 'write')} <b>${MEDIA_NAMES[record.mediaType] || 'Post'}</b> · ${esc(truncate(chats, 40))}\n` +
        `      <i>${esc(formatDate(record.publishedAt))}</i>`;
    }))
    : quote('<i>Hali post yuborilmagan</i>');
  return card(
    `${e('stats')} <b>Post statistikasi</b>`,
    quote(
      `${e('send')} Yuborilgan postlar: <b>${account.publishedPosts || 0}</b>`,
      `${e('announce')} Chatlardagi nusxalar: <b>${account.publishedChannels || 0}</b>`,
      `${e('note')} Shablonlar: <b>${account.templates?.length || 0}</b>`,
      `${e('growth')} Oxirgi post: <b>${esc(account.lastPublishedAt ? formatDate(account.lastPublishedAt) : 'hali yo‘q')}</b>`
    ),
    `<b>So‘nggi postlar</b>\n${recent}`
  );
}

function showStats(ctx) {
  const account = ctx.state.account;
  if (!hasPremiumAccess(ctx)) {
    return reply(ctx, card(
      `${e('stats')} <b>Post statistikasi</b>`,
      quote(
        quotaLine(account),
        `${e('growth')} Jami yuborilgan postlar: <b>${account.publishedPosts || 0}</b>`
      ),
      `${e('lock')} <b>Batafsil statistika — Premium’da</b>\n<i>Har bir post qachon va qaysi chatlarga yuborilgani, shablonlar va boshqalar.</i>`
    ), inline([[premiumUpsellButton()]]));
  }
  return reply(ctx, statsText(account), mainMenu(ctx));
}

// --- Kanallar --------------------------------------------------------------

function channelEmoji(channel) {
  return channel.type === 'group' ? 'message' : 'announce';
}

function showChannels(ctx) {
  const account = ctx.state.account;
  const channels = account.channels || [];
  const limit = account.premium ? 'cheksiz' : `${LIMITS.freeChannels} ta`;
  if (!channels.length) {
    return show(ctx, card(
      `${e('announce')} <b>${esc(label('channels'))}</b>`,
      'Hozircha kanal yoki guruh ulanmagan.',
      `<b>Qanday ulanadi?</b>\n${quote(
        '<b>1.</b> Botni kanal yoki guruhga <b>administrator</b> qiling',
        '<b>2.</b> Pastdagi tugmani bosing va chatni tanlang'
      )}`
    ), inline([[uiBtn('add_channel', 'add_channel')]]));
  }
  const rows = channels.map((channel) => [btn(truncate(chatName(channel), 40), `ch:${channel.id}`, { emoji: channelEmoji(channel) })]);
  rows.push([uiBtn('add_channel', 'add_channel')]);
  return show(ctx, card(
    `${e('announce')} <b>${esc(label('channels'))}</b>\n<i>${channels.length} ta ulangan · limit: ${limit}</i>`,
    quote(channels.map((channel) =>
      `${e(channelEmoji(channel))} <b>${esc(truncate(chatName(channel), 40))}</b>${channel.username ? ` · ${esc(channel.username)}` : ''}`)),
    '<i>Boshqarish uchun chatni tanlang</i> 👇'
  ), inline(rows));
}

function findOwnChannel(ctx, channelId) {
  return (ctx.state.account.channels || []).find((channel) => sameChatId(channel.id, channelId));
}

async function startConnectChat(ctx) {
  const account = ctx.state.account;
  if (!account.premium && (account.channels || []).length >= LIMITS.freeChannels) {
    return reply(ctx, card(
      `${e('lock')} <b>Chat limiti to‘ldi</b>`,
      quote(esc(FREE_CHANNEL_LIMIT_TEXT))
    ), inline([[premiumUpsellButton()]]));
  }
  ctx.session = { step: 'connect_chat' };
  return reply(ctx, card(
    `${e('link')} <b>Chat ulash</b>`,
    quote(
      '<b>1.</b> Pastdagi «Kanal tanlash» yoki «Guruh tanlash» tugmasini bosing',
      '<b>2.</b> Ro‘yxatdan kerakli chatni tanlang'
    ),
    'Ro‘yxatda yo‘qmi? Public kanal username’ini yuboring: <code>@my_channel</code>',
    '<i>Siz chat administratori, bot esa post yuborish huquqiga ega administrator bo‘lishi kerak.</i>'
  ), chatPickerKeyboard());
}

async function finishConnectChat(ctx, resolveChannel) {
  try {
    const channel = await resolveChannel();
    await addChannelToAccount(ctx.from.id, channel);
    resetSession(ctx);
    return reply(ctx, card(
      `${e('done')} <b>Chat ulandi!</b>`,
      quote(
        `${e(channelEmoji(channel))} <b>${esc(chatName(channel))}</b>`,
        `${channel.type === 'group' ? 'Guruh' : 'Kanal'} · ${channel.username ? esc(channel.username) : 'yopiq chat'}`
      ),
      `Endi «${esc(label('create_post'))}» orqali post yuborishingiz mumkin.`
    ), mainMenu(ctx));
  } catch (error) {
    if (!error.statusCode) console.error('Chat ulashda xatolik:', apiDescription(error));
    const keepWaiting = error.statusCode === 400;
    if (keepWaiting) ctx.session = { step: 'connect_chat' };
    else resetSession(ctx);
    return reply(ctx, card(
      `${e('blocked')} <b>Chat ulanmadi</b>`,
      quote(esc(error.statusCode ? error.message : 'Chatni tekshirib bo‘lmadi. Keyinroq qayta urinib ko‘ring.')),
      keepWaiting ? '<i>Qayta tanlang yoki «Bekor qilish» tugmasini bosing.</i>' : null
    ), keepWaiting ? chatPickerKeyboard() : mainMenu(ctx));
  }
}

function handleChatShared(ctx) {
  const shared = ctx.message.chat_shared;
  const expectedType = shared.request_id === CHAT_REQUEST_IDS.channel ? 'channel'
    : shared.request_id === CHAT_REQUEST_IDS.group ? 'group' : null;
  if (!expectedType) return undefined;
  return finishConnectChat(ctx, () => findPostableChat(ctx.telegram, ctx.from.id, shared.chat_id, expectedType));
}

function handleConnectUsername(ctx) {
  const text = ctx.message.text;
  if (typeof text !== 'string') {
    return reply(ctx, 'Chatni pastdagi tugmalar orqali tanlang yoki kanal username’ini yuboring.', chatPickerKeyboard());
  }
  const username = normalizeChannelUsername(text);
  if (!/^@[A-Za-z][A-Za-z0-9_]{3,31}$/.test(username)) {
    return reply(ctx, `${e('blocked')} Username noto‘g‘ri. Masalan: <code>@my_channel</code>`, chatPickerKeyboard());
  }
  return finishConnectChat(ctx, () => findPostableChannel(ctx.telegram, ctx.from.id, username));
}

bot.action('channels', (ctx) => showChannels(ctx));
bot.action('add_channel', (ctx) => startConnectChat(ctx));

bot.action(/^ch:(-?\d+)$/, (ctx) => {
  const channel = findOwnChannel(ctx, ctx.match[1]);
  if (!channel) return show(ctx, `${e('blocked')} ${esc(msg('channel_missing'))}`, inline([[uiBtn('back', 'channels')]]));
  return show(ctx, card(
    `${e(channelEmoji(channel))} <b>${esc(chatName(channel))}</b>`,
    quote(
      `Turi: <b>${channel.type === 'group' ? 'Guruh' : 'Kanal'}</b>`,
      `Username: <b>${channel.username ? esc(channel.username) : 'yopiq chat'}</b>`,
      `ID: <code>${esc(channel.id)}</code>`,
      channel.addedAt ? `Ulangan: ${esc(formatDate(channel.addedAt))}` : null
    )
  ),
    inline([
      [btn('Shu chatga post yaratish', `compose:${channel.id}`, { emoji: 'write', style: 'success' })],
      [btn('Chatni uzish', `chrm:${channel.id}`, { emoji: 'delete', style: 'danger' })],
      [uiBtn('back', 'channels')]
    ]));
});

bot.action(/^chrm:(-?\d+)$/, (ctx) => {
  const channel = findOwnChannel(ctx, ctx.match[1]);
  if (!channel) return showChannels(ctx);
  return show(ctx,
    card(
      `${e('delete')} <b>Chat uzilsinmi?</b>`,
      quote(`${e(channelEmoji(channel))} <b>${esc(chatName(channel))}</b>`),
      '<i>Bot chatdan chiqarilmaydi — chat faqat ro‘yxatingizdan o‘chiriladi.</i>'
    ),
    inline([
      [btn('Ha, uzish', `chrmok:${channel.id}`, { emoji: 'delete', style: 'danger' })],
      [uiBtn('back', `ch:${channel.id}`)]
    ]));
});

bot.action(/^chrmok:(-?\d+)$/, async (ctx) => {
  const channels = await removeChannelFromAccount(ctx.from.id, ctx.match[1]);
  ctx.state.account = { ...ctx.state.account, channels };
  await answer(ctx, 'Chat ro‘yxatdan uzildi.');
  return showChannels(ctx);
});

// ============================================================================
// 10. Post yaratish
// ============================================================================

function newPost() {
  return { mediaType: 'text', media: null, caption: '', captionEntities: [], buttons: [] };
}

function postMediaType(post) {
  if (post?.mediaType && post.mediaType !== 'text') return post.mediaType;
  return post?.photo ? 'photo' : 'text';
}

function postHasContent(post) {
  return Boolean(post?.media || post?.photo || (typeof post?.caption === 'string' && post.caption.trim()));
}

function postButtonCount(post) {
  return (post?.buttons || []).reduce((total, row) => total + (Array.isArray(row) ? row.length : 1), 0);
}

function postMarkup(post) {
  const rows = (post?.buttons || [])
    .map((row) => (Array.isArray(row) ? row : [row])
      .filter((button) => button?.text && button?.url)
      .map((button) => ({
        text: button.text,
        url: button.url,
        ...(BUTTON_STYLES.has(button.style) && buttonStylesEnabled() ? { style: button.style } : {})
      })))
    .filter((row) => row.length);
  return rows.length ? { inline_keyboard: rows } : undefined;
}

/** Foydalanuvchi postini o‘zgartirmasdan (emoji va matn qo‘shmasdan) yuboradi. */
function sendPost(telegram, chatId, post) {
  const replyMarkup = postMarkup(post);
  const caption = post.caption || undefined;
  const captionExtra = caption
    ? { caption, caption_entities: post.captionEntities?.length ? post.captionEntities : undefined }
    : {};
  const media = post.media || post.photo;
  switch (postMediaType(post)) {
    case 'photo':
      return telegram.sendPhoto(chatId, media, { ...captionExtra, reply_markup: replyMarkup });
    case 'video':
      return telegram.sendVideo(chatId, media, { ...captionExtra, reply_markup: replyMarkup, supports_streaming: true });
    case 'animation':
      return telegram.sendAnimation(chatId, media, { ...captionExtra, reply_markup: replyMarkup });
    case 'document':
      return telegram.sendDocument(chatId, media, { ...captionExtra, reply_markup: replyMarkup });
    default:
      if (!post.caption?.trim()) throw new Error('Post matni bo‘sh.');
      return telegram.sendMessage(chatId, post.caption, {
        entities: post.captionEntities?.length ? post.captionEntities : undefined,
        reply_markup: replyMarkup
      });
  }
}

function premiumViolation(ctx, post, targetCount) {
  if (hasPremiumAccess(ctx)) return null;
  if (targetCount > 1) return 'Bir nechta chatga yuborish Premium tarifda mavjud.';
  if (['video', 'animation', 'document'].includes(postMediaType(post))) return 'Video, GIF va hujjat postlari Premium tarifda mavjud.';
  if ((post.buttons || []).some((row) => Array.isArray(row) && row.length > 1)) return 'Tugmalarni bir qatorga joylash Premium tarifda mavjud.';
  return null;
}

function extractMedia(message) {
  if (message.photo?.length) return { type: 'photo', fileId: message.photo.at(-1).file_id };
  if (message.video) return { type: 'video', fileId: message.video.file_id };
  if (message.animation) return { type: 'animation', fileId: message.animation.file_id };
  if (message.document) return { type: 'document', fileId: message.document.file_id };
  return null;
}

function nextFreePostAt(account, now = Date.now()) {
  const recent = (account?.postLog || []).map(Number).filter((timestamp) => timestamp > now - DAY_MS).sort((a, b) => a - b);
  return recent.length >= LIMITS.freePostsPerDay ? new Date(recent[recent.length - LIMITS.freePostsPerDay] + DAY_MS) : null;
}

function limitReachedReply(ctx) {
  const next = nextFreePostAt(ctx.state.account);
  return reply(ctx, card(
    `${e('lock')} <b>Post limiti tugadi</b>`,
    quote(
      `Bepul tarifda 24 soat ichida <b>${LIMITS.freePostsPerDay} ta</b> post yuborish mumkin.`,
      next ? `${e('growth')} Keyingi post: <b>${esc(formatDate(next))}</b>` : null
    ),
    `${e('premium')} <b>Premium</b> bilan — cheklovsiz.`
  ), inline([[premiumUpsellButton()]]));
}

function startPostCreation(ctx) {
  const account = ctx.state.account;
  const channels = account.channels || [];
  if (!channels.length) {
    return reply(ctx, card(
      `${e('write')} <b>Yangi post</b>`,
      quote(`${e('announce')} Post yaratishdan oldin kanal yoki guruhni ulang.`)
    ), inline([[uiBtn('add_channel', 'add_channel')]]));
  }
  if (!hasPremiumAccess(ctx) && remainingFreePosts(account) === 0) return limitReachedReply(ctx);

  const rows = channels.map((channel) => [btn(truncate(chatName(channel), 40), `compose:${channel.id}`, { emoji: channelEmoji(channel) })]);
  if (channels.length > 1) {
    rows.push([btn('Bir nechta chatga yuborish', 'multi', {
      emoji: hasPremiumAccess(ctx) ? 'send' : 'lock',
      style: 'success'
    })]);
  }
  rows.push([uiBtn('add_channel', 'add_channel')]);
  return reply(ctx, card(
    `${e('write')} <b>Yangi post</b>`,
    'Post qaysi chatga yuborilsin?',
    hasPremiumAccess(ctx) ? null : quote(quotaLine(account))
  ), inline(rows));
}

function targetLabel(sessionState) {
  if (sessionState.flow === 'broadcast') return 'Broadcast';
  return sessionState.targets.map((channel) => esc(chatName(channel))).join(', ');
}

function askMedia(ctx) {
  const full = hasPremiumAccess(ctx);
  return reply(ctx, card(
    `${e('image')} <b>Media qo‘shing</b>\n${stepBadge(1)}`,
    `${e('send')} Qayerga: <b>${targetLabel(ctx.session)}</b>`,
    quote(
      `${full ? 'Rasm, video, GIF yoki hujjat' : 'Rasm'} yuboring.`,
      'Izoh bilan yuborsangiz — u post matni bo‘ladi.'
    ),
    '<i>Faqat matnli post? Matnni shunchaki yuboring yoki «Mediasiz davom etish»ni bosing.</i>',
    full ? null : `${e('lock')} <i>Video, GIF va hujjat — Premium imkoniyati.</i>`
  ), inline([
    [btn('Mediasiz davom etish', 'no_media', { emoji: 'write', style: 'primary' })],
    [uiBtn('cancel', 'cancel')]
  ]));
}

function askText(ctx) {
  const hasMedia = Boolean(ctx.session.post.media);
  const limit = hasMedia ? LIMITS.caption : LIMITS.text;
  const rows = [];
  if (hasMedia) rows.push([btn('Izohsiz davom etish', 'no_text', { emoji: 'image', style: 'primary' })]);
  rows.push([uiBtn('cancel', 'cancel')]);
  return reply(ctx, card(
    `${e('write')} <b>Post matni</b>\n${stepBadge(2)}`,
    hasMedia ? `${e('done')} ${MEDIA_NAMES[postMediaType(ctx.session.post)]} qabul qilindi.` : null,
    quote(
      `Post matnini yuboring — <b>${limit}</b> belgigacha.`,
      '<b>Qalin</b>, <i>kursiv</i>, havola va boshqa formatlash saqlanadi.'
    )
  ), inline(rows));
}

function buttonsPreview(post) {
  const rows = (post.buttons || []).filter((row) => Array.isArray(row) && row.length);
  if (!rows.length) return null;
  const dot = { primary: '🔵', success: '🟢', danger: '🔴' };
  return `<b>Tugmalar</b>\n${quote(rows.map((row) =>
    row.map((button) => `${dot[button.style] || '⚪️'} ${esc(truncate(button.text, 24))}`).join('   ')))}`;
}

function composerText(ctx) {
  const { post, flow } = ctx.session;
  const mediaType = postMediaType(post);
  return card(
    `${e('write')} <b>Post tayyor</b>\n${stepBadge(3)}`,
    quote(
      `${e('send')} Qayerga: <b>${flow === 'broadcast' ? 'Broadcast (auditoriya keyin tanlanadi)' : targetLabel(ctx.session)}</b>`,
      `${e('image')} Media: <b>${mediaType === 'text' ? 'yo‘q' : MEDIA_NAMES[mediaType]}</b>`,
      `${e('write')} Matn: <b>${post.caption ? `${post.caption.length} belgi` : 'yo‘q'}</b>`,
      `${e('link')} Tugmalar: <b>${postButtonCount(post)} ta</b>`
    ),
    buttonsPreview(post),
    '<i>Havolali tugma qo‘shing yoki postni ko‘rib chiqib yuboring</i> 👇'
  );
}

function showComposer(ctx) {
  ctx.session.step = 'compose';
  ctx.session.pendingButton = undefined;
  const { post, flow } = ctx.session;
  const rows = [[uiBtn('add_link', 'btn_add')]];
  if (postButtonCount(post)) rows.push([btn('Tugmalarni tozalash', 'btn_clear', { emoji: 'delete', style: 'danger' })]);
  if (flow === 'post') {
    rows.push([
      btn('Shablon saqlash', 'tpl_save', { emoji: 'note' }),
      btn('Shablonlarim', 'tpl_list', { emoji: 'note' })
    ]);
  }
  rows.push([uiBtn('preview', 'preview')]);
  rows.push([uiBtn('cancel', 'cancel')]);
  return reply(ctx, composerText(ctx), inline(rows));
}

function acceptPostText(ctx, text, entities) {
  const { post } = ctx.session;
  const limit = post.media ? LIMITS.caption : LIMITS.text;
  if (!text?.trim()) return reply(ctx, 'Matn bo‘sh bo‘lmasligi kerak. Qayta yuboring.');
  if (text.length > limit) {
    return reply(ctx, `${e('blocked')} Matn juda uzun: <b>${text.length}/${limit}</b> belgi. Qisqartirib qayta yuboring.`);
  }
  post.caption = text;
  post.captionEntities = Array.isArray(entities) ? entities : [];
  return showComposer(ctx);
}

function handleComposerMedia(ctx) {
  const { message } = ctx;
  const media = extractMedia(message);
  if (!media) {
    if (typeof message.text === 'string') return acceptPostText(ctx, message.text, message.entities);
    return reply(ctx, 'Bu turdagi media qo‘llab-quvvatlanmaydi. Rasm, video, GIF yoki hujjat yuboring.');
  }
  if (media.type !== 'photo' && !hasPremiumAccess(ctx)) {
    return reply(ctx,
      `${e('lock')} Video, GIF va hujjat postlari Premium tarifda mavjud. Hozircha rasm yuboring.`,
      inline([[premiumUpsellButton()]]));
  }
  ctx.session.mediaGroupId = message.media_group_id || null;
  Object.assign(ctx.session.post, { mediaType: media.type, media: media.fileId });
  delete ctx.session.post.photo;
  if (typeof message.caption === 'string' && message.caption.trim()) {
    return acceptPostText(ctx, message.caption, message.caption_entities);
  }
  ctx.session.step = 'text';
  return askText(ctx);
}

function handleComposerText(ctx) {
  const { message } = ctx;
  if (typeof message.text === 'string') return acceptPostText(ctx, message.text, message.entities);
  if (extractMedia(message)) return reply(ctx, 'Media allaqachon qo‘shilgan. Endi post matnini yuboring.');
  return reply(ctx, 'Post matnini yuboring.');
}

function beginCompose(ctx, flow, targets) {
  ctx.session = { flow, step: 'media', targets, post: newPost() };
  return askMedia(ctx);
}

function requireComposer(ctx, steps) {
  const sessionState = ctx.session || {};
  if (!sessionState.post || !steps.includes(sessionState.step)) {
    answer(ctx, 'Bu tugma eskirgan. Postni qaytadan boshlang.', true);
    return false;
  }
  return true;
}

bot.action(/^compose:(-?\d+)$/, async (ctx) => {
  const channel = findOwnChannel(ctx, ctx.match[1]);
  if (!channel) return reply(ctx, `${e('blocked')} ${esc(msg('channel_missing'))}`, mainMenu(ctx));
  if (!hasPremiumAccess(ctx) && remainingFreePosts(ctx.state.account) === 0) return limitReachedReply(ctx);
  await clearInlineKeyboard(ctx);
  return beginCompose(ctx, 'post', [channel]);
});

function multiKeyboard(ctx) {
  const selected = new Set(ctx.session.selected || []);
  const rows = (ctx.state.account.channels || []).map((channel) => {
    const isSelected = selected.has(String(channel.id));
    return [btn(truncate(chatName(channel), 40), `mt:${channel.id}`, {
      emoji: isSelected ? 'done' : channelEmoji(channel),
      style: isSelected ? 'success' : undefined
    })];
  });
  rows.push([btn(`Davom etish (${selected.size} ta tanlandi)`, 'mt_done', { emoji: 'send', style: 'primary' })]);
  rows.push([uiBtn('cancel', 'cancel')]);
  return inline(rows);
}

bot.action('multi', (ctx) => {
  if (!hasPremiumAccess(ctx)) {
    return reply(ctx, `${e('lock')} Bir nechta chatga yuborish Premium tarifda mavjud.`, inline([[premiumUpsellButton()]]));
  }
  ctx.session = { flow: 'post', step: 'multi_select', selected: [] };
  return show(ctx, `${e('send')} <b>Post yuboriladigan chatlarni belgilang:</b>`, multiKeyboard(ctx));
});

bot.action(/^mt:(-?\d+)$/, async (ctx) => {
  if (ctx.session.step !== 'multi_select') return answer(ctx, 'Bu tugma eskirgan. Postni qaytadan boshlang.', true);
  const channel = findOwnChannel(ctx, ctx.match[1]);
  if (!channel) return answer(ctx, msg('channel_missing'), true);
  const selected = new Set(ctx.session.selected || []);
  if (selected.has(String(channel.id))) selected.delete(String(channel.id));
  else selected.add(String(channel.id));
  ctx.session.selected = [...selected];
  return ctx.editMessageReplyMarkup(multiKeyboard(ctx).reply_markup).catch((error) => {
    if (!isNotModified(error)) throw error;
  });
});

bot.action('mt_done', async (ctx) => {
  if (ctx.session.step !== 'multi_select') return answer(ctx, 'Bu tugma eskirgan. Postni qaytadan boshlang.', true);
  const selected = new Set(ctx.session.selected || []);
  const targets = (ctx.state.account.channels || []).filter((channel) => selected.has(String(channel.id)));
  if (!targets.length) return answer(ctx, 'Kamida bitta chatni tanlang.', true);
  await clearInlineKeyboard(ctx);
  return beginCompose(ctx, 'post', targets);
});

bot.action('no_media', async (ctx) => {
  if (!requireComposer(ctx, ['media'])) return undefined;
  await clearInlineKeyboard(ctx);
  ctx.session.step = 'text';
  return askText(ctx);
});

bot.action('no_text', async (ctx) => {
  if (!requireComposer(ctx, ['text'])) return undefined;
  if (!ctx.session.post.media) return answer(ctx, 'Mediasiz postda matn majburiy.', true);
  await clearInlineKeyboard(ctx);
  ctx.session.post.caption = '';
  ctx.session.post.captionEntities = [];
  return showComposer(ctx);
});

// --- Havolali tugmalar ----------------------------------------------------

bot.action('btn_add', async (ctx) => {
  if (!requireComposer(ctx, ['compose', 'confirm'])) return undefined;
  const { post } = ctx.session;
  if ((post.buttons || []).length >= LIMITS.buttonRows) {
    return answer(ctx, `Ko‘pi bilan ${LIMITS.buttonRows} qator tugma qo‘shish mumkin.`, true);
  }
  await clearInlineKeyboard(ctx);
  ctx.session.step = 'button_text';
  ctx.session.pendingButton = {};
  return reply(ctx,
    card(`${e('link')} <b>Yangi tugma</b>  ${stepBadge(1)}`, `Tugma <b>matnini</b> yuboring <i>(${LIMITS.buttonText} belgigacha)</i>:`),
    inline([[uiBtn('back', 'compose_back')]]));
});

bot.action('btn_clear', async (ctx) => {
  if (!requireComposer(ctx, ['compose'])) return undefined;
  ctx.session.post.buttons = [];
  await answer(ctx, 'Tugmalar o‘chirildi.');
  await clearInlineKeyboard(ctx);
  return showComposer(ctx);
});

bot.action('compose_back', async (ctx) => {
  if (!requireComposer(ctx, ['compose', 'confirm', 'confirm_template', 'button_text', 'button_url', 'button_color', 'button_place'])) {
    return undefined;
  }
  await clearInlineKeyboard(ctx);
  return showComposer(ctx);
});

function handleButtonText(ctx) {
  const text = ctx.message.text?.trim();
  if (!text) return reply(ctx, 'Tugma matnini matn ko‘rinishida yuboring.');
  if (text.length > LIMITS.buttonText) {
    return reply(ctx, `Tugma matni juda uzun (${text.length}/${LIMITS.buttonText}). Qisqaroq yozing.`);
  }
  ctx.session.pendingButton = { text };
  ctx.session.step = 'button_url';
  return reply(ctx,
    card(`${e('link')} <b>${esc(text)}</b>  ${stepBadge(2)}`, 'Endi tugma <b>havolasini</b> yuboring:', quote('<code>https://example.com</code>', '<code>t.me/kanal</code>')),
    inline([[uiBtn('back', 'compose_back')]]));
}

function handleButtonUrl(ctx) {
  const url = normalizeUrl(ctx.message.text);
  if (!url) {
    return reply(ctx, `${e('blocked')} Havola noto‘g‘ri. U <code>https://</code>, <code>http://</code> yoki <code>tg://</code> bilan boshlanishi kerak. Qayta yuboring:`);
  }
  ctx.session.pendingButton.url = url;
  ctx.session.step = 'button_color';
  return reply(ctx, card(`${e('settings')} <b>${esc(ctx.session.pendingButton.text)}</b>  ${stepBadge(3)}`, 'Tugma <b>rangini</b> tanlang:'), inline([
    [
      btn('Ko‘k', 'bc:primary', { emoji: 'blue', style: 'primary' }),
      btn('Yashil', 'bc:success', { emoji: 'green', style: 'success' }),
      btn('Qizil', 'bc:danger', { emoji: 'red', style: 'danger' })
    ],
    [btn('Rangsiz (standart)', 'bc:none')],
    [uiBtn('back', 'compose_back')]
  ]));
}

function commitPendingButton(ctx, placement) {
  const { post, pendingButton } = ctx.session;
  post.buttons ||= [];
  const button = { text: pendingButton.text, url: pendingButton.url };
  if (BUTTON_STYLES.has(pendingButton.style)) button.style = pendingButton.style;
  if (placement === 'same' && post.buttons.length) post.buttons.at(-1).push(button);
  else post.buttons.push([button]);
  return showComposer(ctx);
}

bot.action(/^bc:(primary|success|danger|none)$/, async (ctx) => {
  if (!requireComposer(ctx, ['button_color']) || !ctx.session.pendingButton?.url) return undefined;
  ctx.session.pendingButton.style = ctx.match[1] === 'none' ? null : ctx.match[1];
  await clearInlineKeyboard(ctx);
  const { post } = ctx.session;
  const lastRow = post.buttons?.at(-1);
  if (!lastRow || lastRow.length >= LIMITS.buttonsPerRow) return commitPendingButton(ctx, 'new');
  ctx.session.step = 'button_place';
  return reply(ctx, `${e('add')} <b>Tugma qayerga joylashsin?</b>`, inline([
    [btn('Yangi qatorga', 'bp:new', { emoji: 'add', style: 'primary' })],
    [btn('Oxirgi qatorga (yonma-yon)', 'bp:same', { emoji: hasPremiumAccess(ctx) ? 'add' : 'lock' })],
    [uiBtn('back', 'compose_back')]
  ]));
});

bot.action(/^bp:(new|same)$/, async (ctx) => {
  if (!requireComposer(ctx, ['button_place']) || !ctx.session.pendingButton?.url) return undefined;
  if (ctx.match[1] === 'same' && !hasPremiumAccess(ctx)) {
    return answer(ctx, 'Tugmalarni bir qatorga joylash Premium tarifda mavjud.', true);
  }
  await clearInlineKeyboard(ctx);
  return commitPendingButton(ctx, ctx.match[1]);
});

// --- Shablonlar -----------------------------------------------------------

function sanitizePostForTemplate(post) {
  return {
    mediaType: postMediaType(post),
    media: post.media || post.photo || null,
    caption: post.caption || '',
    captionEntities: post.captionEntities || [],
    buttons: post.buttons || []
  };
}

function templateName(post) {
  const firstLine = (post.caption || '').split('\n').find((line) => line.trim());
  return firstLine ? truncate(firstLine.trim(), 30) : `${MEDIA_NAMES[postMediaType(post)]} shabloni`;
}

bot.action('tpl_save', async (ctx) => {
  if (!requireComposer(ctx, ['compose'])) return undefined;
  if (!hasPremiumAccess(ctx)) return answer(ctx, 'Shablon saqlash Premium tarifda mavjud.', true);
  const { post } = ctx.session;
  if (!postHasContent(post)) return answer(ctx, 'Avval post mazmunini kiriting.', true);
  await User.updateOne({ telegramId: Number(ctx.from.id) }, {
    $push: {
      templates: {
        $each: [{ id: Date.now(), name: templateName(post), post: sanitizePostForTemplate(post), createdAt: new Date() }],
        $slice: -LIMITS.templates
      }
    }
  });
  return answer(ctx, 'Post shablon sifatida saqlandi.', true);
});

function templatesKeyboard(templates) {
  const rows = templates.map((template) => [
    btn(truncate(template.name || 'Shablon', 32), `tpl:${template.id}`, { emoji: 'note' }),
    btn('O‘chirish', `tpl_del:${template.id}`, { emoji: 'delete', style: 'danger' })
  ]);
  rows.push([uiBtn('back', 'compose_back')]);
  return inline(rows);
}

bot.action('tpl_list', async (ctx) => {
  if (!requireComposer(ctx, ['compose'])) return undefined;
  if (!hasPremiumAccess(ctx)) return answer(ctx, 'Shablonlar Premium tarifda mavjud.', true);
  const templates = ctx.state.account.templates || [];
  if (!templates.length) return answer(ctx, 'Saqlangan shablonlar yo‘q.', true);
  await clearInlineKeyboard(ctx);
  ctx.session.step = 'confirm_template';
  return reply(ctx, `${e('note')} <b>Shablonni tanlang</b> — u joriy post o‘rniga yuklanadi:`, templatesKeyboard(templates));
});

bot.action(/^tpl:(\d+)$/, async (ctx) => {
  if (!requireComposer(ctx, ['confirm_template', 'compose'])) return undefined;
  const template = (ctx.state.account.templates || []).find((item) => String(item.id) === ctx.match[1]);
  if (!template?.post) return answer(ctx, 'Shablon topilmadi.', true);
  const loaded = { ...newPost(), ...sanitizePostForTemplate(template.post) };
  const violation = premiumViolation(ctx, loaded, ctx.session.targets.length);
  if (violation) return answer(ctx, violation, true);
  ctx.session.post = loaded;
  await clearInlineKeyboard(ctx);
  await answer(ctx, 'Shablon yuklandi.');
  return showComposer(ctx);
});

bot.action(/^tpl_del:(\d+)$/, async (ctx) => {
  if (!requireComposer(ctx, ['confirm_template'])) return undefined;
  await User.updateOne({ telegramId: Number(ctx.from.id) }, { $pull: { templates: { id: Number(ctx.match[1]) } } });
  const templates = ((await getAccount(ctx.from.id))?.templates) || [];
  await answer(ctx, 'Shablon o‘chirildi.');
  if (!templates.length) {
    await clearInlineKeyboard(ctx);
    return showComposer(ctx);
  }
  return ctx.editMessageReplyMarkup(templatesKeyboard(templates).reply_markup).catch(() => {});
});

// --- Preview va yuborish ---------------------------------------------------

async function countBroadcastAudience() {
  const [users, channelAgg] = await Promise.all([
    User.countDocuments({ blocked: { $ne: true } }),
    User.aggregate([
      { $unwind: '$channels' },
      { $group: { _id: { $toString: '$channels.id' } } },
      { $count: 'total' }
    ])
  ]);
  return { users, channels: (channelAgg[0]?.total || 0) + config.requiredChannels.length };
}

bot.action('preview', async (ctx) => {
  if (!requireComposer(ctx, ['compose', 'confirm'])) return undefined;
  const { post, flow, targets } = ctx.session;
  if (!postHasContent(post)) return answer(ctx, msg('post_missing'), true);
  await clearInlineKeyboard(ctx);
  await sendPost(ctx.telegram, ctx.chat.id, post);
  ctx.session.step = 'confirm';

  if (flow === 'broadcast') {
    const audience = await countBroadcastAudience();
    return reply(ctx, card(
      `${e('megaphone')} <b>${esc(msg('preview'))}</b>`,
      '<i>Yuqorida broadcast qanday ko‘rinishi ko‘rsatilgan.</i>',
      quote(
        `${e('user')} Foydalanuvchilar: <b>~${audience.users}</b>`,
        `${e('announce')} Kanal va guruhlar: <b>~${audience.channels}</b>`
      ),
      'Auditoriyani tanlang 👇'
    ),
      inline([
        [btn('Faqat foydalanuvchilarga', 'bcast:users', { emoji: 'user', style: 'success' })],
        [btn('Foydalanuvchilar + kanallar', 'bcast:all', { emoji: 'announce', style: 'primary' })],
        [btn('Tahrirlashga qaytish', 'compose_back', { emoji: 'write' })],
        [uiBtn('cancel', 'cancel')]
      ]));
  }

  return reply(ctx, card(
    `${e('search')} <b>${esc(msg('preview'))}</b>`,
    '<i>Yuqorida postingiz chatda qanday ko‘rinishi ko‘rsatilgan.</i>',
    quote(targets.map((channel) => `${e(channelEmoji(channel))} <b>${esc(chatName(channel))}</b>`))
  ),
    inline([
      [uiBtn('publish', 'publish')],
      [btn('Tahrirlashga qaytish', 'compose_back', { emoji: 'write' })],
      [uiBtn('cancel', 'cancel')]
    ]));
});

function describeSendError(error) {
  const description = apiDescription(error);
  if (/not enough rights|have no rights|CHAT_WRITE_FORBIDDEN|need administrator/i.test(description)) return 'botda yuborish huquqi yo‘q';
  if (/chat not found|bot was kicked|not a member|CHANNEL_PRIVATE/i.test(description)) return 'bot chatdan chiqarilgan';
  if (/too many requests/i.test(description)) return 'Telegram cheklovi, keyinroq urinib ko‘ring';
  return 'yuborib bo‘lmadi';
}

bot.action('publish', async (ctx) => {
  if (!requireComposer(ctx, ['confirm']) || ctx.session.flow !== 'post') return undefined;
  const sessionState = ctx.session;
  if (sessionState.publishing) return answer(ctx, 'Post yuborilmoqda, iltimos kuting…');
  sessionState.publishing = true;
  await answer(ctx, 'Yuborilmoqda…');
  await clearInlineKeyboard(ctx);

  try {
    const account = await getAccount(ctx.from.id);
    const connected = new Map((account?.channels || []).map((channel) => [String(channel.id), channel]));
    const targets = sessionState.targets.filter((channel) => connected.has(String(channel.id)));
    const { post } = sessionState;
    if (!targets.length) {
      resetSession(ctx);
      return reply(ctx, `${e('blocked')} ${esc(msg('channel_missing'))}`, mainMenu(ctx));
    }
    if (!postHasContent(post)) {
      resetSession(ctx);
      return reply(ctx, `${e('blocked')} ${esc(msg('post_missing'))}`, mainMenu(ctx));
    }
    const violation = premiumViolation(ctx, post, targets.length);
    if (violation) return reply(ctx, `${e('lock')} ${esc(violation)}`, inline([[premiumUpsellButton()]]));
    if (!hasPremiumAccess(ctx) && remainingFreePosts(account) === 0) return limitReachedReply(ctx);

    const sent = [];
    const failed = [];
    for (const target of targets) {
      try {
        await sendPost(ctx.telegram, target.id, post);
        sent.push(target);
      } catch (error) {
        console.error(`Post yuborilmadi (${target.id}):`, apiDescription(error));
        failed.push({ target, reason: describeSendError(error) });
      }
    }

    const failedLines = failed.map(({ target, reason }) => `${e('cancel')} <b>${esc(chatName(target))}</b> — <i>${reason}</i>`);
    if (!sent.length) {
      sessionState.step = 'confirm';
      return reply(ctx, card(
        `${e('cancel')} <b>Post yuborilmadi</b>`,
        quote(failedLines),
        '<i>Bot chatda administrator ekanini va post yuborish huquqini tekshirib, qayta urinib ko‘ring.</i>'
      ),
        inline([[uiBtn('publish', 'publish')], [btn('Tahrirlashga qaytish', 'compose_back', { emoji: 'write' })], [uiBtn('cancel', 'cancel')]]));
    }

    const publishedAt = new Date();
    const updated = await User.findOneAndUpdate(
      { telegramId: Number(ctx.from.id) },
      {
        $inc: { publishedPosts: 1, publishedChannels: sent.length },
        $set: { lastPublishedAt: publishedAt },
        $push: {
          postStats: {
            $each: [{
              publishedAt,
              channelIds: sent.map((channel) => channel.id),
              channelCount: sent.length,
              mediaType: postMediaType(post)
            }],
            $slice: -100
          },
          postLog: { $each: [publishedAt.getTime()], $slice: -100 }
        }
      },
      { returnDocument: 'after' }
    ).lean();
    incrementStats({ postsSent: sent.length });
    resetSession(ctx);

    return reply(ctx, card(
      `${e('done')} <b>${esc(msg('post_sent'))}</b>`,
      quote(
        sent.map((channel) => `${e('done')} <b>${esc(chatName(channel))}</b>`),
        failedLines
      ),
      hasPremiumAccess(ctx) || !updated ? null : quote(quotaLine(updated))
    ), mainMenu(ctx));
  } finally {
    delete sessionState.publishing;
  }
});

function cancelFlow(ctx) {
  resetSession(ctx);
  return reply(ctx, `${e('cancel')} ${esc(msg('cancelled'))}`, mainMenu(ctx));
}

bot.action('cancel', async (ctx) => {
  await clearInlineKeyboard(ctx);
  return cancelFlow(ctx);
});

// ============================================================================
// 11. Premium va to‘lov (Telegram Stars)
// ============================================================================

function parsePremiumInvoicePayload(payload) {
  const match = /^premium_stars:v1:(\d+):(\d+):([a-f0-9-]{36})$/i.exec(String(payload || ''));
  if (!match) return null;
  const telegramId = Number(match[1]);
  const amount = Number(match[2]);
  if (!Number.isSafeInteger(telegramId) || !Number.isSafeInteger(amount) || amount <= 0) return null;
  return { telegramId, amount };
}

function premiumInvoice(telegramId) {
  const amount = premiumPrice();
  return {
    title: 'Premium obuna',
    description: 'Cheksiz chat va postlar, video/GIF/hujjat, bir nechta chatga yuborish, shablonlar va statistika.',
    payload: `premium_stars:v1:${telegramId}:${amount}:${crypto.randomUUID()}`,
    provider_token: '',
    currency: 'XTR',
    prices: [{ label: 'Premium obuna', amount }]
  };
}

bot.action(['premium', 'buy_premium', 'premium_paid'], async (ctx) => {
  if (ctx.callbackQuery.data === 'premium') return showPremium(ctx);
  const account = await getAccount(ctx.from.id);
  if (account?.premium) return reply(ctx, `${e('premium')} ${esc(msg('already_premium'))}`, mainMenu(ctx));
  return ctx.replyWithInvoice(premiumInvoice(ctx.from.id));
});

bot.on('pre_checkout_query', async (ctx) => {
  const query = ctx.preCheckoutQuery;
  const invoice = parsePremiumInvoicePayload(query.invoice_payload);
  let valid = Boolean(invoice &&
    invoice.telegramId === Number(query.from.id) &&
    query.currency === 'XTR' &&
    query.total_amount === invoice.amount);
  if (valid) {
    const account = await getAccount(query.from.id);
    valid = Boolean(account && !account.premium);
  }
  await ctx.answerPreCheckoutQuery(valid, valid ? undefined : 'To‘lov tasdiqlanmadi. Premium holatini tekshirib, qayta urinib ko‘ring.');
});

async function handleSuccessfulPayment(ctx) {
  const payment = ctx.message.successful_payment;
  const invoice = parsePremiumInvoicePayload(payment.invoice_payload);
  const chargeId = payment.telegram_payment_charge_id;
  if (!invoice || invoice.telegramId !== Number(ctx.from.id) || payment.currency !== 'XTR' ||
    payment.total_amount !== invoice.amount || !chargeId) {
    console.error('Noto‘g‘ri Premium to‘lovi:', {
      telegramId: ctx.from.id,
      currency: payment.currency,
      totalAmount: payment.total_amount,
      invoicePayload: payment.invoice_payload
    });
    return reply(ctx, 'To‘lovni tekshirishda muammo yuz berdi. Yordam uchun administratorga murojaat qiling.');
  }

  try {
    const account = await User.findOneAndUpdate(
      { telegramId: Number(ctx.from.id), telegramPaymentChargeIds: { $ne: chargeId } },
      { $set: { premium: true, premiumPurchasedAt: new Date() }, $addToSet: { telegramPaymentChargeIds: chargeId } },
      { returnDocument: 'after' }
    ).lean();
    if (!account) {
      const existing = await User.findOne({ telegramId: Number(ctx.from.id) }).select('telegramPaymentChargeIds').lean();
      if (existing?.telegramPaymentChargeIds?.includes(chargeId)) return reply(ctx, 'Bu to‘lov avval qayd etilgan.', mainMenu(ctx));
      throw new Error('Premium payment user record was not updated.');
    }
    ctx.state.account = account;
    return reply(ctx,
      card(`${e('premium')} <b>To‘lov qabul qilindi — Premium faol!</b>`, quote(PREMIUM_FEATURES()), '<i>Rahmat! Endi barcha imkoniyatlar cheklovsiz ochiq.</i>'),
      mainMenu(ctx));
  } catch (error) {
    console.error('Premium faollashtirilmadi:', apiDescription(error));
    for (const adminId of ADMIN_IDS) {
      await bot.telegram.sendMessage(adminId,
        `Premium Stars to‘lovi kelib tushdi, ammo faollashtirishda xatolik yuz berdi.\nFoydalanuvchi ID: ${ctx.from.id}\nTo‘lov ID: ${chargeId}`
      ).catch((notifyError) => console.error('Admin ogohlantirilmadi:', notifyError.message));
    }
    return reply(ctx, 'To‘lov qabul qilindi, ammo Premium faollashtirilmadi. Administrator tez orada muammoni hal qiladi.');
  }
}

// ============================================================================
// 12. Admin panel
// ============================================================================

function adminPanel() {
  return {
    text: card(
      `${e('settings')} <b>Admin panel</b>`,
      quote(
        `${e('send')} Yuborilgan postlar: <b>${config.stats.postsSent}</b>`,
        `${e('megaphone')} Broadcastlar: <b>${config.stats.broadcastsSent}</b>`,
        `${e('payment')} Premium narxi: <b>${premiumPrice()} Stars</b>`,
        `${e('lock')} Majburiy obuna: <b>${config.requiredChannels.length ? `${config.requiredChannels.length} ta kanal` : 'o‘chirilgan'}</b>`
      ),
      '<i>Kerakli bo‘limni tanlang:</i>'
    ),
    extra: inline([
      [btn('Statistika', 'adm:stats', { emoji: 'stats', style: 'primary' }), btn('Broadcast', 'adm:bc', { emoji: 'megaphone', style: 'success' })],
      [btn('Premium narxi', 'adm:price', { emoji: 'payment' }), btn('Majburiy obuna', 'adm:req', { emoji: 'lock' })],
      [btn('Xabar va tugmalarni sozlash', 'adm:ui', { emoji: 'settings' })],
      [btn('Foydalanuvchini qidirish', 'adm:find', { emoji: 'search' })]
    ])
  };
}

function showAdmin(ctx) {
  if (!isAdmin(ctx)) return reply(ctx, `${e('blocked')} Ruxsat yo‘q.`, mainMenu(ctx));
  const panel = adminPanel();
  return show(ctx, panel.text, panel.extra);
}

const adminBack = () => btn('Admin panel', 'adm:home', { emoji: 'back' });
const adminCancel = () => inline([[btn('Bekor qilish', 'adm:home', { emoji: 'cancel', style: 'danger' })]]);

bot.action(/^adm:/, (ctx, next) => (isAdmin(ctx) ? next() : answer(ctx, 'Ruxsat yo‘q.', true)));

bot.action('adm:home', (ctx) => {
  resetSession(ctx);
  return showAdmin(ctx);
});

bot.action('adm:stats', async (ctx) => {
  const [totalUsers, premiumUsers, todayUsers, blockedUsers, channelAgg] = await Promise.all([
    User.estimatedDocumentCount(),
    User.countDocuments({ premium: true }),
    User.countDocuments({ joinedAt: { $gte: startOfTodayInTashkent() } }),
    User.countDocuments({ blocked: true }),
    User.aggregate([{ $project: { count: { $size: { $ifNull: ['$channels', []] } } } }, { $group: { _id: null, total: { $sum: '$count' } } }])
  ]);
  await refreshConfig(true);
  const percent = (value) => (totalUsers ? Math.round((value / totalUsers) * 100) : 0);
  return show(ctx, card(
    `${e('stats')} <b>Bot statistikasi</b>`,
    quote(
      '<b>Foydalanuvchilar</b>',
      `${e('user')} Jami: <b>${totalUsers}</b>  ·  bugun <b>+${todayUsers}</b>`,
      `${e('premium')} Premium: <b>${premiumUsers}</b> (${percent(premiumUsers)}%)`,
      `${progressBar(premiumUsers, totalUsers)}`,
      `${e('blocked')} Botni bloklagan: <b>${blockedUsers}</b> (${percent(blockedUsers)}%)`
    ),
    quote(
      '<b>Faollik</b>',
      `${e('announce')} Ulangan chatlar: <b>${channelAgg[0]?.total || 0}</b>`,
      `${e('send')} Yuborilgan postlar: <b>${config.stats.postsSent}</b>`,
      `${e('megaphone')} Broadcastlar: <b>${config.stats.broadcastsSent}</b>`,
      `${e('lock')} Majburiy obuna kanallari: <b>${config.requiredChannels.length}</b>`
    ),
    `<i>Yangilangan: ${esc(formatDate(new Date()))}</i>`
  ),
    inline([[btn('Yangilash', 'adm:stats', { emoji: 'growth' })], [adminBack()]]));
});

// --- Premium narxi --------------------------------------------------------

bot.action('adm:price', (ctx) => {
  ctx.session = { step: 'admin_price' };
  return show(ctx,
    card(
      `${e('payment')} <b>Premium narxi</b>`,
      quote(`Hozirgi narx: <b>${premiumPrice()} Stars</b>`),
      `Yangi narxni Stars sonida yuboring <i>(1 — ${LIMITS.maxPremiumPrice})</i>:`
    ),
    adminCancel());
});

async function handleAdminPrice(ctx) {
  const price = Number(ctx.message.text?.trim());
  if (!Number.isSafeInteger(price) || price <= 0 || price > LIMITS.maxPremiumPrice) {
    return reply(ctx, `Narxni 1 dan ${LIMITS.maxPremiumPrice} gacha butun son ko‘rinishida yuboring.`, adminCancel());
  }
  await updateConfig({ $set: { 'settings.premiumStarsPrice': price } });
  resetSession(ctx);
  return reply(ctx, `${e('done')} Premium narxi yangilandi: <b>${price} Stars</b>`, inline([[adminBack()]]));
}

// --- Majburiy obuna -------------------------------------------------------

function showRequiredChannels(ctx) {
  const channels = config.requiredChannels;
  const list = channels.length
    ? channels.map((channel, index) => `${index + 1}. ${esc(chatName(channel))} ${channel.username ? `(${esc(channel.username)})` : ''}`).join('\n')
    : '— Majburiy obuna o‘chirilgan.';
  const rows = channels.map((channel) => [btn(`${truncate(chatName(channel), 30)} — o‘chirish`, `adm:req:del:${channel.id}`, { emoji: 'delete', style: 'danger' })]);
  rows.push([btn('Kanal qo‘shish', 'adm:req:add', { emoji: 'add', style: 'success' })]);
  if (channels.length > 1) rows.push([btn('Hammasini o‘chirish', 'adm:req:clear', { emoji: 'delete', style: 'danger' })]);
  rows.push([adminBack()]);
  return show(ctx, card(
    `${e('lock')} <b>Majburiy obuna kanallari</b>`,
    quote(list),
    channels.length ? '<i>Foydalanuvchilar botdan foydalanishdan oldin shu kanallarga obuna bo‘lishi kerak.</i>' : null
  ), inline(rows));
}

bot.action('adm:req', async (ctx) => {
  resetSession(ctx);
  await refreshConfig(true);
  return showRequiredChannels(ctx);
});

bot.action('adm:req:add', (ctx) => {
  ctx.session = { step: 'admin_req_add' };
  return show(ctx,
    `${e('lock')} Majburiy obuna kanalining public username’ini yuboring, masalan: <code>@my_channel</code>\n\n` +
    '<i>Bot shu kanalda administrator bo‘lishi kerak.</i>',
    adminCancel());
});

async function handleAdminRequiredChannel(ctx) {
  const username = normalizeChannelUsername(ctx.message.text);
  try {
    const chat = await ctx.telegram.getChat(username).catch(() => {
      throw statusError('Kanal topilmadi. Username’ni tekshiring.');
    });
    if (chat.type !== 'channel' || !chat.username) throw statusError('Public username’li kanal yuboring.');
    const me = await ctx.telegram.getMe();
    const member = await ctx.telegram.getChatMember(chat.id, me.id).catch(() => null);
    if (!['creator', 'administrator'].includes(member?.status)) {
      throw statusError('Bot majburiy obuna kanalida administrator bo‘lishi kerak.');
    }
    const channel = { id: chat.id, title: chat.title || username, username: `@${chat.username}` };
    await updateConfig({ $push: { channels: channel } }, { 'channels.id': { $ne: channel.id } });
    subscriptionCache.clear();
    resetSession(ctx);
    await reply(ctx, `${e('done')} <b>${esc(channel.title)}</b> majburiy obuna ro‘yxatida.`);
    return showRequiredChannels(ctx);
  } catch (error) {
    if (!error.statusCode) throw error;
    return reply(ctx, `${e('blocked')} ${esc(error.message)}\n\nQayta yuboring yoki bekor qiling.`, adminCancel());
  }
}

bot.action(/^adm:req:del:(-?\d+)$/, async (ctx) => {
  const id = Number(ctx.match[1]);
  await updateConfig({ $pull: { channels: { id: { $in: [id, String(id)] } } } });
  subscriptionCache.clear();
  await answer(ctx, 'Kanal majburiy obunadan olib tashlandi.');
  return showRequiredChannels(ctx);
});

bot.action('adm:req:clear', (ctx) => show(ctx,
  `${e('delete')} Barcha majburiy obuna kanallari o‘chirilsinmi?`,
  inline([[uiBtn('confirm', 'adm:req:clear:ok')], [uiBtn('back', 'adm:req')]])));

bot.action('adm:req:clear:ok', async (ctx) => {
  await updateConfig({ $set: { channels: [] } });
  subscriptionCache.clear();
  await answer(ctx, 'Majburiy obuna o‘chirildi.');
  return showRequiredChannels(ctx);
});

// --- Xabar va tugmalarni sozlash -----------------------------------------

function showAppearanceMenu(ctx) {
  return show(ctx,
    `${e('settings')} <b>Xabar va tugmalarni sozlash</b>\n\n` +
    'Tayyor variantlardan birini tanlang. O‘zgarish yangi yuboriladigan xabar va tugmalarga qo‘llanadi.',
    inline([
      [btn('Xabar matnlari', 'adm:ui:m', { emoji: 'message' }), btn('Tugmalar', 'adm:ui:b', { emoji: 'settings' })],
      [btn('Faol sozlamalar', 'adm:ui:list', { emoji: 'note' })],
      [btn('Hammasini tiklash', 'adm:ui:reset', { emoji: 'delete', style: 'danger' })],
      [adminBack()]
    ]));
}

bot.action('adm:ui', (ctx) => showAppearanceMenu(ctx));

bot.action('adm:ui:m', (ctx) => show(ctx,
  `${e('message')} <b>Qaysi xabarni o‘zgartirasiz?</b>`,
  inline([
    ...MESSAGE_OPTIONS.map((option) => [btn(option.label, `adm:ui:m:${option.id}`, {
      emoji: Number.isInteger(config.ui.messages[option.id]) ? 'done' : 'message'
    })]),
    [uiBtn('back', 'adm:ui')]
  ])));

bot.action(/^adm:ui:m:([a-z_]+)$/, (ctx) => {
  const option = MESSAGE_BY_ID.get(ctx.match[1]);
  if (!option) return answer(ctx, 'Variant topilmadi.', true);
  const current = config.ui.messages[option.id];
  return show(ctx,
    `${e('message')} <b>${esc(option.label)}</b>\n\nHozirgi matn:\n<i>${esc(msg(option.id))}</i>\n\nYangi variantni tanlang:`,
    inline([
      ...option.variants.map((variant, index) => [btn(truncate(variant, 60), `adm:ui:ms:${option.id}:${index}`, {
        emoji: current === index ? 'done' : 'write'
      })]),
      [btn('Standart matn', `adm:ui:ms:${option.id}:d`, { emoji: Number.isInteger(current) ? 'back' : 'done' })],
      [uiBtn('back', 'adm:ui:m')]
    ]));
});

bot.action(/^adm:ui:ms:([a-z_]+):(\d+|d)$/, async (ctx) => {
  const option = MESSAGE_BY_ID.get(ctx.match[1]);
  const index = ctx.match[2] === 'd' ? null : Number(ctx.match[2]);
  if (!option || (index !== null && !option.variants[index])) return answer(ctx, 'Variant topilmadi.', true);
  const key = `settings.ui.messages.${option.id}`;
  await updateConfig(index === null ? { $unset: { [key]: 1 } } : { $set: { [key]: index } });
  await answer(ctx, 'Saqlandi.');
  return show(ctx,
    `${e('done')} <b>${esc(option.label)}</b> yangilandi:\n<i>${esc(msg(option.id))}</i>`,
    inline([[uiBtn('back', 'adm:ui:m')], [adminBack()]]));
});

bot.action('adm:ui:b', (ctx) => show(ctx,
  `${e('settings')} <b>Qaysi tugmani o‘zgartirasiz?</b>`,
  inline([
    ...BUTTON_OPTIONS.map((option) => [btn(option.label, `adm:ui:b:${option.id}`, {
      emoji: config.ui.buttons[option.id] ? 'done' : option.emoji
    })]),
    [uiBtn('back', 'adm:ui')]
  ])));

bot.action(/^adm:ui:b:([a-z_]+)$/, (ctx) => {
  const option = BUTTON_BY_ID.get(ctx.match[1]);
  if (!option) return answer(ctx, 'Tugma topilmadi.', true);
  return show(ctx,
    `${e('settings')} <b>${esc(option.label)}</b>\n\nHozirgi nom: <b>${esc(label(option.id))}</b>\n\n1-qadam: yangi nomni tanlang:`,
    inline([
      ...option.variants.map((variant, index) => [btn(variant, `adm:ui:bn:${option.id}:${index}`, { emoji: option.emoji })]),
      [btn(`Asl nom: ${option.label}`, `adm:ui:bn:${option.id}:d`, { emoji: 'back' })],
      [uiBtn('back', 'adm:ui:b')]
    ]));
});

bot.action(/^adm:ui:bn:([a-z_]+):(\d+|d)$/, (ctx) => {
  const option = BUTTON_BY_ID.get(ctx.match[1]);
  const variant = ctx.match[2];
  if (!option || (variant !== 'd' && !option.variants[Number(variant)])) return answer(ctx, 'Variant topilmadi.', true);
  const name = variant === 'd' ? option.label : option.variants[Number(variant)];
  const data = (color) => `adm:ui:bs:${option.id}:${variant}:${color}`;
  return show(ctx,
    `${e('settings')} Tugma nomi: <b>${esc(name)}</b>\n\n2-qadam: rangini tanlang.\n` +
    '<i>Rang yangi Telegram ilovalarida ko‘rinadi.</i>',
    inline([
      [
        btn('Ko‘k', data('p'), { emoji: 'blue', style: 'primary' }),
        btn('Yashil', data('s'), { emoji: 'green', style: 'success' }),
        btn('Qizil', data('r'), { emoji: 'red', style: 'danger' })
      ],
      [btn('Rangsiz', data('n'))],
      [uiBtn('back', `adm:ui:b:${option.id}`)]
    ]));
});

bot.action(/^adm:ui:bs:([a-z_]+):(\d+|d):([psrn])$/, async (ctx) => {
  const option = BUTTON_BY_ID.get(ctx.match[1]);
  const variant = ctx.match[2] === 'd' ? null : Number(ctx.match[2]);
  if (!option || (variant !== null && !option.variants[variant])) return answer(ctx, 'Variant topilmadi.', true);
  const color = { p: 'primary', s: 'success', r: 'danger', n: 'none' }[ctx.match[3]];
  await updateConfig({ $set: { [`settings.ui.buttons.${option.id}`]: { variant, color } } });
  await answer(ctx, 'Saqlandi.');
  return show(ctx,
    `${e('done')} Tugma saqlandi: <b>${esc(label(option.id))}</b> (${COLOR_NAMES[color]})\n\nPastki menyu yangilanishi uchun /start bosing.`,
    inline([[uiBtn('back', 'adm:ui:b')], [adminBack()]]));
});

function showAppearanceList(ctx) {
  const messageIds = Object.keys(config.ui.messages).filter((id) => MESSAGE_BY_ID.has(id));
  const buttonIds = Object.keys(config.ui.buttons).filter((id) => BUTTON_BY_ID.has(id));
  const lines = [`${e('note')} <b>Faol sozlamalar</b>`, '', '<b>Xabarlar:</b>'];
  lines.push(...(messageIds.length
    ? messageIds.map((id) => `• ${esc(MESSAGE_BY_ID.get(id).label)} → <i>${esc(msg(id))}</i>`)
    : ['— yo‘q']));
  lines.push('', '<b>Tugmalar:</b>');
  lines.push(...(buttonIds.length
    ? buttonIds.map((id) => `• ${esc(BUTTON_BY_ID.get(id).label)} → <i>${esc(label(id))}</i> (${COLOR_NAMES[config.ui.buttons[id]?.color] || 'standart'})`)
    : ['— yo‘q']));
  const rows = [
    ...messageIds.map((id) => [btn(`Xabar: ${truncate(MESSAGE_BY_ID.get(id).label, 30)}`, `adm:ui:rm:m:${id}`, { emoji: 'delete', style: 'danger' })]),
    ...buttonIds.map((id) => [btn(`Tugma: ${BUTTON_BY_ID.get(id).label}`, `adm:ui:rm:b:${id}`, { emoji: 'delete', style: 'danger' })]),
    [uiBtn('back', 'adm:ui')]
  ];
  return show(ctx, lines.join('\n'), inline(rows));
}

bot.action('adm:ui:list', (ctx) => showAppearanceList(ctx));

bot.action(/^adm:ui:rm:([mb]):([a-z_]+)$/, async (ctx) => {
  const field = ctx.match[1] === 'm' ? 'messages' : 'buttons';
  await updateConfig({ $unset: { [`settings.ui.${field}.${ctx.match[2]}`]: 1 } });
  await answer(ctx, 'Standart holatga qaytarildi.');
  return showAppearanceList(ctx);
});

bot.action('adm:ui:reset', (ctx) => show(ctx,
  `${e('delete')} Barcha xabar va tugma o‘zgarishlari standart holatga qaytarilsinmi?`,
  inline([[uiBtn('confirm', 'adm:ui:reset:ok')], [uiBtn('back', 'adm:ui')]])));

bot.action('adm:ui:reset:ok', async (ctx) => {
  await updateConfig({ $set: { 'settings.ui': { messages: {}, buttons: {} } } });
  await answer(ctx, 'Barcha sozlamalar tiklandi.');
  return showAppearanceMenu(ctx);
});

// --- Foydalanuvchini qidirish ---------------------------------------------

bot.action('adm:find', (ctx) => {
  ctx.session = { step: 'admin_find' };
  return show(ctx,
    `${e('search')} Foydalanuvchining <b>botdagi ID</b>, <b>Telegram ID</b> yoki <b>@username</b>ini yuboring:`,
    adminCancel());
});

function userCard(account) {
  return {
    text: card(
      `${e('user')} <b>${esc(account.nickname || 'Foydalanuvchi')}</b>${account.premium ? `  ${e('premium')}` : ''}`,
      quote(
        `Username: ${account.username ? `@${esc(account.username)}` : '—'}`,
        `Botdagi ID: <code>${esc(account.personalId ?? '—')}</code>`,
        `Telegram ID: <code>${account.telegramId}</code>`,
        `A’zo bo‘lgan: ${esc(formatDate(account.joinedAt))}`
      ),
      quote(
        `${e('premium')} Premium: <b>${account.premium ? 'faol' : 'yo‘q'}</b>`,
        `${e('announce')} Ulangan chatlar: <b>${(account.channels || []).length}</b>`,
        `${e('send')} Yuborilgan postlar: <b>${account.publishedPosts || 0}</b>`
      ),
      account.blocked ? `${e('blocked')} <i>Foydalanuvchi botni bloklagan.</i>` : null
    ),
    extra: inline([
      [btn('Xabar yuborish', `adm:dm:${account.telegramId}`, { emoji: 'message', style: 'primary' })],
      [btn(account.premium ? 'Premium’ni olib qo‘yish' : 'Premium berish', `adm:pr:${account.telegramId}`, {
        emoji: 'premium',
        style: account.premium ? 'danger' : 'success'
      })],
      [btn('Boshqa qidirish', 'adm:find', { emoji: 'search' }), adminBack()]
    ])
  };
}

async function handleAdminFind(ctx) {
  const query = ctx.message.text?.trim() || '';
  let account = null;
  if (/^@?[A-Za-z][A-Za-z0-9_]{3,31}$/.test(query)) {
    const username = query.replace(/^@/, '');
    account = await User.findOne({ username: new RegExp(`^${username}$`, 'i') }).lean();
  } else if (/^\d{1,15}$/.test(query)) {
    account = await User.findOne({ personalId: Number(query) }).lean() ||
      await User.findOne({ telegramId: Number(query) }).lean();
  }
  if (!account) return reply(ctx, `${e('blocked')} Foydalanuvchi topilmadi. Qayta yuboring yoki bekor qiling.`, adminCancel());
  resetSession(ctx);
  const view = userCard(account);
  return reply(ctx, view.text, view.extra);
}

bot.action(/^adm:pr:(\d+)$/, async (ctx) => {
  const telegramId = Number(ctx.match[1]);
  const account = await getAccount(telegramId);
  if (!account) return answer(ctx, 'Foydalanuvchi topilmadi.', true);
  const premium = !account.premium;
  const updated = await User.findOneAndUpdate(
    { telegramId },
    { $set: { premium, premiumPurchasedAt: premium ? new Date() : account.premiumPurchasedAt } },
    { returnDocument: 'after' }
  ).lean();
  await answer(ctx, premium ? 'Premium berildi.' : 'Premium olib qo‘yildi.');
  if (premium) {
    bot.telegram.sendMessage(telegramId,
      card(`${e('premium')} <b>Sizga Premium tarif faollashtirildi!</b>`, quote(PREMIUM_FEATURES()), '<i>Barcha imkoniyatlar endi cheklovsiz ochiq.</i>'),
      { parse_mode: 'HTML' }).catch(() => {});
  }
  const view = userCard(updated);
  return show(ctx, view.text, view.extra);
});

bot.action(/^adm:dm:(\d+)$/, async (ctx) => {
  const account = await getAccount(ctx.match[1]);
  if (!account) return answer(ctx, 'Foydalanuvchi topilmadi.', true);
  ctx.session = { step: 'admin_dm', targetId: account.telegramId };
  return reply(ctx,
    `${e('message')} <b>${esc(account.nickname || account.telegramId)}</b> uchun xabar yuboring.\n` +
    'Matn, rasm, video yoki boshqa xabar turi bo‘lishi mumkin — u aynan shunday yetkaziladi.',
    adminCancel());
});

async function handleAdminDirectMessage(ctx) {
  const targetId = ctx.session.targetId;
  resetSession(ctx);
  try {
    await ctx.telegram.copyMessage(targetId, ctx.chat.id, ctx.message.message_id);
    return reply(ctx, `${e('done')} Xabar foydalanuvchiga yetkazildi.`, inline([[adminBack()]]));
  } catch (error) {
    console.error('Admin xabari yuborilmadi:', apiDescription(error));
    return reply(ctx,
      `${e('blocked')} Xabar yuborilmadi: foydalanuvchi botni bloklagan yoki chatni o‘chirgan bo‘lishi mumkin.`,
      inline([[adminBack()]]));
  }
}

// --- Broadcast ------------------------------------------------------------

let broadcastRunning = false;

bot.action('adm:bc', async (ctx) => {
  if (broadcastRunning) return answer(ctx, 'Boshqa broadcast hali yakunlanmagan.', true);
  await clearInlineKeyboard(ctx);
  return beginCompose(ctx, 'broadcast', []);
});

async function sendWithRetry(task) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await task();
    } catch (error) {
      const retryAfter = Number(error?.response?.parameters?.retry_after);
      if (error?.response?.error_code === 429 && attempt < 3) {
        await sleep(((Number.isFinite(retryAfter) ? retryAfter : 3) + 1) * 1000);
        continue;
      }
      throw error;
    }
  }
}

async function runBroadcast(adminChatId, post, audience) {
  const accounts = await User.find({ blocked: { $ne: true } }, { telegramId: 1, channels: 1 }).lean();
  const chatIds = new Map();
  if (audience === 'all') {
    for (const account of accounts) {
      for (const channel of account.channels || []) if (channel?.id) chatIds.set(String(channel.id), channel.id);
    }
    for (const channel of config.requiredChannels) chatIds.set(String(channel.id), channel.id);
  }
  const report = { chatsSent: 0, chatsFailed: 0, usersSent: 0, usersFailed: 0, usersBlocked: 0, usersSkipped: 0 };
  const usersTotal = accounts.length;

  for (const chatId of chatIds.values()) {
    try {
      await sendWithRetry(() => sendPost(bot.telegram, chatId, post));
      report.chatsSent += 1;
    } catch (error) {
      report.chatsFailed += 1;
      console.error(`Broadcast chatga yuborilmadi (${chatId}):`, apiDescription(error));
    }
    await sleep(50);
  }

  for (const account of accounts) {
    try {
      if (config.requiredChannels.length && !isAdminId(account.telegramId)) {
        const missing = await getMissingSubscriptions(bot.telegram, account.telegramId);
        if (missing.length) {
          report.usersSkipped += 1;
          continue;
        }
      }
      await sendWithRetry(() => sendPost(bot.telegram, account.telegramId, post));
      report.usersSent += 1;
    } catch (error) {
      if (error?.response?.error_code === 403) {
        report.usersBlocked += 1;
        await User.updateOne({ telegramId: account.telegramId }, { $set: { blocked: true } }).catch(() => {});
      } else {
        report.usersFailed += 1;
        console.error(`Broadcast foydalanuvchiga yuborilmadi (${account.telegramId}):`, apiDescription(error));
      }
    }
    await sleep(40);
  }

  await incrementStats({ broadcastsSent: 1, postsSent: report.chatsSent + report.usersSent });
  await bot.telegram.sendMessage(adminChatId,
    card(
      `${e('done')} <b>Broadcast yakunlandi</b>`,
      quote(
        `${e('user')} <b>Foydalanuvchilar</b>`,
        `${progressBar(report.usersSent, usersTotal)}  ${report.usersSent}/${usersTotal}`,
        `${e('done')} Yetkazildi: <b>${report.usersSent}</b>`,
        report.usersSkipped ? `${e('lock')} Obuna bo‘lmagani uchun o‘tkazildi: ${report.usersSkipped}` : null,
        report.usersBlocked ? `${e('blocked')} Botni bloklagan: ${report.usersBlocked}` : null,
        report.usersFailed ? `${e('cancel')} Boshqa xatolar: ${report.usersFailed}` : null
      ),
      audience === 'all'
        ? quote(
          `${e('announce')} <b>Kanal va guruhlar</b>`,
          `${e('done')} Yetkazildi: <b>${report.chatsSent}</b>`,
          report.chatsFailed ? `${e('cancel')} Xato: ${report.chatsFailed}` : null
        )
        : null
    ),
    { parse_mode: 'HTML' });
}

bot.action(/^bcast:(users|all)$/, async (ctx) => {
  if (!isAdmin(ctx) || !requireComposer(ctx, ['confirm']) || ctx.session.flow !== 'broadcast') return undefined;
  if (broadcastRunning) return answer(ctx, 'Boshqa broadcast hali yakunlanmagan.', true);
  const { post } = ctx.session;
  if (!postHasContent(post)) return answer(ctx, msg('post_missing'), true);
  broadcastRunning = true;
  resetSession(ctx);
  await clearInlineKeyboard(ctx);
  await reply(ctx, `${e('megaphone')} Broadcast boshlandi. Yakunlangach hisobot yuboriladi.`, mainMenu(ctx));

  // Uzoq davom etadigan ish: update handler’ni bloklamaslik uchun fonda bajariladi.
  runBroadcast(ctx.chat.id, post, ctx.match[1])
    .catch((error) => {
      console.error('Broadcast xatolik bilan to‘xtadi:', error);
      bot.telegram.sendMessage(ctx.chat.id, 'Broadcast xatolik bilan to‘xtadi. Server loglarini tekshiring.').catch(() => {});
    })
    .finally(() => {
      broadcastRunning = false;
    });
  return undefined;
});

// ============================================================================
// 13. Buyruqlar va xabarlar
// ============================================================================

const MENU_HANDLERS = {
  create_post: startPostCreation,
  channels: showChannels,
  statistics: showStats,
  profile: showProfile,
  premium: showPremium,
  help: showHelp,
  admin: showAdmin
};

function command(name, handler) {
  bot.command(name, (ctx) => {
    resetSession(ctx);
    return handler(ctx);
  });
}

command('start', sendWelcome);
command('post', startPostCreation);
command('channels', showChannels);
command('stats', showStats);
command('profile', showProfile);
command('premium', showPremium);
command('help', showHelp);
command('admin', showAdmin);
command('cancel', cancelFlow);

const STEP_HANDLERS = {
  connect_chat: handleConnectUsername,
  media: handleComposerMedia,
  text: handleComposerText,
  button_text: handleButtonText,
  button_url: handleButtonUrl
};
const ADMIN_STEP_HANDLERS = {
  admin_price: handleAdminPrice,
  admin_req_add: handleAdminRequiredChannel,
  admin_find: handleAdminFind,
  admin_dm: handleAdminDirectMessage
};
const BUTTON_WAITING_STEPS = new Set(['compose', 'confirm', 'confirm_template', 'button_color', 'button_place', 'multi_select']);

bot.on('message', async (ctx) => {
  const { message } = ctx;
  if (message.successful_payment) return handleSuccessfulPayment(ctx);
  if (message.chat_shared) return handleChatShared(ctx);

  const sessionState = ctx.session;
  // Albomdan faqat birinchi media olinadi.
  if (message.media_group_id && message.media_group_id === sessionState.mediaGroupId) {
    if (!sessionState.albumNoticeSent) {
      sessionState.albumNoticeSent = true;
      await reply(ctx, 'Albomdan faqat birinchi media olindi. Bitta postga bitta media biriktiriladi.');
    }
    return undefined;
  }

  if (typeof message.text === 'string' && sessionState.step !== 'admin_dm') {
    if (sessionState.step && isCancelText(message.text)) return cancelFlow(ctx);
    const menuId = matchMenu(message.text);
    if (menuId) {
      resetSession(ctx);
      return MENU_HANDLERS[menuId](ctx);
    }
  }

  const step = sessionState.step;
  if (STEP_HANDLERS[step]) return STEP_HANDLERS[step](ctx);
  if (ADMIN_STEP_HANDLERS[step]) {
    if (!isAdmin(ctx)) {
      resetSession(ctx);
      return reply(ctx, `${e('blocked')} Ruxsat yo‘q.`, mainMenu(ctx));
    }
    if (step !== 'admin_dm' && typeof message.text !== 'string') return reply(ctx, 'Iltimos, matn yuboring.', adminCancel());
    return ADMIN_STEP_HANDLERS[step](ctx);
  }
  if (BUTTON_WAITING_STEPS.has(step)) {
    return reply(ctx, 'Iltimos, yuqoridagi tugmalardan birini tanlang yoki /cancel yuboring.');
  }
  return reply(ctx, `${e('message')} ${esc(msg('menu_hint'))}`, mainMenu(ctx));
});

// Eski xabarlardagi tugmalar (oldingi versiyadan qolgan) uchun.
bot.on('callback_query', (ctx) => answer(ctx, 'Bu tugma eskirgan. Menyudan qaytadan boshlang.', true));

bot.catch((error, ctx) => reportHandlerError(ctx, error));

// ============================================================================
// 14. Bot profili (buyruqlar, tavsif, Mini App tugmasi)
// ============================================================================

async function setupBotProfile() {
  const commands = [
    { command: 'start', description: 'Botni ishga tushirish' },
    { command: 'post', description: 'Yangi post yaratish' },
    { command: 'channels', description: 'Kanal va guruhlarni boshqarish' },
    { command: 'stats', description: 'Post statistikasi' },
    { command: 'profile', description: 'Profil ma’lumotlari' },
    { command: 'premium', description: 'Premium tarif' },
    { command: 'help', description: 'Yordam' },
    { command: 'cancel', description: 'Joriy amalni bekor qilish' }
  ];
  const tasks = [
    ['buyruqlar', () => bot.telegram.callApi('setMyCommands', { commands })],
    ...[...ADMIN_IDS].map((adminId) => [`admin buyruqlari (${adminId})`, () => bot.telegram.callApi('setMyCommands', {
      commands: [...commands, { command: 'admin', description: 'Admin panel' }],
      scope: { type: 'chat', chat_id: adminId }
    })]),
    ['qisqa tavsif', () => bot.telegram.callApi('setMyShortDescription', {
      short_description: 'Kanal va guruhlar uchun media va havolali tugmali postlar yaratish boti.'
    })],
    ['tavsif', () => bot.telegram.callApi('setMyDescription', {
      description: 'Kanal va guruhlaringizga rasm, video va rangli havolali tugmalarga ega postlarni oson tayyorlab yuboring. ' +
        'Bir nechta chatga yuborish, shablonlar va statistika — Premium tarifda.'
    })]
  ];
  if (WEB_APP_URL) {
    tasks.push(['Mini App menyu tugmasi', () => bot.telegram.callApi('setChatMenuButton', {
      menu_button: { type: 'web_app', text: 'Mini App', web_app: { url: WEB_APP_URL } }
    })]);
  }
  const results = await Promise.allSettled(tasks.map(([, task]) => task()));
  results.forEach((result, index) => {
    if (result.status === 'rejected') console.error(`Bot ${tasks[index][0]} sozlanmadi:`, apiDescription(result.reason));
  });
}

// ============================================================================
// 15. Mini App (Express)
// ============================================================================

const app = express();
app.disable('x-powered-by');

app.get('/', (req, res) => res.send('Bot ishlamoqda...'));
app.get('/health', (req, res) => {
  const ok = mongoose.connection.readyState === 1;
  res.status(ok ? 200 : 503).json({ ok, mongodb: ok ? 'connected' : 'disconnected' });
});

app.get('/app', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/mini-app.js', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.type('application/javascript');
  res.sendFile(path.join(__dirname, 'mini-app.js'));
});

function miniAppError(res, error) {
  const status = Number(error.statusCode) || 500;
  if (status >= 500) console.error('Mini App so‘rovi bajarilmadi:', error);
  return res.status(status).json({ error: status >= 500 ? 'Serverda xatolik yuz berdi.' : error.message });
}

const route = (handler) => async (req, res) => {
  try {
    await refreshConfig();
    return await handler(req, res);
  } catch (error) {
    return miniAppError(res, error);
  }
};

app.use('/api/mini-app', express.json({ limit: '32kb' }), (req, res, next) => {
  try {
    req.miniAppUser = verifyTelegramInitData(req.get('X-Telegram-Init-Data'), BOT_TOKEN);
    return next();
  } catch {
    return res.status(401).json({ error: 'Mini App’ni Telegram ichidan qayta oching.' });
  }
});

async function requireMiniAppAccount(req) {
  const account = await getAccount(req.miniAppUser.id);
  if (!account) throw statusError('Avval botda /start buyrug‘ini bosing.', 404);
  return account;
}

function miniAppPayload(account, from) {
  const premium = Boolean(account.premium) || isAdminId(account.telegramId);
  const channels = account.channels || [];
  return {
    user: {
      id: account.telegramId,
      name: account.nickname || [from.first_name, from.last_name].filter(Boolean).join(' '),
      username: account.username || from.username || '',
      personalId: account.personalId ?? null,
      joinedAt: account.joinedAt || null,
      photoUrl: typeof from.photo_url === 'string' ? from.photo_url : null
    },
    channels,
    premium: { active: Boolean(account.premium), price: premiumPrice(), currency: 'XTR' },
    limits: {
      channels: premium ? null : LIMITS.freeChannels,
      postsPerDay: premium ? null : LIMITS.freePostsPerDay,
      postsLeft: premium ? null : remainingFreePosts(account)
    },
    statistics: premium ? buildMiniAppStatistics(account, channels) : null,
    summary: { publishedPosts: account.publishedPosts || 0 },
    isAdmin: isAdminId(account.telegramId)
  };
}

app.get('/api/mini-app/bootstrap', route(async (req, res) => {
  const account = await requireMiniAppAccount(req);
  return res.json(miniAppPayload(account, req.miniAppUser));
}));

app.get('/api/mini-app/statistics', route(async (req, res) => {
  const account = await requireMiniAppAccount(req);
  const payload = miniAppPayload(account, req.miniAppUser);
  return res.json({ statistics: payload.statistics, limits: payload.limits, summary: payload.summary });
}));

app.post('/api/mini-app/channels', route(async (req, res) => {
  await requireMiniAppAccount(req);
  const username = normalizeChannelUsername(String(req.body?.username || ''));
  if (!/^@[A-Za-z][A-Za-z0-9_]{3,31}$/.test(username)) throw statusError('Kanal username’ini to‘g‘ri kiriting, masalan: @my_channel');
  const channel = await findPostableChannel(bot.telegram, req.miniAppUser.id, username);
  const channels = await addChannelToAccount(req.miniAppUser.id, channel);
  return res.status(201).json({ channels });
}));

app.post('/api/mini-app/channels/select', route(async (req, res) => {
  await requireMiniAppAccount(req);
  const chatId = Number(req.body?.chatId);
  const chatType = req.body?.chatType;
  if (!Number.isSafeInteger(chatId) || chatId === 0 || !['channel', 'group'].includes(chatType)) {
    throw statusError('Tanlangan kanal yoki guruh ma’lumoti noto‘g‘ri.');
  }
  const channel = await findPostableChat(bot.telegram, req.miniAppUser.id, chatId, chatType);
  const channels = await addChannelToAccount(req.miniAppUser.id, channel);
  return res.status(201).json({ channels });
}));

app.delete('/api/mini-app/channels/:channelId', route(async (req, res) => {
  const channelId = Number(req.params.channelId);
  if (!Number.isSafeInteger(channelId)) throw statusError('Kanal ID noto‘g‘ri.');
  const account = await requireMiniAppAccount(req);
  if (!(account.channels || []).some((channel) => sameChatId(channel.id, channelId))) {
    throw statusError('Kanal topilmadi.', 404);
  }
  const channels = await removeChannelFromAccount(account.telegramId, channelId);
  return res.json({ channels });
}));

app.post('/api/mini-app/premium/invoice', route(async (req, res) => {
  const account = await requireMiniAppAccount(req);
  if (account.premium) throw statusError('Siz allaqachon Premium tarifidasiz.', 409);
  const url = await bot.telegram.createInvoiceLink(premiumInvoice(account.telegramId));
  return res.json({ url });
}));

app.use('/api/mini-app', (req, res) => res.status(404).json({ error: 'So‘ralgan manzil topilmadi.' }));

app.use('/api/mini-app', (error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (error?.type === 'entity.parse.failed') return res.status(400).json({ error: 'So‘rov JSON formati noto‘g‘ri.' });
  if (error?.type === 'entity.too.large') return res.status(413).json({ error: 'So‘rov hajmi juda katta.' });
  console.error('Mini App middleware xatoligi:', error);
  return res.status(500).json({ error: 'Serverda xatolik yuz berdi.' });
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`Express server ${PORT}-portda ishlayapti.${WEB_APP_URL ? ` Mini App: ${WEB_APP_URL}` : ''}`);
});

// ============================================================================
// 16. Polling lease, ishga tushirish va to‘xtatish
// ============================================================================

let pollingLeaseTimer;
let leaseRenewalRunning = false;
let shutdownRequested = false;
let shutdownPromise;

async function acquirePollingLease() {
  await BotConfig.init();
  let waitingLogged = false;

  while (!shutdownRequested) {
    const now = new Date();
    try {
      const lease = await BotConfig.findOneAndUpdate(
        { configKey: POLLING_LEASE_KEY, $or: [{ leaseExpiresAt: { $lte: now } }, { leaseOwner: botInstanceId }] },
        { $set: { leaseOwner: botInstanceId, leaseExpiresAt: createLeaseExpiry(now.getTime()) } },
        { upsert: true, returnDocument: 'after' }
      ).lean();
      if (lease?.leaseOwner === botInstanceId) {
        console.log('Telegram polling lease olindi.');
        return;
      }
    } catch (error) {
      if (error.code !== 11000) throw error;
    }

    if (!waitingLogged) {
      console.log('Boshqa server nusxasi update’larni qabul qilmoqda. Lease bo‘shashi kutilmoqda...');
      waitingLogged = true;
    }
    const activeLease = await BotConfig.findOne({ configKey: POLLING_LEASE_KEY }, { leaseExpiresAt: 1 }).lean();
    await sleep(getLeaseRetryDelay(activeLease?.leaseExpiresAt));
  }
  throw new Error('Shutdown requested before the polling lease was acquired.');
}

function renewPollingLease() {
  let lastRenewedAt = Date.now();
  pollingLeaseTimer = setInterval(async () => {
    if (leaseRenewalRunning || shutdownRequested) return;
    leaseRenewalRunning = true;
    try {
      const result = await BotConfig.updateOne(
        { configKey: POLLING_LEASE_KEY, leaseOwner: botInstanceId },
        { $set: { leaseExpiresAt: createLeaseExpiry() } }
      );
      if (result.matchedCount !== 1) {
        console.error('Polling lease boshqa server nusxasiga o‘tdi; bu nusxa to‘xtatilmoqda.');
        shutdown('POLLING_LEASE_LOST', 1);
        return;
      }
      lastRenewedAt = Date.now();
    } catch (error) {
      console.error('Polling lease yangilanmadi:', error.message);
      // Vaqtinchalik MongoDB uzilishiga chidaymiz, lease muddati tugashidan oldin esa to‘xtaymiz.
      if (Date.now() - lastRenewedAt > POLLING_LEASE_DURATION_MS - POLLING_LEASE_RENEW_INTERVAL_MS) {
        shutdown('POLLING_LEASE_LOST', 1);
      }
    } finally {
      leaseRenewalRunning = false;
    }
  }, POLLING_LEASE_RENEW_INTERVAL_MS);
}

function shutdown(signal, exitCode = 0) {
  if (shutdownPromise) return shutdownPromise;
  shutdownRequested = true;
  clearInterval(pollingLeaseTimer);
  try {
    bot.stop(signal);
  } catch {
    // Bot hali ishga tushmagan bo‘lishi mumkin.
  }

  shutdownPromise = (async () => {
    setTimeout(() => process.exit(exitCode || 1), 10000).unref();
    await new Promise((resolve) => server.close(() => resolve()));
    try {
      const result = await BotConfig.updateOne(
        { configKey: POLLING_LEASE_KEY, leaseOwner: botInstanceId },
        { $set: { leaseExpiresAt: new Date(0) } }
      );
      if (result.matchedCount) console.log('Telegram polling lease bo‘shatildi.');
    } catch (error) {
      console.error('Polling lease bo‘shatilmadi:', error.message);
    }
    await mongoose.disconnect().catch(() => {});
    process.exit(exitCode);
  })();
  return shutdownPromise;
}

async function startBot() {
  await mongoReady;
  await migrateLegacyData();
  await refreshConfig(true);
  await acquirePollingLease();
  renewPollingLease();

  // Telegraf 4.16 da launch() polling tugagunicha resolve bo‘lmaydi, shuning uchun kutilmaydi.
  bot.launch({ allowedUpdates: ['message', 'callback_query', 'pre_checkout_query'] })
    .catch((error) => {
      console.error('Telegram polling xatolik bilan to‘xtadi:', error);
      shutdown('POLLING_FAILED', 1);
    });
  console.log('Bot ishga tushdi.');
  await setupBotProfile();
}

process.on('unhandledRejection', (reason) => console.error('Unhandled rejection:', reason));
process.on('uncaughtException', (error) => {
  console.error('Uncaught exception:', error);
  shutdown('UNCAUGHT_EXCEPTION', 1);
});
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));

startBot().catch((error) => {
  console.error('Bot ishga tushmadi:', error);
  shutdown('STARTUP_FAILED', 1);
});
