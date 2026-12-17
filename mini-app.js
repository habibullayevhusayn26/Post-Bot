'use strict';

const tg = window.Telegram?.WebApp;
tg?.ready();
tg?.expand();

const telegramInitData = tg?.initData ||
  new URLSearchParams(window.location.hash.slice(1)).get('tgWebAppData') ||
  '';

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const API_BASE = '/api/mini-app';
const THEME_KEY = 'mini-app-theme';

const state = {
  loaded: false,
  user: {},
  channels: [],
  statistics: null,
  limits: {},
  summary: {},
  premium: {},
  isAdmin: false,
  invoiceOpen: false,
  busy: false,
  tab: 0
};
let toastTimer;
let dialogAction = null;

// ---------------------------------------------------------------- utils

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);
}

function icon(name) {
  return `<svg class="i"><use href="#i-${name}"/></svg>`;
}

// Brauzerlarning uz-UZ lokali turlicha ("2026 M12 17") chiqadi, shuning uchun sana qo‘lda formatlanadi.
const MONTHS = ['yan', 'fev', 'mar', 'apr', 'may', 'iyn', 'iyl', 'avg', 'sen', 'okt', 'noy', 'dek'];
function formatDate(value, fallback = '—') {
  if (!value) return fallback;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return fallback;
  const pad = (number) => String(number).padStart(2, '0');
  return `${date.getDate()}-${MONTHS[date.getMonth()]}, ${date.getFullYear()} · ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatNumber(value) {
  return new Intl.NumberFormat('uz-UZ').format(Number(value) || 0);
}

function haptic(type = 'light') {
  try {
    if (type === 'success' || type === 'error') tg?.HapticFeedback?.notificationOccurred(type);
    else tg?.HapticFeedback?.impactOccurred(type);
  } catch { /* eski klientlar */ }
}

function toast(message, type) {
  const element = $('#toast');
  element.textContent = message;
  element.classList.add('on');
  if (type) haptic(type);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => element.classList.remove('on'), 3200);
}

async function request(path, options = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      'X-Telegram-Init-Data': telegramInitData,
      ...(options.headers || {})
    }
  });
  let result = {};
  try {
    result = await response.json();
  } catch {
    if (response.ok) throw new Error('Server javobi noto‘g‘ri. Keyinroq qayta urinib ko‘ring.');
  }
  if (!response.ok) throw new Error(result.error || 'So‘rov bajarilmadi. Qayta urinib ko‘ring.');
  return result;
}

// ---------------------------------------------------------------- theme

function resolveTheme(choice) {
  if (choice === 'light' || choice === 'dark') return choice;
  if (tg?.colorScheme) return tg.colorScheme === 'dark' ? 'dark' : 'light';
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function applyTheme() {
  const choice = localStorage.getItem(THEME_KEY) || 'auto';
  const theme = resolveTheme(choice);
  document.documentElement.dataset.theme = theme;
  $$('#themeSeg button').forEach((button) => {
    const on = button.dataset.themeOption === choice;
    button.classList.toggle('on', on);
    button.setAttribute('aria-checked', String(on));
  });
  const color = theme === 'dark' ? '#0c0d12' : '#f3f4f8';
  try {
    tg?.setHeaderColor?.(color);
    tg?.setBackgroundColor?.(color);
    tg?.setBottomBarColor?.(color);
  } catch { /* eski klientlar rang o‘rnatishni qo‘llamaydi */ }
}

// ---------------------------------------------------------------- render: statistika

const MEDIA = {
  photo: { name: 'Rasmli post', icon: 'img', color: 'c-blue' },
  video: { name: 'Video post', icon: 'video', color: 'c-red' },
  animation: { name: 'GIF post', icon: 'video', color: 'c-gold' },
  document: { name: 'Hujjatli post', icon: 'file', color: 'c-green' },
  text: { name: 'Matnli post', icon: 'text', color: 'c-blue' }
};

function renderHero() {
  const { user, premium, limits } = state;
  const name = user.name || 'Foydalanuvchi';
  const initial = esc(name.trim().charAt(0).toUpperCase() || 'P');
  const avatar = user.photoUrl ? `<img src="${esc(user.photoUrl)}" alt="">` : initial;
  const active = Boolean(premium.active);
  let quota = '';
  if (limits.postsPerDay) {
    const left = Math.max(0, Number(limits.postsLeft) || 0);
    const percent = Math.round((left / limits.postsPerDay) * 100);
    quota = `<div class="quota">
      <div class="quota-top"><span>Post limiti (24 soat)</span><b>${left} / ${limits.postsPerDay}</b></div>
      <div class="bar-track"><div class="bar-fill" style="width:${percent}%"></div></div>
    </div>`;
  } else {
    quota = '<div class="quota"><div class="quota-top"><span>Post limiti</span><b>Cheklanmagan</b></div></div>';
  }
  $('#hero').innerHTML = `
    <div class="row-flex">
      <div class="avatar">${avatar}</div>
      <div style="min-width:0"><h2>${esc(name)}</h2><small>${user.username ? `@${esc(user.username)}` : `ID: ${esc(user.personalId || user.id || '—')}`}</small></div>
      <span class="plan${active ? ' premium' : ''}">${active ? '★ Premium' : 'Bepul tarif'}</span>
    </div>${quota}`;
}

function renderStatistics() {
  renderHero();
  const statistics = state.statistics;
  const recentTitle = $('#recentTitle');
  if (!statistics) {
    $('#homeSubtitle').textContent = 'Batafsil statistika — Premium';
    $('#statsArea').innerHTML = `
      <div class="tiles">
        <div class="tile"><div class="ti c-blue">${icon('send')}</div><b>${formatNumber(state.summary.publishedPosts)}</b><span>Jami postlar</span></div>
        <div class="tile"><div class="ti c-green">${icon('mega')}</div><b>${formatNumber(state.channels.length)}</b><span>Ulangan chatlar</span></div>
      </div>`;
    recentTitle.hidden = true;
    $('#recentPosts').innerHTML = `
      <div class="lock-card">
        <div class="big">${icon('lock')}</div>
        <b>Batafsil statistika Premium’da</b>
        <p>Har bir post qachon va qaysi chatlarga yuborilgani, shablonlar soni va boshqa ko‘rsatkichlar.</p>
        <button class="cta gold" data-action="buy-premium">${icon('crown')}Premium olish</button>
      </div>`;
    return;
  }

  $('#homeSubtitle').textContent = 'Postlaringiz natijalari';
  recentTitle.hidden = false;
  $('#statsArea').innerHTML = `
    <div class="tiles">
      <div class="tile"><div class="ti c-blue">${icon('send')}</div><b>${formatNumber(statistics.publishedPosts)}</b><span>Yuborilgan postlar</span></div>
      <div class="tile"><div class="ti c-green">${icon('mega')}</div><b>${formatNumber(statistics.publishedChannels)}</b><span>Chatlardagi nusxalar</span></div>
      <div class="tile"><div class="ti c-gold">${icon('note')}</div><b>${formatNumber(statistics.templateCount)}</b><span>Shablonlar</span></div>
      <div class="tile"><div class="ti c-red">${icon('clock')}</div><b class="small">${esc(formatDate(statistics.lastPublishedAt, 'Hali yo‘q'))}</b><span>Oxirgi post</span></div>
    </div>`;

  const records = Array.isArray(statistics.records) ? statistics.records.slice(0, 30) : [];
  $('#recentPosts').innerHTML = records.length
    ? records.map((record) => {
      const media = MEDIA[record.mediaType] || MEDIA.text;
      const chats = (record.channels || []).map((channel) => channel.name).join(', ') || `${record.channelCount || 0} ta chat`;
      return `<div class="row">
        <div class="lead ${media.color}">${icon(media.icon)}</div>
        <div class="body"><b>${esc(media.name)}</b><small>${esc(chats)}</small></div>
        <span class="trail">${esc(formatDate(record.publishedAt))}</span>
      </div>`;
    }).join('')
    : `<div class="empty"><div class="big">${icon('send')}</div><b>Hali post yuborilmagan</b>Botdagi «Post yaratish» tugmasi orqali birinchi postingizni yuboring.</div>`;
}

// ---------------------------------------------------------------- render: kanallar

const AVATAR_COLORS = ['c-blue', 'c-green', 'c-gold', 'c-red'];

function renderChannels() {
  const { channels, limits } = state;
  const limitText = limits.channels ? `${channels.length} / ${limits.channels} ta (bepul tarif)` : `${channels.length} ta ulangan`;
  $('#channelsSubtitle').textContent = limitText;
  const full = Boolean(limits.channels) && channels.length >= limits.channels;
  $('#addChannelBtn').innerHTML = full
    ? `${icon('crown')}Ko‘proq chat uchun Premium`
    : `${icon('plus')}Kanal yoki guruh ulash`;
  $('#addChannelBtn').className = full ? 'cta gold' : 'cta soft';

  $('#channelList').innerHTML = channels.length
    ? channels.map((channel, index) => {
      const title = channel.title || channel.username || String(channel.id);
      const isGroup = channel.type === 'group';
      return `<div class="row">
        <div class="lead ${AVATAR_COLORS[index % AVATAR_COLORS.length]}">${esc(title.trim().charAt(0).toUpperCase() || '#')}</div>
        <div class="body"><b>${esc(title)}</b><small>${isGroup ? 'Guruh' : 'Kanal'} · ${esc(channel.username || 'yopiq chat')}</small></div>
        <button class="chip-btn" data-remove-channel="${esc(channel.id)}" aria-label="${esc(title)} chatini uzish">Uzish</button>
      </div>`;
    }).join('')
    : `<div class="empty"><div class="big">${icon('mega')}</div><b>Hali chat ulanmagan</b>Botni kanal yoki guruhingizga administrator qiling va pastdagi tugma orqali ulang.</div>`;
}

// ---------------------------------------------------------------- render: profil

function renderProfile() {
  const { user, premium } = state;
  const rows = [
    ['Ism', user.name || '—'],
    ['Foydalanuvchi nomi', user.username ? `@${user.username}` : '—'],
    ['Telegram ID', user.id || '—'],
    ['Botdagi ID', user.personalId || '—'],
    ['A’zo bo‘lgan sana', formatDate(user.joinedAt)]
  ];
  $('#profileInfo').innerHTML = rows.map(([label, value]) =>
    `<div class="row kv"><div class="body"><b>${esc(label)}</b></div><span class="trail">${esc(value)}</span></div>`
  ).join('') + (state.isAdmin
    ? `<div class="row kv"><div class="body"><b>Rol</b><small>Admin buyruqlari botdagi /admin bo‘limida</small></div><span class="trail">Admin</span></div>`
    : '');

  const active = Boolean(premium.active);
  const price = `${formatNumber(premium.price || 50)} Stars`;
  const features = [
    'Cheklanmagan post va chatlar',
    'Bir postni bir nechta chatga yuborish',
    'Video, GIF va hujjat postlari',
    'Tugmalarni bir qatorga joylash',
    'Shablonlar va batafsil statistika'
  ];
  $('#premiumCard').innerHTML = `
    <div class="premium-head">
      <div class="lead">${icon('crown')}</div>
      <div><b>Premium</b><small>${active ? 'Barcha imkoniyatlar ochiq' : `Bir martalik to‘lov · ★ ${esc(price)}`}</small></div>
      <span class="badge ${active ? 'on' : 'off'}">${active ? 'Faol' : 'Faol emas'}</span>
    </div>
    <ul class="features">${features.map((item) => `<li>${icon('check')}<span>${esc(item)}</span></li>`).join('')}</ul>
    ${active ? '' : `<button class="cta gold" data-action="buy-premium">${icon('star')}${esc(price)} bilan Premium olish</button>`}`;
}

function render() {
  renderStatistics();
  renderChannels();
  renderProfile();
}

function showError(error) {
  const message = esc(error.message);
  const block = `<div class="empty"><div class="big">${icon('lock')}</div><b>Ma’lumot yuklanmadi</b>${message}</div>`;
  $('#hero').innerHTML = `<div class="row-flex"><div><h2>Post Bot</h2><small>${message}</small></div></div>`;
  $('#statsArea').innerHTML = '';
  $('#recentPosts').innerHTML = block;
  $('#channelList').innerHTML = block;
  $('#profileInfo').innerHTML = block;
  $('#premiumCard').innerHTML = '<div class="empty">Ma’lumot yuklanmadi.</div>';
  toast(error.message, 'error');
}

// ---------------------------------------------------------------- data

function applyData(data) {
  if (data.user) state.user = data.user;
  if (Array.isArray(data.channels)) state.channels = data.channels;
  if ('statistics' in data) state.statistics = data.statistics || null;
  if (data.limits) state.limits = data.limits;
  if (data.summary) state.summary = data.summary;
  if (data.premium) state.premium = data.premium;
  if ('isAdmin' in data) state.isAdmin = Boolean(data.isAdmin);
}

async function reload() {
  applyData(await request('/bootstrap'));
  state.loaded = true;
  render();
}

async function refreshStatistics(silent = false) {
  const button = $('#refreshBtn');
  button.classList.add('spin');
  try {
    applyData(await request('/statistics'));
    renderStatistics();
    if (!silent) toast('Statistika yangilandi.', 'success');
  } catch (error) {
    if (!silent) toast(error.message, 'error');
  } finally {
    button.classList.remove('spin');
  }
}

// ---------------------------------------------------------------- navigation

function switchTab(index) {
  if (index === state.tab) return;
  state.tab = index;
  $('#bar').style.setProperty('--i', index);
  $$('.tab').forEach((element, key) => element.classList.toggle('on', key === index));
  $$('#bar button').forEach((button, key) => {
    button.classList.toggle('on', key === index);
    button.setAttribute('aria-selected', String(key === index));
  });
  haptic('light');
  if (index === 0 && state.loaded) refreshStatistics(true);
}

// ---------------------------------------------------------------- overlays

function setDim(on) {
  $('#dim').classList.toggle('on', on);
}

function closeOverlays() {
  $('#channelSheet').classList.remove('on');
  $('#dialog').classList.remove('on');
  dialogAction = null;
  setDim(false);
}

function openChannelSheet() {
  const { limits, channels } = state;
  if (limits.channels && channels.length >= limits.channels) {
    toast(`Bepul tarifda ${limits.channels} ta chat ulash mumkin. Premium oling.`, 'error');
    switchTab(2);
    return;
  }
  $('#channelUsername').value = '';
  setDim(true);
  $('#channelSheet').classList.add('on');
}

function confirmDialog(title, text, action) {
  $('#dialogTitle').textContent = title;
  $('#dialogText').textContent = text;
  dialogAction = action;
  setDim(true);
  $('#dialog').classList.add('on');
}

async function withBusy(task) {
  if (state.busy) return;
  state.busy = true;
  try {
    await task();
  } finally {
    state.busy = false;
  }
}

// ---------------------------------------------------------------- actions

function selectTelegramChat(isChannel) {
  if (typeof tg?.requestChat !== 'function') {
    toast('Bu Telegram versiyasida ro‘yxatdan tanlab bo‘lmaydi. Ilovani yangilang yoki kanal username’ini kiriting.');
    return;
  }
  const rights = isChannel ? { can_manage_chat: true, can_post_messages: true } : { can_manage_chat: true };
  return withBusy(async () => {
    try {
      const selection = await tg.requestChat({
        chat_is_channel: isChannel,
        user_administrator_rights: rights,
        bot_administrator_rights: rights,
        bot_is_member: !isChannel,
        request_title: true,
        request_username: true
      });
      if (!selection) return;
      const chatId = Number(selection.chat_id ?? selection.id ?? selection.chat?.id);
      if (!Number.isSafeInteger(chatId) || chatId === 0) throw new Error('Telegram tanlangan chat ID’sini qaytarmadi. Qayta urinib ko‘ring.');
      const data = await request('/channels/select', {
        method: 'POST',
        body: JSON.stringify({ chatId, chatType: isChannel ? 'channel' : 'group' })
      });
      applyData(data);
      closeOverlays();
      renderChannels();
      renderStatistics();
      toast('Chat muvaffaqiyatli ulandi.', 'success');
    } catch (error) {
      toast(error.message || 'Chatni ulashda xatolik yuz berdi.', 'error');
    }
  });
}

function submitChannel() {
  const username = $('#channelUsername').value.trim();
  if (!username) {
    toast('Kanal username’ini kiriting.');
    $('#channelUsername').focus();
    return;
  }
  return withBusy(async () => {
    const button = $('#submitUsername');
    button.disabled = true;
    try {
      applyData(await request('/channels', { method: 'POST', body: JSON.stringify({ username }) }));
      closeOverlays();
      renderChannels();
      renderStatistics();
      toast('Kanal muvaffaqiyatli ulandi.', 'success');
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      button.disabled = false;
    }
  });
}

function removeChannel(id) {
  const channel = state.channels.find((item) => String(item.id) === String(id));
  const title = channel?.title || channel?.username || 'Chat';
  confirmDialog(`«${title}» uzilsinmi?`, 'Chat faqat ro‘yxatingizdan o‘chiriladi, bot undan chiqarilmaydi.', () => withBusy(async () => {
    try {
      applyData(await request(`/channels/${encodeURIComponent(id)}`, { method: 'DELETE' }));
      closeOverlays();
      renderChannels();
      renderStatistics();
      toast('Chat ro‘yxatdan uzildi.', 'success');
    } catch (error) {
      closeOverlays();
      toast(error.message, 'error');
    }
  }));
}

async function buyPremium() {
  if (state.invoiceOpen) return;
  if (state.premium.active) {
    toast('Siz allaqachon Premium tarifidasiz.');
    return;
  }
  if (typeof tg?.openInvoice !== 'function') {
    toast('Telegram Stars to‘lovini ochib bo‘lmadi. Telegram ilovasini yangilang yoki botda /premium yuboring.');
    return;
  }
  state.invoiceOpen = true;
  $$('[data-action="buy-premium"]').forEach((button) => { button.disabled = true; });
  const release = () => {
    state.invoiceOpen = false;
    $$('[data-action="buy-premium"]').forEach((button) => { button.disabled = false; });
  };
  try {
    const { url } = await request('/premium/invoice', { method: 'POST', body: '{}' });
    if (!url) throw new Error('To‘lov havolasi yaratilmadi.');
    tg.openInvoice(url, async (status) => {
      release();
      if (status === 'failed') toast('To‘lov amalga oshmadi. Qayta urinib ko‘ring.', 'error');
      if (status !== 'paid') return;
      for (let attempt = 0; attempt < 6; attempt += 1) {
        if (attempt) await new Promise((resolve) => setTimeout(resolve, 700));
        try {
          await reload();
        } catch { /* keyingi urinish */ }
        if (state.premium.active) {
          toast('To‘lov muvaffaqiyatli! Premium faollashtirildi.', 'success');
          return;
        }
      }
      toast('To‘lov qabul qilindi. Premium bir necha soniyada faollashadi.');
    });
  } catch (error) {
    release();
    toast(error.message, 'error');
  }
}

// ---------------------------------------------------------------- events

$$('#bar button').forEach((button) => button.addEventListener('click', () => switchTab(Number(button.dataset.tab))));
// Bosilganda shisha linza biroz cho‘ziladi (iOS 27 effekti).
const bar = $('#bar');
bar.addEventListener('pointerdown', () => bar.classList.add('pressing'));
['pointerup', 'pointercancel', 'pointerleave'].forEach((type) => bar.addEventListener(type, () => bar.classList.remove('pressing')));
$('#refreshBtn').addEventListener('click', () => refreshStatistics());
$('#addChannelBtn').addEventListener('click', () => {
  const { limits, channels } = state;
  if (limits.channels && channels.length >= limits.channels) {
    switchTab(2);
    return;
  }
  openChannelSheet();
});
$('#addChannelTop').addEventListener('click', openChannelSheet);
$('#pickChannel').addEventListener('click', () => selectTelegramChat(true));
$('#pickGroup').addEventListener('click', () => selectTelegramChat(false));
$('#submitUsername').addEventListener('click', submitChannel);
$('#channelUsername').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') submitChannel();
});
$('#dim').addEventListener('click', closeOverlays);
$('#dialogNo').addEventListener('click', closeOverlays);
$('#dialogYes').addEventListener('click', () => {
  const action = dialogAction;
  if (action) action();
});
$('#channelList').addEventListener('click', (event) => {
  const button = event.target.closest('[data-remove-channel]');
  if (button) removeChannel(button.dataset.removeChannel);
});
document.addEventListener('click', (event) => {
  if (event.target.closest('[data-action="buy-premium"]')) buyPremium();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeOverlays();
});
$$('#themeSeg button').forEach((button) => button.addEventListener('click', () => {
  localStorage.setItem(THEME_KEY, button.dataset.themeOption);
  applyTheme();
  haptic('light');
}));
tg?.onEvent?.('themeChanged', applyTheme);
window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', applyTheme);

applyTheme();
if (telegramInitData) {
  reload().catch(showError);
} else {
  showError(new Error('Telegram tasdiqlash ma’lumoti topilmadi. Mini App’ni bot orqali qayta oching.'));
}
