# MicroMarket — فاز ۳: اپ Next.js (راهنمای آماتوری)

اپ کامل: صفحه نارنجی مثل Primus، اسم `Slytherin_salaz` قابل کلیک به
https://x.com/Slytherin_salaz ، اتصال کیف پول، faucet، ساخت بازار، شرط YES/NO،
resolve با proof واقعی Primus، claim/refund و Proof Inspector.

قراردادها (Base Sepolia، chainId ‏84532):

- VERIFIER: `0xD74E01F5D204C1A2C6Ac4526f81C04bD34ea37Bc`
- TOKEN: `0xAf4659A99786CC3fdFf416A3DEeD21eb5aF17d0e`
- MARKET: `0xEDAF3b8a0910320b2acCD48706f72D6fBD51b047`

## سکرت‌ها کجا می‌روند؟

فقط در env سرور (فایل `.env.local` روی سیستم خودت، یا Environment Variables
در Vercel). هرگز در گیت‌هاب، هرگز با پیشوند `NEXT_PUBLIC_`، هرگز در چت.

```
PRIMUS_APP_ID=...
PRIMUS_APP_SECRET=...
NONCE_ENCRYPTION_KEY=یک رشته تصادفی بلند حداقل ۳۲ حرف
```

## قدم ۱: تست روی سیستم خودت (قبل از Vercel)

در پوشه همین پکیج، پاورشل:

```powershell
npm install
```

نکته: نصب SDK پریموس اسکریپت native دارد؛ اگر npm جلویش را گرفت:
`npm install-scripts approve @primuslabs/zktls-core-sdk` بعد
`npm rebuild @primuslabs/zktls-core-sdk` (مثل فاز ۱).

بعد فایل `.env.local` بساز (از روی `.env.example`) و مقادیر واقعی را فقط
همان‌جا بگذار. بعد:

```powershell
npm run build
npm run start
```

مرورگر: `http://localhost:3000` — کیف پول روی Base Sepolia، faucet، یک بازار
با deadline ‏۵ تا ۱۰ دقیقه بساز، شرط ببند، بعد از deadline دکمه
«Resolve with Primus proof» را بزن. این اولین proof واقعی فاز ۳ است؛ فقط وقتی
بزن که همه‌چیز آماده است، چون پنجره proof یک ساعت بعد از deadline بسته می‌شود.

مهم: بازار را با همان مرورگری بساز که resolve می‌کنی؛ blob رمزنگاری‌شده nonce
در localStorage همان مرورگر ذخیره می‌شود.

## قدم ۲: گیت‌هاب

1. در github.com یک ریپوی جدید بساز: `micromarket` (Public).
2. در پوشه پکیج:

```powershell
git init
git add .
git status
```

3. در خروجی `git status` نباید `.env.local` یا `.env` ببینی. اگر دیدی، توقف کن.
4. بعد:

```powershell
git commit -m "MicroMarket: zkTLS-settled GitHub star markets"
git branch -M main
git remote add origin https://github.com/<username>/micromarket.git
git push -u origin main
```

## قدم ۳: Vercel

1. vercel.com → Add New → Project → ریپوی `micromarket` را Import کن.
2. Framework: Next.js (خودکار). Root Directory همان ریشه ریپو.
3. قبل از Deploy، در Environment Variables هر سه متغیر بالا را اضافه کن
   (Production + Preview). مقدارها را فقط همان‌جا پیست کن.
4. Deploy را بزن و لینک نهایی را بفرست تا چک کنم.

## هشدار صادقانه درباره Vercel و proof

SDK پریموس افزونه native دارد. فرانت‌اند و خواندن قراردادها روی Vercel حتماً
کار می‌کند، ولی اجرای native addon در serverless ورسل تست نشده و ممکن است
build یا اجرای `/api/proof` آنجا شکست بخورد (اسکریپت نصب، فایل `.node`، یا
سقف زمان تابع). اگر شکست خورد، راه‌حل: بک‌اند proof روی یک هاست Node معمولی
(مثلاً Railway/Render/VPS) با همان کد و envها اجرا شود و فرانت‌اند روی Vercel
بماند. اول روی سیستم خودت تست کن؛ برای دمو هم اجرای لوکال قابل اتکاست.

## چک‌لیست دمو برای داور

1. صفحه باز شود، اسم Slytherin_salaz قابل کلیک باشد.
2. Connect wallet روی Base Sepolia، faucet بگیرد.
3. بازار vercel/next.js با threshold نزدیک و deadline کوتاه بسازد.
4. YES و NO هر دو شرط داشته باشند (دو کیف پول یا دو تراکنش).
5. بعد از deadline، Resolve with Primus proof؛ attestation در Proof Inspector
   دیده شود و لینک تراکنش BaseScan باز شود.
6. Claim payout.
