# Plan plăți Stripe · Parcare Iași

**Prima versiune:** pe sumarul din Expo există două tipuri de rezervare. **La parcare** salvează cererea și nu folosește Stripe nici la trimitere, nici când personalul confirmă sau înregistrează banii la locație. **Online** este singurul tip încasat prin Stripe, cu cardul în RON, în acel ecran. Webhookul confirmă rezervarea și încasarea.

**Unde punem API-ul:** în `next-js/firebase-iasi/functions`, lângă rezervări, tarife și fidelizare. Expo îl consumă primul. Același API poate servi ulterior un site Next.js sau WordPress, cu autentificare și interfață proprie. Panoul Next.js afișează plata folosind datele rezervării. Integrarea Stripe existentă pentru OTP rămâne în afara acestei lucrări.

## 0. Stripe Dashboard — finalizat pe 3 decembrie 2026

- În contul TAKEANDEAT SRL am creat [Sandbox-ul Parcare Iasi](https://dashboard.stripe.com/acct_1UiUHp3xRNy15mFd/test/dashboard) cu opțiunea **Copy live account to sandbox** dezactivată. Browserul a afișat bannerul Sandbox.
- Am efectuat manual din Dashboard o plată simulată de **10 RON** cu cardul Stripe de test. Starea afișată a fost **Succeeded**. Acest test validează plata cu cardul în Sandbox. [Tranzacția de test](https://dashboard.stripe.com/acct_1UiUHp3xRNy15mFd/test/payments/pi_3UiUIs3xRNy15mFd0DqTNHgX)
- Starea predării: API-ul, PaymentSheet și `npm run foundation:test` sunt implementate. Stripe CLI este autorizat pe Sandbox-ul Parcare Iasi. O plată nouă de 60 RON din emulator, `pi_3UiVs43xRNy15mFd0HmckWZc`, a confirmat rezervarea `IAS-6RUXVK8PRA` prin webhook. Cardul refuzat a lăsat rezervarea neplătită, iar tipul la parcare nu a creat PaymentIntent. Cheile stau doar în fișiere locale. Mediul live nu a fost modificat. Verificarea în aplicația de pe telefon rămâne de făcut.

## 1. API și teste automate

- `POST /v1/bookings/requests` pentru tipul la parcare rămâne cererea actuală, fără Stripe. Pentru tipul online, creează rezervarea `pending_payment`, ține locul și întoarce `clientSecret`. `GET /v1/bookings/:id/payment` expune starea acestei plăți. `POST /v1/webhooks/stripe` confirmă doar încasarea online.
- Suma online vine din tariful salvat. Totalul zero confirmă rezervarea fără Stripe. Reîncercările online refolosesc același `PaymentIntent` cât timp locul este ținut.
- Webhookul validează semnătura, rezervarea, suma, moneda și mediul de test. Succesul scrie atomic `confirmed`, `paid_online` și efectele de fidelizare, o singură dată. Locul ținut expiră după 15 minute dacă Stripe nu a încasat. Înregistrarea manuală a banilor la locație rămâne în afara Stripe și nu se aplică unei rezervări deja plătite online.
- **Gata când** `npm run foundation:test` arată că tipul la parcare nu creează `PaymentIntent`, iar tipul online acoperă accesul greșit, suma incorectă, gratuitatea, reluarea, semnătura invalidă, webhookul duplicat sau întârziat, ultimul loc și expirarea lui.

## 2. Expo și test integral în Sandbox

- PaymentSheet se deschide din sumar, numai pentru tipul online. Tipul la parcare trimite cererea și nu încarcă Stripe. După 3D Secure, revenire sau repornire, aplicația citește starea din API. [Expo SDK 56](https://docs.expo.dev/versions/v56.0.0/sdk/stripe/) · [Stripe PaymentSheet](https://docs.stripe.com/payments/mobile/accept-payment?platform=react-native&ui=payment-sheet)
- Folosim Sandbox-ul Parcare Iasi și emulatorul Firebase. Stripe CLI se conectează la acest Sandbox pentru webhookul local. Cheile secrete rămân pe server. [Stripe Sandboxes](https://docs.stripe.com/sandboxes) · [Stripe CLI](https://docs.stripe.com/cli/listen)
- **Gata când** trec testele Expo și verificăm pe Android și iOS plata online reușită, cardul refuzat, 3D Secure, abandonul și reluarea fără debitare dublă. Aceeași încasare apare în Expo, Stripe și admin. O rezervare la parcare apare în admin fără plată Stripe.

## 3. Activare live

- După acceptarea testelor, confirmăm politica de anulare, rambursare și documente fiscale. Cu acordul explicit pentru live, configurăm chei dedicate cu acces minim și un webhook Iași, apoi facem o tranzacție reală controlată. Păstrăm un comutator pentru oprirea inițierilor online noi, cu procesarea plăților online deja pornite activă.

## De unde continuă Cursor

1. API-ul și PaymentSheet sunt în cod. Webhookul este în `src/app.ts`, înainte de `express.json()`. Testele din emulator acoperă tipul la parcare, plata online, suma, semnătura, reluarea, gratuitatea, ultimul loc și expirarea.
2. Stripe CLI este conectat la **Parcare Iasi [Test]** și ascultă webhookul local. Secretul listenerului și cheia secretă sunt în `functions/.env.local`. Cheia publicabilă este în `expo-mobile-app/.env`.
3. Verifică pe un development build, nu în Expo Go: plata reușită, cardul refuzat, 3D Secure, abandonul și reluarea. Aceeași încasare apare în Expo, Stripe Sandbox și admin. O rezervare la parcare nu creează plată Stripe.
