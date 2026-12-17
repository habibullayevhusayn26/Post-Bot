# Telegram kanal post bot

Kanal va guruhlarga rasm, video, GIF, hujjat va rangli havolali tugmalarga ega postlar tayyorlab yuboradigan Telegram bot. Ma’lumotlar MongoDB’da saqlanadi, Premium to‘lovi Telegram Stars orqali qabul qilinadi.

## Ishga tushirish

1. Node.js 20.19 yoki undan yangisini o‘rnating.
2. `npm install`
3. `.env.example` dan nusxa olib `.env` yarating va qiymatlarni to‘ldiring:

```powershell
Copy-Item .env.example .env
```

| O‘zgaruvchi | Vazifasi |
| --- | --- |
| `BOT_TOKEN` | BotFather bergan token (majburiy) |
| `MONGODB_URI` | MongoDB ulanish manzili (majburiy) |
| `WEB_APP_URL` | Mini App’ning HTTPS manzili, masalan `https://bot.example.com/app`. Render’da bo‘sh qoldirilsa `RENDER_EXTERNAL_URL` + `/app` ishlatiladi. HTTP manzil berilsa bot ishga tushmaydi. |
| `PORT` | HTTP server porti (standart `3000`) |
| `ADMIN_IDS` | Admin Telegram ID’lari, vergul bilan |
| `CUSTOM_EMOJI` | `off` — premium custom emoji’larni o‘chirish |

4. `npm start`

`npm test` barcha fayllarning sintaksisini tekshiradi.

## Fayllar

- `app.js` — bot, MongoDB modeli, admin panel, to‘lovlar va Mini App API.
- `channel.js` — chat huquqlarini tekshirish, Mini App `initData` imzosini tekshirish, statistika va polling lease yordamchilari.
- `index.html`, `mini-app.js` — Mini App interfeysi.

## Foydalanuvchi uchun

1. Botni kanal yoki guruhga **administrator** qilib qo‘shing (kanalda «Post yuborish» huquqi bilan).
2. **Kanallarim → Kanal yoki guruh ulash** orqali chatni Telegram ro‘yxatidan tanlang yoki public kanal `@username`’ini yuboring. Foydalanuvchi ham o‘sha chatda administrator bo‘lishi kerak.
3. **Post yaratish** → chat → media (ixtiyoriy) → matn → havolali tugmalar (rang va joylashuv bilan) → ko‘rib chiqish → yuborish.

Buyruqlar: `/start`, `/post`, `/channels`, `/stats`, `/profile`, `/premium`, `/help`, `/cancel` va admin uchun `/admin`.

| | Bepul | Premium |
| --- | --- | --- |
| Ulangan chatlar | 1 ta | cheksiz |
| Postlar | 24 soatda 3 ta | cheksiz |
| Media | rasm, matn | + video, GIF, hujjat |
| Bir nechta chatga yuborish, tugmalarni bir qatorga joylash, shablonlar, statistika | — | ✓ |

Premium bir martalik to‘lov bilan (standart 50 Stars) bot yoki Mini App orqali olinadi; narxni admin o‘zgartiradi.

## Mini App

`WEB_APP_URL` sozlangan bo‘lsa, bot ishga tushganda chat menyusiga **Mini App** tugmasini o‘rnatadi. Mini App’da statistika, chatlarni ulash/uzish, profil, Premium xaridi va mavzu (avto/yorug‘/qorong‘i) mavjud. Post yuborish faqat bot orqali amalga oshiriladi. API Telegram `initData` imzosini talab qiladi, shuning uchun Mini App faqat Telegram ichida ishlaydi.

## Admin panel

`ADMIN_IDS` dagi foydalanuvchilar menyuda **Admin panel** tugmasini ko‘radi:

- **Statistika** — foydalanuvchilar, Premium, bloklaganlar, chatlar, postlar.
- **Broadcast** — post tayyorlab, faqat foydalanuvchilarga yoki foydalanuvchilar + ulangan kanallarga yuborish. Yuborish fonda bajariladi, oxirida hisobot keladi. Majburiy obuna yoqilgan bo‘lsa, obuna bo‘lmagan foydalanuvchilar o‘tkazib yuboriladi.
- **Premium narxi** — Stars narxini o‘zgartirish.
- **Majburiy obuna** — bir nechta public kanal qo‘shish yoki olib tashlash (bot u kanallarda admin bo‘lishi kerak).
- **Xabar va tugmalarni sozlash** — tayyor variantlardan xabar matni, tugma nomi va rangini tanlash; alohida yoki hammasini tiklash.
- **Foydalanuvchini qidirish** — botdagi ID, Telegram ID yoki @username bo‘yicha; xabar yuborish (istalgan turdagi), Premium berish/olib qo‘yish.

## Texnik eslatmalar

- Bot faqat shaxsiy chatdagi xabarlarga javob beradi; ulangan guruhlardagi yozishmalarga aralashmaydi.
- Tugmalarda Bot API’ning `style` (`primary`, `success`, `danger`) va `icon_custom_emoji_id` maydonlari ishlatiladi. Custom emoji bot egasida Telegram Premium yoki Fragment username bo‘lsa ko‘rinadi. Telegram ularni rad etsa, bot avtomatik ravishda oddiy emoji va rangsiz tugmalarga o‘tadi.
- Foydalanuvchi postlari kanalga o‘zgartirilmasdan (botning emoji yoki matnlarisiz) yuboriladi.
- Bir nechta server nusxasi ishlasa ham MongoDB lease tufayli Telegram update’larini faqat bitta nusxa qabul qiladi.
- Eski `data.json` (agar mavjud bo‘lsa) faqat MongoDB bo‘sh bo‘lgan birinchi ishga tushirishda import qilinadi; eski formatdagi admin sozlamalari avtomatik yangi formatga ko‘chiriladi.
- Tokenni HTML, Git yoki frontend kodiga yozmang. Token oshkor bo‘lgan bo‘lsa, BotFather’da `/revoke` orqali yangilang.
